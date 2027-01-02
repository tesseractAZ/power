# Night-Charge TOU Arbitrage — Design & As-Built

> [!NOTE]
> A record of the reference plant. This design and its amendments were written against one
> deployment, a grid-tied home in Arizona on the APS R-EV tariff, and its rates, windows, loads
> and measured dates are that plant's. The night-charge engine as it ships, for any tariff and
> time zone, is described in the engineering reference:
> [night-charge planning](reference/15-1-night-charge-planning.md),
> [the night-charge writes](reference/15-2-night-charge-writes.md),
> [the night-charge ledger and its scoring](reference/15-3-night-charge-ledger-and-scoring.md),
> [its surfaces](reference/15-4-night-charge-surfaces-and-de-bias.md),
> [the panel-measured solar basis](reference/15-5-night-charge-panel-solar-basis.md) and
> [the daytime cycle](reference/15-6-night-charge-daytime-cycle.md).

_Originated 2026-07-17 as a design plan (12-agent design dive + 4-agent APS-EV/EcoFlow verification), implemented v1.36.0–v1.51.0, amended 2026-07-31._ _**Rewritten 2026-09-06 against the shipped system at v1.133.1.**_

- **Amendments of 2026:** _**amended 2026-09-11 for v1.148.0–v1.149.0** (see §I6 and the note below)._ _**amended 2026-10-11 for v1.164.0–v1.187.15** (force-charge, billing-cycle seasons, off-peak holidays, apply/revert timing, the readiness-gate fix)._ _**amended 2026-10-26 for v1.187.22–v1.191.2** (what is announced, the on-peak bound and the revert-deadline pages, the foreign-reserve rule, the mid-day cycle in shadow, the site clock and the tariff from the options)._
- **Amendment of 2027-01-01:** _**amended 2027-01-01 for v1.200.0–v1.229.1** (the outage line's force-charge, a plan without the Cores' solar, the daytime charge, a restore that goes on being sent)._
- **Dated status lines:** _Dated status lines below are the reference plant's at their dates; the reference chapters describe the code as it ships._

> **2026-09-11 — the basis gate is CLOSED on the live plant, and this is what that looks like.**
>
> - **Measured coverage:** `bandCoverageFrac` is **0.72** against the `BASIS_MIN_BAND_COVERAGE = 0.78` threshold, so I6 is binding and the advisor is returning a null plan every night.
> - **Naming the closed condition**
>   - Three of the four basis conditions pass; the miss is six points on one. v1.148.0 added **`basisBlockedBy`**, which names *which* condition closed — “forecast/telemetry basis incomplete” was four conditions wearing one coat, and reconstructing which one had bitten took an hour of live probing.
>   - The rationale now reads `PV band coverage 72% < 78% (forecast present, tier=forecast, calDays 29/14)`, and that string reaches the 21:30 notification and the spoken broadcast, not just the API.
>
> Two consequences are worth stating here rather than only in `PERFORMANCE.md` §2, because they are design-level:
>
> 1. **The band calibrator is shrink-only** (`Math.min(1, Math.max(PV_BAND_CAL_FLOOR, realized/produced))`). It can narrow a band that proves too wide; it cannot widen one that proves too narrow. When realized error overtakes the produced half-width — the current state — the calibrator saturates at 1 and has no remaining authority. I6 is therefore not self-clearing through calibration: coverage recovers when the *forecast* improves, not when the calibrator reacts.
> 2. **I13's evidence supply runs through I6.** Readiness graduates on scored actuated nights, and a null plan actuates nothing. With I6 binding, the learning ledger stops advancing entirely — so a basis-gate closure is not merely “no buy tonight”, it is a pause on the mechanism that would ever earn `auto`. This coupling was not called out in the original design and is recorded now.
>
> v1.149.0 additionally publishes **`bandSigmaCalBasis`**, because a saturated calibrator and one that never engaged both published `bandSigmaCal = 1`.

**This document previously described a plan. It now describes what runs.**

- **The 2026-08-01 revision** had accumulated two "superseded" section headers over sections left otherwise intact, and eighty-two releases had landed on top of it. Those releases included the entire supervised write path, EV contention, readback verification on both the apply and revert legs, the cushion re-scope, and cost mode. None of these appeared anywhere in the document.
- **Its write-path section:** §6 in particular still described the write path as "dormant, toggle-ready, deferred" while it had been live and actuating nightly for five weeks. A reader trusting that section would have concluded the system never touches the hardware.

The design rationale is preserved wherever it is still load-bearing, because the *reasons* for the constraints outlived the plan. Where a decision was later reversed, the reversal is stated with its cause rather than the original quietly deleted — a design record that hides its own corrections cannot be audited.

**Citations are by function and file**, not line number. The previous revision cited ~40 line numbers; most had drifted, and a stale line number reads as precision while pointing at nothing.

---

## 0. Status at a glance

As of 2026-09-11; see `PERFORMANCE.md` §3 for the latest reading.

| | |
|---|---|
| Posture | `NIGHT_CHARGE_MODE = supervised` (live). `advisory` is the default and writes nothing; `auto` is structurally demoted until the gate graduates |
| Writes | `backupReserveSoc`, once per charge night, auto-reverted at the window close (or an hour before on-peak, if sooner: v1.189.0); since v1.165.0 also the per-channel force-charge (`ch{n}ForceCharge` ON/OFF + the `foceChargeHight` ceiling sync) when the cost ceiling is above 50, or (v1.200.0) the outage line is higher than a 50% reserve holds |
| Write envelope | **`[10, 50]` percent** — `RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT` |
| Objective | `ARB_OBJECTIVE = cost` (live). **Cost mode is rate-blind** — see §3.1 |
| Actuated nights | 11 scored (2026-09-06); 15 on 2026-09-11 |
| Gate | `LEARNING`, `writeReady = false`, and **structurally unable to open** on current inputs — §7 |
| Tariff | APS R-EV, rates **CONFIRMED** (no longer placeholders) |

---

## 1. Posture — what writes, and what bounds it

**The feature is a subordinate of the safety spine, never a peer.** This is the one premise that has survived every revision unchanged. The two independent alarms — runway (`classifyRunway`, `runwayAlarm.ts`) and SHP2 floor/SoC (`shp2-below-reserve`, `batterySocAlarm.ts`) — plus outage fusion (`resolveGridBackstop`, `gridState.ts`) remain the safety authority. The advisor only *reads* the projections those alarms read; it never produces state they depend on.

### 1.1 The mode ladder

