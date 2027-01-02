# System Performance Record (living document)

> [!NOTE]
> A record of the reference plant: every measurement here comes from the reference deployment,
> one grid-tied home in Arizona with its own Cores, array, loads and tariff. It shows how the
> engines perform there, not figures another home should expect.

This document records **how the system is doing**: how often alarms came, how accurate the forecasts were, how far the readiness gate has come and how healthy the batteries are. What the system does is in the [engineering reference](reference/README.md).

- **Source:** the permanent records (ledgers) of the reference home. Each section says when its figures were read. They are measurements, not projections, and are never presented as newer.
- **Scope:** a **single production deployment** with one SHP2, three wired Delta Pro Ultra Cores of five packs each, and two bench spares. The figures show that such results are possible, not how they vary between homes.
- **Time:** America/Phoenix (MST, UTC−7, no DST).
- **Gaps:** Where a figure has no data yet, this document says so and since when data is collected. It leaves a value empty (null) rather than invent one, as the add-on does.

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

- **§1–§3:** data as of **2027-01-01 16:15 MST** (*the fetch*), read from the deployment running **v1.230.0** (`ref 7e20411`, verified live on `/api/version`).
- **§4 and §4a:** the last readings there are, of 2026-10-15.
- **§4b to §4f and §7:** their own stamps.

The 2026-10-15 figures that §1–§3 replace are not carried forward. Where an earlier number is shown, it is labelled with its date, for trend only.

#### Revision of 2027-01-01 (v1.230.0)

★ **The five Cores have been offline per the EcoFlow cloud since 2026-10-15 01:55, and their own readings end there.** Of the battery system only the Smart Home Panel 2 still reports. A figure that rests on a Core's own readings is therefore no newer than 2026-10-15, and each section says where that applies.

Every live read was read-only (GET requests). Re-measured, with the window each covers:

- **§1, alerts:** the cleared-alert ledger at its cap of 1,500 rows, from 2026-10-15 17:56 to the fetch (77.93 days). Plain info only from 2026-12-21 09:46. Also the outcome labels and the broadcast status.
- **§2, forecasts:** the load forecast (73 nights) and the day-ahead solar on the panel's readings (27 nights), from the night-charge ledger, plan dates 2026-10-15 → 12-29. Also the readiness metrics, and the forecast, skill and backtest routes, which hold no scored day.
- **§3, night charge:** the ledger has 164 rows, plan dates 2026-07-17 → 12-31, 78 of them new to this record. Also the readiness route, the daytime preview and the first live daytime charge.
- **§5:** the review cycles and releases of 2026-10-18 → 2027-01-01.
- **§6:** every item, against the code of v1.230.1 and the data above. An item without a note of 2027-01-01 stands as written.

Not re-measured:

- The add-on's log, Home Assistant's history and the recorder were not read. The spoken events, the resolve pushes and the morning digest therefore have no newer figure.
- §4 and §4a, because there are no new readings.
- §4b to §4f and §7.

**Earlier text** moved unedited to [`history/performance-record-3.md`](history/performance-record-3.md), to keep this record under its size limit. It holds the revision notes of 2026-10-15 to 2026-12-04, and §1, §2 and §3 as measured on 2026-10-15. Where a row of §5 or an item of §6 dated 2026-10-15 or earlier points to §1, §2 or §3, it means those sections as they stand there.

---

## 1. Alarm engine — audible-event discipline

