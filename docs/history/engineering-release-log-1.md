> [!NOTE]
> Historical, and frozen: part 1 of 2 of the engineering release log that was section 2.6 of chapter 10
> in the single-file manual, moved here unedited. A later release may have superseded what an entry says:
> the v1.161.0 entry (in part 2), for example, raised the reserve-write ceiling to 90 %, and it is now 50.
> Current behaviour is in the [engineering reference](../reference/README.md), and what each release
> changed is in the [CHANGELOG](../../ecoflow_panel/CHANGELOG.md). Part 2 is [engineering-release-log-2.md](engineering-release-log-2.md).
> This file is not part of the printable manual.

#### 2.6 Release log (all subsystems)

Per-release notes for every subsystem, kept here in the order they were written (not
strictly by version). The subsystem chapters describe current behaviour; a note below
records what a release changed and why.

**v1.173.1 — calibrator on realized GHI; boot yellow confirmation.** reports.ts passes
`ghiBasis = 'realized'` to the band calibrator's skill (a policy decision); `holdBootYellow` holds a
fresh warm-up-window yellow for `BOOT_YELLOW_CONFIRM_MS` (2 min) before it is spoken.

**v1.173.0 — the 2026-09-21 open list.** Cost mode continues past the planner's early resilience
HOLD (holding only when the cost target is not worth a buy).

Per-pack alert state follows the pack serial: `detectPackResidencyChanges` retires an episode whose
`sourcePackSn` changed, forgets its notify record and restarts its onset (`restampAlertOnset`); the
vdiff warn-hold is keyed to the serial; learned per-pack families stamp `sourcePackSn`;
`notifyLocator` adds a 6-character serial tail. The planner reads the panel through
`shp2ReadbackFresh` and a stale reading defers the evening job.

`ARB_CHARGE_CAP_KW` = 0 is AUTO (`planChargeCapKw`: connected Cores ×
`FORCE_CHARGE_PROVEN_KW_PER_SLOT` ÷ √RTE). A quiet-hours-muted deadline page is re-spoken
(`forceChargeOffDeadlineMutedAtMs`, bounded); blind OFF re-sends stop after
`FORCE_CHARGE_BLIND_RESEND_MAX_MS`; the ceiling restore is an own-write; `evDisplacedPackKwh` takes
the per-Core slack off an EV allowance. `stale-*` joins `msg-rate-floor-*` outside the spoken
condition (push and card kept).

**v1.186.3 — grid wording says what is measured; two boot edges past the hydration bound.**

(1) `GridBackstop.backstopping` means the grid would take over at the reserve floor, not that it supplies the house; user-facing text read it as the latter (HA "Lighting Posture Reason" read `grid backstopping — depletion projection is islanded-only` through an afternoon of 0 W import).

Every such string now says the grid is *available as backup* and claims it is supplying the house only on `importLive` (`live grid import ≥ GRID_IMPORT_WATTS` or `homeGridWatts ≥ HOME_GRID_IMPORT_WATTS`): `rawPosture` (new `PostureInputs.gridImportLive`, fed from `liveGridBackstop().importLive` by mqttDiscovery), `gridNote` (runwayText), the Energy-flow grid node (`importing` / `available as backup`), Shp2Card, the reserve, SoC-band (`backup-soc-*`, house and secondary panels) and blind alerts (`gridBackupClause`, alerts.ts), `forecast-soc-dip`, `RUNTIME_GRID_NOTE`, the spoken floor and SoC-band advisories (`runwayAlarmMessage`/`Es`, new `socAlarmAdvisory`, `socAlarmAdvisoryEs(pct, name, importLive)`), the load-shed note and the telnet console (`GRID IMPORT` / flag `IMPORT` while measured flow is non-zero).

Wording only: the flag, every downgrade and audible gate, and the posture STATE are unchanged; the reference HA configuration keys its automations on the posture state, never the reason text.

(2a) Past `BOOT_HYDRATION_MAX_MS` the worker answered from an empty map (the client lets a report through after `firstSnapshotWaitMs`) and that `[]` counted as the feed's one first delivery, so `onsetPrunable` erased the feed-owned pre-restart onsets and the alarm rose again when it came back.

`createLastGoodFeed(name, log, now, hydrated)` now judges each fetch at its start: a value fetched before hydration is carried and returned but is neither `firstDelivery` nor `warm()` (logged once as provisional).

The worker feeds read `workerHydrated` — store hydrated AND the new optional `AnalyticsClient.snapshotHydrated()`, set once `flushSnapshot` has run and the worker has since been posted the map; marking it clears the report cache and in-flight coalesces, and a report in flight across it is returned but not cached (`reportGen`).

The re-track keys on the id's first appearance since boot (`bootRetrackDecision({ firstAppearance })`, `seenSinceBoot`), replacing the feed-first-delivery ids and the one `lateHydrationPass`; the warm-up prune bound runs from `max(bootMs, firstPollSettledAt)`, never while unhydrated.

(2b) The boot orphan sweep holds a live-snapshot orphan while the store is unhydrated (`heldForHydration`; `offline-*` is exempt from `fallingEdgeFrozenByEvidence`), logs the hold with its reason, judges it on evidence after the first complete poll, and a held orphan reaching the `ORPHAN_HOLD_MAX_MS` deadline is dropped with a WARNING and no "Resolved:".

(2c) Both apply only to ids derived from device data — `isDeviceDerivedAlertId` (alertMonitor.ts): a family in `DEVICE_ALERT_ID_PREFIXES` (computeAlerts' per-device and per-panel blocks, `peer-`, `peak-grid-draw`, `msg-rate-floor-`) or owned by a `DEVICE_MAP_ALERT_FEEDS` worker feed. storm-prep has no hydration gate (stormPrepAlerts reads only NWS), and every other id keeps the pre-v1.186.3 rules through an unhydrated outage: no orphan hold, the onset warm-up bound counted from boot, and a re-track only on the first run or its feed's first delivery (`nonDeviceFirstDeliveryIds`).

The list is positive: an unlisted family falls back to those rules, never to a withheld push; a test pins every id stem computeAlerts emits to one side. Tests: `bootHydrationEdges.test.ts`, `gridWordingHonest.test.ts`. Harness: `scripts/mutate-v1186-3.mjs` (18 mutants); three `mutate-alert-monitor.mjs` anchors re-pointed.

**v1.186.4 — the speaker preview reaches every speaker; the all-clear can be previewed.**

`preview()` called `playAnnounce` alone, so the Alert Console's **▶ On speakers** never reached the SIP cordless, and `/api/alert-preview` accepted the four priorities only, so an all-clear tone could not be heard on a speaker before a real recovery.

The preview now takes an `AlarmRung`; `clear` renders at `green` with `ALL_CLEAR_PREVIEW_MESSAGE` — the recovery words plus "This is a preview.", so the render is never byte-identical to a real recovery's (Switchboard's content dedupe would otherwise skip a real all-clear on the cordless inside its window after a preview).

The speakers target runs `playAnnounce` (MA targets, when configured) and `playSipAnnounce` together and waits for both; `previewSpeakerOutcome` fails the preview on an MA failure or a non-timeout SIP failure, treats an all-timeout SIP failure as unconfirmed delivery (the v1.48.3 rule), notes an MA play that is `ok` but not `verified` (v1.122.0), counts `delivered` across both, and adds the Switchboard dedupe caveat whenever a SIP target was attempted.

With no MA target the preview is refused ("no targets configured") exactly as a real alarm is in `runBroadcastAttempt`, so it never passes a configuration every real alarm fails. The preview passes the `renderTts` test seam like `runBroadcast`. Tests: `previewSpeakers.test.ts`, `previewAllSpeakers.test.ts` (the real monitor with HA mocked). Harness: `scripts/mutate-v1186-4.mjs` (8 mutants).

**v1.186.5 — the PV band calibration is bound to its forecast; an incomplete basis defers the evening plan.** `computeForecastSkill` pairs the passed forecast's `solarModel` with the actual PV of the current home Cores, and its cache was keyed by window and basis alone for `FORECAST_SKILL_TTL_MS` (1 h).

On 2026-09-27 a restart at 21:06 built a forecast on a partial device map (`structurallyIncomplete`, the model fit on one Core's PV).

The skill scored on it read every day at ~0.35× actual (`realizedDailyErrHalfFrac` 2.08, `bandRealizedCoveragePct` 7), and the 21:30 plan read it from the cache: "PV band coverage 7% < 78%" — no plan, latched, and `cancelStalePriorArm` cancelled the weekend-carry arm (66.26 kWh, force-charge to 90%) for the shared Monday window. The same inputs re-scored to 97% at 22:14.

Now: (1) a skill hit is valid only when `forecastTs === forecast.generatedAt`. (2) a structurally incomplete forecast is not scored (empty, never cached).

(3) `homeModelSns(devices)` (projected DPUs listed by any SHP2; every DPU when none lists any) is the single definition of the model's Cores: `DayForecast.solarModelSns` records it, a cached day forecast is served only while it still equals the current map's (`dayForecastCacheUsable` — otherwise rebuilt), and a skill whose current home Cores differ is not scored (empty, uncached).

The partial boot map with the SHP2 present is not `structurallyIncomplete`, so (2) alone would only have shortened the failure to the forecast's 30-min life. (4) `probabilisticCache` is likewise bound to `forecast.generatedAt` and not written from an incomplete forecast.

(5) `eveningBasisDefers` (nightChargeAdvisor.ts): a null plan, or `basisComplete: false` with `basisTransient` (no PV forecast, zero scored calibration days, SoC telemetry incoherent, pool capacity or SoC unavailable, empty horizon), before `NIGHT_PLAN_STALE_DEFER_UNTIL_MIN` (22:30) defers exactly like a stale panel — no plan row, notification, latch or prior-arm cancel.

The minute tick retries, and from 22:30 the night is decided on what is known (logged once per day). A persistent forecast failure (1-13 scored days, a band-coverage miss, a climatology tier with weather present, non-finite configuration) is decided at 21:30 as before.

Some lasting conditions also look transient and wait until 22:30: a null plan (e.g. the pinned house panel missing), no weather since the worker started (empty skill, climatology tier), or a persistently failing probabilistic report; in each the plan is null either way, so only the notice and the prior-arm cancel move.

The earliest prior-arm write is 22:55 (a 23:00 window), after the defer ends. A null forecast still reads a fresh cache entry, as before. Tests: `skillCacheForecastBound.test.ts`. Harness: `scripts/mutate-v1186-5.mjs` (12 mutants); one `mutate-ledger-legibility.mjs` anchor re-pointed.

**v1.187.0 (cell-spread alarms) — the end-of-charge knee is bounded instead of klaxoned; cell overvoltage is watched.**

At or above the plateau critical line the only `vdiff-crit` mute was the instantaneous `balanceState`, which the BMS drops about a minute after a full pack stops charging, while the spread is at its peak (2026-09-29: two 72-second critical klaxons and two [Critical] pushes for packs at 104 and 93 mV that read 67 mV three minutes later).

`vdiffCritMute` now decides the critical's mute (`Alert.mutedBy`: `balancing` / `end-of-charge` / `charging`) over per-pack state from `advanceVdiffKnee` (`alerts.ts`, keyed `${sn}-${pk}`, bound to the pack serial). Two bounds precede every mute, including the formerly unbounded balancing mute: `VOL_DIFF_KNEE_HARD_MV` (150 mV, any SoC) and, on the plateau, `VDIFF_KNEE_MAX_MUTE_MS` (20 min from the first crossing).

At ≥ `VOL_DIFF_PLATEAU_QUIET_SOC_PCT` two narrower graces follow, fed only by evidence recorded while the spread is ≥ `VOL_DIFF_WARN_MV`. The end-of-charge grace runs `VDIFF_KNEE_RELAX_MS` (5 min) after the last BALANCING tick, the observed benign mechanism (every benign reading ≥ 90 mV had balancing on).

Charge input alone holds a critical for at most `VDIFF_KNEE_RELAX_MS` from its first crossing and only while charging was seen within that window, so a steady trickle cannot refresh its own mute. Charge input is `vdiffKneeChargeW`: the new `DpuPack.streamInputW`, the pack's `inputWatts` exactly as the MQTT stream delivered it, at most `VDIFF_KNEE_STREAM_FRESH_MS` old.

It is never the REST replay and never `liveFlow`'s polled fallback. A spread still at the line when a grace lapses annunciates ("Did not relax at the top of charge."). The critical-line clock ends under 50 mV, off the plateau, or after an unbroken `VDIFF_KNEE_RELAX_MS` under the plateau line.

It is carried across a reading gap for `VDIFF_KNEE_GAP_CARRY_MS` (the activity evidence is not), and the "sustained" note reads "First reached the critical line N minutes ago." The grace is keyed on pack SoC, never the max cell, so a runaway-high cell on a mid-SoC pack stays an immediate critical.

New `cell-ovp-<SN>-<pk>` critical at `maxCellVoltageMv` ≥ `CELL_OVP_CRIT_MV` (3.600 V; the highest cell recorded since 2026-07-02 is 3.533 V; readings ≥ `CELL_OVP_IMPLAUSIBLE_MV` are not measurements), in `isNeverMutedAlert` and `DEVICE_ALERT_ID_PREFIXES`, with a Spanish title.

The peer cell-spread outlier carries the new `Alert.audible: false` in two cases: when the OUTLIER pack's own SoC and spread satisfy `topOfChargeQuietSpread` (v1.45.0's plateauQuietWarn, moved with `VOL_DIFF_CRIT_MV` and the `VOL_DIFF_PLATEAU_*` lines to `cellSpread.ts`), and, via `alertMonitor.quietPeerSpreadUnderHeldCritical` on the main thread, while the same pack's `vdiff-crit` is held by one of these mutes.

