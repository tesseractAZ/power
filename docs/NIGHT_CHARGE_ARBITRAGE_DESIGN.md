# Night-Charge TOU Arbitrage — Design & As-Built

> [!NOTE]
> A record of the reference plant. This design and its amendments were written against one
> deployment: a grid-tied home in Arizona on the APS R-EV tariff. Its rates, windows, loads and
> measured dates are that plant's. The night-charge engine as it ships, for any tariff and time
> zone, is described in the engineering reference:
> - [night-charge planning](reference/15-1-night-charge-planning.md)
> - [the night-charge writes](reference/15-2-night-charge-writes.md)
> - [the night-charge ledger and its scoring](reference/15-3-night-charge-ledger-and-scoring.md)
> - [its surfaces](reference/15-4-night-charge-surfaces-and-de-bias.md)
> - [the panel-measured solar basis](reference/15-5-night-charge-panel-solar-basis.md)
> - [the daytime cycle](reference/15-6-night-charge-daytime-cycle.md)

_Originated 2026-07-17 as a design plan (12-agent design dive + 4-agent APS-EV/EcoFlow verification), implemented v1.36.0–v1.51.0, amended 2026-07-31._ _**Rewritten 2026-09-06 against the shipped system at v1.133.1.**_

- **Amended 2026-09-11** for v1.148.0–v1.149.0 (see §I6 and the note below).
- **Amended 2026-10-11** for v1.164.0–v1.187.15: force-charge, billing-cycle seasons, off-peak holidays, apply/revert timing and the readiness-gate fix.
- **Amended 2026-10-26** for v1.187.22–v1.191.2: what is announced, the on-peak bound and the revert-deadline pages, and the foreign-reserve rule. Also the mid-day cycle in shadow, and the site clock and the tariff from the options.
- **Amended 2027-01-01** for v1.200.0–v1.229.1: the outage line's force-charge, a plan without the Cores' solar, the daytime charge, and a restore that goes on being sent.
- **Dated status lines:** _Dated status lines below are the reference plant's at their dates; the reference chapters describe the code as it ships._

> **2026-09-11 — the basis gate is CLOSED on the live plant, and this is what that looks like.**
>
> - **Measured coverage:** `bandCoverageFrac` is **0.72** against the `BASIS_MIN_BAND_COVERAGE = 0.78` threshold, so I6 is binding and the advisor is returning a null plan every night.
> - **The closed condition:** Three of the four basis conditions pass. One misses, by six points.
> - **Its name:** **`basisBlockedBy`** names *which* condition closed (v1.148.0). Before, “forecast/telemetry basis incomplete” stood for four conditions. Finding out which one had failed took an hour of live probing.
> - **Where it is shown:** The rationale now reads `PV band coverage 72% < 78% (forecast present, tier=forecast, calDays 29/14)`. That string reaches the 21:30 notification and the spoken broadcast, not just the API.
>
> Two consequences are worth stating here rather than only in `PERFORMANCE.md` §2, because they are design-level:
>
> 1. **The band calibrator is shrink-only** (`Math.min(1, Math.max(PV_BAND_CAL_FLOOR, realized/produced))`). It can narrow a band that proves too wide. It cannot widen one that proves too narrow. In the current state the realized error has overtaken the produced half-width. The calibrator then saturates at 1 and has no remaining authority. I6 is therefore not self-clearing through calibration: coverage recovers when the *forecast* improves, not when the calibrator reacts.
> 2. **I13's evidence supply runs through I6.** Readiness graduates on scored actuated nights, and a null plan actuates nothing. With I6 binding, the learning ledger stops advancing entirely. A basis-gate closure is therefore not merely “no buy tonight”: it also pauses the mechanism that would ever earn `auto`. The original design did not call out this coupling; it is recorded now.
>
> v1.149.0 additionally publishes **`bandSigmaCalBasis`**, because a saturated calibrator and one that never engaged both published `bandSigmaCal = 1`.

**This document previously described a plan. It now describes what runs.**

- **The 2026-08-01 revision** had gained two "superseded" section headers over sections that were otherwise left intact. Eighty-two releases had landed on top of it. They included the entire supervised write path, EV contention, readback verification on both the apply and revert legs, the cushion re-scope, and cost mode. None of these appeared anywhere in the document.
- **Its write-path section**, §6, still described the write path as "dormant, toggle-ready, deferred". By then the path had been live and actuating nightly for five weeks. A reader trusting that section would have concluded that the system never touches the hardware.

The design rationale is preserved wherever it is still load-bearing, because the *reasons* for the constraints outlived the plan. Where a decision was later reversed, the document states the reversal with its cause and does not quietly delete the original. A design record that hides its own corrections cannot be audited.

**Citations are by function and file**, not line number. The previous revision cited ~40 line numbers, and most had drifted. A stale line number reads as precision while pointing at nothing.

---

## 0. Status at a glance

As of 2026-09-11; see `PERFORMANCE.md` §3 for the latest reading.

| | |
|---|---|
| Posture | `NIGHT_CHARGE_MODE = supervised` (live). `advisory` is the default and writes nothing but the restore of a raise already made. `auto` is structurally demoted until the gate graduates |
| Writes | `backupReserveSoc`, once per charge night. It is auto-reverted at the window close, or an hour before on-peak if that is sooner (v1.189.0). Since v1.165.0 also the per-channel force-charge (`ch{n}ForceCharge` ON/OFF + the `foceChargeHight` ceiling sync). Force-charge is used when the cost ceiling is above 50, or when the outage line is higher than a 50% reserve holds (v1.200.0) |
| Write envelope | **`[10, 50]` percent** — `RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT` |
| Objective | `ARB_OBJECTIVE = cost` (live). **Cost mode is rate-blind** — see §3.1 |
| Actuated nights | 11 scored (2026-09-06); 15 on 2026-09-11 |
| Gate | `LEARNING`, `writeReady = false`, and **structurally unable to open** on current inputs — §7 |
| Tariff | APS R-EV, rates **CONFIRMED** (no longer placeholders) |

---

## 1. Posture — what writes, and what bounds it

**The feature is a subordinate of the safety spine, never a peer.** This is the one premise that has survived every revision unchanged. The safety authority remains with:

- the runway alarm (`classifyRunway`, `runwayAlarm.ts`);
- the SHP2 floor/SoC alarm (`shp2-below-reserve`, `batterySocAlarm.ts`), independent of the first;
- outage fusion (`resolveGridBackstop`, `gridState.ts`).

The advisor only *reads* the projections those alarms read. It never produces state they depend on.

### 1.1 The mode ladder

- **`advisory`** (default) computes, announces and records. It writes nothing but the restore of a
  raise already made.
