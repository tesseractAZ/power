/**
 * nightForceCharge.ts — v1.165.0. Force-charge rides the night-charge window.
 *
 * WHY. The reserve write is capped at 50% by the SHP2 itself (proven 2026-09-16:
 * a 90 write settled at 50). That night the panel charged 16% → 49% by 01:00 at
 * ~15 kW into the pack, then sat FLAT at 49% until 05:00 — four hours of cheap
 * overnight window unused, because the reserve had reached its ceiling. The
 * vendor's path past it is the per-channel force-charge switch (`ch{n}ForceCharge`,
 * the EcoFlow app's "Charge Now"), bounded by the panel's own force-charge ceiling
 * `foceChargeHight` (documented 80-100).
 *
 * WHAT (v1.167.0 — CHARGE TO TARGET, JUST IN TIME; design of 2026-09-17). The
 * target is the announced plan's economic ceiling — min(ARB_COST_MAX_SOC_PCT, full minus
 * tomorrow's P50 morning solar; v1.168.0), or before a long gap (the Thursday rule,
 * nightChargeAdvisor.ts longGapAhead) min(ARB_COST_MAX_SOC_PCT, full minus the P10 solar
 * surplus before the evening on-peak; v1.186.0). On a night whose reserve write is APPLIED AND VERIFIED,
 * force-charge switches ON only in the LAST STRETCH of the window — late enough that the
 * pack arrives at the target as the window closes — and OFF the moment it gets there
 * (or at the window close). Requirement: force-charge runs until the desired
 * percentage is reached, then reverts. Any target above the 50% reserve works; the
 * panel's own 80% force-charge minimum no longer matters.
 *
 * ★★ WHY "JUST IN TIME". Once force-charge is OFF the only thing holding the pack up is
 * the 50% reserve, so a pack that reaches 64% at 02:00 is drawn back toward 50% by the
 * house for the three hours left (≈57% at 05:00). But the reserve already charges the
 * pack to ~50% and then HOLDS THE HOUSE ON GRID (2026-09-16: flat at 49% from 01:00 to
 * 05:00). So force-charge only has to add the last stretch, and starting it late means
 * there is nothing left to drain. The start is computed every tick from the live pool:
 * needed kWh ÷ the charge rate + a buffer. v1.169.0: the rate is LIVE — the panel caps
 * its total grid import and the house shares the cap, so the pack gets
 * (ARB_GRID_INPUT_CAP_KW − live house load) × the charge-leg efficiency (forceChargeRateKw;
 * FORCE_CHARGE_PLAN_RATE_KW only when that is unknown). v1.167.0's fixed 10 kW against the
 * 14.6 kW the pack actually took on 2026-09-18 arrived at 90% at 03:30, 1.5 h early.
 * Faster than planned arrives a little early and drains a few minutes; slower (an EV that
 * starts after the switch-on) arrives a little short. It never ends below the reserve.
 *
 * THE PANEL'S CEILING becomes a BACKSTOP. `foceChargeHight` (documented 80-100) is synced
 * to clamp(target, 80, 100) as soon as the night is live — hours before the start, so its
 * readback never delays it. The software stop ends it at every target (forceChargeStopPct);
 * the ceiling only catches a stop that fails (at 80+ it is the target itself, below 80 it
 * is 80). The panel's original ceiling is restored afterwards.
 *
 * ★★ v1.168.0 — COAST ON GRID (2026-09-17). A target of 80+ is one the panel
 * enforces AND HOLDS: with Charge Now still ON at its ceiling the pack sits there and the
 * house runs on grid. So for those targets there is no software stop at the target —
 * force-charge stays ON until the window closes. (That premise did NOT hold — see the
 * 2026-09-18 measurement below.) Below 80 the panel cannot hold the target (its
 * minimum ceiling is 80), so the software stop still ends it there. Dropping the
 * software stop at 80+ also retires a rounding miss: an 85.3 target synced an 85
 * ceiling, and a whole-number pool reading never reached 85.3.
 *
 * ★ That force-charge ON keeps the house on grid is INFERRED from the 2026-08-04 incident
 * (it bought grid for hours), not vendor-documented. 07-23 and 07-28 — the two nights the
 * pack held above 50% on grid — were confirmed (2026-09-17) as manual Charge Now sessions;
 * that is the evidence the coast rested on.
 * ★★★ v1.170.0 — THE COAST IS RETIRED (2026-09-18): the software stop applies at
 * every target again (forceChargeStopPct), so force-charge is on only as long as it charges.
 * ★★★ MEASURED 2026-09-18 — THE COAST DID NOT HOLD. The pack reached the 90% ceiling at
 * 03:30; grid import then fell to 0 W and the house ran from the pack, 90% → 86% by 05:00.
 * (Charge Now's slot state that night is the add-on's own RECORD — no OFF was sent before
 * 05:00 — not a per-slot readback: until v1.187.10 the drift watch filed a panel-side OFF
 * inside the force-charge as the add-on's own write. Import at 0 W with the house on the pack
 * is what the panel's own OFF at its ceiling produces, read with the panel-side classifier on
 * 2026-09-23 and 2026-10-02.) At its ceiling the panel stops importing; it does NOT keep the
 * house on grid. So the coast gives back what a stop at the target would, and only adds
 * Charge Now time — v1.170.0 restored the stop at every target (above), and the
 * live charge rate (v1.169.0) shrinks the early arrival.
 * ★ Not yet measured at a non-90 ceiling: that the whole-number pool reading REACHES the
 * synced ceiling when the pack tops out (09-18 read 90 at the 90 ceiling). If a pack parks
 * one below, the stop never fires and the window-end OFF (and the deadline) end it.
 * ★ Known, safe-side: with a Core out AND an EV predicted, the EV allowance is counted in
 * full though the per-Core bound already absorbs part of it — the start comes early.
 *
 * ★★★ OUTAGE — NOT ESTABLISHED EITHER WAY. No vendor text says how a slot with
 * ch{n}ForceCharge ON behaves when the grid fails, and no outage has ever overlapped
 * Charge Now on this plant. What argues against harm is inference: islanding is a
 * panel-level EPS transfer (gridSta=2), a grid charge has no source once the grid is
 * gone, and this same button has been used by hand with the same exposure since
 * before v1.84.0. The software grid-loss OFF is best-effort (a cloud write). v1.167.0's
 * just-in-time start shrinks the nightly exposure from ~6 h to ~1 h; v1.168.0's coast
 * lengthens it again for 80+ targets (a Thursday: ~4-6 h). Neither settles the question. Settle it with one attended test: Charge Now ON for one slot, open the
 * main breaker, confirm the backed-up loads stay up and the pack discharges.
 * ★★★ v1.200.0 — THE LINE NIGHT LENGTHENS THE EXPOSURE, AND REACHES PLANTS THAT NEVER HAD IT. On a night
 * whose outage-cushion line is above the 50% reserve (forceChargeModeOf 'line'), Charge Now is ON from its
 * timed start to the window close (or the panel's own stop at its ceiling, and again after a re-ON), in
 * supervised or auto mode, whatever ARB_OBJECTIVE says: a resilience-
 * objective plant gets Charge Now for the first time. Emulated over the year's line shapes (the panel's
 * own OFF at its ceiling modelled) a slot reads Charge Now ON for 74 min on average, 142 min for lines of
 * 70-90%, and 138 min on the year's lines with a 20 kWh EV predicted (the start comes earlier). The off
 * switches: NIGHT_CHARGE_MODE advisory, the per-night cancel, or a cushion whose line is at or under 50%.
 * The attended test above is recommended before a resilience plant runs line nights.
 * (A5) A line within 10 points of a full pool is armed too (the plan discloses it, 'nearFull'): it runs as a 90% line
 * does, Charge Now reading ON 182 min on average on the near-full lines, 224 with a 20 kWh EV predicted, 335 with a 7 kW
 * one all window (emulated, lineForceChargeClose.test.ts T18; v1.199.1 armed none on a resilience night). The panel's
 * own stop at a 100% ceiling has not been observed (only at 80 and 90%): a slot that kept reading ON there would close
 * every one of the 120 EV-90 near-full nights under the line (all pushed). Reachable only with
 * ARB_OUTAGE_CUSHION_HOURS at 14 h or more on the fixture year; a house with a heavier islanded load reaches it sooner.
 *
 * ★★★ v1.200.0 — THE OUTAGE LINE ABOVE THE RESERVE ENVELOPE (forceChargeModeOf). A charge plan whose
 * islanded-outage line, asked to the whole percent above it (⌈L⌉), is above the 50% the panel accepts as a
 * reserve carries that ask (NightChargePlan.forceChargeLine); the armed record keeps it in its own field
 * (forceChargeLineAskPct) beside the cost ceiling (forceChargeCeilingPct, unchanged in meaning). Each tick
 * composes the mode from the LIVE gates — the cost force-charge (forceChargeEnabled) and the line
 * (lineForceChargeEnabled: any write mode) — never from one stored target:
 *  - 'cost' — today's force-charge exactly: no line, or a cost stop already at ⌈L⌉ + 2H or above;
 *  - 'line' — the start is timed to reach max(target, ⌈L⌉ + H) — (A5) 95 under a 100 ceiling where ⌈L⌉ + 2H > 100,
 *    as a 90% line — at the close − FORCE_CHARGE_MIN_RUN_MS
 *    (forceChargeLineStartAtMs), so even a one-point lift starts outside the dead zone; there is NO
 *    software stop — it runs to the window close (or the on-peak guard, grid loss, the gates off, max
 *    run); the panel ceiling is desiredForceChargeCeilingPct(max(target, ⌈L⌉ + 2H)). While Charge Now is ON
 *    under that ceiling the house and an EV ride the grid, so a load that starts after the start cannot
 *    draw the pool under the line. AT the ceiling the panel switches each slot OFF by itself and leaves
 *    it OFF (read with the panel-side classifier on 2026-09-23 and 2026-10-02; 2026-09-18 is consistent with
 *    it, but its slot state is the add-on's record, not a readback), so a pool that reaches it early (a predicted EV pulling the start
 *    forward) is drawn back down by a late load: the tick switches the slots back ON under the start
 *    target (lineReOnDue, ≤ FORCE_CHARGE_LINE_REON_MAX a night). Design A's drain-aware hold (a stop at
 *    ⌈L⌉ plus the drain to the close) closed under the line on 197 of 200 nights with a 7 kW EV plugging
 *    in 30 minutes before the close; the price of running to the close is the overshoot (~⌈L⌉ + 13 on
 *    average, emulated) — overnight energy stored, not lost.
 *    WHAT IT DOES NOT CARRY (lineForceChargeClose.test.ts, emulated, pinned): a late UNPREDICTED load that
 *    takes the grid cap after the start — the start was timed on a rate the pack then does not get. An
 *    11.52 kW EV (EV_MAX_LOAD_W's default) arriving 90 min before the close closes 73 of 200 year nights
 *    under the line; a 7 kW one from 120 min, 5; an ON 5 min late with a 7 kW EV from 90 min, 1. Slow
 *    packs at lines of 70-90% (8 / 35 at 70% of the rate). A cost-dominant night (cost mode, its own
 *    software stop) with a late EV at a line of 70-90% (5 to 15 of 140). Over its cells (⌈L⌉ + 10 or + 15; a
 *    7 kW EV from 60 or 90 min, an 11.52 kW one from 60; rounded and floored) 89 nights close under; the
 *    line-at-risk push ends at that stop (an OFF of ours) and reaches 30 of them: 49 end after the stop, and
 *    10 slow packs are still rising at the close (no OFF, not pushed).
 *    THE ON-READING LATCH — UNMEASURED on this plant (no per-slot readback has shown a slot that stops
 *    importing at its ceiling and keeps reading ON; 2026-09-18's slot state is the add-on's record): no
 *    re-ON keys on a slot reading ON, so per predicted-EV cell 0-65 of 200 year nights close under the
 *    line (0-72 with floored readings) and 52-140 of 140 at lines of 70-90% (lineForceChargeClose.test.ts
 *    PIN_ON_LATCH). No write rests on that shape. The real-time cover is the line-at-risk push
 *    (lineAtRiskPushDue): once a night, at least FORCE_CHARGE_LINE_AT_RISK_LEAD_MS before the close, it
 *    reaches every one of those nights, after the latch (and, on the measured latch, warns on none of the
 *    3,740 predicted-EV nights, which all hold — 202 before review 3 judged the trend only on readings taken
 *    after the last ON of ours took effect, a flat pool only at ⌈L⌉: lineTrendReference; 2 before Fix12 held a
 *    flat pool with every slot reading ON until the time left no longer covers the charge: lineFlatPushHeld);
 *    the shape, when seen, is logged once a night (lineOnReadingShape; on the record, across restarts), never on the measured latch.
 *    It also reaches most late unpredicted loads (69 of the 73 year nights under with the 11.52 kW EV from
 *    90 min); a load that only slows the charge leaves the pool rising and is not pushed.
 *    A RE-ON THE CLOUD ACCEPTS THAT NEVER TAKES EFFECT — UNMEASURED too (its readback check finds the slots still
 *    OFF): the trend reads past it (lineTrendReference, review 4), so the push goes on that check's own tick (Fix8 review 1:
 *    index.ts judges it there). Emulated (variant reOnInert) it reaches 174 of the 390 predicted-EV year nights that close
 *    under and 2,334 of 2,615 at lines of 70-90%; of the rest, 472 have their last check at or inside the push's lead, and
 *    25 have it on the last tick before the re-ON's cutoff with a re-ON left: that re-ON, due, holds the push, waits a tick
 *    (the check took this one) and meets the cutoff (a residual, stated).
 *    (review 5) An ON no write of ours explains in time — a re-ON applied a minute after its check, one all-OFF reading
 *    at the check, Charge Now switched on by a person after the push — is waited out (forceChargeLineOnSeenAtMs):
 *    emulated, the shape is logged on none of them, and a re-ON handed back rate-limited is never pushed as its gates inside
 *    its retry's spacing. (Fix8 review 1) The push judged on a check's own tick goes before a late apply can be seen, worded
 *    "has not taken effect" (23 of the late variant's 61 pushes on nights that held, 3 at a glitch: PIN_REVIEW5).
 *    (review 6) Nor is one lost: the push's hold counts the ticks (FORCE_CHARGE_TICK_MS). With each re-ON stamped 2 s after
 *    its tick, as index.ts stamps it, the retry is the 16th tick, and 30 hand-backs had neither it nor the push (25 of the
 *    146 nights under never reached); now every one of the 146 is (PIN_REVIEW6). And a person's ON the panel then stops at
 *    its ceiling is a stop of its own on the record, the one the morning names.
 *    (review 8) Rounds 5-7 tuned that hold's prediction, and each tuning opened the opposite window: a push saying "it does
 *    not try again tonight" and then the retry, or a hold for a tick that ran late onto the cutoff and then neither. By
 *    design now, every doubt goes to the push: it is held only while the retry's tick lands a full tick before the re-ON's
 *    cutoff, it is judged on the hand-back's own tick too (index.ts), and its words are true in every outcome — the add-on
 *    may try once more, or, where no tick can bring the retry (its spacing ends at or past the cutoff), its next try would
 *    come after the cutoff (reOnRetryPossible). Neither then needs the tick after a hold to bring neither before the cutoff
 *    (an OFF of ours ends both; a line no longer at risk is not pushed): lost (the in-flight lock held past it, a tick that
 *    throws, or an add-on restart: index.ts runs no tick at boot, so the first comes a tick after the start), a whole tick
 *    late, without a fresh, coherent panel reading (the panel missing from the device list, or stale: a lost tick for the
 *    hold, run for run), with the add-on's writes blocked (two panels, none pinned: every re-ON due is refused before its
 *    stamp, and holds the push — neither, while the block lasts: PIN_HANDBACK_AFTER, 6,071 of 86,400 hand-backs with the block from
 *    one of their first 18 ticks), or — the tick the retry is due — spent on the line ceiling lowering, after which (Fix8)
 *    the push is judged but the re-ON waits a tick, as after a lost one. A push may be followed by the retry. In the plant
 *    (stamps 2 s late): 433 'reOnRefused' pushes, 18 of them on the last tick before the cutoff (none there before), 378
 *    worded as no tick bringing the retry (none then retried), 25 of the other 55 then retried (PIN_REVIEW6). Swept at
 *    sub-second phases with drift, late reads and stamp lags (lineForceChargeAtRisk.test.ts PIN_HANDBACK_CADENCE): neither on
 *    none of 43,156 hand-backs, and on 5 of 86,400 with a tick lost, each the tick the last hold awaited (the same 5 with
 *    that tick stale, or spent on the lowering: PIN_HANDBACK_AFTER); with a restart after a hold, on 248 of the 7,800
 *    restarts that came after one (25,920 swept; 152 of 1,950 down 45 s), each one whose first tick after the start reads at
 *    or past the cutoff (PIN_HANDBACK_RESTART, Fix7 review 1: a residual, stated; review 2: over the restarts after a hold —
 *    a hand-back 15-17 min before the cutoff is pushed on its own tick, so a restart there comes after the push or retry).
 *    (A5) A NEAR-FULL LINE (⌈L⌉ 91-100: start target 95, ceiling 100) re-ONs, and is pushed, under 95 — under a line of
 *    96-100. Emulated (T18, the measured latch, 120 nights a cell): 3 / 19 / 41 near-full nights close under at baseline,
 *    with a 20 kWh EV predicted and with a 7 kW one all window (6 / 34 / 43 floored), and 30 of 30 at 70% of the rate;
 *    they fall inside the last 20 minutes or are still rising, and the push reaches none of them. The plan discloses
 *    every near-full night at 21:30; the morning account names the close. Not changed in A5 (a residual, stated).
 *    ★★★ (v1.205.0) A LATE SWITCH-ON AT THE WINDOW OPEN. A start the plan times inside the window carries its own slack (⌈L⌉ + 5,
 *    timed to the close less FORCE_CHARGE_MIN_RUN_MS); a start AT the open carries none, and the ON cannot come at the open: the
 *    reserve write applies on the first tick at or after it (APPLY_LEAD_MS 0), the ON waits for that write's readback and the
 *    panel ceiling's (reserveRideReady, the ceiling sync), and a Core that does not take it is re-issued only after its readback
 *    grace (FORCE_CHARGE_ON_VERIFY_AFTER_MS). 2026-11-10: the open 23:00:00, the ON 23:02:47, the re-issue 23:18:47, every Core
 *    reading ON 23:19:47. So the plan CLAIMS a line night only where its walk holds the line both on the median and with nothing
 *    charging before each whole ON minute up to the open + FORCE_CHARGE_OPEN_ALLOWANCE_MS, its reach counted from that minute
 *    (nightChargeAdvisor.ts expectedBuyFromPlan assuredClosePct); otherwise it discloses it ('lateStart') and the force-charge runs
 *    as before. Nothing here reads the claim: no write, timing or start moves. WHAT IT STILL DOES NOT CARRY (unpushed, as a
 *    mid-window flip of the served plan is not pushed): a shape worse than every Core switching on at the allowance's end — a
 *    ceiling re-sync beside a late Core, a re-ON that takes late — and an unpredicted load. A Core that never takes the ON is
 *    pushed (the ON-failure push), and a refused ceiling is (the declined start).
 * The measured capacity scale never reaches this module: the record carries one whole percent (⌈L⌉), a
 * plan output like the setpoint (runwayBasisContracts.test.ts pin 6).
 *
 * ★★★ SAFETY RAILS (each pinned by nightForceCharge.test.ts + the committed harness):
 *  - ON only rides a night whose reserve write was applied AND readback-verified, so
 *    it inherits every reserve guard (mode, cancel window, vitals, coherence,
 *    multi-panel block) and only runs when the write path is demonstrably working.
 *    v1.200.1 — or, on a record with a line ask, a reserve that already read the target
 *    behind those same guards (reserveStandingAtMs) AND reads it, fresh, on the ON's own
 *    tick (reserveRideReady, ForceChargeOpts.reservePct). No reserve write proves the
 *    path on such a night: the ceiling sync or the ON may be its first device write, and
 *    the ON's own readback, re-issue and failure push cover it.
 *  - ON needs grid KNOWN present, a live slot readback, and no slot already ON (an
 *    operator's Charge Now is theirs — we never take ownership of it).
 *  - WRITE-AHEAD: the slots are persisted BEFORE the ON writes, so a lost
 *    confirmation can never orphan a force-charge — the OFF covers every attempt.
 *  - OFF is MODE-INDEPENDENT and ENABLE-INDEPENDENT (a force-charge we started must
 *    stop even if the feature is disabled mid-night), and fires on: window
 *    end, a cancelled night, the reserve revert, grid loss (either signal), the
 *    feature being disabled, or MAX_RUN elapsing (a corrupted window can never
 *    hold it on); and (R1) the on-peak guard, an hour before the on-peak period
 *    after the window when that comes first, and a reserve that settled as someone
 *    else's (nightChargeActuator.foreignStep).
 *  - ★★ R1 — THE ON-PEAK GUARD. The ceiling sync, the ON and the ON re-issue are raises:
 *    none is issued past writeWindowEndMs (the window close, or an hour before the
 *    stamped on-peak start, whichever is sooner), and the just-in-time start counts back
 *    from it. The wall-clock OFF deadline is capped ON_PEAK_PAGE_LEAD_MS before on-peak,
 *    and blind OFF re-sends stop at the next charge window's open (blindResendStopMs).
 *    The overnight window closes eleven hours before on-peak: none of this moves a night
 *    that goes to plan.
 *  - OFF is readback-verified, re-issued, then escalated — and verification KEEPS
 *    RUNNING after the escalation, so the record resolves the moment the slots read
 *    OFF (fixed from the app) instead of wedging.
 *  - armFromPlan refuses to bury a night whose force-charge never verified OFF.
 *  - The v1.84.0 Charge Now responder PUSHES on an on-peak grid draw with force-charge
 *    ON, whoever switched it on. It only switches it OFF in CHARGE_NOW_RESPONSE=
 *    supervised — live it is advisory, so it is a signal, not a backstop.
 *  - The OFF side outlives NIGHT_CHARGE_ADVISOR_ENABLED=false (a separate safety tick
 *    in index.ts), keeps re-issuing OFF every 15 min after the escalation, and
 *    escalates audibly.
 *  - ★★★ v1.168.0 — a WALL-CLOCK DEADLINE (forceChargeOffDeadlineMs). Every other
 *    escalation needs a live readback or an accepted OFF: a panel whose readback stays
 *    stale, or a cloud that keeps rejecting the OFF, left the verify loop waiting
 *    forever in silence. The deadline needs only the clock — past it, a force-charge
 *    of ours not verified OFF escalates audibly, and index.ts runs it even when the
 *    panel is missing from the device list.
 *  - ★★ v1.186.0 — ON is readback-verified too (section 2b). Before it, only the reserve,
 *    the OFF and the ceiling were: an ON the cloud rejected, or accepted while the panel
 *    ignored it (the 2026-08-16 phantom-write class, seen on backupReserveSoc), bought
 *    nothing above the reserve, the software stop never fired, and 05:00 logged a clean
 *    "OFF VERIFIED". Now every slot we switched ON must READ FORCE_CHARGE_ON on a live
 *    readback (a slot whose Core already sits at the panel's ceiling is exempt — the panel
 *    switches that one off itself); otherwise ON is re-issued once, then a warning is
 *    logged and pushed. It sits strictly AFTER the OFF triggers, re-issues nothing inside
 *    FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the window end, and an OFF is never held by the
 *    per-slot cooldown an ON took, so it cannot delay the window-end OFF or the deadline;
 *    it decides nothing on a stale readback.
 */

import {
  APPLY_LATE_MS, RESERVE_WRITE_MAX_PCT, PANEL_RESERVE_HOLD_UNDERSHOOT_PCT, armedForceChargeCeilingPct, clampReserveTarget, type NightActuationState,
  writeWindowEndMs, ON_PEAK_PAGE_LEAD_MS, REVERT_VERIFY_AFTER_MS, REVERT_DEADLINE_HOLD_MAX_MS, readBeforeWrite, undoStillOurs,
} from './nightChargeActuator.js';
import type { ForceChargeCommands } from './settingsDrift.js';
import { FORCE_CHARGE_CEILING_MIN_PCT, FORCE_CHARGE_CEILING_MAX_PCT, SHP2_SOURCE_SLOTS } from './hwSpec.js';
import { limits } from './limits.js';
import { coreLabel, coreNumber } from './topology.js';
import { POOL_OUT_SENSOR_FRESH_MS, type PoolOutRead } from './poolOut.js';

/** The panel's documented force-charge ceiling range (`foceChargeHight`): 80..100, a hardware fact
 *  (hwSpec.ts since v1.191.0), re-exported here for the existing importers. */
export { FORCE_CHARGE_CEILING_MIN_PCT, FORCE_CHARGE_CEILING_MAX_PCT };
/** Every SHP2 source slot, 1..SHP2_SOURCE_SLOTS: the slots a force-charge of ours may have switched. */
const ALL_SOURCE_SLOTS: readonly number[] = Array.from({ length: SHP2_SOURCE_SLOTS }, (_, i) => i + 1);
/** Don't START a force-charge this close to the window end — it would buy
 *  nothing and cost two writes. */
export const FORCE_CHARGE_MIN_RUN_MS = 20 * 60_000;
/** v1.167.0 — the rate the just-in-time start PLANS with. Deliberately below the ~15 kW
 *  into the pack measured on 2026-09-16, because an EV charging at the same time shares
 *  the grid input: faster than planned arrives early and drains a few minutes, slower
 *  arrives short. v1.169.0: only the FALLBACK, when the live rate (forceChargeRateKw) is
 *  unknown — no fresh panel reading of the house load, or no grid cap configured. */
export const FORCE_CHARGE_PLAN_RATE_KW = 10;
/** v1.169.0 — the charge rate is NOT a fixed figure: the panel caps its total GRID IMPORT
 *  and the house draws from the same cap, so the pack gets what the house leaves.
 *  Measured 2026-09-18 01:10-03:25: grid pinned at 19.0-19.1 kW while the house moved
 *  1.3-4.0 kW, and the pack took (19.1 − house) × ~0.93 (13.8-17.0 kW); 2026-08-02, with
 *  the EV drawing (panel load 14.0 kW), the pack took ~2.8 kW = (17 − 14) × 0.927. The
 *  start is timed from forceChargeRateKw with ARB_GRID_INPUT_CAP_KW (17, the conservative
 *  coexistence figure) and the LIVE house load; this floor keeps a house drawing past
 *  the cap from producing a zero or negative rate — the start must then come NOW (the
 *  pack gets almost nothing), never fall back to a faster fixed rate that starts late. */
export const FORCE_CHARGE_MIN_RATE_KW = 1;
/** v1.170.0 — the least each connected Core has been SEEN to take into its pack: on
 *  2026-09-18 three took ~17.8 kW at the grid (≈ 5.5 kW each after the charge leg) while
 *  the grid cap, not the Cores, was the limit. A Core's own input limit is higher: one
 *  charging while another had not taken its ON took its full 7.2 kW rating
 *  (chargeWattPower; 2026-10-05, 10-06, 10-14, 10-16, 11-10). This lower figure is kept on
 *  purpose: with fewer Cores connected (one out for a pack swap) the live rate is bounded
 *  by slots × this, so the start comes earlier rather than the night ending short. With
 *  all three it never binds (17 × 0.927 = 15.8 < 16.5). */
export const FORCE_CHARGE_PROVEN_KW_PER_SLOT = 5.5;
/** v1.191.0 (H1) — the per-Core rate in use: FORCE_CHARGE_KW_PER_CORE when it is set above 0, else
 *  the proven FORCE_CHARGE_PROVEN_KW_PER_SLOT. Read per call (limits.ts). */
export function forceChargeKwPerCore(): number {
  return limits.forceChargeKwPerCore ?? FORCE_CHARGE_PROVEN_KW_PER_SLOT;
}
/** v1.173.0 — the pre-v1.173 fixed grid-side charge cap, kept only as the fallback when the
 *  connected-Core count is unknown (the historical `chChargeWatt` reading). */
export const LEGACY_CHARGE_CAP_KW = 7.2;

/**
 * v1.173.0 — PURE. The planner's GRID-side charge cap. `ARB_CHARGE_CAP_KW` > 0 is an owner
 * override; 0 (the new default) is AUTO: connected Cores × what each is proven to take into
 * its pack, back through the charge leg — the same model the force-charge start uses, so
 * the plan and the charge can no longer disagree. The home load is NOT subtracted here:
 * the planner already takes min(this, ARB_GRID_INPUT_CAP_KW − the hour's load). The fixed
 * 7.2 kW under-stated the ~15 kW the pack actually takes (2026-09-16/18), so every plan
 * announced a lower target than the night reached. Unknown Core count ⇒ the legacy 7.2.
 */
export function planChargeCapKw(optionKw: number, connectedSlots: number | null, legEff: number): number {
  if (Number.isFinite(optionKw) && optionKw > 0) return optionKw;
  if (connectedSlots == null || !Number.isInteger(connectedSlots) || connectedSlots < 1) return LEGACY_CHARGE_CAP_KW;
  if (!Number.isFinite(legEff) || !(legEff > 0)) return LEGACY_CHARGE_CAP_KW;
  return (Math.min(SHP2_SOURCE_SLOTS, connectedSlots) * forceChargeKwPerCore()) / legEff;
}
/**
 * v1.191.0 (H2) — PURE apart from the option read. The rate the just-in-time start plans with when
 * the live rate is unknown: the fixed FORCE_CHARGE_PLAN_RATE_KW while FORCE_CHARGE_KW_PER_CORE is
 * unset or the connected-Core count is unknown (today's behaviour), else connected slots × that
 * rate (pack side, as forceChargeRateKw's bound).
 */