In both cases the card and the push are kept (`risingEdgePushes` reads `annunciate` only). The broadcast tick's pre-filter is now the pure `speakableAlerts`, and `pickPrimaryAlert` refuses `audible:false`. The silent-critical log line names the mute (`silentCriticalLine`).

Log review (09-29, before release): both graces are bounded by the top-of-charge SESSION — `graceFromMs`, the first crossing at ≥ 95% SoC, kept through dips under 50 mV and cleared only by a reading below 95% — the charging grace for `VDIFF_KNEE_RELAX_MS` and the end-of-charge grace for `VDIFF_KNEE_MAX_MUTE_MS`.

Measured from the current crossing, a spread following the charge current on isolated readings (95 / 45 mV) earned a fresh grace on every crossing and was never announced.

After a restart a pack's clocks start from its standing critical's persisted onset (`vdiffKneeSeed`), and `bootSeedNotified` never seeds a critical that has no notify-state record, so a critical held by a grace across an auto-update is pushed when it annunciates.

Verifier round: a pack that has rested at the top of charge — an unbroken `VDIFF_KNEE_MAX_MUTE_MS` under 50 mV, seen (`quietSinceMs`, not carried across a gap) — ends its session too, so a second benign knee in one long stay earns its graces again (ended only below 95%, a second 09-29 knee 30 minutes after the first sounded the klaxon on 7 of its 27 critical ticks).

The balancing mute is bounded by the session as well (a balancing spread alternating 95 / 45 mV was held for hours; the critical then reads "First reached the critical line at this top of charge N minutes ago.").