- **`supervised`** (live, explicit owner opt-in) makes one write per charge night. That write is
  announced, cancellable, bounded and auto-reverting.
- **`auto`** is honoured as unattended only once the gate graduates. Until then `effectiveActuationMode` structurally demotes it to supervised semantics. Any future auto-only relaxation must therefore branch on the *demoted* mode, never the raw config value.

### 1.2 The write envelope is the ceiling on everything

The reserve actuation is `setBackupReserveSoc`, and the device accepts a backup reserve **only in `[10, 50]` percent** (confirmed 2026-09-16: a write of 90 settled at 50).

- **Force-charge:** Since v1.165.0 there is a second, separately bounded actuation, the per-channel force-charge (`setChannelForceCharge`, `setForceChargeCeiling`, `nightForceCharge.ts`).
  - **What it carries:** It carries cost-mode targets above 50. Since v1.200.0 it also carries an outage line higher than a 50% reserve holds, whatever the objective. A night with such a line is a line night.
  - **When it starts:** It starts only on a night whose reserve write applied and verified. Since v1.200.1 it also starts on a line night whose reserve already read the value to be written, behind the same guards.
- **Where the bound is enforced:** The [10, 50] reserve bound is enforced twice. One place is `clampReserveTarget` in `nightChargeActuator.ts`. The other is `setBackupReserveSoc`'s own range check in `ecoflow/commands.ts`, which refuses an out-of-range value *before any network call*.

Until v1.133.1 the maximum was a bare `50` in both places. Nothing in the codebase said out loud that it caps everything the engine can achieve. That is how `ARB_COST_MAX_SOC_PCT` came to ship with schema `int(50,100)`, **a minimum equal to the write maximum**, so every legal value produced the same instruction. The bound is now named (`RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT`), and anything reporting a reserve figure reconciles against it.

Two consequences worth stating plainly:

- **The clamp binds, not charge power.** Measured 2026-09-16/18, the pack takes ~15 kW overnight. It went 16% → 49% by 01:00 under the reserve write, and reached 90% by 03:30 under force-charge. A six-hour window is therefore not the limit that the original ~60% estimate assumed. v1.173.0 replaced the fixed 7.2 kW planning cap accordingly (`planChargeCapKw`).
- **The force-charge path exists (v1.165.0).** `nightForceCharge.ts` switches `ch{n}ForceCharge` ON just in time. It switches it OFF at the target or the window close. The panel's `foceChargeHight` ceiling is a backstop.

### 1.3 Why the reserve raise — the banned mechanism — became the shipped one

The original design **banned** `backupReserveSoc` as the charge lever (Invariant I1) and mandated the device-native `CHARGE_TIME_TASK` instead. Both halves of that reasoning failed in operation, and the reversal is instructive:

- `CHARGE_TIME_TASK` was **never probe-proven**. The design said "if it cannot be probe-proven, the feature is advisory-forever — there is no reserve-raise fallback." It could not be proven, and that clause would have killed the feature.
- The bounded reserve raise (`PD303_APP_SET`/`backupReserveSoc`) turned out to be the only documented, round-trip-verified write shape available. The cloud-presence refresh has exercised it as a no-op since v0.9.10.

**The original objections were real and are answered by mechanism, not by dismissal:**

| Original objection | How the shipped design answers it |
|---|---|
| Alarm coupling — `backupReserveSoc` is read live as the reserve floor at ~8 sites | The write is **bounded and auto-reverting**, not a persistent decoupling shim. There is no holder, no `effectiveReserveFloorPct()` and no surgery on the spine. *Amended (v1.113.0–v1.227.0): while the write holds the reserve raised, the below-reserve alert goes by that posture. The runway, the planner and the forecast take the owner's reserve from the actuator's record (`ownerReserveFloorPct`; reference chapter 12).* |
| Power-cycle coupling — a restart mid-boost strands the elevated reserve | **Write-ahead intent journalling** to a restart-surviving state file, plus lost-confirmation **adoption** from the live readback (§4.2) |
| An outage during the raise defends a high floor through the outage | The **grid-loss abort** (§4.5) restores the true floor immediately on `gridPresent === false` |
| The verify primitive re-sends the *current projected* value and would fight the boost | Verification is a **readback comparison**, not a re-send (§4.3) |

---

## 2. Tariff & rate model (`tariff.ts`)

**Rates are now CONFIRMED** (`TARIFF_APS_RATES_CONFIRMED = true`). The previous revision said "cent values are owner-to-confirm placeholders and every $ output emits null". That no longer holds.

| Period | Rate |
|---|---|
| Overnight (23:00–05:00, weekdays, year-round) | **13.1 ¢/kWh** |
| Off-peak (default, **every weekend hour, and APS off-peak holidays**) | **17.0 ¢** |
| On-peak summer (Mon–Fri 16:00–19:00) | **41.6 ¢** |
| On-peak winter (Mon–Fri 16:00–19:00) | **39.5 ¢** |
| Super off-peak, winter (10:00–15:00, weekdays; winter billing cycles only) | **8.2 ¢** |

The schedule's super off-peak period is the winter 10:00–15:00 one. The 23:00–05:00 period is its overnight period, and was the window of every charge before v1.228.0.

- **Mid-day cycle in shadow:** This cycle is a winter weekday cost buy in the super off-peak window, with an outage backup in the overnight window before it. It is computed beside the live overnight cycle. It writes nothing until it is switched on (reference chapter 15 part 6, "The mid-day cycle in shadow").
- ★ **Amended (v1.228.0):** `ARB_COST_WINDOW` on `super_off_peak` arms that buy, without the outage backup. The option is unset as shipped. The buy takes the place of tonight's on an evening whose conditions hold (the same part, "The daytime charge in place of tonight's").

**Season (APS billing cycles):** Summer bills run May–Oct and winter bills Nov–Apr. Each bill covers the usage since the early-month meter read. By usage month, summer is Apr–Sep and winter Oct–Mar (v1.187.10). The boundary is the 1st of the month, ± the meter-read day.

- **Plan:** The plan is APS **R-EV**, with **no demand charge**. About 40% of the original design was there only in case the plan had one (its §0.3). That part fell away when this was confirmed.
- **Rate source:** The tariff source is **manual**. The EcoFlow API exposes no rates. There is **no expiry check**: a rate change would be silently stale.
- **Since v1.191.0** the plan is an option. `TARIFF_PLAN` unset is this R-EV preset. The `flat`, `two_tier` and `custom` tables are built from their own options. The night charge plans in the plan's cheap period, unless `NIGHT_CHARGE_CHEAP_PERIOD` overrides it.