export function planRateFallbackKw(slotCount?: number | null): number {
  const perCore = limits.forceChargeKwPerCore;
  if (perCore == null || slotCount == null || !Number.isInteger(slotCount) || slotCount < 1) return FORCE_CHARGE_PLAN_RATE_KW;
  return Math.min(SHP2_SOURCE_SLOTS, slotCount) * perCore;
}
/**
 * v1.200.0 (Fix13) — PURE apart from the option read. A rate a line night's plant can deliver, for the two figures that must not run ahead
 * of it (lineFlatPushHeld's gate, lineDeclinedLatestStartMs's time) and read by nothing else: the fixed FORCE_CHARGE_PLAN_RATE_KW, bounded
 * by connected slots × the per-Core rate; the plan rate with the slots unknown. FORCE_CHARGE_KW_PER_CORE never raises it above 10 kW,
 * as planRateFallbackKw's slots × that rate would: a higher rate opens the gate later. It carries no house, no EV and no grid cap
 * (lineFlatPushHeld says why). Unset, 3 Cores and 2 are min(10, 16.5) and min(10, 11): the same 10 kW.
 */
export function lineDeliverableRateKw(slotCount?: number | null): number {
  if (slotCount == null || !Number.isInteger(slotCount) || slotCount < 1) return FORCE_CHARGE_PLAN_RATE_KW;
  return Math.min(FORCE_CHARGE_PLAN_RATE_KW, Math.min(SHP2_SOURCE_SLOTS, slotCount) * forceChargeKwPerCore());
}
/** v1.167.0 — added to the computed lead: readback latency, the ramp, the first tick. */
export const FORCE_CHARGE_JIT_BUFFER_MS = 15 * 60_000;
/** Hard backstop: no force-charge of ours may outlive this, whatever the window says. */
export const FORCE_CHARGE_MAX_RUN_MS = 7 * 3_600_000;
/** Readback grace after an OFF write before it counts as not-taken. ★ It MUST
 *  exceed FORCE_CHARGE_COOLDOWN_MS (5 min, ecoflow/commands.ts): the re-issue goes
 *  through the same per-slot cooldown, so a shorter grace makes every retry come
 *  back rate-limited — spending the retry budget on writes that never reach the
 *  panel, and escalating a force-charge that was merely slow to read back. */
export const FORCE_CHARGE_OFF_VERIFY_AFTER_MS = 6 * 60_000;
export const FORCE_CHARGE_OFF_MAX_RETRIES = 2;
/** v1.186.0 — readback grace after an ON write before a slot still reading OFF counts as
 *  not-taken. It MUST exceed the 5-min per-slot cooldown, or the one re-issue comes back
 *  rate-limited and is spent on a write that never reached the panel. (2026-09-23: the drift
 *  watch saw OFF→ON ~3 min after the ON.)
 *  v1.187.12 — 15 min (was 6). On 2026-10-05 and 10-06 a slot was re-issued at +7 min and
 *  given up at +14 min. That was read then as a charging slot whose readback lagged; the
 *  recorder (re-read 2026-11-11) shows the 10-06 slot at 0 W and flat at 52% throughout, the
 *  other two at their 7.2 kW rating — its ON had not taken. Every force-charge since 10-05
 *  has had a Core at 0 W after its first ON; on 10-14, 10-16 and 11-10 this re-issue at
 *  +15 min recovered it. The give-up comes at +30 min. It is the longest grace the
 *  window-end cutoff allows (FORCE_CHARGE_ON_RETRY_CUTOFF_MS ≥ cooldown + this, pinned in
 *  edges.test.ts). A start at the window open counts this lead in its claim
 *  (FORCE_CHARGE_OPEN_ALLOWANCE_MS). */
export const FORCE_CHARGE_ON_VERIFY_AFTER_MS = 15 * 60_000;
/** v1.186.0 — ON is re-issued ONCE; still not applied after that ⇒ the warning. */
export const FORCE_CHARGE_ON_MAX_RETRIES = 1;
/** v1.186.0 — no ON re-issue this close to the window end: the warning instead. It is the
 *  start's own "not worth starting" margin, and it MUST be at least the per-slot write
 *  cooldown (5 min, ecoflow/commands.ts) plus FORCE_CHARGE_ON_VERIFY_AFTER_MS, so a re-issue
 *  can never sit in front of the window-end OFF on the same slot, and its PUT (undici's
 *  300 s default) can never hold the actuation lock across the window end. */
export const FORCE_CHARGE_ON_RETRY_CUTOFF_MS = FORCE_CHARGE_MIN_RUN_MS;
/** v1.214.0 — the per-slot write cooldown (FORCE_CHARGE_COOLDOWN_MS, ecoflow/commands.ts), mirrored here because this
 *  module imports no I/O module; forceChargeOnEarly.test.ts E1 pins the two equal. A Charge Now write to a slot inside it comes
 *  back rate-limited: it never reaches the panel. */
export const FORCE_CHARGE_ON_WRITE_COOLDOWN_MS = 5 * 60_000;
/** v1.214.0 — the EARLY re-issue: this long after the ON's writes finished, a slot of ours still reading OFF is sent the ON
 *  again, once, before the re-issue at FORCE_CHARGE_ON_VERIFY_AFTER_MS (which stays). 21 nights to 2026-12-11: on 10 of 20
 *  force-charged nights a slot missed the first ON; a slot that takes it reads ON within 1-2 min; the 15-min re-issue
 *  recovered 12 of 13. It MUST exceed the cooldown by a tick (the actuation tick's 60 s, FORCE_CHARGE_TICK_MS), so the
 *  early write is never rate-limited by the ON's own (each slot's cooldown starts when its ON write goes out, before the
 *  finish this is measured from). Pinned in forceChargeOnEarly.test.ts E1. */
export const FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS = 6 * 60_000;
/** v1.214.0 — the early re-issue goes only while less than this has passed since the ON's writes finished: the re-issue
 *  FORCE_CHARGE_ON_VERIFY_AFTER_MS after them then starts at least FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS after the early
 *  one, past its cooldown by a tick. A tick that comes later (a stale readback, the grid unknown, red vitals, the write
 *  block) sends no early re-issue: the 15-min one is then the only one. */
export const FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS = FORCE_CHARGE_ON_VERIFY_AFTER_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS;
/** After the escalation the OFF keeps being re-issued on this cadence for as long
 *  as a live readback shows one of our slots ON. Escalation changes how LOUDLY we
 *  report, never WHETHER we keep switching it off — the 2026-08-04 buy ran for hours. */
export const FORCE_CHARGE_OFF_PERSIST_EVERY_MS = 15 * 60_000;
/** A ceiling (foceChargeHight) write must read back before ON may rely on it; above
 *  the 5-min command cooldown for the same reason as the OFF grace. */
export const FORCE_CHARGE_CEILING_VERIFY_AFTER_MS = 6 * 60_000;
export const FORCE_CHARGE_CEILING_SYNC_RETRIES = 1;
export const FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS = 2;
/** v1.225.0 — for this long after the night has lowered the panel's charge ceiling an answer can still show the panel's own value: the order is under way,
 *  and the time an answer was sent is known to some seconds only. On the nights on record the lowered one was read back within one to three minutes. */
export const FORCE_CHARGE_CEILING_UNDER_WAY_MS = 3 * 60_000;
/** v1.225.0 — and for this long after an order to switch the slots on an answer can still show them off: as long as the night itself waits before it
 *  sends a switch-on again (FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS; a slot that takes the order reads ON one to two minutes after it). */
export const FORCE_CHARGE_ON_UNDER_WAY_MS = 6 * 60_000;
/** v1.168.0 — the wall-clock deadline: this long after the first OFF, or this long after
 *  the window closes, whichever is LATER. The later of the two keeps a 3 a.m. target OFF
 *  that is merely slow to verify from waking the house — force-charge left on inside the
 *  cheap window costs nothing extra — while one still on an hour into the morning is
 *  buying at the off-peak rate and heading for the on-peak one. */
export const FORCE_CHARGE_OFF_DEADLINE_AFTER_OFF_MS = 30 * 60_000;
export const FORCE_CHARGE_OFF_DEADLINE_AFTER_WINDOW_MS = 60 * 60_000;
/** v1.173.0 — blind (no-readback) OFF re-sends stop this long after the first OFF. Beyond it
 *  a panel still dark for half a day is more likely to be carrying an operator's manual Charge
 *  Now than ours, and a blind OFF would switch that off. The escalation has already paged. */
export const FORCE_CHARGE_BLIND_RESEND_MAX_MS = 12 * 3_600_000;
/** v1.173.0 — a deadline page silenced by broadcast quiet hours is re-spoken this often
 *  (audible only — the push already went) until it is heard, at most this many times. */
export const FORCE_CHARGE_DEADLINE_REPAGE_MS = 30 * 60_000;
export const FORCE_CHARGE_DEADLINE_REPAGE_MAX = 16;

export type ForceChargeOffReason =
  | 'windowEnd' | 'cancelled' | 'reverted' | 'gridLoss' | 'disabled' | 'maxRun' | 'target'
  /** The on-peak guard: an hour before the on-peak period that follows the window, when that
   *  comes before the window close (nightChargeActuator.writeWindowEndMs). */
  | 'onPeakGuard'
  /** The reserve settled as someone else's (nightChargeActuator.foreignStep): the night's
   *  write no longer holds it, so the force-charge riding it stops too. */
  | 'foreign';

export interface ForceChargeOpts {
  /** Feature gate — see forceChargeEnabled. Gates ONLY the start. v1.200.0 — the COST force-charge's
   *  gate; the line's is `lineEnabled`, and the mode is composed from both every tick (forceChargeModeOf). */
  enabled: boolean;
  /** v1.227.0 — night charging is switched off, and what is left of the night is taken back: the panel's ceiling only while it reads what the night
   *  set it to (step 3), and past the two tries of a night that another one follows. */
  undoOnly?: boolean;
  /** v1.200.0 — the outage-line force-charge's gate (lineForceChargeEnabled: a write mode; never the
   *  backup leg), read LIVE each tick. Absent ⇒ false: a record with a line ask rides the cost gate alone. */
  lineEnabled?: boolean;
  /** Live grid presence (null = unknown). ON needs true; OFF fires on false. */
  gridPresent: boolean | null;
  /** SHP2 `gridSta` read directly: connected is `=== 1` ONLY (2 is islanded/EPS, 0 is
   *  absent; docs/reference/02-1-cloud-protocol-and-snapshot.md “Backup pool + grid
   *  presence”). Anything else is an independent grid-loss
   *  signal that turns force-charge OFF even if the resolver disagrees. */
  gridStaLost: boolean;
  /** Live readback of the panel's force-charge ceiling (foceChargeHight); null = no
   *  fresh reading. ON waits until it reads the night's ceiling. */
  ceilingReadbackPct: number | null;
  /** v1.228.0 — the panel has read the limit last ordered since that order: another value now is somebody's, not a refusal. Absent: not known to have. */
  ceilingTaken?: boolean;
  /** Slots whose LIVE readback reads FORCE_CHARGE_ON; null = no fresh readback. */
  slotsOn: number[] | null;
  /** v1.225.0 — when the panel sent the answer that `slotsOn` and `ceilingReadbackPct` are read from (readBeforeWrite); absent: not said. */
  slotsReadAtMs?: number | null;
  /** v1.200.1 — the reserve (backupReserveSoc) from the SAME fresh readback as slotsOn; null = no fresh number. Read on a stood night
   *  alone (reserveStandingAtMs), by strict equality with the target, on the tick of the ceiling sync and the ON. Absent ⇒ no reading. */
  reservePct?: number | null;
  /** Slots physically connected (hwConnect) — the candidates for ON. v1.209.0 — while the tick leaves a slot out for
   *  the pool alarm, the connected slots LESS those (forceChargePoolSlots.targets); the slots left out come in
   *  `poolOutSlots`. */
  connectedSlots: number[];
  /** Host vitals critical — no new device writes from a struggling process. */
  vitalsRed: boolean;
  /** Live SoC coherence verdict (I11). */
  socCoherent: boolean;
  /** v1.167.0 — live pool SoC (null unless fresh AND coherent): times the start and
   *  ends the charge at the target. Unknown never starts one; it never stops one early. */
  poolSocPct: number | null;
  /** v1.167.0 — live pool size (kWh), for the kWh the target still needs. */
  fullKwh: number | null;
  /** v1.169.0 — the charge rate into the pack the start is timed with (forceChargeRateKw:
   *  the grid-import cap less the live house load). Absent/null ⇒ FORCE_CHARGE_PLAN_RATE_KW. */
  chargeRateKw?: number | null;
  /** v1.169.0 — pack kWh the EV will DISPLACE in the rest of tonight's window: the planner's
   *  predicted (P90) EV energy inside the window × the charge leg. The EV draws from the
   *  same grid cap, so every grid kWh it takes is a kWh the pack does not get. A reading
   *  taken before the car plugs in cannot see it; this does. Absent/null ⇒ 0. */
  evDisplacedKwh?: number | null;
  /** v1.186.0 — each slot's live Core SoC (Shp2EnergySource.batteryPercentage), keyed by
   *  slot, from the SAME fresh readback as slotsOn. The ON verify exempts a slot whose Core
   *  already sits at the panel's ceiling. Absent/null/missing slot ⇒ no exemption. */
  slotSocPct?: Readonly<Record<number, number | null>> | null;
  /** v1.209.0 — the slots of this panel left out of the force-charge because the pool alarm names their Core out of
   *  the backup pool (forceChargePoolSlots.leftOut): never a candidate for ON or for a line night's re-ON (the
   *  decision takes them out of `connectedSlots` itself, whatever list it is handed), never re-issued, and not a
   *  failure of the ON while another slot of ours IN THE POOL reads ON; such a slot reading ON is itself no proof
   *  that the ON took (verifyForceChargeOn). Absent/null/[] ⇒ none. */
  poolOutSlots?: readonly number[] | null;
  /** v1.209.0 — the Cores the charge rate may be timed for (forceChargePoolSlots.rateCount): fewer than the ON's
   *  slots while the pool alarm counts out a slot it has not named, or names one on a verdict the ON does not act
   *  on. It bounds the count the FALLBACK rate of the start takes (the live rate, `chargeRateKw`, already carries
   *  it). It never raises that count. Absent, null or not a whole number of 1 or more ⇒ the ON's own slot count,
   *  as before. */
  rateSlotCount?: number | null;
  /** The open of the next charge window after this night's (the latest plan's window, when it
   *  opens after this one closes). Blind OFF re-sends stop there at the latest
   *  (blindResendStopMs): past it a force-charge reading ON may be the next window's own.
   *  Absent/null ⇒ unknown: FORCE_CHARGE_BLIND_RESEND_MAX_MS alone bounds them. */
  nextLegOpenMs?: number | null;
  /** v1.191.0 (S6, plan 3.4 W5) — the run backstop of the tariff in effect (nightSchedule.ts
   *  forceChargeMaxRunMs: FORCE_CHARGE_MAX_RUN_MS on the APS preset, max(7 h, the plan's nominal
   *  cheap window + 1 h) otherwise). It comes from the tariff, never from the armed window, so a
   *  corrupted window still cannot hold a force-charge on. Absent/null ⇒ FORCE_CHARGE_MAX_RUN_MS. */
  maxRunMs?: number | null;
}

export type ForceChargeAction =
  /** `why` — v1.166.0: set whenever the START is declined, so "chose not to" is
   *  distinguishable from "broke" in the log. Absent on the OFF/verify waits. */
  | { kind: 'none'; why?: string }
  /** Write foceChargeHight; `prior` is the panel's own value, kept for the restore. */
  | { kind: 'syncCeiling'; pct: number; prior: number | null }
  /** Put the panel's own ceiling back once tonight is done with it. */
  | { kind: 'restoreCeiling'; pct: number; lastAttempt: boolean }
  | { kind: 'ceilingRestored' }
  | { kind: 'on'; slots: number[] }
  /** v1.186.0 — a live readback shows every slot of ours ON; `atCeiling` = the slots
   *  exempted because their Core already sits at the panel's ceiling.
   *  v1.209.0 — `outOfPool` = EVERY slot of ours the pool alarm names out of the backup pool
   *  (ForceChargeOpts.poolOutSlots), whatever its Charge Now reads: present only when there is one, and such a
   *  slot is never listed in `atCeiling`, whatever its Core reads. The verdict itself rests on a slot IN the pool
   *  reading ON. */
  | { kind: 'onVerified'; atCeiling: number[]; outOfPool?: number[] }
  /** v1.186.0 — slots still reading OFF past the ON grace: re-issue ON to them, once. */
  | { kind: 'onRetry'; slots: number[] }
  /** v1.214.0 — slots still reading OFF FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS after the ON's writes: re-issue ON to them
   *  early, once (forceChargeOnEarlyRetryDue). Not counted against FORCE_CHARGE_ON_MAX_RETRIES; never a failure. */
  | { kind: 'onEarlyRetry'; slots: number[] }
  /** v1.200.0 (review) — a LINE night after a verified ON: these slots of ours read OFF (the panel switches
   *  a slot off by itself at its ceiling, and it stays off) and the pool has fallen back under the start
   *  target. Switch them back ON (at most FORCE_CHARGE_LINE_REON_MAX a night; lineReOnDue). */
  | { kind: 'lineReOn'; slots: number[] }
  /** v1.200.0 (review 2) — a line re-ON's readback check, FORCE_CHARGE_ON_VERIFY_AFTER_MS after it, as the first ON
   *  has: `slots` the re-ON switched, `notApplied` those still reading OFF (their Cores under the panel's ceiling)
   *  — [] when it took effect (lineReOnCheckDue). Writes nothing. */
  | { kind: 'lineReOnChecked'; slots: number[]; notApplied: number[] }
  /** v1.186.0 — still not ON after the re-issue: warn + push (once; the record keeps
   *  watching, and a late apply still stamps onVerified). `noRetry` — the re-issue was
   *  skipped because the window end was too close (FORCE_CHARGE_ON_RETRY_CUTOFF_MS). */
  | { kind: 'onFailed'; slots: number[]; noRetry?: boolean }
  | { kind: 'off'; slots: number[]; reason: ForceChargeOffReason }
  | { kind: 'offVerified' }
  /** `unconfirmed` — v1.168.0: re-sent with NO live readback (after the escalation). */
  | { kind: 'offRetry'; slots: number[]; unconfirmed?: boolean }
  /** `deadline` — v1.168.0: raised by the wall-clock deadline, not the retry budget.
   *  `unconfirmed` — no live readback, so the slots are the ones we switched on, not
   *  ones seen ON: the alarm must say "could not confirm", never "still reads ON". */
  /** `repage` — v1.173.0: re-speak a deadline page quiet hours silenced (audible only). */
  | { kind: 'offFailed'; slots: number[]; deadline?: boolean; unconfirmed?: boolean; repage?: boolean };

/**
 * The feature gate. Wired to options the owner ALREADY set rather than a new one:
 * `ARB_OBJECTIVE=cost` with `ARB_COST_MAX_SOC_PCT` above the reserve ceiling is
 * precisely "buy cheap overnight energy past the reserve". The kill switch is
 * setting ARB_COST_MAX_SOC_PCT to 50 or below (or NIGHT_CHARGE_MODE=advisory).
 */
export function forceChargeEnabled(i: {
  mode: 'advisory' | 'supervised' | 'auto';
  objective: 'cost' | 'resilience';
  costMaxSocPct: number;
  reserveWriteMaxPct: number;
}): boolean {
  return i.mode !== 'advisory'
    && i.objective === 'cost'
    && Number.isFinite(i.costMaxSocPct)
    && i.costMaxSocPct > i.reserveWriteMaxPct;
}

/** The ceiling to sync onto the panel: the night's target clamped into the device's
 *  documented range. v1.167.0: below 80 the panel's 80 is a BACKSTOP — the software
 *  stop ends the charge at the target, and the panel caps a stop that fails. */
export function desiredForceChargeCeilingPct(costMaxSocPct: number): number {
  return Math.min(FORCE_CHARGE_CEILING_MAX_PCT,
    Math.max(FORCE_CHARGE_CEILING_MIN_PCT, Math.round(costMaxSocPct)));
}

/** v1.200.0 — H, the headroom of the outage-line force-charge: its start is timed to ⌈L⌉ + H at the close
 *  less FORCE_CHARGE_MIN_RUN_MS, and its panel ceiling is at least ⌈L⌉ + 2H. (A5) A line is armed whatever its
 *  ask: where ⌈L⌉ + 2H > 100 it runs as a 90% line does (start target 100 − H, panel ceiling 100), and the plan
 *  discloses it (nightChargeAdvisor.ts cushionEnvelopeReason 'nearFull'). */
export const FORCE_CHARGE_LINE_HEADROOM_PCT = 5;

/** v1.200.0 (review) — the LINE re-ONs a night may spend (lineReOnDue). The panel switches a slot's Charge
 *  Now OFF by itself as its Core reaches the force-charge ceiling, and does not switch it back on
 *  (read with the panel-side classifier: 2026-09-23, ch1 at 04:19 and ch3 at 04:30; 2026-10-02, slots 2 and 1
 *  at 04:24-04:25. 2026-09-18's 90 → 86% after the ceiling is consistent with it, but that night's slot state
 *  is the add-on's record, not a readback). A slot that keeps reading ON at its ceiling and stops importing
 *  (the ON-reading latch) has never been measured here: no write rests on it — the line-at-risk push
 *  (lineAtRiskPushDue) and a once-a-night log line (lineOnReadingShape) cover it. An early
 *  start (a predicted EV) can reach the ceiling hours before the close; a load that arrives after that
 *  draws the pool back down. Two re-ONs cover a second latch on a long night (lineForceChargeClose.test.ts). */
export const FORCE_CHARGE_LINE_REON_MAX = 2;

/** v1.200.0 (review 2) — a re-ON budget in words ("twice"), for the texts that say the add-on switches Charge Now
 *  back on after the panel's own stop "at most twice" (the rationale, the evening push; the card mirrors it). PURE. */
export function lineReOnTimesWords(n: number): string {
  return n === 1 ? 'once' : n === 2 ? 'twice' : `${n} times`;
}

/**
 * v1.200.0 — the outage-line force-charge's gate: any write mode (supervised or auto). Not the cost
 * objective, not ARB_COST_MAX_SOC_PCT: those gate the COST force-charge only (forceChargeEnabled). The
 * off switches are NIGHT_CHARGE_MODE advisory and the per-night cancel. A backup leg never rides it
 * (chargeWindows.legForceChargeEligible). PURE.
 */
export function lineForceChargeEnabled(i: { mode: 'advisory' | 'supervised' | 'auto' }): boolean {
  return i.mode !== 'advisory';
}

/** v1.200.0 — the two force-charge gates as they read NOW (index.ts forceChargeOn / lineForceChargeOn). */
export interface ForceChargeGates { cost: boolean; line: boolean }

/** v1.200.0 — the force-charge a tick runs (forceChargeModeOf). */
export type ForceChargeMode =
  | { kind: 'cost'; targetPct: number; panelCeilingPct: number }
  | { kind: 'line'; targetPct: number; askPct: number; startTargetPct: number; panelCeilingPct: number };

/**
 * v1.200.0 — PURE. The force-charge a record rides under the LIVE gates:
 *  - the cost force-charge rides when its gate is on and its ceiling is above the reserve maximum;
 *  - the line rides when its gate is on and the record carries a line ask;
 *  - LINE mode, unless the cost stop already reaches ⌈L⌉ + 2H: the target is max(cost, ⌈L⌉) (the ask
 *    alone with the cost gate off — never the cost ceiling), the start is timed to max(target, ⌈L⌉ + H),
 *    and the panel ceiling is desiredForceChargeCeilingPct(max(target, ⌈L⌉ + 2H)); (A5) a line within 2H of a
 *    full pool (⌈L⌉ + 2H > 100) starts to 100 − H under a 100 ceiling, as a 90% line does — a start target at or
 *    above the ceiling would leave the re-ON (lineReOnDue, under the start target) no band to re-ON from;
 *  - else COST mode: today's force-charge exactly;
 *  - null: neither rides.
 * One stored target for both would let a cost ceiling outlive its own kill switch, and lower the
 * night's target below today's on a restart with the option changed (critique A R4).
 */
export function forceChargeModeOf(
  s: Pick<NightActuationState, 'forceChargeCeilingPct' | 'forceChargeLineAskPct'>,
  gates: ForceChargeGates,
): ForceChargeMode | null {
  const c = s.forceChargeCeilingPct;
  const costOk = gates.cost && c != null && Number.isFinite(c) && c > RESERVE_WRITE_MAX_PCT;
  const ask = s.forceChargeLineAskPct;
  const lineOk = gates.line && ask != null && Number.isFinite(ask) && ask > RESERVE_WRITE_MAX_PCT;
  const H = FORCE_CHARGE_LINE_HEADROOM_PCT;
  if (lineOk && !(costOk && forceChargeStopPct(c!) >= ask! + 2 * H)) {
    const t = costOk ? Math.max(c!, ask!) : ask!;
    return {
      // A5 — a line within 2H of a full pool (or above it: ⌈L⌉ is at most 100) runs as a 90% line does: start target
      // 100 − H, panel ceiling 100. A start target at the ceiling would leave the re-ON nothing to re-ON from.
      kind: 'line', targetPct: t, askPct: ask!, startTargetPct: ask! + 2 * H > 100 ? 100 - H : Math.max(t, ask! + H),
      panelCeilingPct: desiredForceChargeCeilingPct(Math.max(t, ask! + 2 * H)),
    };
  }
  if (costOk) return { kind: 'cost', targetPct: c!, panelCeilingPct: desiredForceChargeCeilingPct(c!) };
  return null;
}

/** v1.200.0 — PURE. Whether either force-charge may ride the record at all under these gates: the cost
 *  gate (today's `enabled`), or the line gate on a record with a line ask. A record with no ask reads
 *  exactly today's `enabled` (I-A2). */
function anyForceChargeGate(s: Pick<NightActuationState, 'forceChargeLineAskPct'>, gates: ForceChargeGates): boolean {
  return gates.cost || (gates.line && s.forceChargeLineAskPct != null && Number.isFinite(s.forceChargeLineAskPct));
}

/** v1.200.0 — the gates a tick's opts carry. */
function gatesOf(o: Pick<ForceChargeOpts, 'enabled' | 'lineEnabled'>): ForceChargeGates {
  return { cost: o.enabled, line: o.lineEnabled === true };
}

/**
 * v1.200.0 — PURE. When the LINE force-charge should switch on: timed to reach `startTargetPct` at
 * FORCE_CHARGE_MIN_RUN_MS before the window end (forceChargeStartAtMs counted back from there), so a lift
 * of a single point still starts outside the "not worth starting" dead zone, and the pool is at the
 * start target before the close with the last twenty minutes still ON.
 */
export function forceChargeLineStartAtMs(
  writeEndMs: number, startTargetPct: number, poolSocPct: number, tickPoolKwh: number,
  rateKw?: number | null, evDisplacedKwh?: number | null, slotCount?: number | null,
): number {
  return forceChargeStartAtMs(writeEndMs - FORCE_CHARGE_MIN_RUN_MS, startTargetPct, poolSocPct, tickPoolKwh, rateKw, evDisplacedKwh, slotCount);
}

/** v1.200.0 — the "why not" of a start declined by something other than the pool or the clock: the ceiling
 *  refused, Charge Now already on, the grid unknown or absent, vitals red, no slot readback, an incoherent
 *  SoC — and (review) no live readback of the panel's ceiling, or no battery slot connected (the Cores dark),
 *  either of which can hold a line night's start all night. On a line night each class pushes once it has
 *  persisted (lineDeclinedPushStep; index.ts, buildLineForceChargeDeclinedStart). */
export const FORCE_CHARGE_BLOCKER_WHY = Object.freeze({
  vitals: 'host vitals are critical — no new device writes',
  incoherent: 'the pool SoC reading is incoherent',
  gridSta: 'the panel reports the grid is not connected (gridSta ≠ 1)',
  gridPresence: 'grid presence is ',
  noReadback: 'no live slot readback from the panel',
  alreadyOn: 'Charge Now is already ON for slot(s) ',
  noSlots: 'no battery slots are connected',
  ceilingReadback: 'no live readback of the panel\'s force-charge ceiling',
  ceilingRefused: 'the panel would not take the ',
  // (Fix9 review 1) index.ts: an ON or a ceiling sync due, refused by multiPanelWriteBlock; the block's own reason follows.
  writeBlock: 'the add-on is not writing to the panel: ',
  // v1.200.1 — a stood night's reading on the ON's own tick: gone from a fresh panel, or no longer the target. Blockers, so one that
  // never settles as foreign (out of the envelope) pushes rather than going silent.
  reserveUnread: 'the panel is not reporting its reserve',
  reserveMoved: 'the reserve no longer reads the night\'s target',
  // v1.209.0 — slots are connected, and each is left out of the ON (ForceChargeOpts.poolOutSlots): "no battery slots are connected" would be
  // false there. A blocker class of its own, so a line night held by it pushes as the others do.
  noPoolSlots: 'every connected battery slot is left out: the pool alarm names its Core out of the panel\'s backup pool',
});

/** v1.200.0 (review) — the class of a declined start's `why` (a FORCE_CHARGE_BLOCKER_WHY key), or null when it
 *  is the clock, the pool or anything else. PURE. */
