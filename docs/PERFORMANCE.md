# System Performance Record (living document)

> [!NOTE]
> A record of the reference plant: every measurement here comes from the reference deployment,
> one grid-tied home in Arizona with its own Cores, array, loads and tariff. It shows how the
> engines perform there, not figures another home should expect.

This document records **how the system is doing**: measured event rates, realized forecast accuracy, learning-gate progress and fleet health. What the system does is specified in the [engineering reference](reference/README.md).

- **Source:** the production deployment's own durable ledgers. Each section carries its own as-of stamp. Numbers are not projections and are never carried forward past that stamp.
- **Scope:** a **single production deployment** with one SHP2, three wired Delta Pro Ultra Cores of five packs each, and two bench spares. The figures generalize only as an existence proof, not a distribution.
- **Time:** America/Phoenix (MST, UTC−7, no DST).
- **Gaps:** where a metric has no data yet, this document says so and states when accrual began. It prefers null over fabrication, as the engines themselves do.

#### In short (as of 2027-01-01)

- **The batteries' own readings are missing.** The five Cores have sent nothing since 2026-10-15. What rests on their readings has no newer figure (§4, §6).
- **Alarms:** 2.5 warnings or criticals a day, most of them about connections. With the Cores reporting it was 17.3 a day (§1).
- **Solar forecast for the next day:** off by 6.7% on average over 27 nights, measured on the panel's own readings (§2).
- **Load forecast:** still too high. On 58 of 73 nights the house used less than the middle forecast (§2).
- **Charging:** the median charge delivered 97% of what its plan expected. The first live daytime charge, on 12-30, reached its target (§3).
- **Charging without an announcement first** is still blocked, and the evidence that blocks it has been frozen since the Cores fell silent (§3).

#### Words used here

| Word | Meaning |
|---|---|
| SHP2, the panel | The Smart Home Panel 2, between the house, the grid and the batteries |
| Core | One Delta Pro Ultra: an inverter with its battery packs |
| Slot | One of the panel's three connections for a Core |
| Pool | The batteries on the panel, counted together |
| Bench spare | A Core that is not wired to the panel |
| P50, P10, P90 | The middle forecast, and the low and high edge of its band. Of ten outcomes about eight should fall inside the band. |
| MAE, bias | The average size of the misses, and their average with the sign kept |
| Reserve, floor | The charge the panel keeps for an outage, and the lowest reserve the owner has set |
| Cushion | Energy planned on top of the floor for an outage |
| Basis gate | The check a solar forecast must pass before a plan is sized on it |
| Readiness gate | The conditions for charging without an announcement first |
| Actuated night | A night whose charge was written to the panel |
| Under-buy | A night on which the forecast missed on the short side by more than 0.5 kWh (`buy_err_kwh` below −0.5) |

#### Evidence sources

| Source | Where |
|---|---|
| Cleared-alert ledger | `/api/alerts/history`, cap `CLEARED_LOG_MAX = 1500` |
| Night-charge ledger | `night_charge_ledger` via `/api/night-charge/status`, which mirrors **every** ledger column |
| Write-readiness gate | `readiness.metrics` on the same route |
| Probabilistic-band diagnostics | `/api/forecast/probabilistic` |
| Confirmed-defect register | `/api/defective-packs` |
| Pack routes | `/api/degradation`, `/api/pack-risk` |
| Others | the recorder, the add-on's own log, the live snapshot |

#### How current each section is

- **§1–§3:** data as of **2027-01-01 16:15 MST**, measured against the deployment running **v1.230.0** (`ref 7e20411`, verified live on `/api/version`).
- **§4 and §4a:** the last readings there are, of 2026-10-15.
- **§4b to §4f and §7:** their own stamps.

The 2026-10-15 figures that §1–§3 replace are not carried forward. Where an earlier number is shown, it is labelled with its date, for trend only.

#### Revision of 2027-01-01 (v1.230.0)

★ **The five Cores have been offline per the EcoFlow cloud since 2026-10-15 01:55, and their own readings end there.** Of the battery system only the Smart Home Panel 2 reports. What rests on a Core's own readings has no figure newer than 2026-10-15, and each section says where that applies.

Every live read was read-only (GET requests). Re-measured, with the window each covers:

- **§1, alerts:** the cleared-alert ledger at its 1,500-row cap, from 2026-10-15 17:56 to the fetch (77.93 days); plain info only from 2026-12-21 09:46. Also the outcome labels and the broadcast status.
- **§2, forecasts:** the load forecast (73 nights) and the day-ahead solar on the panel's readings (27 nights), from the night-charge ledger, plan dates 2026-10-15 → 12-29. Also the readiness metrics, and the forecast, skill and backtest routes, which hold no scored day.
- **§3, night charge:** the ledger (164 rows, plan dates 2026-07-17 → 12-31, 78 of them new to this record), the readiness route, the daytime preview and the first live daytime charge.
- **§5:** the review cycles and releases of 2026-10-18 → 2027-01-01.
- **§6:** every item, against the code of v1.230.1 and the data above. An item without a note of 2027-01-01 stands as written.

Not re-measured:

- The add-on's log, Home Assistant's history and the recorder were not read. The spoken events, the resolve pushes and the morning digest therefore have no newer figure.
- §4 and §4a, for want of readings.
- §4b to §4f and §7.

**Earlier text** moved unedited to [`history/performance-record-3.md`](history/performance-record-3.md), to keep this record under its size limit: the revision notes of 2026-10-15 to 2026-12-04, and §1, §2 and §3 as measured on 2026-10-15. A row of §5 or an item of §6 dated 2026-10-15 or earlier that points to §1, §2 or §3 means those sections as they stand there.

---

## 1. Alarm engine — audible-event discipline

