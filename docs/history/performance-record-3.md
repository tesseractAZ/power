> [!NOTE]
> Historical, and frozen: the revision notes of 2026-10-15 to 2026-12-04 and sections 1, 2 and 3 of
> the performance record as measured on 2026-10-15 (v1.188.0), moved here unedited on 2027-01-01 to
> keep `docs/PERFORMANCE.md` under its size limit. A later release may have superseded what it says;
> the [current record](../PERFORMANCE.md) holds the newer reading. Its links are written as they
> were in `docs/`, and its times are MST. This file is not part of the printable manual.

**Revision of 2026-10-15 (v1.188.0).** Every live read was read-only (GET requests, the database opened read-only). Re-measured, with the window each covers:

- **§1** — the cleared-alert ledger at its 1,500-row cap: complete for criticals.
  - Complete for warnings from 2026-09-25 20:03 except the unpushed warnings of the three auto-tuned peer families, which are evicted at any age (an estimated 47 are missing, so those families' counts are lower bounds and the figures derived from the rise counts describe the held rows).
  - And for info only from 10-12 22:34 (trailing 7 days 10-08 17:56 → 10-15 17:56). Also the add-on log, 10-13 18:06 → 10-15 17:56; the broadcast speaker's Home Assistant history, 09-11 → 10-15; and the learned-warning sensor's history with the add-on's persisted alert-telemetry log, 09-25 → 10-15.
- **§2** — the probabilistic route (17:53), the forecast-skill route (30 days, 09-15 → 10-14), the night-charge ledger (86 rows, plan dates 07-17 → 10-14; 52 graded forecast nights, 08-23 → 10-13), and the hourly backtest route, whose live 168-h window (10-08 17:56 → 10-15 16:56) takes in 17 held hours of 10-15 and is therefore re-scored offline on the 151 hours ending by 10-15 01:55. Every figure computed from the current forecast model rests on a 30-day fit that takes in the held daylight hours of 10-15, and is in-sample (§2).
- **§3** — the same ledger, the readiness route, and the readiness sensor's history, 09-20 → 10-15.
- **§4** — the pack routes (each Core's last live reading, about 10-14 23:50) and the recorder's pack full-charge series from 08-15.
- **§4a** — a live check on three nights, 10-12 → 10-14; the 30-span table of 2026-10-11 is not re-run.
- **§4c** — the Supervisor's add-on log, 10-13 18:06 → 10-15 17:52 (47.8 h, two boots), and probes at 17:56–18:08.
- **§7** — suite and harness runs at 111247f, 2026-10-15 17:56–18:30, and four later full-suite runs the same day on the same code, ending 18:52–19:23.

Not re-measured: §4b (2026-09-11), the §4a span table, §4's cell-spread norms, the §7.2 full sweep and every harness time but three, and each §6 item that names an earlier date. §5 adds the review cycles of 2026-10-11 → 10-14.

★ At the time of measurement all five Cores had been offline per the EcoFlow cloud since 10-15 01:55, after a 122-minute name-resolution outage, and the recorder kept writing their last values as fresh samples (§6); the SHP2 was offline with them until 04:16 and its series were held the same way.

No measured figure here uses the Cores' recorder data after 10-15 01:55 or the SHP2's for 01:55 → 04:16, except these, each stated where it appears: §6, §3's account of the 10-14 night and §4c's recorder-intake figure use the held rows as evidence of the hold. §4c's database size counts them among its samples.

§3 quotes the 10-14 night's scorer coverage, which counts them, beside its live coverage.

And every figure computed from the current forecast model — §2's probabilistic diagnostics and the 10-15 plan's basis reading that uses them, the forecast-skill route, the hourly backtest route and its offline re-score, and §6 where it quotes them — rests on a 30-day solar-response fit that takes in the Cores' held 0-W daylight hours of 10-15, and is in-sample besides (§2). §2's night-charge ledger figures, graded from forecasts issued before the hold, carry neither.

Read-back checks made at 18:45–19:32 (the held rows themselves, the backtest's actuals, the ledger's coverage column and the 10-14 row's PV coverage) cover fixed, elapsed windows, except the 10-14 row's PV coverage, which §6 dates.

**Revision of 2026-12-04.** §4f's figures on the balance's line are re-measured with v1.212.0's allowance, beside the figures they replace; to make room, its availability shares give way to a pointer and four "Before v1.211.0" clauses are cut. Nothing else is re-measured.

**Revision of 2026-12-02.** §4f's balance figures are measured again on v1.211.0's refitted night terms and %-scale guard, each beside the figure it replaces, with two rows from the recorder's extract to 12-02. Nothing else is re-measured.

**Revision of 2026-11-17.** §4f's figures that depend on the balance's line are measured again at 1.05 (v1.207.1). The section gives each beside its figure at 1.04 but these, which at 1.04 were: ×1.05 from a starting evening refused after 3–6 accepted nights, and the planted runs through the planner up to 6, 3 and 2 nights (×1.05, ×1.10, ×1.25) and up to 7 for ×1.03. Its availability shares are not measured again. Nothing else is re-measured.

**Revision of 2026-11-09.** §4f is new (the panel-measured solar basis's 7-day energy balance on the recorded dark plant, v1.204.0); §4a moves, unedited, to `docs/history/` to make room. Nothing else is re-measured.

**Revision of 2026-10-26.** §4e is new (the remaining dark-fleet rebuilds, a replay on synthetic databases, v1.191.2 → v1.191.3); §4b moves, unedited, to `docs/history/` to make room. Nothing else is re-measured.

**Revision of 2026-10-23.** §4d gains the Pi after the update. **2026-10-22:** §4d is new (the live host and a replay, v1.191.1 → v1.191.2); §4c gains a note. Nothing else is re-measured.

---

## 1. Alarm engine — audible-event discipline

The design goal (reference [chapter 8](reference/08-1-alerts.md#8-alerts-anomaly-detection-incidents--learning-loop) and [chapter 10](reference/10-audible-broadcast.md#10-audible-broadcast-chimes--text-to-speech)) is a steep annunciation pyramid: a wide base of visible-but-silent conditions, a narrow band of push notifications, and audible broadcast reserved for standing critical conditions — at most one voice alarm per escalation. The cleared-alert ledger measures whether that holds, and since v1.187.1 each row also records whether its rise was pushed.

**What the capped ledger still holds.** At the 2026-10-15 17:56 fetch the ledger was at its `CLEARED_LOG_MAX = 1500` cap: 1,275 warning, 95 critical and 130 info rows (100 plain info and 30 `ems-volt` rows, which are evicted as warnings), cleared 2026-07-12 05:36 → 10-15 16:54. Since v1.187.10 the cap no longer just cuts the front of the span; it evicts by tier, so each severity is complete over a different window:

- **Criticals** are evicted last: every critical since 07-12 is held.
- **Info** keeps only its newest-100 reserve, which reaches back to 10-12 22:34 — 2.81 days at 37.8 info clears a day.
- **Warnings** are whole from the v1.186.0 restart (2026-09-25 20:03) to the fetch, with one exception: unpushed warnings of the three auto-tuned noise families (`peer-voldiff`, `peer-soc`, `peer-temp`) are evicted first at any age, and none is held — only their 8 pushed warnings are.
  - An estimated **47** are missing from the window (13–16 of them in the trailing 7 days): peer episodes of at least 140 s in the add-on's persisted alert-telemetry log that rose within 150 s of a rise of Home Assistant's learned-warning sensor and match no held row. The estimate is an inference from those two sources, not a ledger count.
- **Before 09-25 the warning record is incomplete.** The noise tier in force before v1.186.0 (it flagged `vdiff-warn`, `balancing`, `dpu-pvh-err` and others) evicted rows from inside the window: the 2026-09-04 → 09-11 window counted 97 rows on 2026-09-11 and holds 52 now.
  - Ordinary oldest-first eviction has not reached that far (the oldest ordinary warning held cleared 07-26 14:23).
  - Home Assistant's warning-count sensor does not corroborate the eviction: from 09-04 to 09-16 its daily rises ran 1.2–23× the ledger's warning rows (5.0× over the span), but over the same span the critical-count sensor ran 2–14× above the critical rows on the days that hold one, and criticals are never evicted (09-04: 29 rises against none).
  - From 09-23 the totals are close (341 rises against 375 rows), with 15 of 23 days within 3 rows and the ledger 2.7× and 2.5× above the sensor on 09-27 and 09-28.

Rates are therefore taken over **2026-09-25 20:03 → 10-15 17:56 (19.91 days; "the complete window" below)** for warnings and criticals, and from 10-12 22:34 for info; inside it the peer families' warning counts are lower bounds (above). A count over any earlier window is a lower bound, not a rate change against the 2026-09-11 reading. As in that reading, a row is one rise that stood ≥ `DEBOUNCE_MS` = 60 s and then cleared, keyed on `clearedAt`; sub-minute flaps and still-standing alerts are additional.

**Trailing 7 days** (2026-10-08 17:56 → 10-15 17:56 MST; warnings and criticals unless stated):

| Metric | 2026-10-15 | 2026-09-11 reading | Prior 7 days (10-01 → 10-08) |
|---|---|---|---|
| Alert rises cleared through the ledger | **83** (11.9/day): 73 warning, 10 critical | 97 (96 warning, 1 critical) | 119 (116 warning, 3 critical) |
| Info rows | **119**, 19 of them `ems-volt` (a warning in September); a lower bound | 0 | 11 |
| Unique alert subjects (`alert.id`) | **42** | 30 | 35 |
| Learned/anomaly-source share | **4 (5%)** of the held rows; about 18–20% with the evicted peer warnings (below). The learned MPPT-temperature baselines now emit info | 36 (37%) | 6 (5%) of the held rows |
| Median standing duration | **21.0 min** (p90 1.70 h) | 26.0 min (p90 ≈ 7.5 h) | 11.1 min (p90 0.96 h) |
| Short clears (≤ 10 min) | **28** (34%) | 22 (23%) | 54 (45%) |
| By category | Battery 57 · Connectivity 25 · Grid 1 (Thermal is all info now: 47 rows) | Battery 34 · Connectivity 31 · Thermal 26 · SHP2 6 | Battery 102 · Connectivity 17 |

The warning counts leave out the evicted unpushed peer warnings — an estimated 13–16 in the trailing 7 days, which would put the 83 at about 96–99 — and the 2026-09-11 reading counted under the pre-v1.186.0 noise tier, a different eviction basis, so 83 against 97 is not a measured fall.

The same holds for every figure the table derives from the rise counts, in the trailing and the prior 7 days alike: the subject counts are lower bounds, and the share, durations, short clears and categories describe the held rows only. The learned share moves most.

The evicted warnings are learned-source — the estimate matches each to a rise of the learned-warning sensor — so with them the share would be about 17–20 of 96–99 rises (18–20%), not 5%; the fall from 37% on 2026-09-11 is smaller than the held rows show, and that reading was on the other eviction basis.

**★ Over the complete window the held rate is 17.3 rises a day, and one family is half of it.**

344 rises in 19.91 days: 322 warnings (16.2/day) and 22 criticals (1.1/day), on 70 subjects — a lower bound for the peer families; with the estimated 47 evicted peer warnings it would be about 391 rises (19.6/day) on about 80 subjects. Over the held rows, median standing is 12.8 min, p90 1.97 h, with 128 short clears (37%).

By family: `vdiff-warn` 173 (8.7/day, 76 of them short), `dpu-imbalance` 43 (36 on Core 3, a roster-muted bench unit), `msg-rate-floor` 25, `ems-volt` 22, `baseline-mppt_hv_temp` 16, `telemetry-blind` 15, `baseline-mppt_lv_temp` 11, `peer-voldiff` 8, `peer-soh` 8, `vdiff-crit` 7. Since v1.187.1, 91 of the 202 held warning and critical rows (45%) are roster-muted.

By week (Monday start): 156 held rises in the week of 09-28 (22.3/day), 137 in the week of 10-05 (19.6/day), 23 in the week of 10-12 through Thursday (6.1/day) — the eviction estimate adds about 25, 20 and 1; `vdiff-warn` fell from 3–24 rows a day (10-01 → 10-10) to 5, 3, 1, 1 and 0 (10-11 → 10-15).

No cause is attributed to either fall here.

Over the full span since the last reading (2026-09-11 08:56 → 10-15 17:56, 34.38 days) 843 rows are held — 650 warning, 63 critical, 130 info — and only the criticals are complete: **63, 1.83 a day** (`telemetry-blind` 46, `vdiff-crit` 15, `dpu-err` 2).

**★ The info tier is recorded; the 2026-09-11 zero was the ledger's eviction order (resolved v1.187.10).** The 2026-09-11 reading found the info tier empty for a second consecutive reading and declined to decide whether the base was quiet or had stopped being recorded.

It was recorded and then evicted on arrival: at the cap, eviction took the oldest info row first, and once none was left the oldest was the one just added (at the 2026-10-03 log review the capped ledger held 0 info rows over 85 days). v1.187.10 reserves the newest info rows, up to one in 15 (100 of 1,500).

Over the reserve window the largest info families are the MPPT-temperature baselines (`baseline-mppt_hv_temp` 28, `baseline-mppt_lv_temp` 18), `peer-voldiff` 12 (auto-tuned to info on 10-14), `baseline-pair6_w` 11 and `peer-soc` 10.

**Criticals cleared in the trailing 7 days: 10.**

| Cleared (MST) | Subject | Duration |
|---|---|---|
| 10-09 22:28 → 10-14 00:05, six rows | `telemetry-blind` — "Panel data is stale — grid presence unknown" | 1.7–2.4 min each |
| 2026-10-10 04:02–04:10, three rows | `vdiff-crit` on Core 3 packs 1, 2 and 4 (bench, roster-muted) | 9.0–15.0 min |
| 2026-10-15 04:16 | `telemetry-blind` — "Alarm system is blind — no telemetry", raised 10-14 23:57 | 259.7 min |

In the complete window 14 of the 15 `telemetry-blind` criticals are the stale-panel kind (median 2.0 min), and 13 of the 15 were raised between 18:00 and 00:59. Every critical cleared since 10-01 (13 of 13) is recorded as not pushed; the field records only the fire push of a cleared episode, so an overnight critical held for the morning digest that clears before 06:00 — as the 10-14/15 blind episode did — reads not pushed. Why the two-minute stale-panel criticals were not pushed is not established here.

**Top subjects in the window** — 83 held rises on 42 subjects (the evicted peer warnings are not in it):

| Count | Subject |
|---|---|
| 10 | `dpu-imbalance` on Core 3 (bench, roster-muted) |
| 7 | `telemetry-blind` |
| 7 | `msg-rate-floor` on the SHP2 |
| 4 | `vdiff-warn` on Core 1 pack 1 |
| 3 | `vdiff-warn` on Core 1 pack 3 |
| 3 | `vdiff-warn` on Core 4 pack 1 |
| 3 | `vdiff-warn` on Core 4 pack 2 |

Of the 2026-09-11 head, `msg-rate-floor` now leads only on the SHP2, and the MPPT-temperature baselines have left the warning tier: they emit info.

**Pushes.** The ledger's `pushed` field exists from v1.187.1. From 10-01 19:20 to the fetch (13.94 days) it records **36 fire pushes, 2.58 a day, all warnings**: `vdiff-warn` 19, `peer-voldiff` 8, `offline` 3, `system-audible-unreachable` 2, `msg-rate-floor` 2, `storm` 1, `system-outage` 1.

By release: v1.187.1–.11 2.23/day; v1.187.12–.13 13 in 1.12 days, 12 of them cell-spread pushes on 10-10 16:20–16:50; v1.187.14–.20 1.60/day; v1.187.21 one (`system-audible-unreachable` at the 10-12 22:04 host reboot); v1.187.22 onward one. The field undercounts what reaches a phone: it leaves out resolve pushes, the morning digest and the night-charge notices.

The add-on log covers those for 10-13 18:06 → the fetch (1.99 days): **five pushes delivered**, about 2.5 a day — one alert push and its resolve (a peer cell-spread outlier, 10-14 15:24 and 16:06), one morning digest (10-15 06:00, 7 alerts and 9 resolved) and two night-charge evening advisories — and one failed: the 10-15 05:00 night-charge morning summary (a Home Assistant push timeout).

**Spoken events.** The add-on keeps no audible history, so this comes from two sources that agree where they overlap.

- **Exact, from the add-on log (10-13 18:06 → the fetch, 1.99 days): 4 broadcasts delivered, 2.0 a day** — the SoC ladder twice (30% at 10-13 19:37, 20% at 22:27) and the night-charge notice twice. The alert-condition path delivered none; broadcast quiet hours (23:00–05:00, critical break-through off) held three: a yellow, a red (the telemetry-blind critical, 00:02:39) and another yellow. Storm suppressions: 0.
- **Speaker proxy, from Home Assistant's recorder history of the Music Assistant target** — playing episodes of 120 s or less outside music sessions; it reproduces the log exactly in the overlap (4 of 4).
  - Over the complete window: **76 plays, 3.82 a day** — the night-charge notice 18 (0.90/day), the SoC ladder 17 (0.85/day), other 41 (2.06/day, 19 of which match no ledger event). Over the full span since 09-11: 212 plays, 6.17 a day, 52 of them on 09-21 alone.
  - By release: up to v1.187.12 6.77/day; v1.187.12–.20 3.02/day; v1.187.21 6.53/day (six SoC-ladder plays as the pool fell 50 → 20%); v1.187.22 onward 0.66/day (one play, the night-charge notice).
  - The proxy cannot see the SIP (cordless) leg, counts speaker tests, previews and any other caller of the same speaker, separates music by a heuristic, and reads both speakers the target has used (it moved around 09-22/24).

**Behaviour after the named releases.** The post-fix samples are small — v1.187.22 has 1.52 days and two boots, and neither of its failure conditions has recurred — so "0 events" below is not yet evidence that a fix works.

- **Cell spread push-only (v1.187.12, .14).** On 10-10, 12 cell-spread episodes were pushed in 30 minutes while the speaker was silent from 14:02 to 22:33. `vdiff-warn` pushed twice after v1.187.14 and not at all after v1.187.21.
- **Peer outlier push-only (v1.187.21).** Before it, the speaker played about 10 minutes after a `peer-voldiff` rise (the cell-spread speak hold) on 10-04, 10-08 and 10-12. After it: 13 `peer-voldiff` episodes (11 now info, after the 10-14 auto-tune demotion), 1 push and no speaker play.
- **Boot SoC false alarm (v1.187.22).** The two boots since (10-14 05:22 and 20:32) withheld the ladders for 12 and 11 ticks until the first poll settled (523 and 546 ms after start); neither was followed by an SoC line or a play. The pre-fix reference is a 33-s play at 10-12 22:05:59 with no pool crossing behind it. Neither boot had a slow-hydrating SHP2, so the fixed path has not been exercised.
- **Audible-unreachable debounce (v1.187.22).** Two episodes in the complete window (10-04, 1.7 min; 10-12 at the host reboot, 1.6 min), both pushed; Home Assistant's audible-channel sensor read UNREACHABLE exactly those two times since 09-01. None since v1.187.22, and no broadcast failed at either boot.

**Broadcast path** at the fetch: `enabled`, 1 Music Assistant target and 1 SIP target (`targetCount` 2; 3 on 2026-09-11), `audibleReachable: true`, usable 1 of 1, not degraded.

**Outcome telemetry exists; a false-positive rate does not.** `/api/alerts/outcomes/stats` holds 52 labelled outcomes across 11 families, every one an acknowledgement and none a dismissal, and publishes precision `null` for every family; the last label is from 2026-09-15. Its precision is `(ack+failed)/(ack+failed+dismiss)`, which is **response telemetry, not a measured false-positive rate** — unacknowledged alerts are unlabelled, `resolved` is excluded as ambiguous, and coverage is operator-effort-bound. No precision figure is published until the labelled fraction is large enough to mean something.

---

## 2. Forecast accuracy

The day-ahead PV forecast wraps its deterministic P50 in a self-calibrating P10/P90 band (formulas in reference chapter 3, [6. Probabilistic P10/P90 SoC band](reference/03-solar-forecast.md#6-probabilistic-p10p90-soc-band-computeprobabilisticforecast)).

**★ Every model-based figure in this section carries the held hours of 10-15 and is in-sample.**

The forecast model's solar-response fit runs over the 30 days to each read (`TYPICAL_HISTORY_MS`, `computeDayForecastUncached`), and on 10-15 it took the Cores' held 0-W daylight hours (§6) as observations: in the forecast generated at 17:33 (read at 18:11), each hour slot from 08:00 to 16:00 has 30 pairs in its through-origin fit, one of them 10-15's at 0 W, which lowers that slot's coefficient by that hour's share of the slot's Σ GHI² — by how much is not measured here.

The `pvBiasFactor` that rescales the fit (1.1658) is Σmeasured ÷ Σpredicted against that same fit over the seven days before 10-15, so over those days it largely absorbs the pull.

The probabilistic diagnostics below (and the 10-15 plan's basis reading, which uses them), the forecast-skill route, and the hourly backtest with its offline re-score are all computed from this fit, and each scores days the fit was built on — every one but 09-15, whose daylight precedes the fit's window.

The night-charge ledger's day-ahead figures, graded from forecasts issued before 10-15, carry neither.

Values as of **2026-10-15 17:53** (`/api/forecast/probabilistic`), on that fit:

| Diagnostic | 2026-10-15 | 2026-09-11 | What it measures |
|---|---|---|---|
| `calScoredDays` | **30** | 29 | Scored calibration days inside the `PV_BAND_CAL_WINDOW_DAYS = 30` window. ≥ `PV_BAND_CAL_MIN_DAYS = 14`, so the calibration is **active**. |
| `realizedDailyErrHalfFrac` | **0.257** | 0.657 | Empirical daily half-width required for expected coverage ≥ 80%. |
| `bandSigmaCal` | **0.41** — basis `shrunk` | 1.00 — basis `saturated` | Shrink multiplier, `Math.min(1, Math.max(0.4, realizedHalfFrac / producedHalfFrac))`. |
| `bandRealizedCoveragePct` | **83** | 72 | Share of scored days whose realized daily error fell inside the band's daily half-width. The advisor's basis gate is 78%. |

**★ The calibration is back in its narrowing regime, and its 83% is arithmetic, not evidence.**

Realized error — the fit's own hindcast error, so in-sample — is now well inside the band's produced half-width (implied `producedHalfFrac` ≈ 0.627, with the calibrator's `pvBiasFactor` 1.1658), so the calibrator is shrinking the band again, close to its 0.4 floor.

Replicated offline from the scored errors: n = 30, rank k = ⌈0.8 · 31⌉ = 25, coverage 25/30 = 83.3% — exactly k/n, the value the saturation-detector derivation in §6 says the shrunk regime must produce. The 83 says the calibration is not saturated; it says nothing further about forecast quality.

Per plan night in the ledger, `band_sigma_cal` read 1.0 on 09-10 → 09-13 (basis gate closed); since 09-14 (31 nights) it sat at the 0.40 floor on 22, shrunk above it on 8, and read 1.0 once — 09-27, the restart partial-map forecast that v1.186.5 fixed.

**PV hindcast skill** (`/api/forecast-skill`, on realized irradiance under the current model, so in-sample, and on the fit that takes in the held hours): over 30 days (09-15 → 10-14) MAE **6.18 kWh / 13.5%**, `biasFactor` 1.07, `forecastDayR2` 0.65; over 7 days MAE 6.39 kWh / 15.9%, `biasFactor` 1.17. Bias-adjusted calibration errors average |e| 0.151; the largest is 0.672 on 09-28 (predicted 26.76 kWh, actual 10.22). The out-of-sample, day-ahead figures are the ledger's, below.

### ★ 2026-09-11: the band calibration inverted, and it stopped the night-charge engine

This was the most consequential change in the 2026-09-11 refresh, and it was not visible in the `bandSigmaCal` number alone — which is the reason a new field exists to read it.

**The calibrator is shrink-only.** `bandCal = Math.min(1, Math.max(PV_BAND_CAL_FLOOR, realizedHalfFrac / producedHalfFrac))` (`computeProbabilisticForecast`, `analytics.ts`). It can narrow a band that proves too wide; it has **no authority to widen one that proves too narrow**. The raw band is the deliberately conservative default and 1.0 is the ceiling.

On 2026-09-06 the ratio sat at 0.50: realized error was half the produced half-width, the band was comfortably too wide, and the calibrator was actively narrowing it. On 2026-09-11 realized error was **0.657** and the ratio had gone to or past 1. The calibrator had found the band **too narrow** and was pinned at "do not shrink", which is the most it can do. Coverage was 72% against a nominal target of ≥ 80%.

**The consequence reached the operator the same day.** `basisComplete` requires `bandCoverageFrac ≥ BASIS_MIN_BAND_COVERAGE = 0.78`. At 72% it was false, and the live plan was null:

> No plan — forecast/telemetry basis incomplete (**PV band coverage 72% < 78%** (forecast present, tier=forecast, calDays 29/14)); nothing will be charged.

Three of the four basis gates passed. The miss was six points on one of them. That the rationale said so at all is v1.148.0's `basisBlockedBy`; before it, this read as a bare "basis incomplete" and reconstructing which gate had closed took an hour of live probing.

**★ A `bandSigmaCal` of 1 was ambiguous across five states, and this document walked into it.** The 2026-09-06 snapshot inspected this exact field, read 0.50, and asserted: *"Still **above its 0.4 floor** — data-driven, not floor-pinned."* That checked the **floor** ambiguity. It did not occur to the reading that the *ceiling* carried an ambiguity too — and the ceiling is where the field went. A published 1 is emitted when:

1. the calibration is active and **saturated** (the 2026-09-11 state — band too narrow, no authority to widen);
2. the calibration **never engaged** for want of scored days — the real v1.23.0 defect, which sat pinned at exactly 1 in production;
3. the ratio lands exactly on 1;
4. an operator override happens to be 1;
5. (until v1.149.0) there was **no probabilistic forecast at all**, and the ledger wrote `?? 1`.

States 1 and 2 are opposites — "the calibration is working and telling you something is wrong" versus "the calibration is not running" — and they published the identical number. **v1.149.0 adds `bandSigmaCalBasis`** (`operator-override` / `shrunk` / `floor-pinned` / `saturated` / `uncalibrated`) beside it, the same companion-field shape as `strikesMeasurable` and `underBuyMeasurable`, and changes the ledger's missing-forecast value from `1` to `null`. Seven mutants in `scripts/mutate-band-cal-basis.mjs` hold it, including one that collapses `saturated` back into `uncalibrated`.

*Recording the sequence, because it is the point of this document: the ambiguity was not found by reading code. It was found by refreshing a table, seeing a number move to a boundary, and asking what the boundary meant — five days after this same document had inspected the same field and pronounced it healthy.*

**What was not established on 2026-09-11.** Why realized error rose 2.6× in five days was not answered. Candidate causes — a weather regime change, monsoon-season variance, soiling, a model regression, or the `calScoredDays` window rolling from 19 to 29 and admitting a rougher stretch — were not separated, and the 29-day window made a single bad week arithmetically capable of this on its own. No attribution was asserted.

★ **Established the same day — see §6, "A third of the fleet went dark".** Core 2 recorded nothing from 2026-08-11 to 2026-08-19, fleet PV sums over that window read 32% of true production, and the forecast-skill scorer applied the current fleet membership to those days, so eight phantom forecast misses sat inside the 30-day calibration window. Nulling them was measured to narrow the published band 3.5× and to reopen the basis gate. The paragraph above is kept as written because, when it was written, the cause had not been separated.

★ **Reopened 2026-09-14 (measured 2026-10-15).** The basis gate refused 09-10, 09-11 (72%), 09-12 (72%) and 09-13 (76%), and the advisor sized its first plan since 09-09 on 09-14 (`band_sigma_cal` 0.85). The only refusal since was 09-27 (7%, the restart partial-map forecast). In October (10-01 → 10-14) there were 12 `cost_arbitrage` plans, one EV-contention hold (10-09), one night with no cheap window (10-10) and no basis refusal; the 10-15 plan (pre-issue, 17:32) reads `basisComplete` true, on the calibration of the fit that takes in the held hours (above). What reopened the gate on 09-14 is not established here.

**Component accuracy from the readiness gate** (`readiness.metrics`: 52 captured algo-v3 forecast-tier nights, plan dates 08-23 → 10-13; 49 PV-coverage nights, 1 PV verdict set aside) — these are the numbers the gate itself judges, and they separate PV from load. Recomputed offline from the ledger they reproduce the live values exactly, and restricted to plan dates ≤ 09-09 they reproduce the 2026-09-11 column exactly:

| Metric | 2026-10-15 | 2026-09-11 (18 nights) | Reading |
|---|---|---|---|
| `pvMae` / `pvBias` | **0.089** / **+0.005** | 0.064 / −0.021 | PV day-ahead stays accurate and unbiased. |
| `loadMae` / `loadBias` | **0.220** / **−0.173** | 0.149 / −0.062 | Load error is 2.5× PV error and **biased toward over-forecast** again (below). |
| `pvBandCoverage` | **0.939** (46/49) | 1.00 | **Above** the gate's 92% ceiling: the PV band is wider than its day-ahead error. |
| `loadBandCoverage` | **0.608** (31/51) | 0.833 | **Below** the 78% floor. |
| `bandCoveragePct` (joint; informational since v1.106.0) | **61.2** | 83.3 | |

Since 09-10: `pvMae` 0.103, PV coverage 28/31; `loadMae` 0.258, `loadBias` −0.233 (median −0.29), load coverage 16/33. October plan dates (10-01 → 10-13): `pvMae` 0.094, `pvBias` +0.015, PV coverage 11/11; `loadMae` 0.178, `loadBias` −0.158 (median −0.10), load coverage 7/12. Day-ahead PV error against the band: since 09-28 (14 nights) the |error| median is 0.06 and its 80th percentile 0.14, against a band half-width of 0.259 of P50, with 14 of 14 in band (October: 0.16 against 0.237, 11 of 11).

### ★ Two band-coverage numbers still disagree, and each is correct

`/api/forecast/probabilistic` reports **83%**. `readiness.metrics` reports PV **93.9%** and load **60.8%** (joint 61.2%). Both are live, from the same deployment, minutes apart, and they measure different populations:

| | Probabilistic route | Readiness gate |
|---|---|---|
| Population | scored **calibration days** in the rolling `PV_BAND_CAL_WINDOW_DAYS = 30` window (30) | captured **forecast nights**: 49 for PV, 51 for load |
| Quantity | daily PV hindcast error inside the band's daily half-width | per-marginal day-ahead PV *and* load coverage, graded separately since v1.106.0 |
| Consumed by | the advisor's `basisComplete` gate | the write-readiness gate's graduation criteria |

**The 2026-09-11 position has reversed.** Then the advisor's basis gate had closed at 72% while the readiness gate's band criterion sat inside its target at 83.3%, and with no plan no actuated night could accrue. Now the basis gate is open and actuated nights accrue again (35 scored, against 15), while the readiness gate's band criterion fails on both marginals in opposite directions: the PV band is too wide for the day-ahead error and the load band too narrow.

### ★ The load over-forecast signature returned

The 2026-09-06 reading recorded load over-forecast by 19–39 kWh on five consecutive nights (08-31 → 09-03) and declined to fit a correction to it; the 2026-09-11 reading saw the next four nights alternate sign at a fraction of the magnitude and called the signature resolved without intervention. That conclusion was drawn from four nights — the same kind of sample the earlier reading had declined to fit — and it no longer holds. Since 09-10 load was over-forecast on **29 of 33** nights, and all 17 load-band misses fell below P10 (none above P90):

| Week of (Monday) | Nights | Load P50 → actual (kWh/24 h) | Mean error |
|---|---|---|---|
| 09-07 | 7 | 119.0 → 111.5 | −0.04 |
| 09-14 | 7 | 107.1 → 69.5 | −0.35 |
| 09-21 | 7 | 90.4 → 63.5 | −0.30 |
| 09-28 | 7 | 73.5 → 55.7 | −0.23 |
| 10-05 | 6 | 69.5 → 64.1 | −0.08 |
| 10-12 | 2 | 65.2 → 41.3 | −0.37 |

**It is a step in the load, measured and not attributed.** Mean `panel_load` over the 24 h after each plan fell from 114.7 kWh (plans to 09-13) to 64.2 kWh (from 09-14); one paired circuit that peaks near 4.1 kW went from 36.3 to 0.6 kWh per 24 h at the same step. The trailing load forecast took about three weeks to follow. October's bias is smaller (−0.158, median −0.10), and the two nights of the week of 10-12 are large misses again. Load actuals agree with Home Assistant's `panel_load` history to within 0.4 kWh on the three nights checked.

**The load band is narrower than its own label.** Its factor is **1.35** = 1 + the 80th-percentile |error| over 80 ledger rows, applied as P10 = P50/1.35 and P90 = P50 × 1.35, so the band admits errors from −0.259 to +0.350 — and only 45 of its own 80 errors (56%) fall inside it. The add-on log line reads "±35%". Over-forecast misses land on the narrow side.

**Sensitivity.** Five Friday rows (08-28, 09-04, 09-11, 09-18, 09-25) have actuals covering only 18.7–18.9 of the 24 h; `score_notes` tags them and the gate still counts them. Excluding them, all algo-v3 nights give `loadBias` −0.146 and load coverage 0.674; re-integrated over the full 24 h, −0.139 and 0.686. They inflate the bias by about three points; the signature persists either way.

No load-forecast correction was applied between the readings, and none is proposed here. A step followed by a lagging trailing forecast is a different shape from the five-night transient of 2026-09-06; which correction suits it is a design question, not a measurement.

**Hourly backtest** (`/api/backtest/forecast`, 168 h; not tracked here before). Both of its predictors come from the live forecast — the alarm-facing model, and a typical-day curve built over the same 30 days, held hours included — so it is an in-sample hindcast on the fit above, like the skill route.

The route also scores each hour against the home Cores' recorder `pv_total` without checking that they are reporting, so its live window (10-08 17:56 → 10-15 16:56) takes in 17 hours of 10-15 whose actuals are the held 0 W (§6), against 52.3 kWh predicted.

Its published r² 0.206, MAE 1,022 Wh/h and bias +314 Wh/h for the alarm-facing predictor carry held data in the fit and in the actuals, and are mostly the held actuals' artifact.

Re-scored offline from the recorder on the 151 hours ending by 10-15 01:55, with the live fit and factor (the 168-h reproduction matches the route to within 0.5 Wh/h), the alarm-facing predictor reads r² 0.567 and MAE 791 Wh/h, and the typical-day baseline r² 0.709, MAE 737 Wh/h and bias +232 Wh/h: the held actuals are out, but the figures are still in-sample on the fit that takes in the held hours, so they are not clean skill.

The alarm-facing predictor's aggregate bias on those hours, +2.3 Wh/h (228.9 kWh predicted against 228.5 kWh measured), is not a skill figure at all: its `pvBiasFactor` is Σmeasured ÷ Σpredicted over 10-08 → 10-14, and six of those seven days are the re-scored window's daylight, so the near-zero bias is mostly the factor's own fit.

Without the factor the same predictor under-forecasts by 213 Wh/h on those hours (measured ÷ predicted 1.164, within 0.002 of the factor itself), partly through the held day's pull on the coefficients, by an amount not measured here.

That is the direction of the skill route's `biasFactor` above 1, on the same fit, so the route's +314 over-forecast is the held actuals' sign, not a disagreement between the two routes.

---

## 3. Night-charge advisor

**Scored actuated nights: 35** (2026-09-11: 15) — by plan month August 8, September 19, October 8; `effectiveN` 37.36. The 10-14 night is actuated and not yet captured (capture is due about 10-15 21:31). Supply resumed after the 2026-09-11 reading: 09-10 → 09-13 were `none` rows on an incomplete basis (§2), planning resumed on 09-14, and the posture has been `auto` since — which the gate runs as supervised while it is not ready (below).

**Ledger rows 2026-09-10 → 10-14** (35 rows, all `algo_version=3`): 26 `cost_arbitrage`, 9 `none`. 21 are actuated; their binding cap is `requirement` on 12 and `evContention` on 9, and their ceiling basis `pv-headroom` on 19 and `max-soc` on 2 (09-17, and 09-24 at 90%). The scored actuated rows (`buy` is the islanded worst-case sizing figure; "opens at" is the measured window-open SoC against the plan's islanded start):

| Plan night | Cap | Target % | Opens at: measured / sized (%) | Buy → delivered (kWh) | Ratio | Delivered basis |
|---|---|---|---|---|---|---|
| 09-14 | `evContention` | 32.8 | 16 / 0 | 32.55 → 34.90 | 1.07 | legacy |
| 09-15 | `evContention` | 36.2 | 38 / 23.3 | 34.26 → 11.34 | 0.33 | legacy |
| 09-16 | `evContention` | 34.2 | 16 / 0 | 33.96 → 31.98 | 0.94 | legacy |
| 09-17 | `evContention` | 41.2 | 44 / 26.9 | 35.11 → 43.38 | 1.24 | legacy (`max-soc`) |
| 09-20 | `evContention` | 33.3 | 16.5 / 0 | 33.12 → 67.04 | 2.02 | legacy |
| 09-21 | `requirement` | 75.8 | 62 / 57.9 | 32.37 → 16.03 | 0.50 | legacy |
| 09-22 | `evContention` | 71.9 | 49 / 36.6 | 55.40 → 23.37 | 0.42 | legacy |
| 09-23 | `requirement` | 81.6 | 63 / 51.5 | 37.38 → 18.17 | 0.49 | legacy |
| 09-24 | `evContention` | 88.5 | 66 / 52.2 | 56.82 → 23.64 | 0.42 | legacy (`max-soc` 90%) |
| 09-28 | `evContention` | 70.7 | 26 / 6.5 | 63.82 → 46.26 | 0.72 | legacy |
| 09-29 | `requirement` | 77.7 | 71 / 66.5 | 27.56 → 7.23 | 0.26 | legacy |
| 09-30 | `requirement` | 76.0 | 75 / 77.4 | 18.32 → 4.71 | 0.26 | legacy |
| 10-01 | `requirement` | 86.6 | 78.5 / 65.9 | 32.01 → 22.82 | 0.71 | source-charge |
| 10-02 | `requirement` | 73.1 | 65 / 65.1 | 9.13 → 10.08 | 1.10 | source-charge |
| 10-04 | `requirement` | 69.7 | 38.5 / 14.9 | 57.00 → 23.49 | 0.41 | source-charge |
| 10-05 | `requirement` | 68.5 | 52 / 37.9 | 39.12 → 19.20 | 0.49 | source-charge |
| 10-06 | `requirement` | 65.7 | 65 / 65 | 19.45 → 2.68 | 0.14 | source-charge |
| 10-07 | `requirement` | 66.2 | 58 / 56.9 | 25.06 → 11.99 | 0.48 | source-charge |
| 10-08 | `evContention` | 77.5 | 40.5 / 39.5 | 59.37 → 40.95 | 0.69 | source-charge |
| 10-13 | `requirement` | 61.8 | 19 / 4 | 60.33 → 41.54 | 0.69 | source-charge |

Rows without a delivery: superseded 09-19, 10-03 and 10-11; cancelled by the next plan 09-26; no cheap window 10-10 (Saturday — Monday 10-12 was an APS off-peak holiday, so the 30-hour scan found no overnight hour); cancelled by hand 10-12 (below). "Legacy" rows, through 09-30, hold the delivered estimate captured before v1.187.3 (window import minus house load); the source-charge basis starts 10-01.

What this establishes, updating the 2026-09-11 reading point by point:

- **Cost mode is the standing objective** — 26 of 35 rows. Every `none` row since 09-14 is a Friday hold (09-18, 09-25, 10-09), the night with no cheap window (10-10), or the 09-27 restart forecast (§2).
- **★ Delivery runs below the worst-case buy, not above it.** The 2026-09-11 reading recorded 48–55% over-delivery on four nights (09-06 → 09-09), all on the legacy estimate.
  - On the source-charge basis the 8 nights the learner counts give delivered/buy median **0.590** (mean 0.589, IQR 0.41–0.69, range 0.14–1.10); re-measured on the source-channel method, all 20 scored actuated nights since 09-14 give median 0.656 (mean 0.736).
  - The largest measured reason the worst case overstates the charge is the start: the window opened a median **14.0 points** above the plan's islanded start (n = 22, IQR 4.1–16.0; about 12.9 kWh of the pool).
  - That this gap explains most of the ratio is an inference from those figures, not a fitted model. The learner's own statistic is 0.689 over 8 nights, floored to 1.0 (`buyDebiasFactor` 1, basis `measured`).
  - ★ *Corrected (v1.187.10): the [0, 5] kWh readiness criterion does not judge delivery. Since algo v3 `buy_err_kwh` = −netMiss/legEff, the P50 PV/load forecast miss; its label read "delivery bias" until then and now reads "sizing bias".*
- **`binding_cap` is no longer EV contention by default:** `requirement` binds on 12 of the 21 actuated nights and `evContention` on 9. Targets since 09-21 run 59.8–88.5%, above the panel's 50% reserve ceiling, which the force-charge path reaches. ★ *Since v1.173.0 `ARB_CHARGE_CAP_KW` defaults to 0 = AUTO: connected Cores × the proven per-slot force-charge rate ÷ √RTE, about 5.9 kW per Core.*
- **★ `cushion_shortfall` is 0 on every buy row from 09-21.** The 2026-09-11 reading recorded 1 on every sized row and called the cushion unsatisfiable; among actuated rows it read 1 only on 09-14, 09-15, 09-16 and 09-20. The cushion was not removed: every row since 09-12 reads a 16% reserve floor and a cushion of 12.19–25.94 kWh. It shrank from 25.94 kWh (09-14) to 16.06 kWh (09-21) and 12–17 kWh since, in step with the load fall in §2. That the shortfall cleared because the cushion shrank is an inference from the two series, not a tested cause.
- **On-peak import is 0 kWh on all 10 governed rows** (`onpeak_basis = 'governed'`, 09-29 → 10-13). The 2026-09-11 reading's zero `actual_onpeak_import_kwh` was measured on the pre-v1.187.0 plan-day anchor, which never measured the on-peak each plan governed (reference chapter 15, [6. The learning ledger](reference/15-3-night-charge-ledger-and-scoring.md#6-the-learning-ledger-night_charge_ledger-recorderts-v1380)); the governed rows are the corrected measure.
- **Cost.** `realized_cost_cents` is on 12 rows (09-29 → 10-13). It is energy only, from window open to close + 16 h, and not a bill. The 10 actuated rows run 168.11–633.55¢ (median 332.7¢); on each, cost minus window import × 12.59¢ (the overnight rate in the ledger's `tariff_snapshot` from the 09-07 plan on, and on `/api/tariff` now; §6) is 0.43¢ or less, except 09-29 (+4.24¢), 10-04 (+16.61¢) and 10-05 (+15.40¢), so the metered cost of each scored span was essentially the overnight buy itself. The counterfactual and savings columns are NULL on all 86 rows, by design.
- **Whole-home grid coverage** (`grid_home_coverage_frac`) reads 0.98–1.0 on every captured row with a charge window from 09-10 to 10-13 (33 of 34). The 10-10 row, which had no cheap window to pair actuals to, reads null for that reason, not the low-coverage fallback.

**★ 2026-10-12: a cancelled arm is filed as superseded.** Worst-case buy 64.19 kWh toward 80.4%, sized from an islanded start of 16.9%; armed, then cancelled by hand at 21:54:38 (recorded by the 2026-10-13 log review; that log line has since rotated out).

What is still measurable agrees: the backup reserve held 16% through the Tue 00:00–05:00 window and the window imported 0 kWh; the pool opened it at a measured 47% and ran down to 34% on the pack; over the scored span `realized_cost_cents` is 0, governed on-peak import 0 kWh and the minimum SoC 25%.

The row's `arm_disposition` nevertheless reads "superseded by the 2026-10-13 plan — Sat/Sun share one Monday window". The supersede stamp at plan issue (`index.ts`) checks neither the cancel flag nor whether the two windows match, and the cancel route writes no disposition, so a cancelled arm that a later plan follows is filed as superseded.

**2026-10-14, the first live expected-buy night (v1.187.22/.23).** Expected buy **3.32 kWh**, beside an islanded worst case of 12.99 kWh; required extra 0, so the buy was economic only; target 59.8%. The window was expected to open at 71.9% and measured 77% (islanded sizing start 61.5%).

The reserve went 16 → 50% at 23:00:59 (verified 23:01:59) and reverted at 05:00:00 (verified 05:01:00); force-charge never started ("already at tonight's 59.8% target"); SoC was 64% at 05:00.

Delivered and grid import were both 0.00 kWh where the SHP2's telemetry was live: 23:00 → 23:52 and 04:17 → 05:00, 95 minutes or 26% of the window (25–29% of its 5-minute buckets, by metric); the source channels read negative and `grid_home_w` 0 W throughout both.

Between them lie a 122-minute telemetry gap (23:52:57 → 01:54:59) and the SHP2's held rows of 01:55 → 04:16 (§6), which repeat 75% SoC and fixed source values while the live SoC went from 75% before the gap to 65–66% at 04:17. For that stretch no charge is an inference from the fall, not a measurement.

The scorer's sample-timestamp coverage counts the held rows and reads 64–66% (source channels 0.658, `grid_home_w` 0.639). The 05:00 morning-summary push failed (a Home Assistant push timeout). By the scorer's rules the row should capture unscored, with delivered NULL (coverage under 90%) — a projection, to be read back after capture.

**Write-readiness (gate v2, as of 2026-10-15 17:56): `BLOCKED` (HARD), `writeReady = false`**, so `auto` runs as supervised.

| Criterion | 2026-10-15 | 2026-09-11 | Required |
|---|---|---|---|
| Scored actuated nights | **35** (`effectiveN` 37.36) | 15 (18) | ≥ 21 |
| Under-buy rate | **12.5%** — 2 of 16 measurable nights (19 excluded); `underBuyMeasurable` 1 | `null` — 15 of 15 excluded | ≤ 0.10 |
| Sizing bias (`buyBiasKwh`) | **+16.17 kWh** | `null` | [0, 5] kWh |
| Band coverage | PV **93.9%** over 49 nights, load **60.8%** over 51 (joint 61.2%) | 83.3% over 18 | each marginal in [78%, 92%] over ≥ 14 |
| Engine-fault strikes | `activeStrikes` 0, `strikesMeasurable` 1 (5 trajectory strikes set aside) | 0, `strikesMeasurable` 1 | 0 |

- **The block is the under-buy rate.** The two under-buys are 10-01 (`buy_err` −2.26 kWh) and 10-08 (−7.14; load 71.98 → 79.64 kWh). The minimum SoC on those nights was 72% and 65%, with no cushion breach. The rate falls to the cap at 2 of 20, four more measurable nights without an under-buy.
- **Behind it, three criteria would still hold the gate at `LEARNING`:** sizing bias outside [0, 5], PV coverage above 92% and load coverage below 78%. `BLOCKED` returns before the graduation criteria run, so the blocking text names only the under-buy.
- **History** (Home Assistant's readiness sensor): `BLOCKED` until 09-25 20:04 (the phantom strikes v1.186.0 removed), `LEARNING` from then, `BLOCKED` 10-02 21:24 (the 10-01 capture), `LEARNING` 10-03 16:08 (the 10-02 capture), `BLOCKED` 10-09 21:31 (the 10-08 capture), and still `BLOCKED` at the fetch.

★ **The `UNREACHABLE` wording no longer fires.**

On 2026-09-11 the gate's own blocking text called the under-buy criterion *"UNREACHABLE, not merely thin"*: all 15 actuated nights disclosed a cushion shortfall and were exempt from the sizing judgement, more nights could not change that, and with the basis gate closed none were arriving.

Both conditions have gone — plans resumed on 09-14 and no buy row since 09-21 discloses a shortfall — and the criterion now has a value. It fails: the planner under-bought on 2 of 16 measurable nights, above the 10% cap, while the sizing bias (+16.17 kWh) says it over-buys on average. Neither under-buy night came near the cushion.

The 2026-09-06 policy settings (a 10% floor with the cushion disabled, §6) are still not applied: every row since 09-12 reads a 16% floor and a cushion.

★ **v1.186.0 (2026-09-24 log review): a third blocker, introduced by the gate itself.** The gate judged every cost-mode night against a whole-house projection kept only for disclosure (always 0% in cost mode), so each such night counted as an engine fault, the gate read BLOCKED, and `auto` ran as `supervised` every night. Plans now record the trough and line they were sized against and the gate scores those; nights that never recorded them no longer count as faults, and the readiness sensor read `LEARNING` from 09-25 20:04.

**Actuation integrity.** The supervised write path applies, verifies against device readback, retries, and escalates. v1.131.0 extended readback verification to the **revert** side, which had been closing on a cloud ACK — the exact evidence v1.79.0 ruled insufficient on the apply side. It was exercised on live state within minutes of deploying: the 2026-09-03 night was found reverted-but-unverified, the panel was read at 16%, and `revertVerifiedAtMs` was stamped. On 2026-10-14 both the apply and the revert verified against readback within a minute (above).

**An over-promise, logged here at 10:39 MST and FIXED in v1.133.1 the same day.** The plan
rationale — which feeds the 21:30 notification and the spoken broadcast — printed
`setpointSocPct` un-clamped, so an armed plan announced *"The reserve is set to 100%"* while
`clampReserveTarget` wrote **50**. The announced number was not the number sent to the device.

It now names three quantities for what each is: what the device is **told**, what the
requirement **asked for** when the envelope truncated it, and what the window is expected to
**reach**. Verified live on the identical case — `setpointSocPct` still resolves to 100, and the
announcement reads:

> The reserve is set to **50%** — the resilience requirement asks for 100%, but the panel only
> accepts a backup reserve up to 50%, and the window is only expected to reach ~29.6%.

The truncation clause appears only when the envelope actually bit, so an ordinary night reads as
before. The `[10, 50]` bound also stopped being an anonymous literal in two places and became
`RESERVE_WRITE_MIN_PCT` / `RESERVE_WRITE_MAX_PCT` — that anonymity is how `ARB_COST_MAX_SOC_PCT`
came to ship with a schema minimum equal to the write maximum (§6).

*Recording the sequence because it is the point of this document: the defect was found by
reading a live plan, not by reading code; it was logged here as unfixed while it was unfixed;
and this paragraph itself sat stale for the several hours between the fix shipping and someone
asking whether it had.*