export function forceChargeBlockerClass(why: string | null | undefined): keyof typeof FORCE_CHARGE_BLOCKER_WHY | null {
  if (typeof why !== 'string') return null;
  const hit = (Object.entries(FORCE_CHARGE_BLOCKER_WHY) as Array<[keyof typeof FORCE_CHARGE_BLOCKER_WHY, string]>).find(([, w]) => why.startsWith(w));
  return hit ? hit[0] : null;
}

/** v1.200.0 — PURE. Is a declined start's `why` one of FORCE_CHARGE_BLOCKER_WHY's (never the clock or the pool)? */
export function isForceChargeStartBlocker(why: string | null | undefined): boolean {
  return forceChargeBlockerClass(why) != null;
}

/** v1.200.0 (review) — how long one blocker class must hold a line night's start, unbroken, before it is
 *  pushed: a stale readback for a tick or two at 22:07 is not worth a warning, and must not spend the push a
 *  vitals-crit at 03:20 that lasts through the timed start needs. */
export const FORCE_CHARGE_LINE_DECLINED_PERSIST_MS = 10 * 60_000;

/** v1.200.0 (review) — a line night's declined-start push state: the blocker class seen on consecutive ticks
 *  and since when, and the classes already pushed tonight. */
export interface LineDeclinedPushState { cls: keyof typeof FORCE_CHARGE_BLOCKER_WHY | null; sinceMs: number | null; pushed: ReadonlyArray<string> }
export const EMPTY_LINE_DECLINED_PUSH: LineDeclinedPushState = Object.freeze({ cls: null, sinceMs: null, pushed: Object.freeze([]) as ReadonlyArray<string> });

/**
 * v1.200.0 (review) — PURE. One tick of a LINE night's declined-start push: `why` is the tick's (null when the
 * start was not declined, or the night is not a line night). Each blocker CLASS pushes at most once a night,
 * once it has held for FORCE_CHARGE_LINE_DECLINED_PERSIST_MS unbroken; a tick whose why is another class, or
 * no blocker at all, restarts the clock. Once-per-night under ONE key let a transient stale readback at
 * 22:07 spend the push a vitals-crit holding through the 03:25 start needed.
 */
export function lineDeclinedPushStep(
  st: LineDeclinedPushState, why: string | null | undefined, nowMs: number,
): { state: LineDeclinedPushState; push: keyof typeof FORCE_CHARGE_BLOCKER_WHY | null } {
  const cls = forceChargeBlockerClass(why);
  if (cls == null) return { state: { ...st, cls: null, sinceMs: null }, push: null };
  if (cls !== st.cls || st.sinceMs == null) return { state: { ...st, cls, sinceMs: nowMs }, push: null };
  if (nowMs - st.sinceMs < FORCE_CHARGE_LINE_DECLINED_PERSIST_MS || st.pushed.includes(cls)) return { state: st, push: null };
  return { state: { ...st, pushed: [...st.pushed, cls] }, push: cls };
}

/** v1.200.0 (review 2) — the tick's declined-start push memory: the night it is for, and its step state. */
export interface LineDeclinedPushMem { day: string | null; st: LineDeclinedPushState }

/**
 * v1.200.0 (review 2) — PURE. One tick of the declined-start push, from the record:
 *  - it applies on a LIVE night (reserveRideReady: the reserve applied AND verified, or stood, not reverted or cancelled, no force-charge
 *    of ours ON yet) whose record carries a line ask, with the line gate on and a mode riding it — line mode, or a
 *    COST-DOMINANT night (finding 1: its cost force-charge is what carries the line, and a blocker holding its
 *    start all night left the line unheld in silence);
 *  - the memory is SEEDED FROM THE RECORD (forceChargeLineDeclinedPushed) on a new night or after a restart, so
 *    each class pushes once a night across restarts (finding 9: it was module memory, and every restart under
 *    the same held cause pushed again). index.ts stamps the class on the record BEFORE the push goes.
 * `push` — the class to push now, else null.
 */
export function lineDeclinedPushTick(
  mem: LineDeclinedPushMem, s: NightActuationState, why: string | null | undefined, nowMs: number, gates: ForceChargeGates,
): { mem: LineDeclinedPushMem; push: keyof typeof FORCE_CHARGE_BLOCKER_WHY | null } {
  const st = mem.day === s.day && mem.day != null ? mem.st
    : { ...EMPTY_LINE_DECLINED_PUSH, pushed: [...(s.forceChargeLineDeclinedPushed ?? [])] };
  const live = reserveRideReady(s) && s.revertedAtMs == null && !s.cancelled
    && s.forceChargeOnAtMs == null;
  const applies = live && gates.line && forceChargeLineNightPct(s) != null && forceChargeModeOf(s, gates) != null;
  const step = lineDeclinedPushStep(st, applies ? why : null, nowMs);
  return { mem: { day: s.day, st: step.state }, push: step.push };
}

/**
 * v1.200.0 (review) — PURE. The LATEST start that still takes the pool to the line's ask (⌈L⌉) by the close
 * at the rate now: forceChargeStartAtMs to ⌈L⌉ (its 15-min buffer kept), never later than the last start
 * decideForceCharge makes (the close less FORCE_CHARGE_MIN_RUN_MS). Not the timed start (⌈L⌉ + 5 by the close − 20 min), which a later start
 * still beats: 2027-01-04 is timed for ~03:25 and reaches the line from a start as late as ~04:24. The declined-start push quotes it on inputs
 * that err early (lineDeclinedLatestStartMs), so that quote can fall BEFORE the timed start: 5,004 of 12,785 clocks on the walked year.
 */
export function lineLatestStartMs(
  writeEndMs: number, askPct: number, poolSocPct: number, tickPoolKwh: number,
  rateKw?: number | null, evDisplacedKwh?: number | null, slotCount?: number | null,
): number {
  return Math.min(
    forceChargeStartAtMs(writeEndMs, askPct, poolSocPct, tickPoolKwh, rateKw, evDisplacedKwh, slotCount),
    writeEndMs - FORCE_CHARGE_MIN_RUN_MS,
  );
}

/**
 * v1.200.0 (Fix14) — PURE. The time the declined-start push quotes, or null where no clock can be given. For the add-on's own start a late
 * clock loses the line and an early one costs only urgency, so each input errs early, as lineLatestStartMs takes them:
 *  - The pool: the coherent live reading, never above the reserve: a verified write holds the pool there, and the house draws a pool above
 *    it down to it in the hours before the quoted time (a 59.1 line, pool 62 at the open, quoted ~04:40 from the reading: a start then
 *    closes 53). With no reading, the reserve. Not the frozen last reading: it ignores the drain still to come, and quotes too late on
 *    21,903 of 68,963 year pushes.
 *  - The rate: the lower of the live rate, which sees the cap, the house and an EV on, and lineDeliverableRateKw (the latter alone, on a
 *    10 kW cap with an EV ahead, quoted ~01:58 for a 65.95 line, and a start then closes 61).
 *  - The EV's energy, always: the live rate cannot see an EV still ahead (an EV 03:00-05:00 quotes ~04:21 without it, and a start then closes
 *    52.2 under a 55.55 line). With the EV already on the live rate carries it too, a double count that errs early. It is safe here for the
 *    reason the guard gives: at worst it is a time gone by the push (at 23:10 it reads ~18:59, before the window opened), which is no clock.
 * A time at or before now is null: a deadline that cannot be met is no time to act, and the push's words then name no clock. Residual: with
 * no live rate the plan rate stands, which can run late on a plant under about 10 kW; and an EV above its prediction, or a house that rises
 * after the push, can run a clock late. A person's one Charge Now at an early clock differs from the add-on's start: it stops at the panel's
 * ceiling with no re-ON, so with the blocker held to the close an EV to the close can take the pool under the line where a later tap holds (118 of
 * 11,738 walked clocks, all on EV nights; a tap 30 min later closes under on 1,535, so the clock stays early). The pool size is the live one, else the frozen projection's: its
 * backupFullCapWh is a nameplate capacity, not a reading, and while a frozen projection never decides a write, this decides only a sentence. With
 * no capacity at all it falls back to the last start, the close less FORCE_CHARGE_MIN_RUN_MS, which no push reaches: decideForceCharge declines on
 * the clock from there, and the clock is no blocker. null with no close.
 */
export function lineDeclinedLatestStartMs(o: {
  nowMs: number; closeAtMs: number | null; askPct: number; poolSocPct: number | null; liveFullWh: number | null; frozenFullWh: number | null;
  rateKw?: number | null; evDisplacedKwh?: number | null; slotCount?: number | null;
}): number | null {
  if (o.closeAtMs == null) return null;
  const fullWh = o.liveFullWh != null && o.liveFullWh > 0 ? o.liveFullWh : o.frozenFullWh != null && o.frozenFullWh > 0 ? o.frozenFullWh : null;
  if (fullWh == null) return o.closeAtMs - FORCE_CHARGE_MIN_RUN_MS;
  const pool = Math.min(o.poolSocPct ?? RESERVE_WRITE_MAX_PCT, RESERVE_WRITE_MAX_PCT);
  const planKw = lineDeliverableRateKw(o.slotCount);
  const rateKw = o.rateKw != null ? Math.min(o.rateKw, planKw) : planKw;
  const t = lineLatestStartMs(o.closeAtMs, o.askPct, pool, fullWh / 1000, rateKw, o.evDisplacedKwh, o.slotCount);
  return t <= o.nowMs ? null : t;
}

/** v1.200.0 (Fix9) — why no force-charge can START on a record any more (forceChargeStartClosed). */
export type ForceChargeStartClosed = 'started' | 'cancelled' | 'reverted' | 'foreign' | 'gridLost' | 'noWindow' | 'over' | 'late' | 'overGuard' | 'lateGuard' | 'noWrite' | 'gatedOff';
/** v1.200.0 (Fix10 review 1) — why a plan of a window claims no force-charge (armedLineStartClosed, chargeCycle.servedLineClosure):
 *  forceChargeStartClosed's keys less the two that are no such record ('started' may still be running, 'gatedOff' is what advisory
 *  discloses), a run stopped for good ('stopped': an OFF of ours is one-way), and a window no record holds with no evening job left.
 *  (Fix10 review 2) And a run nothing of ours brings back (lineRunGone): 'notTaken', an ON warned of on every slot; 'noReOn', every slot
 *  reading off with no re-ON left. (Fix12) 'partTaken', an ON warned of on some slots: the others may be running, or may stop. */
export type LineStartClosed = Exclude<ForceChargeStartClosed, 'started' | 'gatedOff'> | 'stopped' | 'noArm' | 'notTaken' | 'partTaken' | 'noReOn';
/** v1.200.0 (Fix10 review 1) — a closed start as a plan reads it: its window, why, and `writeStands` where a verified reserve write of
 *  the night still holds (reserveWriteStands; absent otherwise): the card's figure is true only then. (Fix12) Never on 'partTaken': its
 *  write stands, but the figure beside it, "reserve held as a floor — no charge expected", would be false while two slots charge, so the
 *  card leads with the words (startClosedLead). */
export interface LineClosure { windowStartMs: number; why: LineStartClosed; writeStands?: true }

/** v1.200.0 (Fix10 review 1) — PURE. The one-way stamps that end a night for good, whether or not a force-charge of ours ran. */
function nightSettledKey(
  s: Pick<NightActuationState, 'cancelled' | 'revertedAtMs' | 'foreignSettledAtMs'> & Partial<Pick<NightActuationState, 'gridLostAtMs'>>,
): 'cancelled' | 'reverted' | 'foreign' | 'gridLost' | null {
  return s.cancelled ? 'cancelled' : s.revertedAtMs != null ? 'reverted' : s.foreignSettledAtMs != null ? 'foreign'
    : s.gridLostAtMs != null ? 'gridLost' : null;
}

/**
 * v1.200.0 (Fix9) — PURE. Why decideForceCharge can no longer START a force-charge on this record, whatever a later
 * reading shows — the reserve write verified by then included — or null while a start can still come. Its checks before
 * a start (step 4) that no later tick of the record undoes, each stamp one-way: a force-charge of ours already switched
 * on (at most once a night), the night cancelled, the reserve's restore sent, the reserve set outside the add-on, no
 * window, the close (writeWindowEndMs: the window close, or an hour before on-peak if that is sooner) passed ('over') or
 * within FORCE_CHARGE_MIN_RUN_MS ('late': "not worth starting"), each with its own key where the on-peak guard is that
 * close ('overGuard', 'lateGuard', as decideForceCharge's why tells them apart: the window itself is still open there);
 * (Fix9 review 1) no write issued and the apply window passed ('noWrite': no apply comes after it, and with no attempt on
 * record no reading is adopted, so appliedAtMs stays null; v1.200.1 — nor a stamp: the reserve read at the target in that window, the
 * one other thing a start rides, and a grid loss, stamped or where the stamp would have gone, is 'gridLost'); and last, no mode riding the record under the live
 * gates (forceChargeModeOf: the line gate off is NIGHT_CHARGE_MODE advisory, which only an option change and a restart
 * undo). The line-night words that say the force-charge "waits on" a reading of the target (index.ts: the reserve-apply
 * failure and the two proofs that the write never landed; notify.buildNightChargeApplyFailure) are keyed on it: a
 * cancelled night, or one at or past its close less 20 min, says no force-charge for the line starts, and why — never
 * that it waits (the round-7 reviewer's probes: cancelled, late, two hours after the close).
 */
export function forceChargeStartClosed(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'cancelled' | 'revertedAtMs' | 'foreignSettledAtMs' | 'windowStartMs' | 'windowEndMs'
    | 'nextOnPeakStartMs' | 'forceChargeCeilingPct' | 'forceChargeLineAskPct' | 'appliedAtMs' | 'applyAttemptedAtMs'>
    & Partial<Pick<NightActuationState, 'reserveStandingAtMs' | 'gridLostAtMs'>>,
  nowMs: number, gates: ForceChargeGates,
): ForceChargeStartClosed | null {
  const stamped: ForceChargeStartClosed | null = s.forceChargeOnAtMs != null ? 'started'
    : nightSettledKey(s) ?? (s.windowStartMs == null || s.windowEndMs == null ? 'noWindow' : null);
  if (stamped != null) return stamped;
  const closeMs = writeWindowEndMs(s)!;
  const guard = closeMs < s.windowEndMs!; // the on-peak guard ends the writes with the window still open
  if (nowMs >= closeMs) return guard ? 'overGuard' : 'over';
  if (nowMs >= closeMs - FORCE_CHARGE_MIN_RUN_MS) return guard ? 'lateGuard' : 'late';
  // v1.200.1 — a stood night had its apply decision: no write is due on it, and that is no closed start.
  if (s.appliedAtMs == null && s.applyAttemptedAtMs == null && s.reserveStandingAtMs == null && nowMs > s.windowStartMs! + APPLY_LATE_MS) return 'noWrite';
  return forceChargeModeOf(s, gates) == null ? 'gatedOff' : null;
}

/** v1.200.0 (Fix9) — each closed start's reason, in words (lineStartClosedWords). */
export const FORCE_CHARGE_START_CLOSED_WHY: Readonly<Record<Exclude<LineStartClosed, 'stopped' | 'notTaken' | 'partTaken' | 'noReOn'>, string>> = Object.freeze({
  cancelled: 'the night was cancelled',
  reverted: "the reserve's restore was sent",
  // v1.200.1 — neutral: on a stood night the add-on's own floor route lands here too.
  foreign: 'the reserve was changed',
  gridLost: 'the grid read as lost',
  noWindow: 'the night has no charge window',
  over: 'the window has closed',
  late: `${Math.round(FORCE_CHARGE_MIN_RUN_MS / 60_000)} min or less of the window is left`,
  // (Fix9 review 1) The guard's own words: the window is still open there (60 min or more of it, a tariff's whole-hour periods).
  overGuard: 'the on-peak guard (an hour before on-peak) has begun',
  lateGuard: `${Math.round(FORCE_CHARGE_MIN_RUN_MS / 60_000)} min or less is left before the on-peak guard (an hour before on-peak)`,
  noWrite: 'no verified reserve write, and no reading of the target with every check clear, came in the apply window',
  noArm: 'no write is armed for this window',
});

/** v1.200.0 (Fix9) — PURE. A line night's words for a start that can no longer come (forceChargeStartClosed), `line` naming the
 *  line ("the 55.6% outage line", or "the line"): true in every outcome — each reason holds for the rest of the record, and
 *  'gatedOff' says while the options keep it off. */
export function lineStartClosedWords(line: string, why: ForceChargeStartClosed | LineStartClosed): string {
  if (why === 'started') return `the force-charge for ${line} was switched on earlier and does not start again`;
  if (why === 'stopped') return `the force-charge for ${line} was switched off and does not start again`;
  // (Fix10 review 2) These two a reading can reopen (lineRunGone), and their words hold either way: a late apply is verified, as the
  // ON-failure push says, and a slot read ON again by hand is no switch of the add-on's.
  if (why === 'notTaken') return `the force-charge for ${line} was switched on and has not taken effect: unless it applies late, none runs`;
  // (Fix12) No figure, and true in every outcome: the slots that took may run on or stop, and a late apply verifies it.
  if (why === 'partTaken') return `the force-charge for ${line} was switched on and has not taken effect on all its slots: unless it applies late, the add-on does not switch it back on`;
  if (why === 'noReOn') return `the force-charge for ${line} reads off and the add-on does not switch it back on tonight`;
  if (why === 'gatedOff') return `no force-charge for ${line} starts while the options keep it off`;
  return `no force-charge for ${line} starts: ${FORCE_CHARGE_START_CLOSED_WHY[why]}`;
}

/**
 * v1.200.0 (Fix9 review 1) — PURE. A LINE night that closes with nothing for the restore's summary to account for
 * (restoreSummaryDue needs a restore): a record with a line ask, from the add-on's close, once (lineCloseAccountAtMs), whose
 * reserve write never applied ('noWrite': the morning's only word for it) or settled as someone else's ('foreign': nothing of
 * ours restores it). A restore sent has its summary; a cancelled night is the person's own act. Active leg only: a leg
 * promoted past (a mid-day cycle: inert until the mid-day switch) has had its missed push.
 * v1.200.1 — and a stood night ('standing'): no write and no restore, and the morning's summary words its account (index.ts). A record that
 * read the grid lost where the stamp would have gone is one too: no write was due on it, and the summary says why nothing started. A reserve
 * that settled as someone else's goes ahead of it: that night's account is the foreign one.
 */
export function lineCloseAccountDue(s: NightActuationState, nowMs: number): 'noWrite' | 'foreign' | 'standing' | null {
  if (s.day == null || forceChargeLineNightPct(s) == null || s.lineCloseAccountAtMs != null) return null;
  if (s.cancelled || s.revertedAtMs != null) return null;
  const closeMs = writeWindowEndMs(s);
  if (closeMs == null || nowMs < closeMs) return null;
  return s.foreignSettledAtMs != null ? 'foreign' : s.reserveStandingAtMs != null || s.gridLostAtMs != null ? 'standing' : s.appliedAtMs == null ? 'noWrite' : null;
}

/**
 * v1.200.0 (review) — PURE. What the evening push says the armed night's force-charge does (index.ts's
 * supervised context): from the stamp the morning push reads back (forceChargeRides) and the mode the
 * gates NOW compose (forceChargeModeOf). A LINE night is announced as the line force-charge to the close
 * (`forceChargeLine`), never as a cost stop; any other riding night as today's cost target. Both null on a
 * night that does not ride.
 */
export function armedForceChargeAnnouncement(
  armed: Pick<NightActuationState, 'forceChargeRides' | 'forceChargeCeilingPct' | 'forceChargeLineAskPct' | 'forceChargeLinePct'>,
  gates: ForceChargeGates,
): { forceChargeTargetPct: number | null; forceChargeLine: { askPct: number; linePct: number; panelCeilingPct: number } | null } {
  const mode = forceChargeModeOf(armed, gates);
  const rides = armed.forceChargeRides === true;
  return {
    forceChargeTargetPct: rides && mode?.kind !== 'line' ? armed.forceChargeCeilingPct : null,
    forceChargeLine: rides && mode?.kind === 'line'
      ? { askPct: mode.askPct, linePct: armed.forceChargeLinePct ?? mode.askPct, panelCeilingPct: mode.panelCeilingPct }
      : null,
  };
}

/** v1.200.0 — the 21:30 ARMED line's force-charge sentence on a LINE night. PURE. */
export function forceChargeLineArmNote(o: {
  linePct: number; startTargetPct: number; panelCeilingPct: number;
  /** The plan's expected start (expectedForceChargeStartMs), as clock text; null ⇒ "just in time". */
  expectedStartText: string | null;
  /** The close less FORCE_CHARGE_MIN_RUN_MS, as clock text. */
  timedByText: string;
  /** v1.200.0 (review 2) — the plan's expected walk reaches the panel ceiling (NightChargePlan.expectedLineCeilingStop):
   *  the panel switches it off there, so the ceiling is no backstop and the line names the re-ON. */
  ceilingStop?: boolean;
  /** v1.200.0 (A5) — what the plan's own walk cannot hold (nightChargeAdvisor.lineNotHeldOf), and its expected close:
   *  the force-charge still runs as above, and the line says the outage line is not held. null/omitted ⇒ held. */
  notHeld?: {
    kind: 'closeUnder' | 'aboveFull' | 'nearFull' | 'lateStart'; closePct: number | null;
    /** v1.205.0 (review) — beside 'lateStart': the plan's NightChargePlan.cushionLateStartAtOpen (lateStartAllowanceWords). */
    atOpen?: boolean;
  } | null;
}): string {
  const tail = o.notHeld == null ? ''
    : o.notHeld.kind === 'aboveFull' ? ' Line NOT held: above a full pool.'
    // v1.205.0 — held on the median walk, not with the at-open allowance: never "NOT held".
    : o.notHeld.kind === 'lateStart' ? lateStartArmTail(o.notHeld.closePct, o.notHeld.atOpen)
      : o.notHeld.kind === 'nearFull' ? ` Line NOT held: within ${2 * FORCE_CHARGE_LINE_HEADROOM_PCT} points of a full pool.`
        : ` Line NOT held: ${o.notHeld.closePct != null ? `~${round1(o.notHeld.closePct)}%` : 'under the line'} expected at the close.`;
  const from = o.expectedStartText != null ? `on from ~${o.expectedStartText}` : 'on just in time';
  // (Fix8) The line beside the 50% reserve and a full pool (the tail) as lineBesidePct names it: never "the 50% outage line is
  // above the 50% reserve"; a line stated at the reserve (asked a whole percent above it) unnumbered.
  const line = lineAboveReserveWords(o.linePct, "tonight's ", ' outage line');
  // v1.203.0 — a line in (49, 50] is above the 49% a 50% reserve holds, not above the reserve (lineOverReserveText).
  const over = lineOverReserveText(o.linePct, 'reserve');
  if (o.ceilingStop === true) {
    return `Force-charge: LINE — ${line} is above ${over}: `
      + `${from} (timed to ${round1(o.startTargetPct)}% by ${o.timedByText}); expected to reach the panel's ${o.panelCeilingPct}% ceiling, where the panel `
      + `switches it off; switched back on under ${round1(o.startTargetPct)}% before the close (at most ${lineReOnTimesWords(FORCE_CHARGE_LINE_REON_MAX)}).${tail}`;
  }
  return `Force-charge: LINE — ${line} is above ${over}: `
    + `${from} (timed to ${round1(o.startTargetPct)}% by ${o.timedByText}) to the window close; panel ceiling ${o.panelCeilingPct}% as backstop.${tail}`;
}

function round1(n: number): number { return Math.round(n * 10) / 10; }

/** v1.200.0 (Fix8) — PURE. The outage line's number in a text that orders it against whole-percent levels (the 50% reserve, the
 *  panel's ceiling, a full pool): round1(L), as every surface names it, or to two decimals where one decimal would read as one of
 *  those levels — a 50.03% line beside the 50% reserve is "50.03%", never "50%"; a 99.96% line beside a 100% ceiling "99.96%". A
 *  line exactly at a level reads as it (its two decimals are the level). */
export function lineBesidePct(linePct: number, ...levelsPct: number[]): number {
  const r = round1(linePct);
  return levelsPct.includes(r) ? Math.round(linePct * 100) / 100 : r;
}

/** v1.200.0 (Fix8) — PURE. "<lead>N%<tail>" for a text saying the outage line is above the 50% reserve: N by lineBesidePct
 *  beside the reserve and a full pool; a line stated AT the reserve — 50.00, its raw value a hair above it, asked at 51 (2026-11-25
 *  on nameplate at 11 h) — unnumbered ("<lead><tail>"): its own number would read as the reserve it is said to be above. */
export function lineAboveReserveWords(linePct: number, lead: string, tail: string): string {
  const unnumbered = [lead.trim(), tail.trim()].filter((w) => w !== '').join(' ');
  // v1.203.0 — a line at or under the reserve (one in (49, 50], which the line force-charge carries: lineOverReserveText) is named
  // beside the 49% the panel holds as well, and unnumbered where it would read as either level.
  if (linePct <= RESERVE_WRITE_MAX_PCT) {
    const held = RESERVE_WRITE_MAX_PCT - PANEL_RESERVE_HOLD_UNDERSHOOT_PCT;
    const b = lineBesidePct(linePct, held, RESERVE_WRITE_MAX_PCT, 100);
    return b > held && b < RESERVE_WRITE_MAX_PCT ? `${lead}${b}%${tail}` : unnumbered;
  }
  const n = lineBesidePct(linePct, RESERVE_WRITE_MAX_PCT, 100);
  return n > RESERVE_WRITE_MAX_PCT ? `${lead}${n}%${tail}` : unnumbered;
}

/**
 * v1.203.0 — PURE. The level a sentence says the outage line is ABOVE, as words. A line above the 50% reserve: the reserve, in the
 * form the sentence used ('reserve': "the 50% reserve"; 'accepts': "the 50% the panel accepts as a reserve"; 'holds': "the 50% the
 * panel holds as a reserve"), word for word as before. A line at or under it — one in (49, 50], which the line force-charge carries
 * because the panel holds the pool one point under a reserve it charged up to (PANEL_RESERVE_HOLD_UNDERSHOOT_PCT) — is above that
 * hold, never the reserve: "the 49% the panel holds the pool at under a 50% reserve". Keyed on the line as stated (two decimals): a
 * line stated at 50.00 is above the 49% whichever side of 50 it lies, so the words hold for it too. The web card mirrors it
 * (lineOverReserveCard, nightChargeText.ts).
 */
export function lineOverReserveText(linePct: number, form: 'reserve' | 'accepts' | 'holds'): string {
  const max = RESERVE_WRITE_MAX_PCT;
  if (linePct > max) return form === 'reserve' ? `the ${max}% reserve` : form === 'accepts' ? `the ${max}% the panel accepts as a reserve` : `the ${max}% the panel holds as a reserve`;
  const held = max - PANEL_RESERVE_HOLD_UNDERSHOOT_PCT;
  return form === 'accepts' ? `the ${held}% the panel holds the pool at under the ${max}% it accepts as a reserve`
    : `the ${held}% the panel holds the pool at under a ${max}% reserve`;
}

/** v1.200.0 (Fix8) — PURE. The outage line the add-on's own log lines name on a night whose record carries a line ask (index.ts:
 *  the ON, the re-ON, the ceiling lowering, the line at risk, the declined start): the record's line (forceChargeLineNightPct — the
 *  line, or its ask where the line is unknown), round1 as every other surface names it, never the raw two-decimal record value.
 *  null on a night with no line ask. */
export function lineLogPct(s: Pick<NightActuationState, 'forceChargeLineAskPct' | 'forceChargeLinePct'>): number | null {
  const l = forceChargeLineNightPct(s);
  return l != null ? round1(l) : null;
}

/** True while a force-charge of ours is on, or its OFF has not yet verified. */
export function forceChargeInFlight(s: NightActuationState): boolean {
  return s.forceChargeOnAtMs != null && s.forceChargeOffVerifiedAtMs == null;
}

/**
 * v1.187.10 — the force-charge writes this add-on issued for the night, from its own
 * record, for settings-drift's own-write test (classifyChange). PURE.
 *  - ON to the slots it switched on — the OFF covers the same slots (the OFF step's own
 *    rule: the recorded slots, or 1-3 when none were recorded);
 *  - the OFF, once issued;
 *  - v1.216.6 — when the ON and the OFF were first issued (the record's forceChargeOnAtMs / forceChargeOffAtMs);
 *  - the ceiling: the synced backstop once a sync was attempted, and the panel's own
 *    value once its restore was attempted.
 */
export function forceChargeCommandsOf(s: NightActuationState): ForceChargeCommands {
  const onSlots = s.forceChargeOnAtMs == null ? null
    : (s.forceChargeSlots != null && s.forceChargeSlots.length > 0 ? [...s.forceChargeSlots] : [...ALL_SOURCE_SLOTS]);
  const ceilingPcts: number[] = [];
  // v1.200.0 — the value the sync actually wrote (forceChargeCeilingSyncedPct: a line night's is
  // ⌈L⌉ + 2H, not the cost ceiling's); a record from before the field, the value the sync always wrote.
  const synced = syncedCeilingPct(s);
  if (s.forceChargeCeilingAttemptedAtMs != null && synced != null) ceilingPcts.push(synced);
  if (s.forceChargeCeilingRestoreLastAttemptMs != null && s.forceChargeCeilingPriorPct != null) {
    ceilingPcts.push(s.forceChargeCeilingPriorPct);
  }
  // v1.216.6 — and when the first ON and OFF were issued: a movement seen before its command is not ours (settingsDrift).
  return { onSlots, offIssued: s.forceChargeOffAtMs != null, ceilingPcts, onIssuedAtMs: s.forceChargeOnAtMs, offIssuedAtMs: s.forceChargeOffAtMs };
}