**Time zone:** `rateAt(model, ts)` resolves month/dow/hour explicitly in the model's time zone, the site clock. That is `SITE_TIMEZONE`, else the container's `TZ`, else America/Phoenix (v1.191.0). On the reference plant it is America/Phoenix, which has no DST.

**Losses:** At `DISPATCH_ROUND_TRIP_EFFICIENCY = 0.86` the charge leg is `√0.86 = 0.9274` and the discharge leg `0.94`. Their product is **0.872**, so **stored overnight energy delivers at 15.02 ¢/kWh.** This is *not* a flat 0.86: code that assumes it will be wrong by ~1.4%.

**Holidays (v1.187.13).** The R-EV schedule's off-peak holidays are off-peak all day. They have no on-peak, overnight or super-off-peak hours (`apsOffPeakHolidays`, `tariff.ts`):

- New Year's Day, Cesar Chavez Day, Juneteenth, Independence Day, Veterans Day and Christmas. These are observed on the Friday or Monday when they fall on a weekend.
- Martin Luther King Day, Presidents Day, Memorial Day, Labor Day, Indigenous Peoples' Day and Thanksgiving.
- Christmas Eve and New Year's Eve, on the day.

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

- ★ **Corrected (v1.187.0):** That import was read as the cost of the day whose window is truncated to one hour, and priced at ~$6/week, ~$312/yr. It is not evidence about the truncation: Friday's on-peak **precedes** Friday's 23:00 window. The energy that could have covered it was Thursday's full window. So the ~$312/yr does not stand.
- **On-peak exposure:** The truncation's on-peak exposure is the Monday 16:00–19:00 after the weekend. From v1.187.0 the ledger records it as the governed on-peak of the plan owning the Monday window (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).
- **Open question for APS:** One call to APS still settles whether Fri 23:00 → Sat 05:00 is a single overnight block. The value of the answer is unmeasured until the ledger holds Monday rows on the corrected basis.

By contrast, the weekend gap itself is nearly worthless. Every weekend hour is off-peak, so the only weekend arbitrage is carrying 13.1 ¢ energy into 17.0 ¢ hours. With a flat efficiency of 0.86 that is a spread of **1.77 ¢/kWh**, ≈ $0.50–0.80 per weekend or **~$25–42/yr**. With the 0.872 above the spread is 1.98 ¢. The hard physical ceiling is $1.28/weekend. Any estimate near $73/yr assumes buying *inside* the missing hours, which price at 17.0 ¢ and would lose money.

**A Thursday pre-buy cannot close it.** The reason is physics, not the planning horizon. The usable 16→90% band is 68.2 kWh, against ~105 kWh/day of house draw, so Friday consumes it before Saturday begins.

---

## 3. The planner (`nightChargeAdvisor.ts`)

The pure function `computeNightChargePlan(inputs)` makes the plan, a module holder keeps it, and `nightChargeStateFields(plan, nowMs?)` gives its state fields. Every recompute is stateless; there is no ack/resolve machine.

- **No made-up numbers:** The planner **emits `null` rather than a fabricated number whenever any input basis is incomplete**.
- **The one exception (v1.203.0):** When the solar basis alone is refused, a write mode plans without the Cores' solar (the last amendment under the sizing math).
- **The default:** `charge_tonight` defaults to `false`, never null-as-true.

### 3.1 Objective — and the honest state of cost mode

`ARB_OBJECTIVE` selects between two objectives:

- **`resilience`** — buy exactly enough that the post-window trough holds reserve + cushion. The buy is a *requirement*; anything beyond it is waste.
- **`cost`** (live) — the resilience answer becomes a **floor**, not a target.
  - **How the target is raised:** `costModeTargetKwh` raises the target toward `min(ARB_COST_MAX_SOC_PCT % of pool, pool − morning-PV surplus)`. It uses a de-biased load since v1.187.1.
  - **Which surplus:** Since v1.168.0 this is the P50 surplus. The P90 stands in when the P50 is unknown. A long-gap night uses the pre-peak P10.
  - **What the ledger shows:** `cost_ceiling_basis` records which of the two bound the target (`'max-soc'` | `'pv-headroom'`).
  - **Safety margin and caps:** The cost target is bounded below by the resilience target, so **the safety margin can never shrink when the objective changes**. The only direction cost mode moves a buy is up. Every physical cap downstream is re-applied unchanged.

★ **Cost mode is rate-blind.** `costModeTargetKwh` reads no tariff.

- **What cost means here:** "Cost" means *fill further*, on the premise that overnight energy is the cheapest the day offers. It does **not** mean that the planner optimises against the rate table. §2's tariff model informs the *window*, not the *target*.
- **A known gap, not a subtlety:** Cost mode that genuinely optimises against the rate table has been an open requirement since 2026-09-06 and is not yet built.
- ★ **Amended (v1.228.0):** With `ARB_COST_WINDOW` on `super_off_peak`, the choice of the window does compare two rates: the overnight one and the next day's super off-peak one. The target still reads no rate.