- **`advisory`** (default) — computes, announces, records. Writes nothing but the restore of a raise already made.
- **`supervised`** (live, explicit owner opt-in) — one announced, cancellable, bounded, auto-reverting write per charge night.
- **`auto`** — honoured as unattended only once the gate graduates. `effectiveActuationMode` structurally demotes it to supervised semantics until then, so any future auto-only relaxation must branch on the *demoted* mode, never the raw config value.

### 1.2 The write envelope is the ceiling on everything

The reserve actuation is `setBackupReserveSoc`, and the device accepts a backup reserve **only in `[10, 50]` percent** (confirmed 2026-09-16: a write of 90 settled at 50).

- **Force-charge:** Since v1.165.0 a second, separately bounded actuation carries cost-mode targets above 50, and since v1.200.0 an outage line higher than a 50% reserve holds, whatever the objective: the per-channel force-charge (`setChannelForceCharge`, `setForceChargeCeiling`, `nightForceCharge.ts`), started only on a night whose reserve write applied and verified, or (v1.200.1) a line night whose reserve already read the write behind the same guards.
- **Where the bound is enforced:** The [10, 50] reserve bound is enforced twice: `clampReserveTarget` in `nightChargeActuator.ts`, and `setBackupReserveSoc`'s own range check in `ecoflow/commands.ts`, which refuses out-of-range *before any network call*.

Until v1.133.1 this was a bare `50` in both places. Nothing in the codebase said out loud that it caps everything the engine can achieve — which is how `ARB_COST_MAX_SOC_PCT` came to ship with schema `int(50,100)`, **a minimum equal to the write maximum**, so every legal value produced the same instruction. It is now named (`RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT`) and anything reporting a reserve figure reconciles against it.

Two consequences worth stating plainly:

- **The clamp binds, not charge power.** Measured 2026-09-16/18, the pack takes ~15 kW overnight (16% → 49% by 01:00 under the reserve write; 90% by 03:30 under force-charge), so a six-hour window is not the limit the original ~60% estimate assumed. v1.173.0 replaced the fixed 7.2 kW planning cap accordingly (`planChargeCapKw`).
- **The force-charge path exists (v1.165.0).** `nightForceCharge.ts` switches `ch{n}ForceCharge` ON just in time and OFF at the target or the window close, with the panel's `foceChargeHight` ceiling as a backstop.

### 1.3 Why the reserve raise — the banned mechanism — became the shipped one

The original design **banned** `backupReserveSoc` as the charge lever (Invariant I1) and mandated the device-native `CHARGE_TIME_TASK` instead. Both halves of that reasoning failed in operation, and the reversal is instructive:

- `CHARGE_TIME_TASK` was **never probe-proven**. The design said "if it cannot be probe-proven, the feature is advisory-forever — there is no reserve-raise fallback." It could not be, and that clause would have killed the feature.
- The bounded reserve raise turned out to be the only documented, round-trip-verified write shape available (`PD303_APP_SET`/`backupReserveSoc`, exercised as a no-op by the cloud-presence refresh since v0.9.10).

**The original objections were real and are answered by mechanism, not by dismissal:**

| Original objection | How the shipped design answers it |
|---|---|
| Alarm coupling — `backupReserveSoc` is read live as the reserve floor at ~8 sites | The write is **bounded and auto-reverting**, not a persistent decoupling shim. No holder, no `effectiveReserveFloorPct()`, no surgery on the spine. *(Amended, v1.113.0–v1.227.0: while the write holds the reserve raised, the below-reserve alert goes by that posture, and the runway, the planner and the forecast take the owner's reserve from the actuator's record, `ownerReserveFloorPct`; reference chapter 12.)* |
| Power-cycle coupling — a restart mid-boost strands the elevated reserve | **Write-ahead intent journalling** to a restart-surviving state file, plus lost-confirmation **adoption** from the live readback (§4.2) |
| An outage during the raise defends a high floor through the outage | The **grid-loss abort** (§4.5) restores the true floor immediately on `gridPresent === false` |
| The verify primitive re-sends the *current projected* value and would fight the boost | Verification is a **readback comparison**, not a re-send (§4.3) |

---

## 2. Tariff & rate model (`tariff.ts`)

**Rates are now CONFIRMED** (`TARIFF_APS_RATES_CONFIRMED = true`). The previous revision's "cent values are owner-to-confirm placeholders and every $ output emits null" no longer holds.

| Period | Rate |
|---|---|
| Overnight (23:00–05:00, weekdays, year-round) | **13.1 ¢/kWh** |
| Off-peak (default, **every weekend hour, and APS off-peak holidays**) | **17.0 ¢** |
| On-peak summer (Mon–Fri 16:00–19:00) | **41.6 ¢** |
| On-peak winter (Mon–Fri 16:00–19:00) | **39.5 ¢** |
| Super off-peak, winter (10:00–15:00, weekdays; winter billing cycles only) | **8.2 ¢** |

The schedule's super off-peak period is the winter 10:00–15:00 one; the 23:00–05:00 period is its overnight period, the window of every charge before v1.228.0.

- **Mid-day cycle in shadow:** A winter weekday cost buy in the super off-peak window, with an outage backup in the overnight window before it, is computed beside the live overnight cycle and writes nothing until it is switched on (reference chapter 15 part 6, "The mid-day cycle in shadow").
- **Since v1.228.0:** ★ **Amended (v1.228.0):** `ARB_COST_WINDOW` on `super_off_peak` (unset as shipped) arms that buy, without the outage backup, in place of tonight's on an evening whose conditions hold (the same part, "The daytime charge in place of tonight's").

Season (APS billing cycles): summer bills May–Oct, winter bills Nov–Apr — by usage month (each bill covers the usage since the early-month meter read) summer = Apr–Sep and winter = Oct–Mar (v1.187.10; the boundary is the 1st of the month, ± the meter-read day).

- **Plan and rate source:** Plan = APS **R-EV**, **no demand charge** — the ~40% of conditional machinery §0.3 of the original hinged on collapsed when that was confirmed. Tariff source is **manual**; the EcoFlow API exposes no rates, and there is **no expiry check** — a rate change would be silently stale.
- **Since v1.191.0** the plan is an option: `TARIFF_PLAN` unset is this R-EV preset; `flat`, `two_tier` and `custom` tables are built from their own options, and the night charge plans in the plan's cheap period (`NIGHT_CHARGE_CHEAP_PERIOD` overrides it).