/** v1.200.0 — the panel ceiling tonight's sync wrote: the stamped value (forceChargeCeilingSyncedPct), or —
 *  on a record from before the field — desiredForceChargeCeilingPct of the cost ceiling, the value the
 *  sync always wrote there. null when neither is known. PURE. */
function syncedCeilingPct(s: Pick<NightActuationState, 'forceChargeCeilingSyncedPct' | 'forceChargeCeilingPct'>): number | null {
  const v = s.forceChargeCeilingSyncedPct;
  if (v != null && Number.isFinite(v)) return v;
  return s.forceChargeCeilingPct != null && Number.isFinite(s.forceChargeCeilingPct) ? desiredForceChargeCeilingPct(s.forceChargeCeilingPct) : null;
}

/** v1.227.0 — a panel ceiling that tonight's writes account for: the one last written, or the cost ceiling's, which a line night lowers it from
 *  (lineCeilingLoweringDue: with that order refused the panel still reads this one). PURE. */
function isNightCeiling(s: Pick<NightActuationState, 'forceChargeCeilingSyncedPct' | 'forceChargeCeilingPct'>, pct: number): boolean {
  return pct === syncedCeilingPct(s) || (s.forceChargeCeilingPct != null && pct === desiredForceChargeCeilingPct(s.forceChargeCeilingPct));
}

/**
 * v1.187.0 (review) — a force-charge OFF of ours is due on the night's own record or the
 * clock alone: ON issued, no OFF yet, and the night cancelled, the reserve already
 * reverted, no window, or the window closed (offReason's first three reasons — none needs
 * a readback). PURE.
 */
export function forceChargeOffDueNow(s: NightActuationState, nowMs: number): boolean {
  if (s.forceChargeOnAtMs == null || s.forceChargeOffAtMs != null) return false;
  return s.cancelled || s.revertedAtMs != null || s.foreignSettledAtMs != null
    || s.windowEndMs == null || nowMs >= writeWindowEndMs(s)!;
}

/** The two steps of one actuation tick (index.ts `runNightActuationTick`). */
export type ActuationStep = 'reserve' | 'forceCharge';

/**
 * v1.187.0 (review) — the order of one tick's steps. PURE.
 *
 * Normally the reserve step runs first and force-charge reads the state it just wrote:
 * the START needs the verified reserve (apply → readback → ceiling → ON). But when a
 * force-charge OFF is due (forceChargeOffDueNow) the OFF goes FIRST. With REVERT_LAG_MS
 * at 0 the reserve restore falls due on the same close tick, and the reserve step awaits
 * its PUT (writes carry no timeout of their own — undici's 300 s default applies) and
 * used to await the morning-summary push after it; meanwhile the Cores kept grid-charging
 * at 16-19 kW at the off-peak rate, and `nightActuationInFlight` held every later tick.
 * Both are OFF-direction writes, so neither order can raise a charge. And a force-charge
 * still ON at the close has normally carried the pool past the 50% reserve ceiling (every
 * force-charge target is above it), where the raised reserve drives no charge of its own:
 * there the OFF is the write that stops the spend. Grid-loss OFFs keep the reserve-first
 * order — they need the live reading, and the reserve step aborts the buy first.
 */
export function actuationStepOrder(s: NightActuationState, nowMs: number): readonly ActuationStep[] {
  return forceChargeOffDueNow(s, nowMs) ? ['forceCharge', 'reserve'] : ['reserve', 'forceCharge'];
}

/**
 * v1.187.0 (review) — run the tick's steps in `order`, each in its own try: a failure of
 * one must never skip the other (a reserve-step throw must not skip the force-charge OFF,
 * nor the reverse — the v1.165.0 rule, now independent of the order).
 */
export async function runActuationSteps(
  order: readonly ActuationStep[],
  steps: Readonly<Record<ActuationStep, () => Promise<void>>>,
  onError: (step: ActuationStep, e: unknown) => void,
): Promise<void> {
  for (const step of order) {
    try {
      await steps[step]();
    } catch (e) {
      onError(step, e);
    }
  }
}

/** v1.170.0 — where the software stop ends it: the target, or the panel's own (whole-
 *  number) ceiling when that is lower — an 85.3 target syncs an 85 ceiling, and a whole-
 *  number pool reading never reaches 85.3, so it stops at 85. Below 80 the ceiling is 80
 *  and the target itself is the stop. (v1.168.0's coast skipped this stop at 80+; measured
 *  2026-09-18 it held nothing — at the ceiling the house drew the pack 90 → 86% by 05:00 —
 *  and v1.170.0 retired it.) */
export function forceChargeStopPct(targetPct: number): number {
  return Math.min(targetPct, desiredForceChargeCeilingPct(targetPct));
}

/**
 * v1.187.22 — PURE. The pool level an armed plan's write drives to, %: the reserve setpoint as
 * armFromPlan writes it (clampReserveTarget), or — when force-charge rides the night
 * (`eligible`, i.e. forceChargeEnabled) and the ceiling armFromPlan records
 * (armedForceChargeCeilingPct) sits above the reserve maximum — where the force-charge stops
 * (forceChargeStopPct), whichever is higher. The same fields and functions the write uses,
 * never a re-derivation; the expected-buy disclosure (nightChargeAdvisor.expectedBuyFromPlan)
 * reads it. At or below the reserve maximum decideForceCharge starts nothing (the reserve
 * alone reaches it). null with no setpoint.
 */
export function armedWriteLevelPct(
  plan: { setpointSocPct: number | null; costCeilingSocPct?: number | null; forceChargeLine?: { askPct: number } | null },
  /** The cost gate (forceChargeEnabled) — or, v1.200.0, both gates (ForceChargeGates). */
  eligible: boolean | ForceChargeGates,
): number | null {
  if (plan.setpointSocPct == null || !Number.isFinite(plan.setpointSocPct)) return null;
  const reservePct = clampReserveTarget(plan.setpointSocPct);
  const gates: ForceChargeGates = typeof eligible === 'boolean' ? { cost: eligible, line: false } : eligible;
  // v1.200.0 — a LINE night has no software stop: the level its start is timed to (max(target, ⌈L⌉ + H)).
  // The expected close is the walk's (nightChargeAdvisor.expectedBuyFromPlan); this is its floor.
  const lineAsk = gates.line && plan.forceChargeLine != null ? plan.forceChargeLine.askPct : null;
  if (lineAsk != null) {
    const mode = forceChargeModeOf({ forceChargeCeilingPct: armedForceChargeCeilingPct(plan), forceChargeLineAskPct: lineAsk }, gates);
    if (mode?.kind === 'line') return Math.max(reservePct, mode.startTargetPct);
  }
  const ceiling = gates.cost ? armedForceChargeCeilingPct(plan) : null;
  if (ceiling == null || ceiling <= RESERVE_WRITE_MAX_PCT) return reservePct;
  return Math.max(reservePct, forceChargeStopPct(ceiling));
}

/** v1.187.22 — PURE. Where an ARMED night's force-charge stops, %, when it rides the night: the
 *  armed ceiling above the reserve maximum through forceChargeStopPct, force-charge `enabled`
 *  (forceChargeEnabled) — the evening push's own condition; null = reserve only. Whether it ever
 *  ran is the actuation record's (forceChargeNightOutcome), not this. */
export function armedForceChargeStopPct(
  s: Pick<NightActuationState, 'forceChargeCeilingPct'> & Partial<Pick<NightActuationState, 'forceChargeLineAskPct'>>,
  /** The cost gate — or, v1.200.0, both gates: a LINE night has no software stop (null). */
  enabled: boolean | ForceChargeGates,
): number | null {
  if (typeof enabled !== 'boolean') {
    const mode = forceChargeModeOf({ forceChargeCeilingPct: s.forceChargeCeilingPct, forceChargeLineAskPct: s.forceChargeLineAskPct ?? null }, enabled);
    return mode?.kind === 'cost' ? forceChargeStopPct(mode.targetPct) : null;
  }
  const c = s.forceChargeCeilingPct;
  return enabled && c != null && Number.isFinite(c) && c > RESERVE_WRITE_MAX_PCT ? forceChargeStopPct(c) : null;
}

/**
 * v1.187.22 — what tonight's force-charge actually did, from the actuation record, for the
 * morning summary:
 *  - `none` — it did not ride the night (no armed ceiling above the reserve maximum, or
 *    force-charge disabled when the night was armed) and nothing of ours was switched ON;
 *  - `neverStarted` — it rode the night and was never switched ON (decideForceCharge declined
 *    every tick: the pool stayed at or above the stop, the ceiling never read back, Charge Now was
 *    already on, the grid was unknown, the vitals were red, the option was switched off, …);
 *  - `ran` — switched ON and a live readback proved it (forceChargeOnVerifiedAtMs, a late apply
 *    included);
 *  - `failed` — switched ON and the "did not take effect" warning went (forceChargeOnFailedAtMs);
 *    `partialSlots` names the slots that did not take it when the others did
 *    (partialForceChargeOnFailureSlots), null when it failed on every slot;
 *  - `unconfirmed` — switched ON and neither proven nor failed when the night ended.
 * `stopPct` is where it stops (armedForceChargeStopPct); null on a stamped ON with no armed
 * ceiling above the reserve maximum. A stamped ON counts whatever the stamp or the option says.
 * Whether it rode the night is the arm-time stamp (`forceChargeRides`, armFromPlan), never the
 * option as it reads at the restore: a restart mid-night with the option changed turned an
 * armed-to-ride night into `none`. Only a record armed before the stamp reads `enabled` (the option
 * now), as every record did before it.
 * `expectedLeg` — whether the armed day's EXPECTED figure counts a force-charge leg: the same stamp
 * (the plan's figure is made on the gate the arm read, forceChargeEligible); with no stamp, false
 * when no armed ceiling sat above the reserve maximum (no leg was possible), else null (unknown).
 * The morning push names the figure only beside an account of the same legs. PURE.
 */
/** v1.200.0 — on a LINE night (forceChargeModeOf 'line'): the outage line it ran for (no software stop,
 *  so `stopPct` is null). Absent on every other night, whose outcome is unchanged. (review) `offReason` /
 *  `offAtMs`: the record's OFF — a line night "ran to the window close" only when it was switched off there
 *  (windowEnd) or not at all; any other OFF (disabled, maxRun, onPeakGuard, foreign, gridLoss…) ended it
 *  early, and the morning account says when and why. null on a night never switched on.
 *  (review 2) `panelOffAtMs` — the panel's own stop (forceChargeLinePanelOffAtMs, the latest episode); `reOns` —
 *  the line re-ONs issued after it, `reOnsNotApplied` those a readback check found not applied, `lastReOnAtMs` the
 *  last one: the morning account names the panel's stop when it ended the charge, and the re-ONs.
 *  (review 3) `lastReOnApplied` — whether the last re-ON resumed the charge (lastLineReOnApplied): a re-ON after the
 *  panel's stop that did not take effect leaves the stop as what ended it.
 *  (review 4) `reOnAppliedAtMs` — the latest re-ON that took effect (forceChargeLineReOnAppliedAtMs): a re-ON after the
 *  stop that resumed the charge is not undone by a later one that did not; `reOnNotAppliedSlots` — the slots the LAST
 *  re-ON's check found still OFF (review 5: null when no check judged the last re-ON — one handed back, or unchecked),
 *  named when that re-ON resumed nothing; (review 5) `onSeenAtMs` — a slot of ours read ON again that no ON write of
 *  ours explains (forceChargeLineOnSeenAtMs): Charge Now back on, whatever the checks found. */
export interface ForceChargeOutcomeLine {
  askPct: number; linePct: number; offReason?: string | null; offAtMs?: number | null;
  panelOffAtMs?: number | null; reOns?: number; reOnsNotApplied?: number; lastReOnAtMs?: number | null;
  lastReOnApplied?: boolean | null; reOnAppliedAtMs?: number | null; reOnNotAppliedSlots?: number[] | null;
  onSeenAtMs?: number | null;
}

/** v1.200.0 (review 3) — PURE. Whether the night's LAST line re-ON resumed the charge, from its readback check
 *  (lineReOnCheckDue): true when the check found a slot it switched that took it (not every slot still OFF under the
 *  stop); false when the check found every one not applied, or the re-ON never reached the panel (every write
 *  rate-limited: no slots on the record); null when there was none, or it was not checked (no live readback in time —
 *  taken as resumed, as before the check existed). */
export function lastLineReOnApplied(
  s: Partial<Pick<NightActuationState, 'forceChargeLineReOnAtMs' | 'forceChargeLineReOnSlots' | 'forceChargeLineReOnCheckedAtMs' | 'forceChargeLineReOnNotAppliedSlots'>>,
): boolean | null {
  const at = s.forceChargeLineReOnAtMs;
  if (at == null) return null;
  const slots = s.forceChargeLineReOnSlots;
  if (slots == null || slots.length === 0) return false;
  const checked = s.forceChargeLineReOnCheckedAtMs;
  const notApplied = s.forceChargeLineReOnNotAppliedSlots;
  if (checked == null || checked < at || notApplied == null) return null;
  return slots.some((n) => !notApplied.includes(n));
}

/** v1.200.0 (review 5) — PURE. Whether the record's not-applied slots are the LAST re-ON's check: a re-ON with slots on the
 *  record (one handed back has none: no check judged it) checked at or after it. */
function lastLineReOnJudged(
  s: Partial<Pick<NightActuationState, 'forceChargeLineReOnAtMs' | 'forceChargeLineReOnSlots' | 'forceChargeLineReOnCheckedAtMs' | 'forceChargeLineReOnNotAppliedSlots'>>,
): boolean {
  const at = s.forceChargeLineReOnAtMs;
  const checked = s.forceChargeLineReOnCheckedAtMs;
  return at != null && s.forceChargeLineReOnSlots != null && s.forceChargeLineReOnSlots.length > 0
    && checked != null && checked >= at && s.forceChargeLineReOnNotAppliedSlots != null;
}

export type ForceChargeNightOutcome =
  | { kind: 'none'; expectedLeg: boolean | null }
  | { kind: 'neverStarted' | 'ran' | 'unconfirmed'; stopPct: number | null; expectedLeg: boolean | null; line?: ForceChargeOutcomeLine }
  | { kind: 'failed'; stopPct: number | null; expectedLeg: boolean | null; partialSlots: number[] | null; line?: ForceChargeOutcomeLine };

export function forceChargeNightOutcome(
  s: Pick<NightActuationState,
    | 'forceChargeCeilingPct' | 'forceChargeOnAtMs' | 'forceChargeOnVerifiedAtMs' | 'forceChargeOnFailedAtMs'
    | 'forceChargeRides' | 'forceChargeSlots' | 'forceChargeOnFailedSlots'>
    & Partial<Pick<NightActuationState, 'forceChargeLineAskPct' | 'forceChargeLinePct' | 'forceChargeMode' | 'forceChargeOffReason' | 'forceChargeOffAtMs'
      | 'forceChargeLinePanelOffAtMs' | 'forceChargeLineReOns' | 'forceChargeLineReOnsNotApplied' | 'forceChargeLineReOnAtMs'
      | 'forceChargeLineReOnSlots' | 'forceChargeLineReOnCheckedAtMs' | 'forceChargeLineReOnNotAppliedSlots' | 'forceChargeLineReOnAppliedAtMs'
      | 'forceChargeLineOnSeenAtMs'>>,
  /** Force-charge enabled NOW: read only for a record armed before the stamp. v1.200.0 — or both gates
   *  now (ForceChargeGates), which also say whether a night that never started was a line night. */
  enabled: boolean | ForceChargeGates,
): ForceChargeNightOutcome {
  const gates: ForceChargeGates = typeof enabled === 'boolean' ? { cost: enabled, line: false } : enabled;
  const c = s.forceChargeCeilingPct;
  const above = c != null && Number.isFinite(c) && c > RESERVE_WRITE_MAX_PCT;
  const expectedLeg = s.forceChargeRides ?? (above ? null : false);
  const on = forceChargeOnReadbackStatus(s);
  // v1.200.0 — a LINE night: the mode stamped at its ON, or (never started) the mode it rode the night in.
  const ask = s.forceChargeLineAskPct;
  const line: ForceChargeOutcomeLine | null = ask != null && Number.isFinite(ask)
    ? { askPct: ask, linePct: s.forceChargeLinePct != null && Number.isFinite(s.forceChargeLinePct) ? s.forceChargeLinePct : ask } : null;
  if (on != null && line != null && s.forceChargeMode === 'line') {
    const ran: ForceChargeOutcomeLine = {
      ...line, offReason: s.forceChargeOffReason ?? null, offAtMs: s.forceChargeOffAtMs ?? null,
      // (review 2) the panel's own stop and the re-ONs after it, as the record has them.
      panelOffAtMs: s.forceChargeLinePanelOffAtMs ?? null, reOns: s.forceChargeLineReOns ?? 0,
      reOnsNotApplied: s.forceChargeLineReOnsNotApplied ?? 0, lastReOnAtMs: s.forceChargeLineReOnAtMs ?? null,
      lastReOnApplied: lastLineReOnApplied(s),
      reOnAppliedAtMs: s.forceChargeLineReOnAppliedAtMs ?? null,
      reOnNotAppliedSlots: lastLineReOnJudged(s) ? [...s.forceChargeLineReOnNotAppliedSlots!] : null,
      onSeenAtMs: s.forceChargeLineOnSeenAtMs ?? null,
    };
    if (on === 'failed') return { kind: 'failed', stopPct: null, expectedLeg, partialSlots: partialForceChargeOnFailureSlots(s), line: ran };
    return { kind: on === 'verified' ? 'ran' : 'unconfirmed', stopPct: null, expectedLeg, line: ran };
  }
  if (on == null && line != null && (s.forceChargeRides ?? (gates.cost || gates.line))
    && forceChargeModeOf({ forceChargeCeilingPct: c, forceChargeLineAskPct: ask! }, { cost: gates.cost, line: true })?.kind === 'line') {
    return { kind: 'neverStarted', stopPct: null, expectedLeg, line };
  }
  if (on != null) {
    const stopPct = armedForceChargeStopPct(s, true);
    if (on === 'failed') return { kind: 'failed', stopPct, expectedLeg, partialSlots: partialForceChargeOnFailureSlots(s) };
    return { kind: on === 'verified' ? 'ran' : 'unconfirmed', stopPct, expectedLeg };
  }
  const armedStop = armedForceChargeStopPct(s, s.forceChargeRides ?? gates.cost);
  return armedStop == null ? { kind: 'none', expectedLeg } : { kind: 'neverStarted', stopPct: armedStop, expectedLeg };
}

/**
 * v1.187.22 — PURE. The slots a force-charge ON failure covered when it covered only SOME of ours
 * (the others read ON, or their Cores sat at the panel's ceiling, when the warning went): the
 * failed slots, or null when it covered every slot of ours, or the record cannot say (no slot
 * list, or a failure recorded before the failed slots were kept — read as whole-night, as it always
 * was). The ON-failure push says "will not happen on those slot(s)" on exactly these
 * (buildNightForceChargeOnFailure), and the morning push matches it.
 */
export function partialForceChargeOnFailureSlots(
  s: Pick<NightActuationState, 'forceChargeSlots' | 'forceChargeOnFailedSlots'>,
): number[] | null {
  const failed = s.forceChargeOnFailedSlots;
  const ours = s.forceChargeSlots;
  if (failed == null || failed.length === 0 || ours == null) return null;
  return failed.length < ours.length ? [...failed] : null;
}

/**
 * v1.196.0 — one panel slot as the force-charge ON-failure warning names it: the Core in it, whether
 * the cloud has it, and that Core's OWN work mode and backup reserve (its DPU projection). The
 * warning named slot numbers only; on 2026-10-06 slot 3 refused Charge Now on repeated nights, and the
 * fact that explained it — the Core in slot 3 (Core 5) ran work mode 3 (time-of-use) with its own
 * backup reserve at 60%, where the other Cores read 0 and 50% — was in the store and in no message.
 */
export interface ForceChargeSlotCore {
  slot: number;
  /** coreLabel(coreNumber(…)): "Core N" from a "Core N" name ("Core 5"), or for a fallback-named DPU
   *  its panel slot ("Core 3"); else the display name — never the digits of a serial. null when the
   *  slot's DPU is not in the store. */
  label: string | null;
  /** The DPU's cloud online flag; null when it is not in the store. */
  online: boolean | null;
  /** sysWordMode — 0 default, 1 self-powered, 2 scheduled, 3 time-of-use (project.ts); null unknown. */
  workMode: number | null;
  /** sysBackupSoc — the Core's own backup reserve, %; null unknown. */
  backupSocPct: number | null;
}

/** v1.196.0 — sysWordMode's names (the vendor document, as ecoflow/project.ts states them). */
export const DPU_WORK_MODE_NAMES: Readonly<Record<number, string>> = Object.freeze({
  0: 'default', 1: 'self-powered', 2: 'scheduled', 3: 'time-of-use',
});

/** The device fields forceChargeSlotCores reads (a DeviceSnapshot). */
interface SlotDeviceLike {
  sn: string;
  deviceName: string;
  nameFallback?: boolean;
  online?: boolean;
  projection?: { kind?: string; sysWordMode?: number | null; sysBackupSoc?: number | null } | null;
}

/**
 * v1.196.0 — PURE. Every slot the panel lists (`sources`, the SHP2 projection's — the same fresh
 * readback the ON verify reads) joined to its DPU in `devices` (the store's device map). The work
 * mode and the reserve are that DPU's projection — its last report, whatever its age; only the
 * slot → Core join is the fresh readback (a Core the cloud does not have is said to be offline). A
 * slot whose serial is not in the store keeps only its number. Serials are matched, never printed.
 */
export function forceChargeSlotCores(
  sources: ReadonlyArray<{ slot?: unknown; sn?: unknown } | null | undefined> | null | undefined,
  devices: Readonly<Record<string, unknown>> | null | undefined,
): ForceChargeSlotCore[] {
  if (!Array.isArray(sources)) return [];
  const fin = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const out: ForceChargeSlotCore[] = [];
  for (const s of sources) {
    const slot = Number(s?.slot);
    if (!Number.isInteger(slot)) continue;
    const sn = typeof s?.sn === 'string' && s.sn.length > 0 ? s.sn : null;
    const raw = sn != null && devices != null ? devices[sn] : undefined;
    const dev = raw != null && typeof raw === 'object' ? (raw as SlotDeviceLike) : null;
    const pj = dev?.projection?.kind === 'dpu' ? dev.projection : null;
    out.push({
      slot,
      label: dev != null ? coreLabel(coreNumber(dev, devices), dev.deviceName) : null,
      online: dev != null ? dev.online === true : null,
      workMode: fin(pj?.sysWordMode),
      backupSocPct: fin(pj?.sysBackupSoc),
    });
  }
  return out;
}

/**
 * v1.196.0 — PURE. The failed slots as the ON-failure warning and its log line write them: each with
 * its Core — "3 (Core 5)" —, "offline in the cloud" when the cloud does not have that Core (its
 * settings are then the last it reported), and a setting of its own that differs from the other
 * Cores': its work mode or its backup reserve, named only when it is known on the failed slot AND on
 * at least one other Cores' slot AND is none of their values ("work mode 3 (time-of-use), where the
 * other Cores read 0 (default)"). The other Cores are ours (the record's forceChargeSlots; every
 * listed slot when it has none) less the failed ones. A slot with no Core in the store is its bare
 * number; with no cores at all the text is the slot numbers alone — the words before v1.196.0.
 * `differing` counts the failed slots with a differing setting (the push then says to compare them).
 */
export function forceChargeFailedSlotsText(
  failed: ReadonlyArray<number>,
  ours: ReadonlyArray<number> | null | undefined,
  cores: ReadonlyArray<ForceChargeSlotCore> | null | undefined,
): { text: string; differing: number } {
  if (cores == null || cores.length === 0) return { text: failed.join(', '), differing: 0 };
  const bySlot = new Map(cores.map((c) => [c.slot, c] as const));
  const others = (ours ?? cores.map((c) => c.slot))
    .filter((n) => !failed.includes(n))
    .map((n) => bySlot.get(n))
    .filter((c): c is ForceChargeSlotCore => c != null);
  const modeWords = (m: number): string => (DPU_WORK_MODE_NAMES[m] != null ? `${m} (${DPU_WORK_MODE_NAMES[m]})` : `${m}`);
  let differing = 0;
  const parts = failed.map((slot) => {
    const c = bySlot.get(slot);
    if (c == null || c.label == null) return `${slot}`;
    const notes: string[] = [];
    if (c.online === false) notes.push('offline in the cloud');
    let differs = false;
    const compare = (v: number | null, pick: (o: ForceChargeSlotCore) => number | null, words: (theirs: number[]) => string): void => {
      const theirs = [...new Set(others.map(pick).filter((x): x is number => x != null))].sort((a, b) => a - b);
      if (v == null || theirs.length === 0 || theirs.includes(v)) return;
      notes.push(words(theirs));
      differs = true;
    };
    compare(c.workMode, (o) => o.workMode,
      (theirs) => `work mode ${modeWords(c.workMode!)}, where the other Cores read ${theirs.map(modeWords).join(' / ')}`);
    compare(c.backupSocPct, (o) => o.backupSocPct,
      (theirs) => `its own backup reserve ${c.backupSocPct}%, where the other Cores read ${theirs.map((x) => `${x}%`).join(' / ')}`);
    if (differs) differing++;
    return notes.length > 0 ? `${slot} (${c.label} — ${notes.join('; ')})` : `${slot} (${c.label})`;
  });
  return { text: parts.join(', '), differing };
}

/** v1.168.0 — when a force-charge of ours that has not verified OFF must escalate,
 *  whatever the readback says: the LATER of (first OFF + 30 min) and (window end +
 *  60 min). A missing window counts from the ON — it stops at once (offReason), so it
 *  is judged from its OFF. Null when nothing of ours is in flight. */
export function forceChargeOffDeadlineMs(s: NightActuationState): number | null {
  if (!forceChargeInFlight(s)) return null;
  const fromOff = s.forceChargeOffAtMs != null ? s.forceChargeOffAtMs + FORCE_CHARGE_OFF_DEADLINE_AFTER_OFF_MS : null;
  const fromWindow = (s.windowEndMs ?? s.forceChargeOnAtMs!) + FORCE_CHARGE_OFF_DEADLINE_AFTER_WINDOW_MS;
  const later = fromOff != null ? Math.max(fromOff, fromWindow) : fromWindow;
  // Capped ON_PEAK_PAGE_LEAD_MS before the on-peak start the night was armed against: a
  // force-charge still unconfirmed then is about to buy at the peak rate. The overnight window's
  // deadline (06:00) is ten hours inside the cap.
  const p = s.nextOnPeakStartMs;
  return p != null && Number.isFinite(p) ? Math.min(later, p - ON_PEAK_PAGE_LEAD_MS) : later;
}

/** v1.225.0 — the night's latest order to switch its slots on that they may not have shown yet: the ON (its stamp, and the end of its writes), its
 *  early and its 15-minute re-issue, until the ON is verified (forceChargeOnVerifiedAtMs: every slot of ours has read ON, but one whose Core sits at
 *  the panel's ceiling, which the panel switches off itself; none of the three is sent after that), and a line re-ON, which is. Null where there is
 *  none. Slots that have read ON and read OFF in an answer of after the switch-off have been switched off: with that answer held up as well, a night
 *  whose grid went three minutes after the switch-on verified its switch-off two minutes later, put the charge ceiling back into the outage that
 *  followed, and left it lowered. PURE. */
export function forceChargeOnUnderWayOrderMs(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeOnLastAttemptMs' | 'forceChargeOnEarlyRetryAtMs' | 'forceChargeLineReOnAtMs' | 'forceChargeOnVerifiedAtMs'>,
): number | null {
  const unseen = s.forceChargeOnVerifiedAtMs == null ? [s.forceChargeOnAtMs, s.forceChargeOnLastAttemptMs, s.forceChargeOnEarlyRetryAtMs] : [];
  const orders = [...unseen, s.forceChargeLineReOnAtMs].filter((at): at is number => typeof at === 'number' && Number.isFinite(at));
  return orders.length > 0 ? Math.max(...orders) : null;
}

/** When blind OFF re-sends (no live readback, after the escalation) stop: the first OFF +
 *  FORCE_CHARGE_BLIND_RESEND_MAX_MS, or the next charge window's open if that comes first and
 *  after the first OFF. Null with no OFF yet. PURE. */
export function blindResendStopMs(s: Pick<NightActuationState, 'forceChargeOffAtMs'>, nextLegOpenMs?: number | null): number | null {
  if (s.forceChargeOffAtMs == null) return null;
  const cap = s.forceChargeOffAtMs + FORCE_CHARGE_BLIND_RESEND_MAX_MS;
  return nextLegOpenMs != null && Number.isFinite(nextLegOpenMs) && nextLegOpenMs > s.forceChargeOffAtMs
    ? Math.min(cap, nextLegOpenMs) : cap;
}

/** v1.191.0 (S6, W5) — the run backstop in effect: the schedule's (ForceChargeOpts.maxRunMs), never
 *  below FORCE_CHARGE_MAX_RUN_MS; anything unusable reads as FORCE_CHARGE_MAX_RUN_MS. PURE. */