And the restart seed restores the session clock only from an onset at most `VDIFF_KNEE_GAP_CARRY_MS` old (an outage that began inside a knee left the next day's knee without a grace).

Tests:
- `cellSpreadEndOfChargeKnee`:
  - Must stay silent: recorder replays of 2026-09-29 Core 5 pack 3, Core 1 pack 1 and Core 5 pack 1, and 2026-07-28 Core 2 pack 2.
  - Must annunciate on their own bounds: 2026-08-22/23 Core 3 pack 2 (balancing; speaks 00:00:20), Core 3 pack 4 (charge only; 00:04:40) and a steady 110 W trickle at 118 mV (+5 min).
  - Also covered: the stream-silent replay, `streamInputW` through `SnapshotStore`, and the episode clock across dips and gaps.
  - The session bound: 95 / 45 mV readings every 180 s at 97% on a 600 W charge speak on the first critical reading past 5 min (t = 6 min). 100 mV idle / 45 mV balancing readings past 20 min.
    - 95 mV balancing / 45 mV readings past 20 min. A gap between crossings re-grants nothing.
    - A new session after a discharge below 95%, or after a 20-minute rest at the top, earns its graces again (two Core 1 pack 1 knees 30 minutes apart stay silent), a rest broken by a reading gap does not end the session, and a second knee in the same session without a rest speaks, balancing or not.
    - Below 95% the critical-line clock alone bounds the balancing mute (hovering on the line, and a short dip, do not restart it).
- `cellSpreadKneeRestart`: a restart at minute 21 of a balancing-held 110 mV spread keeps it annunciating; a restart inside the charging grace, or between two crossings, does not re-grant it; a benign knee across a restart stays silent; the boot seed pushes a critical that has no record; after an outage that began inside a knee, the next day's benign knee keeps its grace, while a critical still standing on return speaks at once.
- `peerSpreadYieldsToHeldCritical`: the 2026-09-29 Core 1 five-pack replay 14:50-15:56 stays green end to end.
- `cellOvervoltageAlert`.
- `peerSpreadTopOfChargeAudible`.

The restart seed's session clock was judged by the persisted onset's age, not the outage, so a restart during a charge-following fault that crossed the line on isolated readings could open a new session; v1.187.1 persists the knee clocks per pack (`vdiff-knee-state.json`) and restores them by the outage (see `vdiff-crit` above).

Harness: `scripts/mutate-v1187-a.mjs` (66 mutants).

**v1.187.0 (announcement condition + storm gate) — the audible condition no longer speaks a false all-clear on a flickering warning, a repeating warning is recognised by identity, a storm-gated condition is re-presented, and a suppression is not a broadcast.**

(1) De-escalation dwell: a move of the audible condition to a lower level commits only once it has stood `CONDITION_CLEAR_DWELL_MS` (3 min, the push path's `VDIFF_RESOLVE_DWELL_MS`) — green after green has stood the dwell (from yellow or red), yellow from red after the level has been below red for the dwell (`deescalationDue`; clocks `belowRedSinceMs` / `greenSinceMs` run every tick).

Until then `prevLevel` is not advanced, so a flicker back up is no transition and nothing is spoken. On 2026-09-29 one peer-voldiff episode crossed z = 5 as sibling readings moved the median and MAD, and "All clear. All stations report normal." was spoken at 15:20:51 while the spread stood at 58 mV and the push card was open.

While a hold stands the condition record's heard flag is demoted (`conditionSpoken` false; restored by `endDeescalationHold` when the level returns with nothing new), so a restart inside the dwell never boots on a heard baseline of a level the house has left.

And green **observed** under a held level destroys the red-replay evidence at once (`redReplayGate.noteConditionGreen`), not at the commit — the evidence is read only at boot, and the boot green is joined silently. Rises never wait.

Neither does anything new to the audible: `newCrit` is true on a critical count increase **or** a counted critical whose fingerprint (`alertFingerprint`) is not in `prevCritFps` (`hasNewIdentity`), so a different critical replacing a cleared one at the same count is announced.

While the committed level stays red `adoptLevel` **accumulates** `prevCritFps`, so each distinct critical is announced once per red episode (a fault code alternating between two values no longer re-sounds the klaxon on every flip). `newWarn` treats a counted warning not in `prevWarnFps` as a transition while a de-escalation is held (`conditionFromAlerts` returns `warningFingerprints`).

Log review (09-29, before release): a critical that sounded and is then held by a bounded cell-spread mute is held, not cleared (`soundedCriticalHeld` over `soundedCritFps`, the criticals counted at a committed red that are still present): while one is present with `mutedBy` set, both dwell clocks read red, so no move below red, nor to green, commits until it clears (then the all-clear follows its own full dwell) or annunciates again (absorbed, not re-spoken).

A `vdiff-crit` re-muted by balancing below 95% SoC had let the dwell commit green and speak the all-clear between two klaxons for the same pack; a muted critical that never sounded, or a policy mute, holds nothing.

Verifier round: `soundedCritFps` maps each fingerprint to the last tick it was present and is also recorded on every tick the committed level is red (a critical that came back loud inside a hold commits nothing, and was never recorded again).

A sounded `vdiff-crit-` that is absent holds until it has been gone `SOUNDED_VDIFF_ABSENT_HOLD_MS` (7 min), because a spread loud on alternate ~180 s readings is absent 180-200 s between them and green had committed there (8 klaxons and 7 all-clears in 8 cycles; now one klaxon and no all-clear, and a genuine clear speaks one all-clear about 10 minutes after it).

And a new warning below such a held critical is spoken while the red stays committed (`keepRed`), so the critical's next loud reading is not a second klaxon.

(2) Repeat-warning gate (`sameWarningRepeat`, `SAME_WARNING_REPEAT_GAP_MS` = 30 min): a condition yellow is suppressed only when the alert `pickPrimaryAlert` names, the rung and a superset of the counted warnings match the last condition yellow whose dispatch returned `ok` (`lastVoicedWarning`); the memory is dropped when any condition green or red passes the storm gates, so a warning returning after a spoken all-clear is always spoken.

(3) Storm-gated condition re-present (`deferredCondition`): a transition refused by the same-level gap is re-presented once at `lastConditionPlayedAt + SAME_LEVEL_GAP_MS` when it is a de-escalation (a green, or a yellow after a red) or a same-level transition that carried identities not counted at the previous commit (`fresh`: a new warning inside a held yellow→green, a different critical while red — re-presented only while one of them is still counted), through the tick's gates (same level, enabled, `allClearSpeechBlocked`, minimum severity, quiet hours with the red `criticalBreakThrough` exception).

A higher level drops it; a lower level does not — it waits while the lower level stands its dwell, is superseded when that level commits (`adoptLevel`), and is re-presented if the condition returns first. A re-present never arms another. The 15:41:10 green was refused 67 s after the red ended and never spoken.

(4) Suppressions: `isStormSuppression` — a storm-gate refusal no longer overwrites `lastBroadcastAt` / `lastLevel` / `lastOutcome` / `lastErrors` on the condition path (`speakCondition`) or in `announce()`; it is recorded in `lastSuppressedAt` / `lastSuppressedLevel` / `lastSuppressedKind` / `lastSuppressedReason` (`/api/broadcast/status`, persisted in `broadcast-last.json`).

Tests: `conditionDeescalationDwell.test.ts`, `stormGateRepeatAndAllClear.test.ts` (the real monitor, HA mocked with undici MockAgent; restarts inside the dwell with two monitors on shared state files).

`broadcastIntegrity.test.ts` advances the dwell before its silent green.

`conditionDeescalationDwell.test.ts` also drives red → a balancing re-mute → past the dwell (no all-clear) → the critical clears → the all-clear after the absent hold and its dwell, the loud-on-alternate-readings fault (present 180 s / absent 200 s ×8, then a missed reading), a return inside a hold followed by a mute, a critical that annunciated on the committing reading only, and a new warning below the held critical (in session and as a restart continuation).

`stormGateRepeatAndAllClear.test.ts` drives its storm-gate cases with a critical that is released the tick it clears (a cell-overvoltage critical). Harness: `scripts/mutate-v1187-b.mjs` (52 mutants).

**v1.187.0 (alert engine: MPPT idle, auto-tune resolve, log wording/noise) — the MPPT self-baseline compares like with like and is bounded by the MPPT's own loaded temperature, owed resolves survive the auto-tune and a later mute, routine feed carries are not logged, and a silent critical names its subject and the policy that holds it.**

(1) MPPT self-baseline: an MPPT's temperature is a step function of its Core's operating state (measured over 16 days on five Cores: ~90 °F idle, 117-122 °F medians at every load from 300 W to > 3 kW), and the hour-of-day bucket mixes both states, so the two-sided test warned whenever a Core's state differed from the bucket majority (an idle Core at the reserve read "32 °F below its typical 118 °F").

`buildBaselineTargets` marks `mppt_hv_temp` / `mppt_lv_temp` `loadCoupled` with the live `|totalInWatts| + |totalOutWatts|`.

`mpptBaselineVerdict` classifies a past-floor deviation as `cooler` (below typical — never a hazard), `load-explained` (above typical, the hour's typical load below `MPPT_LOAD_PLATEAU_W` (300 W), a load step of ≥ typical + `MPPT_LOAD_EXPLAINS_MIN_W` (300 W) now or ending at most `MPPT_LOAD_RECENT_MS` (6 h) ago, and the reading at or below `mpptLoadCeiling`) or `anomalous` (every other hot reading, including missing load evidence).

`mpptLoadCeiling = typical + max(0, loadedRef − typical)·e^(−loadAgoMs / MPPT_COOL_TAU_MS) + floor`: the MPPT's own loaded reference plus the floor while the load runs, decaying with the heatsink's measured cool-down (`MPPT_COOL_TAU_MS`, 2 h) toward the typical.

`loadedRef` is the upper quartile of the MPPT's 14-day buckets settled under load (`MPPT_LOADED_SETTLE_BUCKETS`, 3, consecutive plateau buckets) or `MPPT_LOADED_REF_FALLBACK_F` (122 °F) on thin history, so a cooling failure at 62 °C (144 °F) during an outage-night charge on an idle-typical hour warns, and a temperature typical already on the plateau (a median over raw change-detected samples) leaves nothing above the floor to explain.

`coreActivityContext` derives the typical load, the load step (`loadAgoMs`) and both MPPTs' references from one bucketed (600 s) `queryMulti` of `total_in`, `total_out`, `mppt_hv_temp` and `mppt_lv_temp`, read only for a hot MPPT excursion and once per Core per pass.

`cooler` and `load-explained` stay on-screen at info with the reason in the detail (`muteReason`) and the reference and ceiling in the facts, `annunciate:false`: not pushed, spoken, counted toward the broadcast condition, or fed to the auto-tune rollups.

Replayed over 14 days of raw history at 5-minute steps on five Cores: 52 warning episodes under the v1.186.5 rule, none under this one. Pack cell and BMS-board baselines are not load-gated; the absolute `MPPT_TEMP` band is unchanged.

`TELEMETRY_FAMILY_BASIS` (alertTelemetry.ts) rebases `baseline-mppt_hv_temp` / `baseline-mppt_lv_temp`: `appendTelemetryEvent` stamps `basis` on every new line of those families, and `replayTelemetryEvents` does not replay a line without it (`rebasedSkipped` / `rebasedFamilies`, logged at boot with the verdicts lifted — the `baseline-mppt_lv_temp` Rule 3 silence latched by idle-Core episodes). (2) `autoTuneDispatchVerdict(…, 'resolved')` always passes: the rules gate rises only.

`shouldSendResolve` no longer reads `annunciate`: a resolve is owed on `pushSent` (a delivered push, or a record that says one was), so an alert muted after its push (an MPPT warning re-tracked as a cooler reading across the deploy, a hot MPPT warning that turns load-explained, a vdiff critical muted by balancing) still gets its "Resolved:" and card dismissal.

The falling edge alone still honours an ISA priority turned off since the push; the boot orphan sweep sends from a record that carries none. (3) `createLastGoodFeed(name, log, now, hydrated, warn)`: a one-pass budget carry — the worker's normal recompute time, 630 carry/fresh pairs and 63% of the add-on's lines in 41.9 h — is not logged.

A failed read is logged at once, a budget carry at its `ALERT_FEED_CARRY_LOG_PASSES` (2nd) consecutive pass, a WARNING through the monitor's warn sink once per episode at `ALERT_FEED_STUCK_WARN_PASSES` (15, ~5 min), and "fresh again" only for a logged episode; `status().carryEpisodes` counts every carry at `/api/notify/status`. (4) Every `annunciate:false` site stamps `Alert.muteReason` (`MUTE_REASON_BALANCING`, `MUTE_REASON_PLATEAU`, `MUTE_REASON_BENCH_SPARE`, `MUTE_REASON_OFF_PANEL`, `MUTE_REASON_REMEDIATION`, and the self-baseline's reasons).

`applyRosterMute` gives the monitor's roster reason (bench spare / off-panel) precedence over a condition gate's, as alerts.ts does for its spare stamp.

`silentCriticalEdges` logs once per (id, reason) and `silentCriticalLine` logs the title, `notifyLocator` subject (device, pack, pack serial tail) and that reason, replacing the fixed "bench spare or off-panel Core" text that blamed a spare for home packs muted while balancing. `muteReason` is diagnostic only; a test pins that the two log-line functions are its only readers.

Tests: `mpptBaselineLoadGate.test.ts`, `mpptLoadCeiling.test.ts`, `mpptFamilyTelemetryRebase.test.ts`, `autoTuneOwedResolve.test.ts`, `owedResolveAfterMute.test.ts`, `alertFeedCarryLogging.test.ts`, `muteReasonLog.test.ts`, `muteReasonWiring.test.ts` (and assertions moved in `alertMonitorScopeAndFeeds.test.ts` and `notifyHygiene.test.ts`). Harness: `scripts/mutate-v1187-c.mjs` (41 mutants).

**v1.187.0 (night charge + money) — the ledger grades each plan on the on-peak it governs; realized cost is recorded; the reserve write holds exactly the cheap window, and force-charge's OFF leads the restore at the close; `/api/tariff` states the table that prices; an on-peak idle-pool notice.**

(1) `actual_onpeak_import_kwh` / `onpeak_import_occurred` measured the plan day's own 16:00–19:00 (`nightWindowBounds`), which closes ~2.5 h before the ~21:30 plan exists, with no weekday gate: each weekday row held the previous night's on-peak outcome (the clean 2026-09-28 night would carry Monday's 4.27 kWh, which followed the cancelled weekend arm) and Saturday/Sunday rows scored off-peak afternoons.

`governedOnPeakSpan` (new `nightLedgerScoring.ts`) resolves from the tariff model the first on-peak run at or after the row's window close that starts before the next cheap window opens — Mon–Thu plans the next day's 16:00–19:00, Saturday/Sunday plans Monday's, Friday plans and holidays none.

`nightOnPeakOutcome` writes it with the new `onpeak_start_ms` / `onpeak_end_ms` / `onpeak_basis` (`governed` | `none` | `superseded`; `none` also for a plan with no window, `windowlessLedgerColumns`; NULL = not measured on the governed basis — rows captured before v1.187.0, kept as recorded, or a pre-v1.39.0 row with no window), NULL under `LEDGER_SPAN_MIN_COVERAGE` (0.9) of `grid_home_w`.

`supersedingPlanDate` gives a window shared by the Saturday and Sunday rows to the later plan only. `ledgerSpansForWindow` completes a row at max(close + 16 h, governed on-peak end), which moves no capture under R-EV.

(2) `realized_cost_cents` is written: `pricedImport` — metered `grid_home_w` import × `rateAt(...).centsPerKwh` per interval over [window open (or an earlier legacy reserve write), close + 16 h) — NULL on unconfirmed or missing rates, under 0.9 coverage, or on a superseded row, with a `Cost:` clause in `score_notes` naming which (`realizedCostOutcome`).

Row spans do not tile time (weekday 21:00–23:00 and Sat 16:00 → Mon 00:00 fall in none), so the column is not summable to a bill; `unpricedTariffPeriods` logs once per boot any period a confirmed table leaves unpriced (the winter super-off-peak option defaults to `""`).

The scorer's on-peak, cost, delivered-energy and PV set-aside columns are assembled by the pure `assembleNightLedgerColumns` behind a `query(metric, start, end)` seam (`integrateWh` / `coverageFrac` moved with it, unchanged).

`counterfactual_cost_cents`, `realized_savings_cents`, `would_have_peak_imported` and `demand_charge_savings_cents` stay NULL; the DOCS §6 rationale now says why (the no-buy trajectory is not measurable while the SHP2's re-entry hysteresis decides when a lower pool discharges; R-EV has no demand charge). (3) `APPLY_LEAD_MS` and `REVERT_LAG_MS` are 0 (5 min since v1.50.0): the reserve write lands at the window open and the restore at its close.

On 2026-09-28 the 22:55:28 write bought 1.12 kWh at 16.91¢ before the 23:00 overnight rate (09-22: ~0.85 kWh). Readback verification (`APPLY_VERIFY_AFTER_MS`, `REVERT_VERIFY_AFTER_MS`, `REVERT_READBACK_GRACE_MS`) and the force-charge start order (verified reserve → ceiling sync → ON, never before the open) are unchanged; the announced cancel deadline (the write moment) moves to the open.

At the close, force-charge's OFF now runs before the restore on the same tick (`actuationStepOrder` / `forceChargeOffDueNow` / `runActuationSteps`, nightForceCharge.ts: whenever an OFF is due on the night's own record — closed, cancelled, reverted, no window), each step in its own try; the post-revert morning summary is no longer awaited.

The restore stamps the new ledger column `actuation_reverted_at_ms`, and `delivered_kwh` integrates to it (`deliveredHoldSpan`: the stamp clamped to [close, close + `HOLD_TAIL_MAX_MS` 30 min] plus `HOLD_DEVICE_SETTLE_MS` 1 min; unstamped on the old schedule close + `LEGACY_REVERT_LAG_MS`; unstamped on the new close + `ACTUATOR_TICK_MS` + settle).

(4) `/api/tariff` reports the table that prices (`tariffPricingView`, `onPeakWindowStrings`): on a confirmed R-EV install `onPeakHours` `16-19`, `onPeakDays` `1-5`, the season's `onPeakCents` / `offPeakCents`, and new `overnightCents` / `superOffPeakCents` / `pricingBasis`; it printed the unsettable `TARIFF_ON_PEAK_HOURS` default `15-20` and omitted the overnight rate. `tariffBasis` still names the two-tier tier.

(5) The readiness gate's PV statistics (`pvMae`, `pvBias`, `pvBandCoverage`, the effective-N residuals, `coverageNights`, the informational joint) exclude rows whose new `pv_verdict_set_aside` is set — a PV band built on another set of Cores than the actual PV it was graded against (`pv_model_sns` recorded at plan time from `ProbabilisticForecast.solarModelSns`, compared at capture by `pvVerdictSetAside`) — counted in `metrics.pvVerdictsSetAside`.

An incomplete-basis night is not excluded for that alone (lasting forecast failures stay evidence). The 2026-09-27 row (the 21:06 partial-map forecast, v1.186.5) is tagged once per boot by exact `plan_date` + `issued_at_ms` (`KNOWN_FLEET_MISMATCH_PV_ROWS`, `tagKnownFleetMismatchPvRows`); its captured verdict is kept. PV coverage 33/36 → 32/35.

(6) `peak-idle-pool` (peakGridDraw.ts `classifyIdlePool` / `stepIdlePool` / `evaluateIdlePool` / `peakIdlePoolAlerts`; inputs from the house panel by `idlePoolInputsFrom`, alertMonitor.ts, `fresh` = `deviceEvidencePositive`): on-peak, grid present, a live house-panel reading, `gridWatt` ≥ `IDLE_MIN_IMPORT_W` (300), Σ|`sourceWatts`| ≤ `IDLE_MAX_POOL_FLOW_W` (150) and SoC above reserve + `IDLE_HEADROOM_PCT` (5) for `IDLE_DWELL_MS` (10 min) ⇒ warning, priority low, category Grid.

Ends when on-peak ends or after `IDLE_CLEAR_MS` (10 min) absent. At most once per on-peak day, across a restart too (the day it fired is persisted in `idle-pool-state.json`; a pushed record orphaned by a restart is dropped without a "Resolved:", like `msg-rate-floor-`).

`audible: false`, so `speakableAlerts` keeps it out of both the condition count and the spoken message (the `conditionFromAlerts` id exclusion stays as a second guard; alone it let the notice be the alert voiced when another warning raised a yellow). Counts in `alert_warning_count` / `alert_low_count` like `peak-grid-draw`. A `DEVICE_ALERT_ID_PREFIXES` family. No device write.

DOCS §8b also corrects the reserve write's ceiling to `RESERVE_WRITE_MAX_PCT` (50, `[10, 50]` envelope; it said 90).

Tests: `ledgerOnPeakGoverned.test.ts`, `ledgerRealizedCost.test.ts`, `ledgerScorerAssembly.test.ts`, `ledgerRevertStamp.test.ts`, `nightChargeWriteHoldsTheWindow.test.ts`, `nightChargeCloseOffFirst.test.ts`, `tariffReportHonest.test.ts`, `readinessPvSetAside.test.ts`, `peakIdlePool.test.ts`, `peakIdlePoolRestart.test.ts` (the real alert monitor started twice on the same state files: the notice is pushed once, the boot sweep drops its record without a "Resolved:", the same afternoon does not push it again, the next weekday does).

Harness: `scripts/mutate-v1187-d.mjs` (61 mutants, 61 killed); anchors re-pointed in `mutate-blind-remediation.mjs`, `mutate-ledger-legibility.mjs`, `mutate-peak-grid-draw.mjs`, `mutate-force-charge.mjs`.

**v1.187.1 — the end-of-charge knee session survives a restart by the outage, not the onset's age; a policy mute over a knee mute holds nothing.**

(1) `vdiffKneeSeed` restored a pack's top-of-charge session clock after a restart from its standing critical's persisted onset, and only from an onset at most `VDIFF_KNEE_GAP_CARRY_MS` old; the monitor retires that onset with the tracked alert `VDIFF_RESOLVE_DWELL_MS` after the critical leaves the set.

A fault that crosses the critical line on isolated readings therefore came back from a restart on a sub-line reading with no session — the onset held through the dwell for over an hour (95 / 45 mV alternating) or already retired (hi / lo / lo) — and the next crossing opened a new session with up to `VDIFF_KNEE_MAX_MUTE_MS` more silence.

The knee state is now persisted per pack in `vdiff-knee-state.json` beside the database (`VDIFF_KNEE_STATE_PATH` overrides): for each `${sn}-${pk}` holding a clock, the pack serial, `critSinceMs`, `graceFromMs`, the rest (`quietSinceMs`) and the last reading time floored to `VDIFF_KNEE_SEEN_PERSIST_MS` (5 min).

`restoreVdiffKneeSessions` restores it at monitor start-up, before the first evaluation, by the in-process gap rule — carried while the pack's last reading is at most `VDIFF_KNEE_GAP_CARRY_MS` old, dropped after it — reading the file's last-reading time as the latest the true one can have been (file value + 5 min − 1 ms, capped at the restart; that bound floors back to the file value, so restarts that see no reading cannot walk it forward).

`persistVdiffKneeSessions` writes the file after each `computeAlerts` only when a serial, a clock or the rest changed, an entry was gained or lost, or the last reading entered a new 5-minute grain; the grain turns on the same tick for every pack seen, so the last reading costs one write per 5 minutes however many packs hold a session.

The rest is restored only when the file's last reading is at most `VDIFF_KNEE_SEEN_PERSIST_MS` + `VDIFF_KNEE_RELAX_MS` (10 min) old at the restart, an upper bound on the outage; otherwise it starts over at the restart.

Not restored, every restart during the rest after a benign knee kept the restored session open up to 20 more minutes, and a second benign knee inside that window (two knees 30 minutes apart, the add-on restarted 12-25 minutes after the first) sounded the red klaxon. After a longer outage the rest must be seen again for 20 minutes, and a second knee inside that window annunciates (fail loud).

A spread that follows the charge current breaks its rest on every crossing, before and after a restart; only a spread crossing the line on one reading in four or fewer can have its session ended by a crossing hidden inside a restart's outage (the add-on down for at least one whole ~180 s reading), and its next crossing then earns one more session's graces.

The activity evidence (`lastBalancingMs`, `lastChargeMs`) and the under-the-line run (`belowCritSinceMs`) are neither persisted nor restored, as across any reading gap; clocks ahead of the restart are clamped to it; the restored state stays bound to the pack serial, and a serial that arrives after a session started is written on that tick.

A missing, unreadable or malformed file is ignored with one log line (a malformed entry is skipped and counted), and a pack with no entry falls back to the onset seed. The knee map is read and written on the main thread only (`computeAlerts` in the monitor's live head; the restore and the persist in `startAlertMonitor`).

(2) `soundedCriticalHeld` holds the committed red while a sounded critical is present with `mutedBy` set; the bench-spare stamp in `computeAlerts` and the monitor's `applyRosterMute` overwrote `annunciate` and `muteReason` but left `mutedBy` set, so a sounded `vdiff-crit` muted by policy that also carried a knee mute held the red and delayed the all-clear.

Both stamps now clear `mutedBy`, which names the mute in force (`muteReason` stays diagnostic only); `quietPeerSpreadUnderHeldCritical` follows the same precedence. Tests: `cellSpreadKneeSessionRestart.test.ts` (a 95 / 45 mV fault older than an hour, restarted on a 45 mV reading, is loud on its next crossing — balancing at 100% and charging at 97%;

a hi / lo / lo fault restarted after its onset retired starts no new grace; an outage past the carry drops the session and the next day's benign knee keeps its graces; the carry boundary with the grain; a quick restart; restarts that see no reading do not walk the last reading forward; a swapped battery; clock steps;

the evidence is not restored; two benign knees 30 and 35 minutes apart stay silent with restarts at 12, 20 and 25 minutes; a rest across a longer outage, the rest's 10-minute bound to the millisecond, a rest lost to an unseen tick after the restart;

a missing, unreadable or malformed file or entry → one log line and the onset seed still fails loud; writes only on change, the rest and a late serial each written on their tick, one write per grain for four packs, a failed write retried).

`cellSpreadKneeSessionMonitor.test.ts` (the real monitor twice on the same files).

`cellSpreadPolicyMuteHold.test.ts` (both policy stamps, `soundedCriticalHeld`, and the peer yield). The 2026-09-29 and 2026-07-28 benign replays stay silent. Harness: `scripts/mutate-v1187-1.mjs` (36 mutants; 49 with the log-review lows below).

**v1.187.1 (soiling estimate) — full packs are not dirty panels; each hour pairs with the measured radiation that covers it; a stale verdict is withheld; the estimate is never spoken.**

(1) `computeSoiling` counted every clear hour, including hours in which a home Core's pack was in its charge taper, when the DPU backs its MPPTs off to the load: on 2026-09-30 the packs reached 100% at 13:00 and Core 1 fell from 2766 to 643 W under 786 W/m² of clear sky.

Three such days among the last five well-covered days put the representative Core's recent median at 1.819 W per W/m² against a 3.494 baseline, a 47.9% drop, while the unshed morning hours sat within ±5% of their baseline (per-hour shape: hours 9–12 −4.6 to +4.3%, hours 13–16 26–44%).

`chargeTaperHoursFromPts` now marks, per Core, each hour whose highest bucketed `soc` reached `saturationThresholdPct` of the ceiling in force — the curtailment engine's predicate, ceiling − `CURTAIL_TAPER_BAND_PCT`; the hour's recorded `chg_max_soc`, else the live `chgMaxSoc`, else 100 — or that has no `soc` recorded.

`computeSoiling` leaves those hours out like cloudy ones, and a day that lost any counts, in the baseline or the recent pool, only when its remaining clear hours reach `covBar` (the bar is set by the best-covered day, which always passes it).

The forecast's per-Core `queryMulti` for home Cores carries `soc` and `chg_max_soc` (`SOILING_CORE_METRICS`); `fleetSoilingFromDevices` judges each Core on its own taper hours, whatever the order of the Cores; `computeSoilingDecomposition` reads each DPU's own for its per-Core rows, and its per-hour shape leaves out any hour in which a home Core tapered. `SoilingEstimate.taperHours` counts the clear hours left out (`/api/debug/soiling`).

(2) With full-pack days left out, "the last five well-covered days" could reach weeks back: at 2026-09-30 Core 1's 60-day pool ran from 09-03 to 09-26, mostly from before the 09-15..17 rain, and read a 13.9% drop on panels the rain had washed (an info `wash-panels` card); a pool that old equally reads a newly dimmed array as clean.

`recentCovered` now also needs at least 3 of the recent pool's days to have begun in the last 10 days (`SOILING_RECENT_WINDOW_DAYS`, judged on the clock), which also puts the newest within 7; `dropPct` is still reported for display. `SoilingPerDevice` carries `recentCovered`, and the `wash-panels` card requires it, as the `soiling-pv` alert does.

When too few recent days remain the alert and the card stay quiet. (3) `soilingClearSkyHour` pairs the PV of the completed hour [H, H+1) with the radiation labelled H+1 (`coveringRadiationEpoch`, v1.186.2): the soiling fits and the per-hour shape still paired by label, which on the recorded September hours read morning coefficients ×1.2–1.4 high and afternoon ones ×0.6–0.9 low.

The hour is clear only when the cloud reading at both labels H and H+1 is ≤ 25% (a missing label is not clear), and it pairs only once its covering label predates the last weather fetch (`soilingPairedUntil`: the earlier of the clock and the live cache's `fetchedAt`; the cache overlays the recorder rows and is refetched every 2 h, so a label after its fetch was a forecast).

The bound applies to the soiling callers only; the solar model is unchanged. (4) `soiling-pv` carries `audible: false` at every severity: its card and push are kept, and it never raises or voices the broadcast condition; `conditionFromAlerts` also excludes the id. On 2026-09-30 at 17:03 it was the only counted warning and raised a spoken yellow.

Replayed over 09-01–09-30 on the recorder layer, the fleet drop stays at or below 8.6% (the v1.187.0 rule reached 37.3% on the same layer; the published 47.9% also carried the live cache's last seven days), and the estimate is not covered on 8 of the 30 evenings (09-01, at the start of the recorded window; 09-12, 09-13, 09-18, 09-24, 09-25, 09-29 and 09-30).

The 60-day decomposition at 09-30 20:41 gives no wash card. A 25% loss injected from 09-22 into the recorded PV reads not covered while the packs still fill at the recorded hours, and 28.4% (a warning) when the dimmer arrays fill later. Tests: `soilingChargeTaper.test.ts` (22: the 09-30 pattern, 48.4% → 0% with no alert;

a uniformly 25%-dimmer fleet still warns, full-pack days included; morning slivers cannot lift the baseline; the coverage bar inclusive; the recency window's edges and its clock; a pre-rain pool reads ≥ 12% with no alert and no wash card; the covering label on shortening days; cloud at both ends and a missing label;

completed hours and the fetch bound, wired through the forecast and the decomposition on a fixed clock; the hour's highest SoC, unknown SoC and the ceiling's sources; each Core on its own taper set with a late filler listed first; not counted, not voiced). `repairIssues.test.ts` (the card requires `recentCovered`). The F29 and realized-GHI decomposition fixtures move to the covering label. Harness: `scripts/mutate-v1187-1e.mjs` (47 mutants, 47 killed).

**v1.187.1 (planner morning surplus (cost ceiling)) — the cost ceiling's morning surplus is computed on a de-biased load.** The cost ceiling leaves room for Σ max(0, P50 PV − forecast load) from window close to +14 h.

The load forecast (the panel's hour-of-day history curve) ran above the measured load on every ledger night the status shows, 2026-09-23..29 (`load_err_frac` −0.29 to −0.43, the actual under the load P10 on all seven). The 09-29 ceiling of 77.7% bought ~18.9 kWh; the pool was full by 13:00 on 09-30 and ~9-12 kWh of PV was curtailed until ~16:00.

`buildCostSurplusLoad` (`nightChargeAdvisor.ts`; `index.ts` passes the ledger read, the hourly panel-load query and the local clock hour as callbacks) computes the surplus on a de-biased load, and the planner uses it.

- **Factor.** `costSurplusLoadFactor` is the median of `1 + load_err_frac` over the ledger's last `COST_SURPLUS_LOAD_LOOKBACK_DAYS` (14) days. It is capped at 1 and is 1 under `COST_SURPLUS_LOAD_MIN_SAMPLES` (5) nights. Above that it ramps in as `n / COST_SURPLUS_LOAD_FULL_SAMPLES` (10), with a floor of `COST_SURPLUS_LOAD_FACTOR_MIN` (0.6).
- **Builder.** It returns null (raw surplus) in resilience mode, with no morning hour, under five nights or at a factor of 1. A throwing ledger read counts as no nights. The load query runs only when a de-bias can apply; a failed or empty one leaves every hour on its forecast. A change is logged once.
- **Per hour.** `costSurplusLoadW` keeps the expected-value EV block whole and scales the rest. The result is never below that clock hour's least hourly-mean panel load over the trailing `COST_SURPLUS_FLOOR_DAYS` (7) days (`measuredHourlyLoadFloorW`, at least `COST_SURPLUS_FLOOR_MIN_DAYS` = 4 days), and never above the forecast. An hour with no floor keeps the forecast.
- **Use.** `debiasedCostSurplusKwh` uses the de-biased P50 (or the P90 stand-in) only where it is larger than the raw figure. It is never so large that the ceiling falls below the pack the resilience lift arrives at, unless the raw ceiling already sat below it. A `cushionShortfall` night keeps the raw surplus: there the arrival is derated below the requirement, and a stop bounded by it could fall under the cushion line the raw stop cleared. The force-charge stops at the ceiling.
- **Scope.** Cost mode only, `p50` / `p90` bases only; a long-gap night keeps its P10 pre-peak surplus. The P90 over-buy flag, the resilience requirement and setpoint, the islanded cushion, the solar model, the runway and every alarm read the forecast load as before.
- **Reporting.** Plan fields `costCeilingSurplusRawKwh`, `costSurplusLoadFactor`, `costSurplusLoadSamples`. New ledger columns `cost_surplus_kwh`, `cost_surplus_raw_kwh`, `cost_surplus_load_factor`, `cost_surplus_load_samples` (`costSurplusLedgerColumns`). When the de-bias widened the headroom, the rationale gives both figures.
- **Reconstructed.** On the 09-29 night (the hourly shape of the 09-30 band, P50 PV scaled to the recorded 20.55 kWh surplus) and the six rows scored before it that the status still shows (×0.793), the ceiling is 77.7% → 72.8%. On the 09-30 plan it is 76.1% → 71.2%. The deployed planner reads up to 14 nights, so its factor differs; the log line states it.
- **Tests.** `costCeilingLoadDebias.test.ts`, `ledgerCostSurplus.test.ts`:
  - the 09-29 night lowers;
  - few samples and a genuinely high load leave the plan identical;
  - the resilience bound holds, and a shortfall night (islanded and legacy) keeps the raw ceiling;
  - the builder's gates, fallbacks and local-hour floor;
  - the P90 stand-in;
  - long-gap and resilience modes are untouched;
  - two sweeps show that no ceiling, target or buy rises, no stop falls under a line it used to clear, and nothing on the resilience side moves;
  - the ledger round-trip.

  Harness: `scripts/mutate-v1187-1f.mjs` (53 mutants).

**v1.187.1 (lows: peer low side, ghost pack, ledger eviction, logging, wording) — a lower cell spread is not a fault; a removed pack's slot stays hidden across a restart; a full ledger keeps what alarmed; the retirement and boot-hold lines say what they did; no duration is claimed for a device with no data.**

(1) The peer cell-spread outlier (`peer-voldiff-`) was symmetric in |z|, so a pack whose spread was LOWER than its siblings' — a better-balanced pack, or the first to report after the knee relaxed while its siblings' readings were still knee values — was carded a warning (2026-09-30 14:00, 23 mV against a median of 51 mV at z 9.4; the best-balanced pack of five at the end of the charge).

`voldiff` is now one-sided like the thermal metrics: the low side is never `warnEligible` and is emitted at info with `annunciate: false`, `muteReason` `PEER_SPREAD_LOW_MUTE_REASON` and a detail that says it is not a fault — on screen only, not pushed, spoken, counted toward the condition or fed to the auto-tune rollups (`autoTuneCounts`).

The high side and SoC / SoH in both directions are unchanged; `vdiff-warn` / `vdiff-crit` judge every pack against fixed limits.

(2) v1.172.0's restart rail (nothing hides until the live packs move) held for the ghost too: after each restart a removed pack's frozen slot was projected for ~10 minutes — muted alerts on a pack that does not exist, HA's warning count one higher, stale `pack<n>_*` samples in the recorder and rows in the full cleared ledger, on every restart since v1.172.0 — and the hide line printed the boot instant as "frozen since".

A slot hidden by the repeated-serial rule is now a persisted ghost (`PackGhost`: its exact `packFingerprint`, the time its readings have stood unchanged since, and whether that time is an observed change; `pack-ghosts.json` beside the database, `PACK_GHOSTS_PATH` overrides, written atomically only on change, a failed write logged once and retried).

A slot whose reading in a new process is byte-identical to its ghost, while another slot carries its `packSn`, keeps the ghost's time (clamped to now), so the unchanged count and serial rules hide it on the first projection; any other reading is first seen "now" and retires the ghost; a malformed file or entry is ignored.

Only the serial rule's evidence is carried: a slot hidden by the count alone is what a pack that has stopped reporting looks like (a loose cable, a BMS that shut down), no alert stands for a hidden slot, and a restart was the only time it came back into view — so it is not recorded and keeps the v1.172.0 restart behaviour.

A ghost whose serial no other slot carries is not carried (and, its readings unchanged, is kept). The hide line reads `readings unchanged since <ISO>`, with `or earlier` for a first sighting.

(3) The cleared ledger, at its cap, evicted FIFO after one noise-flagged family (since v1.186.0, peer-voldiff alone, pushed episodes included), so 82-day-old rows that had pushed left while recent on-screen-only bench-spare rows stayed, and the pack-defective rows of a warranty pack sat behind 738 warnings.

Each row now records `pushed` and `rosterMuted` (`clearedRetention`: never annunciated on any tick, never pushed, and its id carries a serial the roster mutes when it cleared).

A tick on which the alert's Core has no settled roster mute does not count as annunciating (`rosterMuteUnsettledSns`: the panel roster not yet read in this process, or the Core part-way through its `OFF_PANEL_DEMOTE_TICKS` off-panel streak) — the streak restarts at 0 in every process, so an off-panel Core's standing alerts annunciated on the first ticks after each restart and, with restarts several a day, its rows rarely read as roster-muted.

The mute, the push and the speech are unchanged. Eviction: info → roster-muted warnings older than `CLEARED_ROSTER_MUTED_KEEP_MS` (30 days) → noise-flagged warnings recorded as not pushed → noise-flagged warnings → warnings that are not `isNeverMutedAlert` → warnings that are not `pack-defective-*` → any warning → the oldest overall.

Warranty evidence (`warrantyEvidence`: pack-defective rows, their Core's rows overlapping a pack-defective episode, rows carrying that pack's `sourcePackSn`) never leaves in the roster or noise tiers, and pack-defective rows leave after every other warning. Condition-muted rows (balancing, top of charge) are not roster-muted and stay FIFO: they are the record of whether a mute hid a real fault.

Rows written before v1.187.1 carry neither field and stay FIFO. (4) The defective-pack latch's automatic retirement was a bare `console.warn` — no time, no level, outside the structured log.

It is logged through a sink the alert monitor wires to its warn logger (`setDefectivePackRetireLog`: a pino line at level 40), naming the pack serial, Core, slot, chassis serial and confirmation date, whether it was the 48 h absence or the 90-day backstop, and the evidence snapshot (`defectivePackRetiredLine`); unwired it falls back to `console.warn`.

The confirmation time goes through `isoOrRaw` (the number itself outside the `Date` range — the file is validated only as a number, and a RangeError here escaped into `computeAlerts` on every tick, the record never deleted), and a sink that throws falls back to v1.140.0's `console.warn` of the record, so a log line never blocks the retirement or the tick.

The quiescent `pack-defective-` emission's confirmation date, which had the same throw on every tick the pack was present, uses the same formatter. (5) The boot yellow and red hold lines named nothing, and a hold that ended below its level was dropped without a line (2026-09-30 06:32:58).

Each hold line now names what it holds (`describeFingerprint`), and a hold that ends below its level writes one line: `boot yellow dropped after N s — cleared inside the hold, not spoken (…)` on a fall to green (every warning seen in the hold), `boot red dropped — the level fell to <level> inside its one-tick confirmation; not spoken (…)`.

A rise from a held yellow to red is not a drop; a hold adopted by `adoptLevel` ends without a line.

(6) The offline alert read `lastDataAt = 0` (no data since the add-on started) as Infinity minutes and asserted "no telemetry for over 30 minutes — the device has lost its EcoFlow cloud (enhanced) connection … usually recovers … power-cycle" three seconds after start-up.

With no data this session it now says the device has not reported since the add-on started, for how long EcoFlow has reported it offline when the session saw the transition (`onlineChangedAtMs`), or that it has been listed offline since the add-on's first device list and for how long (`ConnectivityContext.perDevice.firstListedAtMs` from `SnapshotStore.firstListedAt`), and that the cause is not known.

A device with REST data but no MQTT states its last data.

Whether it has reported is decided from data (a last source or MQTT time in the store, or the device's `lastTelemetryAtMs` / `lastQuotaAtMs`), never from `lastUpdated`, which a bare MQTT `/status` flip also bumps — a device whose only traffic was one online/offline flip read "Last data 0s ago via REST. Just dropped", and half an hour later the cloud-cause hint. Id, severity, priority and annunciation are unchanged.

Tests: `peerSpreadLowSide.test.ts`, `packGhostRestart.test.ts` (pure rule and two `SnapshotStore`s on one file), `clearedLedgerRetention.test.ts`, `defectivePackRetireLog.test.ts`, `broadcastBootHoldLog.test.ts` (the real broadcast monitor, HA mocked, one alert set per tick), `offlineNoDataWording.test.ts` (including two `SnapshotStore`-driven cases), `v1187_1gWiring.test.ts` (the real alert monitor: cleared-row stamps, eviction at the cap, the warn sink, the listing time), `v1187_1gRosterWarmup.test.ts` (the real alert monitor across a boot: roster unread, then each off-panel streak).

Harness: `scripts/mutate-v1187-1g.mjs` (93 mutants; 105 with the log-review lows below); `scripts/mutate-absence-evidence.mjs` (three anchors) and `scripts/mutate-pack-presence.mjs` (one) re-pointed.

**v1.187.1 (log review 09-30: four lows) — a balancing spread between 85% and 95% whose dips under the line last less than `VDIFF_KNEE_RELAX_MS` is bounded; a corrupt rest or cleared row cannot quiet an alarm or stop the tick; a failing pack-ghosts save is backed off.**

(1) Between `VOL_DIFF_PLATEAU_SOC_PCT` (85%) and the 95% quiet line no top-of-charge session runs, so the critical-line clock (`critSinceMs`) is the balancing mute's only bound, and `advanceVdiffKnee` ended it on every reading under 50 mV: a balancing spread alternating 95 / 45 mV every ~180 s at 90% was held silent with no limit (0 of 90 critical ticks loud in an hour), against the "up to 20 minutes from the first crossing" `soundedCriticalHeld` documents. v1.187.0 caught it incidentally when a restart landed on a high reading (the onset seed).

The persisted knee session removed that catch, since the file held the latest crossing (a restart on a high reading) or no entry (on a low one).

On the plateau the episode now ends only after an unbroken `VDIFF_KNEE_RELAX_MS` under the plateau line, readings under 50 mV included, as the 50-89 mV band already did; off the plateau it ends at once, as before.

The fault annunciates on the first critical reading at or past `VDIFF_KNEE_MAX_MUTE_MS` from its first crossing ("First reached the critical line N minutes ago."), and the file holds that crossing through the low readings, so a restart on either reading stays loud.

A clock seeded from a persisted onset (`vdiffKneeSeed`; never seen in the process, `lastSeenMs` null) still ends on a first reading under 50 mV, as in v1.187.0: kept, a day-old onset made the next day's benign knee sound inside the restart's first five minutes.

At the top of charge an alternating spread now meets the episode bound and the session bound on the same reading (the 100 / 45 mV fixture reads "First reached the critical line 20 minutes ago." where it read "Did not relax at the top of charge."); the session alone still bounds a spread whose dips end the episode (two 45 mV balancing readings between 100 mV crossings).

The recorded days with top-of-charge spreads (2026-07-23, 07-28, 09-18, 09-25 and 09-29, every pack, replayed through `computeAlerts`) give the same critical and annunciating ticks before and after, and the 09-29 knees, the 07-28 knee and the two-knee rest replays stay silent.

(2) `loadClearedLog` accepted any object as a row's `alert`, and the never-muted eviction tier calls `isNeverMutedAlert`, which reads `id.startsWith`: a hand-edited or corrupt row with no string id threw in the tick on every clear at the cap (the live ledger sits at its 1500-row cap with no info rows), aborting the tick before its pushes or re-sending one "Resolved" push every tick.

A row is now kept only when its alert's `id` and `severity` are strings; the never-muted tier treats a non-string id as not never-muted (the row leaves with the ordinary warnings), and `warrantyEvidence` reads it as no id in its scan and in its predicate.

(3) `restoreVdiffKneeSessions` restored any finite past rest, so a corrupt one (0, negative) ended a running session on the first reading under 50 mV after the restart and granted the next crossing fresh graces.

A rest is now restored only when it is coherent (`vdiffKneeRestCoherent`): `graceFromMs` set and the rest begun after it, and after `critSinceMs` while an episode stands — under (1) the episode outlives the first `VDIFF_KNEE_RELAX_MS` of a rest, so requiring no standing episode would drop the rest after every knee for those five minutes, and two benign knees 30 minutes apart with a restart 10 minutes after the first would sound — and begun less than `VDIFF_KNEE_MAX_MUTE_MS` before the file's last reading.

Otherwise it starts over at the restart (fail loud), and the corrected value is written on the first tick.

(4) A failed `pack-ghosts.json` save was retried on every DPU projection with no backoff (`hidePhantomPacks` runs on every MQTT delta, ~1 Hz per Core): a synchronous temp write and rename on the alarm loop for as long as `/data` was full or read-only.

A save pending only from an earlier failure is now retried at most once per `PACK_GHOSTS_RETRY_MS` (60 s; at once after a backward clock step); a ghost change still saves at once; the log line says "retrying at most once a minute".

Tests: `cellSpreadEndOfChargeKnee.test.ts` (95 / 45 mV balancing at 90%, either reading first: silent inside the bound, loud within 20 minutes of the first crossing plus one reading and on every crossing after; an 18-minute relaxed run at 90% starts a new episode; the session alone bounds the end-of-charge grace when the dips end the episode; the pure state machine),

`cellSpreadKneeSessionRestart.test.ts` (the 90% fault restarted on a 45 mV and on a 95 mV reading stays loud, the file holding the first crossing; a coherent rest restored, one beside a standing episode restored, and 0, negative, before or at the session's first crossing, before or at the episode's, 20 minutes old, or with no session not restored; two benign knees with a restart 10 minutes after the first stay silent),

`cellSpreadKneeRestart.test.ts` (a seeded clock ends on a first reading under 50 mV and survives one at 70 mV),

`cellSpreadKneeSessionMonitor.test.ts` (the episode ends after five minutes under the line before the restart), `clearedLog.test.ts`,

`clearedLedgerRetention.test.ts` (corrupt rows: no throw, evicted with the ordinary warnings, no one's evidence),

`packGhostRestart.test.ts` (a failing writer on 1 Hz projections: one attempt per minute on the minute, a ghost change at once, a backward clock step, recovery). Harness: `scripts/mutate-v1187-1.mjs` xxxvii-xlix ((1) and (3)), `scripts/mutate-v1187-1g.mjs` xc-ci ((2) and (4); `clearedLog.test.ts` joins its subset), and `scripts/mutate-v1187-a.mjs` xviii, xix and xlviii re-pointed (xlviii now ends the session with the relaxed episode's reset).

**v1.187.2 — the knee session runs across the whole plateau; a seeded critical-line clock ends on any reading under 50 mV until a reading at the line confirms it.**

(1) Between `VOL_DIFF_PLATEAU_SOC_PCT` (85%) and `VOL_DIFF_PLATEAU_QUIET_SOC_PCT` (95%) no session clock (`graceFromMs`) ran, so the episode clock (`critSinceMs`) was the balancing mute's only bound there, and v1.187.1 ends that clock after an unbroken `VDIFF_KNEE_RELAX_MS` under the plateau line.

A balancing spread whose dips last that long — 95 / 45 / 45 mV on a ~180 s BMS cadence, 95 / 45 mV with one reading missed, 95 / 70 / 70 mV — restarted the 20-minute bound on every crossing and was never announced (0 loud critical ticks in 3 h), where at 95% or more the session bounds the same shapes at 20 minutes.

`advanceVdiffKnee` now runs the session across the plateau: it starts on the first critical-line crossing at `packSoc ≥ VOL_DIFF_PLATEAU_SOC_PCT` (`graceFromMs ??= critSinceMs ?? now`), is cleared by a reading below `VOL_DIFF_PLATEAU_SOC_PCT` (a missing SoC still does not clear it), and by a seen rest (`quietSinceMs`: an unbroken `VDIFF_KNEE_MAX_MUTE_MS` of readings under 50 mV), which now runs anywhere on the plateau.

`vdiffCritMute` is unchanged: its balancing branch already honoured the session at any SoC, and both graces still apply only at ≥ 95%.

The shapes above annunciate on the first critical tick at or past `VDIFF_KNEE_MAX_MUTE_MS` from the first crossing — at most one reading later — and on every critical tick after it, in-process and across a restart (the knee-session file carries `graceFromMs`).

Consequences, each in the fail-loud direction: a session begun lower on the plateau bounds the top-of-charge graces from that first crossing (a crossing at 90%, no rest, then 95 mV at 97% on a 600 W charge annunciates at once instead of earning a fresh 5-minute charging grace).

A second crossing between 85% and 95% without a seen 20-minute rest is a second knee of the same session (an 18-minute rest at 90% annunciates on the next balancing crossing past the bound, a 21-minute one earns a new session).

And a session seeded from an onset at most `VDIFF_KNEE_GAP_CARRY_MS` old (`vdiffKneeSeed`, the fallback when the knee-session file holds no entry) is kept through readings under 50 mV between 85% and 95%, as it already was at the top. When the session bound speaks below 95%, the note reads "First reached the critical line above 85% charge N minutes ago."

("at this top of charge" at ≥ 95%; a reading with no SoC takes the plateau wording). Replayed through `advanceVdiffKnee` and `vdiffCritMute` on the 20 s tick, the recorder's 2026-06-25 → 09-30 rows (24 packs; with and without stream charge evidence) give 0 changed loud ticks.

No pack reached the plateau critical line between 85% and 95% in that period, so the change acts only on shapes the recorder has not yet seen (on that replay the session clock is the same tick for tick before and after).

Residuals, each in the fail-loud direction and each the top-of-charge rule extended to the plateau: a two-hump knee whose first hump reads 85-94% (a Core whose displayed SoC lags its packs at the end of a charge) and whose spread stays at 50-89 mV between the humps, without a 20-minute rest, sounds on the second hump.

A single reading at 85-94% between two knees no longer ends the session. And a pack that stays at or above 85% overnight, with a reading gap at least every 20 minutes (a gap restarts the rest), keeps the day's session into the next day's knee.

None occurs in the recorder (2026-06-25 → 09-30, with gaps injected every 5-19 minutes: 0 changed loud ticks; healthy packs read no spread of 70 mV or more between 85% and 95%). The note is chosen by the current reading's SoC, so a session begun lower is announced "at this top of charge" once the pack reads 95% or more.

A seed is confirmed by any reading at the line: a day-old onset whose first readings back are 50-89 mV is confirmed by the next crossing, benign or not, and announces "First reached the critical line N minutes ago." from the onset (fail loud, as in v1.187.1 and in-process; a different pack in the slot is seeded from the same onset), and a confirming crossing hidden by a second outage leaves the next reading under 50 mV to end the seed, as an in-process reading gap of the same length does.

Unchanged: a reading below 85% ends the session and the episode, and below the plateau the balancing mute has no time bound (v0.29.0), so a balancing spread whose SoC reads 85 / 84% in turn is held as before (0 loud ticks in 3 h, before and after).

(2) The seeded-clock reset (v1.187.1) applied only to the first reading after a restart (`prev.lastSeenMs == null`): a first reading at 50-89 mV on the plateau kept a seeded onset — perhaps a day old — and the readings under 50 mV after it did not end it for `VDIFF_KNEE_RELAX_MS`, so a benign crossing in that window annunciated at once ("First reached the critical line 1443 minutes ago.").

`VdiffKneeState.critSeeded` is set by `vdiffKneeSeed`, cleared by any reading at or above `vdiffCritMvFor(packSoc)` (the critical confirmed) and whenever `critSinceMs` is cleared; while it is set, any reading under `VOL_DIFF_CRIT_MV` ends the episode.

It is written to `vdiff-knee-state.json` with the clock (`critSeeded: true`, present only while set; a change of the mark alone is a write; a non-boolean value makes the entry malformed) and restored with it (a mark with no clock is dropped).

An entry written by v1.187.1 carries no mark: a seeded clock it wrote is restored as one a process saw, as v1.187.1 itself restored it. The restore reads every unmarked clock on file as one a process saw, so written without the mark a day-old onset came back from a second restart unmarked.

Written as none (the first draft of this release, caught in review), a second quick restart lost the clock outright — the onset is pruned on the first tick back, since the critical is absent while the seed is unconfirmed — and the fault the onset named opened a fresh 20-minute mute.

Tests: `cellSpreadPlateauSession.test.ts` (hi / lo / lo at 85, 90 and 94% in each phase, a missed reading, hi / 70 / 70, the 97% control, 90% → 97%, a 20-minute rest, a reading at 84% against 85%, the graces bounded from a plateau session, the note at exactly 95%, at 94% and with no SoC, the state machine),

`cellSpreadKneeSessionRestart.test.ts` ((h) hi / lo / lo at 90% restarted on a 45 and on a 95 mV reading; (i) the unconfirmed seed is written with its mark and a reading under 50 mV after a second restart ends it;

a second quick restart keeps a seed its next crossing confirms (95 / 70 mV at 90%, an outage of 71 minutes, a second restart one tick later: loud from the onset); a seeded session is written and still bounds the mute;

the mark is cleared on file on the tick it is confirmed, a mark with no clock is dropped and a non-boolean one is malformed; (j) an upgrade from v1.187.1 mid-fault — a 90% entry holding only the episode clock — starts the session from that clock;

(k) a session clock on file later than its episode's first crossing cannot quiet the episode's own bound; (g) and (e) updated for the plateau session),

`cellSpreadKneeRestart.test.ts` (a day-old onset whose first reading back is 70 mV; a confirmed seed kept through a dip; a critical still standing after an outage longer than the carry starts its session from its onset (hi / lo / lo at 90% stays loud); a seeded session kept through a reading under 50 mV; the `critSeeded` state machine),

`cellSpreadEndOfChargeKnee.test.ts` (its 85-95% cases updated: they had encoded "no session below 95%"). Harness: `scripts/mutate-v1187-2.mjs` (23 mutants; xix-xxi pin the invariant `critSeeded` ⇒ `critSinceMs`, which no alarm reads, through the state-machine test); `scripts/mutate-v1187-1.mjs` xxviii and xxxviii-xl and `scripts/mutate-v1187-a.mjs` xviii, xix, xlviii-l, lix-lxi and lxvi re-pointed.

Two `mutate-v1187-a.mjs` mutants survived the plateau session and are now killed on the states that still depend on them: iv (no episode duration bound — every state the process writes has `graceFromMs ≤ critSinceMs`, so the session bound comes due first; the episode bound alone holds a file that inverts them, (k)) and li (the session from the crossing tick rather than the episode's first crossing — the two differ only for an episode clock older than its session, a v1.187.1 entry at 85-95% or a confirmed seed, (j) and the still-standing critical above). `cellSpreadKneeSessionRestart.test.ts` joins that harness's subset.

**v1.187.3 (alerts and announcements) — the EMS band is a notice, not an alarm, and its band is recorded; the peer cell-spread auto-tune is re-earned under the v1.187.1 rule; a "[Low]" push still dismisses its card; a settled green after a restart is spoken.**

(1) `ems-volt-<SN>` compared `batVol` with EcoFlow's `emsParaVolMin/Max`. That band is 2.3-3.0 V wide, around a reference voltage the Core reports in the same ~5-minute backend block as `batVol`. At rest the reference sits within about 40 mV of `batVol` (two live snapshots, 2026-10-01), and across the cleared ledger the band ranges from 81.6 to 112.4 V.
- The rule raised a warning with no `source` or `priority`, so `priorityOf` made it ISA High. It raised the yellow, was spoken in both passes and was pushed after the default 60 s.
- On 2026-10-01 13:25 it was the one audible alarm of a Core's top of charge: 108.948 V, 0.45 V below a 109.4-112.4 V band. The highest cell was 3.494 V, 106 mV under `CELL_OVP_CRIT_MV`. That charge's `vdiff-warn` and `peer-voldiff` were already quiet.
- From 08-25 to 10-01 there were 33 home-Core episodes in three classes: night grid-charge onset above the band, evening load steps below it, and top of charge below it. `batVol` was 102.3-109.3 V and the highest cell ≤ 3.512 V. 23 lasted one backend report (298-303 s), so no push debounce could filter them, and auto-tune could not either (riseCount 5).
- It is now info, `priority: 'low'`, `audible: false`. It stays on the card, sits below the push minimum, and is never counted in or voiced by the broadcast condition.
- New title: "Pack voltage swing outside EMS band". The detail says whether `batVol` is below or above the band, that the band follows the Core's voltage and is refreshed about every 5 min, and that it is not a voltage limit (cell overvoltage at 3.60 V). Spanish title: "Oscilación de voltaje fuera de la banda del EMS".
- `cell-ovp-*` and `dpu-err-*` are unchanged.
- Cleared `ems-volt-*` rows keep the warning eviction tier (`CLEARED_INFO_KEPT_AS_WARNING_PREFIXES` in `pruneOldestNonSignificant`). At the cap the info tier is nearly empty, so as info each row would leave on the next clear, and v1.187.1 counts these rows as warranty evidence.

(2) The recorder stores `ems_para_vol_min_mv` / `ems_para_vol_max_mv` beside `bat_vol`. They are in mV as projected (the pack-cell idiom), so a band move lands when it happens rather than at the 5-minute heartbeat. That is about one row per Core per backend report. Until now the band had no series on any release.

(3) `TELEMETRY_FAMILY_BASIS` gains `peer-voldiff` (basis `peer-voldiff-high-side`).
- v1.187.1 muted low-side cell-spread outliers, but the short pairs written before that still replayed.
- On 10-01 the family stood at 35 rises / 28 short-clears = 80.0%, exactly Rule 2's cutoff. Three low-side pairs were the margin: 32/25 = 78.1% without them.
- Lines of the family without the basis are no longer replayed, which can only lift a demotion. Rule 2 re-latches from current-rule events after 10 rises.
- The boot line now names what each basis set aside (`rebasedReplayLine`, `TELEMETRY_BASIS_DROPPED`). Before, it gave the MPPT reason for every family.

(4) `shouldSendResolve` qualifies the source severity a fire was dispatched at (`notifiedSeverity`), never the auto-tuned tier. `notifiedEffectiveSeverity` and `lastDispatchEffectiveSeverity` are removed.
- Evidence: a "[Low] Cell-voltage spread — peer outlier" was pushed at 13:16 and cleared at 13:26, and its HA drawer card was still standing at 19:11.
- The boot orphan sweep had always resolved such fires from the record's source severity, so both paths now agree.
- An ISA priority turned off since the push still suppresses the resolve in dispatch.

(5) `isRestartRecovery`: inside the post-restart warm-up, a green is announced as an ordinary transition, instead of adopted as a continuation, when:
- a heard baseline exists;
- the green has stood `CONDITION_CLEAR_DWELL_MS` **on a settled alert set**, measured from the later of `greenSinceMs` and the alert monitor's settled stamp (`AlertMonitor.alertSetSettledSince`, handed to the broadcast as `BroadcastMonitorOpts.alertSetSettledSince` in index.ts). An absent or throwing reader, or a stamp that is not a finite number, counts as not settled.

The stamp (`alertSetTrusted`) is set at the publish of the first set in a run of trusted sets. Any pass whose set is not trusted clears it before its first publish. A set is trusted when all of these hold:
- the store hydrated;
- every worker/NWS feed's value in the set is a delivery computed on a hydrated store (`AlertFeedRead.warm`, read with the value);
- the live alarms were computed at least `BOOT_RESET_ONSET_DEBOUNCE_MS` (3 min) after the first poll;
- no in-memory onset clock is withholding a fault (`alerts.debouncedOnsetsPending`). That covers an inverter error or SHP2 source error inside its 3-minute window (both critical), an MPPT string error, and a backup pool unknown for under 15 min, which withholds `reserve-alarm-blind`.

Those clocks restart at zero in every process. So a fault that stood before the restart is absent after it for one window, which is as long as the green's dwell.

Until the green has stood its dwell on a settled set it is held like any de-escalation, with one log line. If the warm-up ends first, it is adopted silently as a continuation, which is the pre-v1.187.3 outcome. (seam review) When a condition above green has been spoken since the boot, it is announced then instead, as an ordinary transition. The recovery ends the continuation baseline (`continuationBaseline`), so the all-clear is spoken once and a later warning in the warm-up is spoken as new.
- After the 2026-10-01 19:20 deploy, the heard yellow standing at the first tick was adopted as a continuation, then cleared, and its green was adopted silently at 19:23:47.
- A green transition always follows a level committed since boot, because the first tick joins green silently. So the rule also covers a green after a red spoken after the restart, and, under a heard green baseline, a yellow spoken after the restart and then cleared.
- Unchanged: a yellow at or below the baseline, and the silent boot green.

(log review) Two more ways a green could be announced over a fault still standing after a restart:
- A cell-spread critical that sounded before the restart.
  - `soundedCriticalHeld`'s record (`soundedCritFps`) lived only in memory, so a `vdiff-crit` muted again by its knee mute after the restart, or absent between two readings, held nothing: a boot-transient warning adopted below the heard red cleared, and the green was announced as a recovery with the critical's card open (`allClearSpeechBlocked` reads `annunciate`).
  - The record is now written to `broadcast-last.json` (`soundedCrit`) when its set changes and at most every minute while it holds anything, and restored before the first tick (`restoreSoundedCriticals`): entries at most `SOUNDED_CRIT_RESTORE_MAX_AGE_MS` (60 min, `VDIFF_KNEE_GAP_CARRY_MS`) old, stamped at the boot, whatever the condition record says.
  - A status file written before v1.187.3 seeds the criticals of the red announcement on record under a heard red.
- A failed first NWS fetch. With NWS enabled, `stormPrepAlerts` returned `[]` and cached it for 10 minutes when the fetch failed with nothing cached, so the storm-prep feed read as a delivery and the set as settled. It now throws and caches nothing, so the feed stays cold until a fetch succeeds. A successful fetch with no alerts is still `[]`.

(seam fixes) Five smaller gaps in those two fixes:
- A green held inside the warm-up by a restored sounded critical now has its recovery decided even past the warm-up (`deescalationHold.soundedHeldInWarmup`). The restored absent hold (7 min from the boot) plus the dwell (3 min) ended exactly at the end of the 10-min warm-up, so the green was spoken as an ordinary transition with the alert set never settled. It is now spoken only as a recovery on a settled set, and otherwise adopted silently, as the same restart without the record does.
- The fallback seed for a status file written before v1.187.3 keys on the committed red on record (`conditionLevel`), not on a heard one. The hold demotes the heard flag exactly while a sounded critical is muted, so the upgrade restart inside such a hold seeded nothing.
- The file keeps a restored entry's own last-present time until the critical is present again (`soundedCritRestoredAt`); the boot stamp is for the hold only. Written back at the first tick, it renewed an absent critical at every restart, so restarts under 7 min apart kept it restorable for ever. The 60-min bound now counts from when the critical was last present.
- Only cell-spread criticals are written, refreshed, restored or seeded (`soundedCritPersists`), the only ones that can hold after a restart. Persisted, a standing critical whose fault code alternated rewrote the file on every flip, and every minute while it stood.
- `getNwsAlerts` backs off a failed fetch for `NWS_ALERTS_FAILURE_BACKOFF_MS` (2 min), answering inside it as the failure did, so the storm-prep feed stays cold. Concurrent callers share one request. Before the first success every 20 s monitor pass had sent a request.

(seam review) Two gaps in the first of those, and an older one beside it:
- The mark was set for any sounded critical holding a green inside the warm-up, including a cell-spread red heard after the restart. Its green, due past the warm-up, was decided on one tick and, on an unsettled set, adopted silently and recorded as heard, so the cleared critical stayed the last words. Only a critical restored or seeded at the boot and not released since now marks the hold (`bootSoundedFps`).
- Past the warm-up the decision is no longer made on the due tick alone. It waits up to one more `CONDITION_CLEAR_DWELL_MS` for the green to stand its dwell on a settled set, as the warm-up path would. A settled stamp reset by one transient onset (an inverter error, an MPPT string error, a backup pool briefly unknown) 30 s before the due tick had silenced the all-clear.
- A green still held for its recovery when the warm-up ends is no longer adopted silently when a condition above green has been spoken since the boot (`lastConditionPlayedLevel`): it is announced as an ordinary transition, with the all-clear speech gate, quiet hours and the storm gates still in force.
  - A red heard after the restart that cleared on a set that never settled had kept its green unspoken.
  - The settled-set gate still holds it for the whole warm-up, by which time the 3-minute restarted onset debounces (dpu-err, shp2-src-err, mppt-err) have run — but not the backup-pool-unknown clock (`RESERVE_BLIND_AFTER_MS`, 15 min, in memory and restarted at every boot), so a green announced between the end of the warm-up and boot + 15 min could precede a reserve-blind warning that stood before the restart.
  - `lastConditionPlayedLevel` is set only by a verified, fully delivered play, so a red delivered as the tone-only fallback (spoken render failed) or only to the SIP cordless did not count here. Both are fixed in v1.187.4 (`restartQuestionOpen`, `conditionAudibleSinceBootLevel`; below).

Tests:
- `emsBandNotice.test.ts`: the 10-01 frame through `computeAlerts` and through the real alert monitor, and the same frame with a cell at 3.600 V.
- `recorderEmsBand.test.ts`.
- `clearedLedgerRetention.test.ts`: two tests added.
- `peerVoldiffTelemetryRebase.test.ts`.
- `demotedPushResolve.test.ts`: the real alert monitor, covering the Rule 2 demotion, the resolve and the priority-disabled exception.
- `restartRecoveryAllClear.test.ts`: the real broadcast monitor, HA mocked with undici MockAgent, restarts on shared state files, plus a one-line pin of the index.ts wiring.
  - (log review) A heard red from a `vdiff-crit`, a restart, the warning and the knee-muted critical, then the muted critical alone on a settled set past the dwell: no green transition, and the genuine clear spoken after the absent hold and the dwell.
  - Also: absent between readings after the restart (held the absent hold from the boot); muted already at the restart (no heard baseline, the red-replay evidence cleared); loud longer than the restore bound; past the restore bound; released before the restart; a status file written before v1.187.3, under a committed red and below a committed yellow; and `restoreSoundedCriticals` itself.
  - (seam fixes) A green held by the restored absent critical until past the warm-up: adopted silently on a set that never settled, a recovery on a settled one. A sounded critical that first holds a green after the warm-up (an ordinary transition).
  - The upgrade restart inside a hold (a committed red made unheard). A seed of another family's critical. Restarts 5 min apart for an hour with the critical gone (the file keeps when it was last present, and the bound ends the restore). A restored critical present again.
  - A future last-present time. A standing inverter error whose fault code flips (no write on a flip or every minute). `soundedCritPersists`. (seam review) A cell-spread red heard after the restart and cleared inside the warm-up (its all-clear spoken on its due tick past it, on an unsettled set).
  - A restored critical released and back loud (the replay muted) and a restored critical held by a policy mute while another holds (no mark either way). A restored critical that first holds a green after the warm-up.
  - A settled stamp reset 30 s before the due tick (a recovery within the extra dwell). An inverter-error red heard after the restart whose green is still held when the warm-up ends (announced then).
- `stormPrepUnknownFeed.test.ts` (log review): api.weather.gov mocked with undici MockAgent. A failed first fetch leaves the storm-prep feed cold (through a real `LastGoodFeed`) and the set unsettled; a failure is not cached; a successful empty fetch is `[]`; after a success a failure serves the last good feed. (seam fix) Inside the backoff no request is sent and the answer is still unknown (the alerts route too); NWS is asked again once it has elapsed; concurrent callers share one request; `nwsAlertsBackingOff`.
- `restartRecoverySettledSet.test.ts` (review): the real alert monitor and the real broadcast monitor on one real SnapshotStore, wired as index.ts wires them. Covers the review's dpu-err replay (an onset restarted at boot, a pass held on a slow feed across the jump), a feed landing after the green began while another feed holds its pass, a fault starting while the green stands, and a pool unknown under 15 min. Pure tests cover `alertSetTrusted`, `debouncedOnsetsPending` and `AlertFeedRead.warm`.
- `peerSpreadTopOfChargeAudible.test.ts` now uses a `dpu-imbalance` warning as its other warning.
- `mpptFamilyTelemetryRebase.test.ts`, `owedResolveAfterMute.test.ts` and `alertResolveEvidence.test.ts` move to the new contracts.

Harness: `scripts/mutate-v1187-3h.mjs` (99 mutants, 99 killed after the seam review: Q-vi..Q-xi and L-i, L-ii new, Q-i..Q-v and B-xi re-pointed; 91/91 after the seam fixes, with Q-i..Q-v, D-i..D-iv, K-i..K-vi, P-xv and N-iv..N-ix new and B-xi, P-ii, P-iv, P-viii and P-ix re-pointed; 69/69 after the log review, 52/52 after the review, 31/31 before it). `scripts/mutate-v1187-b.mjs` (52/52) was re-run after the seam fixes and after the seam review. `scripts/mutate-v1187-b.mjs` and `scripts/mutate-alert-monitor.mjs` had one anchor each re-pointed in the review and were re-run. `scripts/mutate-v1187-c.mjs` was re-run in the first round on its changed subset (41/41).

---

