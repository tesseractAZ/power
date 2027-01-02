# System Performance Record (living document)

> [!NOTE]
> A record of the reference plant: every measurement here comes from the reference deployment,
> one grid-tied home in Arizona with its own Cores, array, loads and tariff. It shows how the
> engines perform there, not figures another home should expect.

This document is the runtime-evidence companion to the [engineering reference](reference/README.md): where the engine reference specifies what the system does, this records **how it is doing** — measured event rates, realized forecast accuracy, learning-gate progress, and fleet health, taken from the production deployment's own durable ledgers. Each section carries its own as-of stamp; numbers are not projections and are never carried forward past that stamp. All figures are measured on a **single production deployment** (one SHP2, three wired Delta Pro Ultra Cores of five packs each, two bench spares) and generalize only as an existence proof, not a distribution. Timestamps are America/Phoenix (MST, UTC−7, no DST). Where a metric has no data yet, this document says so and states when accrual began — null over fabrication, the same rule the engines themselves follow.

Evidence sources: the cleared-alert ledger (`/api/alerts/history`, cap `CLEARED_LOG_MAX = 1500`), the night-charge ledger (`night_charge_ledger` via `/api/night-charge/status`, which mirrors **every** ledger column), the write-readiness gate (`readiness.metrics` on the same route), the probabilistic-band diagnostics (`/api/forecast/probabilistic`), the confirmed-defect register (`/api/defective-packs`), the pack routes (`/api/degradation`, `/api/pack-risk`), the recorder, the add-on's own log, and the live snapshot. §1–§3 data-as-of: **2027-01-01 16:15 MST**, measured against the deployment running **v1.230.0** (`ref 7e20411`, verified live on `/api/version`). §4 and §4a hold the last readings there are, of 2026-10-15; §4b to §4f and §7 carry their own stamps. The 2026-10-15 figures that §1–§3 replace are not carried forward; where an earlier number is shown it is labelled with its date, for trend only.

**Revision of 2027-01-01 (v1.230.0).** Every live read was read-only (GET requests). ★ **The five Cores have been offline per the EcoFlow cloud since 2026-10-15 01:55 and their own readings end there; of the battery system only the Smart Home Panel 2 reports.** What rests on a Core's own readings has no figure newer than 2026-10-15, and each section says where that applies. Re-measured, with the window each covers:

- **§1** — the cleared-alert ledger at its 1,500-row cap, from 2026-10-15 17:56 to the fetch (77.93 days); plain info only from 2026-12-21 09:46. Also the outcome labels and the broadcast status.
- **§2** — the load forecast (73 nights) and the day-ahead solar on the panel's readings (27 nights) from the night-charge ledger, plan dates 2026-10-15 → 12-29; the readiness metrics; and the forecast, skill and backtest routes, which hold no scored day.
- **§3** — the night-charge ledger (164 rows, plan dates 2026-07-17 → 12-31, 78 of them new to this record), the readiness route, the daytime preview and the first live daytime charge.
- **§5** — the review cycles and releases of 2026-10-18 → 2027-01-01. **§6** — every item, against the code of v1.230.1 and the data above; an item without a note of 2027-01-01 stands as written.

Not re-measured: the add-on's log, Home Assistant's history and the recorder were not read, so the spoken events, the resolve pushes and the morning digest have no newer figure; §4 and §4a for want of readings; §4b to §4f and §7.

The revision notes of 2026-10-15 to 2026-12-04, and §1, §2 and §3 as measured on 2026-10-15, moved unedited to [`history/performance-record-3.md`](history/performance-record-3.md) to keep this record under its size limit. A row of §5 or an item of §6 dated 2026-10-15 or earlier that points to §1, §2 or §3 means those sections as they stand there.

---

## 1. Alarm engine — audible-event discipline