export function forceChargeRunCapMs(o: Pick<ForceChargeOpts, 'maxRunMs'>): number {
  const v = o.maxRunMs;
  return v != null && Number.isFinite(v) ? Math.max(FORCE_CHARGE_MAX_RUN_MS, v) : FORCE_CHARGE_MAX_RUN_MS;
}

function offReason(s: NightActuationState, nowMs: number, o: ForceChargeOpts): ForceChargeOffReason | null {
  if (s.cancelled) return 'cancelled';
  if (s.revertedAtMs != null) return 'reverted';
  if (s.foreignSettledAtMs != null) return 'foreign';
  // v1.200.1 — one-way as a written night's abort is ('reverted' above): the grid reading true again does not hold an ON on.
  if (s.gridLostAtMs != null) return 'gridLoss';
  // A missing window can't say when to stop, so it stops now.
  if (s.windowEndMs == null || nowMs >= s.windowEndMs) return 'windowEnd';
  if (nowMs >= writeWindowEndMs(s)!) return 'onPeakGuard';
  if (o.gridPresent === false || o.gridStaLost) return 'gridLoss';
  // v1.200.0 — off when neither force-charge may ride the record under the LIVE gates (today: the cost
  // gate; a record with a line ask also rides its line gate). A non-number ask was coerced away, so with
  // the cost gate off that record stops here (fail-closed; the night strikes).
  const gates = gatesOf(o);
  if (!anyForceChargeGate(s, gates)) return 'disabled';
  if (s.forceChargeOnAtMs != null && nowMs - s.forceChargeOnAtMs >= forceChargeRunCapMs(o)) return 'maxRun';
  // v1.167.0 — stop once the desired percentage is reached. A stale or
  // incoherent SoC never ends it early; the window end and the panel's ceiling still do.
  // v1.170.0 — at EVERY target again (the 80+ coast is retired), against forceChargeStopPct.
  // v1.200.0 — never in LINE mode: it runs to the window close (no software stop).
  if (
    forceChargeModeOf(s, gates)?.kind !== 'line'
    && o.poolSocPct != null && s.forceChargeCeilingPct != null
    && o.poolSocPct >= forceChargeStopPct(s.forceChargeCeilingPct)
  ) return 'target';
  return null;
}

/** v1.186.0 — the ceiling at which the panel switches a slot's force-charge off by
 *  itself: tonight's synced ceiling, or the live readback when that is LOWER (a ceiling
 *  lowered in the app mid-night stops a Core sooner). Null when neither is known. */
function panelStopCeilingPct(s: NightActuationState, o: ForceChargeOpts): number | null {
  // v1.200.0 — the ceiling the sync wrote (a line night's ⌈L⌉ + 2H), not the cost ceiling's.
  const synced = syncedCeilingPct(s);
  // v1.186.0 — a readback outside the panel's documented [80, 100] range (a reconnect 0, a
  // stray low value) is not a ceiling: it would exempt every slot and stamp a false ON
  // VERIFIED. Such a reading is ignored and the synced ceiling stands.
  const rb = o.ceilingReadbackPct;
  if (rb == null || !Number.isFinite(rb) || rb < FORCE_CHARGE_CEILING_MIN_PCT || rb > FORCE_CHARGE_CEILING_MAX_PCT) return synced;
  return synced == null ? rb : Math.min(synced, rb);
}

/**
 * v1.214.0 — PURE. The EARLY re-issue of the ON: `pending` (verifyForceChargeOn's slots of ours in the pool still reading
 * OFF under the ceiling) is sent the ON again once, FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS after the ON's writes finished
 * (`since`, measured as the 15-min check measures it), under the re-issue's own gates: the grid KNOWN present, the host
 * healthy, and not inside FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the write window's end. Only inside its window: from
 * FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS to FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS after the ON's writes, and only before a
 * re-issue of the 15-min check is on the record (forceChargeOnRetries; after one, `since` runs from it and an early
 * re-issue is the first ON's alone). The window and that test read the record's own phase, never the ON's write-ahead
 * stamp: ON writes that took minutes (a PUT has no timeout of its own) move the window with their finish. A gate that
 * holds it past its window skips it. It never decides a failure: null when not due, and the 15-min check that follows is
 * unchanged. `notOn` only: with every slot of ours reading OFF at the ceiling and none ON (verifyForceChargeOn's
 * all-exempt doubt, where the 15-min check re-issues to all of them), the early re-issue waits for that check.
 */
function forceChargeOnEarlyRetryDue(
  s: NightActuationState, nowMs: number, o: ForceChargeOpts, notOn: readonly number[], since: number,
): Extract<ForceChargeAction, { kind: 'onEarlyRetry' }> | null {
  if (s.forceChargeOnEarlyRetryAtMs != null || notOn.length === 0) return null;
  if (since < FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS || since >= FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS) return null;
  if (s.forceChargeOnRetries !== 0) return null;
  if (s.windowEndMs == null || nowMs >= writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS) return null;
  if (o.gridPresent !== true || o.vitalsRed) return null;
  return { kind: 'onEarlyRetry', slots: [...notOn] };
}

/**
 * v1.186.0 — section 2b: is the ON we issued actually applied? One check shortly after
 * the ON (and one after the re-issue), NOT a watch over the whole run: the panel switches
 * each slot OFF by itself as its Core reaches the ceiling (2026-09-23: ch1 at 04:19, ch3 at
 * 04:30, before the software stop at 04:35), so a slot reading OFF later is not a failure.
 *  - Stale readback (slotsOn null) ⇒ wait. Absence is not evidence either way.
 *  - Every slot of ours reads ON, or its Core already sits at the panel's ceiling ⇒ verified.
 *    Success needs no grace (a reading taken after the write that shows ON is proof), and
 *    it is stamped even after the warning — a late apply resolves the record.
 *  - Past FORCE_CHARGE_ON_VERIFY_AFTER_MS from the last attempt: re-issue ON to the slots
 *    still OFF, once — under the start's own grid and vitals gates, since it is a new grid-
 *    charge write — then warn. The warning is once per night (forceChargeOnFailedAtMs).
 * A REJECTED ON write (cloud error, timeout, rate limit) lands here the same way: its slot
 * never reads ON.
 * v1.209.0 — a slot of ours that is left out now because the pool alarm names its Core out of the backup pool
 * (ForceChargeOpts.poolOutSlots; the ON went to it before that) is exempt as a slot at the panel's ceiling is:
 * its reading OFF is not judged a failure of the ON, and it is in no re-issue (an ON target the alarm rules out).
 * It is reported as out of the pool (`outOfPool`), never as at the ceiling: a Core out of the pool whose own
 * percent reads at the ceiling was not switched off by the panel at the end of its charge. The rule that a
 * verified verdict needs a slot of ours reading ON stands, and the slot must be IN THE POOL: a slot named out that
 * reads ON proves nothing (its Core takes no charge), so it neither verifies the ON nor makes a failure partial.
 * A FAILURE WITH NO IN-POOL SLOT OF OURS READING ON NAMES THE EXEMPT SLOTS TOO. Every reader of a failure takes a
 * list shorter than `ours` as "the ON took on the others" (partialForceChargeOnFailureSlots, lineRunGone, the push,
 * the morning summary). With no in-pool slot reading ON the ON took on no Core that can take a charge, and the
 * failure carries every slot of ours out of the pool beside the slots that read OFF under the ceiling. With an
 * in-pool slot reading ON the failure is partial whatever the list holds, and the exempt slot stays out of it. With
 * every slot of ours out of the pool there is no slot a re-issue may be sent to: the failure is declared after the
 * same grace, with no re-issue (`noRetry` is not set: that flag says the window was too short for one).
 */
function verifyForceChargeOn(
  s: NightActuationState, nowMs: number, o: ForceChargeOpts, ours: number[],
): ForceChargeAction {
  if (s.forceChargeOnVerifiedAtMs != null) return { kind: 'none' };
  if (o.slotsOn == null) return { kind: 'none' };
  const outOfPool = (n: number): boolean => o.poolOutSlots != null && o.poolOutSlots.includes(n);
  const ceiling = panelStopCeilingPct(s, o);
  const atCeiling = (n: number): boolean => {
    const soc = o.slotSocPct?.[n];
    return ceiling != null && typeof soc === 'number' && Number.isFinite(soc) && soc >= ceiling;
  };
  const notOn = ours.filter((n) => !o.slotsOn!.includes(n) && !atCeiling(n) && !outOfPool(n));
  // v1.186.0 — an all-exempt verdict needs at least one slot of ours actually reading ON:
  // with none ON, "every Core at the ceiling" is far likelier a bad reading than a finished
  // charge (ON only starts below the stop), and a false verdict is permanent and silent.
  // v1.209.0 — and a slot reading ON whose Core the pool alarm names out of the pool is no such proof: a Core out of
  // the pool takes no charge, whatever its Charge Now reads. With none named out this is the test of the release before.
  const anyOn = ours.some((n) => o.slotsOn!.includes(n) && !outOfPool(n));
  if (notOn.length === 0 && anyOn) {
    const off = ours.filter((n) => !o.slotsOn!.includes(n) && !outOfPool(n));
    const out = ours.filter(outOfPool);
    return out.length > 0 ? { kind: 'onVerified', atCeiling: off, outOfPool: out } : { kind: 'onVerified', atCeiling: off };
  }
  // v1.209.0 — a slot out of the pool is in no re-issue; with none named out `pending` is the list of the release before.
  const judged = ours.some(outOfPool) ? ours.filter((n) => !outOfPool(n)) : ours;
  const pending = notOn.length > 0 ? notOn : judged;
  // v1.209.0 — the slots a failure names. With no slot of ours IN THE POOL reading ON, the slots out of the pool are
  // named too, whatever their Charge Now reads (see the header): a shorter list would be read as a failure on SOME
  // slots of an ON that took on no Core that can take a charge.
  const outOurs = anyOn ? [] : ours.filter(outOfPool);
  const failed = outOurs.length > 0 ? ours.filter((n) => pending.includes(n) || outOurs.includes(n)) : pending;
  if (failed.length === 0) return { kind: 'none' };
  if (s.forceChargeOnFailedAtMs != null) return { kind: 'none' };
  const since = nowMs - (s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs!);
  // v1.214.0 — the early re-issue, inside the grace; past it the 15-min check below runs as before.
  const early = forceChargeOnEarlyRetryDue(s, nowMs, o, notOn, since);
  if (early != null) return early;
  if (since < FORCE_CHARGE_ON_VERIFY_AFTER_MS) return { kind: 'none' };
  // v1.209.0 — every slot of ours is out of the pool and none reads ON: nothing a re-issue may be sent to.
  if (pending.length === 0) return { kind: 'onFailed', slots: failed };
  if (s.forceChargeOnRetries < FORCE_CHARGE_ON_MAX_RETRIES) {
    // v1.186.0 — too close to the window end for a re-issue: it would share the per-slot
    // cooldown with the window-end OFF (which then came back rate-limited and the slot kept
    // grid-charging past the close). Warn instead — the forfeit is reported, never silent.
    // The re-issue is a raise: the cutoff runs from writeWindowEndMs — the window close, or an
    // hour before on-peak if that is sooner.
    if (s.windowEndMs == null || nowMs >= writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS) {
      return { kind: 'onFailed', slots: failed, noRetry: true };
    }
    // The re-issue starts a grid charge on those slots: the grid must be KNOWN present and
    // the host healthy, exactly as for the start. Otherwise wait — it is not yet a failure.
    if (o.gridPresent !== true || o.vitalsRed) return { kind: 'none' };
    // v1.214.0 — and never inside the cooldown of the early re-issue's writes (measured from when they finished): a slow
    // early write (a PUT has no timeout of its own) would otherwise leave this one rate-limited on that slot.
    if (s.forceChargeOnEarlyRetryAtMs != null && nowMs - s.forceChargeOnEarlyRetryAtMs < FORCE_CHARGE_ON_WRITE_COOLDOWN_MS) return { kind: 'none' };
    return { kind: 'onRetry', slots: pending };
  }
  return { kind: 'onFailed', slots: failed };
}

/** v1.200.0 (Fix10 review 2) — PURE. No re-ON can come of a record again: the night's budget is spent, or the re-ON's cutoff has passed.
 *  lineReOnDue's own two refusals no later tick lifts; every other one is a reading, and the one source of what the served plan says. */
export function lineReOnGone(
  s: Pick<NightActuationState, 'forceChargeLineReOns' | 'windowEndMs' | 'nextOnPeakStartMs'>, nowMs: number,
): boolean {
  return !(s.forceChargeLineReOns < FORCE_CHARGE_LINE_REON_MAX) || s.windowEndMs == null
    || nowMs >= writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS;
}

/**
 * v1.200.0 (review) — PURE. The LINE re-ON: a line night has no software stop, but the panel has one of
 * its own — it switches a slot's Charge Now OFF as the slot's Core reaches the force-charge ceiling, and
 * leaves it OFF. Below the ceiling the house (and an EV) then draw the pool again. A start pulled early (a
 * predicted EV, a big lift) reaches the ceiling hours before the close; a load that arrives after that
 * took the pool under the line on 8 of 200 emulated year nights (a 20 kWh EV predicted, a 7 kW one
 * arriving 90 min out). So, on a line night whose ON was VERIFIED, when the pool reads under the start
 * target (⌈L⌉ + H) and slots of ours read OFF (connected, and not at the ceiling), those slots are switched
 * back ON — under the start's own gates: the grid KNOWN present, the host healthy, a coherent pool
 * reading, a live slot readback, and a live panel ceiling the pool is under. At most
 * FORCE_CHARGE_LINE_REON_MAX a night, FORCE_CHARGE_ON_VERIFY_AFTER_MS apart, and never inside
 * FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the write window's end (a re-ON shares each slot's command cooldown
 * with the close's OFF). A slot an operator switched OFF in the app reads the same and is switched back
 * on, within the same budget: the documented off switches of a line night are NIGHT_CHARGE_MODE advisory
 * and the per-night cancel. null when not due.
 */
export function lineReOnDue(
  s: NightActuationState, nowMs: number, o: ForceChargeOpts, ours: readonly number[],
): Extract<ForceChargeAction, { kind: 'lineReOn' }> | null {
  if (s.forceChargeOnAtMs == null || s.forceChargeOffAtMs != null || s.forceChargeOnVerifiedAtMs == null) return null;
  if (lineReOnGone(s, nowMs)) return null;
  const mode = forceChargeModeOf(s, gatesOf(o));
  if (mode?.kind !== 'line') return null;
  const last = s.forceChargeLineReOnAtMs ?? s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs;
  if (nowMs - last < FORCE_CHARGE_ON_VERIFY_AFTER_MS) return null;
  if (o.vitalsRed || !o.socCoherent || o.gridPresent !== true || o.gridStaLost) return null;
  if (o.slotsOn == null || o.poolSocPct == null || !Number.isFinite(o.poolSocPct)) return null;
  if (o.poolSocPct >= mode.startTargetPct) return null;
  const rb = o.ceilingReadbackPct;
  if (rb == null || !Number.isFinite(rb) || rb < FORCE_CHARGE_CEILING_MIN_PCT || rb > FORCE_CHARGE_CEILING_MAX_PCT || rb <= o.poolSocPct) return null;
  // A slot whose Core still reads at the panel's stop ceiling would only latch again: not switched.
  const stopAt = panelStopCeilingPct(s, o);
  const coreBelowStop = (n: number): boolean => {
    const soc = o.slotSocPct?.[n];
    return stopAt == null || typeof soc !== 'number' || !Number.isFinite(soc) || soc < stopAt;
  };
  // v1.209.0 — and never a slot left out for the pool alarm (poolOutSlots): its Core takes no charge.
  const slots = ours.filter((n) => !o.slotsOn!.includes(n) && o.connectedSlots.includes(n) && coreBelowStop(n) && !(o.poolOutSlots != null && o.poolOutSlots.includes(n)));
  return slots.length > 0 ? { kind: 'lineReOn', slots } : null;
}

/**
 * v1.200.0 (review) — PURE. While ON in LINE mode, a panel ceiling synced ABOVE the line mode's own
 * (mode.panelCeilingPct) is lowered to it. It arises only when the cost gate goes off mid-run on a
 * cost-dominant night (synced at the cost ceiling, e.g. 90; the line mode's own is 80 for an ask of 56):
 * line mode has no software stop, so without this the stale cost ceiling was the only stop and the pool
 * overshot the line mode's ceiling by ten points. One write (the stamp moves to the lowered value, so it
 * does not repeat); a write the panel refuses leaves the cost ceiling as the stop — the pre-fix overshoot,
 * economic only. null when not due — on every record whose synced ceiling is the mode's, i.e. every night
 * but that one.
 * (review 2) It LOWERS ONLY WHAT THE PANEL HOLDS: a live readback inside the panel's documented 80..100 that
 * reads ABOVE the mode's ceiling. A panel reading at or under it (its ceiling lowered in the app mid-night)
 * is left alone — writing the mode's ceiling there would RAISE it, a new grid-charge reach the night never
 * armed (the reviewer's probe: cost 90, ask 75, the panel at 80, the mode's 85). Because it can only lower,
 * it is allowed under red host vitals, as the OFFs are: the safe direction.
 */
export function lineCeilingLoweringDue(
  s: NightActuationState, o: ForceChargeOpts,
): Extract<ForceChargeAction, { kind: 'syncCeiling' }> | null {
  const mode = forceChargeModeOf(s, gatesOf(o));
  if (mode?.kind !== 'line') return null;
  const synced = syncedCeilingPct(s);
  if (synced == null || synced <= mode.panelCeilingPct) return null;
  const rb = o.ceilingReadbackPct;
  if (rb == null || !Number.isFinite(rb) || rb < FORCE_CHARGE_CEILING_MIN_PCT || rb > FORCE_CHARGE_CEILING_MAX_PCT) return null;
  if (!(rb > mode.panelCeilingPct)) return null;
  return { kind: 'syncCeiling', pct: mode.panelCeilingPct, prior: s.forceChargeCeilingPriorPct ?? rb };
}

/**
 * v1.200.0 (review 2) — PURE. A line re-ON's READBACK CHECK, as the first ON has one (verifyForceChargeOn): once,
 * FORCE_CHARGE_ON_VERIFY_AFTER_MS after the re-ON's writes, on a live slot readback (a stale one decides
 * nothing). The slots the re-ON switched that still read OFF, their Cores under the panel's stop ceiling, did not
 * take effect (a Core at the ceiling was switched off by the panel again); with none reading ON, every one is
 * counted not applied (an all-exempt verdict with nothing ON is far likelier a bad reading). It writes nothing:
 * the record keeps the verdict for the line-at-risk push and the morning account, and the budget's next re-ON
 * (lineReOnDue) is the retry. null when no re-ON is pending its check — a re-ON whose every write came back
 * rate-limited stamps no slots (it never reached the panel).
 */
export function lineReOnCheckDue(
  s: NightActuationState, nowMs: number, o: ForceChargeOpts,
): Extract<ForceChargeAction, { kind: 'lineReOnChecked' }> | null {
  const slots = s.forceChargeLineReOnSlots;
  const at = s.forceChargeLineReOnAtMs;
  if (at == null || slots == null || slots.length === 0) return null;
  if (s.forceChargeLineReOnCheckedAtMs != null && s.forceChargeLineReOnCheckedAtMs >= at) return null;
  if (nowMs - at < FORCE_CHARGE_ON_VERIFY_AFTER_MS || o.slotsOn == null) return null;
  const ceiling = panelStopCeilingPct(s, o);
  const atCeiling = (n: number): boolean => {
    const soc = o.slotSocPct?.[n];
    return ceiling != null && typeof soc === 'number' && Number.isFinite(soc) && soc >= ceiling;
  };
  const notOn = slots.filter((n) => !o.slotsOn!.includes(n) && !atCeiling(n));
  const anyOn = slots.some((n) => o.slotsOn!.includes(n));
  return { kind: 'lineReOnChecked', slots: [...slots], notApplied: notOn.length === 0 && !anyOn ? [...slots] : notOn };
}

/**
 * v1.200.0 (review 4) — PURE. What a re-ON's readback check (lineReOnCheckDue) stamps on the record (index.ts persists it;
 * the check writes nothing): when it ran, the slots still reading OFF, a re-ON with any of them counted not applied, and —
 * when a slot it switched took it (as lastLineReOnApplied judges) — that re-ON's write time as the latest re-ON that took
 * effect (forceChargeLineReOnAppliedAtMs). That stamp outlives the next re-ON: a later one that did not take effect leaves
 * it the last ON of ours that did (lineTrendReference, the morning account).
 */
export function lineReOnCheckedStamp(
  s: Pick<NightActuationState, 'forceChargeLineReOnAtMs' | 'forceChargeLineReOnsNotApplied'>,
  nowMs: number, a: Pick<Extract<ForceChargeAction, { kind: 'lineReOnChecked' }>, 'slots' | 'notApplied'>,
): Partial<Pick<NightActuationState, 'forceChargeLineReOnCheckedAtMs' | 'forceChargeLineReOnNotAppliedSlots' | 'forceChargeLineReOnsNotApplied' | 'forceChargeLineReOnAppliedAtMs'>> {
  const took = a.slots.some((n) => !a.notApplied.includes(n));
  return {
    forceChargeLineReOnCheckedAtMs: nowMs,
    forceChargeLineReOnNotAppliedSlots: [...a.notApplied],
    ...(a.notApplied.length > 0 ? { forceChargeLineReOnsNotApplied: s.forceChargeLineReOnsNotApplied + 1 } : {}),
    ...(took && s.forceChargeLineReOnAtMs != null ? { forceChargeLineReOnAppliedAtMs: s.forceChargeLineReOnAtMs } : {}),
  };
}

/**
 * v1.200.0 (review) — PURE. The WRITE-AHEAD stamp of an ON (index.ts persists it before the writes):
 *  - `forceChargeMode`: the mode it is switched ON in (forceChargeModeOf on the record and the gates NOW) —
 *    the ledger's force_charge_mode, the ON-failure push's line sentence, the morning account;
 *  - `forceChargeCeilingSyncedPct`: the mode's panel ceiling. decideForceCharge switches ON only on a tick
 *    whose readback equals it, so it is the ceiling the panel holds — also on a night that needed no sync
 *    (the panel already read it). Without the stamp the ON verify fell back to desired(cost ceiling): a
 *    line night with c = 70 and ask 90 (panel at 100, unsynced) exempted a slot refusing the ON at 84% as
 *    "at the ceiling" and verified it falsely.
 */
export function forceChargeOnStamp(
  s: NightActuationState, nowMs: number, slots: readonly number[], gates: ForceChargeGates,
): Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeSlots' | 'forceChargeMode' | 'forceChargeCeilingSyncedPct'> {
  const mode = forceChargeModeOf(s, gates);
  return {
    forceChargeOnAtMs: nowMs,
    forceChargeSlots: [...slots],
    forceChargeMode: mode?.kind ?? null,
    forceChargeCeilingSyncedPct: mode != null ? mode.panelCeilingPct : s.forceChargeCeilingSyncedPct,
  };
}

/** v1.200.0 (review 2) — PURE. The outage line a night's RECORD carries: the line (forceChargeLinePct), or its
 *  ask where the line is unknown, whenever the record has a line ask above the reserve maximum — whatever mode
 *  the night runs in. A COST-DOMINANT night (cost mode, its stop at ⌈L⌉ + 10 or above) carries its line too:
 *  that line is what its cost force-charge holds, so its failure and its morning account speak for the line.
 *  null on a night with no line ask (every cost night of v1.199.1, word for word). */
export function forceChargeLineNightPct(
  s: Pick<NightActuationState, 'forceChargeLineAskPct' | 'forceChargeLinePct'>,
): number | null {
  const ask = s.forceChargeLineAskPct;
  if (ask == null || !Number.isFinite(ask) || !(ask > RESERVE_WRITE_MAX_PCT)) return null;
  const line = s.forceChargeLinePct;
  return line != null && Number.isFinite(line) ? line : ask;
}

/** v1.200.0 (Fix9 review 2) — PURE. The window open of a record with no line (forceChargeLineNightPct null): nothing re-arms a record, so
 *  no force-charge for a line can come of it, whatever the reserve or the line does next, and a live recompute of that window says so
 *  (NightChargeInputs.armedNoLineStartMs). null with no record, or one that carries its line. */
export function armedNoLineStartMs(
  s: Pick<NightActuationState, 'day' | 'windowStartMs' | 'forceChargeLineAskPct' | 'forceChargeLinePct'>,
): number | null {
  return s.day != null && forceChargeLineNightPct(s) == null ? s.windowStartMs : null;
}

/** v1.200.0 (Fix10 review 1) — PURE. A verified reserve write of the night still holds: the record's word for what the panel was
 *  last read holding, neither cancelled, restored nor set outside the add-on since. v1.200.1 — or the reserve stood at the target. */
export function reserveWriteStands(
  s: Pick<NightActuationState, 'applyVerifiedAtMs' | 'cancelled' | 'revertedAtMs' | 'foreignSettledAtMs'>
    & Partial<Pick<NightActuationState, 'reserveStandingAtMs' | 'gridLostAtMs'>>,
): boolean {
  return (s.applyVerifiedAtMs != null || s.reserveStandingAtMs != null) && nightSettledKey(s) == null;
}

/**
 * v1.200.1 — PURE. What a START rides: the night's reserve write, applied and verified by readback, or a stood night's stamp on a record
 * that still carries its line, with the grid never read lost since. decideForceCharge asks the stamp's fresh reading on the ON's own
 * tick as well (ForceChargeOpts.reservePct): the stamp decides the night's path once, and is what a pure record reader can see.
 */
export function reserveRideReady(
  s: Pick<NightActuationState, 'appliedAtMs' | 'applyVerifiedAtMs' | 'forceChargeLineAskPct' | 'forceChargeLinePct'>
    & Partial<Pick<NightActuationState, 'reserveStandingAtMs' | 'gridLostAtMs'>>,
): boolean {
  return (s.appliedAtMs != null && s.applyVerifiedAtMs != null)
    || (s.reserveStandingAtMs != null && s.gridLostAtMs == null && forceChargeLineNightPct(s) != null);
}

/** v1.200.0 (Fix10) — PURE. The window open of a record WITH a line whose start is closed (forceChargeStartClosed, the one source),
 *  and why: no force-charge for its line can come of it. 'gatedOff' is what advisory already discloses. null with no record, no line
 *  (armedNoLineStartMs has that one) or a start still to come. It reaches only the plan the card and the entities serve (index.ts),
 *  never a plan an arm or the ledger reads, and nothing written reads it.
 *  (Fix10 review 1) 'started' goes first in forceChargeStartClosed and shadows the stamps behind it, so a run is read apart: one still
 *  on, or one the panel's own stop ended (the re-ON can bring it back), stays armed; a cancel, a restore, a foreign reserve or an OFF
 *  of ours ends it for good (lineReOnDue needs no OFF, and a record starts once), whatever the plan would say of the rest of the night.
 *  (Fix10 review 2) So is a run nothing of ours brings back (lineRunGone) closed, until a reading reopens it. */
export function armedLineStartClosed(
  s: Pick<NightActuationState, 'day' | 'forceChargeOnAtMs' | 'cancelled' | 'revertedAtMs' | 'foreignSettledAtMs' | 'windowStartMs' | 'windowEndMs'
    | 'nextOnPeakStartMs' | 'forceChargeCeilingPct' | 'forceChargeLineAskPct' | 'forceChargeLinePct' | 'appliedAtMs' | 'applyAttemptedAtMs'
    | 'applyVerifiedAtMs' | 'forceChargeOffAtMs' | 'forceChargeOnVerifiedAtMs' | 'forceChargeOnFailedAtMs' | 'forceChargeOnFailedSlots'
    | 'forceChargeSlots' | 'forceChargeLineOffSlots' | 'forceChargeLineReOns' | 'forceChargeLineReOnAtMs'>
    & Partial<Pick<NightActuationState, 'reserveStandingAtMs' | 'gridLostAtMs'>>,
  nowMs: number, gates: ForceChargeGates,
): LineClosure | null {
  if (s.day == null || s.windowStartMs == null || forceChargeLineNightPct(s) == null) return null;
  const key = forceChargeStartClosed(s, nowMs, gates);
  if (key == null || key === 'gatedOff') return null;
  const why: LineStartClosed | null = key !== 'started' ? key : nightSettledKey(s) ?? (s.forceChargeOffAtMs != null ? 'stopped' : lineRunGone(s, nowMs));
  if (why == null) return null;
  return { windowStartMs: s.windowStartMs, why, ...(why !== 'partTaken' && reserveWriteStands(s) ? { writeStands: true as const } : {}) };
}

/** v1.200.0 (Fix10 review 2) — PURE. A run with no OFF that nothing of ours brings back, read off the record:
 *  'notTaken', an ON warned of on every slot (verifyForceChargeOn issues nothing after its warning, a record starts once, and a re-ON
 *  needs a verified ON), until a late apply verifies it; 'partTaken', an ON warned of on some slots, on the same terms: its other slots
 *  may be running, at a rate no walk of three slots states, and it stays out of armedLineRunOn;
 *  'noReOn', a verified run every slot of which last read OFF, whatever switched them off, with no re-ON left (lineReOnGone) and the last
 *  re-ON past its readback grace, until a slot reads ON again. null otherwise: a run still on, or one a re-ON can bring back. */