The design goal is a steep pyramid of announcements. Many conditions are visible but silent, few are pushed, and sound is reserved for standing critical conditions, with at most one voice alarm per escalation. Reference [chapter 8](reference/08-1-alerts.md#8-alerts-anomaly-detection-incidents--learning-loop) and [chapter 10](reference/10-audible-broadcast.md#10-audible-broadcast-chimes--text-to-speech) describe it.

The cleared-alert ledger measures whether that holds. Since v1.187.1 each row also records whether its rise was pushed.

#### The alarm rate is low because a source is silent

★ The low rate does not mean a quieter plant: the Cores have stopped reporting. From 2026-10-15 17:56 to the fetch (77.93 days) the ledger holds **193 rises of warning or critical, 2.48 a day**. Over the 19.91 days before, as read then, it was 17.3 a day.

- No row of a family that reads a Core has cleared since: cell spread, pack imbalance, peer outliers, learned MPPT temperature, `ems-volt`. Those conditions are unmeasured, not absent.
- 174 of the 193 belong to the category Connectivity: the panel's feed, the open gap of the silent Cores, the host and the speakers.

#### What the capped ledger holds

The ledger holds 1,500 rows, cleared 2026-07-12 05:36 → 2027-01-01 14:03: 1,223 warning, 160 critical and 117 info (100 plain, 17 `ems-volt`).

- **One row** is one alert that stood for at least `DEBOUNCE_MS` = 60 s and then cleared. It is dated by `clearedAt`, as before. Shorter alerts come on top of these counts.
- **Criticals** are complete from 2026-10-15 17:56 on.
- **Warnings** are complete from then too, by the rules for dropping old rows. Dropped early are rows of bench units older than 30 days and of the auto-tuned comparisons between Cores (peer families). Both come from Cores that have sent nothing.
- **Plain info** is complete only from 2026-12-21 09:46, where the 100 rows reserved for it begin
  (8.9 a day).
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

Three `telemetry-blind` alarms stood longer than 10 min: 51 min from 11-17 21:13, 34 min from 12-18 02:44 and 53 min from 01-01 11:17. That of 12-18 was not pushed. 19 of the 60 rose between 04:00 and 04:59.

#### Alarms by week

The short `telemetry-blind` alarms have been rarer since mid-November. This record does not say why. The 11 full weeks count from 2026-10-15 17:56:

| Week | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | Last 22 hours |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| All rises | 40 | 15 | 18 | 35 | 20 | 18 | 8 | 2 | 3 | 15 | 13 | 6 |
| Of these `telemetry-blind` | 10 | 7 | 7 | 12 | 7 | 4 | 3 | 0 | 1 | 3 | 3 | 3 |

#### Pushes

There were 62 fire pushes (messages that an alert began) since 2026-10-15, 0.80 a day. Every one was a warning or a critical, and 24 of them were about the silent Cores. As before, the field leaves out the resolve pushes, the morning digest and the night-charge notices, which the add-on's log covers.

★ **Since v1.230.0 a silent Core's gap is an advisory** in a home with a panel (`coreFeedIsAdvisory`). The 24 `system-outage-device` rows above would be info rows now, shown and not pushed.

The same release repeats a fault of the equipment until somebody acknowledges it. The fetch came hours after it was installed, so neither change is measured here.

#### Broadcast path

At the fetch the broadcast path was `enabled`, reachable (`audibleReachable: true`) and not degraded, with both Music Assistant speakers usable (2 of 2).

- **Targets:** 2 Music Assistant and 1 SIP (`targetCount` 3; 2 on 2026-10-15).
- **Storm suppressions:** 0.
- **Quiet hours:** 23:00–05:00, with critical break-through off.

#### Outcome labels exist; a false-positive rate does not

`/api/alerts/outcomes/stats` holds 64 alerts that somebody answered, across 13 families (52 across 11 on 2026-10-15). Every answer is an acknowledgement and none a dismissal. The last is from 2026-11-09.

The route gives no precision (`null`) for any family. What it calls precision, `(ack+failed)/(ack+failed+dismiss)`, is **response telemetry, not a measured false-positive rate**. Alerts that nobody acknowledged carry no label, and `resolved` is left out as ambiguous.

---

## 2. Forecast accuracy

The day-ahead solar (PV) forecast gives a middle value (P50) and a P10/P90 band that calibrates itself. The formulas are in reference chapter 3, [6. Probabilistic P10/P90 SoC band](reference/03-solar-forecast.md#6-probabilistic-p10p90-soc-band-computeprobabilisticforecast).

#### The Cores' own solar model has no score

★ While the Cores are silent, their solar model cannot be scored. Its calibration, the skill scorer and the hourly backtest all need the Cores' solar channel (`pv_total`). That has no fresh sample after 2026-10-15 01:55. What the routes read at the fetch, beside the last reading:

| Figure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| `calScoredDays` (`/api/forecast/probabilistic`) | **0** | 30 |
| `bandSigmaCal` | 1 — basis `uncalibrated` (the calibration never engaged) | 0.41 — basis `shrunk` |
| `realizedDailyErrHalfFrac` / `bandRealizedCoveragePct` | null / null | 0.257 / 83 |
| PV hindcast skill, 30 days (`/api/forecast-skill`) | null, no day held | MAE 6.18 kWh / 13.5%, `biasFactor` 1.07, `forecastDayR2` 0.65 |
| Hourly backtest (`/api/backtest/forecast`) | no score: it publishes n 168 with RMSE, MAE, bias and r² 0 (§6) | r² 0.567, MAE 791 Wh/h on 151 clean hours |

#### Load and the panel's own solar can be measured

The night-charge ledger compares each plan with the 24 hours after it. The load is the panel's measurement. Since v1.204.0 a plan's solar comes from the panel's per-slot readings (§4f), first on 11-10. The table covers the forecast-tier nights:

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

- The band's factor is **1.37** (1.35 on 2026-10-15). It is 1 plus the 80th-percentile |error| over 115 ledger rows. It is applied as P10 = P50/1.37 and P90 = P50 × 1.37.
- It admits errors from −0.27 to +0.37, and 74 of its own 115 errors (64%) fall inside it.

#### Component accuracy from the readiness gate

The gate's solar figures are frozen, while its load figures still move. They come from `readiness.metrics`, over the 124 algo-v3 forecast-tier nights whose load could be judged, plan dates 08-23 → 12-29:

| Metric | 2027-01-01 | 2026-10-15 | Reading |
|---|---|---|---|
| `pvMae` / `pvBias` | 0.089 / +0.005 | the same | **Frozen.** The newest solar verdict in it is of 10-13. The 38 since are set aside (`pvVerdictsSetAside` is 39, with that of 09-27). |
| `pvBandCoverage` | 0.939 (46/49) | the same | Frozen, above the gate's 92% ceiling. |
| `loadMae` / `loadBias` | **0.230** / **−0.147** | 0.220 / −0.173 | Still toward over-forecast. |
| `loadBandCoverage` | **0.661** (82/124) | 0.608 (31/51) | Still below the 78% floor. |
| `bandCoveragePct` (joint; informational) | 61.2 | 61.2 | Frozen, over the 49 nights with a solar verdict. |

#### The advisor's basis gate reads the panel's band now

The Cores have no scored day of their own. A plan therefore applies the same limit, `BASIS_MIN_BAND_COVERAGE = 0.78`, to a band calibrated on the panel's readings.

- That band has rested on 23 to 29 scored days since 11-10 (26 at the end of December).
- Band coverage refused three evenings: 12-15 (74%), 12-16 (70%) and 12-17 (77.8%). §3 lists what
  else was refused.

The calibrator can narrow a band and never widen one. A `bandSigmaCal` of 1 can mean five different things. How it works at these limits, and how it closed the basis gate on 2026-09-11, is in §2 of [`history/performance-record-3.md`](history/performance-record-3.md).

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

- **24 in a row, 10-16 → 11-08: no solar basis.** The Cores' readings had ended, so no calibration day could be scored and every plan was refused. Two releases let plans arm again: v1.203.0 on 11-09 (a plan on the outage cushion alone) and v1.204.0 on 11-10 (solar from the panel's readings).
- **6 with the panel's basis refused.** The 7-day energy balance refused 11-16, 12-01 and 12-02 (1.041, 1.059, 1.061). Band coverage refused 12-15, 12-16 and 12-17 (§2). The cushion-only plan stood in. It had nothing to buy on five of these nights and 0.46 kWh on the sixth.
- **2 Friday holds** (11-20, 11-27).
- **3 holiday evenings** with no cheap window ahead (12-24, 12-25, 12-31).

The basis was refused on 11-17, 12-11 and 12-13 as well. On those nights the plan without solar did charge. That plan also stood in on the superseded plans of 12-05 and 12-12.

**What limited the 36 actuated nights:**

| Limit | Nights |
|---|---|
| Binding cap | `requirement` 30, `evContention` 4, `chargePower` 2 |
| Ceiling basis | `pv-headroom` 30, `max-soc` 2, `pv-curtail` 1, none on the 3 cushion nights |

The outage cushion was 8.1–10.7 kWh on the plans of 11-09 → 12-28, against 12–26 kWh before. On the
two plans since it is 0.

#### Delivery meets the expected buy

★ At the median, charges deliver about what the plan expects and stay under its worst case. Since v1.187.22 a plan carries both. The worst case is for a house without the grid (islanded), and the target is sized on it. The other figure is the buy the plan expects.

The table covers the 33 cost charges since 2026-10-15, one of them the daytime charge below. All are
on the source-charge basis (energy into the Cores). IQR is the range of the middle half.

| Measure | 2027-01-01 | 2026-10-15 |
|---|---|---|
| Delivered ÷ expected, median | **0.967** (mean 0.858, IQR 0.67–1.07) | — (the first such plan was 10-14) |
| Delivered ÷ worst case, median | **0.750** (mean 0.692, IQR 0.56–0.86, range 0–1.22) | 0.590 (8 nights) |
| Delivered − expected | median −0.43 kWh; \|difference\| median 2.62, 80th percentile 4.97; range −11.90 → +4.08 kWh | — |
| Sums of the 33 | expected 799.0, worst case 1,002.1, delivered 755.8, window import 880.6 kWh | — |
| Pool at the close against the target (32) | within 1 point on 21, lower on 6, higher on 5 | — |
| Window opens above the islanded start, median | **2.7 points** (36 nights, IQR 1.6–13.7) | 14.0 points (22 nights) |

The learned correction is 0.693 over 30 nights, held at its lower limit of 1 (`buyDebiasFactor` 1,
basis `measured`).

#### Switching, on-peak import and cost

- **Reserve:** raised and set back on all 36 actuated nights.
- **Force-charge OFF:** force-charge ran on 31 nights, from 11-10 on, and every OFF was verified: 25 at the target, 6 at the window close.
- **Force-charge ON:** Since v1.209.0 the ledger records what became of each ON. On 20 of 23 nights every slot was verified, on six of them after a second order. On 12-04, 12-23 and 12-30 one slot was never verified.
- **On-peak import:** 50 rows since 2026-10-15 measure the on-peak their plan governed (`onpeak_basis = 'governed'`). It was 0 kWh on 49, and 0.22 kWh on the on-peak of 12-18.
- **Cost:** `realized_cost_cents` on the 36 nights runs 0–889.91 ¢ (median 254.9 ¢), $118.15 together. It is energy only, from window open to close + 16 h, and not a bill. The columns for the cost without the charge and for the savings are NULL, by design.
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

**★ The evidence that blocks it is frozen.** A night planned or captured on the panel's readings is not counted among the actuated nights (`panelApart`, v1.204.0). It is thus also out of the under-buy rate, the sizing bias and the PV figures. Its solar is forecast and graded on the same meter (§2).

- That is 41 nights so far (`panelApartNights`).
- The two under-buys are still those of 10-01 and 10-08. The rate comes down to the cap at 2 of 20. That takes four more nights, and the Cores themselves must measure them.

**What the nights kept apart show.** 24 of them are actuated and scored.

- Their sizing bias is +1.6 kWh (median +2.3, standard deviation 12.5), inside [0, 5]. 9 of them fall below −0.5 kWh.
- `panelBasisUnderBuyNights` reads 10, with one night that was not actuated. It is a diagnostic and decides nothing.
- §6 says why the two criteria cannot pass together at that spread.

**Behind the block** the sizing bias and both band marginals (solar and load) would still hold the
gate at `LEARNING`, as on 2026-10-15.

Recomputed offline from the ledger with the shipped `computeNightChargeReadiness`, every figure equals the live one.

---

## 4. Fleet health summary

★ **2027-01-01: there is no newer reading.** No pack has been read since about 2026-10-14 23:50, and the figures below are the last ones.

- `/api/degradation` holds no pack. An empty `/api/defective-packs` now means that no pack is read,
  not that none is defective.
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
- **Vendor's diagnosis:** two possible causes in the pack: a short circuit, or a fault of the voltage-sampling module (error 533). That error's title is "Inverter error", although the 5xx family is battery/BMS.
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

The kWh figures use the nominal 102.4 V. By Core on 2026-10-15:

| Core | Full-charge / design | Cycles |
|---|---|---|
| Core 1 | 92.87–94.94% | 138–182 |
| Core 2 | 90.78–92.64% | 143–179 |
| Core 5 | 96.27–98.60% | 47–59 |
| Core 3 (bench) | 91.53–100% | 29–33 |
| Core 4 (bench) | 98.43–98.62% | not stated |

Pack temperatures, recorded beside the home Cores' figures, were 28.4–33.1 °C.

#### The capacity loss came in three steps, not a slope

★ The loss of 3.7 points came in three steps, when the battery-management systems (BMS) recalibrated
together. Nothing has moved since 09-30.

| Date (2026) | Packs that stepped down |
|---|---|
| 09-18 11:38–12:23 | 12 packs on all three home Cores, at once |
| 09-29 15:32–15:43 | the packs of Cores 1 and 5 |
| 09-30 13:55–13:58 | the packs of Core 2, by 3.4 to 6.0 points each |

- These steps give the capacity levels 0.981 / 0.970 / 0.959 / 0.944 of the §4a table.
- A BMS corrects its full-charge figure in steps like these. Each reading is therefore a level on
  its date, not a point on a trend.

#### Degradation engine

At the 2026-10-15 reading, one of 24 packs has a projected end of life (`projecting`): Core 1 pack 4. It loses 9.97 ± 0.23 %/yr (r² 0.82 over 105 days) and would reach the 80% end of life in about 1.4 years (2028-03).

- The other 23 are `learning`. Core 2 pack 1 has a fitted loss of 13.32 %/yr, but at r² 0.27 nothing
  is projected for it.
- Both fits run across the recalibration steps above.
- Peer outliers: 0.

#### Pack risk

At the 2026-10-15 reading, all 24 packs are tier `low` (`heuristic-v1`). Home scores run 2–10 (median 2). The highest are Core 2 pack 1 (10) and Core 1 pack 4 (8), both driven by the fade fit.

- Three factors have no data on any of the 24 packs: peer fade, internal resistance and coulombic efficiency. Together they carry 0.55 of the weight. Internal resistance is `learning` on every Core.
- A pack's score does not equal the sum of its weighted factors: those of Core 1 pack 4 add to 21, and it scores 8. Why has not been investigated.

#### Cell-spread norms are not re-measured

The July figure for the wired fleet (3–6 mV between the cells of healthy packs at rest) has not been measured again. It is stated only as the earlier reading and **not carried forward**: repeating an old number does not make it current.

---

## 4a. Runway replay backtest (measured 2026-10-11, v1.187.19; live check 2026-10-15)

The runway model stayed inside the ±3 % backtest gate on every night of a live check. The section moved unedited to [`history/performance-record-2.md`](history/performance-record-2.md) on 2026-11-09, to keep this record under its size limit.

- **Backtest:** the runway's hours against the pool's actual discharge on 30 clean spans.
- **Live check, three nights (10-12 → 10-14):** the model gave 56.96 kWh against 57.74 measured (0.986).
- ★ **2027-01-01: not run again.** The method needs each Core's own PV and AC input and the packs' summed charge, which end on 2026-10-15.

---

## 4b. Runtime cost of the analytics path (measured 2026-09-11)

One report, `/api/equipment-health`, held the single-threaded analytics worker for 9,007 ms per 10-min recompute, and v1.151.0 brought it to 96 ms. Everything behind it had to wait (a head-of-line block). It was not a threading problem: load 0.22, 98.8% idle.

This was the first end-to-end latency measurement of the worker on the live host. The section moved unedited to [`history/performance-record-1.md`](history/performance-record-1.md) on 2026-10-26, to keep this record under its size limit.

---

## 4c. Runtime latency on the live host (measured 2026-10-13 → 10-15)

The add-on was listening about 3.3 s after its start, and a poll of the cloud took about 0.6 s at the median.

The figures come from the add-on's own log lines on the reference deployment: a 4-core Raspberry Pi, Home Assistant OS, Node 22.22.2 with SQLite 3.48.0 in the add-on image.

- Window: 2026-10-13 18:06:09 → 10-15 17:52:59 MST (47.8 h, the journal's retention).
- Source: the Supervisor's add-on log, which spans containers. `docker logs` returns only the current container; for it the two feeds match line for line.
- Processes: three. One was already running at the start, v1.187.23 ran from 10-14 05:22 and v1.188.0 from 10-14 20:32.
- Probes: sent at 17:56–18:08 on 10-15, one request in flight at a time.

#### The Cores went offline inside the window

★ The poll figures after 10-15 01:54:59 cannot be compared with those before and are reported separately. `refreshAll` polls only the devices that the cloud lists as online, so from then on a poll no longer fetched the five Cores.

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

- **Recorder.** The figures fall in the fast group of the 2026-10-11 reading. That reading covered ten boots (v1.187.3 → v1.187.14). Seven took 31–42 ms, with a seed of 23–36 ms. The other three took 134–164 ms. What made them slower is still not established. `PRAGMA optimize` still plans no `ANALYZE`.
- **First evaluation.** It is inside the 2026-10-11 range of 558–819 ms.
- **The 199 s is a design floor, not compute.** The alert set is trusted after a 180-s boot debounce from the first poll, plus at most one 20-s evaluation tick.

★ **The analytics alerts do not join within 2.5 s.** The 2026-10-11 reading said they did; 2.5 s is
only how long each pass waits for them.

- On the 05:22 boot the four analytics alert feeds first delivered 22.4–29.9 s after the server started listening.
- The 20:32 boot logged no first-delivery line for any feed, so the delivery times cannot be read from it. Why the lines are missing is not established.
- That boot did log that the feeds computed their first reports (cold reads) and that the alert set settled on a loaded store. The code logs a first delivery after a cold read.

**Earlier readings**

- Before v1.163.0 the boot `ANALYZE` alone took **9,725–12,374 ms** (about 99.7% of `createRecorder`).
- Before v1.186.0 the first full alarm pass waited on four analytics reports and took **63–105 s** (CHANGELOG 1.186.0).

#### The analytics worker is cold after a start

Code that asks for an analytics report at boot must ask again and check the field it needs. An early report can come back incomplete without an error, so a `try/catch` sees nothing wrong.

- **Measured 2026-09-04**: a `selfConsumption` report requested at +0 s and +15 s resolved with no usable load figure. At +75 s it returned 4.35 kW.
- **2026-10-11 boot**: four reports timed out at +30 s and were retried once.
- **This window**: one report timed out in 47.8 h, `report:degradation` at 10-15 03:33:59. That is 2 min 21 s after the nightly backup window (03:30:32 → 03:31:38, 66 s). Only the times are close; no cause is established.
- **Until v1.171.0**: the hourly charge-curve scan occupied the worker for **16–20 s every hour**
  (CHANGELOG 1.171.0).

#### REST poll duration

The medians are unchanged from the normal group of 2026-10-11, and there was **no slow phase** this time. No summary in 47.8 h had a p50 above 789 ms, across three processes.

One poll covers every device listed as online and runs every 60 s (`POLL_INTERVAL_MS`). At debug log level there is one summary per 30 successful polls (`poll duration over last 30 poll(s): p50 … p95 … max …`). The p50 is the median; 95 of 100 stay within the p95.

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
- **Cause**: `/api/history` is served by the same single analytics worker that builds the reports, so this is the head-of-line block of §4b. Requests in a burst finish within 14–16 ms of each other.
- During one dashboard session the process handled about 73 requests a minute.
- The v1.188.0 process logged no slow line, which shows only that no dashboard load was seen.

Probed one request at a time at 18:01–18:03:

- 19 endpoints, including a one-hour `/api/history`, took **9.5–19.7 ms** (median 12.7). Two calls each took the same time, so every cache was warm.
- `/api/summary/today` took 48.5 / 50.8 ms.

#### Documentation tab and Changelog dialog

Sending these files was never the slow part. The browser was: it rendered the whole file on every open, and cutting the files down removed that cost. The browser's time is not measured here.

| 10 GETs each through the Supervisor, 17:56 | Size | Min / median / max |
|---|---|---|
| Documentation | 28,151 B | 2.84 / 3.46 / 6.12 ms |
| Changelog | 23,302 B | 3.39 / 3.47 / 4.03 ms |

- Both are byte-identical to `DOCS.md` and `CHANGELOG.md` at 111247f.
- **Control**: at the same moment the same Supervisor served 580,588 B in 5.9 ms and files up to 32 KB in 2.5–2.9 ms.
- **The old files**: the control gives about 2.5 ms plus 5.5 µs per KB. At that rate the old documentation would take about 9 ms and the old changelog about 4 ms.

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
| Container in `docker stats` | 1.63–1.85 GiB, most of it SQLite page cache. In all there are 285 MB of anonymous memory and 2.13 GB of file cache; `docker stats` leaves out the inactive part of the cache |
| For trend, §4b (2026-09-11) | load 0.22, 98.8% idle, 3.7 GB used |

★ *2026-10-22 (§4d): This process started before the Cores went dark. One started while they were dark held its worker at about 37% of a core until v1.191.2.*

#### Database size

The live database is 3,350,618,112 B, with about 18.9 million samples and a write-ahead log of 7.6 MB. Samples retention is 1,825 days.

- **Snapshot**: the `/share` copy published by `VACUUM INTO` is 2,475,077,632 B and dated 2026-09-27. It was 14 days old at the 2026-10-11 boot and 18 days old on 10-15.
- **Left-over file**: a 1,917,849,600-B `analyze-probe.db` dated 2026-09-12 sits beside it. If `/share` is in the Home Assistant backups, it adds 1.92 GB to each.
- §4b's 1.72 GB is a September copy.

---

## 4d. The day forecast rebuilt on every read while every Core was dark (measured 2026-10-22 → 10-23)

With every Core dark (silent), v1.191.1 rebuilt the day forecast on every read and held the analytics worker at **36.7% of a core**. v1.191.2 fixed it: 1.80% on the same Pi.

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
- On v1.191.1, reads that need no forecast waited behind a rebuild for up to 2.97 s.
- **The 84 slow lines** (§4c: 50 in 47.8 h): the first 23 were a dashboard load at the start, up to 5.2 s. The rest were reads by the dashboard and Home Assistant, `/api/ha-state` up to 5.2 s.
- **§4c's 0.43%**: that process started before the Cores went dark. A Core's data in memory (its projection) survives the change to offline, so it kept its cached forecast.

#### Cause

`computeDayForecastUncached` cached only if a Core was projected, that is, had data in memory (`dpus.length > 0`). A process started with every Core dark had none.
- Projections live only in memory, and a Core the cloud lists offline is never polled.
- The forecast was complete all the same, from the panel's load and each connected Core's own recorded PV.
- Every report that needs the forecast paid for a rebuild, about 13 a minute from the alarm monitor, MQTT, the runway ticks and the self-warm. The caches keyed on the forecast's `generatedAt` never hit.
- It was not a new fault: v1.188.1 to v1.191.1 all replay at 10.6–11.1%.

#### Replay

v1.191.2 cuts the worker's CPU from 10.63% to 0.46% in a replay, which runs the production schedule
on recorded data.

- Setup: the real worker and client on an APFS clone of the `/share` snapshot (data to 10-18 19:01 MST), the live device snapshot moved to that clock, a 300-s window.
- Machine: Apple M5, Node 26.0.0, where a rebuild takes 0.48 s against the Pi's 1.6 s.
- Control: the same replay with the panel's Cores projected.

| Replay | v1.191.1, dark | v1.191.2, dark | Control, before → after |
|---|---|---|---|
| Worker CPU | **10.63%** | **0.46%** | 0.15% → 0.15% |
| `forecastAlerts` feed, mean / max (budget 2.5 s) | 943 / **1,496 ms** | 13 / 186 ms | 14 / 186 → 14 / 185 ms |
| Slowest MQTT report, mean / max | 1,489 / 1,776 ms | 107 / 150 ms | 12 / 102 → 12 / 103 ms |
| Eight forecast-dependent reports, one warm pass | **3,960 ms** | 40 ms | 38 → 38 ms |
| One forecast build, warm | 480–486 ms | 267–273 ms | cached |

- v1.191.2 also caches when only the house panel is projected. It rebuilds when the set of re-added dark Cores changes, or when a Core comes online and its first reading has not arrived yet.
- Each dark Core's PV is read once per build.
- Built at a frozen instant, the dark and control forecasts are byte-identical to v1.191.1's.

## 4e. Self-consumption, carbon and tariff while every Core is dark (measured 2026-10-26)

v1.191.3 cut the worker's load with every Core dark from 207 to 80 ms a minute, in a replay on the
test database `dense11` (below).

After v1.191.2 (§4d) three reports were still rebuilt on every read with every Core dark, each about 2.2 times a minute:

- **Self-consumption** was cached only with a projected Core (v0.15.13), and carbon read it again.
- **Carbon and tariff** were cached only with a projected Core too, as their `basisComplete` says.

#### Method

There was no live read, only synthetic databases with placeholder serials.
- They were read through the real read-only recorder and the worker's own report path.
- A frozen clock stepped through 10 min of the production schedule, after one warm pass that was not
  counted.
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
- **One Core that leaves and rejoins the source list every 30 s:** with every Core projected, the load rises from 767 to 807 ms a minute. With every Core dark it falls from 388 to 295.
- **Why it rises**: on each change the day forecast was already rebuilt (§4d). Self-consumption is now rebuilt too, for 38 ms a minute. v1.191.2 had served the entry from before the change for up to 15 min.
- **Same answers**: self-consumption, carbon and tariff are byte-identical to v1.191.2's (`darkFleetEnergyIdentity.test.ts`).

#### On the Pi

- **Expected:** scaled from `dense11`, 127 ms a minute less is about 0.7% of a Pi core. With every Core still dark the worker's 1.80% (§4d) should fall to about 1.1%.
- **Measured** after the release: 0.73% (4:44 of CPU over 10 h 45 min, 2026-10-27), from 1.6–1.7%.

#### Reading a report's own cache before the forecast (declined)

Reading a report's own cache first saves no forecast build, whatever the order. Since v1.191.2 the
forecast itself comes from a cache, 0.45 µs over a bare await (M5).

- 300 simulated 2-h runs of the schedule, each with a random start, give 4.00 forecast builds per 2
  h in either order.
- Only a variant that serves a skill, band or multi-day entry scored on a superseded forecast saves a recompute. In that simulation it served one for up to 4,380 s of 7,200 s, against the v1.186.5 rule.

---

## 4f. The panel-measured solar basis: the 7-day energy balance on the record (measured 2026-11-09; the line's figures again at 1.05 on 2026-11-17; on the refitted night terms 2026-12-02)

The check refused no honest week of readings that had enough days. It did refuse a planted over-read, a test error of 10% on every slot, after at most 5 accepted nights.

#### What the check is

While the house Cores are dark on the vendor cloud, the night plan may take its solar from the house panel, which reads each Core's chargers itself (`src{n}_pv_w`, per slot). A 7-day full-day energy balance must pass first.

- **Agreement, not accuracy.** The check shows **agreement with the plant's measured energy balance, not an accuracy**. It limits a reading only from above. A lasting over-read below its blind band is not caught.
- **The line.** The reading is refused above the week's line, not on it. The line is 1.05, or 1 + 630 Wh a slot-day ÷ the estimate where that is higher (v1.212.0). From v1.204.0 through v1.207.0 it was 1.04.
- **Nights.** At night the true solar is 0. The nights can therefore only lower the estimate.

For each slot, the balance compares the reading with what the plant's own metered flows account for:
- the slot's change of energy, from its percentage and the panel's capacity per source;
- AC out and AC in, through constants measured per slot and Core against that Core's own solar meter;
- standing terms. Since v1.211.0 the night terms are refitted on the panel's own nights of [E−42, E−15], E being the evening judged. The daylight battery energy is read at the scale those nights show.

Engine: chapter 15 part 5, "The panel-measured solar basis".

#### Conditions

The recorder snapshot published 2026-11-06 18:05 MST, opened read-only. Whole days run through 11-05: 11-06 is partial, and 11-07 → 11-09 are not in it.

- Capacity: each slot's is the panel's own `fullCap` (nameplate, 30,720 Wh).
- Constants: fitted on the whole days the membership record vouches for (from 2026-08-21).
- Each evening was judged only on whole days up to the evening before.
- The Core-era windows are in sample: the constants were fitted on their days. The dark-era windows
  are not.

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
| Dark evenings 10-28 → 11-07 | Pass, 0.9789–1.0205 (0.9882–1.0285 before). None refused. 24–27 usable nights a slot. |
| Night residual, evening of 11-01 | −0.95 kWh a night on the refitted night terms; −1.65 on those fitted in the Core era |
| Recorder's extract to 2026-12-02 (36 dark evenings 10-28 → 12-02) | None refused; 0.9765–1.0290. With the low-solar allowance none of 38 evenings to 12-04 |
| Its week to 11-30 | 1.0290; 1.0590 on the Core era's night terms, which refused 12-01 and 12-02 |

#### Over-reads: what the check catches

An over-read of 10% or 25% planted on every slot was refused from every start, after at most 5 accepted nights. One of 3% can pass to the end of the test.

| Blind band (line ÷ R − 1) | Evening of 11-01 | Evenings 10-28 → 11-07 |
|---|---|---|
| Now | 3.5% | 3.1–7.3% |
| Before v1.212.0 | – | 2.9–7.3% |
| At 1.04 | 2.6% | 1.9–6.2% |

**Every slot, from 8 starting evenings** (10-27 → 11-03). Check G6 is blind here, because the panel's daily total was scaled too. Cells: from how many starts it was refused by 11-07, and the accepted nights before. A dash means no separate figure.

| Over-read | Now | Before v1.212.0 | At 1.04 |
|---|---|---|---|
| ×1.03 | none | – | 1 |
| ×1.05 | 5, after 5–8 | after 5–7 | 7 |
| ×1.10 | 8, after 2–5 | after 2–4 | 8, after 2–4 |
| ×1.25 | 8, after 1–2 | – | 8, after 0–2 |

**Every day with panel readings, from 10-20.** Cells: the first refused evening.

| Over-read | Now | Before v1.212.0 | At 1.04 |
|---|---|---|---|
| ×1.03 | 11-03 (11-02 reads 1.0511 on a line of 1.0520) | 11-02 | 11-01 |
| ×1.05 | 11-01 | – | 10-30 |
| ×1.10 and ×1.25 | the first evening | – | – |

**One slot only, from the 8 starts**

- ×1.10 was refused from none of 8 (3 at 1.04).
- ×1.25 was refused on slot 1 or 3 from all 8, and on slot 2 from 7, after 2–6 accepted nights.
  Before v1.212.0 slot 2 was refused from 8.

**The recorder's extract, from 12 evenings** (10-20 → 11-24), at the 1.05 line alone. Cells: the accepted nights before the refusal.

| Planted on | ×1.03 | ×1.05 | ×1.08 | ×1.10 | ×1.15 | ×1.25 |
|---|---|---|---|---|---|---|
| Every slot | 5–13 | 4–8 | 0–6 | 0–5 | – | – |
| Slot 3 alone | – | – | 5–13 | – | 4–7 | 0–5 |

If every battery percentage is read ×1.03, the worst honest week is 1.0331, and ×1.05 is refused
after 4–9 accepted nights.

#### Energy bridge and cost

- **The energy bridge's check at nameplate capacity (G3)**: 0 revocations of its trust. The lowest was 0.828 of the bound (slot 3, 11-02). That is under the 0.85 line, but for less than its one-hour hold.
- **Until v1.207.0** the bridge fell to nameplate capacity 45 days after a Core's last pack rows, due 2026-11-29 for this outage.
- **Worker cost** on a development machine: 0.91 s and 582k rows cold, 3 ms warm, 10 ms and 12k rows the next evening. The add-on's host is to be measured.

#### Availability

How often the present check refuses a night is not measured. The round-2 review estimated it by resampling (chapter 15 part 5, "Availability"), at the 1.04 line with the Core era's night terms. It was not repeated at 1.05, on the refitted night terms or with the low-solar allowance.

Each refusal is v1.203.0's plan: the cushion-only plan, or before a long gap its long-gap fill. The outage line is the same either way.

#### What it writes

A replay accepts the panel's solar on 9 nights (10-28 → 11-05). On these the plan arms the 50% reserve with a cost force-charge toward 67.7–90%, decided at 21:30. v1.203.0 armed 29–30% or nothing there, except on Friday 10-30.

**How it was replayed**

- The recorded nights ran through the real planner and actuator: cost mode, ceiling 90, floor 16, ×0.944, 270 W (`panelPvReplay.test.ts`).
- The verdict and the selection are this release's, recomputed at 21:30, 22:30 and 00:30.
- The solar band is round 2's planning band on the panel-measured basis. A test program built it from the first GHI values written and held it all night. The worker's planning layer was not replayed, because the record holds no weather.

**Night by night**

- **The 12 refused nights** arm exactly what v1.203.0 would write, decided at 21:30 (v1.213.0).
- **Friday 10-30** gets the solar-headroom ceiling, 79.1%. v1.203.0 armed 50% toward the long-gap
  fill to 90.
- **Saturday 10-31** has a target of 90% that is never written. Sunday's 71.7% replaces it for the
  Monday window that both share.

| kWh, without Saturday's superseded plan | Sized | Expected | v1.203.0 sized | v1.203.0 expected |
|---|---|---|---|---|
| The panel nights | 314.74 | 273.43 | 88.02 | 28.82 |
| All 21 nights | 508.29 | 360.87 | 307.93 | 123.95 |

**If the solar band is off**

- **By 5%:** A ±5% band moves each fill by up to about 2 points, and the panel-night sums by about 9–11 kWh. The fills on the 90 ceiling do not move (10-29, and the superseded 10-31). From ×0.95 through ×1.4 the reserve writes (50) and the line do not move with the band.
- **By more:** No reserve write moves up to ×1.4. At ×1.5 three writes fall: 11-01 and 11-02 to 49, 11-04 to none. The line still does not move.

**If the panel over-reads**

- **On the planning band alone,** with the balance's verdict left as it was, a panel reading of
  ×1.05 to ×1.25 moves no reserve write and no line.
- **An over-read on every day:** planted on the record itself from 10-20 (the panel's daily total scaled alike), the balance refuses ×1.10 and ×1.25 from the first evening, ×1.05 after 4 accepted nights (2 at the 1.04 line of v1.204.0 to v1.207.0) and ×1.03 after 6 (5 before v1.212.0, 4 at the 1.04 line).
- **What a refused night then writes:** v1.203.0's plan. Its reserve write is 29–30% or none, instead of 50. The exception is Friday 10-30, whose fill rises from 79.1 to 90.
- **Where 11-02 is refused** (×1.05 and above), the write for that night in resilience mode is 30% instead of nothing. The outage line is unmoved.
- **The same over-read from a later evening on:** Planted from another recorded evening (each of 10-27 → 11-03), it was accepted on up to 8, 5 and 2 nights (×1.05, ×1.10, ×1.25; 7, 4 and 2 before v1.212.0) before the balance refused it or the replay ended (11-05), and ×1.03 on every night to the replay's end from every start (up to 9); every accepted write was 50 and the line never moved.

---

## 5. Review & audit history

Adversarial review (independent readers try to refute each finding) is the standing quality gate for this codebase. Here are its cycles in short. The full detail is in the CHANGELOG entries (`ecoflow_panel/CHANGELOG.md` + `CHANGELOG-ARCHIVE.md`). Mutants are deliberate faults that a test must notice.

| Date | Scope | Findings confirmed | Resolution |
|---|---|---|---|
| 2026-07-10 | 21-dimension adversarial audit of the live system | 79 raised, **58 survived verification** | v1.3.0–v1.5.x (alarm integrity, engines/physics, TUI display clusters) |
| 2026-07-12 | 30-day ground-truth engine review — 72 agents against the recorder DB + alert telemetry | Findings **F1–F31**. The operator deferred F1 (quiet-hours critical break-through + mobile push), the only finding left open | v1.8.0 → v1.23.0 (remediation completed 2026-07-14) |
| 2026-07-13 | Adversarial review of the v1.12/v1.13 diff | **12 confirmed**, 0 refuted. The faults in the code were of four kinds: invented energy, a restart gap judged too early, an outdated push, a way round the rules for dropping rows | v1.14.0 |
| 2026-07-15 | Whole-system log + performance + math audit — 24 agents, 11 dimensions | 6 raw → **3 confirmed** (1 alarm-delivery, 2 display honesty) | v1.24.0 |
| 2026-07-15 | Ground-truth accuracy assessment — 25 agents; every predictive engine cross-validated against GHI archive, array physics, energy conservation | System graded **A−**. **1 confirmed defect**: the runway simulation left out the DC→AC discharge loss, which made it too optimistic | v1.26.0 (+ v1.27.0 dispatch companion) |
| 2026-07-17 | P10/P90 band calibration audit + statistical follow-ups | Calibration found dormant since v1.23.0; 4 deeper statistical findings; 1 review-round defect | v1.30.0 (activation), v1.31.0 (integrity) |
| 2026-07-17 | Cross-model constant re-derivation — 21 agents over the v1.24–v1.27 energy math | The constant for a full charge and discharge was wrong (0.945 → **0.86**, `DISPATCH_ROUND_TRIP_EFFICIENCY`), and 3 related ones | v1.32.0 |
| 2026-07-18 | Night-charge pre-merge reviews (per-increment): tariff model ×13 agents, sizing brain ×13, advisory stack ×18 | Tariff: hardening, such as a weekday (DOW) that needs no ICU data and a check that rates are confirmed. Sizing: **2 critical safety-direction** faults: too small a buy on a deep shortfall, and a full battery that cancelled the gain unnoticed. Stack: **9** (4 high), among them a readiness gate that could never open and car charging (EV) lost from the load | v1.36.0, v1.37.0, v1.38.0 — all fixed pre-ship |
| 2026-07-20 | Post-merge adversarial review of the shipped v1.37.0–v1.38.3 stack, plus a second pass attacking the fix diff itself | **18 confirmed (4 high)** + **10 on the fix diff** = 28. The main one: results recorded in mid-window were never completed, so the readiness gate never got its nights | v1.39.0; live-verification hotfix v1.39.1 (ICU locale fallback) |
| 2026-08-20 | Faults when the Cores in the home change, prompted by the physical Core 3 → Core 4 pack swap | Confirmed: the app assumed that the Cores of the home never change | v1.92.0 → v1.100.0, all live. The lesson: **a repair that waits for an event never runs if the event was missed**. It must act on the state instead. |
| 2026-09-03 | Whole-system audit | **21 findings** | v1.120.0 → v1.123.0, all live and tested with mutants |
| 2026-09-04 → 09-05 | Detailed log audit + remediation | 16 confirmed | v1.124.x: notifications through Home Assistant (HA). Before, a push reached **nobody**: the repo used `persistent_notification` only, never `mobile_app`. v1.125.x: a cushion that can be met. v1.129.x. v1.130.0: restarts no longer distort the alarm figures. v1.131.0 |
| 2026-09-05 | v1.130.0 release post-mortem | **1, process** | The release **silently did not happen** while every workflow was green. Details below |
| 2026-09-05 | Five signals that said more than they knew | **5 confirmed** | v1.131.0: each was a detector or status field that **could not report what it claimed**. Details below |
| 2026-09-05 | Live verification of v1.131.0 | **1** | v1.131.1/.2: the standby fix was **necessary and not sufficient**. Details below |
| 2026-09-06 | Weekend-arbitrage investigation — 171 agents, every claim faced 3 adversarial verifiers | **23 survived, 32 refuted, 25 unresolved** | The Friday 0 kWh buy was correct. Six changes that make the plan easier to read → v1.132.0. Details below |
| 2026-09-07 | Engine/UI review cycle F1–F12, shipped in two authorised batches | F1–F6 then F7–F12 confirmed | v1.134.0 → v1.144.0: the Energy page could finally show money; details below |
| 2026-09-08 | False "EcoFlow data restored" push, traced to its cause in the log ring | **1 critical defect**: the message named the wrong event | v1.138.0, v1.139.0: the push had announced the return of readings that had never arrived. Details below |
| 2026-09-10 | Old answers of the cloud: first worked out from the code, then measured | **1 confirmed, mechanism established** | v1.142.0, v1.143.0: the EcoFlow cloud can serve a **stale shadow**, an old copy. Details below |
| 2026-09-10 | Log audit round 2 — 6 families, adversarial verification | 83 raw → **27 survived**, 22 refuted | v1.145.0–v1.148.0: one status family was 84% of all push volume; details below |
| 2026-09-11 | Documentation freshness + GitHub surface audit | **2 doc-correctness defects, 1 engine defect** | v1.149.0: DOCS.md had stated the advisor's basis gate wrongly. Details below |
| 2026-09-13 → 09-15 | Six-lens log audit — 15 agents, every finding adversarially verified | **4 confirmed** | v1.158.0 fixed three notification defects. The main one: an alert about an idle pack's falling message rate was held back, then still sent after the session had recovered. The fourth is recorded. |
| 2026-09-17 | Force-charge past the 50% reserve ceiling — 28-agent adversarial review before first run | **4 defects fixed before it ever ran** | v1.165.0. The main one: the first version stopped repeating the OFF after ~18 min, which could have left force-charge on into the 16:00 on-peak. Now the OFF is repeated every 15 min while force-charge reads on, and its escalation is spoken. |
| 2026-09-20 | Log audit | Findings shipped in two releases | v1.171.0: the hourly pack scan occupied the analytics worker for 16–20 s every hour. v1.171.1: the plan of a past night could act against tonight's decision. Also, an EcoFlow "success with no data" wiped every Core's readings and pushed a false all-clear. |
| 2026-09-22 | Dashboard audit | All findings shipped | v1.175.0 → v1.183.0. Examples: the LIVE pill read green through a cloud outage, and "Comfortable" was shown when nothing had been projected. |
| 2026-09-24 | Production log review | Confirmed findings shipped | v1.186.0. The main one: the readiness gate counted every cost-mode night as an engine fault, so `auto` could never act (§3). Also, the first alarm pass after a start waited 63–105 s on analytics (§4c). |
| 2026-10-03 | Production log review | Confirmed findings shipped | v1.187.10. October is priced at winter rates now (billing-cycle seasons). A cloud "offline" flag is held while the Core's data still flows. A frozen panel reading is published as unknown. Pack end-of-life is dated again. Info alerts are no longer dropped on arrival (§1). |
| 2026-10-10 | Mutation-harness conversion to the parallel runner (PR #509) | **1 test that no longer tested anything** | Running every harness again surfaced `mutate-analytics-worker` xi as an equivalent mutant, one that changes nothing: v1.187.10 had moved the guard it tests into `publishReadiness`. Now corrected; 12/12. ★ A release that moves a guard can silently do this, so rerun the harnesses after one. |
| 2026-10-11 | AppArmor profile review — complain-mode profiling of the running add-on and of an isolated boot | Profile narrowed | v1.187.15: two capabilities instead of ten, and only the socket families in use. `/etc`, `/package`, `/command` and persistent `/var` subtrees are write-locked. `apparmorProfile.test.ts` and `mutate-v1187-15.mjs` hold this in place. |
| 2026-10-11 | Documentation and security review — README, SECURITY.md, DOCS.md and `docs/` read against the code | 2 write routes without the write gate. 3 workflow steps on an action tag that can move. 1 blind spot of the anchor checker. ~375 documentation corrections | v1.187.16: `POST /api/alerts/outcome` and `POST /api/energy-history/backfill` gated; `writeRoutesGated.test.ts` tests every write route (harness `mutate-v1187-16.mjs`). The last three actions are fixed to commit SHAs. `check-mutant-anchors.mjs` reads `.txt` targets, so CI checks the AppArmor harness too. DOCS.md chapter 12 put together from its scattered addenda. |
| 2026-10-11 → 10-12 | Reviews of v1.187.17–v1.187.19. The workflow action pins: four readers (lenses). Fleet shape, the worker's boot basis and the release reconciler: three lenses each, the last two reviewed twice. The runway's measured basis: three lenses, then a final review. A skeptic per finding | 62 raw → **50 confirmed**, 12 refuted | Both headline defects were caught before merge; details below |
| 2026-10-12 | Production log review, 10-10 18:07 → 10-12 10:10, by three lenses (warnings, boots, Supervisor) with a skeptic per finding. Then two-lens reviews of each fix over two rounds, an integration review of the merged tree, and a same-day follow-up to 19:35 | 36 raw → **31 confirmed** | v1.187.20, v1.187.21: four defects and one wrongly spoken warning fixed; details below |
| 2026-10-13 → 10-14 | Production log review, 10-12 19:30 → 10-13 16:50, and reviews of fixes A–D | 3 defects + 1 requested change. Reviews: 60 raw → **55 confirmed** (a finding raised by two lenses counts twice), 5 refuted | v1.187.22, v1.187.23: a false spoken charge level and a misleading purchase figure corrected. Details below |
| 2026-10-13 → 10-14 | Documentation restructure. Planning: 12 agents, ending in a completeness critic and a revision. Then five commits and a five-lens review with a skeptic per finding, one fix round and a recheck. The lenses: facts against the code, losses, links and rendering, public wording, CI/CodeQL/harness | Plan: **16 critic gaps**, all closed in the revision. Review: 15 raw → **13 confirmed** (12 distinct, 4 medium), 2 refuted; the recheck closed all 13 | v1.188.0: the Documentation tab is now an operator guide, not the manual. Details below |
| 2026-10-14 | Live verification of v1.187.23 (deployed 05:22) and log review to 18:13; then the first arm with an expected figure, 21:32 under v1.188.0 | **0 defects** | The start was clean, and the first plan armed with an expected figure. Details below |
| 2026-10-14 | Design: winter cost charging moved to the tariff's 10:00–15:00 super off-peak window. The overnight charge stays as an outage backup. 12 agents: 5 code maps, 2 competing designs, 2 judges (safety, operator), synthesis, a completeness critic, revision | **15 critic gaps**, all closed in the revision | No code then; shadow since v1.189.0; details below |
| 2026-10-18 → 10-19 | Held readings of offline Cores; the end of the night-charge write; the LAN console | An offline Core's last values were recorded as fresh samples (§6) | v1.188.1 records only fresh readings; details below |
| 2026-10-22 → 10-30 | Any home by options; the cost of rebuilding reports while every Core is offline; lifetime counters | Measured on the live host and by replay (§4d, §4e) | v1.191.0 to v1.193.0: the options describe the home; details below |
| 2026-10-31 → 11-09 | The planner's physics and the outage line | With the Cores dark every plan was refused for its solar basis, and from 10-16 nothing charged overnight (§3) | v1.194.0 to v1.203.0: a plan can rest on the cushion alone while the solar basis is refused. Details below |
| 2026-11-10 → 12-06 | The plan's solar from the panel's own readings, admitted by a 7-day energy balance (§4f) | The balance refused the evenings of 11-16, 11-17, 12-01, 12-02 and 12-05 (§3). The panel's feed stalled again on a session 8.3 h old, so the session's age is not the cause | v1.204.0 (123 mutants). The line went from 1.04 to 1.05 (v1.207.1). The night terms are refitted on the panel's own nights (v1.211.0). A low-solar week gets an allowance (v1.212.0). The daily session rebuild of v1.210.3 was removed in v1.211.0. |
| 2026-11-20 → 11-23 | A Core out of the backup pool; what becomes of the force-charge's ON | One Core was out of the pool for 44.5 h, and no alarm came; details below | v1.208.0 raises an alarm, and a notice at the return (385 mutants). v1.209.0: the force-charge follows the pool, and the ledger records what became of the ON (244, 183 and 143 mutants in three harnesses). |
| 2026-12-10 → 12-16 | The evening notice, the switch-on of the force-charge, Home Assistant's Energy settings, the batteries' energy by source | A failed push cancelled the night's charge. Over 21 nights a slot missed the first ON on 10 of the 20 that force-charged. The source counters took three review rounds, each with corrections. The log review of 12-15 brought three fixes | v1.213.0 arms on either channel; details below |
| 2026-12-21 → 12-22 | What the panel can say while the Cores are silent | Gaps left by the silent Cores, not review findings | In v1.217.0 the panel's card says when its reading is not fresh (158 mutants). v1.218.0 forecasts solar from the panel's readings (144). v1.219.0 adds a battery temperature alarm from the slot's reading. In v1.220.0 the runway counts the panel's solar (104). |
| 2026-12-23 → 12-28 | Alert delivery: changes overnight, restarts, a panel outage, old answers of the cloud | Over 40 random days 37 alerts that rose at a restart were never announced (none since v1.220.2). A second reader reproduced each finding. Two changes were withdrawn after review (v1.220.3) | v1.220.1 to v1.226.0: the charge-level announcements go on through a panel outage, but not while the Cores are silent. Details below |
| 2026-12-28 → 12-31 | The cost charge in the daytime, and how a charge ends | Switching night charging off left a raised reserve in the panel | v1.227.0 to v1.229.1: the cost charge can run in the daytime, off as shipped. Details below |
| 2026-12-31 → 2027-01-01 | Faults of the equipment, and short drops of the panel's connection | An error code of a battery unit was announced once and then stood for days on a list. A drop of the connection for seconds announced every critical of the panel again | v1.229.3 to v1.230.1: an equipment fault is repeated until it is acknowledged. Details below |

The lessons this table exists to keep:
- A finding counts only after independent adversarial verification.
- Findings on the unsafe side (a buy too small, a runway too optimistic, a silenced alarm) ship with a regression test for that fault.
- Reviews of fixes have repeatedly found real defects: the 07-20 second pass, the v1.26 in-review catch, the v1.131.1 live check. So the review after the merge is part of the process, not a formality.

#### What the 2026-09 cycle added

From outside, *silence and correctness look the same*, and a review cannot tell them apart. Empty displays therefore now say why they are empty: `blockedReason`, `arm_disposition`, `cost_ceiling_basis`, `standbyBlockedReason`.

- Three findings had this shape: a release that never ran, a detector that never fired, and a ledger row that recorded an impossible night as a quiet one.
- All three looked healthy. They survived because nothing contradicted them.
- Two were caught only by **querying the device after shipping a fix that reviewed as correct**.

#### What the 2026-10 cycle added

The most serious finding was correct code under a wrong label. The night-charge figure announced on 10-12 was the worst case that the target is sized on. It was computed as designed but presented as the purchase.

- The fix changed no sizing value, only what each line states.
- The final review then audited every spoken and pushed number against the quantity the system acts on, and found six more.
- Two findings were checks that could not fail. The rule for the documentation's list of writers was satisfied by ordinary text. The v1.187.21 control test passed on cases other than the one it named.
- Across the cycle a skeptic tested 173 raw findings and refuted 24 (14%). In the September audits above it was 32 of 80 and 22 of 83.

#### What the cycles to 2027-01-01 added

The release before became the reference: eight releases from v1.220.2 to v1.228.0 also ran beside it on the same input. The release notes say what differed, so "nothing else changed" is a count that can be checked.

- The input was 40 to 3,600 random days of alerts, 1,600 random outages, 320,892 states of the panel, and 480 and 500 random nights.
- v1.221.0 was also compared with a second program written from the reference chapter alone. Over
  4,700 random scripts there was no difference.

#### Committed mutation harnesses

**186 harnesses, with 10,383 anchor-asserted mutants (deliberate faults), at v1.230.1**; the CI-checked current figure is the one in `README.md`.

| Reading | Harnesses | Mutants |
|---|---|---|
| v1.188.0 | 107 | 2,529 |
| v1.187.16 | 91 | 1,867 |
| v1.187.15 | 90 | 1,861 |
| 2026-09-11 | 30 | 203 |
| before that | 17 | 102 |

- `scripts/check-mutant-anchors.mjs` checks in CI that each mutant still finds its place in the code (its anchor). A harness whose anchors stop matching does not fail, it stops running, and looks like a clean one.
- Two harnesses recorded a **removed** mutant with the reason, rather than leaving a survivor in the count for good. One provably changes nothing. The other needs a state that the tests cannot construct.
- Since 2026-10-10 every harness runs its mutants in parallel, each in a private copy of the tree (§7).

★ **A harness result is meaningless against a red tree**, that is, when a test already fails without any mutant. Then every mutant counts as caught, and the number looks like a true clean sweep. Twice in the 2026-09 cycle a harness reported a full kill count while two tests were already failing. Confirming `0 fail` before reading any harness result is now part of the procedure.

### 5.1 Details of single reviews

#### 2026-09-05: v1.130.0 release post-mortem

- The merge carried the code and CHANGELOG but not the `config.yaml` bump. `tag-release.yml` then ran only when that file changed, so there was no tag, no image and no release.
- `scripts/check-release-pr.py` now guards against this. It was verified against the tree that failed.
- Since 2026-10-11 `tag-release.yml` runs on every push to `main` and fails a `Release vX` merge that changed no version.

#### 2026-09-05: Five unearned signals

- Inverter standby was measured only under a whole-house condition that no occupied house meets.
- The return from a night charge counted as done once the cloud acknowledged it.
- The detector for a falling message rate never looked at a silent device.
- The example in the alert telemetry paired one device's title with another's id.
- A dead push channel reported no failures.
- 16/16 mutants were caught.

#### 2026-09-05: Live verification of v1.131.0

- The standby fix was not sufficient. `ac_out` reads 0 on all five Cores because the DPUs (the Cores) feed the house through the SHP2 link, not their own AC output port.
- An honest empty display (`blockedReason`) shipped rather than an improvised other source.
- The new field then **contradicted the release note that introduced it**. v1.131.2 corrected that.

#### 2026-09-06: Weekend-arbitrage investigation

- The refutation rate is the point: more claims were refuted than survived.
- The weekend gap is **~$25–42/yr**. All weekend hours are off-peak, so the gain is 1.77 c/kWh at a flat efficiency of 0.86. There is no on-peak to avoid.
- A Thursday top-off **cannot** help: the usable band is 68.2 kWh, the draw ~105 kWh/day.
- The six changes that make the plan easier to read: 8/8 mutants caught.

#### 2026-09-07: Engine/UI review cycle F1–F12

- The DB snapshot now says how old it is, and the discovery table lists what it really published.
- v1.141.1 was a same-day **correction**. The `object_id` of v1.141.0 had no effect, because HA makes the entity id from the *name*. The rename therefore never reached the twelve circuit sensors.

#### 2026-09-08: False "EcoFlow data restored" push

- The device went OFFLINE at 15:52:31.591 and the "restored" push fired at 15:52:31.893, **302 ms later**.
- `lastUpdated: 0` for that SN proved that no fetch of its readings had ever succeeded.
- v1.138.0 made the message follow the right event: `refreshAll` now returns
  `{attemptedSns, failedSns}`.
- v1.139.0 **deleted the doorbell entirely**, once it was settled that error 1006 belongs to the product class. A test that fails the build keeps it from returning.

#### 2026-09-10: Cloud-shadow investigation

- A stale shadow is a 200 OK that repeats the previous body byte for byte. It blinded every freshness check that relied on "the request succeeded".
- The mechanism was first read in the code: `setDeviceQuota` replaces everything, there is no cache/ETag, and MQTT translation is DPU-only. Then 12 channels were measured across 1,558 minutes.
- v1.142.0 added `contentStaleSinceMs` and the stale-shadow detector. v1.143.0 kept the long-lived clocks through the 60-s rebuild.

#### 2026-09-10: Log audit round 2

- Here too, many claims were refuted.
- The log ring **is** the incident window (~53 h reach).
- A success line for every poll was 32.5% of log bytes. It became a periodic p50/p95/max summary.
- `basisBlockedBy` now names which basis gate closed.
- ★ **A claim made earlier in this cycle was falsified.** Two releases had been justified by how far back the log reaches, which required `LOG_LEVEL=debug` to be off. The earlier review notes recorded it as standing.

#### 2026-09-11: Documentation freshness

- DOCS.md gave the basis gate as `≥ 0.9`. `PERFORMANCE.md` had **found and corrected the identical error in its own text on 2026-09-06**. The binding reference it was measured against stayed wrong for five more days.
- DOCS.md also listed two of `poll_health`'s three reasons.
- The engine defect is that `bandSigmaCal` can mean five things (§2). It was found by refreshing a
  table, not by reading code.
- Six README claims had silently rotted; `scripts/check-doc-claims.mjs` now fails CI on any of them.

#### 2026-10-11 → 10-12: Reviews of v1.187.17–v1.187.19

- The boot-basis fix, as first written, reset the runway's carried recent load. A reset during a panel-load gap made the runway unavailable and set off an active runway alarm again.
- The reconciler's downgrade check, before merge, fired only on the push that changed the version. Later pushes stayed green while `main` still offered a downgrade.

#### 2026-10-12: Production log review

| Step | Findings |
|---|---|
| Log | 10 raw → **7 confirmed**, 3 refuted: 4 defects, two of them raised by two lenses, and 1 configuration item |
| Fixes, two rounds | **13**, then **3** |
| Integration | **7** (1 high) |
| Follow-up | **1**, and its release review 1 (low) |

v1.187.20 fixed four defects:

- A push about changed settings, held for quiet hours, was lost at a restart.
- A 59-s host-load spike during a Home Assistant update was spoken. It must now last 5 min.
- The first build of the charge curve overran its 30-s budget at every start.
- Hot backups copied the live WAL database while it was being written.

The high integration finding: the backup journal measured its file by path and then renamed it. That failed the required CodeQL check (`js/file-system-race`) on the release PR. The fix branch had no PR of its own, so CodeQL first saw it there. It took two rounds to solve.

v1.187.21: a warning about a pack's cell spread against its peers was spoken at 18:32. That pack's own warning has been push-only since v1.187.12. The peer warning is now pushed, not announced.

#### 2026-10-13 → 10-14: Production log review

The log held a host reboot at 22:02. It also held a night charge that was armed on its worst-case
figure and then cancelled.

- **A:** After the reboot only one Core of three had reported. The charge-level (SoC) announcements averaged that one (49% against a 52% pool) and spoke a false 50%. They now wait until all data is loaded.
- **B:** Three checks of the speakers in 31 s put a push and its "Resolved" 20 s apart. A confirmation now spans two check periods.
- **C:** The announced "Buy ~64.2 kWh" was the islanded worst case the target is sized on (delivered/buy median 0.49 over 7 nights). Every spoken, pushed and card line now states only the charge that the write makes. The worst case appears once, labelled as the sizing basis.
- **D:** The Changelog dialog rendered the whole 329,715-B file. It is now kept ≤ 32 KiB.

Each fix had a three-lens review with a skeptic per finding. One integration review followed. After it, a final review read the merged tree through four lenses: combined, life-safety, release, and an audit of every spoken and pushed advisory. It found 11, of which 6 came from the advisory audit and 5 concerned the release. 8 were fixed in v1.187.22 and 3 shipped as v1.187.23.

#### 2026-10-13 → 10-14: Documentation restructure

- The Documentation tab went from the 1,171,496-B manual to a 28,151-B operator guide (§4c).
- The reference moved to `docs/reference`: 656 of 665 sections byte-identical, the rest declared edits. The release log moved to `docs/history`, kept unchanged by a hash.
- `check-docs` D1–D11 runs in CI. The main finding: ordinary text satisfied the rule for the list of writers (D11), so rows of it could be deleted with the check green.

#### 2026-10-14: Live verification of v1.187.23

- The SoC ladders withheld 12 ticks and opened 523 ms after start. The alert set settled 199 s after the first poll.
- No warning or error line, and nothing spoken.
- At 21:32 the first plan armed with an expected figure, the v1.187.22/.23 feature. It logged ≈3.3 kWh expected toward 59.8%, beside an islanded worst case of ≈13 kWh (§3).
- v1.188.0 had been deployed at 20:32; its changes to the night-charge actuator and force-charge files are comments only.

#### 2026-10-14: Design of winter cost charging

- The judges disagreed: safety wanted two separate tracks, operator one cycle of typed legs. The synthesis took the cycle.
- It ships in slices, and the first write nothing at mid-day.
- The write switch waits for at least 5 winter weekdays of preview. It also waits for a replay of the panel's return to the battery (re-entry) and an attended device test.

#### 2026-10-18 → 10-19: Held readings, write, console

- v1.188.1 moved the old readings already written to `held_samples`. None were deleted.
- v1.189.0 keeps the night-charge write out of on-peak and raises an alert when a restore is not confirmed. It starts the daytime charge as a preview that writes nothing.
- v1.190.0 serves the console over SSH and ends telnet.

#### 2026-10-22 → 10-30: Any home by options

- v1.191.0 takes the site clock, the tariff, the array, the devices and the limits from the options. A test compares every default with the value before, and each difference is declared.
- v1.191.2 and v1.191.3 cache the day forecast and self-consumption for a dark fleet.
- v1.193.0: lifetime energy counters never step down or jump.

#### 2026-10-31 → 11-09: The planner's physics

- v1.194.0 counts solar surplus at the efficiency of charging.
- Since v1.196.0 the add-on writes the same line that the plan is sized on.
- v1.197.2: AppArmor confines what the add-on reads.
- v1.199.0, v1.201.0 and v1.202.0 base the cushion and the hour-by-hour calculations on the packs'
  measured capacity and count the Cores' standby.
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

- v1.221.0 goes on announcing the charge level through a panel outage from the Cores' own streams,
  so not while they are silent.
- In 6,981 outages put into the plant's record it makes 1,655 of 1,832 announcements during the outage, half within 58 s and 95% within 96 s. v1.220.3 made none.
- v1.225.0 was played over 4,342 nights and evenings with old answers.

#### 2026-12-28 → 12-31: The cost charge in the daytime

- Side by side on random nights, 473 of 480 were the same as in v1.226.0 in every write, message and record. With the new option unset, 480 of 500 were the same as in v1.227.0. The notes name what the others differ in.
- v1.227.0: 147 deliberate faults, each caught.
- v1.228.0: the cost charge can run in the super off-peak window, off as shipped. 242 deliberate faults, each caught.
- v1.228.1 and v1.229.1 correct what the card and the evening notice say.
- v1.229.0 always waits for the lowest rate where no outage margin is set. First live charge on 12-30 (§3).

#### 2026-12-31 → 2027-01-01: Faults of the equipment

- v1.229.3 does not announce a short drop of the connection.
- v1.230.0 repeats an equipment fault until it is acknowledged, names a new alarm in its own words, and makes an offline Core an advisory.
- v1.230.1 shows a fault's true start and reconnects again after 15 minutes while the blind alarm stands.

---

## 6. Known limitations & data-gated features

The conditions below look like gaps but are by design. They are listed so nobody takes an `unknown`/null reading for a fault.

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

Nothing replaces the readings of single cells and packs. If the panel's slot does not report an over-voltage, a spread or a hot cell, nobody sees it.

#### The panel's feed stalls, and nothing else sees the battery

★ The panel's readings stop from time to time, and while the Cores are silent nothing else sees the battery. During a stop no alarm that reads the panel can be judged. *New, 2027-01-01.*

- In the 45 days to 2027-01-01 the readings stopped for more than 4 minutes 27 times. The longest stop was about 70 minutes.
- One stop of 58 minutes ended with a reconnect.
- "Alarm system is blind" is what is raised instead: 60 times since 2026-10-15, three of them for longer than 10 minutes (§1).
- On 2026-12-02 the cloud's own copy of the panel stopped moving together with the feed, on a session 8.3 hours old. So the panel's own link to the cloud had stopped. A planned renewal of the session does not prevent that (v1.211.0).

**What is done about it**

- Since v1.220.1 a frozen feed is acted on about four minutes sooner.
- Since v1.230.1 up to three more reconnects in 24 hours follow, 15 minutes apart, while the alarm stands. What this is worth is not measured yet.

#### The readiness gate's under-buy rate and sizing band conflict

★ At the measured spread of the forecast errors, the readiness gate's under-buy rate and its sizing band cannot pass together. This is arithmetic on the measured errors. The thresholds are registered in advance and are not changed here. *New, 2027-01-01.*

- An under-buy is a night whose `buy_err_kwh` is below −0.5 kWh.
- That figure is the miss of the P50 solar and load forecast. It is not the buy against the need. The target is sized on a worst case above the expected buy, and that margin is not in the figure.
- A forecast without bias falls short on about half the nights.

| Sample | Bias (band: [0, 5] kWh) | Under-buys |
|---|---|---|
| Frozen sample | +16.17 kWh, outside | near the cap, because its load was over-forecast on average |
| The 24 nights kept apart | +1.6 kWh, inside | 9 (38%) |

With normally distributed errors and their standard deviation of 12.5 kWh:

- a rate of 10% needs a bias of about +15.5 kWh;
- a bias inside [0, 5] needs a spread of at most 4.3 kWh.

#### Some health sensors read `unknown` on a near-new fleet

Several battery-health sensors show `unknown` until there is real aging to measure: the add-on prefers null to an invented number, in every case. They are described in reference [chapter 6](reference/06-health-engines.md#6-battery--pv-health-engines-soh-eol-pack-risk-resistance-rte-thermal-soiling). *Unchanged.*

- `unknown` for want of aging to measure: `..._soonest_pack_eol`, coulombic efficiency, predictive SoH and the trend of internal resistance, which is still too young.
- `..._runway_to_reserve_if_shed` is null whenever there is no advice to switch loads off (shed).
- *2027-01-01:* every figure of a pack is without data, for another reason: no Core reports (the first entry of 6.1).
- *2026-10-15:* peer fade, internal resistance and coulombic efficiency had no data on any of the 24 packs (0.55 of the pack-risk weight). Internal resistance was `learning` on every Core (§4).

#### Inverter standby cannot be measured on this topology

The inverters' own standby draw has no live reading. `idleWatts` therefore publishes null and says why in `blockedReason`, instead of staying blank. *New, v1.131.1.*

- The Delta Pro Ultras feed the house through the SHP2 link, not through their own AC output port.
- `ac_out` therefore reads 0 (with `acOutVol` 0) in normal operation on the grid, and kilowatts while islanding. A steady standby value never shows, because an inverter that is off reports 0 rather than its own consumption.
- The reason given is `ac-output-stage-idle` on Core 4 and `insufficient-idle-samples` on the rest.
- The standby draw could only be inferred from the packs' drain (`bat_amp × bat_vol` while PV is dark and output is zero). That is a different measurement, not another source for the same one.
- *2027-01-01:* the runway (v1.187.19) and the night plan (v1.201.0) count the standby as a fitted constant, 270 W for three Cores. It is still not a live reading.

#### A `0` can mean "cannot count"

Any zero in `readiness.metrics` whose companion `*Measurable` field is also zero is an inability to count, not a count of none. This is resolved for strikes and under-buys; the caution still stands generally.

**Two more zeros of this kind, while no Core reports** (2027-01-01)

- `/api/backtest/forecast` enters an hour without a measured value as 0 Wh against a forecast of 0 Wh. It then publishes n 168 with RMSE, MAE and bias 0, which looks like a perfect score.
- `/api/ha/state` gives 0 kWh for the seven-day solar and battery totals (`pv_kwh_7d`, `battery_charge_kwh_7d`, `battery_discharge_kwh_7d`), beside `self_consumption_home_dpus_reporting` 0.

**Resolved**

- Strikes (2026-09-11): `strikesMeasurable` went from **0 to 1**, so `activeStrikes: 0` now really
  means that there were no engine faults.
- Under-buy (by 2026-10-15): `underBuyMeasurable` reads **1**, with 16 of 35 actuated nights measurable. Once measurable, the rate has read over its cap since 10-09 (§3).
- In both cases it became possible to measure. Nobody gave the zero a new meaning.

#### `grid_home_w` counts only at 90% panel coverage

The add-on trusts `grid_home_w`, the home's grid power, only at `GRID_HOME_MIN_COVERAGE = 0.9` of panel-load coverage. Below that the KPIs use the Cores' (DPU) figures, and `grid_home_coverage_frac` reads null. The main cause is a panel (SHP2) that is offline in the cloud. *Unchanged.*

- *2027-01-01:* coverage is 0.90–1.0 on all 75 rows captured since 2026-10-15, four of them below 0.95. The panel goes on reporting while the Cores do not.
- 2026-09-10 to 10-13: every captured ledger row with a charge window read 0.98–1.0, which is 33 of 34 rows. The 10-10 row reads null because that night had no cheap window to compare with, not because coverage was low.

#### Band coverage: the readiness gate binds, not the advisor

It is the band limit of the readiness gate that holds things up, not that of the advisor's basis gate, which reopened on 2026-09-14. This entry has been reclassified three times and was wrong in both directions. That is itself a finding.

**State on 2027-01-01**

- The readiness gate's PV coverage is frozen at 93.9%. Its load coverage, 66.1% over 124 nights, is still below the floor (§2).
- The advisor's gate applies the same 78% to another band. The Cores' calibration has no scored day since 10-16. Since 11-10 the panel's readings stand in.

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
- From 09-14 to 2026-10-15 the basis gate refused only 09-27, when a restart had left the forecast
  with part of its data.
- The threshold (0.78) is the only part of the 2026-09-06 entry that has survived every reading. It was read from the source code, not inferred from behaviour.

#### The weekend arbitrage gap is real and small

Weekends offer little to gain from cheap overnight energy: ≈ **$25–42/yr**. One question is open: whether APS treats Fri 23:00 → Sat 05:00 as one overnight block. *New, quantified 2026-09-06.*

| Night | Overnight window |
|---|---|
| Mon–Thu | 6 h |
| Friday | 1 hour |
| Saturday | none |
| Sunday | 5 h |

- Every weekend hour is off-peak. The only thing to gain is to carry 13.1 ¢ energy into 17.0 ¢ hours. At a flat efficiency of 0.86 that is **1.77 ¢ per delivered kWh**, or ≈ **$0.50–0.80 per weekend** (hard physical ceiling $1.28).
- Buying on Thursday cannot close the gap. The usable 16→90% band is 68.2 kWh against ~105 kWh/day of draw, so Friday uses it up before Saturday starts.

**The open question**

- One bill settles it, and it is the difference between a 1-hour and a 6-hour Friday. The code flags it in three places.
- It was still open at v1.187.15 (`tariff.ts` header) and is still open at v1.230.1.
- Before a winter weekday the cost charge now waits for the 10:00–15:00 window at 8.2 ¢, on Sunday evenings too (v1.229.0). So the question bears on the evenings that still charge overnight.

**Corrections**

- The design document's "~$312/yr" Friday estimate was withdrawn in v1.187.0. Friday's on-peak comes before Friday's window, so it says nothing about the shortened window.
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

- 2026-09-06: on five nights the load forecast was 19–39 kWh too high, always in the same direction. No correction was fitted to that, and none is today.
- 2026-09-11: after four nights that alternated, the item was closed. That closure does not stand.
- 2026-10-15: load over-forecast on 29 of 33 nights since 2026-09-10. `loadBias` was −0.173 over all algo-v3 nights and −0.233 since 09-10.
- This followed a measured step in the house load around 09-14. The forecast, which looks back, took
  about three weeks to follow.
- The load band was then P50 ÷ 1.35 to P50 × 1.35, logged as "±35%". It admitted only −25.9% on the side where the misses fell (§2).

#### Vendor totals that reveal a dark Core raise no alert

★ One of the three home Cores went dark for nine days and nothing said so. Such a blackout is now recorded (v1.150.0). But nothing compares a dark period with the vendor's own daily totals, which showed the disagreement the whole time. *New, 2026-09-11; partially fixed v1.150.0.*

**What is still open**

- `driftSolarPct` read **+47%** through the episode. It has **no alert or engine consumer**: it reaches only the vendor-history log line. That was still so on 2027-01-01.
- *Corrected 2026-10-11:* this read "zero consumers anywhere in the codebase"; that log line has read it since v1.82.0.
- Since v1.204.0 the vendor's daily solar is also held against the panel's own readings. A day of them counts for the plan only if their sum over the slots agrees with it (reference chapter 15, [part 5](reference/15-5-night-charge-panel-solar-basis.md)).

**What happened**

- Core 2 recorded **zero samples of every metric from 2026-08-11 to 2026-08-19**. There was no log line, no alert and no telemetry-gap record.
- The gap detector sets `sawHomeInsert` on **any** non-bench home SN. Cores 1 and 3 wrote normally and kept resetting the clock of the whole fleet. By its design the detector *could not* see a blackout of a single Core.
- It came to light on 2026-09-11, a month after it began, and only through its effects. Fleet PV sums across that window returned **32%** of true production. The false forecast misses closed the night-charge basis gate.

**What was fixed:** v1.150.0 checks each device for old readings: 6 h threshold, one record per
blackout, bench spares exempt.

The opposite failure, an offline Core's last values recorded as fresh samples, is the last entry of 6.2.

#### A robust band quantile would make the gate worse

To ignore the outliers looks like the obvious answer to eight bad days: replace the band quantile with a trimmed or median-based estimator. That lowers the coverage the basis gate reads. The intuition is strong and wrong, and acting on it would have made a life-safety gate worse. *New, 2026-09-11.*

Tested against the 29 errors live at that time, with the exact `producedHalfFrac` 0.5549:

| Estimator | Coverage |
|---|---|
| As shipped | 72% |
| Median | **66%** |
| 20% trimmed mean | **66%** |
| Median+1.282·MAD | **69%** |
| P80-of-clean-days | **66%** |

- Coverage does not read the quantile. It counts errors under `producedHalfFrac × bandCal`, and the
  quantile only sets `bandCal`.
- A **high** quantile holds `bandCal` at its limit of 1, which makes the threshold as wide as it can
  be.
- A smaller quantile holds `bandCal` at its lower limit of 0.4. The threshold shrinks, and two
  legitimate days fall outside.

#### The basis gate is effectively a saturation detector

The advisor's basis gate does not really test coverage: it can fail **only** when `bandSigmaCalBasis == 'saturated'` (band too narrow, may not widen). The coverage percentage follows from that flag and is no independent measure of forecast quality. v1.149.0's `bandSigmaCalBasis` makes this visible. *New, 2026-09-11; derived and verified.*

- In the `shrunk` state the threshold equals `realizedHalfFrac = errs[k-1]`; in `floor-pinned` it is
  higher.
- Coverage is then ≥ `k/n` = `ceil(0.8(n+1))/n`. That is **83–86% for every n in [14,30]**, always above the 0.78 bar.
- *Re-measured 2026-10-15:* n = 30, k = 25, coverage 25/30 = 83.3% in the `shrunk` regime, exactly k/n (§2).

#### `chronicNoiseSilenced` (Rule 3) cannot fire for its named case

The rule meant to silence long-standing, accepted alerts never fires for them: **the longer the condition actually stands, the further it is from firing.** It is **deliberately left unfixed**. *New, 2026-09-11.*

**Why it stays**

- Rule 3 **suppresses** alarms. Repairing it would make it fire *more*, which is the unsafe
  direction where lives are at stake.
- Whether to silence standing alerts is a decision of policy, not of maintenance.

**Why it cannot fire**

- The rule exists for *"the condition exists but the user has accepted it … they're not going to do anything"* (the Rule 3 comment in `alertMonitor.ts`, beside `CHRONIC_NOISE_NEVER_CLEAR_FRAC`).
- Its numerator, `neverClearedCount`, is incremented **only inside `recordClear`**. It counts alerts that **cleared** after a long time, not alerts still **active**.
- An alert that simply goes on standing therefore has `riseCount` 1 and `neverClearedCount` 0, a ratio of **0.0**. It also misses the minimum `riseCount >= 10`.

**Measured**

- Of all 52 live families, no non-exempt family with `riseCount >= 10` exceeds **0.0897**, so Rule 3 has fired zero times.
- The threshold can be reached, so lowering 0.5 would not help. `shp2-below-reserve` read 0.5909, and only the `ENERGY_STATE_FAMILIES` exemption spared it.

#### Cost mode does not read the tariff for its target

In cost mode the charge target ignores the electricity rates: `costModeTargetKwh` reads no tariff. "Cost" means *fill further*, because overnight energy is taken to be the cheapest of the day. The tariff model informs the *window*, not the *target*. *New.*

*2027-01-01:* this is still so for the target. Since v1.228.0 the rates do decide the window. With `ARB_COST_WINDOW` on `super_off_peak` the evening compares the daytime rate with the overnight one and leaves the charge to the cheaper.

#### Nights that need no charge are rare here

On this plant it is rare that the battery's lowest point already clears floor and cushion (a "comfortable hold"). Over seven trailing ledger rows exactly **one** held, and only because a one-hour Friday window could not serve the requirement. The night was not comfortable. *Measured 2026-09-06.*

**Order of the checks**

- Since v1.174.0 cost mode is asked before the no-shortfall hold, which returns early only in `resilience` mode (reference chapter 15, [8b. Supervised write mode](reference/15-2-night-charge-writes.md#8b-supervised-write-mode-nightchargeactuatorts-v1500)).
- Before, the hold returned before `ARB_OBJECTIVE` was read, so the objective had no effect on a comfortable night.
- On 2026-09-06 changing the order was investigated and **not shipped**, because hardly any night
  would have been affected.

**On-peak import**

Changing the order would pay if it avoided on-peak import. That gain was called absent too, but from a column that did not measure it. The correct measure is the rows with `onpeak_basis = 'governed'` (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)).

| Governed rows | On-peak import |
|---|---|
| 2026-09-29 → 10-13 (10 rows) | 0 kWh on all 10 |
| The 50 since, read 2027-01-01 | 0 kWh on 49, 0.22 kWh on one (§3) |

**Before v1.187.0**

- `actual_onpeak_import_kwh` read **0 on every scored night**. That is not evidence that governed on-peak import is zero.
- The column counted from the **day of the plan**. Each plan is made at ~21:30, but its row summed the 16:00–19:00 *before* that. On a weekday this is the result of the previous night.
- Saturday and Sunday rows counted off-peak afternoons as zeros.
- So it never measured the on-peak each plan governed: Monday 2026-09-28 imported 4.27 kWh on-peak.

### 6.2 Resolved or superseded

#### Tariff rates are entered and confirmed (resolved)

The APS R-EV rates are entered and confirmed. They are **manual and carry no expiry check**, so a tariff change would go unnoticed. The record before this one showed every dollar field as null, pending rates from a bill.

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

The gate can reach its inputs now. It is still `BLOCKED`, but on a measured under-buy rate: **12.5%** (2 of 16 measurable nights) against a 10% cap, a HARD block. Its two earlier blockers have cleared. *Superseded 2026-10-15.*

- *2027-01-01:* it is still `BLOCKED`, on the same 2 of 16 nights, and the evidence cannot move. The 41 nights planned on the panel's readings are kept apart (v1.204.0). Only nights that the Cores measure themselves can change the rate (§3).
- Behind it, sizing bias and both band marginals would still hold the gate at `LEARNING` (§3, as of 2026-10-15).

**The blockers that cleared**

- On 2026-09-11 the gate's own text called the under-buy criterion **UNREACHABLE**, because all 15 actuated nights reported that their cushion fell short. By 2026-10-15 no buy row since 09-21 reported that.
- By the same day the advisor's basis gate had closed at 72% band coverage, so no night could be actuated or scored. Plans resumed on 2026-09-14.
- v1.186.0 removed a third, unrelated blocker: the gate counted every cost-mode night as an engine fault (§3).

**The policy decision of 2026-09-06:** a 10% total protected floor with the cushion disabled.

- The cushion half applies since the plan of 2026-12-29: `ARB_OUTAGE_CUSHION_HOURS` 0, and `cushion_kwh` 0 on both plans since.
- The floor half does not: it still reads 16% on every row.
- On 2026-10-15 neither half applied. Every ledger row since 09-12 read a 16% floor and a cushion of 12–26 kWh.
- The shortfall ended with the standard unchanged, while the cushion shrank with the measured load. That the smaller cushion caused it is an inference, not a tested cause.

#### A zero outage cushion silently became the legacy band (resolved)

Setting `ARB_OUTAGE_CUSHION_HOURS: 0` now switches the outage cushion off, as asked. Before v1.133.0 it did not: **asking for no cushion made the requirement larger**.

- There is now a `disabled` basis of its own, checked before the case of a load that cannot be
  measured.
- The plan's explanation says that the cushion is disabled. It no longer reads as if floor and
  cushion were comfortably covered.
- Malformed values (negative, `NaN`, `Infinity`) still fall back conservatively.
- *2027-01-01:* the setting is in use. Both plans since 2026-12-29 hold no cushion, and their notices say so (v1.229.0).

**Before v1.133.0**

- The code treated `outageHours <= 0` like *"no islanded-load measurement available"*. A deliberate zero returned the flat 15%-of-pool band (13.8 kWh here).
- The option was accepted and the config validator passed, but the setting did not take effect.
- The old basis also tests the cushion against the lowest point with the whole house on the battery, which is a harsher test.

This entry stays because three other entries of this section have the same shape. Work was done and connected where it could have no effect, and no error showed it.

#### `ARB_COST_MAX_SOC_PCT = 90` was not deliverable above 50 (resolved)

A charge target above 50% can be delivered since v1.165.0, through the panel's force-charge. The backup reserve alone stops at 50, which is the panel's own ceiling. *Resolved v1.164.0 / v1.165.0.*

**The reserve ceiling**

- A test on the device on 2026-09-16 proved it (v1.164.0): the cloud accepts a setpoint above 50, and the SHP2 settles it at 50. So the `[10, 50]` bound is the device's own.

**The force-charge path (v1.165.0)**

- It runs on a supervised/auto night with `ARB_OBJECTIVE=cost` and `ARB_COST_MAX_SOC_PCT` above 50.
- `nightForceCharge.ts` first sets the panel's force-charge ceiling (`setForceChargeCeiling`). In the last stretch of an applied, verified reserve write it switches the force-charge of each channel ON (`setChannelForceCharge({ on: true })`).
- At the target or the window close it switches the force-charge OFF and verifies that.

**Measured**

- 2026-09-16: the pack took ~15 kW and reached 49% by 01:00.
- 2026-09-18: force-charge reached 90% at 03:30.

**Original entry, confirmed 2026-09-06**

- The actuator could write only the backup-reserve setpoint, and two independent places capped it at 50. One is `clampReserveTarget` (`nightChargeActuator.ts`). The other is the range check of `setBackupReserveSoc` (`ecoflow/commands.ts`), which refuses a value out of range before any network call.
- The option's schema is `int(50,100)`. **Its minimum equals the write's maximum**, so every permitted value led to the same instruction.
- An armed plan carrying `setpointSocPct = 100` produced an actuation `targetPct = 50`. The 2026-09-03 delivery of 33.25 kWh matches a 16%→50% charge on a ~92 kWh pool.
- Charge power was thought to be the first limit: a six-hour weeknight would top out near **60% SoC** even without that cap. So 90% counted as unreachable for two independent reasons. The measurements above disproved the limit by charge power.
- To go higher, the add-on needed a way to write force-charge. `setChannelForceCharge` existed but
  was only ever called with `on: false`.

#### `bandSigmaCal = 1` was ambiguous across five states (fixed)

The solar band is narrowed by a published factor, and that factor could read `1` for five different reasons. Since v1.149.0 `bandSigmaCalBasis` is published beside it and says which. *Found and fixed 2026-09-11.*

The five states that read `1`:

- **saturated**: active, but the band is too narrow and `Math.min(1, …)` forbids it to widen;
- **uncalibrated**: never engaged, the v1.23.0 production defect;
- exactly 1 by coincidence;
- set to 1 by the operator;
- missing in the durable ledger column, where a fallback (`?? 1`) filled in 1.

**Since v1.149.0**

- A missing forecast writes `null` rather than `1`.
- `scripts/mutate-band-cal-basis.mjs` holds it with 7 mutants.
- *2027-01-01:* it reads 1 with the basis `uncalibrated`, which says what the number alone could not: no Core reports a solar total, so no day is scored.

The snapshot before the fix inspected this field and checked only the *floor* ambiguity. Full account in §2 of [`history/performance-record-3.md`](history/performance-record-3.md).

#### Night charges delivered more than the sized buy (superseded)

On the source-charge basis the night charge delivers **less** than the islanded worst-case buy, by the median. The excess had been read on the older estimate of the delivered energy. *Superseded 2026-10-15.*

| Nights | Delivery ÷ worst case, median | Delivery ÷ expected buy, median |
|---|---|---|
| The 8 the learner counts (2026-10-15) | 0.590 | – |
| All 20 scored actuated nights since 09-14, re-measured on the same method | 0.656 | – |
| 33 cost charges since 2026-10-15 (2027-01-01, §3) | 0.750 | 0.967 |

The gap read on 2026-10-15 is there largely because the window opens above the plan's islanded start (§3).

**Corrected (v1.187.10):** the [0, 5] kWh criterion is the planner's sizing (forecast) error, not delivery. It can now be measured and reads +16.17 kWh, an over-buy. That fits a load forecast that is too high (§2).

**Earlier reading, 2026-09-11**

- Every actuated night in the sample had delivered 48–55% more than the sized buy (~+10 kWh).
- `buyBiasKwh` read `null`, because every night was left out for a cushion that fell short.
- Those rows held the legacy delivered estimate (window import minus house load). The source-charge basis applies from 2026-10-01.

#### The skill scorer applied today's fleet to past days (fixed)

The forecast-skill scorer judged 30 days of history by the Cores that were in the house on the day of the report. Since v1.196.0 it judges each day by the Cores it was measured on. The next change of Cores therefore no longer causes the same false result. *New, 2026-09-11; fixed in v1.196.0.*

**Since v1.196.0**

Every Core that a day is measured on must meet the strict rule for coverage by all Cores. Which Cores those are comes from the membership record (`skillRosterByDay`):

- normally the current home Cores;
- before a like-for-like swap, the Cores then in their panel slots (the recorder now keeps the slot table);
- none (`offRoster`) when the pool lacked a current Core's array, as before an addition.

**What was wrong**

- `computeForecastSkill` looked up the list of Cores once, at report time, and applied it to every past day.
- Core 3 was a home-pool Core through 2026-08-19 with **18.2–22.8 kWh/day in the recorder**. It was left out of those days because it was on the bench on the day of the report.
- v1.94.0's `skipBeforeJoin` had switched off the coverage check that should have caught this. It read *"no recorder rows yet"* as *"had not joined yet"*, and **a blackout gives the same signal**.

**Why v1.150.0 left it unfixed on purpose**

- Correcting it would have emptied the eight bad days. In one step that would have reopened the basis gate *and* narrowed the band **3.5×** (`producedHalfFrac` 0.5549 → 0.3998).
- The days left the window around 2026-09-19.

#### An offline Core's last values were recorded as fresh (fixed)

★ When a Core went offline, the recorder kept writing its last values as if they were new. Since v1.188.1 it writes a device's readings only while they are fresh, so old values no longer reach `samples`. *New, 2026-10-15; deployed 2026-10-18 02:11.*

It is the same kind of false evidence as the nine-day Core 2 blackout (6.1), in the opposite form: there the rows stopped, here they kept arriving.

**The repair of old rows**

- The first scan moved 241,447 rows to `held_samples` in 196 s; none were deleted.
- They came from frozen stretches of six devices: the five Cores and the panel from 10-15 01:55, and Core 2 in August as well.
- The night ledger then reset the 10-14 and 10-15 rows to be captured again. It withheld their PV
  actuals as held (old) telemetry.

**What happened on 10-15**

- The EcoFlow cloud marked all five Cores offline at 01:55, after a name-resolution outage.
- From 02:00 to the reading at 17:56 the recorder wrote 14,742 rows across 78 home-Core metrics. Not
  one metric took a second value.
- The SHP2's own series were held the same way from 01:55 until it returned at 04:16.
- The likely path is the recorder's 5-min heartbeat (`MAX_INTERVAL_MS`). It writes each metric's last value again while other devices keep the store changing.

| | As recorded for the Cores | In fact |
|---|---|---|
| SoC | constant 79 / 72 / 74% | 58–100% for the same three sources, per the SHP2 |
| PV | 0 W all day (194 samples per Core, one distinct value) | the pool charged from 60% to 95.7% between 07:00 and 15:00 |

**Why nothing flagged it**

- `/api/telemetry-gaps` showed `device_gap_count` 0. The check of each device goes by the last row
  written, and rows kept arriving.
- `/api/forecast` and `/api/self-consumption` showed only `homeDpusReporting` 0 and partial coverage.

**What came of the two ledger rows** (read back 2027-01-01)

- The projection below did not come true.
- The 10-14 row is unscored (grid coverage 0.26) and its PV actual is NULL, as is that of the 10-15 row.
- Neither entered `pvMae`, `pvBias` or `pvBandCoverage`.

**The projection of 2026-10-15** (*projected, not measured*)

- The 10-14 row was to be captured after 10-15 21:30. Its grid coverage over the charge window was called final at 0.64 (46 of 72 buckets), under the 0.9 gate.
- So it would be captured unscored with `buy_err_kwh` NULL, unseen by the under-buy rate and the sizing bias.
- The PV columns are written whether or not a row is scored, and the readiness gate's forecast figures take every captured forecast-tier row.
- The check of each Core's PV coverage goes by sample times and was a close call. At 19:32 each Core had 238 of 265 elapsed buckets. Passing needs 260 of 288, at most one more missed.
- If it passed, the row would record PV ≈ 0 kWh against a P50 of 53.43 kWh, `pv_err_frac` ≈ −1.0 and `pv_in_band` 0. It would then enter `pvMae`, `pvBias` and `pvBandCoverage` in a ledger that is never pruned.
- If it missed, the PV columns would be NULL.
- The skill scorer drops days with ≤ 0.5 kWh actual. A fully zero 10-15 would thus stay out of the band calibration's scored days. It would still be in the 30-day solar-response fit they are hindcast with (§2). A day held for only part of the daylight would mostly pass that limit, and so be scored.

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
- Part of the ≥ 1-s time is in the test files for condition retries, restart recovery and
  broadcasts. They wait out real timers.
- The rest sits in the release-script tests that start git or python subprocesses (`releasePrCheck`, `tagRelease*`, `docsLayout`). They slow down most under background load.

#### Two runs under load each failed one test

Two full runs on 2026-10-15 took more than twice the earlier wall time, and each failed one test that depends on real timers. The baseline rule of §7.2 exists to catch exactly this failure under load.

- All eight measurement runs at 111247f (17:56–18:30) passed 4,555 with 0 failures, in 79.4–94.5 s (median 85.0 s). Three were canonical, five had a reporter or a timing preload.
- Four later full runs the same day, with only this document changed, were not all green. The first two took 192.9 s and 198.1 s and failed. The next two passed in 86.4 s and 82.0 s.
- The failures were `bootSequencing` ("a cloud outage at boot does not hold the alarms") and `conditionRetryWords` (a retry's spoken message fails while an alarm retry is pending).
- Both files passed when run together on their own (41 of 41, 38.6 s).

#### One file sets the suite's wall time

★ For the last 33 s of the suite (about 42% of the wall time) `restartRecoveryAllClear.test.ts` is the only thing running. Its 72 tests run one after another in one process.

- It is file 326 of 418. It starts at 25.1 s, runs for 54.4 s and exits at 79.4 s, the end of the suite. The other 417 files have all exited by 46.3 s.
- `node:test` starts files in strict alphabetical order, nine at a time. 302 files ran ahead of this one at v1.187.16 and now 325 do, so it starts later as the suite grows. The file has not changed since 2026-10-06.
- Listing it first on the command line changes nothing, because `node:test` sorts the list (wall time 84.6 s in that run). What splitting or renaming it would save is not measured.
- A preload stamped each test process's start and exit, on a clock that the tests' mocked timers
  cannot fake.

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

- The 16 new harnesses add 671 anchors, and the older ones lost 9 net. `mutate-v1187-a` went from 66 to 56: its mutants xxx–xxxix (the peer top-of-charge gate) were retired at v1.187.21, and `mutate-v1187-21` replaces them.
- Options in use at v1.188.0: `fullSuite: false` in 19 harnesses, `typecheck: true` in 13, `perMutantTests` in 2.
- At v1.187.15 the checker resolved `.ts`/`.tsx`/`.mjs`/`.js`/`.yml` targets only. It reported `scripts/mutate-v1187-15.mjs` (4 mutants against `ecoflow_panel/apparmor.txt`) as "no resolvable target" and checked none of its anchors. v1.187.16 added `.txt`.

**The runner.** Since PR #509 (2026-10-10) every harness, 107 of 107 at v1.188.0, runs through
`scripts/lib/mutateParallel.mjs`:
- Each worker has a private copy of the repository (`rsync`, `node_modules` symlinked). Mutants
  therefore run side by side, and the real working tree is never written. Before, a harness edited
  the shared tree one mutant at a time.
- The way a verdict is reached is unchanged: each mutant runs the harness's subset of tests and, if
  that passes, the full suite. Only the scheduling changed.
- The unmutated baseline runs in **every** worker at once, under the load the mutants will see. Any
  baseline failure aborts the harness. Otherwise a test that fails only under that load would count
  as a caught mutant and hide a survivor.
- Default workers: **cores − 2** (`MUTATE_CONCURRENCY` overrides). A harness can cap
  its own count; only `mutate-v1187-3h.mjs` does, at **6**.

**Why cores − 2.** In the first full run, at one worker per core (10), three harnesses failed their
baseline under load. They were `v1187-3h` in 3 of 10 workers, and `v1187-4` and `v1187-b` in 1 of 10
each. All three aborted rather than report. At 8 workers `v1187-4` and `v1187-b` pass, while
`v1187-3h` needed 6.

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

- It caught every mutant except two. One is a declared known survivor (`mutate-rate-table` v). The other had come to change nothing (`mutate-analytics-worker` xi, §5 2026-10-10).
- It aborted the three harnesses above because their baselines failed under load. Those three then
  passed at 8 and 6 workers.
- The sweep was not re-run on 2026-10-15, so the 99-minute figure is not re-measured for 107 harnesses.

★ **A harness result is still meaningless against a red tree**, and the parallel runner now enforces
that rule: a failing baseline aborts the harness instead of counting every mutant as caught.
