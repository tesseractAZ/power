### 6. The learning ledger (`night_charge_ledger`, `recorder.ts`, v1.38.0)

One durable row per `plan_date` (`YYYY-MM-DD` in site time; primary key), in three column groups:

- **PLAN** (frozen the evening before; a re-issue for the same date overwrites only the plan columns) holds the columns below.
  - **Issue time and algorithm version:** The first are `issued_at_ms` and `algo_version` (stored TEXT). The version is bumped only when a change leaves the earlier rows unable to judge the planner that runs now, which excludes them, §8. A physics refinement that keeps every scored column's meaning, such as v1.194.0's charge leg, keeps it.
  - **Mode, objective, SoC:** These are `posture` (the configured `NIGHT_CHARGE_MODE`: `advisory` / `supervised` / `auto`), `objective`, `rationale`, `confidence_tier`, `horizon_hours` and `soc_now_pct`. `soc_at_window_start_pct` (v1.39.0) is the plan's own projected pack SoC entering the window; NULL on every pre-v1.39.0 row.
  - **Sizing, forecast basis, trajectory:** The sizing columns are `target_soc_pct`, `buy_kwh`, `required_extra_kwh`, `reserve_floor_pct`, `cushion_pct`, `cushion_kwh` and `binding_cap`. The forecast basis is `pv_p10/p50/p90_kwh`, `load_p10/p50/p90_kwh`, `ev_p90_session_kwh`, `ev_session_count`, `band_sigma_cal`, `cal_scored_days`, `forecast_basis` and `weather_covered`. `min_proj_soc_pct`/`min_proj_soc_ts_ms` are the simulated plan trajectory — **omitted entirely for an incomplete-basis plan**, so a NULL here is the scorer's "no basis" sentinel.
  - **Tariff and resolved window**
    - Then come `pool_full_kwh` and `tariff_snapshot` (JSON: plan/season/period-now/ratesConfirmed/cents-by-tier). The last are **`window_start_ms` / `window_end_ms`** (v1.39.0) — the plan's *actually resolved* charge window.
    - Weekend plans resolve windows disjoint from the canonical 23:00–05:00 night (a Saturday plan's window is Monday 00:00–05:00), and the scorer/completion gate must pair actuals to the **real** window; without these columns a Saturday night would be captured before its window even opened.
    - Added to existing databases by an idempotent `ALTER TABLE` migration.
- **OUTCOME** (NULL until the night completes): `outcome_captured_at_ms`, `actual_pv_kwh`, `actual_load_kwh`, `actual_window_import_kwh`, `actual_onpeak_import_kwh`, `onpeak_import_occurred`, `actual_min_soc_pct`/`_ts_ms`, `plan_traj_floor_breached`, `cushion_breached`, `grid_home_coverage_frac`, `scored` (0/1), `score_notes`; v1.187.0: `onpeak_start_ms` / `onpeak_end_ms` / `onpeak_basis` and `realized_cost_cents` (both §7); v1.196.0: `window_close_soc_pct`, the pool measured at the window close (the median `backup_pct` over the window's last 15 minutes, `measuredWindowCloseSocPct`), which the realized cushion verdict reads (below).
- **ON-PEAK OUTCOME (v1.187.0).** `actual_onpeak_import_kwh` is `grid_home_w` import over the on-peak period the plan **governs** — the first run of on-peak hours at or after its own window closes, provided it starts before the next cheap window opens (`nightLedgerScoring.governedOnPeakSpan`, resolved from the tariff model, so the Mon–Fri gate and the holiday list are the tariff's own).
  - **Which day is governed:** A Mon–Thu plan governs the next day's 16:00–19:00; a Saturday or Sunday plan (window Monday 00:00–05:00) governs Monday's; a Friday plan governs none.
  - **Values of onpeak_basis**
    - `onpeak_basis` says which applies. `governed` is measured over `onpeak_start_ms`–`onpeak_end_ms`, with a NULL value when `grid_home_w` covers < 90% of the span. `none` is no on-peak governed — NULL, never a measured 0; also a plan that resolved no charge window at all, `windowlessLedgerColumns`.
    - `superseded` is a later plan that resolved the same window — Sunday's for Saturday's — and carries it, so the shared Monday is recorded once.
    - `onpeak_basis` NULL means **not measured on the governed basis**: a row captured before v1.187.0, or a pre-v1.39.0 row whose window was never recorded (nothing can be paired to it).
  - **Rows captured before v1.187.0 carry `onpeak_basis` NULL and are kept as recorded:** their on-peak columns measured the plan day's own 16:00–19:00, which closes ~2.5 h before the ~21:30 plan exists, with no weekday gate — each weekday row holds the previous night's on-peak outcome, and Saturday/Sunday rows hold an off-peak afternoon. They are not rewritten.
- **PV EVIDENCE (v1.187.0).** `pv_model_sns` (plan time) records the Cores the PV band's solar model was fitted on (`ProbabilisticForecast.solarModelSns`, sorted, comma-joined).
  - **The verdict set aside:** At capture, `pv_verdict_set_aside` records why the row's PV verdict is not forecast-skill evidence when that set differs from the Cores whose actual PV is summed (`pvVerdictSetAside`); `pv_in_band` / `pv_err_frac` are still written as measured.
  - **Rows before v1.187.0:** Rows planned before v1.187.0 have no `pv_model_sns` and their verdicts stand, with one exception in `KNOWN_FLEET_MISMATCH_PV_ROWS`, matched by exact `plan_date` + `issued_at_ms`: the 2026-09-27 plan, whose band came from the 21:06 restart's partial-map forecast (solar model fitted on one Core, v1.186.5) and was graded against three Cores' 9.6 kWh (`pv_in_band` 1). A once-per-boot pass (`tagKnownFleetMismatchPvRows`) writes only its `pv_verdict_set_aside`, logged; the captured verdict is kept.
- **THE CUSHION LINE'S CAPACITY BASIS.** `cushion_pool_scale` and `cushion_pool_scale_basis` (plan columns, `cushionPoolScaleLedgerColumns`, v1.199.0) record the measured capacity scale the line was converted on and its basis (`measured`, `held`, `min-known`, `nameplate`, or `implausible` where the scale passed was ignored), written on every plan row and NULL where no scale applied (a null plan; a `legacy-pct` or `disabled` cushion with no scale, a unit or an implausible one) and on rows written before them. Since v1.202.0 it is also the scale the plan's pool was counted on, so a `legacy-pct` or `disabled` row whose pool it moved carries it too.
- **THE PLAN'S POOL (v1.202.0).** `plan_pool_kwh` and `plan_walk_standby_w` (plan columns, `planPoolLedgerColumns`) record the pool the plan's walks counted (kWh per 100%: `pool_full_kwh` × `cushion_pool_scale`, chapter 15 part 1, "The plan on the packs' measured capacity") and the Cores' standby they drained beside the load (W).
  - **Sized rows:** `pool_full_kwh` stays the panel's own figure. A sized row (a charge or a hold) carries both: its target, troughs and line are percents of `plan_pool_kwh`, its kWh figures are counted on it, and on the `legacy-pct` basis `cushion_kwh` is `cushion_pct` of it; where no scale moved the pool and no standby was drained they read `pool_full_kwh` and 0.
  - **Refused and older rows:** A refused row (an incomplete basis, no window) counted no pool and reads NULL in both, as do rows written before v1.202.0, whose walks are on `pool_full_kwh` with no standby. Written unconditionally, so a re-issued plan replaces an earlier plan's pool.
- **THE HOUR IN PROGRESS (v1.212.1).** `lead_stand_in_h` and `lead_stand_in_kwh` (plan columns, `leadStandInLedgerColumns`) record the hours the plan's islanded walks stood in for because its horizon began after the hour in progress (chapter 15 part 1, the simulated hour): their weights summed (0.5 for a plan made at half past) and the pack-side energy the no-buy walks drained for them.
  - **Zero and NULL:** A sized row whose horizon held the hour carries 0 and 0. Both are NULL on a plan that sized nothing, on a plan recovered after a restart from a snapshot an earlier version wrote, and on every row before v1.212.1.
  - **Rows before v1.212.1:** Those earlier rows were sized with no drain for that part-hour: a hold recorded then with a margin under the part-hour's drain was a hold for that reason only. They are not re-judged, and `CURRENT_ALGO_VERSION` stays 3 (no scored column's formula or sign changes).
- **THE CUSHION-ONLY PLAN (v1.203.0).** `cushion_only_refused_by` (plan column, `recordNightPlanRow`) is the solar basis gate's words a cushion-only plan was made on (chapter 15 part 1, "The cushion-only plan"); NULL on every other plan, a refusal included, and on earlier rows. Written unconditionally, so a re-issued full plan clears it. The forecast columns stay the published band's (`pv_p10/50/90_kwh` 0 while the Cores are dark, the load figures, `cal_scored_days` 0), never what the plan used. The row is sized (`min_proj_soc_pct` set), with its line, trough, pool, standby and line force-charge columns as any resilience row.
- **THE SOLAR BASIS (v1.204.0).** Plan columns, written on every plan (NULL on earlier rows, so a re-issued plan never keeps an earlier one's).
  - **Basis, slots and refusal**
    - `pv_basis` is `cores` — the Cores' own band, covering every connected slot — or `panel` / `mixed` — the panel's own per-slot readings. It is NULL with no solar basis: v1.203.0's plan (cushion-only, or its long-gap fill) or no plan.
    - `pv_basis_slots` is each connected slot's source as of the plan's evening, `1:P,2:P,3:C`; slot numbers only. `pv_basis_refused_by` is why the panel's readings were not used, `code: words`. It is `transient` on the transient class and NULL when they were used or none was judged.
  - **The energy-balance ratio:** `pv_upper_ratio` is the 7-day energy balance of the window ending on the newest field day as of the plan's evening. From v1.211.0 it is the ratio the check decided on, with the %-scale guard.
  - **Beside that ratio, since v1.211.0**
    - These columns stand beside it since v1.211.0, each NULL where it is (a published night, an evening with no verdict as of its own day, every earlier row). `pv_upper_daylight_ratio` is that window's daylight-only ratio, without the guard, so it compares with earlier rows.
    - `pv_upper_night_kwh` is its night residual, kWh a night; below 0 the plant drew more at night than the night terms explain. `pv_night_basis` is each field slot's night terms, `1:N,2:N,3:C`: N refitted on the panel's own nights, C the Core fit's. `pv_upper_unguarded_ratio` is the window's ratio without the guard.
    - `pv_upper_scale` is each field slot's nights' scale ŝ to 4 decimals where its guard is on, `-` where it is off: `1:1.0269,2:1.0450,3:-`.
  - **The line, since v1.212.0:** Since v1.212.0, NULL where `pv_upper_ratio` is and on every earlier row: `pv_upper_line` (the line that window was refused above: 1.05, or in a low-solar week the higher line the allowance sets, chapter 15 part 5) and `pv_upper_estimate_kwh` (the window's estimate, the denominator of the ratio and of that line).
  - **Outcome column and set-aside:** Outcome column `actual_pv_basis`: the per-slot sources a panel row's PV actual was integrated from. Idempotent `ALTER`s; `CURRENT_ALGO_VERSION` stays 3. On a `panel` or `mixed` row `pv_model_sns` holds slot keys, and `pvVerdictSetAside` sets the PV verdict aside before any other rule (the row is kept apart from the readiness gate: chapter 15 part 2, "The write-readiness gate").
- **EXPECTED BUY (v1.187.22).** `expected_buy_kwh` and `expected_start_soc_pct` (plan columns, `expectedBuyLedgerColumns`) record the plan's expected buy and expected SoC at the window open (§5 "Expected buy"), beside `buy_kwh`, which keeps the worst case.
  - **SoC at the open:** `window_open_soc_pct` (outcome) is the pool SoC measured as the window opened — the median `backup_pct` over the 15 min before the open (`measuredWindowOpenSocPct`), NULL when nothing covers it.
  - **Notes that grade them:** `score_notes` gains a clause grading them (`expectedBuyScoreNote`): the expected buy against `delivered_kwh` on an actuated night, and the expected window-open SoC against the measured one, with the islanded sizing start (`soc_at_window_start_pct`) beside it. Notes only: `buy_err_kwh`, the de-bias learner and the readiness gate do not read them. NULL on rows written before v1.187.22.
- **DELIVERED ENERGY (v1.187.3).** On an actuated night `delivered_kwh` is the energy into the home Cores over the hold span (§7 "Delivered energy"), and `delivered_basis` records the method: `source-charge` (`DELIVERED_BASIS`), written exactly when `delivered_kwh` is a number. A NULL `delivered_kwh` has a NULL basis and a `Delivered:` clause in `score_notes` naming why.
  - **Rows before v1.187.3**
    - **Rows captured before v1.187.3 carry `delivered_basis` NULL beside a number and are kept as recorded:** their `delivered_kwh` is window grid import minus the concurrent house load, which assumed the house ran on the grid for the whole hold and under-counts every night the SHP2 carried the house from the pack inside it (2026-09-30: 4.71 kWh against ~20.3 kWh into the Cores).
    - The buy de-bias learner reads only the current basis (§15.12 "Announced-buy de-bias").
- **THE CHARGE CYCLE.** The row stays keyed by `plan_date` and its plan columns hold the cost leg (chapter 15 part 2, "The charge cycle record").
  - **Window kind and backup leg:** `window_kind` (plan) is the cost leg's window, `overnight` on every row unless `ARB_COST_WINDOW` is `super_off_peak` (part 6), and NULL on rows written before the cycle record. A mid-day cycle's overnight backup leg has its own columns: `backup_window_start_ms` / `_end_ms`, `backup_setpoint_pct`, `backup_expected_buy_kwh`, `backup_arm_disposition`, `backup_actuated`, `backup_applied_at_ms`, `backup_reverted_at_ms`, `backup_delivered_kwh`, `backup_cushion_trough_soc_pct` and `backup_cushion_line_soc_pct`.
  - **Refresh and mid-day columns:** The morning refresh of a mid-day leg has `refreshed_at_ms`, `refreshed_buy_kwh`, `refreshed_level_pct`, `refreshed_reserve_pct`, `refresh_disposition` and `refresh_weather_age_s` (the plan columns and `issued_at_ms` stay frozen at the evening's). `next_recharge_ms` is the next chargeable open after a mid-day window, where the row's post span ends (section 7). `chg_max_soc_pct` and `pack_accept_kw`, the mid-day sizing inputs, have no writer.
  - **An armed daytime charge:** An evening that arms the daytime charge (v1.228.0, part 6) arms no backup leg and no refresh with it: besides `next_recharge_ms` its row fills, of the backup's columns, the window, the trough, the line and `backup_arm_disposition` ("not needed: …"), and with `ARB_OUTAGE_CUSHION_HOURS` at `0` (v1.229.0) the disposition alone ("not asked: …").
  - **Stamps as they happen:** The cost leg's force-charge is stamped as it happens — `force_charge_on_at_ms` with `force_charge_mode` (`cost` or `line`, the mode it was switched ON in), `force_charge_off_at_ms` with `force_charge_off_reason`, `force_charge_off_verified_at_ms`, the six columns of the ON's fate (the next item) and the three columns of its re-issues (the item after) — and so is the first page of an unconfirmed restore, `revert_deadline_paged_at_ms`.
  - **The shared list, NULL columns:** One list (`CHARGE_CYCLE_LEDGER_SCHEMA`) feeds both the column allowlist and the column-add pass, so no column can be added and then dropped from every write. Columns of a leg or step that did not happen read NULL.
- **THE FORCE-CHARGE ON'S FATE (v1.209.0).** Six columns beside `force_charge_mode`, in the same list, record whether the cost leg's force-charge ON took, as the night's record knew it.
  - **What a column holds:** Each holds one field of the record (`forceChargeOnFateColumns`, the one derivation every stamp uses). None holds a verdict: the verdict is read from them ("The fate of the force-charge ON" at the end of this section, with when each column is stamped). A slot column holds slot numbers only, each once, ascending and joined by commas with no spaces (`1,2,3`); with no slot it is NULL, never an empty string.
  - **Rows from older releases**
    - All six are NULL on a row whose record held no force-charge ON, and on a row whose leg had its first OFF under a release older than the columns.
    - A leg switched ON under such a release and not yet switched OFF when the columns arrived is stamped from then on like any other (at its first OFF at the latest), so its row holds a fate although its ON is older than the columns.
  - `force_charge_on_failed_at_ms` (INTEGER, ms epoch) — when the ON was judged not applied on one slot or more (the record's `forceChargeOnFailedAtMs`). NULL: no such verdict was reached.
  - `force_charge_on_failed_slots` (TEXT) — the slots that verdict named (`forceChargeOnFailedSlots`), written only beside a failure time. NULL: no failure verdict.
    - **Slots excused or left out**
      - The ON's readback check (`verifyForceChargeOn`) excuses a slot whose Core reads at the panel's ceiling. A slot the ON went to that the pool alarm's verdict leaves out at the check is out of the pool for the check, whatever its Charge Now reads.
      - It was named since the ON, or named before it on a verdict the ON did not act on: older than 15 minutes, contested, or with a return dwell running. Reading OFF it is not judged a failure, and reading ON it does not show that the ON took.
      - Every other slot of the ON is in the pool for the check.
    - **A pool slot reading ON:** With a slot in the pool reading ON, the list holds the slots in the pool that read OFF under the ceiling and no excused slot, so a list shorter than `force_charge_on_slots` does not show that the other slots charged.
    - **No pool slot reading ON:** With no slot in the pool reading ON, the list also holds every slot of the ON that is out of the pool, reading ON or OFF. It then equals `force_charge_on_slots`, unless a slot in the pool was excused at the ceiling while another read OFF under it: that slot stays out of the list.
    - **Slots listed for the alarm:** The row does not mark which listed slots are listed for the alarm; the add-on log line of the failure and the ON-failure push name them.
  - `force_charge_on_left_out` (TEXT) — the connected slots the ON was not sent to because the pool alarm named their Core out of the panel's backup pool (`forceChargeLeftOutSlots`, set in the ON's write-ahead persist). NULL: no slot was left out of an ON that was sent, or no ON was sent.
    - **Every slot left out:** While every connected slot is left out no ON is sent at all (`decideForceCharge` declines the start, `noPoolSlots`), and a night on which that lasts holds NULL here and in the other five columns and reads `none`: the ledger keeps no trace that a start was declined for the alarm.
    - **Where the reason is given:** The add-on log says why, and on a night whose record carries a line ask so does the declined-start push, once the refusal has held 10 minutes.
  - `force_charge_on_retries` (INTEGER) — the re-issues at the 15-minute check the record counts (`forceChargeOnRetries`, at most one); the early re-issue is in its own columns (the next item). 0 is written at the ON, so a number is the mark that the fate was recorded. NULL: not recorded (no ON, or a row older than the columns), never "not confirmed".
  - `force_charge_on_slots` (TEXT) — the slots the ON was sent to (`forceChargeSlots`). NULL: no ON was recorded, or the record held no slot list.
  - `force_charge_on_verified_at_ms` (INTEGER, ms epoch) — when a readback showed the ON applied (`forceChargeOnVerifiedAtMs`): every slot it was sent to reading ON or excused, and at least one slot in the pool reading ON (a slot the check takes as out of the pool does not count, whatever it reads). NULL: no readback showed it.
- **WHICH SLOTS NEEDED A RE-ISSUE.** Three columns beside the fate, in the same list, record the ON's re-issues (chapter 15 part 2, "The ON's readback, and its two re-issues"), each one field of the record (`forceChargeOnReissueColumns`), written by the same stamps as the fate (below). Slot text as the fate's.
  - **NULL, and the total made:** All three are NULL on a row with no re-issue and on a row older than the columns, and `force_charge_on_retry_slots` is NULL beside a `force_charge_on_retries` of 1 on the row of an ON judged under an older release and switched OFF under this one; the re-issues made in all are `force_charge_on_retries`, plus one where `force_charge_on_early_retry_at_ms` is set (`forceChargeOnReissuesMade`).
  - `force_charge_on_early_retry_at_ms` (INTEGER, ms epoch) — when the early re-issue's writes finished (`forceChargeOnEarlyRetryAtMs`), about 6 to 9 minutes after the ON's. NULL: none was sent (no live readback in its window showed a slot of ours in the pool reading OFF under the ceiling, or its gates held it past the window), or one was rate-limited on every slot and handed back.
  - `force_charge_on_early_retry_slots` (TEXT) — the slots it went to (`forceChargeOnEarlyRetrySlots`), written only beside its time.
  - `force_charge_on_retry_slots` (TEXT) — the slots the re-issue at the 15-minute check went to (`forceChargeOnRetrySlots`). NULL: none was sent, or one was rate-limited on every slot and handed back. A slot in both lists still read OFF at the check after the early re-issue.
- **THE MID-DAY CYCLE IN SHADOW.** The row of an evening that arms no daytime charge itself (with `ARB_COST_WINDOW` unset: of every evening) also records what the mid-day cycle would have done (chapter 15 part 6, "The mid-day cycle in shadow"). It does so in its own columns, so no live column ever holds a shadow figure.
  - **The chooser and both legs:** The chooser has `shadow_cycle_why` (the chooser's reason; `midday` when both legs were sized) and `shadow_computed_at_ms`. The backup leg's `shadow_backup_window_start_ms` / `_end_ms`, `shadow_backup_arms`, `shadow_backup_setpoint_pct`, `shadow_backup_buy_kwh`, `shadow_backup_expected_buy_kwh` and its walk's `shadow_backup_cushion_trough_soc_pct` / `_line_soc_pct`. The cost leg's `shadow_cost_window_start_ms` / `_end_ms`, `shadow_cost_arms`, `shadow_cost_reserve_pct` (T_mid) with `shadow_cost_reserve_basis`, `shadow_cost_level_pct`, `shadow_cost_ceiling_soc_pct` (C_mid), `shadow_cost_buy_kwh`, `shadow_cost_expected_buy_kwh` and `shadow_cost_expected_start_soc_pct`.
  - **The arm disposition:** `shadow_arm_disposition` (why a leg would or would not arm, and "(on the panel-measured planning band as of `<E>`)" after a leg the panel-measured band sized, option B in a part of its own).
  - **The morning refresh**
    - The morning refresh's `shadow_refreshed_at_ms`, `shadow_refresh_disposition`, `shadow_refreshed_level_pct`, `shadow_refreshed_reserve_pct`, `shadow_refreshed_buy_kwh` and `shadow_refreshed_expected_buy_kwh`, and how old the weather it was sized on was, `shadow_refresh_weather_age_s`. Not every row's four refreshed figures (level, reserve, worst-case and expected buy) are a re-plan's, so they are read with `shadow_refresh_disposition`.
    - A `stood` row carries the evening's figures (no refresh finished in time, or the re-plan had no inputs or an incomplete basis).
    - A `capped` row carries the announced level, reserve and worst case, with the expected buy NULL (the re-plan asked for more than was announced, and was sized on values that are not written).
    - A `not-armed` row (since v1.205.1) carries the evening's figures of a cycle that was not armed (nothing was re-sized, and no charge or refresh followed). A `not-comparable` row leaves all four NULL. No scorer reads these columns (the de-bias learner reads the live `refreshed_buy_kwh` only).
  - **Window PV and load**
    - `shadow_window_pv_p50_kwh` / `shadow_window_load_p50_kwh` are the PV and house load the mid-day leg was planned on over its window. The row's capture measures the same window into `shadow_window_pv_kwh` / `shadow_window_load_kwh` (`shadowWindowActuals`).
    - Those are the home Cores' PV and the panel's load, each at least 90% covered, else NULL; and NULL for a side held an hour or more of the window, "Held telemetry" below.
    - On a row planned on the panel basis whose cost leg the panel-measured band of the row's own evening sized, the PV is the panel's own per-slot reading over the window. That reading is admitted by the 7-day energy balance as the row's own PV actual is, also below.
    - The figures are forecast skill for the hours a mid-day charge would run in, not a validation of the sizing model.
  - **Held import and option B**
    - Since v1.192.0 the row also records what each leg's hold sends to the grid (chapter 15 part 6, "What a held reserve sends to the grid"). The columns are `shadow_backup_held_import_kwh` / `shadow_backup_held_net_usd` and `shadow_cost_held_import_kwh` / `shadow_cost_held_net_usd`.
    - They hold the house energy, kWh, and what it adds to the bill against buying it back in the mid-day window, $, negative when it saves. The row also records the backup sized on option B beside option A, never armed. Its columns are `shadow_backup_b_setpoint_pct`, `shadow_backup_b_expected_buy_kwh`, `shadow_backup_b_held_import_kwh` and `shadow_backup_b_held_net_usd`.
    - One list (`MIDDAY_SHADOW_LEDGER_SCHEMA`) feeds the allowlist and the column-add pass.
- **SCORE** (NULL until scored): `pv_err_frac`, `pv_in_band`, `load_err_frac`, `load_in_band`, `buy_err_kwh` (signed, + = over-bought), `soc_min_err_pct`.
- **DISPOSITION** (v1.132.0, both NULL on rows written before it):
  - `arm_disposition` — why an armed night never became an actuation. `actuated` alone is over-loaded: `NULL` covers at least five dispositions (superseded by a later plan, held below the minimum buy, no window resolved, advisory mode, apply guards refused). The 2026-08-29 row sat at `actuated=NULL` with `buy_kwh=36` and read like a failed 36 kWh buy when it was a routine Sat/Sun shared-window supersede — a log line recorded it, the ledger did not.
  - `cost_ceiling_basis` — `'pv-headroom' | 'max-soc' | NULL`. **The field that makes cost mode auditable.** `objective` only records which mode was *configured* plus buy/no-buy; `costModeTargetKwh` floors at the resilience answer and raises only under a strict inequality, so a row labelled `cost_arbitrage` can carry **zero** cost-mode contribution. This value was computed and thrown away, which is why "is cost mode actually doing anything" could not be answered from the ledger.
- **THE CEILING'S TERMS, AND THE PANEL'S READING (v1.174.0).** `cost_ceiling_soc_pct` is the cost ceiling itself (% of pool), `cost_surplus_basis` the solar surplus it left room for (`p50`, the `p90` standing in for it, `p10` before a long gap, or `none`) and `cost_long_gap` whether the long-gap rule applied (1 / 0); all three are NULL in resilience mode. `panel_sample_age_s` is how old the panel's reading was when the plan was made (seconds).

**Cost columns (v1.187.0).** `realized_cost_cents` is **written**: metered `grid_home_w` import (positive-clamped, gaps over 1 h skipped — the kWh columns' rules) priced interval by interval at `rateAt(tariffModelFromEnv(), t).centsPerKwh` (the plan in effect; `pricedImport`).

- **The span it covers:** It covers the night's scored span — from the window open (or the reserve write, when a pre-v1.187.0 schedule applied it earlier) to window close + 16 h (on a two-leg row, to the end of its post span). That is the overnight buy, the day's off-peak import and the governed on-peak (`realizedCostOutcome`, assembled by `assembleNightLedgerColumns`). Energy only (no basic-service charge).
- **NULL, and the rates used**
  - NULL on unconfirmed rates or any interval without a rate, under 90% `grid_home_w` coverage of the span, or a row superseded for its window (the later row carries it); **a `Cost:` clause in `score_notes` always says which** — the priced total, `rates unconfirmed`, `no <season> rate configured for <period>`, `coverage N% < 90%`, or `carried by the <date> plan`.
  - Rates are those configured at capture time; the plan-time rates stay in `tariff_snapshot`.

> **The column is not summable to a bill.** Row spans do not tile time: on a weekday 21:00–23:00 falls in no row (one row ends at close + 16 h = 21:00, the next opens at 23:00), and a Friday row (window Fri 23:00 → Sat 00:00) ends Saturday 16:00, so Saturday 16:00 → Monday 00:00 falls in none. Spans also differ in length (17 h on a Friday row, 21 h on a Monday-window row). A month's sum misses ~2 h every weekday and ~32 h every weekend; the daily grid cost is the HA **Grid Cost Today** sensor.
>
> **A missing season rate nulls whole rows.** `pricedImport` never half-prices a span, and `TARIFF_APS_SUPEROFFPEAK_WINTER_CENTS` defaults to `""`: on a confirmed table without it, every row whose span holds a winter weekday 10:00–15:00 records NULL from October — the first winter usage month, v1.187.10 (the note names the period). The boot logs such gaps once (`unpricedTariffPeriods`: every period, per season it applies in, with no rate on a confirmed table).

Several declared columns are *never written* and read NULL by design: `actual_grid_to_battery_kwh`, `outage_during_day`, `demand_charge_savings_cents` (APS R-EV has no demand charge), and the counterfactual columns `counterfactual_cost_cents`, `realized_savings_cents` and `would_have_peak_imported`.

- **Backup-leg columns:** Nor do `chg_max_soc_pct`, `pack_accept_kw`, `backup_setpoint_pct`, `backup_expected_buy_kwh` and `backup_delivered_kwh` have a writer: they are declared for a mid-day cycle with a backup leg, which nothing arms.
- **The counterfactual columns**
  - The reasons first given for the counterfactuals (no actuated nights, rates unconfirmed) no longer hold. The one that remains is that each needs the no-buy trajectory, and the recorded one does not supply it.
  - Shifting the measured trajectory down by the delivered energy assumes the panel would have discharged the same way from a lower pool, and the SHP2 does not. After it stops at its reserve it resumes discharging only ~20 points above it (2026-09-13/14/27/28).
  - So a lower pool can sit idle and buy grid through hours the measured night discharged. A modelled no-buy day would be an estimate in columns the gate and the owner read as measurements.
- **Grid cost of a day:** The grid cost of every day, in dollars, is the HA **Grid Cost Today** sensor (chapter 7 §4, `computeTariffReport`).

**★ Never pruned.** The table is created alongside `lifetime_totals` and is never referenced by the hourly `samples` prune — the multi-month verification record the write-readiness gate reduces over **must survive the samples retention** (design §0.1, binding; 30 days by default, `RECORDER_RETENTION_DAYS` since v1.51.0). The companion `night_charge_calibration` singleton (`id=1 CHECK`; seasonal cushion learner / buy de-bias / EV-tail inflation state, design §3.4) has schema and read/write API but **no live producer or consumer yet** — the learner is a later increment.

**Write path.** `nightUpsert` builds a dynamic `INSERT … ON CONFLICT(plan_date) DO UPDATE` where column names come *only* from a frozen whitelist (`NIGHT_LEDGER_COLUMNS`), never caller keys — that is what makes the interpolation injection-safe.

- **Partial rows and nulls:** Only columns present and not `undefined` are written, so a partial outcome merge preserves every frozen plan column; prepared statements are cached per column-shape; JS booleans are coerced to INTEGER 0/1 (`node:sqlite` rejects a boolean bind). `recordNightPlanRow` (`index.ts`) coerces nullable plan numerics to 0 for the non-null plan columns (`target_soc_pct`, `buy_kwh`, `required_extra_kwh`) but *omits* `min_proj_soc_pct` when null so the sentinel survives.
- **The night_charge serial:** The synthetic SN `night_charge` is reserved for optional disposable chart-overlay samples (subject to the configured samples retention) and joins the restart-gap exclusion list (like `weather`/`forecast`) so off-cadence wall-clock rows can never mask a real telemetry stall; the durable ledger itself never rides the `samples` table.

#### The fate of the force-charge ON (`forceChargeOnFateColumns`, `forceChargeOnFateOf`)

Before the six columns of the ON's fate (listed above, under "THE FORCE-CHARGE ON'S FATE") the row recorded only that an ON was sent (`force_charge_on_at_ms`), so a night whose ON never took read as a night that force-charged.

**When the columns are stamped.** The force-charge tick, and for a trailing leg's first OFF the trailing-leg tick (`runTrailingLegTick`), write them to the leg's row in a write of their own (`stampForceChargeOnFate`, `index.ts`), at six kinds of moment:

- **The ON.** After the switch-on writes and the row's own ON stamp: all six, NULLs written. A fresh ON has a fresh fate: the slots it was sent to, the slots left out, a re-issue count of 0, and NULL for each verdict not yet reached. The write is separate from the ON stamp, so a failed write of the fate cannot take `force_charge_on_at_ms` with it.
- **The verify** (`onVerified`), directly after the record takes the verification time.
- **The early re-issue** (`onEarlyRetry`), once its writes are back and one whose every write came back rate-limited has been handed back (its time and slots are then NULL, so not written).
- **The re-issue at the 15-minute check** (`onRetry`), once its writes are back and a re-issue whose every write came back rate-limited has been handed back: the count is the record's own figure as it then stands, never an increment.
- **The failure verdict** (`onFailed`), directly after the record takes the failure time and its slots, and before the push is sent.
- **The leg's first OFF**, on the active leg and on a trailing leg: the whole fate again. After the OFF the ON is not judged again, so this is the last stamp the leg gets.
  - **The stamp for other legs:** It is made from the tick's own copy of the leg when the record has moved on to another leg; any other stamp is skipped then, so that another leg's fate never reaches this row. A leg switched ON under a release older than the columns, with no verify, re-issue or failure verdict since, gets its only fate stamp here.
  - **When it is made:** The stamp is made once, after the OFF's switch-off writes, beside the row's own OFF stamp (`force_charge_off_at_ms` and its reason). The record takes the OFF before those writes, so after a restart during them no later tick makes either stamp: a fate stamp that was lost before then stays lost, and the leg just described gets none.

Every stamp after the ON's leaves out each column that is NULL in the record, so it never erases a value the row holds; a column it writes takes the record's value. A record with no ON stamps nothing. The plan row's write (`recordNightPlanRow`) does not list the six fate columns or the three re-issue columns, so a re-issued plan leaves them as they are.

Every one of these stamps also writes `force_charge_on_at_ms` and `force_charge_mode` again from the record (`forceChargeOnStampColumns`; the mode only when it is `cost` or `line`).

- **Why they are written again**
  - The ON is on the record before the switch-on writes are sent, and the row's own ON stamp follows them (up to three awaited cloud writes). A restart between the two leaves a record with an ON and a row with none.
  - Before these stamps nothing wrote the row's ON time again, and the readiness gate, `forceChargeStateAt` and the mid-day hour mask found no ON on such a row. The values are the record's own, so on a row that already holds them the write changes nothing.
- **Known limit**
  - Known limit: the record takes the ON before the first switch-on write goes out, and the time restored is the record's.
  - After a restart before any of those writes the record holds an ON that no command carried, and the next fate stamp writes its time to the row all the same, with the record's slot lists: `force_charge_on_slots` then lists slots no command went to, and `force_charge_on_left_out` the slots that ON left out.
- **Re-issues after such a restart**
  - The readback check re-issues that ON up to twice: early, 6 to 9 minutes after the record's ON time, and at the 15-minute check at the earliest. Where it sends neither, no ON command went out that night and the row holds an ON time and a slot list.
  - It sends neither inside the last 20 minutes before the close, or before the on-peak guard where that is sooner, nor with no live panel readback.
  - It sends neither while the grid is not read as present or the host's vitals are critical, or while the add-on's writes to the panel are blocked. It sends neither with every slot of the ON out of the pool for the check, or with an OFF falling due first.

**The verdict a row gives** (`forceChargeOnFateOf`). The ledger stores no verdict. It is read from four columns, and the first rule that matches decides. The function has no caller in the add-on's server or web code: no route, entity, card or push serves a row's verdict, and the raw columns and the query below are the only way to read one from the ledger. The status route's `actuation.forceChargeOnVerify` (`verified`, `failed` or `unverified`) is read from the night's live record, not from a row, and the ON-failure push and the morning summary state what that record held.

1. `none` — `force_charge_on_retries` and `force_charge_on_at_ms` are both NULL. The row records no ON. Either none was sent, whatever the cause (a night whose start was declined to the end for the pool alarm, `noPoolSlots`, reads `none` like a night that needed no force-charge); or one was sent and the row never took it: a row written before v1.189.0, which kept no force-charge stamp (a night of v1.165.0 to v1.188.1 that force-charged reads `none` too), or a later row with no fate stamp whose own ON stamp was lost to a restart.
2. `notRecorded` — `force_charge_on_retries` is NULL beside an ON time. An ON was sent and its fate was never stamped: a row older than the columns, or one whose every fate stamp was lost. It does not mean "not confirmed".
3. `verified` — `force_charge_on_verified_at_ms` is set. A readback showed every slot of the ON reading ON or excused, with at least one slot in the pool reading ON. It wins over a failure time, and the row keeps both times.
   - **How both times come about**
     - A row with both came about in one of three ways, alone or together: the ON applied after the failure warning.
     - A slot the failure named was excused afterwards (the pool alarm's verdict left it out, or its Core read at the panel's ceiling) while a slot in the pool read ON.
     - Or a slot the failure named because it read ON while the alarm's verdict left it out still read ON on a later tick on which the verdict no longer left it out.
     - The alarm had then cleared or no longer named it, or its verdict was older than 15 minutes, contested, with a return dwell running, or unread. Every other slot of the ON read ON or was excused.
   - **The second and third way:** In the second the row does not show that the excused slot charged. In the third nothing applied late and no slot was excused: the reading the failure named verifies the ON, and the row does not show that the slot's Core is back in the pool.
4. `failed` — `force_charge_on_failed_at_ms` is set. The ON was judged not applied on one slot or more (`force_charge_on_failed_slots`), and no later readback met the rule for `verified`.
   - **Every slot out:** With every slot of the ON out of the pool there is no slot a re-issue may go to: the verdict comes on the first tick with a live panel readback once 15 minutes have passed since the ON's writes (or the check's re-issue's; the early re-issue moves neither), names every slot, and sends no re-issue.
   - **The re-issue columns then:** `force_charge_on_retries` is then 0, or 1 where a re-issue at the check went out before the slots were named out, and `force_charge_on_early_retry_at_ms` NULL, or set where an early one went out before then.
5. `unconfirmed` — neither time is set. The record held an ON and neither verdict has been reached: the row was read before either, or the OFF came first.

A row that holds a re-issue count and no ON time is judged by rules 3 to 5, not as `none`: a fate is stamped only from a record that holds an ON. Every fate stamp writes the ON time in the same write, so the stamps themselves leave no row in that state. The query below returns the same verdict per night, with its tests in the function's order (SQLite; `force_charge_on_fate` is the query's own result column, not a ledger column):

```sql
SELECT plan_date,
       CASE
         WHEN force_charge_on_retries IS NULL AND force_charge_on_at_ms IS NULL THEN 'none'
         WHEN force_charge_on_retries IS NULL THEN 'notRecorded'
         WHEN force_charge_on_verified_at_ms IS NOT NULL THEN 'verified'
         WHEN force_charge_on_failed_at_ms IS NOT NULL THEN 'failed'
         ELSE 'unconfirmed'
       END AS force_charge_on_fate
  FROM night_charge_ledger
 ORDER BY plan_date;
```

**What the verdict covers, and what does not read it.** `verified` states what a readback showed and no more: each slot the ON was sent to read ON or was excused, and at least one slot in the pool read ON.

- **In or out of the pool:** In the pool is the check's own test: a slot is out of it only while the alarm's verdict leaves it out on that tick. A slot the alarm names on a verdict older than 15 minutes, contested or with a return dwell running is not left out, and its reading ON verifies the ON like any other slot's.
- **Slots excused:** A slot excused at the panel's ceiling, or because the pool alarm's verdict left it out at the check (named since the ON, or named before it on a verdict the ON did not act on), is inside a verified verdict, and which slots were excused is in the add-on log line only.
- **Left out at the ON**
  - `force_charge_on_left_out` holds the slots left out at the ON. Such a slot gets no ON later that night, whatever the alarm does: the ON is sent once, and its re-issues and a line night's re-ONs go only to the slots of `force_charge_on_slots` (while the record keeps its slot list).
  - The morning summary names the slots left out at the ON only where it gives a close account (`costNightAccount`: an overnight leg with no line ask, not ended by a cancel or a grid loss); the summary of a night ended by either, a line night's and a mid-day leg's name none.
- **Excused only at the check:** A slot excused only at the check is in no column, unless a failure with no slot in the pool reading ON names it in `force_charge_on_failed_slots`.
- **A failure on some slots**
  - In a failure on some slots (a slot in the pool reads ON, another reads OFF under the ceiling) a slot out of the pool for the check is named by nothing the force-charge writes: it is not in `force_charge_on_failed_slots`, and the failure's log lines and push name only listed slots.
  - Nothing names it afterwards unless a later readback verifies the ON while the verdict still leaves it out; that log line names it.

The six fate columns and the three re-issue columns cover the first ON and its two re-issues.

- **In no column:** A line night's re-ONs after the panel's own stop, and their readback checks (`lineReOnDue`, `lineReOnCheckDue`), are in no ledger column. Neither is the count the charge rate was timed with, nor the count of slots taken out of it (`forceChargePoolSlots`: `rateCount`, `outCount`); the night's record has no field for them either.
- **Counted out, still sent ON:** A slot counted out of the rate and still sent ON (not named, or named on a verdict the ON did not act on) is therefore named nowhere: the add-on log's lines give the Cores counted, of the Cores connected, with no slot number.
- **Every slot left out:** And a start declined because every connected slot was left out (`noPoolSlots`) leaves none on the row: the six fate columns and the three re-issue columns are NULL and the verdict is `none`.

No reader of the ledger decides on the six fate columns or the three re-issue columns.

- **What the readers use:** The readiness gate (`computeNightChargeReadiness`: its `armedNeverRanUnder` and `lineWriteNeverHeld` rules), `forceChargeStateAt` (the add-on's force-charge in a given hour, stated when a night reading refuses the panel's solar readings) and the mid-day hour mask (`middayChargeHourEpochs`) read `force_charge_on_at_ms` alone: an ON on the record.
- **Known limit:** Known limit: a night whose ON never took reads to each of them as a night whose force-charge was on. `forceChargeStateAt` answers `on` for its hours from the ON to the OFF (to the window close where the row holds no OFF), and `armedNeverRanUnder` does not count it as never switched on.
- **Restart before the ON commands:** Since every fate stamp writes the ON time again from the record, the same holds for a night on which the add-on restarted before any ON command went out and none followed. Before, that row held no ON time.

**Which re-issue a slot took.** The query below lists, per night with a re-issue, the slots the ON went to and the slots each re-issue went to, with a reading of the early one (SQLite; `early_reading` is the query's own result column).

- **Took the early re-issue:** `took the early re-issue` is read only where the ON was verified before the 15-minute check (`force_charge_on_verified_at_ms` under `force_charge_on_at_ms` + 15 minutes: the record takes the ON before its writes, and the check is timed from their end) and no failure time is set. A slot whose readback only lagged reads the same, so a count of those nights bounds the slots the early re-issue recovered from above.
- **Needed both:** `needed both` is a night whose check re-issued after the early re-issue: whether that re-issue then took (a verified time after it and no failure time) is how the spacing of the two is judged.

```sql
SELECT plan_date, force_charge_on_slots,
       force_charge_on_early_retry_slots, force_charge_on_retry_slots,
       CASE
         WHEN force_charge_on_early_retry_at_ms IS NULL THEN NULL
         WHEN force_charge_on_failed_at_ms IS NULL
          AND force_charge_on_verified_at_ms < force_charge_on_at_ms + 900000 THEN 'took the early re-issue'
         WHEN force_charge_on_retry_slots IS NOT NULL THEN 'needed both'
         ELSE 'not shown'
       END AS early_reading
  FROM night_charge_ledger
 WHERE force_charge_on_early_retry_at_ms IS NOT NULL OR force_charge_on_retry_slots IS NOT NULL
 ORDER BY plan_date;
```

**Where the columns are served.** The status route's `recentOutcomes` (`GET /api/night-charge/status`, the ledger rows of the last 7 days, read whole) and the database copy (`POST /api/db-export`, chapter 12) carry the six fate columns and the three re-issue columns with no change to either: the route serves whole rows, and the copy is the whole database.

- **How current the route is:** The route's rows are a mirror refreshed on timers, not by a stamp, so a stamp shows there only from the next refresh ([part 4](15-4-night-charge-surfaces-and-de-bias.md)).
- **No authentication:** The route needs no authentication, and a slot column holds slot numbers and nothing else (`slotColumnText` checks each value again as it is written).

---

### 7. Completion-gated outcome scoring

#### The night clock (`nightWindowBounds`, `nightChargeAdvisor.ts:3659`)

The single source of truth for a plan date's spans, in site-time arithmetic from the plan date's site midnight (pure, null on a malformed date): with the APS R-EV preset, plan for day `D` covers charge window `[D 23:00, D+1 05:00)`. The plan-trajectory score span runs `[D+1 05:00, D+1 21:00)`.

- **When a night is complete:** The night is **complete** — and may be outcome-captured — only at/after `D+1 21:00` (`completeMs`, = day-start + 45 h). Another plan's night is its schedule's fallback night (section 2).
- **Rows with a stored window:** `nightSpansForRow` (`index.ts`) prefers the row's **own stored window** when present: the score span then runs **16 h past the real window close** (`window_end_ms + 16 h` — the same close+16 h shape as the canonical 05:00→21:00), which is what pairs a weekend plan's actuals to its Monday-morning window instead of the canonical night.
- **Rows without one:** Rows without a stored window (`pre-v1.39.0`) are marked `windowKnown=false` and captured honestly as `scored=0` — actuals cannot be paired to the plan's real window, and a fabricated cross-span comparison must never enter the gate's evidence.

**★ The completion gate** (v1.39.0): a night may be captured only once `nowMs ≥ completeMs`. The pre-fix midnight tick captured yesterday's row while its charge window was still *open* — window coverage ~25% ⇒ `scored=0`, inverted SoC query ⇒ null actuals — and the idempotence latch then froze those truncated actuals into the never-pruned ledger forever, so the readiness gate could never accumulate a single scored night.

**★ …and the forecast span** (v1.187.10): the sweep captures a row only once `nowMs ≥ ledgerCaptureDueMs(completeMs, issued_at_ms)` = `max(completeMs, issued_at_ms + FORECAST_SPAN_MS)` (24 h; `ledgerRowsDueForCapture`, nightLedgerScoring.ts).

- **The short capture:** The PV/load actuals are integrated over `[issued_at_ms, +24 h]` clipped to the capture instant (`forecastActualsSpan`), so a capture before issue + 24 h froze a short actual against a 24 h forecast. On a weekday the gap was 0.1–0.5 h (completion ~21:00, issue ~21:30); a Friday 1 h window closes Saturday 00:00 and completes Saturday 16:00, ~5.4 h short.
- **The 2026-10-02 row**
  - The 2026-10-02 row was captured at 16:08:08 on 18.6 h of load: 39.62 kWh against an 81.8 kWh forecast, `load_err_frac` −0.52, `buy_err_kwh` +51.09 kWh — a positive skew of ~10–12 kWh on every such Friday row, the direction that masks a real under-buy from the HARD criterion, and an inflated \|`load_err_frac`\| in the load-band calibration.
  - `completeMs` itself is unchanged (the premature-capture repair below resets any row captured before it, across a 60-day sweep that can reach past the samples retention).
- **When rows capture now:** Consequences: a weekday row now captures at the first sweep after issue + 24 h (~21:30–22:00), usually the 30-min tick after that evening's job, so the evening plan's ledger-derived calibrations and the evening notification's readiness see the previous night one sweep later; the tick that captures it also recomputes the readiness the apply moment reads (the window opens at 23:00 or later). A Friday row captures Saturday ~21:30–22:00.
- **Known limit:** Known limit: the P50 sums the forecast's 24 hourly slots from the next whole hour after issue, so the actual span leads the forecast span by up to 1 h; the lengths are equal.

#### A two-leg row (`cycleLedgerSpans`)

A row whose cost leg is a mid-day window (`window_kind` `super_off_peak`, none while `ARB_COST_WINDOW` is unset) scores three spans, whether or not its backup armed.

- **The three spans**
  - The spans are the backup span from its overnight open to the mid-day open, the window, and the post span from the close to the next chargeable open (`next_recharge_ms`). The post span is at most 16 hours — 15:00 to 23:00 on a weekday.
  - The rows then tile end to end, so the 05:00–10:00 low falls inside one; a plain close + 16 hours would end at 07:00, inside the next row's backup span.
  - A row with no backup window (`ARB_OUTAGE_CUSHION_HOURS` at `0`, v1.229.0) has no backup span, and its trough is the post span's alone.
- **The realized trough** (`actual_min_soc_pct`, `cushion_breached`) is the lowest over the backup and post spans (`minOverSpans`, the median-of-3 filter per span), so a 07:00 breach on an actuated cycle is a strike, armed backup or not — the gate keeps its rule.
- **On-peak and superseded rows:** The on-peak attribution counts both cheap periods for such a row (`ledgerCheapPeriodIds`), and a later row whose backup window is this row's window supersedes it (`supersedingPlanDate`: Sunday's mid-day cycle holds Monday 00:00–05:00 as its backup).
- **Completion and readiness:** The row completes once its post span and its governed on-peak have closed: a weekday row captures at 23:00 the next day, so readiness lags one evening. The readiness gate keeps every criterion pooled and publishes the graduation count per window kind (`actuatedNightsOvernight`, `actuatedNightsMidday`).

#### The backfill sweep (`scoreCompletedNights`, `index.ts:4233`)

Runs on the 30-min tick, the evening job, and the boot warm-up. Sweeps the last **60 days** of ledger rows (not exactly-yesterday — the old scorer orphaned any night left uncaptured across SHP2-wedge/downtime days forever, an uncounted MNAR exclusion), skipping rows already captured (`outcome_captured_at_ms != null` — idempotent) and rows still in flight. A night whose raw telemetry has aged past the configured samples retention (default 30 days) captures honestly as `scored=0` with null actuals — it does not stay uncaptured forever.

#### Measuring one night (`scoreNightRow`, `index.ts:4280`)

- **Grid import**: trapezoidal integration of SHP2 `grid_home_w` (positive-clamped, gaps > 1 h skipped; `integrateWh` / `coverageFrac`, nightLedgerScoring.ts) over the real charge window and — v1.187.0 — over the on-peak period the plan governs (`nightSpansForRow` → `ledgerSpansForWindow` → `governedOnPeakSpan`; §6 "ON-PEAK OUTCOME"; `nightOnPeakOutcome` writes the value, `onpeak_start_ms`/`_end_ms` and `onpeak_basis`, and appends an `On-peak:` clause to `score_notes`).
  - **On-peak span, superseded rows:** It was the plan day's own 16:00–19:00 until v1.187.0. A row superseded for its window (`supersedingPlanDate`: a later `plan_date` with the identical stored window) records no on-peak and no cost, and queries neither span.
  - **Completion, and zero samples:** The completion boundary is `max(window close + 16 h, governed on-peak end)` (`ledgerSpansForWindow`); under R-EV the governed on-peak (16:00–19:00 after a 05:00 close) always ends inside the 16 h span, so no capture moves. **Null-over-fabrication**: zero samples record NULL, never a "measured" 0 kWh.
- **The assembly is pure** (v1.187.0): the on-peak, realized-cost, delivered-energy and PV set-aside columns come from `assembleNightLedgerColumns`, which reads the house panel's series only through a `query(metric, start, end)` seam; `scoreNightRow` runs it against the recorder and writes the result (`ledgerScorerAssembly.test.ts` drives it with a stub).
- **Realized cost** (v1.187.0): `realized_cost_cents` — §6 "Cost columns".
  - **Delivered energy** on an actuated night integrates the span the write was actually held (`deliveredHoldSpan`), from the write (or the window open, whichever is earlier) to the restore's own time plus `HOLD_DEVICE_SETTLE_MS` (1 min).
  - The restore's time is `actuation_reverted_at_ms` (stamped by the actuator from v1.187.0), clamped to `[close, close + HOLD_TAIL_MAX_MS]`. The clamp is 30 min — past that the span would integrate the solar morning, where import − load turns negative.
  - **With no restore stamp:** With no stamp and a write before the window (the pre-v1.187.0 schedule), close + `LEGACY_REVERT_LAG_MS` (5 min) as before. With no stamp on the current schedule, close + `ACTUATOR_TICK_MS` + `HOLD_DEVICE_SETTLE_MS`.
  - **Why the settle is added:** A span ending exactly at the close dropped the restore's own tick (up to ~60 s) plus the device's stop — 0.1–0.5 kWh at 16–19 kW on a night still charging at the close, always toward under-delivery, in the column the buy de-bias calibrator trains on (the v1.115.0 defect class). A cancel or grid-loss abort keeps the window, as before.
- **What delivered energy measures** (v1.187.3, `deliveredIntoCores`): the energy into the home Cores — the charging part (> 0) of the house panel's source channels (`src{n}_w`, from `backupInfo.chWatt`; positive = the panel charging that Core, negative = the Core carrying the house), integrated over the hold span and summed.
  - **Channels of the hold**
    - **The channels come from the hold:** every source channel (`SOURCE_CHANNEL_SLOTS`, slots 1–3) with at least one recorded sample inside the hold, plus every slot the house panel reports connected at capture (`houseConnectedSlots` → `connectedSourceSlots`: connected and carrying a serial — the live rule of `panelRoster`, without its persisted `lastRoster` fallback).
    - Capture runs ~16 h after the close, so membership at that moment is not the night's: a Core unplugged or in service by then, or a `/quota/all` that came back without the `pd303_mc` sources subtree that minute, would otherwise drop a channel that charged all night (or every channel) from a column written once.
  - **Empty and dark slots:** The recorder writes `src{n}_w` for every `chWatt` entry whether or not the slot is connected, so an empty slot reads zeros and adds nothing, and the slot ↔ `chWatt` index mapping does not affect the total. A slot connected at capture whose channel recorded nothing over the hold is still read, as a dark channel, so the coverage gate below withholds the night.
  - **Before v1.187.3**
    - Until v1.187.3 the column was window grid import minus the concurrent house load (`actuatedDeliveredKwh`, removed), which assumed the house ran on the grid for the whole hold; when the SHP2 carries the house from the pack — above its reserve before a just-in-time force-charge, and after the force-charge's OFF — the subtraction removed load the grid never carried.
    - 2026-09-30: import 23.38 − load 18.67 = 4.71 kWh, against 20.34 kWh on the source channels (the Cores' own AC input 20.25, the pool 55→76%).
  - **Nights on grid or pack:** On nights the house rode the grid all window the two agree to within ~3% on 09-24 (23.64 vs 24.26 kWh) and 09-28 (46.26 vs 47.41) and ~10% on the small 09-29 night (7.23 vs 7.93). A channel carrying the house reads negative and adds nothing, so hours on the pack cost nothing and hours on the grid count only what reached the Cores.
  - **When it is NULL**
    - NULL, with a `Delivered:` clause in `score_notes`, when no channel recorded anything over the hold and no connected Core is known.
    - When any channel covers less than `LEDGER_SPAN_MIN_COVERAGE` (0.9) of the hold — the minimum over channels, as `actual_pv_kwh`'s per-core gate, since one dark channel in three averages to a healthy 0.67 while the total is a third short.
    - Or when the total exceeds the metered `grid_home_w` import over the hold (when that is itself ≥ 0.9 covered) by more than `DELIVERED_IMPORT_SLACK_FRAC` (5%) + `DELIVERED_IMPORT_SLACK_KWH` (0.5 kWh) — overnight the grid is the only source that can charge the Cores, so more than that is a channel read with the wrong sign or meaning.
    - `HOLD_TAIL_MAX_MS` is unchanged; the morning bias it was sized against was import − load's.
- **Coverage**: fraction of 5-min buckets in the window with ≥ 1 sample; `< 0.9` ⇒ `scored=0` ("MNAR-excluded").
- **PV/load actuals** are integrated over `[issued_at_ms, +24 h]` — the same horizon the frozen P50 forecast covered, so `pv_err_frac`/`load_err_frac` are like-for-like. Actual PV = Σ `pv_total` over the SHP2-connected home DPUs (the same basis the forecast is built from); actual load = SHP2 `panel_load`. v1.187.10: the span is whole at capture (the forecast-span gate above); before it a row captured earlier integrated only to the capture instant.
- **A panel row's PV actual** (v1.204.0, `panelRowPvActual`, `panelPvAdmission`) is, per slot of its `pv_basis_slots`, the panel's own reading (`src{n}_pv_w`) for a P slot and the slot's Core's `pv_total` for a C slot.
  - **Coverage and admission**
    - It is read over the same `[issued_at_ms, +24 h]`, each slot at the Cores' coverage minimum. It is withheld on held telemetry on a device it reads (a C slot's Core, or the panel where a P slot reads it; "Held telemetry" below).
    - A P slot's day reaches the column only if the 7-day energy balance admitted it, as of an evening after the span (the one predicate the planning fit, bias and skill read).
  - **Pending, then settled**
    - The span's last day is the day after the plan's evening, which no balance can judge before the next evening's report. That report is built after that day's daily total from the panel's own ledger comes in (06:35–09:00).
    - Until the main thread has read such a report (`panelAdmissionMem`, the newest read, never an earlier evening's), the row is captured at the usual time with its PV actual **pending**.
    - The cushion verdict and the strikes are then as usual, the PV-dependent columns empty, and the note marked "PV actual pending the energy balance". `repairPendingPanelPv` resets the row for re-capture once the report is in (inside the re-capture horizon).
    - Then the actual is written, or **withheld** with the slot-day the balance did not pass.
  - **The note's words**
    - The note names the sources and the evening the balance passed the span's days as of, with the plan's own stored ratio as of its evening.
    - It reads: "PV actual is the panel's own per-slot reading for slots 1, 2 and 3, on days the 7-day energy balance passed as of `<evening>` (the newest evening it had judged as of when the row was captured). The plan's own 7-day energy balance read `<R>` as of `<plan date>`, the evening it was made. The row is kept apart from the readiness gate's sizing figures."
  - **A report that never comes:** A pending row whose next report never comes (the mode set to advisory, which asks for none) keeps its note and an empty PV actual.
  - **The capture's log**
    - The capture's log states the same outcome, once, in the note's precedence (`panelPvActualLogLine`). It is a warning "actual_pv_kwh WITHHELD for `<plan date>` (actual_pv_basis `<slots>`) — `<reason>`" where the resolver, held telemetry (with the held devices it reads) or the energy balance withholds the actual.
    - It is an info line "actual_pv_kwh for `<plan date>` pending the 7-day energy balance (actual_pv_basis `<slots>`) — …" where the actual is pending. Nothing is logged where it is written.
    - The Cores' per-Core coverage warning ("actual_pv_kwh WITHHELD — worst per-core PV coverage …") and their held-telemetry line are not logged on such a row, since its figure is not the Cores' sum; on every other row both are logged as before.
- **Minimum SoC** over the score span passes through `medianFilter3` (3-sample median; endpoints pass through) *before* the min-scan: the documented SHP2 cloud-reconnect artifact emits a single transient `backupBatPercent=0` sample, and an unfiltered min-scan latches it — fabricating a realized need equal to the full floor+cushion and a false HARD under-buy in the gate's evidence. A genuine sustained low has agreeing neighbors and passes.
- **Realized-need buy** — what `buy_err_kwh` is scored against — is on the planner's own sizing basis since v1.105.0 (part 2, "HARD failures"), on actuated and advisory nights alike: `realizedNeedBuyKwh = buy_kwh + ((forecast PV − actual PV) + (actual load − forecast load))/legEff`, on the P50 forecast totals (`plannerSizingNeedBuyKwh`).
  - **When a row is scored:** `scored=1` requires: plan had a trajectory (`min_proj_soc_pct` non-null) ∧ it was not a cushion-only plan ∧ no held telemetry ∧ coverage ≥ 0.9 ∧ a min-SoC read exists ∧ both P50 totals and both measured totals exist. Neither the window's import nor the delivered charge is asked. Every other case records `scored=0` with an explicit `score_notes` reason.
- **The floor verdict is the plan trajectory, never baseline telemetry** (design §3.3): `plan_traj_floor_breached` = the plan's own sized trough below its own line — v1.186.0: `cushionTroughSocPct < cushionLineSocPct` (the trough that set `cushionShortfall`, and reserve floor + the cushion applied; `legacy-pct` keeps the whole-house `minProjSocPct` against floor + `cushionPct`; no recorded trough ⇒ null).
  - **Before v1.186.0, and telemetry:** Before v1.186.0 it compared the whole-house disclosure trough, which reads 0% on every cost-mode night, so the gate counted every such night as a strike; a pre-v1.186 row with `cushion_shortfall` 0 and no trough is set aside by `nightChargeGate`. In advisory phase raw min-SoC telemetry measures the un-actuated baseline, not the plan's line.
  - **The cushion_breached observation**
    - Raw telemetry feeds only `soc_min_err_pct` (plan minus actual) and the separate `cushion_breached` observation. v1.196.0 — `cushion_breached` is graded on the claim the plan made (`realizedCushionBreach`).
    - Where the cushion is an outage starting at the close (an overnight row whose `cushion_line_soc_pct` is not `reserve_floor_pct + cushion_pct`), it is the pool at the close (`window_close_soc_pct`) under the line, less 0.05 points.
    - Without that reading it is 0 when the lowest pool after the close holds the line, and NULL otherwise.
  - **Other rows**
    - Elsewhere it is, as before, the lowest pool over the scored span under `reserve_floor_pct + cushion_pct`, except on a night left without a charge for the next day's daytime one (v1.228.0).
    - There it is that lowest pool under the line the night's backup walk passed (`backup_cushion_line_soc_pct`), less the same 0.05 points. With the outage cushion at `0` hours there is no such line, and the rule before it stays. `score_notes` states the reading against the line.
    - Chapter 15 part 2 has the gate's rule.
  - **Bands and on-peak import:** `pv_in_band`/`load_in_band` check the actual against the frozen `[P10, P90]`; `onpeak_import_occurred` uses a 0.05 kWh threshold.

#### Premature-capture repair (`repairPrematureNightOutcomes`, `index.ts:5220`)

Once per boot, idempotent: any row whose `outcome_captured_at_ms` **precedes its own night's `completeMs`** (the pre-v1.39.0 mid-window defect) has its outcome/score columns reset to NULL (`scored=0`, explanatory `score_notes`) so the now-completion-gated sweep re-captures it with full-span actuals. Rows are corrected in place — never deleted.

#### Forecast-span repair (`repairShortForecastSpanOutcomes`, v1.187.10)

Once per boot, idempotent, before the warm sweep: `forecastSpanRepair` (nightLedgerScoring.ts) selects captured rows with a stored window whose capture preceded `issued_at_ms + 24 h` by at least `FORECAST_SPAN_REPAIR_MIN_SHORT_MS` (1 h) — Friday 1 h windows (~5.4 h short) and evening jobs delayed past ~22:00.
- **Inside the re-capture horizon** means `issued_at_ms` within `min(RECORDER_RETENTION_DAYS, 60) − 2` days (`forecastSpanRecaptureHorizonMs`).
  - **Length of the horizon:** That is 28 days at the default 30-day retention and 58 days with multi-year retention, so the row keeps its raw samples and stays inside the 60-day sweep.
  - **The reset:** Inside it the outcome columns are reset as the premature-capture repair resets them (`forecastSpanResetColumns`: capture stamp NULL, `scored=0`, a `reset —` note) and the sweep re-captures the row over the full span.
  - **What a re-capture scores:** A re-capture re-scores every outcome column on the current scorer — the delivered-energy basis, the governed on-peak, the PV coverage gate and the Cores connected at capture — like any late capture. One info line per row names the shortfall and the captured load and `buy_err_kwh`.
- **Not re-scorable on today's devices** (review, `forecastSpanRecapturable`) — a row inside the horizon is tagged like one past it when it has no `pv_model_sns` (planned before v1.187.0, or with no recorded model set: `pvVerdictSetAside` cannot see a roster change, and a re-capture sums actual PV over today's panel-connected Cores — before the 2026-08-20 roster change another Core held slot 3), or when it carries a `delivered_kwh` with no `delivered_basis` (captured before v1.187.3: the buy de-bias learner reads those as legacy and they are never rewritten). The live 2026-10-02 row carries both and is re-captured.
- **Past it** the row is kept as captured and `score_notes` gains a `Forecast span:` clause stating the hours covered and that the PV/load errors under-count (`forecastSpanTagNote`; the marker makes it idempotent). One summary line lists the tagged rows. The tag is not read by the readiness gate or the load-band calibration; such rows age out of the 120-day band window.
- **Not repaired:** weekday rows captured before v1.187.10, 0.1–0.5 h short, are kept as captured (a re-capture is spent only where the PV/load/buy columns are materially wrong).

#### Held telemetry (`heldLedgerVerdict`, v1.188.1)

A device whose readings were held — offline in the EcoFlow cloud with its last reading kept in the store, or a panel whose body the cloud replays — reports nothing fresh.

- **Before v1.188.1** the recorder restated such a reading every 5 minutes, and the per-Core PV coverage gate counted the restated rows as coverage. After the 2026-10-14 internet outage every Core was held for about 20 h.
- **The 10-14 row**
  - On that timeline the v1.188.0 scorer, capturing the 10-14 row after 10-15 21:30, finds each Core's span about 0.92 covered (only the two outage hours missing), which passes the gate. It integrates the held 0 W of PV over a day the pool charged to about 96 % on solar.
  - The result is `actual_pv_kwh` about 0, `pv_err_frac` about −1 and `pv_in_band` 0, which the readiness gate reads whether or not the row is scored. The row is left unscored only because about two of its six window hours have no grid reading (coverage about 66 %).
- **The 10-15 row**, its window covered by the fresh panel and its Cores still held, is scored on that PV.

The recorder no longer writes held readings and moves the ones it had written out of `samples` (architecture chapter, sections 4.3 and 4.4); each hold of an hour or more is in `held_spans`.

- **What a hold withholds:** The scorer reads the spans over the row's PV/load span (`[issued_at_ms, +24 h]`): a home Core held for `HELD_LEDGER_MIN_OVERLAP_MS` (1 h) or more of it leaves `actual_pv_kwh` NULL, the house panel held that long leaves `actual_load_kwh` NULL, and either one makes the row `scored=0` with a `not scored — telemetry held:` note naming the device and the hours.
- **Devices behind each figure**
  - Each figure is withheld only on the devices it reads (`ledgerPvHeldScope`, v1.210.2): the load is the panel's on every row, and a Cores-basis row's PV is every home Core's, but on a row planned on the panel basis the PV side is the Cores of its C slots alone, and the held panel withholds its PV too where a P slot reads it (`panelPvHeld`).
  - A home Core none of its slots reads withholds nothing on such a row: its figure, note and score are the ones it has with that Core dark. Where its slots do not resolve, the resolver withholds the figure anyway and the verdict is read over every home Core.
- **Held, dark or short**
  - A Core that is simply dark, with no reading in the store since the add-on started, never reaches the recorder's freshness gate and logs no held span: it is absent, not held, and only the coverage rules see it.
  - A Core whose cloud restates a stale reading, or one that reported and then went dark, is held. An hour is the trapezoid's own bridge: a shorter hold is integrated across, between two real readings; a longer one would be dropped and the total would under-count.
- **Order of the reasons**
  - The reason is stated before the coverage reasons. A row left unscored because its plan basis was incomplete keeps the basis reason first and, when its span holds such a hold, states the held verdict after it with the same marker (`basisIncompleteNote`).
  - Such a row keeps its window and model Cores, so its actuals are captured and the repair below reads it. Without the marker every sweep reset and re-captured it for the whole horizon.
- **After a boot:** Until the first scan for held rows has finished after a boot, the sweep captures nothing (the 30-min tick retries).

**A cushion-only row (v1.203.0)** is never scored, in any outcome, the Cores' actuals covered included. Its buy was sized on the outage cushion with no solar credited, so the planner-sizing metric (the buy against the solar and load forecast) has no solar forecast to grade.

- **The buy error and note**
  - A `buy_err_kwh` of plan + (0 − actual PV) ÷ 0.927 would read as a large over-buy. The branch (`cushionOnlyNote`) comes right after the incomplete-basis one and before the held, coverage and actuals branches.
  - It reads "not scored — a cushion-only plan (no solar basis: …): its buy was sized on the outage cushion at the window close with no solar credited, so the planner-sizing metric has no solar forecast to grade.".
  - The held verdict and its marker come after it where there is one. No realized need is computed, and `buy_err_kwh` stays NULL.
- **What it teaches:** It teaches nothing of the solar model (the band calibration reads recorded PV, never the ledger), the buy de-bias (it needs `scored = 1`), the under-buy pool or graduation (both `actuated && scored`). It still teaches the load: `load_err_frac` and `load_in_band` are recorded against the published load forecast, which is real.
- **Its realized verdict** stands: the pool at the close against its line (`window_close_soc_pct`, `cushion_breached`), so an actuated cushion-only night (or one that stood, or never held its write) that closes under its line less 0.05 is a realized strike, and a line night armed and never switched on is struck by `armedNeverRanUnder`.
- **The asymmetry:** such a night can add a strike and cannot clear one, since the 14-night streak counts only `actuated && scored` nights — fail-closed; the gate was already BLOCKED and auto already runs as supervised while the Cores are dark, so no write changes.
- With the panel's point (v1.203.0, part 1) the pool the panel holds under the write is the line's whole percent, so a reserve-held night closes at or above its line.

The mid-day shadow's measured window (`shadow_window_pv_kwh` / `_load_kwh`, v1.189.0) takes the same verdict over the window itself (`shadowWindowActuals`, given `recorder.heldSpans` and the house panel): a home Core held for an hour or more of the 10:00-15:00 window leaves the PV figure NULL, the panel held that long the load figure.

- **Beside the coverage rule:** The window's 90% coverage already refuses such an hour, since the held readings are not in `samples` and an hour is a fifth of the window; the verdict states the refusal on the scorer's own rule, whatever the window's length.
- **Reset and tagged rows:** The reset below clears both figures with the outcome columns (`forecastSpanResetColumns`), and the re-capture measures the window again; the shadow's other columns, what the evening computed, are not outcome columns and are kept. A tagged row keeps them as captured, with the row.
- **A PV verdict set aside:** A row whose PV verdict is set aside (`pv_verdict_set_aside`: `pvVerdictSetAside` or the known-row list) leaves the PV figure NULL too (v1.189.0 review; the scorer passes `cols.pvSetAside`): the shadow's window P50 is planned the same evening, so its measured PV is no forecast-skill evidence either. The load figure is kept.

The shadow's window on the panel band (v1.210.1).

A row planned on the panel basis (`isPanelBasisRow`) whose cost leg was sized on the panel-measured band as of the row's own evening has its window's PV measured by the rule of the row's own PV actual: that band is taken where the Cores' own band cannot be used, so the Cores' meter is no measure of its window.

- **The band and the slots**
  - The band is read back from the row: the evening `shadow_arm_disposition` names after the cost leg's own disposition (`shadowCostPanelPvAsOfDay`), never the backup's or option B's, which can take the panel band while the daylight rule keeps the cost leg on the Cores' band.
  - The figure is the per-slot resolver (`panelRowPvActual`) over the row's `pv_basis_slots` on the window, which are that evening's verdict, the one both selections read: the panel's own reading for a P slot and the slot's Core's `pv_total` for a C slot, each at least 90% covered, else NULL.
- **When the figure is NULL**
  - The figure is NULL when a device it reads was held an hour or more of the window. That is the row's own rule: a C slot's Core, or the panel where a P slot reads it; a home Core no slot reads withholds nothing.
  - It is also NULL until the 7-day energy balance has judged the window's day (`panelPvAdmission` over the window). It is pending where the window's day is the row's own last day, which the row's usual capture comes before. Withheld, where the balance did not pass that day.
- **Re-capture of a pending row:** A row captured with its own PV actual pending is re-captured once that day is judged, and the re-capture, which clears the figure with the outcome columns, measures the window again on the newer judgement.
- **Rows the sweep measures alone**
  - A row whose own actual was settled at that capture (withheld by its resolver or by held telemetry over the span) is never re-captured. The backfill sweep therefore measures its window alone (`remeasurePendingShadowPv`, after both repairs and before the capture loop).
  - It is due (`shadowPanelPvRemeasureDue`) when the row carries no pending marker, its window's PV is NULL, its cost leg is on the panel band of its own evening, and it is inside the re-capture horizon.
  - The row must also have been captured before 09:00 the morning after the window's day (so its capture could not have judged it), and the newest report read now must judge that day.
- **How the sweep measures:** The sweep takes the capture's rule on the capture's inputs (`shadowWindowHeld`, `shadowWindowPanelPv`), writes `shadow_window_pv_kwh` only and only with a figure, logs the figure at info and the reason a window stays NULL at debug, and measures a row once per boot, so a window that stays NULL is not read on every tick. A row first captured at or after that hour keeps what its capture measured.
- **Set-aside and other rows**
  - The row's set-aside, on such a row the panel's own, does not empty it, as it does not empty the row's `actual_pv_kwh`.
  - Every other row is measured as above: a cost leg on the Cores' band, a band of another evening, a row not on the panel basis, or one whose slots are absent or unreadable.
  - A cost leg sized on the panel band on an evening the row itself was not on it keeps the Cores' meter: the row records no slot list for it, and no re-capture follows its pending state.

**Repair.** The sweep first resets any captured row whose PV/load span, as captured (`[issued_at_ms, min(capture, issue + 24 h)]`), overlaps such a hold and whose notes do not already state that side as `telemetry held` (`heldLedgerRepair`; per side, below).

- **Which Cores and panel:** The repair uses the same Cores and panel the sweep then captures with. On a row planned on the panel basis those are the Cores of its C slots (`ledgerPvHeldScope`), so such a row is never reset for a Core none of its slots reads.
- **Reset or tag:** Inside the forecast-span repair's horizon, and re-capturable on today's devices (`forecastSpanRecapturable`), the outcome columns are reset (`heldResetColumns`: the forecast-span reset's columns, its own note) and the row is re-captured; otherwise `score_notes` gains a `Telemetry held:` clause and the row is kept as captured. Both write the marker, so the repair is idempotent. Rows are corrected in place, never deleted.
- **What the reset note says**
  - The reset note and its log line name only the actuals that were integrated over the hold (`heldIntegratedActuals`). PV is named when a Core the row's PV reads was held, `actual_pv_kwh` was captured non-null and a held `pv_total` row of a held Core lies inside the span as captured.
  - Load is named likewise, with the panel's `panel_load`. The held rows are looked up in `held_samples` (`recorder.heldRowsWithin`).
  - A frozen span runs from the last change before a silence of more than an hour, so a row whose span overlaps only that silence is held by the verdict and integrated no held reading: its note says the actual was integrated over hours with no readings at all and that no held reading lay inside its span.
  - A held side captured empty is said to have been captured empty, so nothing had been integrated.
- **What the tag says:** The tag says the span had no fresh readings, "held or missing", and does not claim the actuals were integrated from held readings: a hold can cover hours in which the device wrote no rows at all, and past the horizon the raw telemetry that would tell the two apart is gone.
- **Per side (v1.188.1, fifth review).** The marker is read per side (`heldSidesNoted`: the `PV — …` and `load — …` parts of every held clause in the notes) and compared with the sides the spans hold now (`heldSides`, the same test the scorer withholds each actual by).
- **Held but not stated:** A side held but not stated is repaired as above (the hourly scan can find a replayed Core after the capture, which stated only the panel; with one marker for the row, its PV actual stayed integrated from the replay), the tag naming only that side.
- **Stated but no longer held**
  - A side stated but no longer held, with a restored span of one of its devices overlapping the row's span, is re-captured from the readings moved back, with a note saying so. Restored spans are in the architecture chapter, section 4.4 (`recorder.restoredHeldSpans`).
  - The incident's hold began the day before the 10-15 row's issue and ran past its end. Past the horizon the side is kept as captured.
  - The PV side's restored spans are read on every home Core, a panel row's scope notwithstanding (`restoredCoreSns`, v1.210.2): a row captured before the scope may name a Core none of its slots reads, and once that span is restored it is re-captured, its re-capture naming no such Core.
- **Sides not restored**
  - A side still held by another of its devices is not restored: with one of two held Cores restored, the row stays refused and is not reset (a rule reading the restore alone would reset and re-capture it on every sweep, each re-capture stating PV held again).
  - A Core's side is never restored by the panel's restored span. A side no longer held with no restore behind it (a Core no longer on the panel is not held by today's roster either) is left as it is.
- **How often, and the write**
  - A side changes at most twice (a span only grows, and a restored span is never held again), so a row is reset at most a few times.
  - The write is one call for both actions (`heldRepairColumns`); the sweep reads the spans over its rows' days even when none is left, and after a reset it reads the ledger again before it captures, so the reset row is re-captured by the same sweep.

---