function lineRunGone(
  s: Pick<NightActuationState, 'forceChargeOnVerifiedAtMs' | 'forceChargeOnFailedAtMs' | 'forceChargeOnFailedSlots' | 'forceChargeSlots'
    | 'forceChargeLineOffSlots' | 'forceChargeLineReOns' | 'forceChargeLineReOnAtMs' | 'windowEndMs' | 'nextOnPeakStartMs'>,
  nowMs: number,
): 'notTaken' | 'partTaken' | 'noReOn' | null {
  if (s.forceChargeOnVerifiedAtMs == null) {
    if (s.forceChargeOnFailedAtMs == null) return null;
    return partialForceChargeOnFailureSlots(s) == null ? 'notTaken' : 'partTaken';
  }
  if (!everySlotReadsOff(s) || !lineReOnGone(s, nowMs)) return null;
  const reOnAt = s.forceChargeLineReOnAtMs;
  return reOnAt != null && nowMs - reOnAt < FORCE_CHARGE_ON_VERIFY_AFTER_MS ? null : 'noReOn';
}

/** v1.200.0 (Fix11) — PURE. The last live readback showed every slot of ours OFF. No reading on record is no such reading. */
function everySlotReadsOff(s: Pick<NightActuationState, 'forceChargeSlots' | 'forceChargeLineOffSlots'>): boolean {
  const off = s.forceChargeLineOffSlots;
  return off != null && oursOf(s).every((n) => off.includes(n));
}

/** v1.200.0 (Fix11) — PURE. The window open of a record with a line whose run is on: a verified ON, no OFF of ours, no one-way stamp, and
 *  not every slot of ours reading off. The plan walks forward from a pool reading and knows no record, so it told a run long on that it
 *  "switches on at" a time, and from the last-start gate on that it is armed and not expected to start (NightChargeInputs.armedLineRunOnStartMs).
 *  An ON in its readback grace, or one warned of in whole or in part, has no verified stamp, and a run every slot of which reads off is
 *  not on: each keeps its words (armedLineStartClosed). (Fix12) Never a partial ON: told it is on, the walk takes the three-slot rate and
 *  drops a true under-the-line warning. A closed start and a run on are never one record. Like the closure, it reaches only the plan the
 *  card and the entities serve, and nothing written reads it. null otherwise. */
export function armedLineRunOn(
  s: Pick<NightActuationState, 'windowStartMs' | 'forceChargeLineAskPct' | 'forceChargeLinePct' | 'forceChargeOnVerifiedAtMs' | 'forceChargeOffAtMs'
    | 'cancelled' | 'revertedAtMs' | 'foreignSettledAtMs' | 'forceChargeSlots' | 'forceChargeLineOffSlots'>,
): number | null {
  const on = s.forceChargeOnVerifiedAtMs != null && s.forceChargeOffAtMs == null && nightSettledKey(s) == null && !everySlotReadsOff(s);
  return on && forceChargeLineNightPct(s) != null ? s.windowStartMs : null;
}

/** ★★★ v1.205.0 — PURE. When a line run on record (armedLineRunOn) was verified ON on every slot of ours (forceChargeOnVerifiedAtMs),
 *  for the plan's at-open allowance (NightChargeInputs.armedLineOnVerifiedAtMs): the plan judges the stamp against its own window
 *  open and pool reading. null with no such run. armedLineRunOn is unchanged. */
export function armedLineRunOnSinceMs(s: Parameters<typeof armedLineRunOn>[0]): number | null {
  return armedLineRunOn(s) != null ? s.forceChargeOnVerifiedAtMs : null;
}

/** v1.200.0 (Fix10 review 2) — a run on record that no re-ON can bring back, for the plan that names one (LineNoReOn.words stands in for
 *  the re-ON's clause, a sentence of its own only where the plan's walk reaches the panel's stop). */
export interface LineNoReOn { windowStartMs: number; words: string }

/** v1.200.0 (Fix10 review 2) — PURE. A record with a line whose verified run stays claimed with no re-ON left (lineReOnGone). Like the
 *  closure, it reaches only the plan the card and the entities serve, and a closure goes first (computeNightChargePlan). (Fix12) An ON
 *  warned of, on every slot or on some, is a closure's ('notTaken', 'partTaken'), so an unverified ON never reaches this: null with no
 *  verified run, or one a re-ON can bring back. */
export function armedLineNoReOn(
  s: Pick<NightActuationState, 'windowStartMs' | 'windowEndMs' | 'nextOnPeakStartMs' | 'forceChargeOnVerifiedAtMs'
    | 'forceChargeLineReOns' | 'forceChargeLineAskPct' | 'forceChargeLinePct'>,
  nowMs: number,
): LineNoReOn | null {
  if (s.windowStartMs == null || forceChargeLineNightPct(s) == null || s.forceChargeOnVerifiedAtMs == null) return null;
  return lineReOnGone(s, nowMs) ? { windowStartMs: s.windowStartMs, words: 'the add-on does not switch it back on tonight' } : null;
}

/** v1.200.0 (Fix10 review 1) — how long after the add-on's close a pool reading is still the close's: the restore's readback grace and
 *  the restart hold of its summary (restoreSummaryDue), the longest a prompt night's summary waits. */
export const LINE_CLOSE_READING_MAX_MS = REVERT_VERIFY_AFTER_MS + REVERT_DEADLINE_HOLD_MAX_MS;

/** v1.200.0 (Fix10 review 1) — PURE. The morning account goes too long after the close for its pool reading to be the close's: a process
 *  down across the close, or a cloud refusing the restore, sends it hours on, and the sun or the house has moved the pool since. It then
 *  says what the pool reads now, with no verdict on the line (the ledger's window_close_soc_pct is the close's, at close + 16 h). */
export function lineCloseReadingLate(s: Pick<NightActuationState, 'windowEndMs' | 'nextOnPeakStartMs'>, nowMs: number): boolean {
  const closeMs = writeWindowEndMs(s);
  return closeMs != null && nowMs - closeMs > LINE_CLOSE_READING_MAX_MS;
}

/** v1.200.0 (Fix10 review 1) — PURE. The line to push at an OFF of ours nothing else reports while a person can act: 'gridLoss' fires on a
 *  not-OK gridSta (offReason: gridStaLost), and the restore's abort needs gridPresent false, so with live grid import beside it, or
 *  the reading unknown, the force-charge ends for good with no restore, no summary and no at-risk push (it needs no OFF of ours yet).
 *  With gridPresent false the abort's own account goes, with the same words. null on a night with no line (v1.199.1).
 *  v1.200.1 — a stood night has no abort, so this is its account with gridPresent false too. */
export function lineGridOffPushDue(
  s: Pick<NightActuationState, 'forceChargeLineAskPct' | 'forceChargeLinePct'> & Partial<Pick<NightActuationState, 'reserveStandingAtMs'>>,
  reason: ForceChargeOffReason, o: Pick<ForceChargeOpts, 'gridPresent'>,
): number | null {
  return reason === 'gridLoss' && (o.gridPresent !== false || s.reserveStandingAtMs != null) ? forceChargeLineNightPct(s) : null;
}

/** v1.200.0 (review 2) — PURE. The ON-failure push's night fields (notify.buildNightForceChargeOnFailure): a
 *  night whose record carries a line names the line (never "toward" a stop, never "no action needed") — in line
 *  mode AND on a cost-dominant night; any other night its cost ceiling, as v1.199.1. Keyed on the record, never
 *  on the stamped mode: a cost-dominant night is stamped 'cost'. */
export function forceChargeOnFailureNight(
  s: Pick<NightActuationState, 'forceChargeLineAskPct' | 'forceChargeLinePct' | 'forceChargeCeilingPct'>,
): { ceilingPct: number | null; lineLinePct: number | null } {
  const line = forceChargeLineNightPct(s);
  return line != null ? { ceilingPct: null, lineLinePct: line } : { ceilingPct: s.forceChargeCeilingPct, lineLinePct: null };
}

/** v1.200.0 (review 2) — the line-at-risk push waits for a reading at least this much older to say the pool is
 *  not rising. Ten minutes at the ~14 kW a pack takes under Charge Now is ~2.5 points of a 92 kWh pool, so a
 *  charging pool shows on whole-percent readings; a shorter span reads a slow charge as flat. (Fix12) So does this one under about
 *  5 kW, a pack beside an EV on the grid cap: lineFlatPushHeld holds that reading until the time left says otherwise. */
export const FORCE_CHARGE_LINE_TREND_MS = 10 * 60_000;
/** v1.200.0 (review 2) — no line-at-risk push inside this much of the add-on's close OFF (writeWindowEndMs). It is
 *  the start's own "not worth starting" margin (FORCE_CHARGE_MIN_RUN_MS, 20 min): a Charge Now switched on by hand
 *  later than that, after the push reaches a phone and the app is opened, buys under ~4 points at the measured
 *  ~14 kW — the push would arrive when nothing can still move the close. */
export const FORCE_CHARGE_LINE_AT_RISK_LEAD_MS = FORCE_CHARGE_MIN_RUN_MS;
/** v1.200.0 (review 6) — the force-charge tick's cadence: index.ts runs the night actuation tick (and the force-charge
 *  safety tick) on a setInterval of this. A decision that waits for a later tick counts the ticks by it
 *  (lineAtRiskPushDue's hand-back hold) and (review 8) keeps one of them as its margin: a later tick reads about a whole
 *  number of these after this one — later by setInterval's drift and its own read lateness, sooner by this tick's. */
export const FORCE_CHARGE_TICK_MS = 60_000;

/**
 * v1.228.0 — THE RECORD WITHOUT THE ORDERS OF THE PANEL'S LIMIT THAT WERE REPEATED past the two a night used to have. PURE. A limit just ordered counts for a
 * quarter of an hour as this add-on's own change (index.ts forceChargeDriftActive), and while it does, a Charge Now or a limit somebody sets in the EcoFlow app is
 * taken for the panel's and not reported. A repeat goes every quarter of an hour for hours: with those counted, nothing a person changed was reported all day.
 */
export function withoutLimitRepeats<S extends NightActuationState>(s: S): S {
  return {
    ...s,
    ...(s.forceChargeCeilingSyncRetries > FORCE_CHARGE_CEILING_SYNC_RETRIES ? { forceChargeCeilingAttemptedAtMs: null } : {}),
    ...(s.forceChargeCeilingRestoreAttempts > FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS ? { forceChargeCeilingRestoreLastAttemptMs: null } : {}),
  };
}

/** ★★★ v1.205.0 — the at-open allowance: the window open to an at-open force-charge running on every Core, as the ticks decide it
 *  (the plan's claim reads it: nightChargeAdvisor.ts assuredClosePct). Five ticks and the ON's readback grace:
 *   1. the reserve write's tick, at or after the open (nightChargeActuator.ts APPLY_LEAD_MS 0): up to a tick of phase;
 *   2. its readback, which the ON rides (reserveRideReady), writing the panel ceiling (the ceiling sync);
 *   3. the ceiling's readback, which sends the ON;
 *   4. the re-issue of a Core that did not take it, FORCE_CHARGE_ON_VERIFY_AFTER_MS on, plus a tick of stamp jitter
 *      (verifyForceChargeOn);
 *   5. a tick for the re-issue to read ON.
 *  2026-11-10: the open 23:00:00, the apply 23:00:47, the ON 23:02:47, the re-issue 23:18:47, every Core ON 23:19:47. Modelled as no
 *  charge on any Core, whatever their number (with one or two connected, one late Core is all of it). Built from code constants
 *  only. Here, after FORCE_CHARGE_TICK_MS, so the module initialises it. */
export const FORCE_CHARGE_OPEN_ALLOWANCE_MS = FORCE_CHARGE_ON_VERIFY_AFTER_MS + 5 * FORCE_CHARGE_TICK_MS;

/** ★★ v1.205.0 (review) — PURE. What a 'lateStart' night's line is too close to its expected close to allow for, by what the at-open
 *  allowance defers (NightChargePlan.cushionLateStartAtOpen): the plan's own force-charge switch-on, where its start is inside the
 *  allowance; otherwise — a start past the allowance, or none expected, where the reach counted from the allowance's end decides —
 *  the window's charge, never a switch-on at the window open the plan does not make (2027-02-15 21:30 on nameplate at 18 h: the
 *  force-charge from ~00:58). The rationale, the 21:30 push, the ARMED lines and the mid-day push word it by this; the card mirrors it
 *  word for word on a line-mode night (web nightChargeText.ts outageLineRow) — on a cost-carried night its row says the force-charge
 *  runs and the line is not claimed. */
export function lateStartAllowanceWords(atOpen: boolean | undefined): string {
  return atOpen === true ? 'a late switch-on at the window open' : "a late start of the window's charge";
}

/** ★★ v1.205.0 (review) — PURE. The ARMED line's tail on a 'lateStart' night, in line mode (forceChargeLineArmNote) and on a night
 *  the cost force-charge carries (index.ts forceChargeArmNote) alike: the median walk's close — the line walk's (the stated level),
 *  or the walk past the cost stop (NightChargePlan.expectedCloseAfterStopPct), never the stop — as the rationale and the 21:30
 *  notice name it, and what the line is too close to it to allow for (lateStartAllowanceWords). Never "NOT held". */
export function lateStartArmTail(closePct: number | null | undefined, atOpen: boolean | undefined): string {
  const close = closePct != null && Number.isFinite(closePct) ? `~${round1(closePct)}%` : 'a level near the line';
  return ` Line NOT assured: ${close} expected at the close, too close to the line to allow for ${lateStartAllowanceWords(atOpen)}.`;
}

/** v1.200.0 (review 2) — one pool reading of a line night's trail (forceChargeLinePoolSamples). */
export interface LinePoolSample { pct: number; atMs: number }

/** v1.200.0 (review 2) — PURE. The trail after a fresh, coherent reading: at most two samples; the newer is
 *  replaced (the older dropped) once it is FORCE_CHARGE_LINE_TREND_MS old, so a sample 10-20 min older than now
 *  is always at hand. The SAME array back when nothing changes (the tick persists only a change: one write per
 *  ten minutes). A clock that went back restarts it. */
export function linePoolSamplesStep(
  samples: ReadonlyArray<LinePoolSample> | null | undefined, pct: number, nowMs: number,
): LinePoolSample[] | null {
  const cur = samples != null && samples.length > 0 ? samples : null;
  if (!Number.isFinite(pct) || !Number.isFinite(nowMs)) return (samples as LinePoolSample[] | null | undefined) ?? null;
  if (cur == null) return [{ pct, atMs: nowMs }];
  const last = cur[cur.length - 1];
  if (nowMs < last.atMs) return [{ pct, atMs: nowMs }];
  if (nowMs - last.atMs < FORCE_CHARGE_LINE_TREND_MS) return samples as LinePoolSample[];
  return [last, { pct, atMs: nowMs }];
}

/** v1.200.0 (review 2) — PURE. The newest sample at least FORCE_CHARGE_LINE_TREND_MS older than now, or null. */
export function linePoolReference(samples: ReadonlyArray<LinePoolSample> | null | undefined, nowMs: number): LinePoolSample | null {
  if (samples == null) return null;
  for (let i = samples.length - 1; i >= 0; i--) {
    if (nowMs - samples[i].atMs >= FORCE_CHARGE_LINE_TREND_MS) return { pct: samples[i].pct, atMs: samples[i].atMs };
  }
  return null;
}

/** v1.200.0 (review 3) — PURE. The reference a line night's TREND is judged against (the line-at-risk push, the
 *  ON-reading shape): linePoolReference, but only a reading taken at least FORCE_CHARGE_ON_VERIFY_AFTER_MS after the
 *  last ON of ours (the re-ON, else the ON's last attempt, else the ON) — once that ON had its readback grace to take
 *  effect. A reading from before (the fall that called for the re-ON, or a pool not yet importing) makes a pool now
 *  charging read as falling or flat: the push and the shape log fired on the re-ON working. null otherwise.
 *  (review 4) A re-ON switched nothing on when its check found it not applied, or it never reached the panel (every
 *  write rate-limited): lastLineReOnApplied false. It is no ON of ours then — the last is the latest re-ON that took
 *  effect (forceChargeLineReOnAppliedAtMs), else the ON — and the fall that called for it still stands: a night whose
 *  re-ONs never took is pushed as soon as the check says so, not 25-35 min later (past the 20-min lead on a late re-ON).
 *  (review 5) …and an ON SEEN on the readback that no ON write of ours explains in time (forceChargeLineOnSeenAtMs,
 *  lineNightObservations) is waited out the same way: a re-ON read past as not applied whose slots then read ON (a late
 *  apply, one all-OFF reading at its check), or Charge Now switched on in the app after the push, is a pool beginning to
 *  charge — judged against the fall before it, the push and the shape log fired on it (the close plant: 3,271 shape logs
 *  on 7,480 nights with a re-ON applied a minute after its check, 2,476 with a person following the push).
 *  (Fix9) …and so is the ON VERIFIED LATE (onVerifiedLateAtMs): its readback first read it on FORCE_CHARGE_ON_VERIFY_AFTER_MS or
 *  more after its last attempt (unmeasured; round 7's night: re-issued at +15, warned at +30, its slots ON from +40). The slots
 *  read OFF are on the record only after the verify (lineNightObservations), so no ON is seen for it: judged against the pool
 *  from before the slots read ON, the tick after the verify pushed 'onNotRising' on a pool beginning to charge, and spent the
 *  once-a-night push. The verify's own reading is the ON seen; it writes nothing. */
export function lineTrendReference(
  s: Pick<NightActuationState, 'forceChargeLinePoolSamples' | 'forceChargeLineReOnAtMs' | 'forceChargeOnLastAttemptMs' | 'forceChargeOnAtMs'
    | 'forceChargeLineReOnSlots' | 'forceChargeLineReOnCheckedAtMs' | 'forceChargeLineReOnNotAppliedSlots' | 'forceChargeLineReOnAppliedAtMs'
    | 'forceChargeLineOnSeenAtMs' | 'forceChargeOnVerifiedAtMs'>,
  nowMs: number,
): LinePoolSample | null {
  const ref = linePoolReference(s.forceChargeLinePoolSamples, nowMs);
  const reOn = lastLineReOnApplied(s) !== false ? s.forceChargeLineReOnAtMs : s.forceChargeLineReOnAppliedAtMs;
  const ownOn = reOn ?? s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs;
  // (Fix9) An ON verified late is an ON seen at its verify (onVerifiedLateAtMs); the later of the two is the one waited out.
  const lateOn = onVerifiedLateAtMs(s);
  const seenOn = s.forceChargeLineOnSeenAtMs;
  const seen = seenOn != null && (lateOn == null || seenOn > lateOn) ? seenOn : lateOn;
  const lastOn = ownOn != null && seen != null && seen > ownOn ? seen : ownOn;
  if (ref == null || lastOn == null || ref.atMs < lastOn + FORCE_CHARGE_ON_VERIFY_AFTER_MS) return null;
  return ref;
}

/** v1.200.0 (Fix9) — PURE. When the ON was verified, where its readback first read it on FORCE_CHARGE_ON_VERIFY_AFTER_MS or more
 *  after its last attempt (the re-issue, else the ON): an ON applied late, past the grace an ON write of ours is given — the reading
 *  that saw it is the ON seen, as lineNightObservations stamps one (lineTrendReference). null otherwise. */
export function onVerifiedLateAtMs(
  s: Pick<NightActuationState, 'forceChargeOnVerifiedAtMs' | 'forceChargeOnLastAttemptMs' | 'forceChargeOnAtMs'>,
): number | null {
  const at = s.forceChargeOnVerifiedAtMs;
  const attempt = s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs;
  return at != null && attempt != null && at - attempt >= FORCE_CHARGE_ON_VERIFY_AFTER_MS ? at : null;
}

/** The slots a force-charge of ours covers: the record's, or all of them when the list is gone (decideForceCharge). */
function oursOf(s: Pick<NightActuationState, 'forceChargeSlots'>): number[] {
  return s.forceChargeSlots != null && s.forceChargeSlots.length > 0 ? [...s.forceChargeSlots] : [...ALL_SOURCE_SLOTS];
}

/**
 * v1.200.0 (review 2) — PURE. What a line night's tick stamps on the record before it decides (index.ts persists
 * a change only):
 *  - the pool trail (linePoolSamplesStep), on a fresh, coherent reading, while a force-charge of ours is ON and
 *    no OFF has been issued;
 *  - the PANEL'S OWN STOP (forceChargeLinePanelOffAtMs): after the verified ON, a live readback showing every slot
 *    of ours OFF with a Core at the panel's stop ceiling (one point under it counts: a reading taken just after
 *    the last slot latched). It is the shape measured on 2026-09-23 and 2026-10-02. Stamped once per episode: a
 *    second latch re-stamps it only once a re-ON's readback grace has run (a re-ON just written still reads OFF), or
 *    (review 6) after a slot of ours seen ON again since the stop (forceChargeLineOnSeenAtMs, a reading: no grace) — a
 *    person's ON after the push that the panel then stops at its ceiling is a stop of its own;
 *  - (review 5) THE SLOTS READ OFF (forceChargeLineOffSlots), and an ON SEEN AGAIN (forceChargeLineOnSeenAtMs): a slot
 *    the last live readback showed OFF reading ON now, outside the FORCE_CHARGE_ON_VERIFY_AFTER_MS readback grace of an
 *    ON write of ours that reached the panel (the last re-ON with slots on the record, else the ON's last attempt).
 *    Nothing of ours explains it in time: a re-ON applied after its check found it not applied (an ON readback lagged past
 *    14 min on 2026-10-06), a check whose one reading showed every slot OFF, Charge Now switched on in the app after the
 *    push. The trend waits it out like an ON of ours (lineTrendReference).
 * Only on a night whose record carries a line ask; null when there is nothing new to stamp.
 */