★ **Superseded (v1.174.0): cost mode is now asked before it holds.** The no-shortfall hold returns early only in `resilience` mode. A cost-mode night holds only in one of two cases (reference chapter 15, [8b. Supervised write mode](reference/15-2-night-charge-writes.md#8b-supervised-write-mode-nightchargeactuatorts-v1500)):

- the pack already sits at or above the night's cost ceiling;
- the window can deliver less than `ARB_MIN_BUY_KWH` toward that ceiling.

The behaviour before v1.174.0, kept for the record: **the cost question was only asked on nights that need a buy.** The no-shortfall hold returned before `objectiveMode` was read; the objective was consulted ~120 lines later. On a night whose projected trough already cleared floor + cushion, `ARB_OBJECTIVE` had no effect at all.
- **Ledger rows and the reordering**
  - Over the trailing seven ledger rows, **one** row held. It held because a one-hour Friday window could not serve the requirement, not because the night was comfortable.
  - Reordering the check was investigated on 2026-09-06 and **deliberately not shipped**. The addressable population is close to empty, and on-peak import was taken to be 0 on every scored night (§10 has the measured figures). The per-night ceiling is 8.09 kWh, the gap between the 41.2% hold bar and the 50% write clamp.
- **Correction of v1.187.0**
  - ★ **Qualified (v1.187.0):** The on-peak import column was measured on the pre-v1.187.0 **plan-day anchor**, so it never measured the on-peak each plan governed.
  - Each weekday row integrated the 16:00–19:00 *before* its own ~21:30 plan existed, which is the previous night's outcome. Saturday/Sunday rows counted off-peak afternoons as zeros. Monday 2026-09-28 imported 4.27 kWh on-peak.
  - The column is not evidence that governed on-peak import is zero. The corrected measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).

### 3.2 Sizing math and caps

`fullKwh` ≈ 92.16 is the panel's nameplate figure. Since v1.202.0 the plan counts its pool on the packs' measured capacity, about 0.944 of it. The efficiencies are `legEff = √0.86 ≈ 0.9274` and `dischargeEff ≈ 0.94`.

1. Project window-start SoC by carrying `SoC_now` through overnight load.
2. Simulate forward under **P10 PV / P90 load**, no grid buy; find the trough.
3. Find `requiredExtraKwh`, the lift that brings the trough to `targetFloorKwh`, by bisection. `packAtWindowEndWith` is monotone in lift and clamps to `[0, full]`, so the bisection is exact. When even maximum effort cannot hold the line, `meetable` is false. `requiredExtraKwh` then reports the **whole-pool placeholder**, a sentinel and not a measurement.
4. `buyKwh = effLiftKwh / legEff` — the meter sees more than the pack stores.

**Caps.** `bindingCap` reports which bound produced the answer: `requirement` · `chargePower` · `evContention` · `poolHeadroom` · `overBuy`.

★ **EV contention is the routine limiter.**

- **Power left for the packs**
  - With `ARB_GRID_INPUT_CAP_KW = 17` and the EVSE drawing ~11.5 kW, the packs are left ~5.5 kW against the charge cap.
  - That cap (`ARB_CHARGE_CAP_KW`) has the default 0 = auto since v1.173.0. Auto is connected Cores × the per-Core rate ÷ the charge-leg efficiency, ≈ 17.8 kW with three Cores.
  - The per-Core rate is `FORCE_CHARGE_KW_PER_CORE`, 5.5 kW while unset (v1.191.0). The fixed 7.2 kW survives only as `LEGACY_CHARGE_CAP_KW` when the Core count is unknown.
- **When it is claimed:** Measured: `binding_cap = 'evContention'` on **five consecutive nights**. `evContention` is a *more specific* `chargePower`, not a parallel vocabulary. It is claimed **only** when an EVSE prediction actually covers the window. A missing prediction can never masquerade as a modelled one.

**Under-buy remains classified as a safety miss**, not a cost miss. This is the original life-safety reclassification, still binding:

- The sizing takes P10 PV and P90 load.
- A committed EV charge counts with `p90SessionKwh`, not with the probability-weighted expected value.
- The EV load is guarded against being counted twice.
- Any thin or climatology-only basis resolves to null. It never gives a best-effort small buy that the owner might trust as cushion.

★ **Amended (v1.198.0): a thin basis plans on a WIDER band rather than not at all.**

- **Before v1.198.0**
  - The basis gate needed N_MIN = 14 scored calibration days. A day on which a home Core had no readings is a coverage gap and does not score (v1.196.0).
  - After the Cores were cloud-offline for weeks, the planner therefore refused every plan for about two weeks after they reported again. The backup pool spent those nights at its reserve floor. A null plan buys nothing, which is the under-buy this section classifies as a safety miss.
- **The wider band**
  - The planner now plans sooner, from 4 scored days, and on a deliberately wider band. It sizes on a P10 PV pushed below the published P10 by a Student-t predictive factor k(n), 1.31 at 4 days and 1 at 14.
  - It also widens the beyond-24 h carry by k × the band's own lower half-width.
  - The coverage gate (78%, on the published band, unanimous at 4 days) is unchanged, and from 14 days every plan is byte-identical to before.
- **What does not move:** On a night that can still meet the requirement, lower P10 PV never lowers it. It never lowers the written setpoint or the cost ceiling either. A night it turns unmeetable states the pool-headroom placeholder, which can sit under the meetable requirement. Even then, what is written does not fall. The published band, the ledger's band columns and `CURRENT_ALGO_VERSION` 3 do not move.
- **The write-readiness gate** (section 7) was examined and left as it is. It does not gate the write: BLOCKED or LEARNING only demotes `auto` to `supervised`. So it costs a provisional night nothing, and its thresholds are graduation evidence. Reference chapter 15 part 1, "The provisional band".

★ **Amended (v1.203.0, v1.204.0): a refused solar basis still plans in a write mode.**

- **While the Cores are offline** in the EcoFlow cloud, their solar band scores no day at all, and every plan was refused. Now the evening still plans, and a plan on either basis arms and writes like any other plan. It plans on one of two other bases:
  - the panel's own per-slot solar readings, once they have passed a 7-day energy balance (v1.204.0);
  - else the outage cushion alone, with no solar credited (v1.203.0).
- **When no plan is made:** In `advisory` mode and on a stale panel reading, neither plan is made. The plan on the cushion alone also needs a cushion that is not disabled and a measured islanded load. Without them the answer is still no plan. Reference chapter 15 part 1, "The cushion-only plan", and part 5.

### 3.3 The cushion — three bases, and why the distinction matters

`outageCushionKwh` returns a `CushionBasis`, and the three are genuinely different states that one number cannot distinguish:

| basis | meaning | trough test |
|---|---|---|
| `islanded-outage` | sized from a measured islanded load over a bounded outage — the intended path | pack **at window close** (outage onset) |
| `legacy-pct` | no usable islanded-load measurement; the flat percentage-of-pool band stands in | whole-house **forward trough** (harsher) |
| `disabled` | the owner set the cushion to zero — the plan stops sizing for an outage entirely | pack **at window close** |

**v1.125.0 re-scoped the cushion** from a whole-house band to `outageHours × islandedLoadKw × safetyFactor / dischargeEff`. Since v1.201.0 the Cores' own standby over those hours is added.

- **The error behind it:** The original sim ran the *whole house* off battery, but the SHP2 carries only the backup circuits. `panel_load` and `runway_recent_load_watts` differ by roughly 3×.
- **Live:** 4 h × 4.37 kW × 1.25 / 0.94 ≈ **23.2 kWh**.

**v1.133.0 made a deliberate zero mean zero.**

- **Before v1.133.0:** The guard had folded `outageHours <= 0` into the same branch as *"no measurement available"*. Setting the option to 0 therefore silently returned the legacy flat band. The legacy basis also switches to the harsher whole-house trough, so **asking for no cushion made the requirement larger**.
- **Zero and malformed values:** An exact `0` is now honoured on the `disabled` basis. It is checked *first*, so a missing load reading cannot resurrect the legacy band underneath a deliberate zero. Negative, `NaN` and `Infinity` still fall back. A malformed value is not a decision, and the fallback direction is more cushion, never less.

**A disabled cushion announces itself** in the rationale: *"the N% reserve floor alone — the outage cushion is DISABLED, so nothing is held back for an outage."* Without that, a night with no outage margin reads as one whose floor-plus-cushion was comfortably covered. A standard that was *lowered* would be reported as one that was *met*.

Under `disabled`, `cushionShortfall` **changes meaning**. It fires only when the pack cannot hold the reserve floor *itself*, which is a stronger, rarer signal. Anything treating that flag as a proxy for outage readiness needs to know the standard moved. Since v1.229.0 a zero also drops the daytime charge's condition that the night needs no outage backup (item 5 of the open decisions).

### 3.4 The write setpoint is not the deliverable

`setpointSocPct` is the pack level at window close whose post-window trough holds floor + cushion. It is derived from the **requirement** and deliberately **not** from the deliverable lift. Deriving it from the lift would hand the device a contention-derated arrival as an instruction. That would cap the charge there even on a night the car never plugs in. This field exists to prevent that model-induced under-buy.

The setpoint is stated on the trough itself rather than through a window walk. It is a property of the post-window trajectory alone and must not inherit the charge model's caps.

★ **The setpoint is the arm test of its leg (v1.196.0).** "Holds floor + cushion" means the test the leg arms on.

- **On the overnight leg** with an `islanded-outage` or `disabled` cushion, that test is the pack **at the window close** against reserve + cushion. The pack is tested there because the outage energy already lives in the line.
- **Setpoint on that leg**
  - The setpoint is that same test: the line, rounded up to a whole percent. The actuator writes a whole percent, and a write under the line is not the line.
  - Since v1.203.0 the setpoint is one point more on `islanded-outage`, within the 50% maximum. The reason is that the panel holds a pool it charged up at one point under the reserve.
  - In cost mode the setpoint is the cost target where that is higher. It is the target, never the derated arrival.
- **Until v1.196.0**
  - The overnight leg's setpoint was solved on the whole-house P10 PV / P90 load walk from the close to the next recharge, against the same line. That asked for a day of whole-house drain, with the outage cushion on top of it.
  - On this plant that walk falls under the line from any start. Every charge night therefore asked ~73–100% and wrote the 50% maximum, and a cost ceiling under 50% bought past itself.
  - The plan itself was sized on the line: 31.1% on a 16% floor with 4 h × 2.62 kW × 1.25 islanded.
- **The whole-house walk** remains the setpoint where it is the arm test: on the `legacy-pct` band and on the outage backup leg. On a mid-day leg it is the term R of T_mid, the reserve written at that leg's window open.

★ **What is announced is what is written.**

- **Before v1.187.22**
  - Until v1.133.1 the rationale printed `setpointSocPct` un-clamped. A live plan announced *"the reserve is set to 100%"*, in the 21:30 notification **and the spoken broadcast**, while the panel was being told 50.
  - The sentence then named three quantities for what each is. They were what the device is **told**, what the requirement **asked for** when the envelope truncated it, and what the window is expected to **reach**.
- ★ **Amended (v1.187.22):** The reserve sentence names the written reserve and the ask only. Every spoken or pushed line states the level the write drives the pool to and the energy it is expected to draw. The islanded worst-case buy and arrival appear once, in a labelled sizing sentence (reference chapter 15 part 1, "What is stated").

### 3.5 The three holds

A night that does not buy holds for one of three reasons, and they mean different things:

1. **No shortfall:** The projected trough already clears floor + cushion. In `resilience` mode this hold returns early. Since v1.174.0 `cost` mode reads the objective first and holds only if the cost target is not worth a buy (§3.1).
2. **A genuinely small need:** The deliverable covers the requirement but falls under
   `ARB_MIN_BUY_KWH`.
3. **A window that cannot serve:** The deliverable falls *short* of the requirement.

`holdIsStarved` discriminates (2) from (3) by comparing requirement against deliverable, both converted to the meter side. `!meetable` short-circuits to starved. That case carries a placeholder requirement, which would otherwise compare as comfortably covered.

The discriminator is deliberately **not** `bindingCap`. `poolHeadroom` labels both a starved window *and* a nearly-full pack, which are opposite situations. A first implementation keyed the wording off it, and the mutation harness caught the error.

Before v1.132.0 all three holds printed one string. It reported `buyKwh`, the *deliverable*, labelled "the projected shortfall." On 2026-09-04 a one-hour Friday window produced a ~0 kWh deliverable against a whole-pool requirement. The ledger filed it as *"no meaningful charge"*, the exact opposite of what happened, and it read as routine for a day.

---

## 4. The actuator (`nightChargeActuator.ts`) — as built

`decideActuation(state, nowMs, opts)` is a pure decision core with every clock injected. The integrator executes its decisions through the audited write helper. It persists every transition to a restart-surviving state file (atomic write, in-memory mirror).

### 4.1 Arm

The evening job announces the plan by notification and audible broadcast. The announcement gives the level the write drives the pool to, its expected draw and a cancel deadline. The expected draw is given since v1.187.22; the worst-case buy is never pushed.

- **Conditions to arm**
  - The armed state persists only after an announcement channel confirms delivery.
  - Arming is refused while a prior night's write is unresolved.
  - Since v1.189.0 arming is also refused while that write's restore has not read back and the panel still reads the raise or nothing.
- **Wording of the deadline**
  - Since v1.187.0 the write moment, and so the cancel deadline, is the window open (`APPLY_LEAD_MS = 0`).
  - Deadline phrasing is **day-qualified beyond 24 h**, e.g. "on Monday at 12:00 AM". Weekend tariff semantics routinely resolve a Saturday-evening plan's window to Monday 00:00, and a bare clock time would read as tonight.

**Sat + Sun share one window** (both resolve to Mon 00:00–05:00), so an earlier evening's never-applied arm being replaced is normal. **Friday does not share** — it has its own one-hour window. A comment claiming otherwise was corrected in v1.132.0.

### 4.2 Apply, and lost-confirmation adoption

The attempt is a **write-ahead intent**: the state file records the attempt and its pre-write baseline *before* the device call. One write raises `backupReserveSoc` to `clampReserveTarget(setpointSocPct)`, audit-logged with a retry cooldown.

- **Apply guards:** Every apply guard fails closed. Each of the following produces no write:
  - advisory mode;
  - a cancelled night;
  - red host vitals (the add-on's own process struggling, not an alert condition);
  - an incoherent SoC read;
  - an unknown or out-of-range current reserve;
  - a missed window;
  - the on-peak guard: no raise from an hour before the on-peak start (v1.189.0);
  - a grid the panel reads as lost at that moment (v1.228.0);
  - a target at or below the current reserve.

**Adoption:** An attempted write can report failure and still have landed. It is proven applied when the live reserve later reads back *exactly* the attempted target, and that reading differs from the attempt-time baseline. Then the confirmation was lost, not the write.

The equality is strict. Any other reading means that either the write truly failed or something else moved the floor. The actuator never guesses a revert target from it.

### 4.3 Readback verification — on both legs

★ **A cloud ACK is not an actuation.** On 2026-08-16 an ACK'd write never reached the SHP2, and nothing compared the device's reserve to the target. The night ran its drawdown on a floor the ledger said was raised.

v1.79.0 added readback verification to the apply leg: strict equality against the device-side reading. It is measured from the latest attempt, so each retry earns a fresh window. It is paused while the reading is null.

**v1.131.0 added the same to the revert leg**, which had kept the original bug. The revert branch is gated on `revertedAtMs == null`, so stamping it on the cloud ACK also stopped the actuator looking at the panel at all. A restore the SHP2 accepted-then-ignored would leave the reserve pinned at the raised target, while the ledger recorded a clean, completed night.

That is the *expensive* end state. The panel holds the raised value as its floor and buys grid at on-peak. It does not discharge the pack that the plan had just paid overnight rates to fill.

Both legs now: verify → retry (capped) → escalate once.

- **Restore not taken:** Since v1.228.0 a restore that the panel goes on not taking is sent again beyond that, every quarter of an hour for up to a day from the close.
- **Reserve moved by someone else**
  - On the revert leg, a reading that is **neither** the restore target nor the raised target is treated as the owner moving their own floor. The actuator falls through rather than overwriting it.
  - Since v1.189.0 the foreign-reserve rule applies once the write has read back. If the same value that is neither target, inside the envelope, is read twice at least 5 minutes apart, the night settles as someone else's.
  - Then nothing more is written to the reserve, a riding force-charge switches OFF, and an info push says what the reserve reads.

### 4.4 Revert

The prior value restores at the window close, or an hour before the on-peak start if that is sooner (the on-peak guard, v1.189.0). On a post-apply cancel it restores immediately.

- **Lag after the close:** `REVERT_LAG_MS = 0` since v1.187.0; before, it was 5 min (`LEGACY_REVERT_LAG_MS`).
- **Order:** Force-charge's OFF runs first, on the same tick.

- **Independent of the mode:** The restore runs even if the owner flips back to advisory mid-night or, since v1.227.0, switches night charging off. The actuator refuses an invalid restore value.
- **Escalation**
  - After `REVERT_ESCALATE_AFTER = 3` consecutive **cloud-rejected** writes the actuator annunciates a critical once and keeps retrying.
  - The exception is `restoreTaken` (v1.227.0): the panel reads the restored value in an answer it sent after the first of those writes. Then the restore is over.
  - The readback-failure path (§4.3) escalates separately. The floor/runway/SoC alarm spine is fully independent throughout.

**Revert settling.** The projection keeps reporting the raised reserve for ~20–60 s after the ACK. `isRevertSettling` holds the arbitrage posture true through a 5-minute grace window. The readback verdict deliberately cannot be reached inside that same window.

Without the grace window the alert engine sees `arbitrageRaised = false` against a still-raised reserve and classifies a normal pool as a floor breach. This was observed live as a false "[Medium] Backup at reserve" push, followed by its own resolve ~40 s later.

**The revert deadline (v1.189.0).** A panel whose readback goes dark at the close gives neither escalation its evidence.

- **When it pages:** While a write may still hold the reserve, a critical page has two stages. It is a push, and speech outside the broadcast quiet hours.
  - The first stage is 30 minutes after the window close, or 30 minutes before on-peak if that is sooner. The second is the on-peak start.
  - At each stage the page goes only when the panel then reads the raise or no valid reserve.
  - Each stage is decided once, and none is paged after its on-peak period.
- **Until the restore reads back:** The morning summary says "restored" only once the restore reads back. Until then, while the panel still reads the raise, the on-peak money detectors measure against the prior floor and the next night does not arm.

### 4.5 Grid-loss abort

With the grid gone the buy cannot happen, and a raised reserve only manufactures a false AT-RESERVE-FLOOR posture on top of a real outage.

- **Grid lost:** `gridPresent === false` restores the true floor immediately.
- **Grid unknown:** `gridPresent === null` never aborts. It falls back to the normal schedule, because absence of a signal must not itself trigger an actuation. An abort that has begun goes on while the grid reads unknown (v1.225.0).
- **Before the raise:** Since v1.228.0 no raise is sent into a grid the panel reads as lost at that moment either. A grid that returns inside the apply window still gets its charge.

---

## 5. The ledger (`night_charge_ledger`, `recorder.ts`)

The ledger is two dedicated, **never-pruned** tables, created alongside `lifetime_totals`. The `samples` prune never references them (retention `RECORDER_RETENTION_DAYS`, default 30 days, 7–3,650). The original analysis behind that decision stands. A gate reading a 30-day-truncated ledger as "N consecutive clean nights" could green-light writes on a record that only *looks* complete.

There is one row per `plan_date`, the site date (America/Phoenix on the reference plant). Its columns form the four groups below. v1.189.0 adds the charge-cycle and mid-day-shadow columns (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).

- **PLAN** (frozen the evening before): `algo_version`, `objective`, `rationale`, `confidence_tier`, `target_soc_pct`, `buy_kwh`, `required_extra_kwh`, `reserve_floor_pct`, `cushion_pct/_kwh`, `binding_cap`, the P10/P50/P90 bands, `min_proj_soc_pct`, `tariff_snapshot`, window bounds, `cushion_shortfall`.
- **OUTCOME** (null until the night completes): `actual_pv/load/window_import/onpeak_import_kwh`, `actual_min_soc_pct`, `plan_traj_floor_breached`, `cushion_breached`, `actuated`, `actuation_applied_at_ms`, `delivered_kwh`, `grid_home_coverage_frac`, `scored`, `score_notes`.
- **SCORE**: `pv_err_frac`, `load_err_frac`, `buy_err_kwh` (signed, + = over-bought), `soc_min_err_pct`, and the cost/savings columns.
- **DISPOSITION** (v1.132.0, null on earlier rows):
  - **`arm_disposition`** says why an armed night never became an actuation. `actuated` alone is over-loaded: `NULL` covers at least five dispositions. These are: superseded by a later plan, held below the minimum buy, no window resolved, advisory mode, and apply guards refused.
  - The 2026-08-29 row sat at `actuated = NULL` with `buy_kwh = 36` and read like a failed 36 kWh buy. It was a routine Sat/Sun shared-window supersede, recorded in a log line and nowhere in the ledger.
  - **`cost_ceiling_basis`** makes cost mode auditable. `objective` records the *configured* mode plus buy/no-buy, and `costModeTargetKwh` floors at the resilience answer. A row labelled `cost_arbitrage` can therefore carry **zero** cost-mode contribution. Before, the value of `cost_ceiling_basis` was computed and thrown away.

**Scoring is completion-gated** (v1.39.0). A night is outcome-captured only after its full scored span elapses, paired to the plan's own frozen charge window. The pre-v1.39.0 scorer fired mid-window and froze truncated actuals, permanently starving the gate.

A row with no stored window is unscoreable. v1.132.0 distinguishes the two reasons:

- a *pre-v1.39.0* row, which is a data-vintage problem;
- a current-version row that simply **had no cheap window to resolve that night**, which is normal on a tariff day that offers none.

**`delivered_kwh` measures storage, not value.**

- **The night of 2026-08-31**
  - On 2026-08-31 the write applied, and 16.54 kWh was imported over the window at full measurement coverage. `delivered_kwh` was **0**: the import served the house rather than charging the pack (pack minimum 48%).
  - This was neither a failed actuation nor a measurement gap. The energy was bought at 13.1 ¢ and consumed; it simply was not *stored*. `actual_grid_to_battery_kwh` is a declared column that is never written, so the exact split of that night cannot be recovered.
- ★ **Superseded basis (v1.187.3):** That figure was window import minus the concurrent house load. `delivered_kwh` is now the energy into the home Cores on the panel's source channels over the hold (`delivered_basis = 'source-charge'`). This measures the stored part directly. Earlier rows are kept as recorded and are never de-bias samples.

---

## 6. Surfaces

All surfaces read one holder. There is one HA namespace, `night_charge_*`, and one status endpoint. Since v1.189.0 `midday_charge_*` stands beside that namespace for the mid-day cycle computed in shadow. Its Midday-Charge Recommended is off; since v1.228.0 it is on for a daytime charge the evening armed.

- **HA entities** come from `nightChargeStateFields` with a 12 h staleness guard. `charge_tonight` is strictly `false` on null/incomplete/stale, and numeric fields are null unless fresh. They are wired into **both** `mqttDiscovery.buildState()` and `/api/ha-state`.
- **MQTT availability/LWT + `expire_after`** (Invariant I12): `charge_tonight` publishes to a *retained* topic, so without an availability topic a dead advisor's retained `ON` would be served by the broker forever.
- **The ~21:30 notification** is a direct `sendNotification`, severity `info`, one updating card. It has three shapes: charge, hold, insufficient-basis. Sending the third makes the *absence* explicit, so the operator never wonders whether the job died.
- **Owner automation contract:** An automation must ask for all of these together:
  - the trigger, `charge_tonight ON`;
  - **AND** readiness, but only where the add-on raises the reserve itself. The gate counts those nights, so in an install that only advises, readiness never turns on;
  - **AND** availability online;
  - **AND** the window sensors, which it must honour.
- **Never gate on `charge_tonight` alone.** Publishing the window is what stops an automation reading it as "charge NOW."
- **Web:** `NightChargeCard` is on the Strategy panel, titled "Night-charge plan" since v1.191.0.
- **Console:** The design's TUI `TONIGHT'S PLAN` block is not on any console screen. The console (SSH since v1.190.0) shows no night-charge plan. Only its freshness gate (`nightChargePlanIfFresh`, `console/dataProvider.ts`) remains, under test.
- **`GET /api/night-charge/status`** is read-only, needs no auth, and exposes the plan, the actuation record, readiness and the last 7 ledger days. `reserveFloorPercent` is sourced from the same field the floor alarm defends, never a divergent copy. While a charge holds the reserve raised it reads the raised value, and the runway measures against the owner's reserve (v1.115.0).

---

## 7. Write-readiness gate (v2)

Evidence is scored **actuated** nights.

- **Graduation to auto:** Graduation to `auto` requires all of these:
  - ≥ 21 scored actuated nights;
  - under-buy ≤ 10%;
  - delivery bias in [0, 5] kWh;
  - band coverage in [78, 92]% over ≥ 14 verdict nights;
  - zero engine-fault strikes.
- **Amendment, v1.187.10:** The delivery bias is named "sizing bias". Since algo v3 (v1.105.0) the criterion is the mean `buy_err_kwh`, the planner's P50 PV/load forecast miss in kWh. Delivered energy is not part of it.
- **Engine-fault strikes:** A strike requires two things: the plan *claimed hold* (`cushionShortfall` falsy) **and** there was a trajectory or realized breach. A disclosed shortfall is physics, not fault. Strikes live in a rolling 45-day window and clear after 14 consecutive strike-free nights.

★★ **The gate cannot open on current inputs, and says so itself:**

As of 2026-09-06:

> *"under-buy rate UNREACHABLE, not merely thin — all 11 of 11 actuated night(s) disclosed a cushion shortfall and are therefore exempt from the sizing judgement. The cushion requirement is not satisfiable on this plant (the worst-case day drains more than the pool holds), so the flag is a constant and more nights will not change this."*

**Accruing more nights will not graduate `auto`.** `cushion_shortfall` reads 1 on every ledger row in the sample. This is a policy decision — re-scope the cushion — not a data-accrual wait.

**The general rule stands:** Any zero in `readiness.metrics` whose companion `*Measurable` field is also zero is an inability to count, not an absence. On 2026-09-11 `strikesMeasurable` went 0 → 1, so `activeStrikes: 0` became a real zero (`PERFORMANCE.md` §3). `underBuyMeasurable` was still 0 on that day.

**v1.186.0** removed a further blocker. The gate judged every cost-mode night against a whole-house projection kept only for disclosure. It counted each as an engine fault and read BLOCKED, so `auto` ran as supervised every night. Plans now record the trough and line they were sized against, and the gate reads LEARNING.

The v1 gate this replaced failed for a structural reason worth preserving. Its evidence base, clean-islanded-baseline nights, is **unreachable on a grid-tied home**. The SHP2 carries the house on grid at the reserve floor and imports every night, which froze `scoredDays` at 0. A gate whose criterion cannot be met is indistinguishable from one that is merely strict: both read as "not ready yet."

---

## 8. Safety invariants — as-built status

| | Invariant | Status |
|---|---|---|
| **I1** | ~~Never write `backupReserveSoc`; only `CHARGE_TIME_TASK`~~ | **SUPERSEDED** 2026-07-31. See §1.3 — the objections are answered by mechanism |
| **I2** | Size from worst case (P10 PV / P90 load / `p90SessionKwh`); under-buy is a **safety** miss | Binding |
| **I3** | `targetSoc` ≤ ceiling AND ≤ `fullKwh − P90 morning PV headroom`; buy capped by feasibility and headroom | Binding on the cost target, on the P50 surplus since v1.168.0. The resilience requirement may exceed that headroom. The clip is then accepted, and disclosed as `overBuy` on the `resilience` objective. The `[10,50]` write envelope applies as well (§1.2) |
| **I4** | Write precondition requires grid present; any outage signal → hard NO-WRITE | Binding, and the grid-loss **abort** (§4.5) extends it mid-window. Since v1.228.0 the reserve raise itself is held on a grid read as lost, but not on one that reads unknown. The force-charge ON needs the grid read as present |
| **I5** | SHP2 offline / stale telemetry → advisory null, NO-WRITE | Binding at the write. Since v1.174.0 an evening whose panel reading stays stale is planned from 22:30 on the last reading there is, and the plan says so |
| **I6** | Forecast collapse / climatology-only / low coverage → null + NO-WRITE | Binding. The basis gate is `bandCoverageFrac ≥ BASIS_MIN_BAND_COVERAGE = 0.78` (`nightChargeAdvisor.ts`). It was **CLOSED on the live plant** at 0.72 as of 2026-09-11 (see the note of that day at the top). `basisBlockedBy` (v1.148.0) names which of the four conditions failed. **Amended (v1.203.0, v1.204.0):** in a write mode a refused solar basis is planned without the Cores' band, and that plan writes. Otherwise null + NO-WRITE stands |
| **I7** | EV clamped at `EV_MAX_LOAD_W`; sized from de-duplicated load | Binding |
| **I8** | 16:00–19:00 M-F (the tariff's on-peak period) is an absolute blackout for any import-inducing action | Binding, and since v1.189.0 enforced by the on-peak guard. No raise or force-charge ON is sent from an hour before the on-peak start. The restore and the OFF fall due by then (§4.4) |
| **I9** | Idempotency: one plan row per local date; restart-persistent latch | Binding |
| **I10** | Time-sensitive delivery at ~21:30, never the 06:00 digest queue | Binding |
| **I11** | SoC coherence guard before sizing; else null | Binding |
| **I12** | MQTT availability/LWT + `expire_after` so a dead advisor's retained `ON` is not trusted | Binding |
| **I13** | Readiness fails closed to LEARNING; prior-`algo_version` rows excluded | Binding |

---

## 9. Known-inert and unreachable — the honest register

Listed so a quiet reading is not mistaken for a healthy one. Every entry here was found by measuring the live system, not by reading the code.

- **~~`ARB_COST_MAX_SOC_PCT` is not deliverable above 50~~ — RESOLVED v1.165.0.** The reserve write still caps at 50 (device-confirmed 2026-09-16), but force-charge now delivers a cost ceiling above 50 (§1.2). The measured ~15 kW charge rate retired the ~60% charge-power estimate.
- **Cost mode is rate-blind** (§3.1). It fills further; it does not optimise against the rate table.
- **~~The cost question is never asked on a comfortable night~~ — RESOLVED v1.174.0** (§3.1): cost mode is asked before the no-shortfall hold.
- **The readiness gate cannot open** (§7). Under-buy is structurally unmeasurable while
  `cushion_shortfall` is pinned.
- **~~`activeStrikes: 0` means "cannot count"~~** — resolved 2026-09-11 (`strikesMeasurable` 1). The caution stands for `underBuyMeasurable`.
- **`actual_grid_to_battery_kwh`** is declared and never written. A `delivered_kwh` of 0 on the pre-v1.187.3 basis therefore cannot be decomposed. Since v1.187.3 `delivered_kwh` measures the energy into the Cores (§5).
- **~~No force-charge path~~ — RESOLVED v1.165.0.** `setChannelForceCharge` is called with `on: true` by `nightForceCharge.ts`.
- **The tariff has no expiry check** — a rate change would be silently stale.

---

## 10. Open decisions

**The owner's:**

1. **Call APS about the Friday 23:00 → Saturday 05:00 boundary** (§2.1). It is one phone call, and the difference between a one-hour and a six-hour Friday. Its value is unmeasured until the ledger holds Monday rows on the governed on-peak basis (v1.187.0). The earlier ~$312/yr estimate was withdrawn.
2. **Re-scope the cushion**, which is the only thing that can open the readiness gate (§7).
   - **Decided 2026-09-06:** The protected floor becomes **10% total**, with the outage cushion **disabled**. This accepts roughly 5 hours of planned outage margin to free ~23 kWh of arbitrage band.
   - **State on 2026-09-06:** The engine can now express this (§3.3). The settings were not yet applied, deliberately, pending the rate-aware objective below.
3. ~~Whether to probe `backupReserveSoc` above 50~~ — **settled 2026-09-16 (v1.164.0)**. A write of 90 settled at 50 on the panel, so the `[10, 50]` bound is the device's own (`RESERVE_WRITE_MAX_PCT`). The path above 50 is force-charge (v1.165.0, §1.2).

**Not yet built:**

4. **Make cost mode genuinely rate-optimising** (§3.1) — requested 2026-09-06.
   - **The marginal test** is whether a bought kWh displaces something dearer than the 15.02 ¢ it delivers at. That is on-peak (+26.6 ¢) or off-peak (+1.98 ¢). Morning PV is free, and therefore a **negative** margin.
   - **Expected gain:** On 2027-01-02 the ledger held 77 scored nights with a measured on-peak import. On 70 of them it was 0. The other seven, from 2026-08-03 to 2026-09-28, add up to 66 kWh. The honest expectation is therefore that a rate-aware objective buys little more than resilience on this plant until the Friday-window question (§2.1) is settled.
   - ★ **Qualified (v1.187.0):** The correction of the on-peak import column in §3.1 applies to these figures too. The pre-v1.187.0 **plan-day anchor** never measured the on-peak each plan governed, so its zeros are not evidence that governed on-peak import was zero.
5. **The mid-day switch.** Since v1.189.0 the winter weekday cycle is computed beside the live overnight cycle and recorded in the ledger's `shadow_*` columns. Nothing of this shadow is armed, written, pushed or spoken.
   - **Its parts:** the cost buy in the 10:00–15:00 super off-peak window, an outage backup in the overnight window before it, and a morning refresh that can lower or cancel but never raise.
   - **Daytime leg since v1.228.0**
     - **v1.228.0 built the switch for one leg** (`ARB_COST_WINDOW`, default off; reference chapter 15 part 6, "The daytime charge in place of tonight's"). The daytime charge runs in place of tonight's on evenings that need no outage backup.
     - With `ARB_OUTAGE_CUSHION_HOURS` at `0` the need for an outage backup is not asked. The cost charge then waits for the daytime window on every evening whose other conditions hold (v1.229.0).
   - **Still open:** the backup leg in the night before the daytime charge, and the morning refresh.