`rateAt(model, ts)` resolves month/dow/hour explicitly in the model's time zone, the site clock (`SITE_TIMEZONE`, else the container's `TZ`, else America/Phoenix; v1.191.0) — America/Phoenix (no DST) on the reference plant. At `DISPATCH_ROUND_TRIP_EFFICIENCY = 0.86` — charge leg `√0.86 = 0.9274`, discharge leg `0.94`, product **0.872** — **stored overnight energy delivers at 15.02 ¢/kWh.** Note this is *not* a flat 0.86: code that assumes it will be wrong by ~1.4%.

**Holidays (v1.187.13).** The R-EV schedule's off-peak holidays are off-peak all day — no on-peak, overnight or super-off-peak hours (`apsOffPeakHolidays`, `tariff.ts`): New Year's Day, Cesar Chavez Day, Juneteenth, Independence Day, Veterans Day and Christmas (observed on the Friday or Monday when they fall on a weekend), Martin Luther King Day, Presidents Day, Memorial Day, Labor Day, Indigenous Peoples' Day, Thanksgiving, and Christmas Eve and New Year's Eve on the day.

### 2.1 The weekday boundary, and the money in it

The overnight `weekdays` gate is evaluated **per instant**, which makes the window shape:

| | window |
|---|---|
| Mon–Thu | 6 h (23:00 → 05:00) |
| **Friday** | **1 h** (23:00 → 00:00; Sat 00:00–05:00 is weekend, hence off-peak) |
| **Saturday** | **none** |
| Sunday | 5 h |

On an APS off-peak holiday there is **no** overnight window (v1.187.13).

`tariff.ts` flags this in-code as an owner-confirmable edge. Measured over seven days, on-peak import was 0 kWh on most days but 22.89 kWh on Friday 2026-08-28, 16:00–19:00.

- ★ **Corrected (v1.187.0):** that was read as the cost of the day whose window is truncated to one hour, and priced at ~$6/week, ~$312/yr. It is not evidence about the truncation: Friday's on-peak **precedes** Friday's 23:00 window — the energy that could have covered it was Thursday's full window — so the ~$312/yr does not stand.
- **On-peak exposure:** The truncation's on-peak exposure is the Monday 16:00–19:00 after the weekend, which the ledger records (from v1.187.0) as the governed on-peak of the plan owning the Monday window (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).
- **Open question for APS:** One call to APS still settles whether Fri 23:00 → Sat 05:00 is a single overnight block; its value is unmeasured until the ledger holds Monday rows on the corrected basis.

By contrast the weekend gap itself is nearly worthless: because every weekend hour is off-peak, the only weekend arbitrage is carrying 13.1 ¢ energy into 17.0 ¢ hours — a **1.77 ¢/kWh** spread, ≈ $0.50–0.80 per weekend, **~$25–42/yr**, against a hard physical ceiling of $1.28/weekend. Any estimate near $73/yr assumes buying *inside* the missing hours, which price at 17.0 ¢ and would lose money.

**A Thursday pre-buy cannot close it**, and the reason is physics rather than horizon: the usable 16→90% band is 68.2 kWh against ~105 kWh/day of house draw, so Friday consumes it before Saturday begins.

---

## 3. The planner (`nightChargeAdvisor.ts`)