export function lineNightObservations(
  s: NightActuationState, nowMs: number, o: ForceChargeOpts,
): Partial<Pick<NightActuationState, 'forceChargeLinePoolSamples' | 'forceChargeLinePanelOffAtMs' | 'forceChargeLineOffSlots' | 'forceChargeLineOnSeenAtMs'>> | null {
  if (forceChargeLineNightPct(s) == null || s.forceChargeOnAtMs == null || s.forceChargeOffAtMs != null) return null;
  const out: Partial<Pick<NightActuationState, 'forceChargeLinePoolSamples' | 'forceChargeLinePanelOffAtMs' | 'forceChargeLineOffSlots' | 'forceChargeLineOnSeenAtMs'>> = {};
  if (o.socCoherent && o.poolSocPct != null && Number.isFinite(o.poolSocPct)) {
    const next = linePoolSamplesStep(s.forceChargeLinePoolSamples, o.poolSocPct, nowMs);
    if (next !== s.forceChargeLinePoolSamples) out.forceChargeLinePoolSamples = next;
  }
  if (s.forceChargeOnVerifiedAtMs != null && o.slotsOn != null) {
    const ours = oursOf(s);
    const stop = panelStopCeilingPct(s, o);
    const allOff = ours.every((n) => !o.slotsOn!.includes(n));
    const coreAtStop = stop != null && ours.some((n) => {
      const soc = o.slotSocPct?.[n];
      return typeof soc === 'number' && Number.isFinite(soc) && soc >= stop - 1;
    });
    const prev = s.forceChargeLinePanelOffAtMs;
    const reOn = s.forceChargeLineReOnAtMs;
    const seenOn = s.forceChargeLineOnSeenAtMs;
    const newEpisode = prev == null || (reOn != null && reOn > prev && nowMs - reOn >= FORCE_CHARGE_ON_VERIFY_AFTER_MS)
      || (seenOn != null && seenOn > prev);
    if (allOff && coreAtStop && newEpisode) out.forceChargeLinePanelOffAtMs = nowMs;
    const offNow = ours.filter((n) => !o.slotsOn!.includes(n));
    const prevOff = s.forceChargeLineOffSlots ?? [];
    if (offNow.length !== prevOff.length || offNow.some((n) => !prevOff.includes(n))) out.forceChargeLineOffSlots = offNow;
    const ownOn = (s.forceChargeLineReOnSlots != null && s.forceChargeLineReOnSlots.length > 0 ? s.forceChargeLineReOnAtMs : null)
      ?? s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs;
    if (prevOff.some((n) => o.slotsOn!.includes(n)) && nowMs - ownOn >= FORCE_CHARGE_ON_VERIFY_AFTER_MS) out.forceChargeLineOnSeenAtMs = nowMs;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** v1.200.0 (review 2) — why the add-on cannot act on a line at risk (lineAtRiskPushDue):
 *  - 'onNotRising' — slots of ours read ON and the pool is not rising (the UNMEASURED ON-reading latch, or a late
 *    load taking the grid cap): no re-ON keys on a slot reading ON;
 *  - 'reOnSpent' / 'reOnNotApplied' — the FORCE_CHARGE_LINE_REON_MAX re-ONs are spent (the last one's readback
 *    check found it not applied);
 *  - 'reOnHeld' — a re-ON is possible but its gates hold it (the grid not known present, red vitals, no
 *    coherent reading, no live panel ceiling the pool is under);
 *  - 'reOnRefused' — (review 5) the last re-ON came back rate-limited on every write (the add-on's own per-slot write
 *    cooldown; handed back: no slots on the record) and its retry — (review 6) the first tick FORCE_CHARGE_ON_VERIFY_AFTER_MS
 *    or more after it — (review 8) is not due a full tick before the re-ON's cutoff: a tick may still bring it before the
 *    cutoff, or not (reOnRetryPossible), or none can;
 *  - 'costMode' — a COST-DOMINANT night: its cost force-charge has its own stop and no re-ON. */
export type LineAtRiskCause = 'onNotRising' | 'reOnSpent' | 'reOnNotApplied' | 'reOnHeld' | 'reOnRefused' | 'costMode';

/** v1.200.0 (review 2) — a line at risk (lineAtRiskPushDue), for the push and its log line. */
export interface LineAtRisk {
  cause: LineAtRiskCause;
  /** Slots of ours reading OFF, connected, their Cores under the panel's stop ceiling: switch Charge Now on. */
  offSlots: number[];
  /** Slots of ours reading ON while the pool is not rising: stopping a large load may let the pool rise; with none on, off and on again may restart the charge. */
  onSlots: number[];
  poolPct: number;
  /** The reading at least FORCE_CHARGE_LINE_TREND_MS older the pool is not above. */
  refPct: number;
  refAtMs: number;
  /** The at-risk threshold: the line mode's start target (⌈L⌉ + H at least), or ⌈L⌉ + H on a cost-dominant night. */
  thresholdPct: number;
  linePct: number;
  /** When the add-on switches the force-charge off (writeWindowEndMs). */
  closeAtMs: number;
  /** The last re-ON check's slots still reading OFF (forceChargeLineReOnNotAppliedSlots) that read OFF now too (review 5:
   *  one that reads ON since took it late, or was switched on in the app); null when none checked. */
  reOnNotAppliedSlots: number[] | null;
  /** (review 4) The panel's own stop on the record (forceChargeLinePanelOffAtMs), or null: the push says the re-ONs came
   *  "after the panel's own stop" only with it on record (a slot switched off in the app reads the same). */
  panelOffAtMs: number | null;
  /** (review 8) On 'reOnRefused': whether a tick CAN still bring the handed-back re-ON's retry — its spacing (the stamp +
   *  FORCE_CHARGE_ON_VERIFY_AFTER_MS) ends before the re-ON's cutoff. When it can, the push cannot know whether one will (the
   *  hold's margin pushes for a retry due within a tick of the cutoff), so it says the add-on may try once more; when it
   *  cannot, lineReOnDue refuses every later tick, and the push says so. false on every other cause. */
  reOnRetryPossible: boolean;
}

/**
 * v1.200.0 (Fix12) — PURE. Does a FLAT pool wait, with every slot of ours that counts reading ON? Whole-percent readings 10-20 min apart
 * cannot tell a stopped charge from a slow one: a pack importing under about 5 kW beside an EV on the grid cap reads level, hours before
 * the close, and the push said "not rising", told a person to switch Charge Now off and on for nothing, and spent its one go of the night
 * (on a healthy 11.52 kW EV night, 318 min before a close of 74 over a 55.55 line). So it waits until the time left no longer covers the
 * charge to the ask at a rate the plant can deliver: the line's latest start (lineLatestStartMs), less the push's own lead. A held tick returns no
 * risk and spends nothing, so the once-a-night stamp stays free for the real thing. Each choice is deliberate:
 *  - A rate the plant can deliver and no EV energy (lineDeliverableRateKw, EV null): the live rate and the EV's kWh are what inflate the
 *    lead on exactly the nights of the false alarm (3 kW live beside an EV opens the gate at once at a 70% line). On 3 Cores at the 17 kW
 *    cap and a 0.6-3.6 kW house the plant takes 12.4-15.2 kW, so the 10 kW sits under it and the gate opens early enough to act on. A slower
 *    plant is what the slot bound is for: a one-Core home (31 kWh, 5.5 kW) on a line of 90 needs about 134 min, and held at 10 kW to T-108
 *    a restart closed 10 points short.
 *  - NOT the grid cap and NOT the house, on purpose. Measured over stuck nights, the cap adds nothing at 12 kW, where it never binds (cap ×
 *    0.927 is 11.1), and at 10 kW moves only 40 to 45 of 58 reached; and with the house back in, the EV false alarm reopens, because the
 *    panel's load includes the EV. So a plant capped under about 12 kW, or a steady 7-10 kW house, keeps a residual: it delivers less than
 *    this rate, is pushed later, and a restart there may no longer reach the line. Disclosed, not fixed.
 *  - Where the plant delivers more than this rate, timed nights lose nothing: with no EV the start is timed to ⌈L⌉ + 5 by the close less 20
 *    min, so this gate opens BEFORE the ON's first trend reading (ON + 25 min): at a 2 kW house, on minute ticks, L 52.62 at T-51 against
 *    T-41, L 70.55 at T-151 against T-113, L 55.55 from pool 45 at T-95 against T-73, and a stuck charge is pushed when it always was (the
 *    close test's 2,040 nights, ON + 31 min on each). Only a start a load pulled early is held.
 *  - Only with no slot reading off (lineAtRiskPushDue): a slot off EXPLAINS a flat pool, and its pushes (reOnHeld, reOnRefused, reOnSpent,
 *    reOnNotApplied) are real on a flat reading. Nor on a FALLING reading: neither is a slow charge. A flat pool above the ask stays out.
 *  - A pool size not known holds nothing: as lineAtRiskPushDue's hand-back hold, every doubt goes to the push.
 */
export function lineFlatPushHeld(
  nowMs: number, closeAtMs: number, askPct: number, poolSocPct: number, fullKwh: number | null | undefined, slotCount: number,
): boolean {
  if (fullKwh == null || !(fullKwh > 0)) return false;
  return nowMs < lineLatestStartMs(closeAtMs, askPct, poolSocPct, fullKwh, lineDeliverableRateKw(slotCount), null, slotCount) - FORCE_CHARGE_LINE_AT_RISK_LEAD_MS;
}

/**
 * v1.200.0 (review 2) — PURE. THE LINE AT RISK, while a person can still act. A line night's only in-night remedy
 * after its verified ON is the re-ON (lineReOnDue), and it keys on slots reading OFF, spends at most
 * FORCE_CHARGE_LINE_REON_MAX, and rides the start's gates. Every other way the line is lost after the start —
 * the ON-reading latch (UNMEASURED on this plant: a slot that keeps reading ON at its ceiling and stops
 * importing), a re-ON refused or never applied, a spent budget, gates holding, an unpredicted late load taking
 * the grid cap — went unseen until the morning. Due when ALL hold:
 *  - the record carries a line ask (forceChargeLineNightPct) and the live gates still ride it: the line gate on
 *    (never in advisory mode, never on the backup leg) and a mode — LINE, or COST-DOMINANT (cost mode on a record
 *    with a line ask, whose cost force-charge is what carries the line);
 *  - the ON verified, NO OFF ISSUED (a cost-dominant night's own software stop ends it too), and more than
 *    FORCE_CHARGE_LINE_AT_RISK_LEAD_MS before the add-on's close OFF (review 3: not at it — the re-ON's own cutoff);
 *  - a fresh, coherent pool reading UNDER the night's at-risk threshold: the line mode's start target (the value
 *    lineReOnDue switches back on under), or ⌈L⌉ + H on a cost-dominant night — its cost target (⌈L⌉ + 2H or
 *    more) is an economic level, and falling short of it is no line risk; ⌈L⌉ + H is the same margin over the
 *    line the line mode times its start and its re-ON to;
 *  - the add-on cannot act on it now: no re-ON due, nor (review 5) a handed-back re-ON's retry still to come before the
 *    re-ON's cutoff — (review 6) on a tick, counted at FORCE_CHARGE_TICK_MS from this one, (review 8) with a full tick of
 *    margin before the cutoff;
 *  - the pool NOT RISING against a reading at least FORCE_CHARGE_LINE_TREND_MS older taken at least
 *    FORCE_CHARGE_ON_VERIFY_AFTER_MS after the last ON of ours (lineTrendReference, review 3) — so none while a re-ON (or
 *    the ON) may yet take effect; FALLING under the threshold, or FLAT at or under ⌈L⌉ (review 3: a flat pool above
 *    ⌈L⌉ is a pack importing slowly beside a load on the grid cap — 392 of the 429 emulated pushes on carried nights), and
 *    (Fix12) with every slot that counts reading ON, only once the time left no longer covers the charge to ⌈L⌉ at a deliverable
 *    rate (lineFlatPushHeld: a slower charge beside an EV reads flat there too);
 *  - a live slot readback that names a slot a person can switch: one of ours reading OFF (connected, its Core
 *    under the panel's stop ceiling), or reading ON;
 *  - once a night (forceChargeLineAtRiskPushedAtMs, stamped write-ahead by index.ts).
 * No new write rests on the unmeasured ON-reading shape: the add-on tells, a person decides.
 */
export function lineAtRiskPushDue(s: NightActuationState, nowMs: number, o: ForceChargeOpts): LineAtRisk | null {
  if (s.forceChargeLineAtRiskPushedAtMs != null) return null;
  const linePct = forceChargeLineNightPct(s);
  if (linePct == null) return null;
  const gates = gatesOf(o);
  if (!gates.line) return null;
  const mode = forceChargeModeOf(s, gates);
  if (mode == null) return null;
  if (s.forceChargeOnAtMs == null || s.forceChargeOnVerifiedAtMs == null || s.forceChargeOffAtMs != null) return null;
  if (s.windowEndMs == null) return null;
  const closeAtMs = writeWindowEndMs(s)!;
  // (review 3) AT the lead too: it is the re-ON's own cutoff (FORCE_CHARGE_ON_RETRY_CUTOFF_MS, the same 20 min), and a
  // push at that instant would blame the re-ON's gates for a re-ON the cutoff refused.
  if (nowMs >= closeAtMs - FORCE_CHARGE_LINE_AT_RISK_LEAD_MS) return null;
  if (!o.socCoherent || o.poolSocPct == null || !Number.isFinite(o.poolSocPct)) return null;
  const thresholdPct = mode.kind === 'line' ? mode.startTargetPct : s.forceChargeLineAskPct! + FORCE_CHARGE_LINE_HEADROOM_PCT;
  if (!(o.poolSocPct < thresholdPct)) return null;
  const ours = oursOf(s);
  if (lineReOnDue(s, nowMs, o, ours) != null) return null;
  // (review 5) A re-ON handed back (every write rate-limited: no slots on the record) is retried by lineReOnDue once its
  // spacing has run. While that retry can still come before the re-ON's cutoff, it is the add-on's to make: no push (one
  // here blamed the gates — "it needs the grid known present, …" — 14 min before the add-on switched Charge Now back on).
  // A retry the cutoff refuses is none: the push goes, as 'reOnRefused'.
  // (review 6) The retry comes on a TICK: the first one FORCE_CHARGE_ON_VERIFY_AFTER_MS or more after the stamp — index.ts
  // stamps a hand-back after its writes, so on the cadence the 16th after the hand-back's. (review 7 counted to the earliest
  // tick, with a 1-s tolerance; rounds 5-7 each tuned this prediction and each opened the opposite window.)
  // (review 8) BY DESIGN, every doubt goes to the push. retryAtMs is the retry's tick on THIS tick's cadence: the first
  // whole number of FORCE_CHARGE_TICK_MS from this tick's nowMs at or past the stamp + 15 min (at least the next tick: the
  // spacing has not run). The tick that brings it reads within a tick of that, either way: as early as retryAtMs − one tick
  // (a tick before it, running and read late, reaches the stamp + 15 min; never before the stamp + 15 min itself), as late as
  // retryAtMs + one tick + that tick's drift and read lateness (the awaited tick, read less late than this one, falls just
  // short). So the push is held only while retryAtMs lands a FULL FORCE_CHARGE_TICK_MS before the re-ON's cutoff: every hold
  // then leaves two ticks of its cadence before the cutoff, and the next tick — which judges again — reads before the cutoff
  // unless it is lost (the in-flight lock held past it, a throw, or an add-on restart: index.ts runs no tick at boot, so the
  // first comes a tick after the start) or reads a whole tick late. Neither the retry nor the push then needs that tick to
  // bring neither (an OFF of ours ends both): lost, late, with no fresh, coherent reading (no slots, no pool: it cannot be
  // due, and the retry is not), with the add-on's writes blocked (two panels, none pinned: every re-ON due is refused before
  // its stamp, and holds the push, index.ts), or — the retry's own tick — spent on the line ceiling lowering (Fix8: judged
  // after it, but the retry due there waits a tick, and holds the push). The push
  // is once a night, so one sent while the retry's tick falls within a tick of the cutoff may still be followed by the
  // retry: its words say the add-on may try once more (reOnRetryPossible), and where no tick can bring it
  // (the stamp + 15 min at or past the cutoff) that it does not. index.ts also judges the push on the hand-back's own tick,
  // so one on the last tick before the cutoff is pushed there. The count is anchored on the force step's own nowMs, not the
  // tick's start: with a tick of margin and the hold judged again on every tick, that read's lateness decides no outcome.
  const reOnAt = s.forceChargeLineReOnAtMs;
  const reOnCutoffMs = closeAtMs - FORCE_CHARGE_ON_RETRY_CUTOFF_MS;
  const handedBack = reOnAt != null && (s.forceChargeLineReOnSlots == null || s.forceChargeLineReOnSlots.length === 0)
    && s.forceChargeLineReOns < FORCE_CHARGE_LINE_REON_MAX && nowMs - reOnAt < FORCE_CHARGE_ON_VERIFY_AFTER_MS;
  if (handedBack) {
    const ticks = Math.ceil((reOnAt! + FORCE_CHARGE_ON_VERIFY_AFTER_MS - nowMs) / FORCE_CHARGE_TICK_MS);
    const retryAtMs = nowMs + ticks * FORCE_CHARGE_TICK_MS;
    if (retryAtMs + FORCE_CHARGE_TICK_MS < reOnCutoffMs) return null;
  }
  // (review 3) The trend only on readings after the last ON of ours had its readback grace (lineTrendReference): no
  // push while an ON (or re-ON) may yet take effect, nor against the fall that called for it.
  const ref = lineTrendReference(s, nowMs);
  if (ref == null || o.poolSocPct > ref.pct) return null;
  // (review 3) A FLAT pool is at risk only at or under ⌈L⌉: above it, flat whole-percent readings under Charge Now are a
  // pack still importing beside a load on the grid cap (2-4 kW reads flat over 10 min) — the margin is the line's own.
  if (!(o.poolSocPct < ref.pct) && o.poolSocPct > s.forceChargeLineAskPct!) return null;
  if (o.slotsOn == null) return null;
  const stopAt = panelStopCeilingPct(s, o);
  const coreBelowStop = (n: number): boolean => {
    const soc = o.slotSocPct?.[n];
    return stopAt == null || typeof soc !== 'number' || !Number.isFinite(soc) || soc < stopAt;
  };
  const offSlots = ours.filter((n) => !o.slotsOn!.includes(n) && o.connectedSlots.includes(n) && coreBelowStop(n));
  const onSlots = ours.filter((n) => o.slotsOn!.includes(n));
  if (offSlots.length === 0 && onSlots.length === 0) return null;
  // (Fix12) A pool FLAT with every slot that counts reading ON is a slow charge until the time left says otherwise (lineFlatPushHeld).
  if (!(o.poolSocPct < ref.pct) && offSlots.length === 0 && lineFlatPushHeld(nowMs, closeAtMs, s.forceChargeLineAskPct!, o.poolSocPct, o.fullKwh, o.connectedSlots.length)) return null;
  // (review 5) The check's not-applied slots that still read OFF: one reading ON since is no longer "did not take effect".
  const notApplied = s.forceChargeLineReOnNotAppliedSlots != null ? s.forceChargeLineReOnNotAppliedSlots.filter((n) => !o.slotsOn!.includes(n)) : null;
  const cause: LineAtRiskCause = mode.kind === 'cost' ? 'costMode'
    : offSlots.length === 0 ? 'onNotRising'
      : s.forceChargeLineReOns >= FORCE_CHARGE_LINE_REON_MAX
        ? (notApplied != null && notApplied.length > 0 ? 'reOnNotApplied' : 'reOnSpent')
        : handedBack ? 'reOnRefused' : 'reOnHeld';
  return {
    cause, offSlots, onSlots, poolPct: o.poolSocPct, refPct: ref.pct, refAtMs: ref.atMs, thresholdPct, linePct, closeAtMs,
    reOnNotAppliedSlots: notApplied,
    panelOffAtMs: s.forceChargeLinePanelOffAtMs ?? null,
    reOnRetryPossible: cause === 'reOnRefused' && reOnAt! + FORCE_CHARGE_ON_VERIFY_AFTER_MS < reOnCutoffMs,
  };
}

/** v1.200.0 (review 2) — the ON-reading shape as seen (lineOnReadingShape), for its one log line a night. */
export interface LineOnReadingShape { slots: number[]; poolPct: number; refPct: number; refAtMs: number; stopCeilingPct: number }

/**
 * v1.200.0 (review 2) — PURE. THE ON-READING SHAPE, AS SEEN: on a line-ask night after the verified ON and before
 * any OFF, slots of ours READ ON with their Cores (known) under the panel's stop ceiling while the pool FELL
 * against a reading at least FORCE_CHARGE_LINE_TREND_MS older. It is what a slot that keeps reading ON at its
 * ceiling and stops importing would look like once the house draws it down — never measured on this plant (a
 * late load taking the grid cap reads the same). index.ts logs it once a night whatever the push conditions, so
 * its first real occurrence is on record. null otherwise. (Fix8 review 1) Once a night ACROSS RESTARTS: null once logged
 * (forceChargeLineShapeLoggedAtMs, stamped write-ahead by index.ts), and judged on every tick the push is (judgeLineNight).
 * (review 3) The reference is lineTrendReference's — never one from before the last ON of ours had its readback grace:
 * on the MEASURED path a re-ON switches the slots back on after the pool fell, and the next tick read them ON, their
 * Cores under the stop, the pool below the pre-re-ON reading — the re-ON working, logged as the unmeasured latch on every
 * emulated night with a re-ON (3,278 of 7,480 predicted-EV nights). The close plant pins 0 on that latch.
 */
export function lineOnReadingShape(s: NightActuationState, nowMs: number, o: ForceChargeOpts): LineOnReadingShape | null {
  if (s.forceChargeLineShapeLoggedAtMs != null) return null;
  if (forceChargeLineNightPct(s) == null) return null;
  if (s.forceChargeOnAtMs == null || s.forceChargeOnVerifiedAtMs == null || s.forceChargeOffAtMs != null) return null;
  if (o.slotsOn == null || !o.socCoherent || o.poolSocPct == null || !Number.isFinite(o.poolSocPct)) return null;
  const ref = lineTrendReference(s, nowMs);
  if (ref == null || !(o.poolSocPct < ref.pct)) return null;
  const stop = panelStopCeilingPct(s, o);
  if (stop == null) return null;
  const slots = oursOf(s).filter((n) => {
    const soc = o.slotSocPct?.[n];
    return o.slotsOn!.includes(n) && typeof soc === 'number' && Number.isFinite(soc) && soc < stop;
  });
  return slots.length > 0 ? { slots, poolPct: o.poolSocPct, refPct: ref.pct, refAtMs: ref.atMs, stopCeilingPct: stop } : null;
}

/** v1.186.0 — the ON-verify verdict /api/night-charge/status serves beside forceChargeOnAtMs:
 *  null = no force-charge tonight; 'unverified' = ON issued, no live readback has proven it
 *  yet (stays so if the night ends that way). */
export function forceChargeOnReadbackStatus(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeOnVerifiedAtMs' | 'forceChargeOnFailedAtMs'>,
): 'verified' | 'failed' | 'unverified' | null {
  if (s.forceChargeOnAtMs == null) return null;
  if (s.forceChargeOnVerifiedAtMs != null) return 'verified';
  if (s.forceChargeOnFailedAtMs != null) return 'failed';
  return 'unverified';
}

/** v1.214.0 — PURE. The ON re-issues made: the early one (forceChargeOnEarlyRetryAtMs, one at most) and those of the
 *  15-min check (forceChargeOnRetries). Every text that counts re-issues counts this; the record keeps the two apart, so
 *  the 15-min check's budget (FORCE_CHARGE_ON_MAX_RETRIES) is unchanged and a release before this one reads its own.
 *  NaN where the record's count is not a count (not a non-negative integer): the morning account then says nothing of
 *  the re-issues (notify.ts costNightAccount), as it did before this count was summed. */
export function forceChargeOnReissuesMade(
  s: Pick<NightActuationState, 'forceChargeOnEarlyRetryAtMs' | 'forceChargeOnRetries'>,
): number {
  const late = s.forceChargeOnRetries;
  if (!(typeof late === 'number' && Number.isInteger(late) && late >= 0)) return Number.NaN;
  return (s.forceChargeOnEarlyRetryAtMs != null ? 1 : 0) + late;
}

/** v1.214.0 (review) — what the early re-issue's log line says of the 15-min check's re-issue: it goes on this tick's
 *  cadence ('fits'), a tick read early, late or lost decides it ('may'), or no tick can send it ('none'). */
export type ForceChargeOnSecondReissue = 'fits' | 'may' | 'none';

/** v1.214.0 — PURE. Does the 15-min check's re-issue still fit the window, as the record stands after the early
 *  re-issue's writes, judged on the tick at `nowMs`. verifyForceChargeOn re-issues on the first tick that is both
 *  FORCE_CHARGE_ON_VERIFY_AFTER_MS after the ON's writes (forceChargeOnLastAttemptMs, else the ON's stamp) and
 *  FORCE_CHARGE_ON_WRITE_COOLDOWN_MS after the early writes finished (forceChargeOnEarlyRetryAtMs: none to wait out on a
 *  record that handed them back), and only before the last FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the write window
 *  (writeWindowEndMs; no window end is no re-issue). That instant (`dueAtMs`) at or past the cutoff: no tick can send it,
 *  'none'. (review) The check comes on a TICK, not at that instant: on this tick's cadence (the actuation tick,
 *  FORCE_CHARGE_TICK_MS) the first one at or past it (`checkAtMs`), as lineAtRiskPushDue counts the re-ON's retry
 *  (review 6). A tick reads within a tick of that either way (a tick read late reaches the instant a tick sooner; one
 *  read early falls short of it, or one lost to the in-flight lock, and the next brings it), so 'fits' only with a FULL
 *  tick of margin before the cutoff (lineAtRiskPushDue review 8): then the tick after it still sends the re-issue.
 *  Inside that margin a tick decides: 'may' (2026-12-13 review: an ON 35m30s before the close, its 15-min check due
 *  28 s before the cutoff and on the cadence 30 s past it, read "re-issues once more" and failed with no re-issue).
 *  'none' with no ON, or once a re-issue of that check is on the record. Only the early re-issue's log line reads this;
 *  whether a re-issue is sent is still the check's to decide (the grid known present, the host healthy). */
export function forceChargeOnSecondReissueFits(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeOnLastAttemptMs' | 'forceChargeOnRetries' | 'forceChargeOnEarlyRetryAtMs' | 'windowEndMs' | 'nextOnPeakStartMs'>,
  nowMs: number,
): ForceChargeOnSecondReissue {
  const anchor = s.forceChargeOnLastAttemptMs ?? s.forceChargeOnAtMs;
  if (anchor == null || s.windowEndMs == null || s.forceChargeOnRetries >= FORCE_CHARGE_ON_MAX_RETRIES) return 'none';
  const cutoffAtMs = writeWindowEndMs(s)! - FORCE_CHARGE_ON_RETRY_CUTOFF_MS;
  const earlyAt = s.forceChargeOnEarlyRetryAtMs;
  const dueAtMs = Math.max(anchor + FORCE_CHARGE_ON_VERIFY_AFTER_MS, earlyAt != null ? earlyAt + FORCE_CHARGE_ON_WRITE_COOLDOWN_MS : anchor);
  if (dueAtMs >= cutoffAtMs) return 'none';
  const checkAtMs = nowMs + Math.ceil((dueAtMs - nowMs) / FORCE_CHARGE_TICK_MS) * FORCE_CHARGE_TICK_MS;
  return checkAtMs + FORCE_CHARGE_TICK_MS < cutoffAtMs ? 'fits' : 'may';
}

/** v1.214.0 — the ledger's three columns for the ON's re-issues (recorder.ts NightLedgerRow holds the same names and types). */
export interface ForceChargeOnReissueColumns {
  force_charge_on_early_retry_at_ms: number | null;
  force_charge_on_early_retry_slots: string | null;
  force_charge_on_retry_slots: string | null;
}

/**
 * v1.214.0 — PURE. WHICH SLOTS NEEDED A RE-ISSUE, as the ledger keeps it: the early re-issue's time and slots, and the
 * slots of the re-issue at the 15-min check, raw stamps of the record's fields beside the fate columns (the same stamps
 * write them: index.ts stampForceChargeOnFate). `{}` on a record with no ON. 'write' (at the ON) returns all three,
 * NULLs included; 'omit' leaves out every NULL, so a later stamp never erases what the row holds. Slot numbers only
 * (slotColumnText): the status route serves ledger rows without authentication.
 */
export function forceChargeOnReissueColumns(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeOnEarlyRetryAtMs' | 'forceChargeOnEarlyRetrySlots' | 'forceChargeOnRetrySlots'>,
  nulls: 'write' | 'omit' = 'write',
): Partial<ForceChargeOnReissueColumns> {
  if (s.forceChargeOnAtMs == null) return {};
  const earlyAt = typeof s.forceChargeOnEarlyRetryAtMs === 'number' && Number.isFinite(s.forceChargeOnEarlyRetryAtMs) ? s.forceChargeOnEarlyRetryAtMs : null;
  const all: ForceChargeOnReissueColumns = {
    force_charge_on_early_retry_at_ms: earlyAt,
    force_charge_on_early_retry_slots: earlyAt != null ? slotColumnText(s.forceChargeOnEarlyRetrySlots) : null,
    force_charge_on_retry_slots: slotColumnText(s.forceChargeOnRetrySlots),
  };
  if (nulls !== 'omit') return all;
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v != null)) as Partial<ForceChargeOnReissueColumns>;
}

/** v1.209.0 — the ledger's six columns for the ON's fate (recorder.ts NightLedgerRow holds the same names and types;
 *  the stamp's own type check keeps the two in step). */
export interface ForceChargeOnFateColumns {
  force_charge_on_failed_at_ms: number | null;
  force_charge_on_failed_slots: string | null;
  force_charge_on_left_out: string | null;
  force_charge_on_retries: number | null;
  force_charge_on_slots: string | null;
  force_charge_on_verified_at_ms: number | null;
}

/** v1.209.0 — PURE. A slot list as a ledger column holds it: the slot NUMBERS (integers 1..SHP2_SOURCE_SLOTS, each
 *  once), ascending, joined by commas with no spaces ('1,2,3'); null with none, never an empty string. Re-checked
 *  here although the record is coerced on load: the status route serves ledger rows without authentication, so
 *  nothing but a slot number may reach the text. */
function slotColumnText(slots: readonly number[] | null | undefined): string | null {
  if (slots == null || !Array.isArray(slots)) return null;
  const valid = slots.filter((n) => Number.isInteger(n) && n >= 1 && n <= SHP2_SOURCE_SLOTS);
  const text = [...new Set(valid)].sort((a, b) => a - b).join(',');
  return text.length > 0 ? text : null;
}

/**
 * v1.209.0 — PURE. THE ON'S FATE as the ledger keeps it: the six force_charge_on_* fate columns from the night's
 * record, and the ONE derivation every ledger stamp of them uses (the ON, the verify, a re-issue, the failure
 * verdict, the first OFF). Before it the ledger kept only that an ON was sent (force_charge_on_at_ms), so a night
 * whose ON never took read as a night that force-charged.
 *
 *  - Nothing at all (`{}`) on a record with no ON: a row is never stamped with a fate for an ON that was not sent.
 *  - Raw stamps, not a verdict: each column is one field of the record, so a re-stamp is idempotent, a late apply
 *    keeps the failure time beside the verification, and forceChargeOnFateOf reads the verdict from the row.
 *  - `force_charge_on_retries` is ALWAYS a number once an ON was sent (0 at the ON): it is the mark that the fate
 *    was recorded, which is what tells a night never confirmed from a row older than these columns.
 *  - The failed slots are written only beside a failure time (the slots still off AT that verdict).
 *  - `nulls`: 'write' (the default) returns all six, NULLs included: the ON's own stamp, a fresh ON having a fresh
 *    fate. 'omit' leaves out every NULL: every later stamp, which then never erases what the row already holds
 *    (a record that lost a field to a restart must not blank the column an earlier stamp wrote).
 */
export function forceChargeOnFateColumns(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeSlots' | 'forceChargeLeftOutSlots' | 'forceChargeOnRetries'
    | 'forceChargeOnVerifiedAtMs' | 'forceChargeOnFailedAtMs' | 'forceChargeOnFailedSlots'>,
  nulls: 'write' | 'omit' = 'write',
): Partial<ForceChargeOnFateColumns> {
  if (s.forceChargeOnAtMs == null) return {};
  const at = (v: number | null | undefined): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const failedAtMs = at(s.forceChargeOnFailedAtMs);
  const retries = s.forceChargeOnRetries;
  const all: ForceChargeOnFateColumns = {
    force_charge_on_failed_at_ms: failedAtMs,
    force_charge_on_failed_slots: failedAtMs != null ? slotColumnText(s.forceChargeOnFailedSlots) : null,
    force_charge_on_left_out: slotColumnText(s.forceChargeLeftOutSlots),
    force_charge_on_retries: typeof retries === 'number' && Number.isFinite(retries) && retries > 0 ? Math.floor(retries) : 0,
    force_charge_on_slots: slotColumnText(s.forceChargeSlots),
    force_charge_on_verified_at_ms: at(s.forceChargeOnVerifiedAtMs),
  };
  if (nulls !== 'omit') return all;
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v != null)) as Partial<ForceChargeOnFateColumns>;
}

/**
 * v1.209.0 — PURE. The ON's OWN two ledger columns again, from the night's record: force_charge_on_at_ms and
 * force_charge_mode, each only when the record holds it; `{}` on a record with no ON. Written beside every fate stamp
 * (index.ts stampForceChargeOnFate). The row's first ON stamp follows up to three awaited cloud writes, while the
 * record is persisted BEFORE them: a restart in between left a record with an ON and a row with none, and nothing
 * wrote the row's ON time again, so the readiness gate, forceChargeStateAt and the mid-day hour mask read a night that
 * was switched on as one that never was. The values are the record's own (the same instant the first stamp wrote), so
 * on a row that has them this is a no-op.
 */
export function forceChargeOnStampColumns(
  s: Pick<NightActuationState, 'forceChargeOnAtMs' | 'forceChargeMode'>,
): { force_charge_on_at_ms?: number; force_charge_mode?: 'cost' | 'line' } {
  const at = s.forceChargeOnAtMs;
  if (typeof at !== 'number' || !Number.isFinite(at)) return {};
  return s.forceChargeMode === 'cost' || s.forceChargeMode === 'line'
    ? { force_charge_on_at_ms: at, force_charge_mode: s.forceChargeMode } : { force_charge_on_at_ms: at };
}

/** v1.209.0 — what a ledger row says became of its force-charge ON (forceChargeOnFateOf). */
export type ForceChargeOnFate = 'none' | 'notRecorded' | 'verified' | 'failed' | 'unconfirmed';

/**
 * v1.209.0 — PURE. The verdict a LEDGER ROW gives on its force-charge ON: the ledger's twin of
 * forceChargeOnReadbackStatus (the record's), over the columns forceChargeOnFateColumns stamps.
 *  - 'none': no ON was sent: no ON time AND no fate (force_charge_on_at_ms and force_charge_on_retries both NULL).
 *    A row with a fate and no ON time is NOT 'none': the fate is stamped only from a record that holds an ON, so
 *    the ON was sent and its own stamp was lost (it follows awaited cloud writes; forceChargeOnStampColumns repairs
 *    it at the next fate stamp). Such a row is judged by its fate columns, as below.
 *  - 'notRecorded': an ON was sent and its fate was never stamped (force_charge_on_retries NULL): a row older than
 *    these columns, or one whose every fate stamp was lost. Never read as "not confirmed".
 *  - 'verified': a readback showed the ON applied. It WINS over a failure verdict: a late apply after the failure
 *    warning is a verified ON (as the record's status reads it), and the row keeps both times.
 *  - 'failed': the ON was judged not applied and no later readback showed it on.
 *  - 'unconfirmed': the ON was sent and neither verdict was reached (the stop came first).
 * 'verified' says what a readback showed, no more: slots excused at the panel's ceiling or named out of the pool
 * are inside it. No reader of the ledger decides on this in v1.209.0.
 */
export function forceChargeOnFateOf(row: {
  force_charge_on_at_ms?: number | null;
  force_charge_on_retries?: number | null;
  force_charge_on_verified_at_ms?: number | null;
  force_charge_on_failed_at_ms?: number | null;
}): ForceChargeOnFate {
  if (row.force_charge_on_retries == null) return row.force_charge_on_at_ms == null ? 'none' : 'notRecorded';
  if (row.force_charge_on_verified_at_ms != null) return 'verified';
  if (row.force_charge_on_failed_at_ms != null) return 'failed';
  return 'unconfirmed';
}

/**
 * The per-tick decision. Pure: the integrator executes the action through the
 * audited write helper and persists the observed outcome.
 */