The design goal (reference [chapter 8](reference/08-1-alerts.md#8-alerts-anomaly-detection-incidents--learning-loop) and [chapter 10](reference/10-audible-broadcast.md#10-audible-broadcast-chimes--text-to-speech)) is a steep annunciation pyramid: a wide base of visible-but-silent conditions, a narrow band of push notifications, and audible broadcast reserved for standing critical conditions — at most one voice alarm per escalation. The cleared-alert ledger measures whether that holds, and since v1.187.1 each row also records whether its rise was pushed.

**★ The rate is low because a source is silent, not because the plant is quieter.** From 2026-10-15 17:56 to the fetch (77.93 days) the ledger holds **193 rises of warning or critical, 2.48 a day**, against 17.3 a day over the 19.91 days before, as read then. No row of a family that reads a Core — cell spread, pack imbalance, peer outliers, learned MPPT temperature, `ems-volt` — has cleared since: those conditions are unmeasured, not absent. Of what remains, 174 of the 193 are of the category Connectivity: the panel's feed, the open gap of the silent Cores, the host and the speakers.

**What the capped ledger holds.** 1,500 rows: 1,223 warning, 160 critical and 117 info (100 plain, 17 `ems-volt`), cleared 2026-07-12 05:36 → 2027-01-01 14:03. From 2026-10-15 17:56 on it is complete for criticals, and by the eviction rules for warnings too: the tiers that leave early hold the rows of bench units older than 30 days and the auto-tuned peer families, and both come from Cores that have sent nothing. Plain info is complete only from 2026-12-21 09:46, where its reserve of 100 begins (8.9 a day). As before, a row is one rise that stood ≥ `DEBOUNCE_MS` = 60 s and then cleared, keyed on `clearedAt`; shorter flaps are additional, and so are the alerts that still stood at the fetch: 1 critical (an error code that a battery unit reports), 1 warning and 12 info.

Warnings and criticals, unless stated:

| Metric | Trailing 7 days (12-25 → 01-01) | Since 2026-10-15 17:56 (77.93 days) | 2026-10-15 reading (7 days) |
|---|---|---|---|
| Alert rises cleared through the ledger | **18** (2.6/day): 12 warning, 6 critical | **193** (2.5/day): 128 warning, 65 critical | 83 (11.9/day): 73 warning, 10 critical |
| Info rows | **71** (10.1/day) | 100 held, from 12-21 | 119 |
| Unique alert subjects (`alert.id`) | **8** | 23 | 42 |
| Learned/anomaly-source share | **0** | 8 (4%), all `storm` | 4 (5%) |
| Median standing duration | **7.0 min** (p90 72 h) | 10.0 min (p90 24 h) | 21.0 min (p90 1.70 h) |
| Short clears (≤ 10 min) | **12** (67%) | 98 (51%) | 28 (34%) |
| By category | Connectivity 18 | Connectivity 174 · SHP2 11 · Grid 8 | Battery 57 · Connectivity 25 · Grid 1 |
| Fire pushes (`pushed`) | **7** (1.0/day) | 62 (0.80/day) | 36 in 13.94 days (2.58/day) |

The long p90 is the gap record of a silent Core, which stands for one to three days. The week before (12-18 → 12-25) held 11 rises: 10 warning, 1 critical.

**By family since 2026-10-15:**

| Family | Rises | Fire pushes | Reading |
|---|---|---|---|
| `msg-rate-floor`, all on the SHP2 | 64 warning | 2 | median 10 min |
| `telemetry-blind`, "Alarm system is blind — no telemetry" | 60 critical | 2 | median 2.0 min, p90 2.3 min; three stood longer than 10 min: 51 min (11-17 21:13), 34 min (12-18 02:44, not pushed) and 53 min (01-01 11:17). 19 of the 60 rose between 04:00 and 04:59 |
| `system-outage-device` | 24 warning | 24 | the open gap of four Cores, listed six times |
| `shp2-below-reserve` | 8 warning, 2 critical | 9 | |
| `storm` | 6 warning, 2 critical | 8 | watches and warnings of the weather service |
| The host, the speakers and the add-on itself | 19 warning, 1 critical | 17 | `system-audible-degraded` 7, `host-pressure-warn` 6, `host-pressure-crit` 1 and six more |
| `stale`, `offline`, `circuit-overload` | 7 warning | 0 | |

**By week.** In the 11 full weeks from 2026-10-15 17:56: 40, 15, 18, 35, 20, 18, 8, 2, 3, 15 and 13 rises, of which `telemetry-blind` 10, 7, 7, 12, 7, 4, 3, 0, 1, 3 and 3; then 6 rises, 3 of them blind, in the last 22 hours. The short blind alarms have been rarer since mid-November; no cause is attributed here.

**Pushes.** 62 fire pushes, 0.80 a day, every one a warning or a critical, and 24 of them about the silent Cores. As before, the field leaves out the resolve pushes, the morning digest and the night-charge notices, which the add-on's log covers.

★ **Since v1.230.0 a silent Core's gap is an advisory** in a home with a panel (`coreFeedIsAdvisory`): the 24 rows above would be info rows now, shown and not pushed. The same release repeats a fault of the equipment until somebody acknowledges it. The fetch came hours after it was installed, so neither change is measured here.

**Broadcast path** at the fetch: `enabled`, 2 Music Assistant targets and 1 SIP target (`targetCount` 3; 2 on 2026-10-15), `audibleReachable: true`, usable 2 of 2, not degraded, storm suppressions 0, quiet hours 23:00–05:00 with critical break-through off.

**Outcome telemetry exists; a false-positive rate does not.** `/api/alerts/outcomes/stats` holds 64 labelled outcomes across 13 families (52 across 11 on 2026-10-15), every one an acknowledgement and none a dismissal, and publishes precision `null` for every family; the last label is from 2026-11-09. Its precision, `(ack+failed)/(ack+failed+dismiss)`, is **response telemetry, not a measured false-positive rate**: unacknowledged alerts are unlabelled and `resolved` is excluded as ambiguous.

---

## 2. Forecast accuracy

The day-ahead PV forecast wraps its deterministic P50 in a self-calibrating P10/P90 band (formulas in reference chapter 3, [6. Probabilistic P10/P90 SoC band](reference/03-solar-forecast.md#6-probabilistic-p10p90-soc-band-computeprobabilisticforecast)).

**★ The Cores' own solar model has no score while the Cores are silent.** Its calibration, the skill scorer and the hourly backtest compare against the Cores' solar channel (`pv_total`), which has no fresh sample after 2026-10-15 01:55. What the routes read at the fetch, beside the last reading:

| Figure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| `calScoredDays` (`/api/forecast/probabilistic`) | **0** | 30 |
| `bandSigmaCal` | 1 — basis `uncalibrated` (the calibration never engaged) | 0.41 — basis `shrunk` |
| `realizedDailyErrHalfFrac` / `bandRealizedCoveragePct` | null / null | 0.257 / 83 |
| PV hindcast skill, 30 days (`/api/forecast-skill`) | null, no day held | MAE 6.18 kWh / 13.5%, `biasFactor` 1.07, `forecastDayR2` 0.65 |
| Hourly backtest (`/api/backtest/forecast`) | no score: it publishes n 168 with RMSE, MAE, bias and r² 0 (§6) | r² 0.567, MAE 791 Wh/h on 151 clean hours |

**What can be measured: the load, and the solar on the panel's own readings.** The night-charge ledger grades each plan against the 24 hours after it. The load is the panel's measurement. The solar of a plan has come from the panel's per-slot readings since v1.204.0 (§4f), first on 11-10. Forecast-tier nights:

| Day-ahead error | 2026-10-15 → 12-29 | 2026-10-15 reading |
|---|---|---|
| Solar, MAE / bias | **0.067** / −0.031 (27 nights) | 0.089 / +0.005 (49 nights, the Cores' meter) |
| Solar, nights inside the band | **26 of 27** | 46 of 49 |
| Load, MAE / bias | **0.236** / −0.130 (73 nights) | 0.220 / −0.173 (51 nights) |
| Load, nights inside the band | **51 of 73** (70%) | 31 of 51 (61%) |

★ The solar row compares the panel with itself: the forecast is fitted on the panel's readings and graded on the same meter. It says how well a day was foretold (|error| median 0.05, 80th percentile 0.09), not whether the meter is right; the 7-day energy balance checks that (§4f), and the readiness gate keeps these nights apart (§3).

**★ The load over-forecast is smaller and still there.**

| Plan month | Nights | Load P50 → actual (kWh/24 h) | Mean error | Inside the band |
|---|---|---|---|---|
| 10-15 → 10-31 | 17 | 59.2 → 47.2 | −0.18 | 13 |
| November | 30 | 46.0 → 37.5 | −0.16 | 19 |
| December, to 12-29 | 26 | 37.8 → 34.4 | −0.06 | 19 |

Load came in under its P50 on 58 of the 73 nights; of the 22 nights outside the band, 18 fell below P10 and 4 above P90. The band's factor is **1.37** (1.35 on 2026-10-15) = 1 + the 80th-percentile |error| over 115 ledger rows, applied as P10 = P50/1.37 and P90 = P50 × 1.37. It admits errors from −0.27 to +0.37, and 74 of its own 115 errors (64%) fall inside it.

**Component accuracy from the readiness gate** (`readiness.metrics`, the 124 algo-v3 forecast-tier nights with a load verdict, plan dates 08-23 → 12-29):

| Metric | 2027-01-01 | 2026-10-15 | Reading |
|---|---|---|---|
| `pvMae` / `pvBias` | 0.089 / +0.005 | the same | **Frozen.** The newest solar verdict in it is of 10-13; the 38 since are set aside (`pvVerdictsSetAside` 39, with that of 09-27). |
| `pvBandCoverage` | 0.939 (46/49) | the same | Frozen, above the gate's 92% ceiling. |
| `loadMae` / `loadBias` | **0.230** / **−0.147** | 0.220 / −0.173 | Still toward over-forecast. |
| `loadBandCoverage` | **0.661** (82/124) | 0.608 (31/51) | Still below the 78% floor. |
| `bandCoveragePct` (joint; informational) | 61.2 | 61.2 | Frozen, over the 49 nights with a solar verdict. |

**The advisor's basis gate reads the panel's band now.** With no scored day of the Cores' own, a plan asks the same `BASIS_MIN_BAND_COVERAGE = 0.78` of a band calibrated on the panel's readings, on 23 to 29 scored days since 11-10 (26 at the end of December). Coverage refused three evenings: 12-15 (74%), 12-16 (70%) and 12-17 (77.8%). §3 lists what else was refused.

How the calibrator works at its limits — it can narrow a band and never widen one, and a `bandSigmaCal` of 1 has five meanings — and how it closed the basis gate on 2026-09-11 is in §2 of [`history/performance-record-3.md`](history/performance-record-3.md).

---

## 3. Night-charge advisor

**State at the fetch (2027-01-01 16:15).** Objective cost, posture `auto`, reserve floor 16%. The write-readiness gate is `BLOCKED`, so `auto` runs as supervised: a charge is announced with a Cancel before it is written. Nothing above the floor is held for an outage since the plan of 2026-12-29 (`ARB_OUTAGE_CUSHION_HOURS` 0), and the evening before a day with a 10:00–15:00 super off-peak window leaves the charge to that window (`ARB_COST_WINDOW`, v1.228.0 and v1.229.0).

**Ledger rows 2026-10-15 → 12-31** (78 rows, all `algo_version=3`): 38 `cost_arbitrage`, 5 `resilience_cushion`, 35 `none`. 36 are actuated, 33 for cost and 3 for the cushion:

| Plan month | Actuated | Superseded | `none` |
|---|---|---|---|
| 10-15 → 10-31 | 1 | 0 | 16 |
| November | 16 | 3 | 11 |
| December | 19 | 4 | 8 |

The superseded rows are Saturday plans, replaced on Sunday for the same Monday window. The 35 `none` rows:

- **24 in a row, 10-16 → 11-08: no solar basis.** The Cores' readings had ended, no calibration day could be scored and every plan was refused. v1.203.0 (a plan on the outage cushion alone) armed again on 11-09, v1.204.0 (solar from the panel's readings) on 11-10.
- **6 with the panel's basis refused:** by the 7-day energy balance on 11-16, 12-01 and 12-02 (1.041, 1.059, 1.061), by band coverage on 12-15, 12-16 and 12-17 (§2). The cushion-only plan that stood in had nothing to buy on five of them and 0.46 kWh on the sixth. On 11-17, 12-11 and 12-13 the basis was refused as well, and the plan without solar did charge; it also stood in on the superseded plans of 12-05 and 12-12.
- **2 Friday holds** (11-20, 11-27) and **3 holiday evenings** with no cheap window ahead (12-24, 12-25, 12-31).

The binding cap of the 36 actuated nights is `requirement` on 30, `evContention` on 4 and `chargePower` on 2; the ceiling basis is `pv-headroom` on 30, `max-soc` on 2, `pv-curtail` on 1 and none on the 3 cushion nights. The outage cushion was 8.1–10.7 kWh on the plans of 11-09 → 12-28, against 12–26 kWh before, and is 0 on the two since.

**★ Delivery meets the expected buy and stays under the worst case.** Since v1.187.22 a plan carries both figures: the islanded worst case its target is sized on, and the buy it expects. On the 33 cost charges since 2026-10-15 (one of them the daytime charge below), all on the source-charge basis:

| Measure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| Delivered ÷ expected, median | **0.967** (mean 0.858, IQR 0.67–1.07) | — (the first such plan was 10-14) |
| Delivered ÷ worst case, median | **0.750** (mean 0.692, IQR 0.56–0.86, range 0–1.22) | 0.590 (8 nights) |
| Delivered − expected | median −0.43 kWh; \|difference\| median 2.62, 80th percentile 4.97; range −11.90 → +4.08 kWh | — |
| Sums of the 33 | expected 799.0, worst case 1,002.1, delivered 755.8, window import 880.6 kWh | — |
| Pool at the close against the target (32) | within 1 point on 21, lower on 6, higher on 5 | — |
| Window opens above the islanded start, median | **2.7 points** (36 nights, IQR 1.6–13.7) | 14.0 points (22 nights) |

The learner's statistic is 0.693 over 30 nights, floored to 1 (`buyDebiasFactor` 1, basis `measured`).

- **Actuation integrity.** The reserve was raised and set back on all 36 nights. Force-charge ran on 31, from 11-10 on, and every OFF was verified: 25 at the target, 6 at the window close. Since v1.209.0 the ledger also holds the fate of the ON: of 23 nights every slot was verified on 20, six of them after a second order, and one slot never was on 12-04, 12-23 and 12-30.
- **On-peak import is 0 kWh on 49 of the 50 governed rows** since 2026-10-15 (`onpeak_basis = 'governed'`) and 0.22 kWh on the other, the on-peak of 12-18.
- **Cost.** `realized_cost_cents` on the 36 nights runs 0–889.91 ¢ (median 254.9 ¢), $118.15 together. It is energy only, from window open to close + 16 h, and not a bill. The counterfactual and savings columns are NULL, by design.
- **Whole-home grid coverage** (`grid_home_coverage_frac`) reads 0.90–1.0 on all 75 captured rows with a charge window, below 0.95 on four.

**★ The first live daytime charge (plan of 2026-12-29, window 12-30 10:00–15:00).** Target 90%, worst case 30.18 kWh, expected 12.73 kWh. The pool opened the window at 60%, against 58.9% expected. The reserve was raised at 10:00:48. Force-charge came on at 13:59:48 on three slots (verified 14:00:48, no second order) and went off at the target at 14:38:48 (verified 14:39:48). The reserve was set back at 15:00:48 with the pool at 90%. Delivered 8.56 kWh; window import 12.16 kWh at 8.2 ¢, 99.7 ¢; on-peak import 0. Solar and load both ended inside their bands. The plan stood on the panel's solar readings, so the readiness gate keeps the night apart (`actuatedNightsMidday` 0).

**The daytime preview before it.** The shadow wrote a row on 75 evenings from 10-18 on, 49 of them before a day with a super off-peak window. Until v1.210.0 it had no solar basis while the Cores were silent. Of the 22 such evenings from 11-26 to 12-29 it would have charged on 16, the last of which ran live, and had no plan on 6, for a refused basis. Over the 16: level 90%, worst case 21.3–48.7 kWh (median 29.6), expected 11.5–42.2 kWh (median 15.9), and a grid import under the held reserve of 0 on 15 and 3.71 kWh on one.

**Write-readiness (gate v2, as of 2027-01-01 16:15): `BLOCKED` (HARD), `writeReady = false`.**

| Criterion | 2027-01-01 | 2026-10-15 | Required |
|---|---|---|---|
| Scored actuated nights | **35** (`effectiveN` 37.36) | the same | ≥ 21 |
| Under-buy rate | **12.5%** — 2 of 16 measurable nights (19 excluded); `underBuyMeasurable` 1 | the same | ≤ 0.10 |
| Sizing bias (`buyBiasKwh`) | **+16.17 kWh** | the same | [0, 5] kWh |
| Band coverage | PV 93.9% over 49 nights, load **66.1%** over 124 | PV 93.9% over 49, load 60.8% over 51 | each marginal in [78%, 92%] over ≥ 14 |
| Engine-fault strikes | `activeStrikes` 0, `strikesMeasurable` 1, none set aside | 0, 1 (5 trajectory strikes set aside) | 0 |

- **★ The evidence that blocks it is frozen.** A night planned on the panel's readings, or captured on them, is kept out of the actuated pool and with it out of the under-buy rate, the sizing bias and the PV figures (`panelApart`, v1.204.0); its solar is forecast and graded on the same meter (§2). That is 41 nights so far (`panelApartNights`). The two under-buys are still those of 10-01 and 10-08. The rate reaches the cap at 2 of 20, and the four nights that takes must be measured by the Cores themselves.
- **What the nights kept apart show.** 24 of them are actuated and scored. Their sizing bias is +1.6 kWh (median +2.3, standard deviation 12.5), inside [0, 5], and 9 of them fall below −0.5 kWh. `panelBasisUnderBuyNights` reads 10, with one night that was not actuated. It is a diagnostic and decides nothing. §6 says why the two criteria cannot pass together at that spread.
- **Behind the block** the sizing bias and both band marginals would still hold the gate at `LEARNING`, as on 2026-10-15.
- Recomputed offline from the ledger with the shipped `computeNightChargeReadiness`, every figure equals the live one.

---

## 4. Fleet health summary

★ **2027-01-01: there is no newer reading.** No pack has been read since about 2026-10-14 23:50. `/api/degradation` holds no pack, and an empty `/api/defective-packs` now means that none is read, not that none is defective. The figures below are the last ones. The night-charge plan takes the pool at 84.68 of 92.16 kWh: 0.9188 of nameplate, basis `min-known`, the lowest of the Cores' last measured ratios. What the panel itself reads of each battery has its own alarms (§6).

Measured 2026-10-15 17:57–18:02 MST. All five Cores had been offline per the EcoFlow cloud since 01:55 that morning (§6), so the pack routes report each Core's last live reading, from about 10-14 23:50; state of health, full-charge capacity and cycle counts move slowly enough for that reading to stand. 24 packs are tracked: 15 home (Cores 1, 2 and 5, five each) and 9 bench (Core 3 ×5, Core 4 ×4).

**The confirmed defective pack has left the fleet, and the registry is empty.** On 2026-09-11 `/api/defective-packs` held one confirmed pack. The 2026-08-20 physical swap had moved it from Core 3 to Core 4 and the fault followed it — SoC pinned at 1% against a sibling median of 86%, 1 W against 350 W, cell 31 at −115 mV — which was the discriminating evidence that the chassis was clean and the pack defective. The vendor's diagnosis named two pack-side causes, a short circuit or a voltage-sampling module fault (error 533, which titles as "Inverter error" although the 5xx family is battery/BMS). The pack was pulled for warranty on 2026-09-20 and Core 4 renumbered its remaining four packs as slots 1–4 (CHANGELOG 1.172.0). A confirmation retires after 48 h of absence (`DEFECTIVE_PACK_ABSENT_RETIRE_MS`), and the registry was empty on 2026-10-11 and again on 2026-10-15. Core 4 is an off-panel bench unit, so the home pool is unchanged: 15 packs on Cores 1, 2 and 5, 92.16 kWh nameplate.

**Full-charge capacity against nameplate.** Two capacity figures exist and they measure different things. The pool capacity the panel reports (`backupFullCapWh`, 92,160 Wh) is the sum of its three sources' `fullCap`, 30,720 Wh each = five packs × 6,144 Wh: the nameplate sum, which does not move with pack health. Each pack's battery-management system reports a measured full-charge capacity (`fullCapMah` against `designCapMah` 60,000 mAh), and the home packs' figure is what `/api/runway` now uses (§4a):

| Home pool, 15 packs | 2026-09-11 12:00 (recorder) | 2026-10-15 |
|---|---|---|
| Full-charge / design | 0.9809 = 882,791 mAh ≈ 90.40 kWh | **0.9440** = 849,556 mAh ≈ **86.99 kWh** |
| Per pack | 95.45–99.80%, median 98.27% | 90.78–98.60%, median 94.19%, mean 94.40% |

kWh at the 102.4 V nominal. By Core on 2026-10-15: Core 1 92.87–94.94% (138–182 cycles), Core 2 90.78–92.64% (143–179 cycles), Core 5 96.27–98.60% (47–59 cycles); pack temperatures 28.4–33.1 °C. Bench: Core 3 91.53–100% (29–33 cycles), Core 4 98.43–98.62%.

**★ The −3.7 points came in three synchronized BMS recalibrations, not a slope.** On 2026-09-18 11:38–12:23, 12 packs on all three home Cores stepped down at once; on 09-29 15:32–15:43, the packs of Cores 1 and 5; on 09-30 13:55–13:58, the packs of Core 2, by 3.4 to 6.0 points each. Nothing has moved since 09-30. These steps are the 0.981 / 0.970 / 0.959 / 0.944 capacity regimes of the §4a table. A BMS full-charge figure re-calibrates in steps like these, so each reading is a dated level, not a point on a trend.

**Degradation engine.** 1 of 24 packs is `projecting`: Core 1 pack 4, fading 9.97 ± 0.23 %/yr (r² 0.82 over 105 days), which reaches the 80% end of life in about 1.4 years (2028-03). The other 23 are `learning`; Core 2 pack 1 has a 13.32 %/yr fit at r² 0.27 and is not projected. Both fits run across the recalibration steps above. Peer outliers: 0.

**Pack risk** (`heuristic-v1`): all 24 packs are tier `low`. Home scores run 2–10 (median 2); the highest are Core 2 pack 1 (10) and Core 1 pack 4 (8), both driven by the fade fit. Three factors — peer fade, internal resistance and coulombic efficiency — have no data on any of the 24 packs and together carry 0.55 of the weight; internal resistance is `learning` on every Core. A pack's score does not equal the sum of its weighted factors (Core 1 pack 4's add to 21 and it scores 8); that is not investigated here.

**Cell-spread norms across the wired fleet are not re-measured.** The July figure (3–6 mV at-rest spread on healthy packs) is **not carried forward** — it is stated here only as the prior reading, and this document's rule is that unrefreshed numbers do not become current by repetition.

---

## 4a. Runway replay backtest (measured 2026-10-11, v1.187.19; live check 2026-10-15)

Moved unedited to [`history/performance-record-2.md`](history/performance-record-2.md) on
2026-11-09, to keep this record under its size limit: the runway's hours against the pool's actual
discharge on 30 clean spans, and a live check on three nights (10-12 → 10-14) in which the model
gave 56.96 kWh against 57.74 measured (0.986), every night inside the ±3 % backtest gate.
★ *2027-01-01: not run again. The method needs each Core's own PV and AC input and the packs' summed
charge, which end on 2026-10-15.*

---

## 4b. Runtime cost of the analytics path (measured 2026-09-11)

Moved unedited to [`history/performance-record-1.md`](history/performance-record-1.md) on
2026-10-26, to keep this record under its size limit: the first end-to-end latency measurement of
the analytics worker on the live host. One report, `/api/equipment-health`, held the single-threaded
worker for 9,007 ms per 10-min recompute (a head-of-line block, not a threading problem: load 0.22,
98.8% idle), and v1.151.0 brought it to 96 ms.

---

## 4c. Runtime latency on the live host (measured 2026-10-13 → 10-15)

Taken from the add-on's own log lines on the reference deployment (a 4-core Raspberry Pi,
Home Assistant OS, Node 22.22.2 with SQLite 3.48.0 in the add-on image). The source is the
Supervisor's add-on log, which spans containers: **2026-10-13 18:06:09 → 10-15 17:52:59 MST
(47.8 h, the journal's retention)**, across three processes — one already running at the start,
v1.187.23 from 10-14 05:22 and v1.188.0 from 10-14 20:32. (`docker logs` returns only the
current container; for it the two feeds match line for line.) Probes were sent at 17:56–18:08 on
10-15, one request in flight at a time.

**★ A regime break inside the window.** At 10-15 01:54:59, when a 122-minute name-resolution
outage (23:53 → 01:54) ended, the EcoFlow cloud's device list marked the SHP2 and all five Cores
offline. The SHP2 came back at 04:16:49 through its MQTT status topic and streamed from then on;
the Cores stayed off to the end of the window. `refreshAll` polls only the devices the list
reports online, so after the break a poll no longer fetches the Cores. Recorder intake, 165–290
samples a minute before the break, read 121–176 a minute in the 30-minute summaries from 02:08
to 04:34 and a steady 125–126 from the 05:04 summary on (one 144, at 10:38). Poll figures after
the break are reported separately and are not comparable.

**Boots** (two in the window):

| Measure | 10-14 05:22 (v1.187.23) | 10-14 20:32 (v1.188.0) |
|---|---|---|
| API gap, shutdown → listening | 8,596 ms | 8,639 ms |
| Start script → server listening | 3.18 s | 3.35 s |
| — of which tsx start-up and imports | 2,485 ms | 2,485 ms |
| Recorder boot phases, total (seed) | 32 ms (24 ms) | 32 ms (24 ms) |
| `ANALYZE` at boot | 0 ms | 0 ms |
| First alarm evaluation (first poll settled) | 674 ms | 735 ms |
| SoC-ladder gate opened | 523 ms, 12 ticks withheld | 546 ms, 11 ticks withheld |
| Alert set settled, after the first poll | 199 s | 199 s |
| Analytics report timeouts in the first 40 min | 0 | 0 |

- The recorder figures fall in the fast group of the 2026-10-11 reading, which put seven of ten
  boots (v1.187.3 → v1.187.14) at 31–42 ms with a seed of 23–36 ms and the other three at
  134–164 ms; what made those three slower is still not established. Before v1.163.0 the boot
  `ANALYZE` alone took **9,725–12,374 ms** (about 99.7% of `createRecorder`); `PRAGMA optimize`
  still plans none.
- The first evaluation is inside the 2026-10-11 range of 558–819 ms. Before v1.186.0 the first
  full alarm pass waited on four analytics reports and took **63–105 s** (CHANGELOG 1.186.0).
- The 199 s is a design floor, not compute: the alert set is trusted after a 180-s boot debounce
  from the first poll, plus at most one 20-s evaluation tick.
- ★ **The analytics alerts do not merge within 2.5 s.** The 2026-10-11 reading said they did;
  2.5 s is the per-pass wait budget. On the 05:22 boot the four analytics alert feeds first
  delivered 22.4–29.9 s after the server started listening. The 20:32 boot logged no
  first-delivery line for any feed, although it logged their cold reads and a set settled on a
  hydrated store, and the code logs a first delivery after a cold read; per-feed delivery cannot be
  read from that boot, and why the lines are missing is not established.

**The analytics worker is cold after a start.** Measured 2026-09-04: a `selfConsumption` report
requested at +0 s and +15 s resolved with no usable load figure and without an error; at +75 s
it returned 4.35 kW. On the 2026-10-11 boot four reports timed out at +30 s and were retried
once. A boot-time consumer of an analytics report must retry and check the field it needs; a
`try/catch` sees nothing wrong. In this window there was one report timeout in 47.8 h —
`report:degradation` at 10-15 03:33:59, 2 min 21 s after the nightly backup window (03:30:32 →
03:31:38, 66 s); the proximity is timing only, and no cause is established. For trend: until
v1.171.0 the hourly charge-curve scan pinned the worker for **16–20 s every hour** (CHANGELOG
1.171.0).

**REST poll duration** — one poll of every listed-online device per 60 s (`POLL_INTERVAL_MS`),
and, at debug log level, one summary per 30 successful polls (`poll duration over last 30
poll(s): p50 … p95 … max …`):

| Part (MST) | Summaries (polls) | p50 range (median) | p95 range (median) | Worst single poll |
|---|---|---|---|---|
| Cores online, 10-13 18:06 → 10-14 23:31 | 59 (1,770) | 438–789 ms (**632 ms**) | 484–2,139 ms (**842 ms**) | 3,440 ms |
| — the process before the 05:22 restart | 23 (690) | 603–789 ms (638 ms) | 700–2,139 ms (877 ms) | 3,440 ms |
| — v1.187.23 | 30 (900) | 438–682 ms (616.5 ms) | 484–1,715 ms (799 ms) | 2,146 ms |
| — v1.188.0 | 6 (180) | 635–691 ms (659 ms) | 744–1,087 ms (899 ms) | 1,562 ms |
| Cores offline, 10-15 02:03 → 17:34 (not comparable) | 32 (960) | 415–688 ms (566 ms) | 635–1,680 ms (812.5 ms) | 6,132 ms |
| *2026-10-11 reading, normal regime* | *51 (1,530)* | *568–912 ms (629 ms)* | *639–1,655 ms (886 ms)* | *3,137 ms* |
| *2026-10-11 reading, elevated (one v1.187.13 process, 10-10)* | *18 (540)* | *792–1,523 ms (1,064 ms)* | *1,325–2,086 ms (1,773 ms)* | *2,202 ms* |

The medians are unchanged from the 2026-10-11 normal regime, and there is **no elevated regime**
this time: no summary in 47.8 h had a p50 above 789 ms, across three processes. Three summaries
went past the earlier p95 range (2,139, 1,715 and 1,680 ms). The worst poll, 6,132 ms at 06:21 on
10-15, is the only "poll slow" line in the window, and a "clock sample rejected (rtt-inflated)"
line 0.4 s before it places the delay in the cloud round-trip. The cause of the 10-10 elevated
regime remains unestablished.

**Poll failures: 123.** 122 fall in 23:53 → 01:54 (118 name-resolution failures, 4 connect
timeouts) and one at 02:21; polls recovered in 609 and 1,369 ms. A failed poll never enters a
summary, so the summary logged at 02:03 covers 152 minutes.

**Slow requests** (`slow request`, over 1 s): **50 lines in 4 bursts, every one a dashboard load.**

| Burst (MST) | Requests | Range | Slowest |
|---|---|---|---|
| 10-13 21:31 | 13 | 1,474–8,540 ms | `/api/confidence` 8,540 ms |
| 10-14 18:53 | 6 | 1,562–1,908 ms | `/api/history` 1,908 ms |
| 10-14 19:11–19:13 | 25 | 1,694–6,606 ms | `/api/internal-resistance` 6,606 ms |
| 10-14 19:23 | 6 | 1,755–2,110 ms | `/api/confidence` 2,110 ms |

By endpoint, `/api/history` 24 and `/api/confidence` 6. Requests in a burst finish within
14–16 ms of each other: `/api/history` is served on the same single analytics worker as the
report builds, so this is the head-of-line block of §4b. During one dashboard session the
process handled about 73 requests a minute. The v1.188.0 process logged no slow line, which shows
only that no dashboard load was seen. Probed one request at a time at 18:01–18:03, 19 endpoints
including a one-hour `/api/history` answered in **9.5–19.7 ms** (median 12.7; two calls each,
equal, so every cache was warm) and `/api/summary/today` in 48.5 / 50.8 ms.

**Documentation tab and Changelog dialog** (10 GETs each through the Supervisor, 17:56): the
documentation is 28,151 B, served in 2.84 / 3.46 / 6.12 ms (min / median / max), and the
changelog 23,302 B, in 3.39 / 3.47 / 4.03 ms; both are byte-identical to `DOCS.md` and
`CHANGELOG.md` at 111247f. A same-moment control on the same Supervisor served 580,588 B in
5.9 ms and files up to 32 KB in 2.5–2.9 ms. Serving was therefore never the cost the two cuts
removed. v1.188.0 took the documentation from 1,171,496 B at the deployed v1.187.23 to 28,151 B
(41.6×); the changelog cut was v1.187.22's, 329,715 → 20,909 B (15.8×), and v1.188.0 grew it
from 21,747 to 23,302 B. By the control's slope (about 2.5 ms plus 5.5 µs per KB) the old
documentation would serve in about 9 ms and the old changelog in about 4 ms, so what the cuts
removed was on the browser's side, rendering the whole file on every open, which is not measured
here.

**Resources** (one moment, 18:05–18:08): container CPU median 0.43% of a core (max 6.42%, 12
samples); host 95.7% idle, load average 0.25–0.86 on 4 cores, 4,015 of 7,952 MB used. The server
process is 291 MiB resident (peak 1.09 GiB since the 20:32 start, time unknown); `docker stats`
reports 1.63–1.85 GiB for the container, most of it SQLite page cache (285 MB anonymous against
2.13 GB file cache). For trend, §4b (2026-09-11): load 0.22, 98.8% idle, 3.7 GB used.

★ *2026-10-22 (§4d): this process started before the Cores went dark; one started while they
were dark held its worker at about 37% of a core until v1.191.2.*

**Database size.** The live database is 3,350,618,112 B (write-ahead log 7.6 MB, about 18.9
million samples; samples retention 1,825 days). The `/share` snapshot published by
`VACUUM INTO` is 2,475,077,632 B and dated 2026-09-27: 14 days old at the 2026-10-11 boot and 18
days old on 10-15. A 1,917,849,600-B `analyze-probe.db` dated 2026-09-12 sits beside it; if
`/share` is in the Home Assistant backups, it adds 1.92 GB to each. (§4b's 1.72 GB is a
September copy.)

---

## 4d. The day forecast rebuilt on every read while every Core was dark (measured 2026-10-22 → 10-23)

The reference Pi (§4c) ran **v1.191.1** from 14:23 MST on 10-22, with all five Cores listed offline
by the EcoFlow cloud since 10-15 01:55. Read-only: per-thread CPU time (`docker top` every 30 s,
16:44:54 → 16:54:54), GETs one at a time (16:49:51 → 16:51:41), and the add-on log.

- Analytics worker: **36.7% of a core** (220 s in 600 s; the main thread 2 s). §4c's 0.43% came
  from a process started before the Cores went dark: projections survive a cloud-offline
  transition, so it kept its cached forecast.
- `/api/forecast`, `/api/forecast-skill`, `/api/confidence`, `/api/runway`: **1.60–1.62 s** each;
  `/api/ha-state` 3.03 and 3.64 s; reads that need no forecast queued behind a rebuild for up to
  2.97 s.
- **84** `slow request` lines in 2 h 29 min (§4c: 50 in 47.8 h): a dashboard load at the start (23,
  up to 5.2 s), then the dashboard's and Home Assistant's reads, `/api/ha-state` up to 5.2 s.

**Cause.** `computeDayForecastUncached` cached only with a projected Core (`dpus.length > 0`).
Projections live in memory and a Core the cloud lists offline is never polled, so a process started
with every Core dark had none, although its forecast was complete (the panel's load and each
connected Core's own recorded PV). Every forecast-dependent report paid a rebuild, about 13 a minute
from the alarm monitor, MQTT, the runway ticks and the self-warm, and the caches keyed on its
`generatedAt` never hit. Not a regression: v1.188.1 to v1.191.1 replay at 10.6–11.1% alike.

**Replay**: the real worker and client on an APFS clone of the `/share` snapshot (data to 10-18
19:01 MST), the live device snapshot moved to that clock, the production schedule, a 300-s window;
Apple M5, Node 26.0.0, where a rebuild takes 0.48 s against the Pi's 1.6 s. The control projects
the panel's Cores.

| Replay | v1.191.1, dark | v1.191.2, dark | Control, before → after |
|---|---|---|---|
| Worker CPU | **10.63%** | **0.46%** | 0.15% → 0.15% |
| `forecastAlerts` feed, mean / max (budget 2.5 s) | 943 / **1,496 ms** | 13 / 186 ms | 14 / 186 → 14 / 185 ms |
| Slowest MQTT report, mean / max | 1,489 / 1,776 ms | 107 / 150 ms | 12 / 102 → 12 / 103 ms |
| Eight forecast-dependent reports, one warm pass | **3,960 ms** | 40 ms | 38 → 38 ms |
| One forecast build, warm | 480–486 ms | 267–273 ms | cached |

v1.191.2 also caches on the projected house panel and rebuilds when the re-added dark Cores change
or a Core's first reading turns pending; each dark Core's PV is read once per build.
Built at a frozen instant, the dark and control forecasts are byte-identical to v1.191.1's.

**The Pi after the update** (v1.191.2 from 21:25 MST on 10-22, every Core still dark; read-only as above):

- Analytics worker: **1.80% of a core** (21 min 50 s of CPU in 20 h 12 min, to 17:37 on 10-23); the
  replay's 0.46% scales to about 1.5% on the Pi.
- `/api/forecast`, `/api/forecast-skill`, `/api/confidence`, `/api/runway`: **10–15 ms**; `/api/ha-state` 17 ms.
- **No** `slow request` line from the start to 17:37 on 10-23, against 84 in 2 h 29 min before.

## 4e. Self-consumption, carbon and tariff while every Core is dark (measured 2026-10-26)

After v1.191.2 (§4d) three reports were still rebuilt on every read with every Core dark, each
about 2.2 times a minute: self-consumption (cached only with a projected Core, v0.15.13; read
again inside carbon), carbon and tariff (cached only with one, as their `basisComplete` says).

**Method.** No live read. Synthetic recorder databases, placeholder serials, read through the
real read-only recorder and the worker's report chokepoint; a frozen clock stepped through 10
min of the production schedule after one uncounted warm pass; Apple M5, Node 26, the Pi about
3.3 times slower (§4d); replay figures are the mean of two runs. `dense11`: 45 days, 7.1 M
samples at 10–30 s, the Cores silent for 11 days; `dense0`: the Cores recorded to the end;
`dark11`: 120 days at the base cadence, silent for 11 days.

| `dense11` / `dense0` / `dark11`, every Core dark | v1.191.2 | v1.191.3 |
|---|---|---|
| One tariff rebuild (median of 21) | 52.6 / 39.7 / 39.2 ms | 33.1 / 32.6 / 20.1 ms |
| One self-consumption rebuild | 19.9 / 41.4 / 11.3 ms | cached |
| Replay, worker ms a minute | **207** / 274 / 143 | **80** / 77 / 49 |
| Replay with self-consumption cached, the tariff unchanged | — | 123 / 92 / 94 |

The control (`dense11`, every Core projected) stays at 9.4 ms a minute. With one Core leaving
and rejoining the source list every 30 s, a projected fleet goes from 767 to 807 ms a minute:
the day forecast already rebuilt on each change (§4d), and self-consumption now does too
(38 ms a minute) where v1.191.2 served the entry from before the change for up to 15 min; the
same flapping on the dark fleet falls from 388 to 295. Self-consumption, carbon and tariff are
byte-identical to v1.191.2's (`darkFleetEnergyIdentity.test.ts`).

**Expected on the Pi**, scaled from `dense11`: 127 ms a minute less is about 0.7% of a Pi core,
so with every Core still dark the worker's 1.80% (§4d) should fall to about 1.1%. Measured
there after the release: 0.73% (4:44 of CPU over 10 h 45 min, 2026-10-27), from 1.6–1.7%.

**Reading a report's own cache before the forecast: declined.** The forecast read is a cache hit
since v1.191.2, 0.45 µs over a bare await (M5); 300 random-phase 2-h runs of the schedule give
4.00 forecast builds per 2 h in either order. Only a variant that serves a skill, band or
multi-day entry scored on a superseded forecast (up to 4,380 s of 7,200 s in that simulation)
saves a recompute, against the v1.186.5 rule.

---

## 4f. The panel-measured solar basis: the 7-day energy balance on the record (measured 2026-11-09; the line's figures again at 1.05 on 2026-11-17; on the refitted night terms 2026-12-02)

**What the check is.** While the house Cores are dark on the vendor cloud, the night plan may take its solar from the house panel's own per-slot reading of each Core's chargers (`src{n}_pv_w`) when a 7-day full-day energy balance passes: per slot, the reading against what the plant's own metered flows account for (the slot's %-energy change on the panel's per-source capacity, AC out and AC in through constants measured per slot and Core against that Core's own solar meter, and standing terms; since v1.211.0 the night terms refitted on the panel's own nights of [E−42, E−15] and the daylight battery energy read at the scale those nights show), with the nights, whose truth is 0, only able to lower the estimate. It is refused above the week's line (strict): 1.05, or 1 + 630 Wh a slot-day ÷ the estimate where that is higher (v1.212.0; 1.04 from v1.204.0 through v1.207.0). This is **agreement with the plant's measured energy balance, not an accuracy**: it bounds a reading from above, and a sustained over-read below its blind band is not caught. Engine: chapter 15 part 5, "The panel-measured solar basis".

**Conditions.** The recorder snapshot published 2026-11-06 18:05 MST, opened read-only; whole days through 11-05 (11-06 is partial; 11-07 → 11-09 are not in it). The specified basis: each slot's capacity the panel's own `fullCap` (nameplate, 30,720 Wh), the constants fitted on the whole days the membership record vouches for (from 2026-08-21), the as-of rule (whole days up to the evening before). The Core-era windows are in sample (the constants were fitted on their days); the dark-era windows are not.

| Measure | Figure |
|---|---|
| Constants, whole days a slot | 51 (slot 1 `c_d` 1.0787 `c_n` 1.0920 `g` 0.9362; slot 2 1.0904, 1.1011, 0.9498; slot 3 1.0586, 1.1412, 0.9300) |
| Core-era windows (in sample) | 45, 0.9900–1.0291; none above 1.05, nor above 1.04 |
| Dark evenings 10-16 → 10-27 | refused: fewer than 7 whole days of readings (0–6, counted from 10-20) |
| Dark evenings 10-28 → 11-07 | pass, 0.9789–1.0205 (0.9882–1.0285 before); none refused; 24–27 usable nights a slot |
| Night residual, evening of 11-01 | −0.95 kWh a night on the refit; −1.65 on the Core fit's night terms |
| Blind band (line ÷ R − 1), evening of 11-01 | 3.5% (3.1–7.3% over the evenings 10-28 → 11-07; 2.9–7.3% before v1.212.0); at 1.04, 2.6% (1.9–6.2%) |
| Planted over-read, every slot (8 starting evenings, 10-27 → 11-03; G6 blind), refused by 11-07 | ×1.03 from none; ×1.05 from 5 (after 5–8 accepted nights); ×1.10 and ×1.25 from 8 (after 2–5 and 1–2). Before v1.212.0: ×1.05 after 5–7, ×1.10 after 2–4. At 1.04: ×1.03 from 1; ×1.05 from 7; ×1.10 and ×1.25 from 8 (after 2–4 and 0–2) |
| Planted over-read on every field day (from 10-20) | ×1.03 refused from 11-03 (11-02 reads 1.0511 on a line of 1.0520; from 11-02 before v1.212.0; 11-01 at 1.04); ×1.05 from 11-01 (10-30 at 1.04); ×1.10 and ×1.25 from the first evening |
| Planted ×1.10 on one slot | refused from none of 8 (3 at 1.04); ×1.25 on slot 1 or 3 from 8 and on slot 2 from 7 (after 2–6; from 8 before v1.212.0) |
| The recorder's extract to 2026-12-02, honest (36 dark evenings 10-28 → 12-02) | none refused; 0.9765–1.0290, the week to 11-30 1.0290 (1.0590 on the Core fit's night terms, which refused 12-01 and 12-02); with the allowance none of 38 to 12-04 |
| The extract, planted on every slot from 12 evenings (10-20 → 11-24), at the 1.05 line alone | refused after ×1.03 5–13, ×1.05 4–8, ×1.08 0–6, ×1.10 0–5 accepted nights; on slot 3 alone ×1.08 5–13, ×1.15 4–7, ×1.25 0–5; with every percent read ×1.03, honest worst week 1.0331 and ×1.05 after 4–9 |
| The energy bridge's check at nameplate capacity (G3; until v1.207.0 the bridge fell to this figure 45 days after a Core's last pack rows, due 2026-11-29 for this outage) | 0 revocations; lowest 0.828 of the bound (slot 3, 11-02), under the 0.85 line for less than its one-hour hold |
| Worker cost, cold / warm / next evening | 0.91 s and 582k rows / 3 ms / 10 ms and 12k rows, on a development machine; the add-on's host is to be measured |

**Availability.** The round-2 critique's resampled shares of refused nights (chapter 15 part 5, "Availability") were measured at the 1.04 line on the Core fit's night terms and are not measured again at 1.05, on the night refit or with the low-solar allowance. Each refusal is v1.203.0's plan (the cushion-only plan, or before a long gap its long-gap fill), and the outage line is the same either way.

**What it writes** (the recorded nights through the real planner and actuator, cost mode, ceiling 90, floor 16, ×0.944, 270 W; `panelPvReplay.test.ts`). The verdict and the selection are this release's, recomputed at 21:30, 22:30 and 00:30; the solar band is round 2's planning band on the panel-measured basis, built by a probe on first-write GHI (the worker's planning layer was not replayed, for want of the record's weather) and held all night: a ±5% band moves each fill by up to about 2 points, except the fills on the 90 ceiling (10-29, and the superseded 10-31), which do not move, and the panel-night sums about 9–11 kWh; the reserve writes (50) and the line do not move with the band from ×0.95 through ×1.4, and at ×1.5 three writes fall (11-01 and 11-02 to 49, 11-04 to none) while the line still does not move. The 12 refused nights arm exactly v1.203.0's writes, decided at 21:30 (v1.213.0). The 9 panel nights (10-28 → 11-05) arm the 50% reserve with a cost force-charge toward 67.7–90%, decided at 21:30, where v1.203.0 armed 29–30% or nothing but on Friday 10-30, 50% toward the long-gap fill to 90; that Friday gets the solar-headroom ceiling, 79.1%, instead, and Saturday 10-31's 90% is superseded by Sunday's 71.7% for the Monday window both share, so it is never written. With Saturday's superseded arm dropped: 314.74 kWh sized and 273.43 kWh expected on the panel nights against 88.02 and 28.82; all 21 nights 508.29 / 360.87 against 307.93 / 123.95. On the planning band alone (the balance's verdict held), a field reading ×1.05 to ×1.25 moves no reserve write and no line; planted on the record itself from 10-20 (the panel's daily total scaled alike), the balance refuses ×1.10 and ×1.25 from the first evening, ×1.05 after 4 accepted nights (2 at the 1.04 line of v1.204.0 to v1.207.0) and ×1.03 after 6 (5 before v1.212.0, 4 at the 1.04 line), and each refused night is v1.203.0's plan: the reserve write 29–30% or none instead of 50 on every night but Friday 10-30, whose fill rises from 79.1 to 90, and, where 11-02 is refused (×1.05 and above), resilience 11-02 30% instead of nothing, with the outage line unmoved. Planted from another recorded evening (each of 10-27 → 11-03), it was accepted on up to 8, 5 and 2 nights (×1.05, ×1.10, ×1.25; 7, 4 and 2 before v1.212.0) before the balance refused it or the replay ended (11-05), and ×1.03 on every night to the replay's end from every start (up to 9); every accepted write was 50 and the line never moved.

---

## 5. Review & audit history

Adversarial multi-agent review is the standing quality gate for this codebase; its cycles and their dispositions are compressed here. Full finding-by-finding detail lives in the CHANGELOG entries (`ecoflow_panel/CHANGELOG.md` + `CHANGELOG-ARCHIVE.md`).

| Date | Scope | Findings confirmed | Resolution |
|---|---|---|---|
| 2026-07-10 | 21-dimension adversarial audit of the live system | 79 raised, **58 survived verification** | v1.3.0–v1.5.x (alarm integrity, engines/physics, TUI display clusters) |
| 2026-07-12 | 30-day ground-truth engine review — 72 agents against the recorder DB + alert telemetry | Findings **F1–F31**; F1 (quiet-hours critical break-through + mobile push) deferred by operator decision — the only finding left open | v1.8.0 → v1.23.0 (remediation completed 2026-07-14) |
| 2026-07-13 | Adversarial review of the v1.12/v1.13 diff | 4 (fabrication, defer-race, stale-push, eviction-bypass) | v1.14.0 |
| 2026-07-15 | Whole-system log + performance + math audit — 24 agents, 11 dimensions | 6 raw → **3 confirmed** (1 alarm-delivery, 2 display honesty) | v1.24.0 |
| 2026-07-15 | Ground-truth accuracy assessment — 25 agents; every predictive engine cross-validated against GHI archive, array physics, energy conservation | System graded **A−**; **1 confirmed defect** — runway sim missing the DC→AC discharge loss, in the optimistic direction | v1.26.0 (+ v1.27.0 dispatch companion) |
| 2026-07-17 | P10/P90 band calibration audit + statistical follow-ups | Calibration found dormant since v1.23.0; 4 deeper statistical findings; 1 review-round defect | v1.30.0 (activation), v1.31.0 (integrity) |
| 2026-07-17 | Cross-model constant re-derivation — 21 agents over the v1.24–v1.27 energy math | Dispatch round-trip constant defective (0.945 → **0.86**, `DISPATCH_ROUND_TRIP_EFFICIENCY`) + 3 companions | v1.32.0 |
| 2026-07-18 | Night-charge pre-merge reviews (per-increment): tariff model ×13 agents, sizing brain ×13, advisory stack ×18 | Tariff: hardening set (ICU-independent DOW, rate-confirm gate); sizing: **2 critical safety-direction** (deep-shortfall under-buy, clamp-erased lift); stack: **9** (4 high, incl. non-atomic EV de-dup, inert readiness gate) | v1.36.0, v1.37.0, v1.38.0 — all fixed pre-ship |
| 2026-07-20 | Post-merge adversarial review of the shipped v1.37.0–v1.38.3 stack, plus a second pass attacking the fix diff itself | **18 confirmed (4 high)** + **10 on the fix diff** = 28 — headline: mid-window outcome capture froze truncated actuals, permanently starving the readiness gate | v1.39.0; live-verification hotfix v1.39.1 (ICU locale fallback) |
| 2026-08-20 | Membership-change defect cluster, prompted by the physical Core 3 → Core 4 pack swap | Cluster confirmed: the app assumed fleet membership never changes | v1.92.0 → v1.100.0, all live. Lesson pinned: an **event-keyed repair is unreachable if you missed the event** — trigger on state. |
| 2026-09-03 | Whole-system audit | **21 findings** | v1.120.0 → v1.123.0, all live and mutation-verified |
| 2026-09-04 → 09-05 | Detailed log audit + remediation | 16 confirmed | v1.124.x (HA-native notifications; push reached **nobody** before this — `persistent_notification` only, no `mobile_app` reference in the repo), v1.125.x (cushion re-scope), v1.129.x, v1.130.0 (restart integrity), v1.131.0 |
| 2026-09-05 | v1.130.0 release post-mortem | **1, process** | The release **silently did not happen**: the merge carried the code and CHANGELOG but not the `config.yaml` bump, and `tag-release.yml` was then paths-filtered on that one file — so no tag, no image, no release, and every workflow green. Guard shipped: `scripts/check-release-pr.py`, verified against the tree that failed. Since 2026-10-11 `tag-release.yml` runs on every push to `main` and fails a `Release vX` merge that changed no version. |
| 2026-09-05 | Five unearned signals | **5 confirmed** | v1.131.0. Each was a detector or status field that **could not report what it claimed**: inverter standby ANDed off against a whole-house gate no occupied house satisfies; the night-charge revert closing on a cloud ACK; the rate-collapse detector never sampling a silent device; the alert-telemetry exemplar pairing one device's title with another's id; a dead push channel reporting no failures. 16/16 mutants. |
| 2026-09-05 | Live verification of v1.131.0 | **1** | v1.131.1/.2. The standby fix was **necessary and not sufficient** — `ac_out` reads 0 on all five Cores because the DPUs feed the house through the SHP2 link, not their own AC output port. Shipped an honest empty state (`blockedReason`) rather than an improvised re-point; the new field then **contradicted the release note that introduced it**, corrected in v1.131.2. |
| 2026-09-06 | Weekend-arbitrage investigation — 171 agents, every claim faced 3 adversarial verifiers | **23 survived, 32 refuted, 25 unresolved** | Refutation rate is the point: more claims died than survived. Confirmed the Friday 0 kWh buy was correct, quantified the weekend gap at **~$25–42/yr** (all weekend hours are off-peak, so the spread is 1.77 c/kWh — not an on-peak displacement problem), and established that a Thursday top-off **cannot** help (68.2 kWh usable band vs ~105 kWh/day draw). Six legibility fixes → v1.132.0, 8/8 mutants. |
| 2026-09-07 | Engine/UI review cycle F1–F12, shipped in two authorised batches | F1–F6 then F7–F12 confirmed | v1.134.0 → v1.144.0. Headline: the Energy page could finally show money; the DB snapshot says how old it is; the discovery table stopped lying about what it published. v1.141.1 was a same-day **correction** — v1.141.0's `object_id` was inert because HA mints the entity id from the *name*, so the rename never reached the twelve circuit sensors. |
| 2026-09-08 | False "EcoFlow data restored" push — root-caused from the log ring | **1 critical attribution defect** | The device went OFFLINE at 15:52:31.591 and the "restored" push fired at 15:52:31.893 — **302 ms later**. `lastUpdated: 0` for that SN proved no quota fetch had ever succeeded: the push was announcing recovery of telemetry that had never arrived. v1.138.0 fixed the attribution (`refreshAll` now returns `{attemptedSns, failedSns}`); v1.139.0 **deleted the doorbell entirely** after the owner settled that error 1006 is product-class, with a build-failing pin so it cannot return. |
| 2026-09-10 | Cloud-shadow investigation — settled statically, then measured | **1 confirmed, mechanism established** | The EcoFlow cloud can serve a **stale shadow**: a 200 OK carrying a byte-identical replay of the previous body. Every freshness gate keyed on "the request succeeded" was therefore disarmed. Settled by reading the mechanism (`setDeviceQuota` replaces wholesale; no cache/ETag; MQTT translation is DPU-only) and then measuring a 12-channel witness vector across 1,558 minutes. v1.142.0 added `contentStaleSinceMs` + the shadow witness; v1.143.0 carried the sticky clocks through the 60-s rebuild. |
| 2026-09-10 | Log audit round 2 — 6 families, adversarial verification | 83 raw → **27 survived**, 22 refuted | v1.145.0–v1.148.0. The refutation rate is again the point. Headline finds: the log ring **is** the incident window (~53 h reach) and one status family was 84% of all push volume; a per-poll success line was 32.5% of log bytes and became a periodic p50/p95/max summary; `basisBlockedBy` now names which basis gate closed. ★ **A claim made earlier in this cycle was falsified**: two releases had been justified by a forensic-reach argument that required `LOG_LEVEL=debug` to be off, and the earlier review notes recorded it as standing. |
| 2026-09-11 | Documentation freshness + GitHub surface audit | **2 doc-correctness defects, 1 engine defect** | v1.149.0. DOCS.md stated the advisor's basis gate as `≥ 0.9` — the identical error `PERFORMANCE.md` had **found and corrected in its own text on 2026-09-06**, while the normative reference it was measured against went untouched for five days. DOCS.md also listed two of `poll_health`'s three reasons. The engine defect is the `bandSigmaCal` five-way ambiguity in §2, found by refreshing a table rather than by reading code. Six README claims had silently rotted; `scripts/check-doc-claims.mjs` now fails CI on any of them. |
| 2026-09-13 → 09-15 | Six-lens log audit — 15 agents, every finding adversarially verified | **4 confirmed** | v1.158.0 fixed three notification defects (headline: a held message-rate collapse on an idle pack still paged after the session had already recovered); the fourth is recorded. |
| 2026-09-17 | Force-charge past the 50% reserve ceiling — 28-agent adversarial review before first run | **4 defects fixed before it ever ran** | v1.165.0. Headline: the first cut stopped re-issuing the OFF after ~18 min, which could have left force-charge on into the 16:00 on-peak; the OFF is now re-issued every 15 min while it reads on, and its escalation is spoken. |
| 2026-09-20 | Log audit | Findings shipped in two releases | v1.171.0 (the hourly pack scan pinned the analytics worker 16–20 s every hour) and v1.171.1 (a prior night's arm could fire against tonight's decision; an EcoFlow "success with no data" wiped every Core's quota and pushed a false all-clear). |
| 2026-09-22 | Dashboard audit | All findings shipped | v1.175.0 → v1.183.0 (e.g. the LIVE pill read green through a cloud outage; "Comfortable" was shown when nothing had been projected). |
| 2026-09-24 | Production log review | Confirmed findings shipped | v1.186.0. Headline: the readiness gate counted every cost-mode night as an engine fault, so `auto` could never act (§3); the first alarm pass after a start waited 63–105 s on analytics (§4c). |
| 2026-10-03 | Production log review | Confirmed findings shipped | v1.187.10: October priced at winter rates (billing-cycle seasons), a cloud "offline" flag held while the Core's data still flows, a frozen panel reading published as unknown, pack end-of-life dated again, the info tier no longer evicted on arrival (§1). |
| 2026-10-10 | Mutation-harness conversion to the parallel runner (PR #509) | **1 lost pin found** | Running every harness again surfaced `mutate-analytics-worker` xi as an equivalent mutant: v1.187.10 had moved the guard it pinned into `publishReadiness`. Re-pointed; 12/12. ★ A release that moves a guard can silently turn its mutant equivalent — rerun the harnesses after one. |
| 2026-10-11 | AppArmor profile review — complain-mode profiling of the running add-on and of an isolated boot | Profile narrowed | v1.187.15: two capabilities instead of ten, socket families limited to those in use, `/etc`, `/package`, `/command` and persistent `/var` subtrees write-locked; pinned by `apparmorProfile.test.ts` and `mutate-v1187-15.mjs`. |
| 2026-10-11 | Documentation and security review — README, SECURITY.md, DOCS.md and `docs/` read against the code | 2 write routes without the write gate, 3 workflow steps on a floating action tag, 1 anchor-checker blind spot; ~375 documentation corrections | v1.187.16: `POST /api/alerts/outcome` and `POST /api/energy-history/backfill` gated, and every write route pinned by `writeRoutesGated.test.ts` (harness `mutate-v1187-16.mjs`); the last three actions pinned to commit SHAs; `check-mutant-anchors.mjs` reads `.txt` targets, so the AppArmor harness's anchors are checked in CI; DOCS.md chapter 12 reassembled from its scattered addenda. |
| 2026-10-11 → 10-12 | Reviews of v1.187.17–v1.187.19: the workflow action pins (four lenses); fleet shape, the worker's boot basis and the release reconciler (three lenses each, the last two re-reviewed); the runway's measured basis (three lenses, then a final review). A skeptic per finding | 62 raw → **50 confirmed**, 12 refuted | v1.187.17–v1.187.19. Both headlines were caught before merge: the boot-basis fix as first written reset the runway's carried recent load, so a reset during a panel-load gap made the runway unavailable and re-armed an active runway alarm; and the reconciler's downgrade check fired only on the push that changed the version, so later pushes stayed green while `main` still offered a downgrade. |
| 2026-10-12 | Production log review, 10-10 18:07 → 10-12 10:10 (three lenses: warnings, boots, Supervisor; a skeptic per finding), two-lens reviews of each fix over two rounds, an integration review of the merged tree, and a same-day follow-up to 19:35 | Log: 10 raw → **7 confirmed** (4 defects, two of them raised by two lenses, and 1 configuration item), 3 refuted. Fixes: **13**, then **3**. Integration: **7** (1 high). Follow-up: **1**, and its release review 1 (low). In all 36 raw → 31 confirmed | v1.187.20: a settings-drift push held for quiet hours was lost to a restart; a 59-s host-load spike during a Home Assistant update was spoken (now a 5-min dwell); the charge-curve cold build overran its 30-s budget at every start; hot backups copied the live WAL database unquiesced. The integration high: the backup journal sized its file by path and then renamed it, which failed the required CodeQL check (`js/file-system-race`) on the release PR — the fix branch had no PR of its own, so CodeQL first saw it there, and it took two rounds. v1.187.21: a learned peer cell-spread warning was spoken at 18:32 for a pack whose own cell-spread warning has been push-only since v1.187.12; it is now pushed, not announced. |
| 2026-10-13 → 10-14 | Production log review, 10-12 19:30 → 10-13 16:50 (a host reboot at 22:02; a night charge armed on its worst-case figure and then cancelled). Fixes A–D, each with a three-lens review and a skeptic per finding; an integration review; a final four-lens review of the merged tree (combined, life-safety, release, and an audit of every spoken and pushed advisory) | 3 defects + 1 requested change. Reviews: 60 raw → **55 confirmed** (a finding raised by two lenses counts twice), 5 refuted | v1.187.22: (A) after the reboot the SoC ladder averaged the one Core of three that had reported (49% against a 52% pool) and spoke a false 50%; it now waits for a hydrated store. (B) Three audible-health probes in 31 s put a push and its "Resolved" 20 s apart; confirmation now spans two probe periods. (C) The announced "Buy ~64.2 kWh" was the islanded worst case the target is sized on (delivered/buy median 0.49 over 7 nights); every spoken, pushed and card line now states only the charge the write makes, and the worst case appears once, labelled as the sizing basis. (D) The Changelog dialog rendered the whole 329,715-B file; it is now kept ≤ 32 KiB. Of the final review's 11 (6 from the advisory audit, 5 on the release), 8 were fixed in v1.187.22 and 3 shipped as v1.187.23. |
| 2026-10-13 → 10-14 | Documentation restructure: planning (12 agents, ending in a completeness critic and a revision), five commits, then a five-lens review (fact-check against the code, loss audit, links and rendering, public register, CI/CodeQL/harness) with a skeptic per finding, one fix round and a recheck | Plan: **16 critic gaps**, all closed in the revision. Review: 15 raw → **13 confirmed** (12 distinct, 4 medium), 2 refuted; the recheck closed all 13 | v1.188.0: the Documentation tab went from the 1,171,496-B manual to a 28,151-B operator guide (§4c); the reference moved to `docs/reference` (656 of 665 sections byte-identical, the rest declared edits) and the release log to a frozen, hash-pinned `docs/history`; `check-docs` D1–D11 runs in CI. Headline: the write-list rule (D11) passed on prose, so writer rows could be deleted with the check green. |
| 2026-10-14 | Live verification of v1.187.23 (deployed 05:22) and log review to 18:13; then the first arm with an expected figure, 21:32 under v1.188.0 | **0 defects** | The SoC ladders withheld 12 ticks and opened 523 ms after start; the alert set settled 199 s after the first poll; no warning or error line, and nothing spoken. At 21:32, after the 20:32 v1.188.0 deploy (whose changes to the night-charge actuator and force-charge files are comments only), the first plan armed with an expected figure — the v1.187.22/.23 feature — logged ≈3.3 kWh expected toward 59.8%, beside an islanded worst case of ≈13 kWh (§3). |
| 2026-10-14 | Design: winter cost charging moved to the tariff's 10:00–15:00 super off-peak window, with overnight kept as an outage-backup leg. 12 agents: 5 code maps, 2 competing designs, 2 judges (safety, operator), synthesis, a completeness critic, revision | **15 critic gaps**, all closed in the revision | No code then; shadow since v1.189.0. The judges split — safety for two separate tracks, operator for one cycle of typed legs — and the synthesis took the typed-leg cycle. It ships in slices that write nothing at mid-day first; the write switch waits for at least 5 winter weekdays of shadow running, a re-entry replay and an attended device test. |
| 2026-10-18 → 10-19 | Held readings of offline Cores; the end of the night-charge write; the LAN console | An offline Core's last values were recorded as fresh samples (§6) | v1.188.1 records only fresh readings and moved the rows already written to `held_samples`; none were deleted. v1.189.0 bounds the write against on-peak, pages a restore that is not confirmed, and starts the daytime charge as a preview that writes nothing. v1.190.0 serves the console over SSH and ends telnet. |
| 2026-10-22 → 10-30 | Any home by options; the cost of rebuilding reports while every Core is offline; lifetime counters | Measured on the live host and by replay (§4d, §4e) | v1.191.0 takes the site clock, the tariff, the array, the devices and the limits from the options; a parity test compares every default with the value before, and each difference is declared. v1.191.2 and v1.191.3 cache the day forecast and self-consumption for a dark fleet. v1.193.0: lifetime energy counters never step down or jump. |
| 2026-10-31 → 11-09 | The planner's physics and the outage line | With the Cores dark every plan was refused for its solar basis, and from 10-16 nothing charged overnight (§3) | Solar surplus counted at the charge efficiency (v1.194.0); the write is the line the plan is sized on (v1.196.0); cushion and walks on the packs' measured capacity, with the Cores' standby (v1.199.0, v1.201.0, v1.202.0); a line above 50% held by force-charge (v1.200.0, 711 mutants); a plan on the cushion alone while the solar basis is refused (v1.203.0, 71 mutants). v1.197.2: AppArmor confines what the add-on reads. |
| 2026-11-10 → 12-06 | The plan's solar from the panel's own readings, admitted by a 7-day energy balance (§4f) | The balance refused the evenings of 11-16, 11-17, 12-01, 12-02 and 12-05 (§3). The panel's feed stalled again on a session 8.3 h old, so the session's age is not the cause | v1.204.0 (123 mutants); the line from 1.04 to 1.05 (v1.207.1); night terms refitted on the panel's own nights (v1.211.0); an allowance for a low-solar week (v1.212.0). The daily session rebuild of v1.210.3 was removed in v1.211.0. |
| 2026-11-20 → 11-23 | A Core out of the backup pool; the fate of the force-charge's ON | From 11-14 23:35 one Core's 30.72 kWh were out of the pool for 44.5 h, and the add-on logged, alerted and recorded nothing. v1.209.0 was read by six independent readers, each finding checked by a second: no wrong write, and no difference from v1.208.0 while no pool alarm stands | v1.208.0 raises an alarm, and a notice at the return (385 mutants). v1.209.0: the force-charge follows the pool, and the ledger records what became of the ON (244, 183 and 143 mutants in three harnesses). |
| 2026-12-10 → 12-16 | The evening notice, the switch-on of the force-charge, Home Assistant's Energy settings, the batteries' energy by source | A failed push cancelled the night's charge; over 21 nights a slot missed the first ON on 10 of the 20 that force-charged; three review rounds of the source counters, each with corrections; three fixes from the log review of 12-15 | v1.213.0 arms on either channel. v1.213.3 was replayed on 20,274 recorded windows, and only the six false jumps of 12-11 are refused. v1.214.0 sends a missed ON again after about 6 minutes. v1.215.0 checks the Energy settings. v1.216.0 to v1.216.7 count the charge from grid and from solar apart. |
| 2026-12-21 → 12-22 | What the panel can say while the Cores are silent | Gaps left by the silent Cores, not review findings | v1.217.0: the panel's card says when its reading is not fresh (158 mutants). v1.218.0: a solar forecast from the panel's readings (144). v1.219.0: a battery temperature alarm from the slot's reading. v1.220.0: the runway counts the panel's solar (104). |
| 2026-12-23 → 12-28 | Alert delivery: changes overnight, restarts, a panel outage, old answers of the cloud | Over 40 random days 37 alerts that rose at a restart were never announced (none since v1.220.2). Each finding was reproduced by a second reader, and two changes were withdrawn after review (v1.220.3) | v1.220.1 to v1.226.0. v1.221.0 carries the charge-level ladder through a panel outage on the Cores' own streams, so not while they are silent: of 1,832 announcements in 6,981 outages put into the plant's record it makes 1,655 during the outage, half within 58 s and 95% within 96 s, where v1.220.3 made none. v1.225.0 was played over 4,342 nights and evenings with old answers. |
| 2026-12-28 → 12-31 | The cost charge in the daytime, and how a charge ends | Switching night charging off left a raised reserve in the panel. Side by side on random nights, 473 of 480 were the same as in v1.226.0 in every write, message and record, and 480 of 500 the same as in v1.227.0 with the new option unset; the notes name what the others differ in | v1.227.0 (147 deliberate faults, each caught). v1.228.0: the cost charge can run in the super off-peak window, off as shipped (242). v1.228.1 and v1.229.1 correct what the card and the evening notice say. v1.229.0 always waits for the lowest rate where no outage margin is set. First live charge on 12-30 (§3). |
| 2026-12-31 → 2027-01-01 | Faults of the equipment, and short drops of the panel's connection | An error code of a battery unit was announced once and then stood for days on a list; a drop of seconds announced every critical of the panel again | v1.229.3 does not announce a short drop. v1.230.0 repeats an equipment fault until it is acknowledged, names a new alarm in its own words, and makes an offline Core an advisory. v1.230.1 shows a fault's true start and reconnects again after 15 minutes while the blind alarm stands. |

The pattern this table exists to preserve: findings are only counted after independent adversarial verification; safety-direction findings (under-buy, optimistic runway, silenced alarms) ship with regression tests pinning the failure; and reviews of fixes have repeatedly found real defects (the 07-20 second pass, the v1.26 in-review catch, the v1.131.1 live check), so post-merge review remains part of the pipeline, not a formality.

**What the 2026-09 cycle added to that pattern.** Three of its findings shared a shape worth naming, because it defeats review: *silence and correctness are indistinguishable from outside*. A release that never ran, a detector that never fired, and a ledger row that filed an impossible night as a quiet one all presented as healthy, and all survived because there was nothing to disagree with. Two of them were caught only by **querying the device after shipping a fix that reviewed as correct**. The countermeasure now in the codebase is to make empty states say which empty they are (`blockedReason`, `arm_disposition`, `cost_ceiling_basis`, `standbyBlockedReason`) rather than rendering blank.

**What the 2026-10 cycle added.** Its most consequential finding was correct code under a wrong label: the night-charge figure announced on 10-12 was computed as designed — the worst case the target is sized on — and was presented as the purchase. The fix changed no sizing value, only what each line states; the final review then audited every spoken and pushed number against the quantity the system acts on and found six more. Two findings were checks that could not fail: the documentation write-list rule passed on prose, and the v1.187.21 control test passed on cases other than the one it named. Across the cycle 173 raw findings went to a skeptic and 24 (14%) were refuted, against 32 of 80 and 22 of 83 in the September audits above.

**What the cycles to 2027-01-01 added.** The release before became the reference. In eight releases from v1.220.2 to v1.228.0 the new version was also run beside the one before it on the same input — 40 to 3,600 random days of alerts, 1,600 random outages, 320,892 states of the panel, 480 and 500 random nights — and the release notes say what differed. "Nothing else changed" is then a count that can be checked. v1.221.0 was also run against a second program written from the reference chapter alone: 4,700 random scripts, no difference.

**Committed mutation harnesses: 186, with 10,383 anchor-asserted mutants at v1.230.1** (prior readings: 107 / 2,529 at v1.188.0, 91 / 1,867 at v1.187.16, 90 / 1,861 at v1.187.15, 30 / 203 on 2026-09-11, 17 / 102 before that; the CI-checked current figure is the one in `README.md`), validated in CI by `scripts/check-mutant-anchors.mjs` — which exists because a harness whose anchors stop matching does not fail, it stops running, and an aborted harness reads exactly like a clean one. Two harnesses recorded a **removed** mutant with its reasoning (one provably equivalent, one requiring a state the suite cannot construct) rather than leaving a permanent false survivor in the count. Since 2026-10-10 every harness runs its mutants in parallel, each in a private copy of the tree (§7).

★ **A harness result is meaningless against a red tree.** Twice in the 2026-09 cycle a harness reported a full kill count while two tests were already failing — a red baseline kills every mutant for free, and the number reads identically to a genuine clean sweep. Confirming `0 fail` before reading any harness result is now part of the procedure, not a courtesy.

---

## 6. Known limitations & data-gated features

Conditions below read as gaps by design. They are listed so an `unknown`/null reading is not misdiagnosed as a fault — and, where a limitation has since been resolved or reclassified, that is stated rather than the old text being quietly deleted. The three newest stand first.

- **★★★ The five Cores have been silent since 2026-10-15, and what rests on their own readings is withheld** — *new, 2027-01-01*. EcoFlow's cloud lists them offline; the panel goes on measuring the house, the grid and each slot. Withheld are the packs' voltages, cell spread, temperatures, capacity and state of health, the solar input per string, the Cores' own solar meter and with it the calibration, the skill scorer and the backtest (§2), every learned baseline of a Core, and any progress of the readiness gate (§3). An empty route or list means here that nothing was read, not that nothing is wrong. In their place the panel gives the solar per slot for the plan (v1.204.0), the forecast card (v1.218.0) and the runway (v1.220.0), and alarms for a Core that leaves the pool (v1.208.0), for one temperature per slot (v1.219.0) and for a slot's error code, repeated until acknowledged (v1.230.0). Nothing replaces the readings of single cells and packs: an over-voltage, a spread or a hot cell that the panel's slot does not report is not seen.
- **★★ The panel's feed stalls, and while the Cores are silent nothing else sees the battery** — *new, 2027-01-01*. In the 45 days to 2027-01-01 the panel's readings stopped for more than 4 minutes 27 times, the longest about 70 minutes; one stop of 58 minutes ended with a reconnect. For that time no alarm that reads the panel can be judged, and "Alarm system is blind" is what is raised: 60 times since 2026-10-15, three of them for longer than 10 minutes (§1). On 2026-12-02 the cloud's own copy of the panel stopped moving together with the feed, on a session 8.3 hours old, so the panel's own link to the cloud had stopped and a planned renewal of the session does not prevent it (v1.211.0). Since v1.220.1 a frozen feed is acted on about four minutes sooner; since v1.230.1 up to three more reconnects in 24 hours follow, 15 minutes apart, while the alarm stands. What the second is worth is not measured yet.
- **★ The readiness gate's under-buy rate and its sizing band cannot pass together at the measured spread** — *new, 2027-01-01*. An under-buy is a night whose `buy_err_kwh` is below −0.5 kWh, and that figure is the miss of the P50 solar and load forecast, not the buy against the need: the margin between the worst case the target is sized on and the expected buy is not in it. A forecast without bias falls short on about half the nights. The frozen sample stands near the cap because its load was over-forecast on average (+16.17 kWh, outside [0, 5]); on the 24 nights kept apart the bias is +1.6 kWh, inside the band, and 9 are under-buys (38%). With normally distributed errors and their standard deviation of 12.5 kWh, a rate of 10% needs a bias of about +15.5 kWh, and a bias inside [0, 5] needs a spread of at most 4.3 kWh. This is arithmetic on the measured errors. The thresholds are registered in advance and are not changed here.
- **Expected-unknown sensors on a near-new fleet** (reference [chapter 6](reference/06-health-engines.md#6-battery--pv-health-engines-soh-eol-pack-risk-resistance-rte-thermal-soiling)) — *unchanged*: `..._soonest_pack_eol`, coulombic efficiency, predictive SoH and the immature internal-resistance trend all publish `unknown` until genuine aging signal exists; `..._runway_to_reserve_if_shed` is null whenever no shed scenario is advisable. Null over a fabricated number, in every case. ★ *2026-10-15: peer fade, internal resistance and coulombic efficiency have no data on any of the 24 packs (0.55 of the pack-risk weight), and internal resistance is `learning` on every Core (§4).* ★ *2027-01-01: every figure of a pack is without data, for another reason: no Core reports (the first item above).*
- **~~Tariff rates unconfirmed~~ — RESOLVED.** The prior snapshot recorded every dollar field as null pending rates from a bill. The APS R-EV rates are entered and confirmed; the figures in this sentence are an earlier configuration, dated in the 2026-10-15 note below: overnight (23:00–05:00) **13.1 ¢/kWh**, off-peak **17.0 ¢**, summer on-peak **41.6 ¢**, winter on-peak **39.5 ¢**, winter super off-peak (10:00–15:00) **8.2 ¢**. On-peak is **Mon–Fri 16:00–19:00 only**; every weekend hour is off-peak. At `DISPATCH_ROUND_TRIP_EFFICIENCY = 0.86` (charge leg `√0.86 = 0.9274`, discharge leg 0.94, product 0.872) stored overnight energy delivers at **15.02 ¢/kWh** — cheaper than off-peak by 1.98 ¢ and than on-peak by 26.6 ¢. **Rates are manual and carry no expiry check**; a tariff change would be silently stale. ★ *v1.187.10: seasons follow APS billing cycles — by usage month, April–September summer and October–March winter (calendar months had been read as bills, so October usage was priced as summer). v1.187.13: the R-EV schedule's off-peak holidays are off-peak all day — no on-peak, overnight or super-off-peak hours. Rates are still manual and still carry no expiry check.* ★ *2026-10-15: the 13.1 / 17.0 / 41.6 ¢ figures are the ledger's `tariff_snapshot` from the 2026-08-11 plan to 09-06, and the 15.02 ¢ is derived at 13.1 ¢. From the 09-07 plan the snapshot reads overnight 12.59, off-peak 16.91 and summer on-peak 44.2 ¢; from 10-05 (winter) overnight 12.59, off-peak 17.0, on-peak 39.5 and super-off-peak 8.2 ¢, which `/api/tariff` reads now. At 12.59 ¢ stored overnight energy delivers at 14.44 ¢/kWh, 2.56 ¢ below off-peak and 25.1 ¢ below the winter on-peak. One option sets the overnight rate for both seasons.* ★ *2027-01-01: the plan and its rates are options since v1.191.0 and still carry no expiry check. `/api/tariff` reads the same four rates. The cost charge now uses the 8.2 ¢ window (§3): by the same legs that energy delivers at 9.41 ¢/kWh, 7.6 ¢ below off-peak and 30.1 ¢ below the winter on-peak.*
- **Inverter standby is not measurable on this topology** — *new, v1.131.1*. The Delta Pro Ultras feed the house through the SHP2 link rather than their own AC output port, so `ac_out` reads 0 (with `acOutVol` 0) in normal grid-tied operation and kilowatts while islanding — a bimodal register with no idle plateau, because an inverter that is off reports 0 rather than its own self-consumption. `idleWatts` therefore publishes null with an explicit `blockedReason` (`ac-output-stage-idle` on Core 4, `insufficient-idle-samples` on the rest) instead of rendering blank. Recovering standby draw would mean inferring it from pack drain (`bat_amp × bat_vol` while PV is dark and output is zero) — a different measurement, not a re-point. ★ *2027-01-01: the runway (v1.187.19) and the night plan (v1.201.0) count the standby as a fitted constant, 270 W for three Cores; it is still not a live reading.*
- **~~The write-readiness gate cannot open on current inputs~~ — SUPERSEDED 2026-10-15: it is `BLOCKED` on a measured under-buy rate.** On 2026-09-11 it had two independent blockers: the gate's own text called the under-buy criterion **UNREACHABLE** because all 15 actuated nights disclosed a cushion shortfall, and the advisor's basis gate had closed at 72% band coverage, so no night could be actuated or scored. Both have cleared — plans resumed on 2026-09-14 and no buy row since 09-21 discloses a shortfall — and the criterion now measures **12.5%** (2 of 16 measurable nights) against a 10% cap, a HARD block; sizing bias and both band marginals would still hold the gate at `LEARNING` behind it (§3). *The 2026-09-06 policy decision — a 10% total protected floor with the cushion disabled — is still not applied: every ledger row since 09-12 reads a 16% floor and a cushion of 12–26 kWh. The shortfall cleared with the standard unchanged while the cushion shrank with the measured load; that the second caused the first is an inference, not a tested cause.* ★ *v1.186.0 removed a third, unrelated blocker — the gate counting every cost-mode night as an engine fault (§3).* ★ **2027-01-01: still `BLOCKED`, on the same 2 of 16 nights, and the evidence cannot move.** The 41 nights planned on the panel's readings are kept apart (v1.204.0), so only nights that the Cores measure themselves can change the rate (§3). Of the 2026-09-06 decision the cushion half applies since the plan of 2026-12-29 (`ARB_OUTAGE_CUSHION_HOURS` 0, `cushion_kwh` 0 on both plans since); the floor still reads 16% on every row.
- **~~A zero outage cushion silently became the legacy band~~ — RESOLVED v1.133.0.** Setting
  `ARB_OUTAGE_CUSHION_HOURS: 0` did not disable the cushion: the guard folded `outageHours <= 0`
  into the same branch as *"no islanded-load measurement available"*, so a deliberate zero
  returned the flat 15%-of-pool band (13.8 kWh here). The option was accepted, the config
  validator passed, and the setting did not take effect. It was worse than inert — the legacy
  basis also switches the cushion test to the whole-house forward trough, which is harsher, so
  **asking for no cushion made the requirement larger**. There is now a distinct `disabled`
  basis, checked before the unmeasurable branch, and a disabled cushion announces itself in the
  rationale rather than reading as a floor-plus-cushion that was comfortably covered. Malformed
  values (negative, `NaN`, `Infinity`) still fall back conservatively. Listed here rather than
  deleted because it is the same shape as the three items below: work that was done, plumbed
  somewhere it could not take effect, with nothing failing to say so. ★ *2027-01-01: the setting is in
  use: both plans since 2026-12-29 hold no cushion, and their notices say so (v1.229.0).*
- **~~A `0` that means "cannot count"~~ — RESOLVED for strikes (2026-09-11) and for under-buy (by 2026-10-15); the caution still stands generally.** `strikesMeasurable` went **0 → 1** by 2026-09-11, so `activeStrikes: 0` reports a genuine absence of engine faults, and `underBuyMeasurable` now reads **1**, with 16 of 35 actuated nights measurable. Both resolved the right way — the measurement became possible, rather than the zero being reinterpreted — and the under-buy rate, once measurable, has read over its cap since 10-09 (§3). The general caution is unchanged and still load-bearing: any zero in `readiness.metrics` whose companion `*Measurable` field is also zero is an inability to count. ★ *2027-01-01: two more zeros of this kind stand while no Core reports. `/api/backtest/forecast` enters an hour without a measured value as 0 Wh against a forecast of 0 Wh and publishes n 168 with RMSE, MAE and bias 0, which reads as a perfect score. `/api/ha/state` gives 0 kWh for the seven-day solar and battery totals (`pv_kwh_7d`, `battery_charge_kwh_7d`, `battery_discharge_kwh_7d`), beside `self_consumption_home_dpus_reporting` 0.*
- **`grid_home_w` coverage gate** — *unchanged*: whole-home grid accounting trusts `grid_home_w` only at `GRID_HOME_MIN_COVERAGE = 0.9` of panel-load coverage; below that the KPIs fall back to the DPU-side basis and `grid_home_coverage_frac` reads null. Cloud-offline SHP2 windows are the dominant cause. Every captured ledger row with a charge window from 2026-09-10 to 10-13 reads coverage 0.98–1.0 (33 of 34); the 10-10 row reads null because that night had no cheap window to pair actuals to, not because coverage was low. ★ *2027-01-01: 0.90–1.0 on all 75 rows captured since 2026-10-15 (four below 0.95): the panel goes on reporting while the Cores do not.*
- **★ Band coverage vs. the advisor — RECLASSIFIED A THIRD TIME: the basis gate is open, and the binding band constraint is the readiness gate's.** This item has been wrong in both directions, which is itself the finding. The 2026-07-21 snapshot said a 90% gate held every plan at null; the 2026-09-06 snapshot corrected the gate to **0.78**, reported 84% coverage and concluded *"the basis is satisfied; plans are sized"*, naming `loadBandCoverage` (0.769) as the binding constraint; on 2026-09-11 PV band coverage fell to 72%, the basis gate closed and the advisor produced no plan, while `loadBandCoverage` rose to 0.833. By 2026-10-15 it has turned over again: the basis gate reopened on 09-14 and has refused only 09-27 since (the restart partial-map forecast), the probabilistic route reads 83% in the `shrunk` regime, and the binding band constraint is the readiness gate's — PV coverage 93.9%, above its 92% ceiling, and load 60.8%, below its 78% floor (§2). The threshold (0.78) is the only part of the 2026-09-06 entry that has survived every reading — because it was read from the source rather than inferred from behaviour. ★ *2027-01-01: the advisor's gate asks the same 78% of another band. The Cores' calibration has no scored day since 10-16; since 11-10 the panel's readings stand in. Of the evenings since, the 78% refused 12-15, 12-16 and 12-17; the 7-day energy balance refused 11-16, 11-17, 12-01, 12-02 and 12-05, and readings that lost their trust on 12-11 (v1.213.3) the evenings of 12-11 to 12-13. The readiness gate's PV coverage is frozen at 93.9%, and its load coverage, 66.1% over 124 nights, is still below the floor (§2).*
- **The weekend arbitrage gap is real and small** — *new, quantified 2026-09-06*. Friday's overnight window is 1 hour, Saturday has none, Sunday 5 h, Mon–Thu 6 h. Because every weekend hour is off-peak, the only weekend arbitrage is carrying 13.1 ¢ energy into 17.0 ¢ hours: **1.77 ¢ per delivered kWh**, ≈ **$0.50–0.80 per weekend** (hard physical ceiling $1.28), ≈ **$25–42/yr**. A Thursday pre-buy cannot close it — the usable 16→90% band is 68.2 kWh against ~105 kWh/day of draw, so Friday consumes it before Saturday starts. **Open question with a cheap answer:** whether APS treats Fri 23:00 → Sat 05:00 as one overnight block. The code flags this in three places; one bill settles it, and it is the difference between a 1-hour and a 6-hour Friday. ★ *Still open at v1.187.15 (`tariff.ts` header). The design document's "~$312/yr" Friday estimate was withdrawn in v1.187.0 — Friday's on-peak precedes Friday's window, so it is not evidence about the truncation. Since v1.187.13 an APS off-peak holiday has no overnight window at all.* ★ *2027-01-01: still open at v1.230.1. Before a winter weekday the cost charge now waits for the 10:00–15:00 window at 8.2 ¢, on Sunday evenings too (v1.229.0), so the question bears on the evenings that still charge overnight.*
- **~~`ARB_COST_MAX_SOC_PCT = 90` is not deliverable above 50~~ — RESOLVED v1.164.0 / v1.165.0.** ★ *The firmware question is settled: the panel's own reserve ceiling is 50, proven on the device on 2026-09-16 (v1.164.0). v1.165.0 added the force-charge path: on a supervised/auto night with `ARB_OBJECTIVE=cost` and `ARB_COST_MAX_SOC_PCT` above 50, `nightForceCharge.ts` syncs the panel's force-charge ceiling (`setForceChargeCeiling`) and switches the per-channel force-charge ON (`setChannelForceCharge({ on: true })`) in the last stretch of an applied, verified reserve write, and OFF — verified off — at the target or the window close. The "near 60%" charge-power limit in the original entry was superseded by measurement: on 2026-09-16 the pack took ~15 kW and reached 49% by 01:00, and on 2026-09-18 force-charge reached 90% at 03:30.* Original entry, *confirmed 2026-09-06*: The actuator's only write is the backup-reserve setpoint, capped at 50 in two independent places: `clampReserveTarget` (`nightChargeActuator.ts`) and `setBackupReserveSoc`'s own range check (`ecoflow/commands.ts`), which refuses out-of-range before any network call. The option's schema is `int(50,100)` — **its minimum equals the write's maximum**, so every legal value produces the identical instruction. Live corroboration: an armed plan carrying `setpointSocPct = 100` produced an actuation `targetPct = 50`, and the 2026-09-03 delivery of 33.25 kWh matches a 16%→50% charge on a ~92 kWh pool. Charge power binds first regardless — a six-hour weeknight tops out near **60% SoC** even with the clamp removed — so 90% is unreachable by two independent limits. Raising the ceiling would need a force-charge write path; `setChannelForceCharge` exists but is only ever called with `on: false`. **Resolved 2026-09-16:** the cloud accepts a setpoint above 50 and the SHP2 settles it at 50 (v1.164.0), so the `[10, 50]` bound is the device's own.
- **★ `bandSigmaCal = 1` was ambiguous across five states** — *new, found and fixed 2026-09-11*. The published shrink multiplier read `1` whether the calibration was **saturated** (active, band too narrow, `Math.min(1, …)` forbidding a widen), **uncalibrated** (never engaged — the v1.23.0 production defect), exactly 1 by coincidence, an operator override of 1, or — in the durable ledger column — simply absent, via an `?? 1` fallback. The prior snapshot inspected this field and checked only the *floor* ambiguity. v1.149.0 publishes `bandSigmaCalBasis` beside it and writes `null` rather than `1` for a missing forecast; `scripts/mutate-band-cal-basis.mjs` holds it with 7 mutants. Full account in §2 of [`history/performance-record-3.md`](history/performance-record-3.md). ★ *2027-01-01: it reads 1 with the basis `uncalibrated`, which says what the number alone could not: no Core reports a solar total, so no day is scored.*
- **~~Delivery over-shoot is real but formally unmeasured~~ — SUPERSEDED 2026-10-15.** On 2026-09-11 every actuated night in the sample had delivered 48–55% more than the sized buy (~+10 kWh), and `buyBiasKwh` read `null` because every night was exempted as a cushion shortfall. Those rows held the legacy delivered estimate (window import minus house load). On the source-charge basis (from 2026-10-01) delivery runs **below** the islanded worst-case buy — median 0.590 over the 8 nights the learner counts, 0.656 over all 20 scored actuated nights since 09-14 re-measured on the same method — largely because the window opens above the plan's islanded start (§3). ★ **Corrected (v1.187.10):** the [0, 5] kWh criterion is the planner's sizing (forecast) error, not delivery; now measurable, it reads +16.17 kWh, an over-buy consistent with the load over-forecast (§2). ★ *2027-01-01: on 33 cost charges since 2026-10-15 the delivery is 0.967 of the expected buy and 0.750 of the worst case, by median (§3).*
- **★ The load over-forecast signature returned** — *closed 2026-09-11, REOPENED 2026-10-15*. The 2026-09-06 reading recorded 19–39 kWh of one-directional load over-forecast on five nights and declined to fit a correction; the 2026-09-11 reading saw four alternating nights and closed the item. Since 2026-09-10 load has been over-forecast on 29 of 33 nights (`loadBias` −0.173 over all algo-v3 nights, −0.233 since 09-10), after a measured step in the house load around 09-14 that the trailing forecast took about three weeks to follow, and the load band (P50 ÷ 1.35 to P50 × 1.35, logged as "±35%") admits only −25.9% on the side where the misses fall (§2). The restraint of 2026-09-06 still stands — no correction is fitted here; the closure of 2026-09-11, drawn from four nights, does not. ★ *2027-01-01: smaller, not gone. The mean error is −0.18 in the second half of October, −0.16 in November and −0.06 in December; 58 of 73 nights came in under the P50; the band is P50 ÷ 1.37 to P50 × 1.37 (§2).*
- **★★★ A third of the fleet went dark for nine days and nothing said so** — *new, 2026-09-11; partially fixed v1.150.0*. Core 2 recorded **zero samples of every metric from 2026-08-11 to 2026-08-19**. No log line, no alert, no telemetry-gap record. The gap detector sets `sawHomeInsert` on **any** non-bench home SN, so Cores 1 and 3 writing normally reset the fleet clock on every batch and a single-core blackout was invisible to it *by construction*. It surfaced six weeks later only as a second-order effect — fleet PV sums across that window returned **32%** of true production, and the resulting phantom forecast misses closed the night-charge basis gate. v1.150.0 adds a per-device staleness sweep (6 h threshold, one record per blackout, bench spares exempt). **What is still open:** nothing reconciles a dark window against the vendor's own daily totals, which *did* show the disagreement the whole time — `driftSolarPct` read **+47%** through the episode and has **no alert or engine consumer** — it reaches only the vendor-history log line. *(Corrected 2026-10-11: this read "zero consumers anywhere in the codebase"; that log line has read it since v1.82.0.)* ★ *2026-10-15: the opposite failure — an offline Core's last values recorded as fresh samples — is the last item below.* ★ *2027-01-01: `driftSolarPct` still reaches only that log line. Since v1.204.0 the vendor's daily solar is also held against the panel's own readings: a day of them counts for the plan only if their sum over the slots agrees with it (reference chapter 15, [part 5](reference/15-5-night-charge-panel-solar-basis.md)).*
- **★ The forecast-skill scorer applied TODAY's fleet membership to 30 days of history** — *new, 2026-09-11; fixed in v1.196.0*. `computeForecastSkill` resolved the roster once at report time and applied it to every hindcast day. Core 3 was a home-pool Core through 2026-08-19 with **18.2–22.8 kWh/day in the recorder**, and was excluded from those days because it was on the bench *today*. The coverage gate that should have caught the result was disarmed by v1.94.0's `skipBeforeJoin`, which read *"no recorder rows yet"* as *"had not joined yet"*: **the signal a blackout also produces**. v1.150.0 left it unfixed on purpose: correcting it nulled the eight bad days, which would have reopened the basis gate *and* narrowed the band **3.5×** (`producedHalfFrac` 0.5549 → 0.3998) in one step; the days left the window around 2026-09-19. **v1.196.0:** the skill path holds every Core a day is measured on to the strict all-Cores coverage rule, and those Cores come from the membership record (`skillRosterByDay`): the current home Cores; before a like-for-like swap, the Cores then in their panel slots (the recorder now keeps the slot table); none (`offRoster`) when the pool lacked a current Core's array, as before an addition. The next membership change no longer reproduces the artifact.
- **★ Robustifying the band quantile would make the gate WORSE, measured** — *new, 2026-09-11*. The obvious response to eight outlier days is a trimmed or median-based estimator. Tested against the live 29 errors with the exact `producedHalfFrac` 0.5549: median → **66%**, 20% trimmed mean → **66%**, median+1.282·MAD → **69%**, P80-of-clean-days → **66%** — every one *below* the current 72%. Coverage does not read the quantile; it counts errors under `producedHalfFrac × bandCal`, and the quantile only sets `bandCal`. A **high** quantile saturates `bandCal` at 1, which makes the threshold as wide as it can be; a smaller quantile floor-pins `bandCal` at 0.4 and collapses the threshold, ejecting two legitimate days. Recorded because the intuition is strong and wrong, and acting on it would have been a regression in a life-safety gate.
- **★ The basis gate is effectively a SATURATION detector, not a coverage test** — *new, 2026-09-11*. Derived and verified: in the `shrunk` regime the threshold equals `realizedHalfFrac = errs[k-1]`, and in `floor-pinned` it exceeds it, so coverage ≥ `k/n` = `ceil(0.8(n+1))/n`, which is **83–86% for every n in [14,30]** — always above the 0.78 bar. The gate can therefore fail **only** when `bandSigmaCalBasis == 'saturated'`. The coverage percentage is downstream of that flag rather than an independent measure of forecast quality, which is what v1.149.0's `bandSigmaCalBasis` makes visible. ★ *Re-measured 2026-10-15: n = 30, k = 25, coverage 25/30 = 83.3% in the `shrunk` regime, exactly k/n (§2).*
- **`chronicNoiseSilenced` (Rule 3) cannot fire for the case it is named for** — *new, 2026-09-11, NOT FIXED BY DESIGN*. The rule exists for *"the condition exists but the user has accepted it … they're not going to do anything"* (the Rule 3 comment in `alertMonitor.ts`, beside `CHRONIC_NOISE_NEVER_CLEAR_FRAC`). Its numerator, `neverClearedCount`, is incremented **only inside `recordClear`** — it counts long-duration **clears**, not long **active** time. A genuinely standing chronic alert therefore has `riseCount` 1 and `neverClearedCount` 0, ratio **0.0**, and also fails the `riseCount >= 10` floor: **the longer the condition actually stands, the further it is from firing.** Across all 52 live families no non-exempt family with `riseCount >= 10` exceeds **0.0897**, so Rule 3 has fired zero times. The threshold is *not* unreachable — `shp2-below-reserve` reads 0.5909 right now and is spared only by the `ENERGY_STATE_FAMILIES` exemption — so lowering 0.5 would not help. **Deliberately left unfixed:** repairing Rule 3 makes an alarm-**suppression** rule fire *more*, which is the unsafe direction on a life-safety path. Whether to silence standing chronic alerts is a policy decision, not a maintenance one.
- **Cost mode is rate-blind** — *new*. `costModeTargetKwh` reads no tariff. "Cost" means *fill further*, on the premise that overnight energy is the cheapest the day offers; it does not optimise against the rate table. The tariff model informs the *window*, not the *target*. ★ *2027-01-01: still so for the target. For the window the rates decide since v1.228.0: with `ARB_COST_WINDOW` on `super_off_peak` the evening compares the daytime rate with the overnight one and leaves the charge to the cheaper.*
- **The comfortable-hold case is rare on this plant** — *measured 2026-09-06*. The no-shortfall hold returns before `ARB_OBJECTIVE` is read, so on a night whose trough already clears floor+cushion the objective has no effect. Over the trailing seven ledger rows exactly **one** held, and it held because a one-hour Friday window could not serve the requirement — not because the night was comfortable. Moving the objective check earlier would therefore address a near-empty population; the reorder was investigated on 2026-09-06 and **not shipped** for that reason (★ **superseded v1.174.0:** it has since shipped — cost mode is now asked before the no-shortfall hold, which returns early only in `resilience` mode; reference chapter 15, [8b. Supervised write mode](reference/15-2-night-charge-writes.md#8b-supervised-write-mode-nightchargeactuatorts-v1500)). `actual_onpeak_import_kwh` is **0 on every scored night**, so the on-peak displacement value that would justify it is also absent. ★ **Qualified (v1.187.0):** that column was measured on the pre-v1.187.0 **plan-day anchor** — each weekday row integrated the 16:00–19:00 *before* its own ~21:30 plan existed (the previous night's outcome), and Saturday/Sunday rows counted off-peak afternoons as zeros — so it never measured the on-peak each plan governed (Monday 2026-09-28 imported 4.27 kWh on-peak). It is not evidence that governed on-peak import is zero; the corrected measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)). *On 2026-10-15 those rows read 0 kWh on all 10 (2026-09-29 → 10-13).* ★ *2027-01-01: 0 kWh on 49 of the 50 since, and 0.22 kWh on one (§3).*
- **★★ An offline Core's last values are recorded as fresh samples** — *new, 2026-10-15; fixed in v1.188.1, deployed 2026-10-18*. The EcoFlow cloud marked all five Cores offline at 10-15 01:55, after a name-resolution outage. From 02:00 to the 17:56 fetch the recorder wrote 14,742 rows across 78 home-Core metrics and not one metric took a second value: the Cores' SoC read a constant 79 / 72 / 74% while the SHP2 reported 58–100% for the same three sources, and PV read 0 W all day (194 samples per Core, one distinct value) on a day the pool charged from 60% to 95.7% between 07:00 and 15:00. The SHP2's own series were held the same way from 01:55 until it returned at 04:16. The likely path is the recorder's 5-min heartbeat (`MAX_INTERVAL_MS`), which re-writes each metric's last value while other devices keep the store changing. Nothing flagged it: `/api/telemetry-gaps` shows `device_gap_count` 0 — the per-device sweep keys on the last insert, which keeps arriving — and `/api/forecast` and `/api/self-consumption` show only `homeDpusReporting` 0 and partial coverage. *Projected, not measured:* the 10-14 ledger row captures after 10-15 21:30. Its grid coverage over the charge window is final at 0.64 (46 of 72 buckets), under the 0.9 gate, so it captures unscored with `buy_err_kwh` NULL, and neither the under-buy rate nor the sizing bias can see it. The PV columns are written whether or not a row is scored, and the readiness gate's forecast pool takes every captured forecast-tier row. The per-Core PV coverage gate, built on sample timestamps, is borderline: at 19:32 each Core had 238 of 265 elapsed buckets, and passing needs 260 of 288, at most one more missed. If it passes, the row records PV ≈ 0 kWh against a P50 of 53.43 kWh, `pv_err_frac` ≈ −1.0 and `pv_in_band` 0, and enters `pvMae`, `pvBias` and `pvBandCoverage` in a ledger that is never pruned; if it misses, the PV columns are NULL. The skill scorer drops days with ≤ 0.5 kWh actual, so a fully zero 10-15 stays out of the band calibration's scored days (not out of the 30-day solar-response fit they are hindcast with, §2); a partially held day would not. It is the same evidence-contamination class as the nine-day Core 2 blackout above, in the opposite form: there the rows stopped, here they keep arriving. v1.188.1 (deployed 2026-10-18 02:11) fixed it. The recorder writes a device's readings only while they are fresh, so a held projection no longer reaches `samples`. Its first scan moved the rows already written, 241,447 across six frozen stretches (the five Cores and the panel from 10-15 01:55, and one August stretch of Core 2), to `held_samples` in 196 s; none were deleted. The night ledger then reset the 10-14 and 10-15 rows for re-capture and withheld their PV actuals as held telemetry. ★ *Read back 2027-01-01: the projection did not come true. The 10-14 row is unscored (grid coverage 0.26) and its PV actual is NULL, as is that of the 10-15 row; neither entered `pvMae`, `pvBias` or `pvBandCoverage`.*

---

## 7. Build, test and mutation-harness cost (measured 2026-10-15; earlier readings 2026-10-10 → 10-11)

These are developer-side measurements. The 2026-10-15 figures are runs at 111247f (v1.188.0)
on an Apple M5 Mac with 10 cores and 32 GB under Node 26.0.0; the earlier rows come from the
release-gate runs for v1.187.14 to v1.187.16 and from the 2026-10-10 harness conversion (PR #509),
on a 10-core Apple-silicon Mac with 32 GB. They are not runtime figures and say nothing about the
Pi. Background load was not controlled on 2026-10-15: real-time malware scanning was on and
Spotlight was indexing the new worktree, together using 78–247 CPU-seconds during a suite run.
The quietest run is therefore the like-for-like figure, and a change against the earlier rows
mixes code growth with machine state.

### 7.1 The server test suite

| Gate | Node | Tests | Result | Wall time |
|---|---|---|---|---|
| v1.188.0 (2026-10-15, three `npm test` runs) | 26.0.0 | 4,555 | 4,555 pass, 0 fail | **80.2 s** quietest (85.1, 94.3) |
| v1.187.16 | 26.0.0 | 4,115 | 4,115 pass, 0 fail | **72.5 s** |
| v1.187.15 | 26.0.0 | 4,114 | 4,114 pass, 0 fail | **72.7 s** |
| v1.187.15 | 22 | 4,114 | 4,114 pass, 0 fail | **71.2 s** |
| v1.187.14 | 26.0.0 | 4,108 | 4,108 pass, 0 fail | 85.7 s |

`npm test` runs `node --import tsx --test` over the test files (418 at v1.188.0, 382 at
v1.187.16, 381 at v1.187.15), which Node runs concurrently. All eight measurement runs at
111247f (17:56–18:30) — three canonical, five with a reporter or a timing preload — passed 4,555
with 0 failures, in 79.4–94.5 s (median 85.0 s). Four later full runs the same day, on the same
code with only this document changed, were not all green: the first two took 192.9 s and
198.1 s, more than twice the earlier wall time, and each failed one real-timer test —
`bootSequencing` ("a cloud outage at boot does not hold the alarms") and `conditionRetryWords`
(a retry's failed spoken render against a pending alarm retry) — and the next two passed in 86.4 s
and 82.0 s. Both files passed when run together on their own (41 of 41, 38.6 s). This is the
timing failure under load that §7.2's baseline rule exists to catch. Against v1.187.16 that is +440 tests (+10.7%), +36 files and +7.7 s
(+11%) on the quietest canonical run. Summed per-test time in that run is **341.4 s**, about 4.3×
overlap (256.5 s and 3.6× in the v1.187.15 Node 22 run), and the time is still concentrated:
**106 tests of 4,555 take ≥ 1 s and account for 218.2 s (63.9%)**, against 79 tests and 161.9 s
(63%) before. The slowest single test still takes 8.5 s (`restartRecoverySettledSet`, "a feed
that lands after the green began"). The ≥ 1-s time sits in the condition-retry, restart-recovery
and broadcast test files, which wait out real timers, and in the release-script tests that start
git or python subprocesses (`releasePrCheck`, `tagRelease*`, `docsLayout`), which slow down most
under background load. The same suite runs in CI on Node 22, and again at the tag before an image
is built; CI durations are not measured here.

★ **One file sets the suite's wall time.** A preload stamped each test process's start and exit
on a clock the tests' mocked timers cannot fake. `node:test` starts files in strict alphabetical
order, nine at a time. `restartRecoveryAllClear.test.ts` — 72 tests run one after another in one
process — is file 326 of 418: it starts at 25.1 s, runs for 54.4 s and exits at 79.4 s, the end
of the suite. The other 417 files have all exited by 46.3 s, so for the last 33 s (about 42% of
the wall time) that one process is the only thing running. The file has not changed since
2026-10-06; at v1.187.16 302 files ran ahead of it and now 325 do, so it starts later as the
suite grows. Listing it first on the command line changes nothing, because `node:test` sorts
the list (wall time 84.6 s in that run). What splitting or renaming it would save is not measured.

### 7.2 The mutation harnesses

At v1.188.0, **107 harnesses** (`scripts/mutate-*.mjs`) hold **2,529 anchor-asserted
mutants**, every one of which `scripts/check-mutant-anchors.mjs` resolves in CI (0.38 s; 0
skipped, 0 dead). At v1.187.15 the checker resolved `.ts`/`.tsx`/`.mjs`/`.js`/`.yml` targets
only, so it reported `scripts/mutate-v1187-15.mjs` (4 mutants against `ecoflow_panel/apparmor.txt`)
as "no resolvable target" and checked none of its anchors; v1.187.16 added `.txt`. By tag (the
checker's own pattern over each tag's tree; only the v1.188.0 count went through the checker):

| Tag | Harnesses | Anchors |
|---|---|---|
| v1.187.16 | 91 | 1,867 |
| v1.187.19 | 96 | 2,021 |
| v1.187.21 | 101 | 2,145 |
| v1.187.23 | 106 | 2,435 |
| v1.188.0 | 107 | 2,529 |

The 16 new harnesses add 671 anchors and the older ones lost 9 net: `mutate-v1187-a` went from
66 to 56 when its mutants xxx–xxxix (the peer top-of-charge gate) were retired at v1.187.21, where
`mutate-v1187-21` replaces them. Options in use at v1.188.0: `fullSuite: false` in 19 harnesses,
`typecheck: true` in 13, `perMutantTests` in 2.

**The runner.** Since PR #509 (2026-10-10) every harness — 107 of 107 at v1.188.0 — runs through
`scripts/lib/mutateParallel.mjs`:

- Each worker owns a private copy of the repository (`rsync`, `node_modules`
  symlinked), so mutants run side by side and the real working tree is never
  written. A harness used to edit the shared tree one mutant at a time.
- The verdict procedure is unchanged — each mutant runs the harness's subset, and the
  full suite on a subset pass — only the scheduling changed.
- The unmutated baseline runs in **every** worker at once, under the load the mutants
  will see. A timing-sensitive test that fails under that load would otherwise count
  as a free kill and hide a survivor, so any baseline failure aborts the harness.
- Default workers: **cores − 2** (`MUTATE_CONCURRENCY` overrides). A harness can cap
  its own count; only `mutate-v1187-3h.mjs` does, at **6**.

**Why cores − 2.** In the first full run, at one worker per core (10), the baselines of
three harnesses failed under load — `v1187-3h` in 3 of 10 workers, `v1187-4` and
`v1187-b` in 1 of 10 each — and all three aborted rather than report. At 8 workers
`v1187-4` and `v1187-b` pass; `v1187-3h` needed 6.

**Measured times, 2026-10-15** (wall time includes building the worker copies, the unmutated
typecheck where set, and the baselines; the two large runs went back to back beside about 1.9
cores of background scanning, with a load average of 17–20 during `v1188-0`, so both are upper
bounds):

| Harness | Mutants | Workers | Result | Mutant phase | Wall |
|---|---|---|---|---|---|
| `v1187-21` | 6 | 4 | 6/6 killed | 12 s | 21.1 s |
| `v1188-0` | 94 | 8 (default) | 94/94 killed | 395 s | 433.9 s — about 33.6 worker-seconds per mutant |
| `absence-evidence` | 18 | 10 | 18/18 killed | 356 s | 365.2 s — 251 s on 2026-10-10 (+45%) |

`absence-evidence` and its subset files are unchanged since 2026-10-10. A mutant that survives
its subset goes on to the full suite, which has grown 10.7% since; counts of the temporary
directories the tests left behind suggest 4 of its 18 mutants did (an inference, not harness
output).

**Measured times, 2026-10-10** (same definition of wall time):

| Harness | Mutants | Workers | Time |
|---|---|---|---|
| `v1187-3h` | 99 | serial (old runner) → 6 | over 3 h → **~23 min** |
| `v1187-c` — the longest | 41 | 10 | 1,518 s mutant phase, **30.4 min** wall |
| `v1187-4` | 67 | 8 | 619 s mutant phase (~11 min wall) |
| `v1187-10-g2` | 40 | 10 | 445 s wall |
| `v1187-d` | 61 | 10 | 412 s wall (62 s of it the mutant phase; the rest is setup and the baselines) |
| `v1187-5` | 62 | 10 | 377 s wall |
| `v1187-b` | 52 | 8 | 265 s mutant phase (~5 min wall) |
| `absence-evidence` | 18 | 10 | 251 s wall |

**One full sweep** — 87 harnesses run back to back on 2026-10-10, each at up to 10
workers — took **5,964 s (99 min)** of wall time, 30 min of it `v1187-c`. It killed every
mutant except one declared known survivor (`mutate-rate-table` v) and one mutant that
had become equivalent (`mutate-analytics-worker` xi, §5 2026-10-10), and aborted the three
harnesses above on their load baselines; those three then passed at 8 and 6 workers. The sweep
was not re-run on 2026-10-15, so the 99-minute figure is not re-measured for 107 harnesses.

★ **A harness result is still meaningless against a red tree**, and the parallel
runner keeps that rule mechanically: a failing baseline aborts the harness instead of
crediting every mutant as killed.