Pure `computeNightChargePlan(inputs)` → module holder → `nightChargeStateFields(plan, nowMs?)`. Stateless recompute, no ack/resolve machine. **Emits `null` rather than a fabricated number whenever any input basis is incomplete** (since v1.203.0 a refused solar basis alone is planned without the Cores' solar in a write mode: the last amendment under the sizing math); `charge_tonight` defaults `false`, never null-as-true.

### 3.1 Objective — and the honest state of cost mode

`ARB_OBJECTIVE` selects between two objectives:

- **`resilience`** — buy exactly enough that the post-window trough holds reserve + cushion. The buy is a *requirement*; anything beyond it is waste.
- **`cost`** (live) — the resilience answer becomes a **floor**, not a target.
  - **How the target is raised:** `costModeTargetKwh` raises the target toward `min(ARB_COST_MAX_SOC_PCT % of pool, pool − morning-PV surplus)` — the P50 surplus since v1.168.0 (the P90 stands in when it is unknown; a long-gap night uses the pre-peak P10), on a de-biased load since v1.187.1 — and records which bound it in the ledger's `cost_ceiling_basis` (`'max-soc'` | `'pv-headroom'`).
  - **Safety margin and caps:** It is bounded below by the resilience target, so **the safety margin can never shrink when the objective changes**; the only direction cost mode moves a buy is up. Every physical cap downstream is re-applied unchanged.

★ **Cost mode is rate-blind.** `costModeTargetKwh` reads no tariff.

- **What cost means here:** "Cost" means *fill further*, on the premise that overnight energy is the cheapest the day offers — **not** that the planner optimises against the rate table. §2's tariff model informs the *window*, not the *target*. This is a known gap, not a subtlety: cost mode that genuinely optimises against the rate table has been an open requirement since 2026-09-06 and is not yet built.
- **Since v1.228.0:** ★ **Amended (v1.228.0):** with `ARB_COST_WINDOW` on `super_off_peak` the choice of the window does compare two rates, the overnight one and the next day's super off-peak one; the target still reads none.

★ **Superseded (v1.174.0): cost mode is now asked before it holds** — the no-shortfall hold returns early only in `resilience` mode, and a cost-mode night holds only when the pack already sits at or above the night's cost ceiling or the window can deliver less than `ARB_MIN_BUY_KWH` toward it (reference chapter 15, [8b. Supervised write mode](reference/15-2-night-charge-writes.md#8b-supervised-write-mode-nightchargeactuatorts-v1500)).

- **Before v1.174.0:** The pre-v1.174.0 behaviour, kept for the record: **the cost question was only asked on nights that need a buy.** The no-shortfall hold returns before `objectiveMode` is read — the objective is consulted ~120 lines later — so on a night whose projected trough already clears floor + cushion, `ARB_OBJECTIVE` has no effect at all.
- **Ledger rows and the reordering**
  - Measured over the trailing seven ledger rows: **one** row held, and it held because a one-hour Friday window could not serve the requirement, not because the night was comfortable.
  - Reordering the check was investigated on 2026-09-06 and **deliberately not shipped** — the addressable population is close to empty, on-peak import measured 0 on every scored night, and the per-night ceiling is 8.09 kWh (the gap between the 41.2% hold bar and the 50% write clamp).
- **Correction of v1.187.0**
  - ★ **Qualified (v1.187.0):** that column was measured on the pre-v1.187.0 **plan-day anchor** — each weekday row integrated the 16:00–19:00 *before* its own ~21:30 plan existed (the previous night's outcome), and Saturday/Sunday rows counted off-peak afternoons as zeros — so it never measured the on-peak each plan governed (Monday 2026-09-28 imported 4.27 kWh on-peak).
  - It is not evidence that governed on-peak import is zero; the corrected measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).

### 3.2 Sizing math and caps

`fullKwh` ≈ 92.16 (the panel's nameplate figure; since v1.202.0 the plan counts its pool on the packs' measured capacity, about 0.944 of it); `legEff = √0.86 ≈ 0.9274`; `dischargeEff ≈ 0.94`.

1. Project window-start SoC by carrying `SoC_now` through overnight load.
2. Simulate forward under **P10 PV / P90 load**, no grid buy; find the trough.
3. `requiredExtraKwh` = the lift that brings the trough to `targetFloorKwh`, found by bisection (`packAtWindowEndWith` is monotone in lift and clamps to `[0, full]`, so the bisection is exact). When even maximum effort cannot hold the line, `meetable` is false and `requiredExtraKwh` reports the **whole-pool placeholder** — a sentinel, not a measurement.
4. `buyKwh = effLiftKwh / legEff` — the meter sees more than the pack stores.

**Caps.** `bindingCap` reports which bound produced the answer: `requirement` · `chargePower` · `evContention` · `poolHeadroom` · `overBuy`.

★ **EV contention is the routine limiter.**

- **Power left for the packs**
  - With `ARB_GRID_INPUT_CAP_KW = 17` and the EVSE drawing ~11.5 kW, the packs are left ~5.5 kW against the charge cap. That cap (`ARB_CHARGE_CAP_KW`) has the default 0 = auto since v1.173.0: connected Cores × the per-Core rate ÷ the charge-leg efficiency, ≈ 17.8 kW with three Cores.
  - The per-Core rate is `FORCE_CHARGE_KW_PER_CORE`, 5.5 kW while unset (v1.191.0). The fixed 7.2 kW survives only as `LEGACY_CHARGE_CAP_KW` when the Core count is unknown.
- **When it is claimed:** Measured: `binding_cap = 'evContention'` on **five consecutive nights**. `evContention` is a *more specific* `chargePower`, not a parallel vocabulary, and it is claimed **only** when an EVSE prediction actually covers the window — a missing prediction can never masquerade as a modelled one.

**Under-buy remains classified as a safety miss**, not a cost miss (the original life-safety reclassification, still binding): P10 PV, P90 load, `p90SessionKwh` for a committed EV charge rather than the probability-weighted expected value, EV double-count guarded, and any thin/climatology-only basis resolving to null rather than a best-effort small buy the owner might trust as cushion.

★ **Amended (v1.198.0): a thin basis plans on a WIDER band rather than not at all.**

- **Before v1.198.0**
  - The basis gate needed N_MIN = 14 scored calibration days. A day on which a home Core had no readings is a coverage gap and does not score (v1.196.0).
  - After the Cores were cloud-offline for weeks, the planner therefore refused every plan for about two weeks after they reported again, and the backup pool spent those nights at its reserve floor. A null plan buys nothing, which is the under-buy this section classifies as a safety miss.
- **The wider band**
  - The planner now plans sooner, on a deliberately wider band: from 4 scored days the planner sizes on a P10 PV pushed below the published P10 by a Student-t predictive factor k(n) (1.31 at 4 days, 1 at 14) and widens the beyond-24 h carry by k × the band's own lower half-width.
  - The coverage gate (78%, on the published band, unanimous at 4 days) is unchanged, and from 14 days every plan is byte-identical to before.
- **What does not move:** Lower P10 PV never lowers the requirement on a night that can still meet it, nor the written setpoint or the cost ceiling. A night it turns unmeetable states the pool-headroom placeholder, which can sit under the meetable requirement, while what is written still does not fall. The published band, the ledger's band columns and `CURRENT_ALGO_VERSION` 3 do not move.
- **The write-readiness gate** (section 7) was examined and left as it is: it does not gate the write — BLOCKED or LEARNING only demotes `auto` to `supervised` — so it costs a provisional night nothing, and its thresholds are graduation evidence. Reference chapter 15 part 1, "The provisional band".

★ **Amended (v1.203.0, v1.204.0): a refused solar basis still plans in a write mode.**

- **While the Cores are offline** in the EcoFlow cloud their solar band scores no day at all, and every plan was refused. The evening now plans on the panel's own per-slot solar readings once they have passed a 7-day energy balance (v1.204.0), else on the outage cushion alone with no solar credited (v1.203.0); both arm and write like any other plan.
- **When no plan is made:** In `advisory` mode and on a stale panel reading neither is made, and the second also needs a cushion that is not disabled and a measured islanded load: without them the answer is still no plan. Reference chapter 15 part 1, "The cushion-only plan", and part 5.

### 3.3 The cushion — three bases, and why the distinction matters

`outageCushionKwh` returns a `CushionBasis`, and the three are genuinely different states that one number cannot distinguish:

| basis | meaning | trough test |
|---|---|---|
| `islanded-outage` | sized from a measured islanded load over a bounded outage — the intended path | pack **at window close** (outage onset) |
| `legacy-pct` | no usable islanded-load measurement; the flat percentage-of-pool band stands in | whole-house **forward trough** (harsher) |
| `disabled` | the owner set the cushion to zero — the plan stops sizing for an outage entirely | pack **at window close** |

**v1.125.0 re-scoped the cushion** from a whole-house band to `outageHours × islandedLoadKw × safetyFactor / dischargeEff` (since v1.201.0 plus the Cores' own standby over those hours). The motivating error: the original sim ran the *whole house* off battery, but the SHP2 carries only the backup circuits — `panel_load` against `runway_recent_load_watts` differ by roughly 3×. Live: 4 h × 4.37 kW × 1.25 / 0.94 ≈ **23.2 kWh**.

**v1.133.0 made a deliberate zero mean zero.**

- **Before v1.133.0:** The guard had folded `outageHours <= 0` into the same branch as *"no measurement available"*, so setting the option to 0 silently returned the legacy flat band — and, because the legacy basis also switches to the harsher whole-house trough, **asking for no cushion made the requirement larger**.
- **Zero and malformed values:** An exact `0` is now honoured on the `disabled` basis and checked *first*, so a missing load reading cannot resurrect the legacy band underneath a deliberate zero. Negative, `NaN` and `Infinity` still fall back: a malformed value is not a decision, and the fallback direction is more cushion, never less.

**A disabled cushion announces itself** in the rationale — *"the N% reserve floor alone — the outage cushion is DISABLED, so nothing is held back for an outage."* Without that, a night with no outage margin reads as one whose floor-plus-cushion was comfortably covered: a standard that was *lowered*, reported as one that was *met*.

Under `disabled`, `cushionShortfall` **changes meaning**: it fires only when the pack cannot hold the reserve floor *itself* — a stronger, rarer signal. Anything treating that flag as a proxy for outage readiness needs to know the standard moved. Since v1.229.0 a zero also drops the daytime charge's condition that the night needs no outage backup (item 5 of the open decisions).

### 3.4 The write setpoint is not the deliverable

`setpointSocPct` is the pack level at window close whose post-window trough holds floor + cushion, derived from the **requirement** and deliberately **not** from the deliverable lift. Deriving it from the lift would hand the device a contention-derated arrival as an instruction and cap the charge there even on a night the car never plugs in — the model-induced under-buy this field exists to prevent.

It is stated on the trough itself rather than through a window walk, because it is a property of the post-window trajectory alone and must not inherit the charge model's caps.

★ **The setpoint is the arm test of its leg (v1.196.0).** "Holds floor + cushion" means the test the leg arms on.

- **On the overnight leg** with an `islanded-outage` or `disabled` cushion that test is the pack **at the window close** against reserve + cushion, because the outage energy lives in the line.
- **Setpoint on that leg**
  - The setpoint is that same test: the line, asked to the whole percent above it. The actuator writes a whole percent, and a write under the line is not the line.
  - Since v1.203.0 it is one point more on `islanded-outage`, within the 50% maximum, because the panel holds a pool it charged up at one point under the reserve. In cost mode the setpoint is the cost target where that is higher — the target, never the derated arrival.
- **Until v1.196.0**
  - Until v1.196.0 this leg's setpoint was solved on the whole-house P10 PV / P90 load walk from the close to the next recharge, against the same line: a day of whole-house drain and the outage cushion on top of it.
  - On this plant that walk falls under the line from any start, so every charge night asked ~73–100% and wrote the 50% maximum while the plan was sized on the line (31.1% on a 16% floor with 4 h × 2.62 kW × 1.25 islanded), and a cost ceiling under 50% bought past itself.
- **The whole-house walk** remains the setpoint where it is the arm test: the `legacy-pct` band and the outage backup leg — and it is T_mid's R on a mid-day leg.

★ **What is announced is what is written.**

- **Before v1.187.22:** Until v1.133.1 the rationale printed `setpointSocPct` un-clamped, so a live plan announced *"the reserve is set to 100%"* — in the 21:30 notification **and the spoken broadcast** — while the panel was being told 50. The sentence then named three quantities for what each is: what the device is **told**, what the requirement **asked for** when the envelope truncated it, and what the window is expected to **reach**.
- **Since v1.187.22:** ★ **Amended (v1.187.22):** the reserve sentence names the written reserve and the ask only. Every spoken or pushed line states the level the write drives the pool to and the energy it is expected to draw; the islanded worst-case buy and arrival appear once, in a labelled sizing sentence (reference chapter 15 part 1, "What is stated").

### 3.5 The three holds

A night that does not buy holds for one of three reasons, and they mean different things:

1. **No shortfall** — the projected trough already clears floor + cushion. In `resilience` mode it returns early; since v1.174.0 `cost` mode reads the objective first and holds only if the cost target is not worth a buy (§3.1).
2. **A genuinely small need** — the deliverable covers the requirement but falls under `ARB_MIN_BUY_KWH`.
3. **A window that cannot serve** — the deliverable falls *short* of the requirement.

`holdIsStarved` discriminates (2) from (3) by comparing requirement against deliverable, both converted to the meter side, with `!meetable` short-circuiting to starved because that case carries a placeholder requirement that would otherwise compare as comfortably covered.

The discriminator is deliberately **not** `bindingCap`: `poolHeadroom` labels both a starved window *and* a nearly-full pack, which are opposite situations. A first implementation keyed the wording off it and the mutation harness caught the error.

Before v1.132.0 all three printed one string, which reported `buyKwh` — the *deliverable* — labelled "the projected shortfall." On 2026-09-04 a one-hour Friday window produced a ~0 kWh deliverable against a whole-pool requirement and the ledger filed it as *"no meaningful charge"*: the exact opposite of what happened, and it read as routine for a day.

---

## 4. The actuator (`nightChargeActuator.ts`) — as built

`decideActuation(state, nowMs, opts)` is a pure decision core with every clock injected; the integrator executes decisions through the audited write helper and persists every transition to a restart-surviving state file (atomic write, in-memory mirror).

### 4.1 Arm

The evening job announces the plan (notification + audible broadcast) with the level the write drives the pool to, its expected draw (since v1.187.22; the worst-case buy is never pushed) and a cancel deadline.

- **Conditions to arm:** The armed state persists only after an announcement channel confirms delivery. Arming is refused while a prior night's write is unresolved — since v1.189.0 also while its restore has not read back and the panel still reads the raise or nothing.
- **Wording of the deadline:** Deadline phrasing is **day-qualified beyond 24 h** (e.g. "on Monday at 12:00 AM" — since v1.187.0 the write moment, and so the cancel deadline, is the window open: `APPLY_LEAD_MS = 0`), because weekend tariff semantics routinely resolve a Saturday-evening plan's window to Monday 00:00 — a bare clock time would read as tonight.

**Sat + Sun share one window** (both resolve to Mon 00:00–05:00), so an earlier evening's never-applied arm being replaced is normal. **Friday does not share** — it has its own one-hour window. A comment claiming otherwise was corrected in v1.132.0.

### 4.2 Apply, and lost-confirmation adoption

The attempt is a **write-ahead intent**: the state file records the attempt and its pre-write baseline *before* the device call. One write raises `backupReserveSoc` to `clampReserveTarget(setpointSocPct)`, audit-logged with a retry cooldown.

- **Apply guards**
  - Every apply guard fails closed, and each of the following produces no write. These are advisory mode, a cancelled night, red host vitals (the add-on's own process struggling, not an alert condition), an incoherent SoC read, an unknown or out-of-range current reserve, and a missed window.
  - The on-peak guard (no raise from an hour before the on-peak start, v1.189.0) is another. So are a grid the panel reads as lost at that moment (v1.228.0) and a target at or below the current reserve.

**Adoption:** when an attempted write reports failure but the live reserve later reads back *exactly* the attempted target (and differs from the attempt-time baseline), the write is proven applied — the confirmation was lost, not the write. Strict equality: any other reading means either the write truly failed or something else moved the floor, and the actuator never guesses a revert target from it.

### 4.3 Readback verification — on both legs

★ **A cloud ACK is not an actuation.** On 2026-08-16 an ACK'd write never reached the SHP2, nothing compared the device's reserve to the target, and the night ran its drawdown on a floor the ledger said was raised. v1.79.0 added readback verification to the apply leg: strict equality against the device-side reading, measured from the latest attempt so each retry earns a fresh window, paused while the reading is null.

**v1.131.0 added the same to the revert leg**, which had kept the original bug. Because the revert branch is gated on `revertedAtMs == null`, stamping it on the cloud ACK also stopped the actuator looking at the panel at all. A restore the SHP2 accepted-then-ignored would leave the reserve pinned at the raised target with the ledger recording a clean, completed night — and that is the *expensive* end state, because the panel holds the raised value as its floor and buys grid at on-peak instead of discharging the pack the plan had just paid overnight rates to fill.

Both legs now: verify → retry (capped) → escalate once.

- **Restore not taken:** Since v1.228.0 a restore that the panel goes on not taking is, beyond that, sent again every quarter of an hour for up to a day from the close.
- **Reserve moved by someone else**
  - On the revert leg, a reading that is **neither** the restore target nor the raised target is treated as the owner moving their own floor, and the actuator falls through rather than overwriting it.
  - Since v1.189.0 the same in-envelope value read twice at least 5 minutes apart, once the write has read back, settles the night as someone else's (the foreign-reserve rule): nothing more is written to the reserve, a riding force-charge switches OFF, and an info push says what the reserve reads.

### 4.4 Revert

The prior value restores at window close (`REVERT_LAG_MS = 0` since v1.187.0; 5 min before, `LEGACY_REVERT_LAG_MS`) or an hour before the on-peak start if that is sooner (the on-peak guard, v1.189.0), with force-charge's OFF run first on the same tick, or immediately on a post-apply cancel.

- **Independent of the mode:** Mode-independent — it runs even if the owner flips back to advisory mid-night or, since v1.227.0, switches night charging off — and it refuses an invalid restore value.
- **Escalation:** After `REVERT_ESCALATE_AFTER = 3` consecutive **cloud-rejected** writes it annunciates a critical once and keeps retrying, unless the panel reads the restored value in an answer it sent after the first of them (`restoreTaken`, v1.227.0): then the restore is over. The readback-failure path (§4.3) escalates separately. The floor/runway/SoC alarm spine is fully independent throughout.

**Revert settling.** The projection keeps reporting the raised reserve for ~20–60 s after the ACK. `isRevertSettling` holds the arbitrage posture true through a 5-minute grace window, because otherwise the alert engine sees `arbitrageRaised = false` against a still-raised reserve and classifies a normal pool as a floor breach — observed live as a false "[Medium] Backup at reserve" push followed by its own resolve ~40 s later. The readback verdict deliberately cannot be reached inside that same window.

**The revert deadline (v1.189.0).** A panel whose readback goes dark at the close gives neither escalation its evidence.

- **When it pages:** While a write may still hold the reserve, a critical page (push, and speech outside the broadcast quiet hours) goes 30 minutes after the window close (or 30 minutes before on-peak, if sooner). It goes again at the on-peak start. Each page goes when the panel then reads the raise or no valid reserve. Each stage is decided once, and none is paged after its on-peak period.
- **Until the restore reads back:** The morning summary says "restored" only once the restore reads back. While a restore that has not read back leaves the panel reading the raise, the on-peak money detectors measure against the prior floor and the next night does not arm.

### 4.5 Grid-loss abort

With the grid gone the buy cannot happen, and a raised reserve only manufactures a false AT-RESERVE-FLOOR posture on top of a real outage. `gridPresent === false` restores the true floor immediately. `gridPresent === null` (unknown) never aborts — it falls back to the normal schedule, because absence of a signal must not itself trigger an actuation. An abort that has begun goes on while the grid reads unknown (v1.225.0). Since v1.228.0 no raise is sent into a grid the panel reads as lost at that moment either; one that returns inside the apply window still gets its charge.

---

## 5. The ledger (`night_charge_ledger`, `recorder.ts`)

Two dedicated, **never-pruned** tables created alongside `lifetime_totals` and never referenced by the `samples` prune (retention `RECORDER_RETENTION_DAYS`, default 30 days, 7–3,650). The original analysis behind that decision stands: a gate reading a 30-day-truncated ledger as "N consecutive clean nights" could green-light writes on a record that only *looks* complete.

One row per `plan_date` (the site date; America/Phoenix on the reference plant), in four column groups (v1.189.0 adds the charge-cycle and mid-day-shadow columns: reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)):

- **PLAN** (frozen the evening before): `algo_version`, `objective`, `rationale`, `confidence_tier`, `target_soc_pct`, `buy_kwh`, `required_extra_kwh`, `reserve_floor_pct`, `cushion_pct/_kwh`, `binding_cap`, the P10/P50/P90 bands, `min_proj_soc_pct`, `tariff_snapshot`, window bounds, `cushion_shortfall`.
- **OUTCOME** (null until the night completes): `actual_pv/load/window_import/onpeak_import_kwh`, `actual_min_soc_pct`, `plan_traj_floor_breached`, `cushion_breached`, `actuated`, `actuation_applied_at_ms`, `delivered_kwh`, `grid_home_coverage_frac`, `scored`, `score_notes`.
- **SCORE**: `pv_err_frac`, `load_err_frac`, `buy_err_kwh` (signed, + = over-bought), `soc_min_err_pct`, and the cost/savings columns.
- **DISPOSITION** (v1.132.0, null on earlier rows):
  - **`arm_disposition`** — why an armed night never became an actuation. `actuated` alone is over-loaded: `NULL` covers at least five dispositions (superseded by a later plan, held below the minimum buy, no window resolved, advisory mode, apply guards refused). The 2026-08-29 row sat at `actuated = NULL` with `buy_kwh = 36` and read like a failed 36 kWh buy; it was a routine Sat/Sun shared-window supersede, recorded in a log line and nowhere in the ledger.
  - **`cost_ceiling_basis`** — the field that makes cost mode auditable. `objective` records the *configured* mode plus buy/no-buy, and `costModeTargetKwh` floors at the resilience answer, so a row labelled `cost_arbitrage` can carry **zero** cost-mode contribution. This value was computed and thrown away.

**Scoring is completion-gated** (v1.39.0): a night is outcome-captured only after its full scored span elapses, paired to the plan's own frozen charge window. The pre-v1.39.0 scorer fired mid-window and froze truncated actuals, permanently starving the gate. A row with no stored window is unscoreable, and v1.132.0 distinguishes the two reasons — a *pre-v1.39.0* row (a data-vintage problem) from a current-version row that simply **had no cheap window to resolve that night**, which is normal on a tariff day that offers none.

**`delivered_kwh` measures storage, not value.**

- **The night of 2026-08-31**
  - On 2026-08-31 the write applied, 16.54 kWh was imported over the window at full measurement coverage, and `delivered_kwh` was **0** — the import served the house rather than charging the pack (pack minimum 48%).
  - Not a failed actuation and not a measurement gap; the energy was bought at 13.1 ¢ and consumed, it simply was not *stored*. `actual_grid_to_battery_kwh` is a declared column that is never written, so the exact split of that night cannot be recovered.
- **Since v1.187.3:** ★ **Superseded basis (v1.187.3):** that figure was window import minus the concurrent house load. `delivered_kwh` is now the energy into the home Cores on the panel's source channels over the hold (`delivered_basis = 'source-charge'`), which measures the stored part directly; earlier rows are kept as recorded and are never de-bias samples.

---

## 6. Surfaces

All surfaces read one holder. One HA namespace `night_charge_*` (beside it since v1.189.0 `midday_charge_*`, the mid-day cycle computed in shadow, with Midday-Charge Recommended off; v1.228.0: on for a daytime charge the evening armed), one status endpoint.

- **HA entities** via `nightChargeStateFields` with a 12 h staleness guard: `charge_tonight` strictly `false` on null/incomplete/stale, numeric fields null unless fresh. Wired into **both** `mqttDiscovery.buildState()` and `/api/ha-state`.
- **MQTT availability/LWT + `expire_after`** (Invariant I12): `charge_tonight` publishes to a *retained* topic, so without an availability topic a dead advisor's retained `ON` would be served by the broker forever.
- **The ~21:30 notification** — direct `sendNotification`, severity `info`, one updating card. Three shapes: charge, hold, insufficient-basis. Sending the third makes the *absence* explicit so the operator never wonders whether the job died.
- **Owner automation contract:** trigger on `charge_tonight ON` **AND** readiness (only where the add-on raises the reserve itself: the gate counts those nights, so in an install that only advises it never turns on) **AND** availability online **AND** honour the window sensors. **Never gate on `charge_tonight` alone** — publishing the window is what stops an automation reading it as "charge NOW."
- **Web:** `NightChargeCard` on the Strategy panel, titled "Night-charge plan" since v1.191.0. The design's TUI `TONIGHT'S PLAN` block is not on any console screen: the console (SSH since v1.190.0) shows no night-charge plan, and only its freshness gate (`nightChargePlanIfFresh`, `console/dataProvider.ts`) remains, under test.
- **`GET /api/night-charge/status`** — read-only, no auth, exposing the plan, the actuation record, readiness and the last 7 ledger days. `reserveFloorPercent` is sourced from the same field the floor alarm defends, never a divergent copy; while a charge holds the reserve raised it reads the raised value, and the runway measures against the owner's reserve (v1.115.0).

---

## 7. Write-readiness gate (v2)

Evidence is scored **actuated** nights.

- **Graduation to auto:** Graduation to `auto` requires: ≥ 21 scored actuated nights, under-buy ≤ 10%, delivery bias in [0, 5] kWh, band coverage in [78, 92]% over ≥ 14 verdict nights, zero engine-fault strikes. *Amendment, v1.187.10: the delivery bias is named "sizing bias" — since algo v3, v1.105.0, the criterion is the mean `buy_err_kwh`, the planner's P50 PV/load forecast miss in kWh. Delivered energy is not part of it.*
- **Engine-fault strikes:** A strike requires the plan to have *claimed hold* (`cushionShortfall` falsy — a disclosed shortfall is physics, not fault) **and** a trajectory or realized breach; strikes live in a rolling 45-day window and clear after 14 consecutive strike-free nights.

★★ **The gate cannot open on current inputs, and says so itself:**

As of 2026-09-06:

> *"under-buy rate UNREACHABLE, not merely thin — all 11 of 11 actuated night(s) disclosed a cushion shortfall and are therefore exempt from the sizing judgement. The cushion requirement is not satisfiable on this plant (the worst-case day drains more than the pool holds), so the flag is a constant and more nights will not change this."*

**Accruing more nights will not graduate `auto`.** `cushion_shortfall` reads 1 on every ledger row in the sample. This is a policy decision — re-scope the cushion — not a data-accrual wait.

*(2026-09-11: `strikesMeasurable` went 0 → 1, so `activeStrikes: 0` became a real zero — `PERFORMANCE.md` §3.)* The general rule stands: any zero in `readiness.metrics` whose companion `*Measurable` field is also zero is an inability to count, not an absence, and `underBuyMeasurable` was still 0 on 2026-09-11. **v1.186.0** removed a further blocker: the gate judged every cost-mode night against a whole-house projection kept only for disclosure, counted each as an engine fault and read BLOCKED, so `auto` ran as supervised every night. Plans now record the trough and line they were sized against; the gate reads LEARNING.

The v1 gate this replaced failed for a structural reason worth preserving: its evidence base — clean-islanded-baseline nights — is **unreachable on a grid-tied home**, because the SHP2 carries the house on grid at the reserve floor and imports every night, freezing `scoredDays` at 0. A gate whose criterion cannot be met is indistinguishable from one that is merely strict, and both read as "not ready yet."

---

## 8. Safety invariants — as-built status

| | Invariant | Status |
|---|---|---|
| **I1** | ~~Never write `backupReserveSoc`; only `CHARGE_TIME_TASK`~~ | **SUPERSEDED** 2026-07-31. See §1.3 — the objections are answered by mechanism |
| **I2** | Size from worst case (P10 PV / P90 load / `p90SessionKwh`); under-buy is a **safety** miss | Binding |
| **I3** | `targetSoc` ≤ ceiling AND ≤ `fullKwh − P90 morning PV headroom`; buy capped by feasibility and headroom | Binding on the cost target, on the P50 surplus since v1.168.0; the resilience requirement may exceed that headroom (a clip accepted, and disclosed as `overBuy` on the `resilience` objective). Plus the `[10,50]` write envelope (§1.2) |
| **I4** | Write precondition requires grid present; any outage signal → hard NO-WRITE | Binding — and the grid-loss **abort** (§4.5) extends it mid-window. The reserve raise itself is held on a grid read as lost since v1.228.0, and not on one that reads unknown; the force-charge ON needs the grid read as present |
| **I5** | SHP2 offline / stale telemetry → advisory null, NO-WRITE | Binding at the write. Since v1.174.0 an evening whose panel reading stays stale is planned from 22:30 on the last reading there is, and says so |
| **I6** | Forecast collapse / climatology-only / low coverage → null + NO-WRITE | Binding. Basis gate is `bandCoverageFrac ≥ BASIS_MIN_BAND_COVERAGE = 0.78` (`BASIS_MIN_BAND_COVERAGE`, `nightChargeAdvisor.ts`). **CLOSED on the live plant** at 0.72 as of 2026-09-11 — see the 2026-09-11 note at the top. `basisBlockedBy` (v1.148.0) names which of the four conditions failed. **Amended (v1.203.0, v1.204.0):** in a write mode a refused solar basis is planned without the Cores' band, and that plan writes; otherwise null + NO-WRITE stands |
| **I7** | EV clamped at `EV_MAX_LOAD_W`; sized from de-duplicated load | Binding |
| **I8** | 16:00–19:00 M-F (the tariff's on-peak period) is an absolute blackout for any import-inducing action | Binding — since v1.189.0 enforced by the on-peak guard: no raise or force-charge ON from an hour before the on-peak start, and the restore and the OFF fall due by then (§4.4) |
| **I9** | Idempotency: one plan row per local date; restart-persistent latch | Binding |
| **I10** | Time-sensitive delivery at ~21:30, never the 06:00 digest queue | Binding |
| **I11** | SoC coherence guard before sizing; else null | Binding |
| **I12** | MQTT availability/LWT + `expire_after` so a dead advisor's retained `ON` is not trusted | Binding |
| **I13** | Readiness fails closed to LEARNING; prior-`algo_version` rows excluded | Binding |

---

## 9. Known-inert and unreachable — the honest register

Listed so a quiet reading is not mistaken for a healthy one. Every entry here was found by measuring the live system, not by reading the code.

- **~~`ARB_COST_MAX_SOC_PCT` is not deliverable above 50~~ — RESOLVED v1.165.0.** The reserve write still caps at 50 (device-confirmed 2026-09-16), but a cost ceiling above 50 is now delivered by force-charge (§1.2), and the measured ~15 kW charge rate retired the ~60% charge-power estimate.
- **Cost mode is rate-blind** (§3.1). It fills further; it does not optimise against the rate table.
- **~~The cost question is never asked on a comfortable night~~ — RESOLVED v1.174.0** (§3.1): cost mode is asked before the no-shortfall hold.
- **The readiness gate cannot open** (§7) — under-buy is structurally unmeasurable while `cushion_shortfall` is pinned.
- **~~`activeStrikes: 0` means "cannot count"~~** — resolved 2026-09-11 (`strikesMeasurable` 1). The caution stands for `underBuyMeasurable`.
- **`actual_grid_to_battery_kwh`** is declared and never written, so a `delivered_kwh` of 0 on the pre-v1.187.3 basis cannot be decomposed (since v1.187.3 `delivered_kwh` measures the energy into the Cores, §5).
- **~~No force-charge path~~ — RESOLVED v1.165.0.** `setChannelForceCharge` is called with `on: true` by `nightForceCharge.ts`.
- **The tariff has no expiry check** — a rate change would be silently stale.

---

## 10. Open decisions

**The owner's:**

1. **Call APS about the Friday 23:00 → Saturday 05:00 boundary** (§2.1) — one phone call, and the difference between a one-hour and a six-hour Friday. Its value is unmeasured until the ledger holds Monday rows on the governed on-peak basis (v1.187.0); the earlier ~$312/yr estimate was withdrawn.
2. **Re-scope the cushion**, which is the only thing that can open the readiness gate (§7). *Decided 2026-09-06: the protected floor becomes **10% total**, with the outage cushion **disabled** — accepting roughly 5 hours of planned outage margin to free ~23 kWh of arbitrage band. The engine can now express this (§3.3); as of 2026-09-06 the settings were not yet applied, deliberately, pending the rate-aware objective below.*
3. ~~Whether to probe `backupReserveSoc` above 50~~ — **settled 2026-09-16 (v1.164.0)**: a write of 90 settled at 50 on the panel, so the `[10, 50]` bound is the device's own (`RESERVE_WRITE_MAX_PCT`). The path above 50 is force-charge (v1.165.0, §1.2).

**Not yet built:**

4. **Make cost mode genuinely rate-optimising** (§3.1) — requested 2026-09-06.
   - **The marginal test** is whether a bought kWh displaces something dearer than the 15.02 ¢ it delivers at: on-peak (+26.6 ¢), off-peak (+1.98 ¢), or morning PV, which is free and therefore a **negative** margin.
   - **Expected gain:** Measured on-peak import is currently 0 kWh on every scored night, so the honest expectation is that a rate-aware objective buys little more than resilience on this plant until the Friday-window question (§2.1) is settled.
   - **Correction of v1.187.0**
     - ★ **Qualified (v1.187.0):** that column was measured on the pre-v1.187.0 **plan-day anchor** — each weekday row integrated the 16:00–19:00 *before* its own ~21:30 plan existed (the previous night's outcome), and Saturday/Sunday rows counted off-peak afternoons as zeros — so it never measured the on-peak each plan governed (Monday 2026-09-28 imported 4.27 kWh on-peak).
     - It is not evidence that governed on-peak import is zero; the corrected measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).
5. **The mid-day switch.** Since v1.189.0 the winter weekday cycle — the cost buy in the 10:00–15:00 super off-peak window, an outage backup in the overnight window before it, and a morning refresh that can lower or cancel but never raise — is computed beside the live overnight cycle and recorded in the ledger's `shadow_*` columns.
   - **Daytime leg since v1.228.0**
     - Nothing of it is armed, written, pushed or spoken. **v1.228.0 built the switch for one leg** (`ARB_COST_WINDOW`, default off; reference chapter 15 part 6, "The daytime charge in place of tonight's"): the daytime charge runs in place of tonight's on evenings that need no outage backup.
     - With `ARB_OUTAGE_CUSHION_HOURS` at `0` that is not asked, and the cost charge waits for the daytime window on every evening whose other conditions hold (v1.229.0).
   - **Remaining parts:** Still open: the backup leg in the night before it, and the morning refresh.