export function decideForceCharge(s: NightActuationState, nowMs: number, o: ForceChargeOpts): ForceChargeAction {
  // An ON is stamped but the slot list is gone (coerced away on a restart): switch
  // off and verify ALL three. An empty list must never verify as "nothing on".
  const ours = s.forceChargeSlots != null && s.forceChargeSlots.length > 0 ? s.forceChargeSlots : [...ALL_SOURCE_SLOTS];

  // ── 0. WALL-CLOCK DEADLINE (v1.168.0). Ahead of every readback wait below: a readback
  // that never comes back, or an OFF the cloud keeps refusing, must not hold the alarm
  // off forever. It pages ONCE, on its own record — NOT on forceChargeOffEscalated: an
  // earlier retry-budget escalation may have landed in quiet hours and been silent, and
  // must not disarm this one (review, 2026-09-17). A live readback showing all our slots
  // OFF falls through to be verified, not escalated. ──
  if (s.forceChargeOffDeadlinePagedAtMs == null) {
    const deadline = forceChargeOffDeadlineMs(s);
    if (deadline != null && nowMs >= deadline) {
      const stillOn = o.slotsOn == null ? ours : ours.filter((n) => o.slotsOn!.includes(n));
      if (stillOn.length > 0) return { kind: 'offFailed', slots: stillOn, deadline: true, unconfirmed: o.slotsOn == null };
    }
  } else if (
    // v1.173.0 — the deadline paged INSIDE broadcast quiet hours (Friday's 1-hour window puts
    // it at Sat 01:00) and was not spoken. Re-speak it every 30 min until it is heard.
    forceChargeInFlight(s) && s.forceChargeOffDeadlineMutedAtMs != null
    && nowMs - s.forceChargeOffDeadlineMutedAtMs >= FORCE_CHARGE_DEADLINE_REPAGE_MS
    && s.forceChargeOffDeadlineRepages < FORCE_CHARGE_DEADLINE_REPAGE_MAX
  ) {
    const stillOn = o.slotsOn == null ? ours : ours.filter((n) => o.slotsOn!.includes(n));
    if (stillOn.length > 0) {
      return { kind: 'offFailed', slots: stillOn, deadline: true, unconfirmed: o.slotsOn == null, repage: true };
    }
  }

  // ── 1. OFF VERIFICATION. Checked first, and NOT stopped by an escalation: the
  // record must resolve the moment the slots read OFF, or it wedges arming. ──
  if (s.forceChargeOnAtMs != null && s.forceChargeOffAtMs != null && s.forceChargeOffVerifiedAtMs == null) {
    const since = nowMs - (s.forceChargeOffLastAttemptMs ?? s.forceChargeOffAtMs);
    if (o.slotsOn == null) {
      // No live readback. Before the escalation, wait for one. After it, keep re-sending
      // the OFF blind on the persistence cadence (v1.168.0, review): an OFF is idempotent,
      // and a stale readback plus one rejected 05:00 OFF otherwise left it on all day.
      return s.forceChargeOffEscalated && since >= FORCE_CHARGE_OFF_PERSIST_EVERY_MS
        && nowMs < blindResendStopMs(s, o.nextLegOpenMs)!
        ? { kind: 'offRetry', slots: ours, unconfirmed: true }
        : { kind: 'none' };
    }
    const stillOn = ours.filter((n) => o.slotsOn!.includes(n));
    // v1.225.0 — not by an answer of before that OFF: it may be of before the ON too.
    if (stillOn.length === 0 && readBeforeWrite(o.slotsReadAtMs, s.forceChargeOffLastAttemptMs ?? s.forceChargeOffAtMs, nowMs)) return { kind: 'none' };
    // v1.225.0 — nor by one sent while an order to switch them on may still be under way: it shows the slots off as if the OFF had been carried
    // out, and the slots that take the order after it charge on with the OFF booked as verified.
    if (stillOn.length === 0 && readBeforeWrite(o.slotsReadAtMs, forceChargeOnUnderWayOrderMs(s), nowMs, FORCE_CHARGE_ON_UNDER_WAY_MS)) return { kind: 'none' };
    if (stillOn.length === 0) return { kind: 'offVerified' };
    if (s.forceChargeOffEscalated) {
      // Escalated: keep switching it off, slowly, for as long as it reads ON. An OFF
      // is idempotent and can never make anything worse.
      return since >= FORCE_CHARGE_OFF_PERSIST_EVERY_MS ? { kind: 'offRetry', slots: stillOn } : { kind: 'none' };
    }
    if (since < FORCE_CHARGE_OFF_VERIFY_AFTER_MS) return { kind: 'none' };
    if (s.forceChargeOffRetries < FORCE_CHARGE_OFF_MAX_RETRIES) return { kind: 'offRetry', slots: stillOn };
    return { kind: 'offFailed', slots: stillOn };
  }

  // ── 2. OFF. Once ON, ALWAYS allowed — independent of mode and of `enabled`. ──
  if (s.forceChargeOnAtMs != null && s.forceChargeOffAtMs == null) {
    const reason = offReason(s, nowMs, o);
    if (reason) return { kind: 'off', slots: ours, reason };
    // ── 2a. LINE CEILING LOWERED (v1.200.0, review). A night switched ON in cost mode whose cost gate went
    // off since (an option change and a restart) runs in line mode — no software stop — under the cost
    // ceiling the panel was synced to. Lower the panel ceiling to the line mode's own, the safe direction:
    // never under ⌈L⌉ + 2H, and the cost gate off must never leave the cost ceiling in charge (R4). ──
    const lower = lineCeilingLoweringDue(s, o);
    if (lower) return lower;
    // ── 2b. ON VERIFICATION (v1.186.0). Only when no OFF is due, and no re-issue inside
    // FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the window end; an OFF is also never held by the
    // per-slot cooldown an ON took (ecoflow/commands.ts), so a re-issue cannot delay the
    // window-end, target or grid-loss OFF. ──
    const verify = verifyForceChargeOn(s, nowMs, o, ours);
    if (verify.kind !== 'none') return verify;
    // ── 2c. LINE RE-ON CHECK (v1.200.0, review 2). A line re-ON is readback-checked like the ON: once, its
    // grace after it, BEFORE the budget's next re-ON (lineReOnCheckDue). ──
    const reOnCheck = lineReOnCheckDue(s, nowMs, o);
    if (reOnCheck) return reOnCheck;
    // ── 2d. LINE RE-ON (v1.200.0, review). A line night whose verified ON the panel has since switched
    // off at its ceiling, with the pool back under the start target: switch it back on (lineReOnDue). ──
    return lineReOnDue(s, nowMs, o, ours) ?? verify;
  }

  // ── 3. RESTORE the panel's own force-charge ceiling once tonight is done with it.
  // Without this an operator's later storm-prep Charge Now silently stops at tonight's
  // 80-90 instead of the 100 the panel was set to. "Done" = our force-charge verified
  // OFF, or — if it never started — the night is over. ──
  const nightOver = s.cancelled || s.revertedAtMs != null || s.foreignSettledAtMs != null || s.gridLostAtMs != null
    || s.windowEndMs == null || nowMs >= writeWindowEndMs(s)!;
  const forceDone = s.forceChargeOnAtMs != null ? s.forceChargeOffVerifiedAtMs != null : nightOver;
  if (forceDone && s.forceChargeCeilingPriorPct != null && s.forceChargeCeilingRestoredAtMs == null) {
    if (o.ceilingReadbackPct == null) return { kind: 'none' };
    const last = s.forceChargeCeilingRestoreLastAttemptMs;
    // v1.225.0 — nor the ceiling by one of before it was last written, up or down. Where the night ends just after it lowered the ceiling, nothing has
    // been written since, and an answer of before the panel has done so reads as if it had been put back.
    if (o.ceilingReadbackPct === s.forceChargeCeilingPriorPct
      && readBeforeWrite(o.slotsReadAtMs, last ?? s.forceChargeCeilingAttemptedAtMs, nowMs, last == null ? FORCE_CHARGE_CEILING_UNDER_WAY_MS : 0)) return { kind: 'none' };
    if (o.ceilingReadbackPct === s.forceChargeCeilingPriorPct) return { kind: 'ceilingRestored' };
    // v1.227.0 — with night charging switched off, or switched off during this night and on again, for the day the undo has. A limit that is neither the
    // night's nor the one before it was set by someone since: left as it is.
    const undone = o.undoOnly === true || (s.switchedOffAtMs != null && s.appliedAtMs != null && undoStillOurs(s, nowMs)); // a night that raised nothing has set no limit
    if (undone && !isNightCeiling(s, o.ceilingReadbackPct)) return { kind: 'none' };
    // v1.225.0 — nor within that time of the lowering: the write path refuses a second order for five minutes, and a try lost to that is one of the two.
    const lastOrder = last ?? s.forceChargeCeilingAttemptedAtMs;
    if (lastOrder != null && nowMs - lastOrder < FORCE_CHARGE_CEILING_VERIFY_AFTER_MS) return { kind: 'none' };
    const spent = s.forceChargeCeilingRestoreAttempts >= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS;
    // v1.227.0 — and no later night is sure to put it back: it is sent again every quarter of an hour. v1.228.0 — as after any other night, for a day
    // from its close, over the night's own limit only.
    const goesOn = undone || (undoStillOurs(s, nowMs) && isNightCeiling(s, o.ceilingReadbackPct));
    if (spent && !(goesOn && lastOrder != null && nowMs - lastOrder >= FORCE_CHARGE_OFF_PERSIST_EVERY_MS)) return { kind: 'none' };
    return {
      kind: 'restoreCeiling', pct: s.forceChargeCeilingPriorPct,
      // v1.228.0 — of a day of orders, the one no other follows.
      lastAttempt: goesOn ? o.undoOnly !== true && !undoStillOurs(s, nowMs + FORCE_CHARGE_OFF_PERSIST_EVERY_MS) : s.forceChargeCeilingRestoreAttempts + 1 >= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS,
    };
  }

  // ── 4. ON. At most once per night, and only riding a VERIFIED reserve write, or (v1.200.1) a stood reserve read again on this tick. ──
  if (s.forceChargeOnAtMs != null) return { kind: 'none' };
  // v1.200.0 — the mode from the LIVE gates (forceChargeModeOf): the cost force-charge, the outage line,
  // or neither. A record with no line ask reads exactly today's gate and target.
  const gates = gatesOf(o);
  if (!anyForceChargeGate(s, gates)) {
    return { kind: 'none', why: `disabled (NIGHT_CHARGE_MODE advisory; or, with no outage line above the reserve tonight, ARB_OBJECTIVE not cost or ARB_COST_MAX_SOC_PCT at or below the ${RESERVE_WRITE_MAX_PCT}% reserve)` };
  }
  // v1.167.0 — the target is the announced plan's economic ceiling. Anything above the
  // reserve is reachable: the software stop ends it at the target, whatever the panel's
  // 80% force-charge minimum. At or below the reserve there is nothing to add.
  // v1.200.0 — or, on a line night, max(that ceiling where it rides, ⌈L⌉). Above the reserve maximum or
  // nothing: forceChargeModeOf rides neither a cost ceiling nor a line ask at or below it.
  const mode = forceChargeModeOf(s, gates);
  if (mode == null) {
    const c = s.forceChargeCeilingPct;
    if (c == null || !Number.isFinite(c)) {
      return { kind: 'none', why: `no force-charge target tonight (no cost ceiling and no outage line above the ${RESERVE_WRITE_MAX_PCT}% reserve) — reserve-only night` };
    }
    return { kind: 'none', why: `tonight's ${c}% target is at or below the ${RESERVE_WRITE_MAX_PCT}% reserve — the reserve alone reaches it` };
  }
  const target = mode.targetPct;
  if (!reserveRideReady(s)) return { kind: 'none', why: s.gridLostAtMs != null ? FORCE_CHARGE_START_CLOSED_WHY.gridLost : 'waiting for the reserve write to be verified by readback' };
  if (s.cancelled || s.revertedAtMs != null) return { kind: 'none', why: s.cancelled ? 'the night was cancelled' : 'the reserve has already been reverted' };
  if (s.foreignSettledAtMs != null) return { kind: 'none', why: s.reserveStandingAtMs != null ? 'the reserve was changed after it read the night\'s target' : 'the reserve was set outside the add-on — the night\'s write no longer holds it' };
  if (s.windowStartMs == null || s.windowEndMs == null) return { kind: 'none', why: 'the night has no charge window' };
  if (nowMs < s.windowStartMs) return { kind: 'none', why: 'the overnight window has not opened yet' };
  // The force-charge ends at the window close, or an hour before on-peak if that is sooner
  // (writeWindowEndMs): the ceiling sync and the ON are raises, and stop there.
  const endMs = writeWindowEndMs(s)!;
  if (nowMs >= endMs - FORCE_CHARGE_MIN_RUN_MS) {
    return { kind: 'none', why: endMs < s.windowEndMs
      ? `under ${Math.round(FORCE_CHARGE_MIN_RUN_MS / 60_000)} min left before the on-peak guard (an hour before on-peak) — not worth starting`
      : `under ${Math.round(FORCE_CHARGE_MIN_RUN_MS / 60_000)} min of window left — not worth starting` };
  }
  const W = FORCE_CHARGE_BLOCKER_WHY;
  if (o.vitalsRed) return { kind: 'none', why: W.vitals };
  if (!o.socCoherent) return { kind: 'none', why: o.slotsOn == null ? W.noReadback : W.incoherent };
  if (o.gridPresent !== true || o.gridStaLost) { // unknown grid never starts a grid charge
    return { kind: 'none', why: o.gridStaLost ? W.gridSta : `${W.gridPresence}${o.gridPresent === false ? 'ABSENT' : 'unknown'}` };
  }
  if (o.slotsOn == null) return { kind: 'none', why: W.noReadback }; // need a live readback to start
  // v1.200.1 — a stood night reads the reserve again, here, ahead of the ceiling sync: a moved reserve gets no ceiling write either, and this
  // closes the dark-panel hole, a person's change first seen on the ON's own tick. A written night never reads this input.
  if (s.reserveStandingAtMs != null && o.reservePct !== s.targetPct) return { kind: 'none', why: o.reservePct == null ? W.reserveUnread : W.reserveMoved };
  if (o.slotsOn.length > 0) return { kind: 'none', why: `${W.alreadyOn}${o.slotsOn.join(', ')} — that is the operator's, never taken over` }; // someone else's Charge Now — never take ownership
  // v1.209.0 — and never a slot left out for the pool alarm (poolOutSlots), whatever list the caller hands in.
  const slots = o.connectedSlots.filter((n) => Number.isInteger(n) && n >= 1 && n <= SHP2_SOURCE_SLOTS && !(o.poolOutSlots != null && o.poolOutSlots.includes(n)));
  // v1.209.0 — no candidate because every connected slot is left out for the pool alarm (poolOutSlots): said as that, not as "none connected".
  if (slots.length === 0) return { kind: 'none', why: o.poolOutSlots != null && o.poolOutSlots.length > 0 ? W.noPoolSlots : W.noSlots };
  // v1.209.0 — the count the start's FALLBACK rate is timed for: the ON's slots, or fewer when the pool alarm counts one
  // of them out of the pool (rateSlotCount). Never more than the ON's slots; with no such count, the ON's slots as before.
  const rateSlots = o.rateSlotCount != null && Number.isInteger(o.rateSlotCount) && o.rateSlotCount >= 1 ? Math.min(slots.length, o.rateSlotCount) : slots.length;
  // The panel must READ its backstop ceiling before ON. Issuing ON in the same tick as an
  // unverified ceiling write leaves a failed software stop to fill to whatever the panel
  // holds (100 live) — past the owner's ceiling and past the solar headroom.
  // v1.200.0 — the mode's: the cost ceiling's (today), or a line night's ⌈L⌉ + 2H at least.
  const desired = mode.panelCeilingPct;
  if (o.ceilingReadbackPct == null) return { kind: 'none', why: W.ceilingReadback };
  if (o.ceilingReadbackPct !== desired) {
    // The first capture of the panel's own value is kept (and carried across nights
    // by armFromPlan while unrestored), so the restore always returns the ORIGINAL.
    const prior = s.forceChargeCeilingPriorPct ?? o.ceilingReadbackPct;
    if (s.forceChargeCeilingAttemptedAtMs == null) return { kind: 'syncCeiling', pct: desired, prior };
    const refused = `${W.ceilingRefused}${desired}% ceiling (still reads ${o.ceilingReadbackPct}%), and without it the charge would not stop there`;
    // v1.228.0 — from the second refusal on that is the reason, also while a further order is on its way: a wait between two of them broke it off every quarter
    // of an hour, and a line night whose start it held for hours never said so (lineDeclinedPushStep asks for ten minutes unbroken).
    if (nowMs - s.forceChargeCeilingAttemptedAtMs < FORCE_CHARGE_CEILING_VERIFY_AFTER_MS) {
      return { kind: 'none', why: s.forceChargeCeilingSyncRetries > FORCE_CHARGE_CEILING_SYNC_RETRIES ? refused : `waiting for the panel's ceiling to read ${desired}% (reads ${o.ceilingReadbackPct}%)` };
    }
    if (s.forceChargeCeilingSyncRetries < FORCE_CHARGE_CEILING_SYNC_RETRIES) return { kind: 'syncCeiling', pct: desired, prior };
    // v1.228.0 — the panel still reads its own value: the order was refused or not carried out, and it is sent again every quarter of an hour. Two tries six minutes
    // apart cost the whole charge, with hours left before its start. Any other value is someone's, and so is its own once the panel had taken the order: written over
    // once (the retry above) and not again.
    const refusal = o.ceilingReadbackPct === prior && o.ceilingTaken !== true;
    if (refusal && nowMs - s.forceChargeCeilingAttemptedAtMs >= FORCE_CHARGE_OFF_PERSIST_EVERY_MS) return { kind: 'syncCeiling', pct: desired, prior };
    return { kind: 'none', why: refused };
  }
  // v1.167.0 — JUST IN TIME. The ceiling above is synced once the reserve reads back. On a timed
  // start that is long before this, so its readback does not delay the start; on a start at the
  // window open the ON waits for it (2026-11-10: ceiling written 23:01:47 on the reserve's
  // readback tick, ON 23:02:47), up to FORCE_CHARGE_CEILING_VERIFY_AFTER_MS per attempt — the
  // claim's FORCE_CHARGE_OPEN_ALLOWANCE_MS counts that lead.
  if (o.poolSocPct == null || o.fullKwh == null || !(o.fullKwh > 0)) {
    return { kind: 'none', why: 'no live pool reading to time the start from' };
  }
  if (mode.kind === 'line') {
    // v1.200.0 — LINE: "already there" is the panel ceiling (above it the panel would not import), so a
    // pool above the line but under the ceiling still gets its final segment ON; the start is timed to
    // the start target at the close less FORCE_CHARGE_MIN_RUN_MS; nothing stops it before the close.
    // (Fix7 review 2) The whys (the add-on log, once a night) name the record's line round1(L), as every other surface does
    // (forceChargeLineNightPct), never the ask ⌈L⌉; and never "stays on to the close" — the panel switches each slot off at
    // its ceiling (the measured shape).
    const linePct = round1(forceChargeLineNightPct(s) ?? mode.askPct);
    if (o.poolSocPct >= mode.panelCeilingPct) {
      // (Fix8) The ceiling against the line by the line's actual order — above it, at it, or the line above a full pool (A5 arms a
      // line above a full pool: its ask is capped at 100, the line is not; a line-mode ceiling is at least min(100, ⌈L⌉ + 10), so
      // only a 100% one is ever under the line) — the line named so that the order shows (lineBesidePct).
      const l = forceChargeLineNightPct(s) ?? mode.askPct;
      const c = mode.panelCeilingPct;
      const n = lineBesidePct(l, c);
      return { kind: 'none', why: `the pool already reads the ${c}% panel ceiling — ${l < c ? `above tonight's ${n}% outage line`
        : l === c ? `at tonight's ${n}% outage line` : `tonight's ${n}% outage line is above a full pool`}` };
    }
    if (nowMs < forceChargeLineStartAtMs(endMs, mode.startTargetPct, o.poolSocPct, o.fullKwh, o.chargeRateKw, o.evDisplacedKwh, rateSlots)) {
      return { kind: 'none', why: `just in time — holding off so the pool reaches ~${mode.startTargetPct}% ${Math.round(FORCE_CHARGE_MIN_RUN_MS / 60_000)} min before the window closes, for the ${linePct}% outage line at the close` };
    }
    return { kind: 'on', slots };
  }
  if (o.poolSocPct >= forceChargeStopPct(target)) return { kind: 'none', why: `the pack is already at tonight's ${target}% target` };
  if (nowMs < forceChargeStartAtMs(endMs, target, o.poolSocPct, o.fullKwh, o.chargeRateKw, o.evDisplacedKwh, rateSlots)) { // window checked above
    // A STABLE reason: the computed start moves with the SoC, and a reason that changes
    // every tick would log every tick.
    return { kind: 'none', why: `just in time — holding off so the pack reaches ${target}% as the window closes, not hours early (which would let the house draw it back toward the reserve)` };
  }
  return { kind: 'on', slots };
}

/**
 * v1.167.0 — PURE. When force-charge should switch on to reach `targetPct` as the window
 * closes: the kWh still needed at the charge rate, plus the buffer, before the end.
 * v1.169.0 — the rate is the live one (forceChargeRateKw); unknown ⇒ the fixed plan rate.
 */
export function forceChargeStartAtMs(
  windowEndMs: number, targetPct: number, poolSocPct: number, fullKwh: number,
  rateKw?: number | null, evDisplacedKwh?: number | null,
  /** v1.191.0 (H2) — connected slots, for the fallback rate (planRateFallbackKw); omitted = unknown. */
  slotCount?: number | null,
): number {
  // Unknown ⇒ the fixed plan rate (or slots × FORCE_CHARGE_KW_PER_CORE when that is set). A known
  // rate under the floor is FLOORED (start sooner), never replaced by the faster fixed rate (which
  // would start later and end short).
  const rate = rateKw != null && Number.isFinite(rateKw)
    ? Math.max(FORCE_CHARGE_MIN_RATE_KW, rateKw) : planRateFallbackKw(slotCount);
  const evKwh = evDisplacedKwh != null && Number.isFinite(evDisplacedKwh) ? Math.max(0, evDisplacedKwh) : 0;
  const neededKwh = Math.max(0, ((targetPct - poolSocPct) / 100) * fullKwh) + evKwh;
  const leadMs = (neededKwh / rate) * 3_600_000 + FORCE_CHARGE_JIT_BUFFER_MS;
  return windowEndMs - leadMs;
}

/**
 * v1.173.0 — PURE. The pack kWh a predicted EV session will DISPLACE in the rest of the
 * window. The EV draws from the grid cap, so with the cap binding every grid kWh it takes
 * is ~legEff kWh the pack does not get. But when the per-Core bound is what limits the
 * rate (a Core out), there is SLACK under the cap — (unbounded rate − bounded rate) — that
 * the EV consumes first: the pack loses only max(0, EV kW × legEff − slack) per hour. With
 * the session's hours taken as energy ÷ its peak power, the displaced energy is
 * evKwh × max(0, legEff − slack ÷ peakEvKw). No slack (all Cores in) ⇒ evKwh × legEff, as
 * v1.169.0. The v1.170.0 review measured the old full count starting ~2.5 h early with one
 * Core out and an EV predicted.
 */
export function evDisplacedPackKwh(i: {
  evKwh: number | null; peakEvKw: number | null; rateKw: number | null;
  unboundedRateKw: number | null; legEff: number;
}): number | null {
  if (i.evKwh == null || !Number.isFinite(i.evKwh)) return null;
  const ev = Math.max(0, i.evKwh);
  const slack = i.rateKw != null && i.unboundedRateKw != null && Number.isFinite(i.rateKw) && Number.isFinite(i.unboundedRateKw)
    ? Math.max(0, i.unboundedRateKw - i.rateKw) : 0;
  const factor = slack > 0 && i.peakEvKw != null && i.peakEvKw > 0
    ? Math.max(0, i.legEff - slack / i.peakEvKw) : i.legEff;
  return ev * factor;
}

/**
 * v1.169.0 — PURE. The live house load at the panel (kW): the sum of the SHP2 circuits'
 * watts, the same quantity the recorder stores as `panel_load` (it includes the EV
 * charger). Null unless at least one circuit reports a finite number.
 */
export function shp2HouseLoadKw(sp: { circuits?: unknown } | null | undefined): number | null {
  const circuits = Array.isArray(sp?.circuits) ? (sp!.circuits as any[]) : null;
  if (!circuits) return null;
  let w = 0;
  let any = false;
  for (const c of circuits) {
    if (typeof c?.watts === 'number' && Number.isFinite(c.watts)) { w += c.watts; any = true; }
  }
  return any ? w / 1000 : null;
}

/**
 * v1.169.0 — PURE. The charge rate into the pack while force-charging: the panel's grid-
 * import cap less the house's own draw, through the charge leg (legEff ≈ 0.927). Floored
 * at FORCE_CHARGE_MIN_RATE_KW; null when the cap or the live house load is unknown (the
 * caller then falls back to FORCE_CHARGE_PLAN_RATE_KW). Recomputed every tick until the
 * start, so the start follows the house's actual usage.
 */
export function forceChargeRateKw(i: {
  gridCapKw: number | null; houseLoadKw: number | null; legEff: number;
  /** v1.170.0 — connected battery slots; bounds the rate at slots × the proven per-Core rate. */
  slotCount?: number | null;
}): number | null {
  if (i.gridCapKw == null || !Number.isFinite(i.gridCapKw) || !(i.gridCapKw > 0)) return null;
  if (i.houseLoadKw == null || !Number.isFinite(i.houseLoadKw)) return null;
  if (!Number.isFinite(i.legEff) || !(i.legEff > 0)) return null;
  let rate = (i.gridCapKw - Math.max(0, i.houseLoadKw)) * i.legEff;
  if (i.slotCount != null && Number.isInteger(i.slotCount) && i.slotCount > 0) {
    rate = Math.min(rate, i.slotCount * forceChargeKwPerCore());
  }
  return Math.max(FORCE_CHARGE_MIN_RATE_KW, rate);
}

/** v1.209.0 — the connected slots of a panel as the force-charge takes them while the pool alarm stands
 *  (forceChargePoolSlots). */
export interface ForceChargePoolSlots {
  /** The connected slots that may be sent ON, in `connected`'s order. */
  targets: number[];
  /** The connected slots NOT sent ON: named out, on a verdict the ON may act on. */
  leftOut: number[];
  /** The slot count the charge rate is timed with. */
  rateCount: number;
  /** The connected slots counted out of the rate, named or not; 0 with no alarm standing. */
  outCount: number;
}

/**
 * v1.209.0 — PURE. Which connected slots a force-charge is sent to, and how many Cores its rate counts, given the
 * standing pool alarm's verdict (poolOut.ts poolOutRead). A Core out of the panel's backup pool takes no charge: on
 * 2026-11-16 the rate was timed for three Cores with two in the pool, and the start came late.
 *
 * NO VERDICT IS TODAY: with `pool` null or undefined (no tracker state, or the read failed), or nothing counted and
 * nothing named (no alarm standing), every connected slot is a target and every one is counted — the lists and the
 * count are exactly those of the release before this function.
 *
 * THE TWO USES FAIL SAFE IN OPPOSITE DIRECTIONS, so they follow different rules.
 *  - The RATE counts a doubtful slot OUT: a start timed for fewer Cores suffices for more (the plant charges at least
 *    as fast as the one the start was timed for). That start is usually the EARLIER one; with a predicted EV it can
 *    be the later one (evDisplacedPackKwh models the EV as taking less from fewer Cores), and it still covers the
 *    need. `outCount` is the named slots that
 *    are connected, whatever the verdict's age and whether or not a dwell is running against it, plus the slots the
 *    alarm counts short and has not identified: the larger of its latched count and the count of a different set on
 *    its way through the dwell (`countAtMost`), less the names. It is capped so that `rateCount` is never below 1
 *    while a slot is connected: a count of 0 is read downstream as "unknown" and lifts the bound altogether, the
 *    fastest rate and the latest start. With no slot connected the count stays 0, as before.
 *  - The ON TARGETS keep a doubtful slot IN (a withheld ON costs a Core its charge for the night; an ON sent to a
 *    Core that is out costs one write). A slot is left out only when it is NAMED, nothing stands against the latch
 *    (`returning` false: no clear dwell; `contested` false: no fewer-short and no other-set streak, and the newest
 *    usable reading does not show every slot carrying its share), and the verdict's data time (the newest COUNTED
 *    reading of the episode) is no older than the pool-out sensor's own freshness rule (POOL_OUT_SENSOR_FRESH_MS,
 *    15 min) and not ahead of `nowMs`. An alarm stands through a stale shadow, an offline panel, a capacity that
 *    cannot be judged, a held contradiction and a restart by design; a force-charge is not withheld on a verdict
 *    that old, or on one with no data time at all. Each test is `=== false`, so a
 *    verdict missing either flag withholds nothing.
 * No option read, no log.
 */
export function forceChargePoolSlots(
  connected: readonly number[], pool: PoolOutRead | null | undefined, nowMs: number,
): ForceChargePoolSlots {
  const named: readonly number[] = pool != null && Array.isArray(pool.named) ? pool.named : [];
  const whole = (k: unknown): number => (typeof k === 'number' && Number.isInteger(k) && k > 0 ? k : 0);
  const count = pool != null ? Math.max(whole(pool.count), whole(pool.countAtMost)) : 0;
  if (pool == null || (count === 0 && named.length === 0)) {
    return { targets: [...connected], leftOut: [], rateCount: connected.length, outCount: 0 };
  }
  const namedConnected = connected.filter((n) => named.includes(n));
  const asOfMs = pool.asOfMs;
  const fresh = typeof asOfMs === 'number' && Number.isFinite(asOfMs) && nowMs - asOfMs >= 0 && nowMs - asOfMs <= POOL_OUT_SENSOR_FRESH_MS;
  const leftOut = named.length > 0 && pool.returning === false && pool.contested === false && fresh ? namedConnected : [];
  const outCount = Math.max(0, Math.min(namedConnected.length + Math.max(0, count - named.length), connected.length - 1));
  return {
    targets: connected.filter((n) => !leftOut.includes(n)),
    leftOut,
    rateCount: connected.length - outCount,
    outCount,
  };
}