The design goal is a steep pyramid of announcements. Many conditions are visible but silent, few are pushed, and sound is reserved for standing critical conditions, with at most one voice alarm per escalation. Reference [chapter 8](reference/08-1-alerts.md#8-alerts-anomaly-detection-incidents--learning-loop) and [chapter 10](reference/10-audible-broadcast.md#10-audible-broadcast-chimes--text-to-speech) describe it.

The cleared-alert ledger measures whether that holds. Since v1.187.1 each row also records whether its rise was pushed.

#### The alarm rate is low because a source is silent

★ The low rate does not mean a quieter plant: the Cores have stopped reporting. From 2026-10-15 17:56 to the fetch (77.93 days) the ledger holds **193 rises of warning or critical, 2.48 a day**. Over the 19.91 days before, as read then, it was 17.3 a day.

- No row of a family that reads a Core has cleared since: cell spread, pack imbalance, peer outliers, learned MPPT temperature, `ems-volt`. Those conditions are unmeasured, not absent.
- Of what remains, 174 of the 193 are of the category Connectivity: the panel's feed, the open gap of the silent Cores, the host and the speakers.

#### What the capped ledger holds

The ledger holds 1,500 rows, cleared 2026-07-12 05:36 → 2027-01-01 14:03: 1,223 warning, 160 critical and 117 info (100 plain, 17 `ems-volt`).

- **One row** is one rise that stood ≥ `DEBOUNCE_MS` = 60 s and then cleared, keyed on `clearedAt`, as before. Shorter flaps are additional.
- **Criticals** are complete from 2026-10-15 17:56 on.
- **Warnings** are complete from then too, by the eviction rules. The tiers that leave early hold the rows of bench units older than 30 days and the auto-tuned peer families. Both come from Cores that have sent nothing.
- **Plain info** is complete only from 2026-12-21 09:46, where its reserve of 100 begins (8.9 a day).
- **Still standing at the fetch**, and so not in the ledger: 1 critical (an error code that a battery unit reports), 1 warning and 12 info.

#### Alarm figures by period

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

#### Alarms by family since 2026-10-15

| Family | Rises | Fire pushes | Reading |
|---|---|---|---|
| `msg-rate-floor`, all on the SHP2 | 64 warning | 2 | median 10 min |
| `telemetry-blind`, "Alarm system is blind — no telemetry" | 60 critical | 2 | median 2.0 min, p90 2.3 min; see below |
| `system-outage-device` | 24 warning | 24 | the open gap of four Cores, listed six times |
| `shp2-below-reserve` | 8 warning, 2 critical | 9 | |
| `storm` | 6 warning, 2 critical | 8 | watches and warnings of the weather service |
| The host, the speakers and the add-on itself | 19 warning, 1 critical | 17 | `system-audible-degraded` 7, `host-pressure-warn` 6, `host-pressure-crit` 1 and six more |
| `stale`, `offline`, `circuit-overload` | 7 warning | 0 | |

Three `telemetry-blind` alarms stood longer than 10 min: 51 min (11-17 21:13), 34 min (12-18 02:44, not pushed) and 53 min (01-01 11:17). 19 of the 60 rose between 04:00 and 04:59.

#### Alarms by week

The short `telemetry-blind` alarms have been rarer since mid-November; no cause is attributed here. The 11 full weeks count from 2026-10-15 17:56:

| Week | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | Last 22 hours |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| All rises | 40 | 15 | 18 | 35 | 20 | 18 | 8 | 2 | 3 | 15 | 13 | 6 |
| Of these `telemetry-blind` | 10 | 7 | 7 | 12 | 7 | 4 | 3 | 0 | 1 | 3 | 3 | 3 |

#### Pushes

There were 62 fire pushes since 2026-10-15, 0.80 a day. Every one was a warning or a critical, and 24 of them were about the silent Cores. As before, the field leaves out the resolve pushes, the morning digest and the night-charge notices, which the add-on's log covers.

★ **Since v1.230.0 a silent Core's gap is an advisory** in a home with a panel (`coreFeedIsAdvisory`). The 24 `system-outage-device` rows above would be info rows now, shown and not pushed.

The same release repeats a fault of the equipment until somebody acknowledges it. The fetch came hours after it was installed, so neither change is measured here.

#### Broadcast path

At the fetch the broadcast path was `enabled`, reachable (`audibleReachable: true`) and not degraded, with 2 of 2 usable.

- **Targets:** 2 Music Assistant and 1 SIP (`targetCount` 3; 2 on 2026-10-15).
- **Storm suppressions:** 0.
- **Quiet hours:** 23:00–05:00, with critical break-through off.

#### Outcome labels exist; a false-positive rate does not

`/api/alerts/outcomes/stats` holds 64 labelled outcomes across 13 families (52 across 11 on 2026-10-15). Every one is an acknowledgement and none a dismissal. The last label is from 2026-11-09.

The route publishes precision `null` for every family. Its precision, `(ack+failed)/(ack+failed+dismiss)`, is **response telemetry, not a measured false-positive rate**: unacknowledged alerts are unlabelled, and `resolved` is excluded as ambiguous.

---

## 2. Forecast accuracy

The day-ahead PV forecast wraps its deterministic P50 in a self-calibrating P10/P90 band (formulas in reference chapter 3, [6. Probabilistic P10/P90 SoC band](reference/03-solar-forecast.md#6-probabilistic-p10p90-soc-band-computeprobabilisticforecast)).

#### The Cores' own solar model has no score

★ While the Cores are silent, their solar model cannot be scored. Its calibration, the skill scorer and the hourly backtest compare against the Cores' solar channel (`pv_total`), which has no fresh sample after 2026-10-15 01:55. What the routes read at the fetch, beside the last reading:

| Figure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| `calScoredDays` (`/api/forecast/probabilistic`) | **0** | 30 |
| `bandSigmaCal` | 1 — basis `uncalibrated` (the calibration never engaged) | 0.41 — basis `shrunk` |
| `realizedDailyErrHalfFrac` / `bandRealizedCoveragePct` | null / null | 0.257 / 83 |
| PV hindcast skill, 30 days (`/api/forecast-skill`) | null, no day held | MAE 6.18 kWh / 13.5%, `biasFactor` 1.07, `forecastDayR2` 0.65 |
| Hourly backtest (`/api/backtest/forecast`) | no score: it publishes n 168 with RMSE, MAE, bias and r² 0 (§6) | r² 0.567, MAE 791 Wh/h on 151 clean hours |

#### Load and the panel's own solar can be measured

The night-charge ledger grades each plan against the 24 hours after it. The load is the panel's measurement. The solar of a plan has come from the panel's per-slot readings since v1.204.0 (§4f), first on 11-10. Forecast-tier nights:

| Day-ahead error | 2026-10-15 → 12-29 | 2026-10-15 reading |
|---|---|---|
| Solar, MAE / bias | **0.067** / −0.031 (27 nights) | 0.089 / +0.005 (49 nights, the Cores' meter) |
| Solar, nights inside the band | **26 of 27** | 46 of 49 |
| Load, MAE / bias | **0.236** / −0.130 (73 nights) | 0.220 / −0.173 (51 nights) |
| Load, nights inside the band | **51 of 73** (70%) | 31 of 51 (61%) |

★ The solar row compares the panel with itself: the forecast is fitted on the panel's readings and graded on the same meter.

- It says how well a day was foretold (|error| median 0.05, 80th percentile 0.09), not whether the meter is right.
- The 7-day energy balance checks the meter (§4f), and the readiness gate keeps these nights apart (§3).

#### The load forecast is still too high, by less

★ Load came in under its P50 on 58 of the 73 nights. Of the 22 nights outside the band, 18 fell below P10 and 4 above P90.

| Plan month | Nights | Load P50 → actual (kWh/24 h) | Mean error | Inside the band |
|---|---|---|---|---|
| 10-15 → 10-31 | 17 | 59.2 → 47.2 | −0.18 | 13 |
| November | 30 | 46.0 → 37.5 | −0.16 | 19 |
| December, to 12-29 | 26 | 37.8 → 34.4 | −0.06 | 19 |

- The band's factor is **1.37** (1.35 on 2026-10-15) = 1 + the 80th-percentile |error| over 115 ledger rows. It is applied as P10 = P50/1.37 and P90 = P50 × 1.37.
- It admits errors from −0.27 to +0.37, and 74 of its own 115 errors (64%) fall inside it.

#### Component accuracy from the readiness gate

The gate's solar figures are frozen; its load figures still move. They come from `readiness.metrics`, over the 124 algo-v3 forecast-tier nights with a load verdict, plan dates 08-23 → 12-29:

| Metric | 2027-01-01 | 2026-10-15 | Reading |
|---|---|---|---|
| `pvMae` / `pvBias` | 0.089 / +0.005 | the same | **Frozen.** The newest solar verdict in it is of 10-13; the 38 since are set aside (`pvVerdictsSetAside` 39, with that of 09-27). |
| `pvBandCoverage` | 0.939 (46/49) | the same | Frozen, above the gate's 92% ceiling. |
| `loadMae` / `loadBias` | **0.230** / **−0.147** | 0.220 / −0.173 | Still toward over-forecast. |
| `loadBandCoverage` | **0.661** (82/124) | 0.608 (31/51) | Still below the 78% floor. |
| `bandCoveragePct` (joint; informational) | 61.2 | 61.2 | Frozen, over the 49 nights with a solar verdict. |

#### The advisor's basis gate reads the panel's band now

The Cores have no scored day of their own. A plan therefore asks the same `BASIS_MIN_BAND_COVERAGE = 0.78` of a band calibrated on the panel's readings.

- That band has rested on 23 to 29 scored days since 11-10 (26 at the end of December).
- Coverage refused three evenings: 12-15 (74%), 12-16 (70%) and 12-17 (77.8%). §3 lists what else was refused.

The calibrator can narrow a band and never widen one, and a `bandSigmaCal` of 1 has five meanings. How it works at these limits, and how it closed the basis gate on 2026-09-11, is in §2 of [`history/performance-record-3.md`](history/performance-record-3.md).

---

## 3. Night-charge advisor

#### State at the fetch (2027-01-01 16:15)

The advisor runs with objective cost, posture `auto` and a reserve floor of 16%. The write-readiness gate is `BLOCKED`, so `auto` runs as supervised: a charge is announced with a Cancel before it is written.

- Nothing above the floor is held for an outage since the plan of 2026-12-29 (`ARB_OUTAGE_CUSHION_HOURS` 0).
- The evening before a day with a 10:00–15:00 super off-peak window leaves the charge to that window (`ARB_COST_WINDOW`, v1.228.0 and v1.229.0).

#### Ledger rows 2026-10-15 → 12-31

Of 78 plans, 36 were carried out: 33 for cost and 3 for the outage cushion. All rows are `algo_version=3`: 38 `cost_arbitrage`, 5 `resilience_cushion`, 35 `none`.

| Plan month | Actuated | Superseded | `none` |
|---|---|---|---|
| 10-15 → 10-31 | 1 | 0 | 16 |
| November | 16 | 3 | 11 |
| December | 19 | 4 | 8 |

The superseded rows are Saturday plans, replaced on Sunday for the same Monday window.

**The 35 `none` rows:**

- **24 in a row, 10-16 → 11-08: no solar basis.** The Cores' readings had ended, no calibration day could be scored and every plan was refused. v1.203.0 (a plan on the outage cushion alone) armed again on 11-09, v1.204.0 (solar from the panel's readings) on 11-10.
- **6 with the panel's basis refused.** The 7-day energy balance refused 11-16, 12-01 and 12-02 (1.041, 1.059, 1.061); band coverage refused 12-15, 12-16 and 12-17 (§2). The cushion-only plan that stood in had nothing to buy on five of them and 0.46 kWh on the sixth.
- **2 Friday holds** (11-20, 11-27).
- **3 holiday evenings** with no cheap window ahead (12-24, 12-25, 12-31).

The basis was refused on 11-17, 12-11 and 12-13 as well, and there the plan without solar did charge. It also stood in on the superseded plans of 12-05 and 12-12.

**What limited the 36 actuated nights:**

| Limit | Nights |
|---|---|
| Binding cap | `requirement` 30, `evContention` 4, `chargePower` 2 |
| Ceiling basis | `pv-headroom` 30, `max-soc` 2, `pv-curtail` 1, none on the 3 cushion nights |

The outage cushion was 8.1–10.7 kWh on the plans of 11-09 → 12-28, against 12–26 kWh before, and is 0 on the two since.

#### Delivery meets the expected buy

★ At the median, charges deliver about what the plan expects and stay under its worst case. Since v1.187.22 a plan carries both figures: the islanded worst case its target is sized on, and the buy it expects.

The table covers the 33 cost charges since 2026-10-15, one of them the daytime charge below, all on the source-charge basis:

| Measure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| Delivered ÷ expected, median | **0.967** (mean 0.858, IQR 0.67–1.07) | — (the first such plan was 10-14) |
| Delivered ÷ worst case, median | **0.750** (mean 0.692, IQR 0.56–0.86, range 0–1.22) | 0.590 (8 nights) |
| Delivered − expected | median −0.43 kWh; \|difference\| median 2.62, 80th percentile 4.97; range −11.90 → +4.08 kWh | — |
| Sums of the 33 | expected 799.0, worst case 1,002.1, delivered 755.8, window import 880.6 kWh | — |
| Pool at the close against the target (32) | within 1 point on 21, lower on 6, higher on 5 | — |
| Window opens above the islanded start, median | **2.7 points** (36 nights, IQR 1.6–13.7) | 14.0 points (22 nights) |

The learner's statistic is 0.693 over 30 nights, floored to 1 (`buyDebiasFactor` 1, basis `measured`).

#### Switching, on-peak import and cost

- **Reserve:** raised and set back on all 36 actuated nights.
- **Force-charge OFF:** force-charge ran on 31 nights, from 11-10 on, and every OFF was verified: 25 at the target, 6 at the window close.
- **Force-charge ON:** the ledger holds its fate since v1.209.0. Of 23 nights every slot was verified on 20, six of them after a second order. On 12-04, 12-23 and 12-30 one slot was never verified.
- **On-peak import:** 0 kWh on 49 of the 50 governed rows since 2026-10-15 (`onpeak_basis = 'governed'`) and 0.22 kWh on the other, the on-peak of 12-18.
- **Cost:** `realized_cost_cents` on the 36 nights runs 0–889.91 ¢ (median 254.9 ¢), $118.15 together. It is energy only, from window open to close + 16 h, and not a bill. The counterfactual and savings columns are NULL, by design.
- **Whole-home grid coverage** (`grid_home_coverage_frac`) reads 0.90–1.0 on all 75 captured rows with a charge window, below 0.95 on four.

#### The first live daytime charge (12-30)

★ The first live daytime charge reached its 90% target with no on-peak import. The plan was of 2026-12-29, for the window 12-30 10:00–15:00.

| Time | Event |
|---|---|
| 10:00 | The window opened with the pool at 60%, against 58.9% expected |
| 10:00:48 | Reserve raised |
| 13:59:48 | Force-charge on, three slots (verified 14:00:48, no second order) |
| 14:38:48 | Force-charge off at the target (verified 14:39:48) |
| 15:00:48 | Reserve set back, pool at 90% |

- **Energy:** delivered 8.56 kWh, against 12.73 kWh expected and a worst case of 30.18 kWh.
- **Cost:** window import 12.16 kWh at 8.2 ¢, 99.7 ¢; on-peak import 0.
- **Forecast:** solar and load both ended inside their bands.
- **Readiness:** the plan stood on the panel's solar readings, so the gate keeps the night apart (`actuatedNightsMidday` 0).

#### The daytime preview before it

The preview (the shadow) records what a daytime charge would have done. It wrote a row on 75 evenings from 10-18 on, 49 of them before a day with a super off-peak window. Until v1.210.0 it had no solar basis while the Cores were silent.

From 11-26 to 12-29 there were 22 evenings before a day with that window. The preview would have charged on 16, the last of which ran live. It had no plan on 6, for a refused basis. Over the 16, at level 90%:

| kWh | Range | Median |
|---|---|---|
| Worst case | 21.3–48.7 | 29.6 |
| Expected | 11.5–42.2 | 15.9 |

The grid import under the held reserve was 0 on 15 of them and 3.71 kWh on one.

#### Write-readiness: blocked

The gate (v2, as of 2027-01-01 16:15) reads **`BLOCKED` (HARD), `writeReady = false`**.

| Criterion | 2027-01-01 | 2026-10-15 | Required |
|---|---|---|---|
| Scored actuated nights | **35** (`effectiveN` 37.36) | the same | ≥ 21 |
| Under-buy rate | **12.5%** — 2 of 16 measurable nights (19 excluded); `underBuyMeasurable` 1 | the same | ≤ 0.10 |
| Sizing bias (`buyBiasKwh`) | **+16.17 kWh** | the same | [0, 5] kWh |
| Band coverage | PV 93.9% over 49 nights, load **66.1%** over 124 | PV 93.9% over 49, load 60.8% over 51 | each marginal in [78%, 92%] over ≥ 14 |
| Engine-fault strikes | `activeStrikes` 0, `strikesMeasurable` 1, none set aside | 0, 1 (5 trajectory strikes set aside) | 0 |

**★ The evidence that blocks it is frozen.** A night planned or captured on the panel's readings is kept out of the actuated pool (`panelApart`, v1.204.0). With that it is out of the under-buy rate, the sizing bias and the PV figures. Its solar is forecast and graded on the same meter (§2).

- That is 41 nights so far (`panelApartNights`).
- The two under-buys are still those of 10-01 and 10-08. The rate reaches the cap at 2 of 20, and the four nights that takes must be measured by the Cores themselves.

**What the nights kept apart show.** 24 of them are actuated and scored.

- Their sizing bias is +1.6 kWh (median +2.3, standard deviation 12.5), inside [0, 5]. 9 of them fall below −0.5 kWh.
- `panelBasisUnderBuyNights` reads 10, with one night that was not actuated. It is a diagnostic and decides nothing.
- §6 says why the two criteria cannot pass together at that spread.

**Behind the block** the sizing bias and both band marginals would still hold the gate at `LEARNING`, as on 2026-10-15.

Recomputed offline from the ledger with the shipped `computeNightChargeReadiness`, every figure equals the live one.

---

## 4. Fleet health summary

★ **2027-01-01: there is no newer reading.** No pack has been read since about 2026-10-14 23:50, and the figures below are the last ones.

- `/api/degradation` holds no pack. An empty `/api/defective-packs` now means that none is read, not that none is defective.
- The night-charge plan takes the pool at 84.68 of 92.16 kWh: 0.9188 of nameplate, basis `min-known`, the lowest of the Cores' last measured ratios.
- What the panel itself reads of each battery has its own alarms (§6).

**The figures below** were measured 2026-10-15 17:57–18:02 MST.

- All five Cores had been offline per the EcoFlow cloud since 01:55 that morning (§6). The pack routes therefore report each Core's last live reading, from about 10-14 23:50.
- State of health, full-charge capacity and cycle counts move slowly enough for that reading to stand.
- 24 packs are tracked: 15 home (Cores 1, 2 and 5, five each) and 9 bench (Core 3 ×5, Core 4 ×4).

#### The defective pack has left the fleet (resolved)

The one confirmed defective pack was pulled for warranty on 2026-09-20, and the registry is empty. It sat in Core 4, an off-panel bench unit, so the home pool is unchanged: 15 packs on Cores 1, 2 and 5, 92.16 kWh nameplate.

- **Evidence:** the physical swap of 2026-08-20 had moved the pack from Core 3 to Core 4, and the fault followed it. That showed the chassis clean and the pack defective.
- **Readings:** SoC pinned at 1% against a sibling median of 86%, 1 W against 350 W, cell 31 at −115 mV.
- **Vendor's diagnosis:** two possible pack-side causes, a short circuit or a voltage-sampling module fault (error 533, which titles as "Inverter error" although the 5xx family is battery/BMS).
- **After the removal:** Core 4 renumbered its remaining four packs as slots 1–4 (CHANGELOG 1.172.0).
- **Registry:** `/api/defective-packs` held the pack on 2026-09-11. A confirmation retires after 48 h of absence (`DEFECTIVE_PACK_ABSENT_RETIRE_MS`). The registry was empty on 2026-10-11 and again on 2026-10-15.

#### Full-charge capacity against nameplate

The home packs last measured 94.40% of their design capacity. Two capacity figures exist, and they measure different things:

- **The panel's pool capacity** (`backupFullCapWh`, 92,160 Wh) is the nameplate sum and does not move with pack health. It adds its three sources' `fullCap`, 30,720 Wh each = five packs × 6,144 Wh.
- **The measured capacity** comes from each pack's battery-management system (`fullCapMah` against `designCapMah` 60,000 mAh). The home packs' figure is what `/api/runway` now uses (§4a).

| Home pool, 15 packs | 2026-09-11 12:00 (recorder) | 2026-10-15 |
|---|---|---|
| Full-charge / design | 0.9809 = 882,791 mAh ≈ 90.40 kWh | **0.9440** = 849,556 mAh ≈ **86.99 kWh** |
| Per pack | 95.45–99.80%, median 98.27% | 90.78–98.60%, median 94.19%, mean 94.40% |

kWh at the 102.4 V nominal. By Core on 2026-10-15:

| Core | Full-charge / design | Cycles |
|---|---|---|
| Core 1 | 92.87–94.94% | 138–182 |
| Core 2 | 90.78–92.64% | 143–179 |
| Core 5 | 96.27–98.60% | 47–59 |
| Core 3 (bench) | 91.53–100% | 29–33 |
| Core 4 (bench) | 98.43–98.62% | not stated |

Pack temperatures, recorded beside the home Cores' figures, were 28.4–33.1 °C.

#### The capacity loss came in three steps, not a slope

★ The −3.7 points came in three synchronized BMS recalibrations. Nothing has moved since 09-30.

| Date (2026) | Packs that stepped down |
|---|---|
| 09-18 11:38–12:23 | 12 packs on all three home Cores, at once |
| 09-29 15:32–15:43 | the packs of Cores 1 and 5 |
| 09-30 13:55–13:58 | the packs of Core 2, by 3.4 to 6.0 points each |

- These steps are the 0.981 / 0.970 / 0.959 / 0.944 capacity regimes of the §4a table.
- A BMS full-charge figure re-calibrates in steps like these, so each reading is a dated level, not a point on a trend.

#### Degradation engine

At the 2026-10-15 reading, one of 24 packs is `projecting`: Core 1 pack 4. It fades 9.97 ± 0.23 %/yr (r² 0.82 over 105 days), which reaches the 80% end of life in about 1.4 years (2028-03).

- The other 23 are `learning`. Core 2 pack 1 has a 13.32 %/yr fit at r² 0.27 and is not projected.
- Both fits run across the recalibration steps above.
- Peer outliers: 0.

#### Pack risk

At the 2026-10-15 reading, all 24 packs are tier `low` (`heuristic-v1`). Home scores run 2–10 (median 2). The highest are Core 2 pack 1 (10) and Core 1 pack 4 (8), both driven by the fade fit.

- Three factors have no data on any of the 24 packs: peer fade, internal resistance and coulombic efficiency. Together they carry 0.55 of the weight. Internal resistance is `learning` on every Core.
- A pack's score does not equal the sum of its weighted factors: Core 1 pack 4's add to 21 and it scores 8. That is not investigated here.

#### Cell-spread norms are not re-measured

The July figure for the wired fleet (3–6 mV at-rest spread on healthy packs) is **not carried forward**. It is stated here only as the prior reading: unrefreshed numbers do not become current by repetition.

---

## 4a. Runway replay backtest (measured 2026-10-11, v1.187.19; live check 2026-10-15)

The runway model stayed inside the ±3 % backtest gate on every night of a live check. The section moved unedited to [`history/performance-record-2.md`](history/performance-record-2.md) on 2026-11-09, to keep this record under its size limit.

- **Backtest:** the runway's hours against the pool's actual discharge on 30 clean spans.
- **Live check, three nights (10-12 → 10-14):** the model gave 56.96 kWh against 57.74 measured (0.986).
- ★ **2027-01-01: not run again.** The method needs each Core's own PV and AC input and the packs' summed charge, which end on 2026-10-15.

---

## 4b. Runtime cost of the analytics path (measured 2026-09-11)

One report, `/api/equipment-health`, held the single-threaded analytics worker for 9,007 ms per 10-min recompute, and v1.151.0 brought it to 96 ms. It was a head-of-line block, not a threading problem: load 0.22, 98.8% idle.

This was the first end-to-end latency measurement of the worker on the live host. The section moved unedited to [`history/performance-record-1.md`](history/performance-record-1.md) on 2026-10-26, to keep this record under its size limit.

---

## 4c. Runtime latency on the live host (measured 2026-10-13 → 10-15)

The add-on was listening about 3.3 s after its start, and a poll of the cloud took about 0.6 s at the median.

Taken from the add-on's own log lines on the reference deployment: a 4-core Raspberry Pi, Home Assistant OS, Node 22.22.2 with SQLite 3.48.0 in the add-on image.

- Window: 2026-10-13 18:06:09 → 10-15 17:52:59 MST (47.8 h, the journal's retention).
- Source: the Supervisor's add-on log, which spans containers. `docker logs` returns only the current container; for it the two feeds match line for line.
- Processes: three. One was already running at the start, v1.187.23 ran from 10-14 05:22 and v1.188.0 from 10-14 20:32.
- Probes: sent at 17:56–18:08 on 10-15, one request in flight at a time.

#### The Cores went offline inside the window

★ Poll figures after the break at 10-15 01:54:59 are not comparable with those before and are reported separately. `refreshAll` polls only the devices the cloud's list reports online, so a poll no longer fetches the five Cores.

- A 122-minute name-resolution outage (23:53 → 01:54) ended at that moment. The EcoFlow cloud's device list then marked the SHP2 and all five Cores offline.
- The SHP2 came back at 04:16:49 through its MQTT status topic and streamed from then on. The Cores stayed off to the end of the window.

| Recorder intake | Samples a minute |
|---|---|
| Before the break | 165–290 |
| 30-minute summaries, 02:08 to 04:34 | 121–176 |
| From the 05:04 summary on | a steady 125–126 (one 144, at 10:38) |

#### Boots

Two boots in the window:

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

- **Recorder.** The figures fall in the fast group of the 2026-10-11 reading. That reading put seven of ten boots (v1.187.3 → v1.187.14) at 31–42 ms with a seed of 23–36 ms, and the other three at 134–164 ms. What made those three slower is still not established. `PRAGMA optimize` still plans no `ANALYZE`.
- **First evaluation.** It is inside the 2026-10-11 range of 558–819 ms.
- **The 199 s is a design floor, not compute.** The alert set is trusted after a 180-s boot debounce from the first poll, plus at most one 20-s evaluation tick.

★ **The analytics alerts do not merge within 2.5 s.** The 2026-10-11 reading said they did; 2.5 s is the per-pass wait budget.

- On the 05:22 boot the four analytics alert feeds first delivered 22.4–29.9 s after the server started listening.
- The 20:32 boot logged no first-delivery line for any feed, so per-feed delivery cannot be read from it. Why the lines are missing is not established.
- That boot did log the feeds' cold reads and a set settled on a hydrated store, and the code logs a first delivery after a cold read.

**Earlier readings**

- Before v1.163.0 the boot `ANALYZE` alone took **9,725–12,374 ms** (about 99.7% of `createRecorder`).
- Before v1.186.0 the first full alarm pass waited on four analytics reports and took **63–105 s** (CHANGELOG 1.186.0).

#### The analytics worker is cold after a start

A boot-time consumer of an analytics report must retry and check the field it needs. A `try/catch` sees nothing wrong: an early report can resolve without an error.

- **Measured 2026-09-04**: a `selfConsumption` report requested at +0 s and +15 s resolved with no usable load figure. At +75 s it returned 4.35 kW.
- **2026-10-11 boot**: four reports timed out at +30 s and were retried once.
- **This window**: one report timeout in 47.8 h, `report:degradation` at 10-15 03:33:59. That is 2 min 21 s after the nightly backup window (03:30:32 → 03:31:38, 66 s). The proximity is timing only, and no cause is established.
- **Until v1.171.0**: the hourly charge-curve scan pinned the worker for **16–20 s every hour** (CHANGELOG 1.171.0).

#### REST poll duration

The medians are unchanged from the 2026-10-11 normal regime, and there is **no elevated regime** this time. No summary in 47.8 h had a p50 above 789 ms, across three processes.

One poll covers every listed-online device and runs every 60 s (`POLL_INTERVAL_MS`). At debug log level there is one summary per 30 successful polls (`poll duration over last 30 poll(s): p50 … p95 … max …`):

| Part (MST) | Summaries (polls) | p50 range (median) | p95 range (median) | Worst single poll |
|---|---|---|---|---|
| Cores online, 10-13 18:06 → 10-14 23:31 | 59 (1,770) | 438–789 ms (**632 ms**) | 484–2,139 ms (**842 ms**) | 3,440 ms |
| — the process before the 05:22 restart | 23 (690) | 603–789 ms (638 ms) | 700–2,139 ms (877 ms) | 3,440 ms |
| — v1.187.23 | 30 (900) | 438–682 ms (616.5 ms) | 484–1,715 ms (799 ms) | 2,146 ms |
| — v1.188.0 | 6 (180) | 635–691 ms (659 ms) | 744–1,087 ms (899 ms) | 1,562 ms |
| Cores offline, 10-15 02:03 → 17:34 (not comparable) | 32 (960) | 415–688 ms (566 ms) | 635–1,680 ms (812.5 ms) | 6,132 ms |
| *2026-10-11 reading, normal regime* | *51 (1,530)* | *568–912 ms (629 ms)* | *639–1,655 ms (886 ms)* | *3,137 ms* |
| *2026-10-11 reading, elevated (one v1.187.13 process, 10-10)* | *18 (540)* | *792–1,523 ms (1,064 ms)* | *1,325–2,086 ms (1,773 ms)* | *2,202 ms* |

- Three summaries went past the earlier p95 range (2,139, 1,715 and 1,680 ms).
- The worst poll, 6,132 ms at 06:21 on 10-15, is the only "poll slow" line in the window. A "clock sample rejected (rtt-inflated)" line 0.4 s before it places the delay in the cloud round-trip.
- The cause of the 10-10 elevated regime remains unestablished.

#### Poll failures

**123 polls failed**, all but one in the outage.

- 122 fall in 23:53 → 01:54: 118 name-resolution failures and 4 connect timeouts. One came at 02:21.
- Polls recovered in 609 and 1,369 ms.
- A failed poll never enters a summary, so the summary logged at 02:03 covers 152 minutes.

#### Slow requests

The log has **50 lines in 4 bursts, every one a dashboard load** (`slow request`, over 1 s).

| Burst (MST) | Requests | Range | Slowest |
|---|---|---|---|
| 10-13 21:31 | 13 | 1,474–8,540 ms | `/api/confidence` 8,540 ms |
| 10-14 18:53 | 6 | 1,562–1,908 ms | `/api/history` 1,908 ms |
| 10-14 19:11–19:13 | 25 | 1,694–6,606 ms | `/api/internal-resistance` 6,606 ms |
| 10-14 19:23 | 6 | 1,755–2,110 ms | `/api/confidence` 2,110 ms |

- By endpoint: `/api/history` 24 and `/api/confidence` 6.
- **Cause**: `/api/history` is served on the same single analytics worker as the report builds, so this is the head-of-line block of §4b. Requests in a burst finish within 14–16 ms of each other.
- During one dashboard session the process handled about 73 requests a minute.
- The v1.188.0 process logged no slow line, which shows only that no dashboard load was seen.

Probed one request at a time at 18:01–18:03:

- 19 endpoints, including a one-hour `/api/history`, took **9.5–19.7 ms** (median 12.7). Two calls each were equal, so every cache was warm.
- `/api/summary/today` took 48.5 / 50.8 ms.

#### Documentation tab and Changelog dialog

Serving these files was never the cost that cutting them down removed. That cost was on the browser's side, rendering the whole file on every open, which is not measured here.

| 10 GETs each through the Supervisor, 17:56 | Size | Min / median / max |
|---|---|---|
| Documentation | 28,151 B | 2.84 / 3.46 / 6.12 ms |
| Changelog | 23,302 B | 3.39 / 3.47 / 4.03 ms |

- Both are byte-identical to `DOCS.md` and `CHANGELOG.md` at 111247f.
- **Control**: at the same moment the same Supervisor served 580,588 B in 5.9 ms and files up to 32 KB in 2.5–2.9 ms.
- **The old files**: by the control's slope (about 2.5 ms plus 5.5 µs per KB) the old documentation would serve in about 9 ms and the old changelog in about 4 ms.

**The two cuts**

- v1.188.0 took the documentation from 1,171,496 B at the deployed v1.187.23 to 28,151 B (41.6×).
- v1.187.22 took the changelog from 329,715 to 20,909 B (15.8×). v1.188.0 grew it from 21,747 to 23,302 B.

#### Resources

The host was almost idle at the one moment read, 18:05–18:08:

| Measure | Figure |
|---|---|
| Container CPU, 12 samples | median 0.43% of a core, max 6.42% |
| Host | 95.7% idle, load average 0.25–0.86 on 4 cores |
| Host memory | 4,015 of 7,952 MB used |
| Server process | 291 MiB resident; peak 1.09 GiB since the 20:32 start, time unknown |
| Container in `docker stats` | 1.63–1.85 GiB, most of it SQLite page cache (285 MB anonymous against 2.13 GB file cache) |
| For trend, §4b (2026-09-11) | load 0.22, 98.8% idle, 3.7 GB used |

★ *2026-10-22 (§4d): this process started before the Cores went dark; one started while they were dark held its worker at about 37% of a core until v1.191.2.*

#### Database size

The live database is 3,350,618,112 B, with about 18.9 million samples and a write-ahead log of 7.6 MB. Samples retention is 1,825 days.

- **Snapshot**: the `/share` copy published by `VACUUM INTO` is 2,475,077,632 B and dated 2026-09-27. It was 14 days old at the 2026-10-11 boot and 18 days old on 10-15.
- **Left-over file**: a 1,917,849,600-B `analyze-probe.db` dated 2026-09-12 sits beside it. If `/share` is in the Home Assistant backups, it adds 1.92 GB to each.
- §4b's 1.72 GB is a September copy.

---

## 4d. The day forecast rebuilt on every read while every Core was dark (measured 2026-10-22 → 10-23)

With every Core dark, v1.191.1 rebuilt the day forecast on every read and held the analytics worker at **36.7% of a core**. v1.191.2 fixed it: 1.80% on the same Pi.

**Conditions.** The reference Pi (§4c) ran **v1.191.1** from 14:23 MST on 10-22. The EcoFlow cloud had listed all five Cores offline since 10-15 01:55. All reads were read-only:

- per-thread CPU time (`docker top` every 30 s, 16:44:54 → 16:54:54);
- GETs one at a time (16:49:51 → 16:51:41);
- the add-on log.

| Measured on the Pi | v1.191.1 | v1.191.2 |
|---|---|---|
| Analytics worker | **36.7% of a core** (220 s in 600 s; the main thread 2 s) | **1.80%** (21 min 50 s of CPU in 20 h 12 min) |
| `/api/forecast`, `/api/forecast-skill`, `/api/confidence`, `/api/runway` | **1.60–1.62 s** each | **10–15 ms** |
| `/api/ha-state` | 3.03 and 3.64 s | 17 ms |
| `slow request` lines | **84** in 2 h 29 min | **none** from the start to 17:37 on 10-23 |

- **v1.191.2** ran from 21:25 MST on 10-22, read to 17:37 on 10-23, with every Core still dark. The replay's 0.46% (below) scales to about 1.5% on the Pi.
- On v1.191.1, reads that need no forecast queued behind a rebuild for up to 2.97 s.
- **The 84 slow lines** (§4c: 50 in 47.8 h) were a dashboard load at the start (23, up to 5.2 s), then the dashboard's and Home Assistant's reads, `/api/ha-state` up to 5.2 s.
- **§4c's 0.43%**: that process started before the Cores went dark. Projections survive a cloud-offline transition, so it kept its cached forecast.

#### Cause

`computeDayForecastUncached` cached only with a projected Core (`dpus.length > 0`), and a process started with every Core dark had none.

- Projections live in memory, and a Core the cloud lists offline is never polled.
- The forecast was complete all the same, from the panel's load and each connected Core's own recorded PV.
- Every forecast-dependent report paid a rebuild, about 13 a minute from the alarm monitor, MQTT, the runway ticks and the self-warm. The caches keyed on the forecast's `generatedAt` never hit.
- Not a regression: v1.188.1 to v1.191.1 replay at 10.6–11.1% alike.

#### Replay

v1.191.2 cuts the worker's CPU from 10.63% to 0.46% in a replay of the production schedule.

- Setup: the real worker and client on an APFS clone of the `/share` snapshot (data to 10-18 19:01 MST), the live device snapshot moved to that clock, a 300-s window.
- Machine: Apple M5, Node 26.0.0, where a rebuild takes 0.48 s against the Pi's 1.6 s.
- Control: projects the panel's Cores.

| Replay | v1.191.1, dark | v1.191.2, dark | Control, before → after |
|---|---|---|---|
| Worker CPU | **10.63%** | **0.46%** | 0.15% → 0.15% |
| `forecastAlerts` feed, mean / max (budget 2.5 s) | 943 / **1,496 ms** | 13 / 186 ms | 14 / 186 → 14 / 185 ms |
| Slowest MQTT report, mean / max | 1,489 / 1,776 ms | 107 / 150 ms | 12 / 102 → 12 / 103 ms |
| Eight forecast-dependent reports, one warm pass | **3,960 ms** | 40 ms | 38 → 38 ms |
| One forecast build, warm | 480–486 ms | 267–273 ms | cached |

- v1.191.2 also caches on the projected house panel. It rebuilds when the re-added dark Cores change or a Core's first reading turns pending.
- Each dark Core's PV is read once per build.
- Built at a frozen instant, the dark and control forecasts are byte-identical to v1.191.1's.

## 4e. Self-consumption, carbon and tariff while every Core is dark (measured 2026-10-26)

v1.191.3 cut the worker's load with every Core dark from 207 to 80 ms a minute in a replay of `dense11` (below).

After v1.191.2 (§4d) three reports were still rebuilt on every read with every Core dark, each about 2.2 times a minute:

- **Self-consumption**: cached only with a projected Core (v0.15.13), and read again inside carbon.
- **Carbon and tariff**: cached only with one, as their `basisComplete` says.

#### Method

No live read: synthetic databases, placeholder serials.

- Read through the real read-only recorder and the worker's report chokepoint.
- A frozen clock stepped through 10 min of the production schedule after one uncounted warm pass.
- Apple M5, Node 26; the Pi is about 3.3 times slower (§4d). Replay figures are the mean of two runs.

| Database | Content |
|---|---|
| `dense11` | 45 days, 7.1 M samples at 10–30 s, the Cores silent for 11 days |
| `dense0` | the Cores recorded to the end |
| `dark11` | 120 days at the base cadence, silent for 11 days |

#### Results

| `dense11` / `dense0` / `dark11`, every Core dark | v1.191.2 | v1.191.3 |
|---|---|---|
| One tariff rebuild (median of 21) | 52.6 / 39.7 / 39.2 ms | 33.1 / 32.6 / 20.1 ms |
| One self-consumption rebuild | 19.9 / 41.4 / 11.3 ms | cached |
| Replay, worker ms a minute | **207** / 274 / 143 | **80** / 77 / 49 |
| Replay with self-consumption cached, the tariff unchanged | — | 123 / 92 / 94 |

- **Control** (`dense11`, every Core projected): stays at 9.4 ms a minute.
- **Flapping, projected fleet**: with one Core leaving and rejoining the source list every 30 s, it goes from 767 to 807 ms a minute. On the dark fleet the same flapping falls from 388 to 295.
- **Why it rises**: the day forecast already rebuilt on each change (§4d), and self-consumption now does too (38 ms a minute). v1.191.2 served the entry from before the change for up to 15 min.
- **Same answers**: self-consumption, carbon and tariff are byte-identical to v1.191.2's (`darkFleetEnergyIdentity.test.ts`).

#### On the Pi

- **Expected**, scaled from `dense11`: 127 ms a minute less is about 0.7% of a Pi core. With every Core still dark the worker's 1.80% (§4d) should fall to about 1.1%.
- **Measured** after the release: 0.73% (4:44 of CPU over 10 h 45 min, 2026-10-27), from 1.6–1.7%.

#### Reading a report's own cache before the forecast (declined)

The order saves no forecast build: the forecast read is a cache hit since v1.191.2, 0.45 µs over a bare await (M5).

- 300 random-phase 2-h runs of the schedule give 4.00 forecast builds per 2 h in either order.
- Only a variant that serves a skill, band or multi-day entry scored on a superseded forecast saves a recompute. In that simulation it served one for up to 4,380 s of 7,200 s, against the v1.186.5 rule.

---

## 4f. The panel-measured solar basis: the 7-day energy balance on the record (measured 2026-11-09; the line's figures again at 1.05 on 2026-11-17; on the refitted night terms 2026-12-02)

The check refused no honest week of readings that had enough days. It refused a planted over-read of 10% on every slot after at most 5 accepted nights.

#### What the check is

While the house Cores are dark on the vendor cloud, the night plan may take its solar from the house panel's own per-slot reading of each Core's chargers (`src{n}_pv_w`). A 7-day full-day energy balance must pass first.

- **Agreement, not accuracy.** The check is **agreement with the plant's measured energy balance, not an accuracy**. It bounds a reading from above, and a sustained over-read below its blind band is not caught.
- **The line.** The reading is refused above the week's line (strict): 1.05, or 1 + 630 Wh a slot-day ÷ the estimate where that is higher (v1.212.0). From v1.204.0 through v1.207.0 the line was 1.04.
- **Nights.** Their truth is 0, and they are only able to lower the estimate.

Per slot, the balance sets the reading against what the plant's own metered flows account for:

- the slot's %-energy change on the panel's per-source capacity;
- AC out and AC in, through constants measured per slot and Core against that Core's own solar meter;
- standing terms. Since v1.211.0 the night terms are refitted on the panel's own nights of [E−42, E−15], and the daylight battery energy is read at the scale those nights show.

Engine: chapter 15 part 5, "The panel-measured solar basis".

#### Conditions

The recorder snapshot published 2026-11-06 18:05 MST, opened read-only. Whole days run through 11-05: 11-06 is partial, and 11-07 → 11-09 are not in it.

- Capacity: each slot's is the panel's own `fullCap` (nameplate, 30,720 Wh).
- Constants: fitted on the whole days the membership record vouches for (from 2026-08-21).
- As-of rule: whole days up to the evening before.
- The Core-era windows are in sample (the constants were fitted on their days); the dark-era windows are not.

| Constants, 51 whole days a slot | `c_d` | `c_n` | `g` |
|---|---|---|---|
| Slot 1 | 1.0787 | 1.0920 | 0.9362 |
| Slot 2 | 1.0904 | 1.1011 | 0.9498 |
| Slot 3 | 1.0586 | 1.1412 | 0.9300 |

#### Honest readings pass

The present check refused no honest week that had enough days.

| Measure | Figure |
|---|---|
| Core-era windows (in sample) | 45, 0.9900–1.0291; none above 1.05, nor above 1.04 |
| Dark evenings 10-16 → 10-27 | refused: fewer than 7 whole days of readings (0–6, counted from 10-20) |
| Dark evenings 10-28 → 11-07 | pass, 0.9789–1.0205 (0.9882–1.0285 before); none refused; 24–27 usable nights a slot |
| Night residual, evening of 11-01 | −0.95 kWh a night on the refit; −1.65 on the Core fit's night terms |
| Recorder's extract to 2026-12-02 (36 dark evenings 10-28 → 12-02) | none refused; 0.9765–1.0290; with the allowance none of 38 to 12-04 |
| Its week to 11-30 | 1.0290; 1.0590 on the Core fit's night terms, which refused 12-01 and 12-02 |

#### Over-reads: what the check catches

A planted over-read of 10% or 25% on every slot was refused from every start, after at most 5 accepted nights. One of 3% can pass to the end of the test.

| Blind band (line ÷ R − 1) | Evening of 11-01 | Evenings 10-28 → 11-07 |
|---|---|---|
| Now | 3.5% | 3.1–7.3% |
| Before v1.212.0 | – | 2.9–7.3% |
| At 1.04 | 2.6% | 1.9–6.2% |

**Every slot, from 8 starting evenings** (10-27 → 11-03; G6 blind). Cells: how many starts it was refused from by 11-07, and the accepted nights before. A dash means no separate figure.

| Over-read | Now | Before v1.212.0 | At 1.04 |
|---|---|---|---|
| ×1.03 | none | – | 1 |
| ×1.05 | 5, after 5–8 | after 5–7 | 7 |
| ×1.10 | 8, after 2–5 | after 2–4 | 8, after 2–4 |
| ×1.25 | 8, after 1–2 | – | 8, after 0–2 |

**Every field day, from 10-20.** Cells: the first refused evening.

| Over-read | Now | Before v1.212.0 | At 1.04 |
|---|---|---|---|
| ×1.03 | 11-03 (11-02 reads 1.0511 on a line of 1.0520) | 11-02 | 11-01 |
| ×1.05 | 11-01 | – | 10-30 |
| ×1.10 and ×1.25 | the first evening | – | – |

**One slot only, from the 8 starts**

- ×1.10 was refused from none of 8 (3 at 1.04).
- ×1.25 was refused on slot 1 or 3 from 8 and on slot 2 from 7 (after 2–6; from 8 before v1.212.0).

**The recorder's extract, from 12 evenings** (10-20 → 11-24), at the 1.05 line alone. Cells: the accepted nights before the refusal.

| Planted on | ×1.03 | ×1.05 | ×1.08 | ×1.10 | ×1.15 | ×1.25 |
|---|---|---|---|---|---|---|
| Every slot | 5–13 | 4–8 | 0–6 | 0–5 | – | – |
| Slot 3 alone | – | – | 5–13 | – | 4–7 | 0–5 |

With every percent read ×1.03, the honest worst week is 1.0331 and ×1.05 is refused after 4–9.

#### Energy bridge and cost

- **The energy bridge's check at nameplate capacity (G3)**: 0 revocations. The lowest was 0.828 of the bound (slot 3, 11-02), under the 0.85 line for less than its one-hour hold.
- **Until v1.207.0** the bridge fell to nameplate capacity 45 days after a Core's last pack rows, due 2026-11-29 for this outage.
- **Worker cost** on a development machine: 0.91 s and 582k rows cold, 3 ms warm, 10 ms and 12k rows the next evening. The add-on's host is to be measured.

#### Availability

The share of refused nights is not measured for the present check. The round-2 critique's resampled shares (chapter 15 part 5, "Availability") were measured at the 1.04 line on the Core fit's night terms, and not again at 1.05, on the night refit or with the low-solar allowance.

Each refusal is v1.203.0's plan: the cushion-only plan, or before a long gap its long-gap fill. The outage line is the same either way.

#### What it writes

On the 9 nights a replay accepts the panel's solar (10-28 → 11-05), the plan arms the 50% reserve with a cost force-charge toward 67.7–90%, decided at 21:30. v1.203.0 armed 29–30% or nothing there, except on Friday 10-30.

**How it was replayed**

- The recorded nights ran through the real planner and actuator: cost mode, ceiling 90, floor 16, ×0.944, 270 W (`panelPvReplay.test.ts`).
- The verdict and the selection are this release's, recomputed at 21:30, 22:30 and 00:30.
- The solar band is round 2's planning band on the panel-measured basis, built by a probe on first-write GHI and held all night. The worker's planning layer was not replayed, for want of the record's weather.

**Night by night**

- **The 12 refused nights** arm exactly v1.203.0's writes, decided at 21:30 (v1.213.0).
- **Friday 10-30** gets the solar-headroom ceiling, 79.1%. v1.203.0 armed 50% toward the long-gap fill to 90.
- **Saturday 10-31**: its 90% is superseded by Sunday's 71.7% for the Monday window both share, so it is never written.

| kWh, Saturday's superseded arm dropped | Sized | Expected | v1.203.0 sized | v1.203.0 expected |
|---|---|---|---|---|
| The panel nights | 314.74 | 273.43 | 88.02 | 28.82 |
| All 21 nights | 508.29 | 360.87 | 307.93 | 123.95 |

**If the solar band is off**

- **By 5%:** a ±5% band moves each fill by up to about 2 points, except the fills on the 90 ceiling (10-29, and the superseded 10-31), which do not move, and the panel-night sums about 9–11 kWh; the reserve writes (50) and the line do not move with the band from ×0.95 through ×1.4.
- **By more:** no reserve write moves up to ×1.4, and at ×1.5 three writes fall (11-01 and 11-02 to 49, 11-04 to none) while the line still does not move.

**If the panel over-reads**

- On the planning band alone (the balance's verdict held), a field reading ×1.05 to ×1.25 moves no reserve write and no line.
- **An over-read on every day:** planted on the record itself from 10-20 (the panel's daily total scaled alike), the balance refuses ×1.10 and ×1.25 from the first evening, ×1.05 after 4 accepted nights (2 at the 1.04 line of v1.204.0 to v1.207.0) and ×1.03 after 6 (5 before v1.212.0, 4 at the 1.04 line).
- **What a refused night then writes:** v1.203.0's plan, with a reserve write of 29–30% or none instead of 50 on every night but Friday 10-30, whose fill rises from 79.1 to 90.
- Where 11-02 is refused (×1.05 and above), resilience 11-02 is 30% instead of nothing. The outage line is unmoved.
- **The same over-read from a later evening on:** Planted from another recorded evening (each of 10-27 → 11-03), it was accepted on up to 8, 5 and 2 nights (×1.05, ×1.10, ×1.25; 7, 4 and 2 before v1.212.0) before the balance refused it or the replay ended (11-05), and ×1.03 on every night to the replay's end from every start (up to 9); every accepted write was 50 and the line never moved.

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
| 2026-09-05 | v1.130.0 release post-mortem | **1, process** | The release **silently did not happen** while every workflow was green; details below |
| 2026-09-05 | Five unearned signals | **5 confirmed** | v1.131.0: each was a detector or status field that **could not report what it claimed**; details below |
| 2026-09-05 | Live verification of v1.131.0 | **1** | v1.131.1/.2: the standby fix was **necessary and not sufficient**; details below |
| 2026-09-06 | Weekend-arbitrage investigation — 171 agents, every claim faced 3 adversarial verifiers | **23 survived, 32 refuted, 25 unresolved** | The Friday 0 kWh buy was correct; six legibility fixes → v1.132.0; details below |
| 2026-09-07 | Engine/UI review cycle F1–F12, shipped in two authorised batches | F1–F6 then F7–F12 confirmed | v1.134.0 → v1.144.0: the Energy page could finally show money; details below |
| 2026-09-08 | False "EcoFlow data restored" push — root-caused from the log ring | **1 critical attribution defect** | v1.138.0, v1.139.0: the push had announced the recovery of telemetry that had never arrived; details below |
| 2026-09-10 | Cloud-shadow investigation — settled statically, then measured | **1 confirmed, mechanism established** | v1.142.0, v1.143.0: the EcoFlow cloud can serve a **stale shadow**; details below |
| 2026-09-10 | Log audit round 2 — 6 families, adversarial verification | 83 raw → **27 survived**, 22 refuted | v1.145.0–v1.148.0: one status family was 84% of all push volume; details below |
| 2026-09-11 | Documentation freshness + GitHub surface audit | **2 doc-correctness defects, 1 engine defect** | v1.149.0: DOCS.md had stated the advisor's basis gate wrongly; details below |
| 2026-09-13 → 09-15 | Six-lens log audit — 15 agents, every finding adversarially verified | **4 confirmed** | v1.158.0 fixed three notification defects (headline: a held message-rate collapse on an idle pack still paged after the session had already recovered); the fourth is recorded. |
| 2026-09-17 | Force-charge past the 50% reserve ceiling — 28-agent adversarial review before first run | **4 defects fixed before it ever ran** | v1.165.0. Headline: the first cut stopped re-issuing the OFF after ~18 min, which could have left force-charge on into the 16:00 on-peak; the OFF is now re-issued every 15 min while it reads on, and its escalation is spoken. |
| 2026-09-20 | Log audit | Findings shipped in two releases | v1.171.0 (the hourly pack scan pinned the analytics worker 16–20 s every hour) and v1.171.1 (a prior night's arm could fire against tonight's decision; an EcoFlow "success with no data" wiped every Core's quota and pushed a false all-clear). |
| 2026-09-22 | Dashboard audit | All findings shipped | v1.175.0 → v1.183.0 (e.g. the LIVE pill read green through a cloud outage; "Comfortable" was shown when nothing had been projected). |
| 2026-09-24 | Production log review | Confirmed findings shipped | v1.186.0. Headline: the readiness gate counted every cost-mode night as an engine fault, so `auto` could never act (§3); the first alarm pass after a start waited 63–105 s on analytics (§4c). |
| 2026-10-03 | Production log review | Confirmed findings shipped | v1.187.10: October priced at winter rates (billing-cycle seasons), a cloud "offline" flag held while the Core's data still flows, a frozen panel reading published as unknown, pack end-of-life dated again, the info tier no longer evicted on arrival (§1). |
| 2026-10-10 | Mutation-harness conversion to the parallel runner (PR #509) | **1 lost pin found** | Running every harness again surfaced `mutate-analytics-worker` xi as an equivalent mutant: v1.187.10 had moved the guard it pinned into `publishReadiness`. Re-pointed; 12/12. ★ A release that moves a guard can silently turn its mutant equivalent — rerun the harnesses after one. |
| 2026-10-11 | AppArmor profile review — complain-mode profiling of the running add-on and of an isolated boot | Profile narrowed | v1.187.15: two capabilities instead of ten, socket families limited to those in use, `/etc`, `/package`, `/command` and persistent `/var` subtrees write-locked; pinned by `apparmorProfile.test.ts` and `mutate-v1187-15.mjs`. |
| 2026-10-11 | Documentation and security review — README, SECURITY.md, DOCS.md and `docs/` read against the code | 2 write routes without the write gate, 3 workflow steps on a floating action tag, 1 anchor-checker blind spot; ~375 documentation corrections | v1.187.16: `POST /api/alerts/outcome` and `POST /api/energy-history/backfill` gated, and every write route pinned by `writeRoutesGated.test.ts` (harness `mutate-v1187-16.mjs`); the last three actions pinned to commit SHAs; `check-mutant-anchors.mjs` reads `.txt` targets, so the AppArmor harness's anchors are checked in CI; DOCS.md chapter 12 reassembled from its scattered addenda. |
| 2026-10-11 → 10-12 | Reviews of v1.187.17–v1.187.19: the workflow action pins (four lenses); fleet shape, the worker's boot basis and the release reconciler (three lenses each, the last two re-reviewed); the runway's measured basis (three lenses, then a final review). A skeptic per finding | 62 raw → **50 confirmed**, 12 refuted | Both headline defects were caught before merge; details below |
| 2026-10-12 | Production log review, 10-10 18:07 → 10-12 10:10 (three lenses: warnings, boots, Supervisor; a skeptic per finding), two-lens reviews of each fix over two rounds, an integration review of the merged tree, and a same-day follow-up to 19:35 | 36 raw → **31 confirmed** | v1.187.20, v1.187.21: four defects and one wrongly spoken warning fixed; details below |
| 2026-10-13 → 10-14 | Production log review, 10-12 19:30 → 10-13 16:50, and reviews of fixes A–D | 3 defects + 1 requested change. Reviews: 60 raw → **55 confirmed** (a finding raised by two lenses counts twice), 5 refuted | v1.187.22, v1.187.23: a false spoken charge level and a misleading purchase figure corrected; details below |
| 2026-10-13 → 10-14 | Documentation restructure: planning (12 agents, ending in a completeness critic and a revision), five commits, then a five-lens review (fact-check against the code, loss audit, links and rendering, public register, CI/CodeQL/harness) with a skeptic per finding, one fix round and a recheck | Plan: **16 critic gaps**, all closed in the revision. Review: 15 raw → **13 confirmed** (12 distinct, 4 medium), 2 refuted; the recheck closed all 13 | v1.188.0: the Documentation tab is now an operator guide, not the manual; details below |
| 2026-10-14 | Live verification of v1.187.23 (deployed 05:22) and log review to 18:13; then the first arm with an expected figure, 21:32 under v1.188.0 | **0 defects** | The start was clean, and the first plan armed with an expected figure; details below |
| 2026-10-14 | Design: winter cost charging moved to the tariff's 10:00–15:00 super off-peak window, with overnight kept as an outage-backup leg. 12 agents: 5 code maps, 2 competing designs, 2 judges (safety, operator), synthesis, a completeness critic, revision | **15 critic gaps**, all closed in the revision | No code then; shadow since v1.189.0; details below |
| 2026-10-18 → 10-19 | Held readings of offline Cores; the end of the night-charge write; the LAN console | An offline Core's last values were recorded as fresh samples (§6) | v1.188.1 records only fresh readings; details below |
| 2026-10-22 → 10-30 | Any home by options; the cost of rebuilding reports while every Core is offline; lifetime counters | Measured on the live host and by replay (§4d, §4e) | v1.191.0 to v1.193.0: the options describe the home; details below |
| 2026-10-31 → 11-09 | The planner's physics and the outage line | With the Cores dark every plan was refused for its solar basis, and from 10-16 nothing charged overnight (§3) | v1.194.0 to v1.203.0: a plan can rest on the cushion alone while the solar basis is refused; details below |
| 2026-11-10 → 12-06 | The plan's solar from the panel's own readings, admitted by a 7-day energy balance (§4f) | The balance refused the evenings of 11-16, 11-17, 12-01, 12-02 and 12-05 (§3). The panel's feed stalled again on a session 8.3 h old, so the session's age is not the cause | v1.204.0 (123 mutants); the line from 1.04 to 1.05 (v1.207.1); night terms refitted on the panel's own nights (v1.211.0); an allowance for a low-solar week (v1.212.0). The daily session rebuild of v1.210.3 was removed in v1.211.0. |
| 2026-11-20 → 11-23 | A Core out of the backup pool; the fate of the force-charge's ON | One Core was out of the pool for 44.5 h, and no alarm came; details below | v1.208.0 raises an alarm, and a notice at the return (385 mutants). v1.209.0: the force-charge follows the pool, and the ledger records what became of the ON (244, 183 and 143 mutants in three harnesses). |
| 2026-12-10 → 12-16 | The evening notice, the switch-on of the force-charge, Home Assistant's Energy settings, the batteries' energy by source | A failed push cancelled the night's charge; over 21 nights a slot missed the first ON on 10 of the 20 that force-charged; three review rounds of the source counters, each with corrections; three fixes from the log review of 12-15 | v1.213.0 arms on either channel; details below |
| 2026-12-21 → 12-22 | What the panel can say while the Cores are silent | Gaps left by the silent Cores, not review findings | v1.217.0: the panel's card says when its reading is not fresh (158 mutants). v1.218.0: a solar forecast from the panel's readings (144). v1.219.0: a battery temperature alarm from the slot's reading. v1.220.0: the runway counts the panel's solar (104). |
| 2026-12-23 → 12-28 | Alert delivery: changes overnight, restarts, a panel outage, old answers of the cloud | Over 40 random days 37 alerts that rose at a restart were never announced (none since v1.220.2). Each finding was reproduced by a second reader, and two changes were withdrawn after review (v1.220.3) | v1.220.1 to v1.226.0: the charge-level ladder is carried through a panel outage, but not while the Cores are silent; details below |
| 2026-12-28 → 12-31 | The cost charge in the daytime, and how a charge ends | Switching night charging off left a raised reserve in the panel | v1.227.0 to v1.229.1: the cost charge can run in the daytime, off as shipped; details below |
| 2026-12-31 → 2027-01-01 | Faults of the equipment, and short drops of the panel's connection | An error code of a battery unit was announced once and then stood for days on a list; a drop of seconds announced every critical of the panel again | v1.229.3 to v1.230.1: an equipment fault is repeated until it is acknowledged; details below |

The pattern this table exists to preserve:

- Findings are only counted after independent adversarial verification.
- Safety-direction findings (under-buy, optimistic runway, silenced alarms) ship with regression tests pinning the failure.
- Reviews of fixes have repeatedly found real defects: the 07-20 second pass, the v1.26 in-review catch, the v1.131.1 live check. So post-merge review remains part of the pipeline, not a formality.

#### What the 2026-09 cycle added

*Silence and correctness are indistinguishable from outside*, and that defeats review. Empty states therefore now say which empty they are, rather than rendering blank: `blockedReason`, `arm_disposition`, `cost_ceiling_basis`, `standbyBlockedReason`.

- Three findings had this shape: a release that never ran, a detector that never fired, and a ledger row that filed an impossible night as a quiet one.
- All three presented as healthy, and survived because there was nothing to disagree with.
- Two were caught only by **querying the device after shipping a fix that reviewed as correct**.

#### What the 2026-10 cycle added

The most consequential finding was correct code under a wrong label. The night-charge figure announced on 10-12 was the worst case the target is sized on, computed as designed but presented as the purchase.

- The fix changed no sizing value, only what each line states.
- The final review then audited every spoken and pushed number against the quantity the system acts on, and found six more.
- Two findings were checks that could not fail. The documentation write-list rule passed on prose, and the v1.187.21 control test passed on cases other than the one it named.
- Across the cycle 173 raw findings went to a skeptic and 24 (14%) were refuted, against 32 of 80 and 22 of 83 in the September audits above.

#### What the cycles to 2027-01-01 added

The release before became the reference: eight releases from v1.220.2 to v1.228.0 also ran beside it on the same input. The release notes say what differed, so "nothing else changed" is a count that can be checked.

- The input was 40 to 3,600 random days of alerts, 1,600 random outages, 320,892 states of the panel, and 480 and 500 random nights.
- v1.221.0 was also run against a second program written from the reference chapter alone: 4,700 random scripts, no difference.

#### Committed mutation harnesses

**186 harnesses, with 10,383 anchor-asserted mutants (deliberate faults), at v1.230.1**; the CI-checked current figure is the one in `README.md`.

| Reading | Harnesses | Mutants |
|---|---|---|
| v1.188.0 | 107 | 2,529 |
| v1.187.16 | 91 | 1,867 |
| v1.187.15 | 90 | 1,861 |
| 2026-09-11 | 30 | 203 |
| before that | 17 | 102 |

- `scripts/check-mutant-anchors.mjs` validates them in CI. A harness whose anchors stop matching does not fail, it stops running, and then reads exactly like a clean one.
- Two harnesses recorded a **removed** mutant with its reasoning, rather than leaving a permanent false survivor in the count. One was provably equivalent; one needs a state the suite cannot construct.
- Since 2026-10-10 every harness runs its mutants in parallel, each in a private copy of the tree (§7).

★ **A harness result is meaningless against a red tree.** A red baseline kills every mutant for free, and the number reads identically to a genuine clean sweep. Twice in the 2026-09 cycle a harness reported a full kill count while two tests were already failing. Confirming `0 fail` before reading any harness result is now part of the procedure, not a courtesy.

### 5.1 Details of single reviews

#### 2026-09-05: v1.130.0 release post-mortem

- The merge carried the code and CHANGELOG but not the `config.yaml` bump. `tag-release.yml` was then paths-filtered on that one file, so there was no tag, no image and no release.
- Guard shipped: `scripts/check-release-pr.py`, verified against the tree that failed.
- Since 2026-10-11 `tag-release.yml` runs on every push to `main` and fails a `Release vX` merge that changed no version.

#### 2026-09-05: Five unearned signals

- Inverter standby was ANDed off against a whole-house gate no occupied house satisfies.
- The night-charge revert closed on a cloud ACK.
- The rate-collapse detector never sampled a silent device.
- The alert-telemetry exemplar paired one device's title with another's id.
- A dead push channel reported no failures.
- 16/16 mutants.

#### 2026-09-05: Live verification of v1.131.0

- The standby fix was not sufficient: `ac_out` reads 0 on all five Cores because the DPUs feed the house through the SHP2 link, not their own AC output port.
- An honest empty state (`blockedReason`) shipped rather than an improvised re-point.
- The new field then **contradicted the release note that introduced it**, corrected in v1.131.2.

#### 2026-09-06: Weekend-arbitrage investigation

- The refutation rate is the point: more claims died than survived.
- The weekend gap is **~$25–42/yr**. All weekend hours are off-peak, so the spread is 1.77 c/kWh; it is not an on-peak displacement problem.
- A Thursday top-off **cannot** help: the usable band is 68.2 kWh, the draw ~105 kWh/day.
- The six legibility fixes: 8/8 mutants.

#### 2026-09-07: Engine/UI review cycle F1–F12

- The DB snapshot says how old it is, and the discovery table stopped lying about what it published.
- v1.141.1 was a same-day **correction**. The `object_id` of v1.141.0 was inert: HA mints the entity id from the *name*, so the rename never reached the twelve circuit sensors.

#### 2026-09-08: False "EcoFlow data restored" push

- The device went OFFLINE at 15:52:31.591 and the "restored" push fired at 15:52:31.893, **302 ms later**.
- `lastUpdated: 0` for that SN proved no quota fetch had ever succeeded.
- v1.138.0 fixed the attribution: `refreshAll` now returns `{attemptedSns, failedSns}`.
- v1.139.0 **deleted the doorbell entirely** once it was settled that error 1006 is product-class. A build-failing pin keeps it from returning.

#### 2026-09-10: Cloud-shadow investigation

- A stale shadow is a 200 OK carrying a byte-identical replay of the previous body. It disarmed every freshness gate keyed on "the request succeeded".
- The mechanism was read first: `setDeviceQuota` replaces wholesale; no cache/ETag; MQTT translation is DPU-only. Then a 12-channel witness vector was measured across 1,558 minutes.
- v1.142.0 added `contentStaleSinceMs` and the shadow witness. v1.143.0 carried the sticky clocks through the 60-s rebuild.

#### 2026-09-10: Log audit round 2

- The refutation rate is again the point.
- The log ring **is** the incident window (~53 h reach).
- A per-poll success line was 32.5% of log bytes and became a periodic p50/p95/max summary.
- `basisBlockedBy` now names which basis gate closed.
- ★ **A claim made earlier in this cycle was falsified.** Two releases had been justified by a forensic-reach argument that required `LOG_LEVEL=debug` to be off, and the earlier review notes recorded it as standing.

#### 2026-09-11: Documentation freshness

- DOCS.md gave the basis gate as `≥ 0.9`. `PERFORMANCE.md` had **found and corrected the identical error in its own text on 2026-09-06**, while the normative reference it was measured against went untouched for five days.
- DOCS.md also listed two of `poll_health`'s three reasons.
- The engine defect is the `bandSigmaCal` five-way ambiguity in §2, found by refreshing a table rather than by reading code.
- Six README claims had silently rotted; `scripts/check-doc-claims.mjs` now fails CI on any of them.

#### 2026-10-11 → 10-12: Reviews of v1.187.17–v1.187.19

- The boot-basis fix as first written reset the runway's carried recent load. A reset during a panel-load gap made the runway unavailable and re-armed an active runway alarm.
- The reconciler's downgrade check, before merge, fired only on the push that changed the version. Later pushes stayed green while `main` still offered a downgrade.

#### 2026-10-12: Production log review

| Step | Findings |
|---|---|
| Log | 10 raw → **7 confirmed**, 3 refuted: 4 defects, two of them raised by two lenses, and 1 configuration item |
| Fixes, two rounds | **13**, then **3** |
| Integration | **7** (1 high) |
| Follow-up | **1**, and its release review 1 (low) |

v1.187.20 fixed four defects:

- A settings-drift push held for quiet hours was lost to a restart.
- A 59-s host-load spike during a Home Assistant update was spoken; there is now a 5-min dwell.
- The charge-curve cold build overran its 30-s budget at every start.
- Hot backups copied the live WAL database unquiesced.

The integration high: the backup journal sized its file by path and then renamed it, which failed the required CodeQL check (`js/file-system-race`) on the release PR. The fix branch had no PR of its own, so CodeQL first saw it there, and it took two rounds.

v1.187.21: a learned peer cell-spread warning was spoken at 18:32 for a pack whose own cell-spread warning has been push-only since v1.187.12. It is now pushed, not announced.

#### 2026-10-13 → 10-14: Production log review

The log held a host reboot at 22:02, and a night charge armed on its worst-case figure and then cancelled.

- **A:** after the reboot the SoC ladder averaged the one Core of three that had reported (49% against a 52% pool) and spoke a false 50%. It now waits for a hydrated store.
- **B:** three audible-health probes in 31 s put a push and its "Resolved" 20 s apart. Confirmation now spans two probe periods.
- **C:** the announced "Buy ~64.2 kWh" was the islanded worst case the target is sized on (delivered/buy median 0.49 over 7 nights). Every spoken, pushed and card line now states only the charge the write makes. The worst case appears once, labelled as the sizing basis.
- **D:** the Changelog dialog rendered the whole 329,715-B file; it is now kept ≤ 32 KiB.

Each fix had a three-lens review with a skeptic per finding. After an integration review, a final one read the merged tree through four lenses: combined, life-safety, release, and an audit of every spoken and pushed advisory. It found 11 (6 from the advisory audit, 5 on the release): 8 were fixed in v1.187.22 and 3 shipped as v1.187.23.

#### 2026-10-13 → 10-14: Documentation restructure

- The Documentation tab went from the 1,171,496-B manual to a 28,151-B operator guide (§4c).
- The reference moved to `docs/reference`: 656 of 665 sections byte-identical, the rest declared edits. The release log moved to a frozen, hash-pinned `docs/history`.
- `check-docs` D1–D11 runs in CI. Headline: the write-list rule (D11) passed on prose, so writer rows could be deleted with the check green.

#### 2026-10-14: Live verification of v1.187.23

- The SoC ladders withheld 12 ticks and opened 523 ms after start. The alert set settled 199 s after the first poll.
- No warning or error line, and nothing spoken.
- At 21:32 the first plan armed with an expected figure, the v1.187.22/.23 feature. It logged ≈3.3 kWh expected toward 59.8%, beside an islanded worst case of ≈13 kWh (§3).
- v1.188.0 had been deployed at 20:32; its changes to the night-charge actuator and force-charge files are comments only.

#### 2026-10-14: Design of winter cost charging

- The two judges split: safety for two separate tracks, operator for one cycle of typed legs. The synthesis took the typed-leg cycle.
- It ships in slices that write nothing at mid-day first.
- The write switch waits for at least 5 winter weekdays of shadow running, a re-entry replay and an attended device test.

#### 2026-10-18 → 10-19: Held readings, write, console

- v1.188.1 moved the rows already written to `held_samples`; none were deleted.
- v1.189.0 bounds the night-charge write against on-peak and pages a restore that is not confirmed. It starts the daytime charge as a preview that writes nothing.
- v1.190.0 serves the console over SSH and ends telnet.

#### 2026-10-22 → 10-30: Any home by options

- v1.191.0 takes the site clock, the tariff, the array, the devices and the limits from the options. A parity test compares every default with the value before, and each difference is declared.
- v1.191.2 and v1.191.3 cache the day forecast and self-consumption for a dark fleet.
- v1.193.0: lifetime energy counters never step down or jump.

#### 2026-10-31 → 11-09: The planner's physics

- v1.194.0 counts solar surplus at the charge efficiency.
- v1.196.0: the write is the line the plan is sized on.
- v1.197.2: AppArmor confines what the add-on reads.
- v1.199.0, v1.201.0 and v1.202.0 put the cushion and the walks on the packs' measured capacity, with the Cores' standby.
- v1.200.0: force-charge holds a line above 50% (711 mutants).
- v1.203.0 allows a plan on the cushion alone while the solar basis is refused (71 mutants).

#### 2026-11-20 → 11-23: A Core out of the backup pool

- One Core's 30.72 kWh were out of the pool from 11-14 23:35. The add-on logged, alerted and recorded nothing.
- Six independent readers read v1.209.0, each finding checked by a second. They found no wrong write, and no difference from v1.208.0 while no pool alarm stands.

#### 2026-12-10 → 12-16: Force-charge and energy counters

- v1.213.3, replayed on 20,274 recorded windows, refuses only the six false jumps of 12-11.
- v1.214.0 sends a missed ON again after about 6 minutes.
- v1.215.0 checks the Energy settings.
- v1.216.0 to v1.216.7 count the charge from grid and from solar apart.

#### 2026-12-23 → 12-28: Alert delivery

- v1.221.0 carries the charge-level ladder through a panel outage on the Cores' own streams, so not while they are silent.
- In 6,981 outages put into the plant's record it makes 1,655 of 1,832 announcements during the outage, half within 58 s and 95% within 96 s. v1.220.3 made none.
- v1.225.0 was played over 4,342 nights and evenings with old answers.

#### 2026-12-28 → 12-31: The cost charge in the daytime

- Side by side on random nights, 473 of 480 were the same as in v1.226.0 in every write, message and record. With the new option unset, 480 of 500 were the same as in v1.227.0. The notes name what the others differ in.
- v1.227.0: 147 deliberate faults, each caught.
- v1.228.0: the cost charge can run in the super off-peak window, off as shipped (242).
- v1.228.1 and v1.229.1 correct what the card and the evening notice say.
- v1.229.0 always waits for the lowest rate where no outage margin is set. First live charge on 12-30 (§3).

#### 2026-12-31 → 2027-01-01: Faults of the equipment

- v1.229.3 does not announce a short drop of the connection.
- v1.230.0 repeats an equipment fault until it is acknowledged, names a new alarm in its own words, and makes an offline Core an advisory.
- v1.230.1 shows a fault's true start and reconnects again after 15 minutes while the blind alarm stands.

---

## 6. Known limitations & data-gated features

Conditions below read as gaps by design. They are listed so an `unknown`/null reading is not misdiagnosed as a fault.

Section 6.1 holds what still stands, the three newest first. Section 6.2 holds what has since been resolved, fixed or superseded. An entry that was resolved or reclassified says so, rather than being quietly deleted.

### 6.1 Open

#### The five Cores are silent and their own readings are withheld

★ The five Cores have sent nothing since 2026-10-15, so every figure that rests on their own readings is withheld. EcoFlow's cloud lists them offline. The panel goes on measuring the house, the grid and each slot. *New, 2027-01-01.*

An empty route or list means here that nothing was read, not that nothing is wrong.

**Withheld**

- The packs' voltages, cell spread, temperatures, capacity and state of health.
- The solar input per string.
- The Cores' own solar meter, and with it the calibration, the skill scorer and the backtest (§2).
- Every learned baseline of a Core.
- Any progress of the readiness gate (§3).

**What the panel gives in their place**

| From | Given |
|---|---|
| v1.204.0 | Solar per slot for the plan |
| v1.208.0 | Alarm for a Core that leaves the pool |
| v1.218.0 | Forecast card |
| v1.219.0 | Alarm for one temperature per slot |
| v1.220.0 | Runway |
| v1.230.0 | Alarm for a slot's error code, repeated until acknowledged |

Nothing replaces the readings of single cells and packs. An over-voltage, a spread or a hot cell that the panel's slot does not report is not seen.

#### The panel's feed stalls, and nothing else sees the battery

★ The panel's readings stop from time to time, and while the Cores are silent nothing else sees the battery. During a stop no alarm that reads the panel can be judged. *New, 2027-01-01.*

- In the 45 days to 2027-01-01 the readings stopped for more than 4 minutes 27 times. The longest stop was about 70 minutes.
- One stop of 58 minutes ended with a reconnect.
- "Alarm system is blind" is what is raised instead: 60 times since 2026-10-15, three of them for longer than 10 minutes (§1).
- On 2026-12-02 the cloud's own copy of the panel stopped moving together with the feed, on a session 8.3 hours old. So the panel's own link to the cloud had stopped, and a planned renewal of the session does not prevent it (v1.211.0).

**What is done about it**

- Since v1.220.1 a frozen feed is acted on about four minutes sooner.
- Since v1.230.1 up to three more reconnects in 24 hours follow, 15 minutes apart, while the alarm stands. What this is worth is not measured yet.

#### The readiness gate's under-buy rate and sizing band conflict

★ At the measured spread of the forecast errors, the readiness gate's under-buy rate and its sizing band cannot pass together. This is arithmetic on the measured errors. The thresholds are registered in advance and are not changed here. *New, 2027-01-01.*

- An under-buy is a night whose `buy_err_kwh` is below −0.5 kWh.
- That figure is the miss of the P50 solar and load forecast, not the buy against the need. The margin between the worst case the target is sized on and the expected buy is not in it.
- A forecast without bias falls short on about half the nights.

| Sample | Bias (band: [0, 5] kWh) | Under-buys |
|---|---|---|
| Frozen sample | +16.17 kWh, outside | near the cap, because its load was over-forecast on average |
| The 24 nights kept apart | +1.6 kWh, inside | 9 (38%) |

With normally distributed errors and their standard deviation of 12.5 kWh:

- a rate of 10% needs a bias of about +15.5 kWh;
- a bias inside [0, 5] needs a spread of at most 4.3 kWh.

#### Some health sensors read `unknown` on a near-new fleet

Several battery-health sensors publish `unknown` until genuine aging signal exists: null over a fabricated number, in every case. They are described in reference [chapter 6](reference/06-health-engines.md#6-battery--pv-health-engines-soh-eol-pack-risk-resistance-rte-thermal-soiling). *Unchanged.*

- `unknown` for want of aging signal: `..._soonest_pack_eol`, coulombic efficiency, predictive SoH and the immature internal-resistance trend.
- `..._runway_to_reserve_if_shed` is null whenever no shed scenario is advisable.
- *2027-01-01:* every figure of a pack is without data, for another reason: no Core reports (the first entry of 6.1).
- *2026-10-15:* peer fade, internal resistance and coulombic efficiency had no data on any of the 24 packs (0.55 of the pack-risk weight). Internal resistance was `learning` on every Core (§4).

#### Inverter standby cannot be measured on this topology

The inverters' own standby draw has no live reading, so `idleWatts` publishes null with an explicit `blockedReason` instead of rendering blank. *New, v1.131.1.*

- The Delta Pro Ultras feed the house through the SHP2 link, not through their own AC output port.
- `ac_out` therefore reads 0 (with `acOutVol` 0) in normal grid-tied operation and kilowatts while islanding. There is no idle plateau, because an inverter that is off reports 0 rather than its own self-consumption.
- The reason given is `ac-output-stage-idle` on Core 4 and `insufficient-idle-samples` on the rest.
- Recovering the standby draw would mean inferring it from pack drain (`bat_amp × bat_vol` while PV is dark and output is zero). That is a different measurement, not a re-point.
- *2027-01-01:* the runway (v1.187.19) and the night plan (v1.201.0) count the standby as a fitted constant, 270 W for three Cores. It is still not a live reading.

#### A `0` can mean "cannot count"

Any zero in `readiness.metrics` whose companion `*Measurable` field is also zero is an inability to count, not a count of none. This is resolved for strikes and under-buys; the caution still stands generally.

**Two more zeros of this kind, while no Core reports** (2027-01-01)

- `/api/backtest/forecast` enters an hour without a measured value as 0 Wh against a forecast of 0 Wh. It publishes n 168 with RMSE, MAE and bias 0, which reads as a perfect score.
- `/api/ha/state` gives 0 kWh for the seven-day solar and battery totals (`pv_kwh_7d`, `battery_charge_kwh_7d`, `battery_discharge_kwh_7d`), beside `self_consumption_home_dpus_reporting` 0.

**Resolved**

- Strikes (2026-09-11): `strikesMeasurable` went **0 → 1**, so `activeStrikes: 0` reports a genuine absence of engine faults.
- Under-buy (by 2026-10-15): `underBuyMeasurable` reads **1**, with 16 of 35 actuated nights measurable. Once measurable, the rate has read over its cap since 10-09 (§3).
- In both the measurement became possible; the zero was not reinterpreted.

#### `grid_home_w` counts only at 90% panel coverage

Whole-home grid accounting trusts `grid_home_w` only at `GRID_HOME_MIN_COVERAGE = 0.9` of panel-load coverage. Below that the KPIs fall back to the DPU-side basis and `grid_home_coverage_frac` reads null. Cloud-offline SHP2 windows are the dominant cause. *Unchanged.*

- *2027-01-01:* coverage is 0.90–1.0 on all 75 rows captured since 2026-10-15, four of them below 0.95. The panel goes on reporting while the Cores do not.
- 2026-09-10 to 10-13: every captured ledger row with a charge window read 0.98–1.0, which is 33 of 34 rows. The 10-10 row reads null because that night had no cheap window to pair actuals to, not because coverage was low.

#### Band coverage: the readiness gate binds, not the advisor

The binding band constraint is the readiness gate's, not the basis gate of the advisor, which reopened on 2026-09-14. This entry has been reclassified three times and was wrong in both directions, which is itself the finding.

**State on 2027-01-01**

- The readiness gate's PV coverage is frozen at 93.9%. Its load coverage, 66.1% over 124 nights, is still below the floor (§2).
- The advisor's gate asks the same 78% of another band. The Cores' calibration has no scored day since 10-16; since 11-10 the panel's readings stand in.

| Refused by, since 11-10 | Evenings |
|---|---|
| The 78% | 12-15, 12-16, 12-17 |
| The 7-day energy balance | 11-16, 11-17, 12-01, 12-02, 12-05 |
| Readings that lost their trust on 12-11 (v1.213.3) | 12-11 to 12-13 |

**Earlier readings**

| Snapshot | Advisor's basis gate | Named as binding |
|---|---|---|
| 2026-07-21 | said to be 90% and to hold every plan at null | – |
| 2026-09-06 | corrected to **0.78**; 84% coverage, *"the basis is satisfied; plans are sized"* | `loadBandCoverage` (0.769) |
| 2026-09-11 | PV band coverage 72%: closed, no plan | – |
| 2026-10-15 | open; the probabilistic route reads 83% in the `shrunk` regime | the readiness gate's bands |

- On 2026-09-11 `loadBandCoverage` had risen to 0.833.
- On 2026-10-15 the readiness gate read PV coverage 93.9%, above its 92% ceiling, and load 60.8%, below its 78% floor (§2).
- From 09-14 to 2026-10-15 the basis gate refused only 09-27 (the restart partial-map forecast).
- The threshold (0.78) is the only part of the 2026-09-06 entry that has survived every reading, because it was read from the source rather than inferred from behaviour.

#### The weekend arbitrage gap is real and small

Weekends offer little to gain from cheap overnight energy: ≈ **$25–42/yr**. One question is open: whether APS treats Fri 23:00 → Sat 05:00 as one overnight block. *New, quantified 2026-09-06.*

| Night | Overnight window |
|---|---|
| Mon–Thu | 6 h |
| Friday | 1 hour |
| Saturday | none |
| Sunday | 5 h |

- Every weekend hour is off-peak, so the only weekend arbitrage is carrying 13.1 ¢ energy into 17.0 ¢ hours. That is **1.77 ¢ per delivered kWh**, or ≈ **$0.50–0.80 per weekend** (hard physical ceiling $1.28).
- A Thursday pre-buy cannot close the gap. The usable 16→90% band is 68.2 kWh against ~105 kWh/day of draw, so Friday consumes it before Saturday starts.

**The open question**

- One bill settles it, and it is the difference between a 1-hour and a 6-hour Friday. The code flags it in three places.
- It was still open at v1.187.15 (`tariff.ts` header) and is still open at v1.230.1.
- Before a winter weekday the cost charge now waits for the 10:00–15:00 window at 8.2 ¢, on Sunday evenings too (v1.229.0). So the question bears on the evenings that still charge overnight.

**Corrections**

- The design document's "~$312/yr" Friday estimate was withdrawn in v1.187.0. Friday's on-peak precedes Friday's window, so it is not evidence about the truncation.
- Since v1.187.13 an APS off-peak holiday has no overnight window at all.

#### The load forecast still reads too high (reopened)

The house load is still forecast too high, though by less than in October: on 58 of 73 nights it came in under the P50. No correction is fitted here. *Closed 2026-09-11, reopened 2026-10-15; this state 2027-01-01.*

| Period | Mean error |
|---|---|
| Second half of October | −0.18 |
| November | −0.16 |
| December | −0.06 |

The band is P50 ÷ 1.37 to P50 × 1.37 (§2).

**Earlier readings**

- 2026-09-06: 19–39 kWh of one-directional load over-forecast on five nights. It declined to fit a correction, and that restraint still stands.
- 2026-09-11: four alternating nights closed the item. That closure does not stand.
- 2026-10-15: load over-forecast on 29 of 33 nights since 2026-09-10. `loadBias` was −0.173 over all algo-v3 nights and −0.233 since 09-10.
- This followed a measured step in the house load around 09-14, which the trailing forecast took about three weeks to follow.
- The load band was then P50 ÷ 1.35 to P50 × 1.35, logged as "±35%". It admitted only −25.9% on the side where the misses fell (§2).

#### Vendor totals that reveal a dark Core raise no alert

★ A third of the fleet went dark for nine days and nothing said so. Such a blackout is now recorded (v1.150.0), but nothing reconciles a dark window against the vendor's own daily totals, which did show the disagreement the whole time. *New, 2026-09-11; partially fixed v1.150.0.*

**What is still open**

- `driftSolarPct` read **+47%** through the episode. It has **no alert or engine consumer** and reaches only the vendor-history log line, still so on 2027-01-01.
- *Corrected 2026-10-11:* this read "zero consumers anywhere in the codebase"; that log line has read it since v1.82.0.
- Since v1.204.0 the vendor's daily solar is also held against the panel's own readings. A day of them counts for the plan only if their sum over the slots agrees with it (reference chapter 15, [part 5](reference/15-5-night-charge-panel-solar-basis.md)).

**What happened**

- Core 2 recorded **zero samples of every metric from 2026-08-11 to 2026-08-19**. There was no log line, no alert and no telemetry-gap record.
- The gap detector sets `sawHomeInsert` on **any** non-bench home SN. Cores 1 and 3 wrote normally and reset the fleet clock on every batch, so a single-core blackout was invisible to it *by construction*.
- It surfaced six weeks later, only as a second-order effect. Fleet PV sums across that window returned **32%** of true production, and the resulting phantom forecast misses closed the night-charge basis gate.

**What was fixed:** v1.150.0 adds a per-device staleness sweep: 6 h threshold, one record per blackout, bench spares exempt.

The opposite failure, an offline Core's last values recorded as fresh samples, is the last entry of 6.2.

#### A robust band quantile would make the gate worse

Replacing the band quantile with a trimmed or median-based estimator lowers the coverage the basis gate reads. It is the obvious response to eight outlier days. The intuition is strong and wrong, and acting on it would have been a regression in a life-safety gate. *New, 2026-09-11.*

Tested against the 29 errors live at that time, with the exact `producedHalfFrac` 0.5549:

| Estimator | Coverage |
|---|---|
| As shipped | 72% |
| Median | **66%** |
| 20% trimmed mean | **66%** |
| Median+1.282·MAD | **69%** |
| P80-of-clean-days | **66%** |

- Coverage does not read the quantile. It counts errors under `producedHalfFrac × bandCal`, and the quantile only sets `bandCal`.
- A **high** quantile saturates `bandCal` at 1, which makes the threshold as wide as it can be.
- A smaller quantile floor-pins `bandCal` at 0.4 and collapses the threshold, ejecting two legitimate days.

#### The basis gate is effectively a saturation detector

The advisor's basis gate is in effect not a coverage test: it can fail **only** when `bandSigmaCalBasis == 'saturated'`. The coverage percentage is downstream of that flag, not an independent measure of forecast quality. v1.149.0's `bandSigmaCalBasis` makes this visible. *New, 2026-09-11; derived and verified.*

- In the `shrunk` regime the threshold equals `realizedHalfFrac = errs[k-1]`; in `floor-pinned` it exceeds it.
- Coverage is then ≥ `k/n` = `ceil(0.8(n+1))/n`. That is **83–86% for every n in [14,30]**, always above the 0.78 bar.
- *Re-measured 2026-10-15:* n = 30, k = 25, coverage 25/30 = 83.3% in the `shrunk` regime, exactly k/n (§2).

#### `chronicNoiseSilenced` (Rule 3) cannot fire for its named case

The rule meant to silence long-standing, accepted alerts never fires for them: **the longer the condition actually stands, the further it is from firing.** It is **deliberately left unfixed**. *New, 2026-09-11.*

**Why it stays**

- Repairing Rule 3 makes an alarm-**suppression** rule fire *more*, which is the unsafe direction on a life-safety path.
- Whether to silence standing chronic alerts is a policy decision, not a maintenance one.

**Why it cannot fire**

- The rule exists for *"the condition exists but the user has accepted it … they're not going to do anything"* (the Rule 3 comment in `alertMonitor.ts`, beside `CHRONIC_NOISE_NEVER_CLEAR_FRAC`).
- Its numerator, `neverClearedCount`, is incremented **only inside `recordClear`**. It counts long-duration **clears**, not long **active** time.
- A standing chronic alert therefore has `riseCount` 1 and `neverClearedCount` 0, ratio **0.0**. It also fails the `riseCount >= 10` floor.

**Measured**

- Across all 52 live families no non-exempt family with `riseCount >= 10` exceeds **0.0897**, so Rule 3 has fired zero times.
- The threshold is *not* unreachable, so lowering 0.5 would not help. `shp2-below-reserve` read 0.5909 and was spared only by the `ENERGY_STATE_FAMILIES` exemption.

#### Cost mode does not read the tariff for its target

In cost mode the charge target ignores the electricity rates: `costModeTargetKwh` reads no tariff. "Cost" means *fill further*, on the premise that overnight energy is the cheapest the day offers. The tariff model informs the *window*, not the *target*. *New.*

*2027-01-01:* still so for the target. For the window the rates decide since v1.228.0. With `ARB_COST_WINDOW` on `super_off_peak` the evening compares the daytime rate with the overnight one and leaves the charge to the cheaper.

#### Nights that need no charge are rare here

A night whose battery trough already clears floor and cushion, a "comfortable hold", is rare on this plant. Over seven trailing ledger rows exactly **one** held, because a one-hour Friday window could not serve the requirement, not because the night was comfortable. *Measured 2026-09-06.*

**Order of the checks**

- Since v1.174.0 cost mode is asked before the no-shortfall hold, which returns early only in `resilience` mode (reference chapter 15, [8b. Supervised write mode](reference/15-2-night-charge-writes.md#8b-supervised-write-mode-nightchargeactuatorts-v1500)).
- Before, the hold returned before `ARB_OBJECTIVE` was read, so the objective had no effect on a comfortable night.
- On 2026-09-06 the reorder was investigated and **not shipped**, because it would address a near-empty population.

**On-peak import**

The on-peak displacement value that would justify the reorder was called absent too, from a column that did not measure it. The correct measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).

| Governed rows | On-peak import |
|---|---|
| 2026-09-29 → 10-13 (10 rows) | 0 kWh on all 10 |
| The 50 since, read 2027-01-01 | 0 kWh on 49, 0.22 kWh on one (§3) |

**Before v1.187.0**

- `actual_onpeak_import_kwh` read **0 on every scored night**. That is not evidence that governed on-peak import is zero.
- The column used the **plan-day anchor**. Each weekday row integrated the 16:00–19:00 *before* its own ~21:30 plan existed, which is the previous night's outcome.
- Saturday and Sunday rows counted off-peak afternoons as zeros.
- So it never measured the on-peak each plan governed: Monday 2026-09-28 imported 4.27 kWh on-peak.

### 6.2 Resolved or superseded

#### Tariff rates are entered and confirmed (resolved)

The APS R-EV rates are entered and confirmed. They are **manual and carry no expiry check**, so a tariff change would be silently stale. The prior snapshot recorded every dollar field as null pending rates from a bill.

| ¢/kWh | 2026-08-11 plan to 09-06 | From the 09-07 plan | From 10-05 (winter) |
|---|---|---|---|
| Overnight, 23:00–05:00 | 13.1 | 12.59 | 12.59 |
| Off-peak | 17.0 | 16.91 | 17.0 |
| On-peak, **Mon–Fri 16:00–19:00 only** | 41.6 (summer) | 44.2 (summer) | 39.5 |
| Super off-peak, 10:00–15:00 | – | – | 8.2 |

- The columns are the ledger's `tariff_snapshot`. `/api/tariff` reads the winter rates, on 2026-10-15 and on 2027-01-01.
- The earlier configuration already held the two winter rates of 39.5 and 8.2 ¢.
- Every weekend hour is off-peak.
- One option sets the overnight rate for both seasons.
- The plan and its rates are options since v1.191.0.

**What stored energy costs when it is delivered**

| Bought at | Delivers at | Below off-peak | Below on-peak |
|---|---|---|---|
| 13.1 ¢ | **15.02 ¢/kWh** | 1.98 ¢ | 26.6 ¢ (summer) |
| 12.59 ¢ | 14.44 ¢/kWh | 2.56 ¢ | 25.1 ¢ (winter) |
| 8.2 ¢ | 9.41 ¢/kWh | 7.6 ¢ | 30.1 ¢ (winter) |

- This uses `DISPATCH_ROUND_TRIP_EFFICIENCY = 0.86`: charge leg `√0.86 = 0.9274`, discharge leg 0.94, product 0.872.
- The cost charge now uses the 8.2 ¢ window (§3).

**Corrections to the schedule**

- v1.187.10: seasons follow APS billing cycles. By usage month, April–September is summer and October–March winter. Calendar months had been read as bills, so October usage was priced as summer.
- v1.187.13: the R-EV schedule's off-peak holidays are off-peak all day, with no on-peak, overnight or super-off-peak hours.

#### The write-readiness gate was unreachable on its inputs (superseded)

The write-readiness gate is still `BLOCKED`, but now on a measured under-buy rate: **12.5%** (2 of 16 measurable nights) against a 10% cap, a HARD block. Its two earlier blockers have cleared. *Superseded 2026-10-15.*

- *2027-01-01:* it is still `BLOCKED`, on the same 2 of 16 nights, and the evidence cannot move. The 41 nights planned on the panel's readings are kept apart (v1.204.0), so only nights that the Cores measure themselves can change the rate (§3).
- Behind it, sizing bias and both band marginals would still hold the gate at `LEARNING` (§3, as of 2026-10-15).

**The blockers that cleared**

- On 2026-09-11 the gate's own text called the under-buy criterion **UNREACHABLE**, because all 15 actuated nights disclosed a cushion shortfall. By 2026-10-15 no buy row since 09-21 disclosed one.
- By the same day the advisor's basis gate had closed at 72% band coverage, so no night could be actuated or scored. Plans resumed on 2026-09-14.
- v1.186.0 removed a third, unrelated blocker: the gate counted every cost-mode night as an engine fault (§3).

**The policy decision of 2026-09-06:** a 10% total protected floor with the cushion disabled.

- The cushion half applies since the plan of 2026-12-29: `ARB_OUTAGE_CUSHION_HOURS` 0, and `cushion_kwh` 0 on both plans since.
- The floor half does not: it still reads 16% on every row.
- On 2026-10-15 neither half applied. Every ledger row since 09-12 read a 16% floor and a cushion of 12–26 kWh.
- The shortfall cleared with the standard unchanged while the cushion shrank with the measured load. That the second caused the first is an inference, not a tested cause.

#### A zero outage cushion silently became the legacy band (resolved)

Setting `ARB_OUTAGE_CUSHION_HOURS: 0` now disables the outage cushion, as asked. Before v1.133.0 it did not: **asking for no cushion made the requirement larger**.

- There is now a distinct `disabled` basis, checked before the unmeasurable branch.
- A disabled cushion announces itself in the rationale, rather than reading as a floor-plus-cushion that was comfortably covered.
- Malformed values (negative, `NaN`, `Infinity`) still fall back conservatively.
- *2027-01-01:* the setting is in use. Both plans since 2026-12-29 hold no cushion, and their notices say so (v1.229.0).

**Before v1.133.0**

- The guard folded `outageHours <= 0` into the same branch as *"no islanded-load measurement available"*. A deliberate zero returned the flat 15%-of-pool band (13.8 kWh here).
- The option was accepted and the config validator passed, but the setting did not take effect.
- The legacy basis also switches the cushion test to the whole-house forward trough, which is harsher.

It is listed rather than deleted because it has the same shape as three other entries of this section: work that was done, plumbed somewhere it could not take effect, with nothing failing to say so.

#### `ARB_COST_MAX_SOC_PCT = 90` was not deliverable above 50 (resolved)

A charge target above 50% can be delivered since v1.165.0, through the panel's force-charge. The backup reserve alone stops at 50, which is the panel's own ceiling. *Resolved v1.164.0 / v1.165.0.*

**The reserve ceiling**

- It was proven on the device on 2026-09-16 (v1.164.0): the cloud accepts a setpoint above 50 and the SHP2 settles it at 50. So the `[10, 50]` bound is the device's own.

**The force-charge path (v1.165.0)**

- It runs on a supervised/auto night with `ARB_OBJECTIVE=cost` and `ARB_COST_MAX_SOC_PCT` above 50.
- `nightForceCharge.ts` syncs the panel's force-charge ceiling (`setForceChargeCeiling`). It switches the per-channel force-charge ON (`setChannelForceCharge({ on: true })`) in the last stretch of an applied, verified reserve write.
- It switches it OFF, verified off, at the target or the window close.

**Measured**

- 2026-09-16: the pack took ~15 kW and reached 49% by 01:00.
- 2026-09-18: force-charge reached 90% at 03:30.

**Original entry, confirmed 2026-09-06**

- The actuator's only write was the backup-reserve setpoint, capped at 50 in two independent places. One is `clampReserveTarget` (`nightChargeActuator.ts`). The other is the range check of `setBackupReserveSoc` (`ecoflow/commands.ts`), which refuses out-of-range before any network call.
- The option's schema is `int(50,100)`. **Its minimum equals the write's maximum**, so every legal value produced the identical instruction.
- An armed plan carrying `setpointSocPct = 100` produced an actuation `targetPct = 50`. The 2026-09-03 delivery of 33.25 kWh matches a 16%→50% charge on a ~92 kWh pool.
- Charge power was held to bind first: a six-hour weeknight would top out near **60% SoC** even with the clamp removed. So 90% counted as unreachable by two independent limits. The measurements above superseded this one.
- Raising the ceiling needed a force-charge write path; `setChannelForceCharge` existed but was only ever called with `on: false`.

#### `bandSigmaCal = 1` was ambiguous across five states (fixed)

The published shrink multiplier of the solar band could read `1` for five different reasons. Since v1.149.0 `bandSigmaCalBasis` is published beside it and says which. *Found and fixed 2026-09-11.*

The five states that read `1`:

- **saturated**: active, band too narrow, `Math.min(1, …)` forbidding a widen;
- **uncalibrated**: never engaged, the v1.23.0 production defect;
- exactly 1 by coincidence;
- an operator override of 1;
- simply absent, in the durable ledger column, via an `?? 1` fallback.

**Since v1.149.0**

- A missing forecast writes `null` rather than `1`.
- `scripts/mutate-band-cal-basis.mjs` holds it with 7 mutants.
- *2027-01-01:* it reads 1 with the basis `uncalibrated`, which says what the number alone could not: no Core reports a solar total, so no day is scored.

The snapshot before the fix inspected this field and checked only the *floor* ambiguity. Full account in §2 of [`history/performance-record-3.md`](history/performance-record-3.md).

#### Night charges delivered more than the sized buy (superseded)

On the source-charge basis the night charge delivers **less** than the islanded worst-case buy, by the median. The over-shoot had been read on the legacy delivered estimate. *Superseded 2026-10-15.*

| Nights | Delivery ÷ worst case, median | Delivery ÷ expected buy, median |
|---|---|---|
| The 8 the learner counts (2026-10-15) | 0.590 | – |
| All 20 scored actuated nights since 09-14, re-measured on the same method | 0.656 | – |
| 33 cost charges since 2026-10-15 (2027-01-01, §3) | 0.750 | 0.967 |

The gap read on 2026-10-15 is there largely because the window opens above the plan's islanded start (§3).

**Corrected (v1.187.10):** the [0, 5] kWh criterion is the planner's sizing (forecast) error, not delivery. Now measurable, it reads +16.17 kWh, an over-buy consistent with the load over-forecast (§2).

**Earlier reading, 2026-09-11**

- Every actuated night in the sample had delivered 48–55% more than the sized buy (~+10 kWh).
- `buyBiasKwh` read `null`, because every night was exempted as a cushion shortfall.
- Those rows held the legacy delivered estimate (window import minus house load). The source-charge basis applies from 2026-10-01.

#### The skill scorer applied today's fleet to past days (fixed)

The forecast-skill scorer judged 30 days of history by the Cores in the house on the day of the report. Since v1.196.0 each day is judged by the Cores it was measured on, so the next membership change no longer reproduces the artifact. *New, 2026-09-11; fixed in v1.196.0.*

**Since v1.196.0**

The skill path holds every Core a day is measured on to the strict all-Cores coverage rule. Those Cores come from the membership record (`skillRosterByDay`):

- normally the current home Cores;
- before a like-for-like swap, the Cores then in their panel slots (the recorder now keeps the slot table);
- none (`offRoster`) when the pool lacked a current Core's array, as before an addition.

**What was wrong**

- `computeForecastSkill` resolved the roster once at report time and applied it to every hindcast day.
- Core 3 was a home-pool Core through 2026-08-19 with **18.2–22.8 kWh/day in the recorder**. It was excluded from those days because it was on the bench on the day of the report.
- v1.94.0's `skipBeforeJoin` had disarmed the coverage gate that should have caught this. It read *"no recorder rows yet"* as *"had not joined yet"*: **the signal a blackout also produces**.

**Why v1.150.0 left it unfixed on purpose**

- Correcting it nulled the eight bad days. That would have reopened the basis gate *and* narrowed the band **3.5×** (`producedHalfFrac` 0.5549 → 0.3998) in one step.
- The days left the window around 2026-09-19.

#### An offline Core's last values were recorded as fresh (fixed)

★ When a Core went offline, the recorder kept writing its last values as if they were new. Since v1.188.1 it writes a device's readings only while they are fresh, so a held projection no longer reaches `samples`. *New, 2026-10-15; deployed 2026-10-18 02:11.*

It is the same evidence-contamination class as the nine-day Core 2 blackout (6.1), in the opposite form: there the rows stopped, here they kept arriving.

**The repair of old rows**

- The first scan moved 241,447 rows to `held_samples` in 196 s; none were deleted.
- They came from six frozen stretches: the five Cores and the panel from 10-15 01:55, and one August stretch of Core 2.
- The night ledger then reset the 10-14 and 10-15 rows for re-capture and withheld their PV actuals as held telemetry.

**What happened on 10-15**

- The EcoFlow cloud marked all five Cores offline at 01:55, after a name-resolution outage.
- From 02:00 to the 17:56 fetch the recorder wrote 14,742 rows across 78 home-Core metrics. Not one metric took a second value.
- The SHP2's own series were held the same way from 01:55 until it returned at 04:16.
- The likely path is the recorder's 5-min heartbeat (`MAX_INTERVAL_MS`), which re-writes each metric's last value while other devices keep the store changing.

| | As recorded for the Cores | In fact |
|---|---|---|
| SoC | constant 79 / 72 / 74% | 58–100% for the same three sources, per the SHP2 |
| PV | 0 W all day (194 samples per Core, one distinct value) | the pool charged from 60% to 95.7% between 07:00 and 15:00 |

**Why nothing flagged it**

- `/api/telemetry-gaps` showed `device_gap_count` 0. The per-device sweep keys on the last insert, which kept arriving.
- `/api/forecast` and `/api/self-consumption` showed only `homeDpusReporting` 0 and partial coverage.

**What came of the two ledger rows** (read back 2027-01-01)

- The projection below did not come true.
- The 10-14 row is unscored (grid coverage 0.26) and its PV actual is NULL, as is that of the 10-15 row.
- Neither entered `pvMae`, `pvBias` or `pvBandCoverage`.

**The projection of 2026-10-15** (*projected, not measured*)

- The 10-14 row captures after 10-15 21:30. Its grid coverage over the charge window was called final at 0.64 (46 of 72 buckets), under the 0.9 gate.
- So it captures unscored with `buy_err_kwh` NULL, and neither the under-buy rate nor the sizing bias can see it.
- The PV columns are written whether or not a row is scored, and the readiness gate's forecast pool takes every captured forecast-tier row.
- The per-Core PV coverage gate, built on sample timestamps, is borderline. At 19:32 each Core had 238 of 265 elapsed buckets. Passing needs 260 of 288, at most one more missed.
- If it passes, the row records PV ≈ 0 kWh against a P50 of 53.43 kWh, `pv_err_frac` ≈ −1.0 and `pv_in_band` 0. It then enters `pvMae`, `pvBias` and `pvBandCoverage` in a ledger that is never pruned.
- If it misses, the PV columns are NULL.
- The skill scorer drops days with ≤ 0.5 kWh actual. A fully zero 10-15 thus stays out of the band calibration's scored days, but not out of the 30-day solar-response fit they are hindcast with (§2). A partially held day would not stay out.

---

## 7. Build, test and mutation-harness cost (measured 2026-10-15; earlier readings 2026-10-10 → 10-11)

These are developer-side measurements. They are not runtime figures and say nothing about the Pi.

- The 2026-10-15 figures are runs at 111247f (v1.188.0) on an Apple M5 Mac with 10 cores and 32 GB under Node 26.0.0.
- The earlier rows come from the release-gate runs for v1.187.14 to v1.187.16 and from the 2026-10-10 harness conversion (PR #509), on a 10-core Apple-silicon Mac with 32 GB.
- Background load was not controlled on 2026-10-15. Real-time malware scanning was on and Spotlight was indexing the new worktree, together using 78–247 CPU-seconds during a suite run.
- The quietest run is therefore the like-for-like figure, and a change against the earlier rows mixes code growth with machine state.

### 7.1 The server test suite

| Gate | Node | Tests | Result | Wall time |
|---|---|---|---|---|
| v1.188.0 (2026-10-15, three `npm test` runs) | 26.0.0 | 4,555 | 4,555 pass, 0 fail | **80.2 s** quietest (85.1, 94.3) |
| v1.187.16 | 26.0.0 | 4,115 | 4,115 pass, 0 fail | **72.5 s** |
| v1.187.15 | 26.0.0 | 4,114 | 4,114 pass, 0 fail | **72.7 s** |
| v1.187.15 | 22 | 4,114 | 4,114 pass, 0 fail | **71.2 s** |
| v1.187.14 | 26.0.0 | 4,108 | 4,108 pass, 0 fail | 85.7 s |

`npm test` runs `node --import tsx --test` over the test files, which Node runs concurrently: 418 files at v1.188.0, 382 at v1.187.16, 381 at v1.187.15. The same suite runs in CI on Node 22, and again at the tag before an image is built; CI durations are not measured here.

Against v1.187.16, v1.188.0 has +440 tests (+10.7%) and +36 files, and takes +7.7 s (+11%) on the quietest canonical run.

#### A few slow tests take most of the time

At v1.188.0 **106 of 4,555 tests take ≥ 1 s and account for 63.9%** of the summed per-test time.

| Summed over the tests | Before | v1.188.0, quietest canonical run |
|---|---|---|
| Per-test time | 256.5 s (v1.187.15, Node 22) | **341.4 s** |
| Overlap | 3.6× (same run) | about 4.3× |
| Tests that take ≥ 1 s | 79 | **106 of 4,555** |
| Their time | 161.9 s (63%) | **218.2 s (63.9%)** |

- The slowest single test still takes 8.5 s (`restartRecoverySettledSet`, "a feed that lands after the green began").
- The ≥ 1-s time sits partly in the condition-retry, restart-recovery and broadcast test files, which wait out real timers.
- The rest sits in the release-script tests that start git or python subprocesses (`releasePrCheck`, `tagRelease*`, `docsLayout`). They slow down most under background load.

#### Two runs under load each failed one test

Two full runs on 2026-10-15 took more than twice the earlier wall time, and each failed one real-timer test. This is the timing failure under load that §7.2's baseline rule exists to catch.

- All eight measurement runs at 111247f (17:56–18:30) passed 4,555 with 0 failures, in 79.4–94.5 s (median 85.0 s). Three were canonical, five had a reporter or a timing preload.
- Four later full runs the same day, with only this document changed, were not all green. The first two took 192.9 s and 198.1 s and failed. The next two passed in 86.4 s and 82.0 s.
- The failures were `bootSequencing` ("a cloud outage at boot does not hold the alarms") and `conditionRetryWords` (a retry's failed spoken render against a pending alarm retry).
- Both files passed when run together on their own (41 of 41, 38.6 s).

#### One file sets the suite's wall time

★ For the last 33 s of the suite (about 42% of the wall time) `restartRecoveryAllClear.test.ts` is the only thing running. Its 72 tests run one after another in one process.

- It is file 326 of 418. It starts at 25.1 s, runs for 54.4 s and exits at 79.4 s, the end of the suite. The other 417 files have all exited by 46.3 s.
- `node:test` starts files in strict alphabetical order, nine at a time. At v1.187.16 302 files ran ahead of this one and now 325 do, so it starts later as the suite grows. The file has not changed since 2026-10-06.
- Listing it first on the command line changes nothing, because `node:test` sorts the list (wall time 84.6 s in that run). What splitting or renaming it would save is not measured.
- A preload stamped each test process's start and exit on a clock the tests' mocked timers cannot fake.

### 7.2 The mutation harnesses

A mutation harness puts one deliberate fault after another into the code and checks that a test notices each.

At v1.188.0, **107 harnesses** (`scripts/mutate-*.mjs`) hold **2,529 anchor-asserted mutants**. `scripts/check-mutant-anchors.mjs` resolves every one of them in CI (0.38 s; 0 skipped, 0 dead).

By tag (the checker's own pattern over each tag's tree; only the v1.188.0 count went through the checker):

| Tag | Harnesses | Anchors |
|---|---|---|
| v1.187.16 | 91 | 1,867 |
| v1.187.19 | 96 | 2,021 |
| v1.187.21 | 101 | 2,145 |
| v1.187.23 | 106 | 2,435 |
| v1.188.0 | 107 | 2,529 |

- The 16 new harnesses add 671 anchors and the older ones lost 9 net. `mutate-v1187-a` went from 66 to 56 when its mutants xxx–xxxix (the peer top-of-charge gate) were retired at v1.187.21, where `mutate-v1187-21` replaces them.
- Options in use at v1.188.0: `fullSuite: false` in 19 harnesses, `typecheck: true` in 13, `perMutantTests` in 2.
- At v1.187.15 the checker resolved `.ts`/`.tsx`/`.mjs`/`.js`/`.yml` targets only. It reported `scripts/mutate-v1187-15.mjs` (4 mutants against `ecoflow_panel/apparmor.txt`) as "no resolvable target" and checked none of its anchors. v1.187.16 added `.txt`.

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

**Measured times, 2026-10-15.** Wall time includes building the worker copies, the unmutated typecheck where set, and the baselines.

| Harness | Mutants | Workers | Result | Mutant phase | Wall |
|---|---|---|---|---|---|
| `v1187-21` | 6 | 4 | 6/6 killed | 12 s | 21.1 s |
| `v1188-0` | 94 | 8 (default) | 94/94 killed | 395 s | 433.9 s — about 33.6 worker-seconds per mutant |
| `absence-evidence` | 18 | 10 | 18/18 killed | 356 s | 365.2 s — 251 s on 2026-10-10 (+45%) |

- The two large runs are upper bounds. They went back to back beside about 1.9 cores of background scanning, with a load average of 17–20 during `v1188-0`.
- `absence-evidence` and its subset files are unchanged since 2026-10-10. A mutant that survives its subset goes on to the full suite, which has grown 10.7% since.
- Counts of the temporary directories the tests left behind suggest that 4 of the 18 `absence-evidence` mutants went on to the full suite (an inference, not harness output).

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

**One full sweep** took **5,964 s (99 min)** of wall time on 2026-10-10, 30 min of it `v1187-c`. It ran 87 harnesses back to back, each at up to 10 workers.

- It killed every mutant except one declared known survivor (`mutate-rate-table` v) and one mutant that had become equivalent (`mutate-analytics-worker` xi, §5 2026-10-10).
- It aborted the three harnesses above on their load baselines; those three then passed at 8 and 6 workers.
- The sweep was not re-run on 2026-10-15, so the 99-minute figure is not re-measured for 107 harnesses.

★ **A harness result is still meaningless against a red tree**, and the parallel
runner keeps that rule mechanically: a failing baseline aborts the harness instead of
crediting every mutant as killed.
