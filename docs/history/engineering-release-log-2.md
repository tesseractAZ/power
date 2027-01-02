> [!NOTE]
> Historical, and frozen: part 2 of 2 of the engineering release log that was section 2.6 of chapter 10
> in the single-file manual, moved here unedited. A later release may have superseded what an entry says:
> the v1.161.0 entry, for example, raised the reserve-write ceiling to 90 %, and it is now 50.
> Current behaviour is in the [engineering reference](../reference/README.md), and what each release
> changed is in the [CHANGELOG](../../ecoflow_panel/CHANGELOG.md). Part 1 is [engineering-release-log-1.md](engineering-release-log-1.md).
> This file is not part of the printable manual.

**v1.187.3 (ledger and tooling) — `delivered_kwh` is measured into the Cores, the buy de-bias learner reads one basis, the plan reports the learner's state, and the release job's best-effort docs steps can no longer cancel the Release or seal a truncated document.**

(1) `delivered_kwh` was window grid import minus the concurrent house load over the hold span (`actuatedDeliveredKwh`), which assumed the house ran on the grid for the whole hold.

On 2026-09-30 the pool opened at 74% against the 50% reserve, so the SHP2 carried the house from the pack from 23:00 until the just-in-time force-charge at 03:18 and again after its 04:32 OFF: 15.5 kWh of load with no import.

The row would have recorded 4.71 kWh against 20.34 kWh on the source channels (the Cores' AC input 20.25, the pool 55→76%). `deliveredIntoCores` (nightLedgerScoring.ts) now integrates the charging part of the house panel's source channels (`src{n}_w` > 0) over `deliveredHoldSpan`.

The channels are those the hold recorded (`SOURCE_CHANNEL_SLOTS`, at least one sample inside the hold) plus any slot connected at capture (`houseConnectedSlots`), so membership ~16 h after the close — a Core unplugged by then, or a quota without the sources subtree — cannot drop a channel that charged.

It is NULL, with a `Delivered:` clause in `score_notes`, when no channel recorded anything and no Core is connected, when any channel covers less than 0.9 of the hold (the worst channel, as `actual_pv_kwh`'s per-core gate; a connected Core whose channel recorded nothing counts as dark), or when the total exceeds the covered `grid_home_w` import over the hold by more than 5% + 0.5 kWh (`DELIVERED_IMPORT_SLACK_FRAC` / `DELIVERED_IMPORT_SLACK_KWH`).

On nights the house rode the grid all window the two methods agree to within ~3% on 09-24 (23.64 → 24.26 kWh) and 09-28 (46.26 → 47.41) and ~10% on the small 09-29 night (7.23 → 7.93). New ledger column `delivered_basis` (`source-charge`, `DELIVERED_BASIS`), written together with `delivered_kwh` (`deliveredLedgerFields`); rows captured earlier keep their value with a NULL basis.

(2) `calibratedBuyDebiasFactor` admits only rows on `DELIVERED_BASIS`. Earlier rows are counted in its new `setAside`, never samples, and the `UNMEASURED` log line (`buyDebiasUnmeasuredLogLine`) names the count; the learner reports `default` until seven nights on the new basis exist. It stays announcement-only and floored at 1.0: no reserve write or force-charge reads it.

(3) `buildNightChargeInputs` copied only `buyDebiasFactor`, so `plan.buyDebiasBasis` / `plan.buyDebiasSamples` always read `default` / 0 (the 09-30 log counted 6 eligible nights); both are now carried through.

(4) images.yml's docs steps were `continue-on-error` with no timeout, and `continue-on-error` covers a step that fails, not one that hangs: on the v1.187.1 run `apt-get update` stalled on a mirror from 17:46:07Z until the 6 h job limit cancelled the job at 23:46:59Z, skipping 'Create GitHub Release'.

The release job is bounded at 45 min, above the sum of its steps' bounds (pandoc 6, .docx 5, LibreOffice 10, .pdf 5, Release 10 min); `apt-get` runs under `timeout` with `Acquire::Retries` and http(s) timeouts, and the docs tools under `timeout`; the Release step is bounded and not best-effort, gated on the Release gate alone.

Because a bounded step can be killed mid-write, a document is attached only when its build step's own `outcome` is `success` and the file is non-empty, and the .pdf is rendered only from a .docx that built. CI's `docs-docx` gate has the same bounds and a 30-min job limit. `check-mutant-anchors.mjs` reads `.yml` / `.yaml` targets.

Tests: `ledgerDeliveredIntoCores.test.ts` (the 09-30 shape, the bypass shape, the channel set, every withheld case, the 0.9 line, the import bound and its slack, the house panel's slots, the ledger fields, the assembly), `ledgerDeliveredBasis.test.ts` (the column's round trip, the capture chain from a two-panel SnapshotStore to the learner, the recorder's per-entry channels, the UNMEASURED line), `buyDebiasCalibration.test.ts` (basis set-aside; deps → `buildNightChargeInputs` → plan), `ledgerScorerAssembly.test.ts` (the tail and legacy spans on the new measurement), `workflowTimeouts.test.ts` (the bounds, and the Release step's own script run against a stub `gh`).

Harness: `scripts/mutate-v1187-3i.mjs` (48 mutants, 48 killed); anchors re-pointed in `mutate-v1187-d.mjs`, `mutate-audit-f7-f12.mjs` and `mutate-audit-round2.mjs`.

**v1.187.4 — the restart question stays open until the restarted onset clocks have run; "audible since the boot", not "played without an error"; an unheard return is spoken; the pool-unknown onset survives a restart; a stale condition retry is dropped.**

(1) A green under a heard restart baseline is a restart question (`recoveryCandidate`) while `restartQuestionOpen` holds: until `LONGEST_RESTARTED_ONSET_MS + RESTARTED_ONSET_HOLD_MARGIN_MS` (15 + 1 min) after the broadcast monitor's boot (and at least the warm-up), and past that, on a set settled by then, for one more `CONDITION_CLEAR_DWELL_MS`.

`LONGEST_RESTARTED_ONSET_MS` (alerts.ts) is the longest onset window whose clock restarts in a new process: `RESERVE_BLIND_AFTER_MS`, beside the 3-minute device-error debounces. The margin covers the panel's first projection landing seconds after the boot and the withheld alert reaching the published set only at the alert monitor's next pass (every 20 s).

While the question is open the green is held until it has stood its dwell on a settled set (a recovery, announced).

When it closes with the green still held, it is announced as a transition if a condition above green has been audible since the boot or the set is settled at that moment (review: a set that settled just past boot + 16 reopened the question for its dwell and then closed on the trustworthy set in silence), otherwise adopted silently.

That decision waits while a broadcast is in flight or queued (`realAudibleInFlight`) or a SIP outcome is pending (`sipOutcomesPending`, the 8 s timeout probe included): a red retry playing at that moment becomes audible only when its play returns.

Before, the question closed with the 10-min warm-up: a red heard after a restart and cleared on a set that never settled had its green announced at boot + ~11, a green whose dwell ended after the warm-up took the late-green path (an ordinary transition) on an unsettled set, and a reserve-blind warning that stood before the restart, withheld by its restarted clock, was spoken again at boot + 15.

(review) A return to the held level is a flicker the dwell absorbs only when that level was audible in its episode (`committedAudible`): a red nobody heard (every speaker away, its retries spent) that returned while its clearing stood the dwell was absorbed "again" and stood unspoken, in-session for up to a dwell and after a restart for the whole question.

It is now a transition (`unheardReturn`), and the hold is not ended on that tick — the commit ends it — so a return held for its boot confirmation (`holdBootRed`, `holdBootYellow`) or behind a broadcast in flight is presented on the next tick instead of reading as the committed level with no hold.

And a level above the observed one audible since the boot ends the restart continuation (`higherAudible`) once that level has cleared (not while it is only held: `keepRed`): a red heard after the restart that cleared back to the heard yellow was filed as "the pre-restart advisory".

The continuation also waits for a broadcast in flight, as the restart decision does.

(2) The restart decisions read `conditionAudibleSinceBootLevel`: the most severe level of a condition broadcast this process made audible on any channel — Music Assistant returned ok (the tone-only fallback after a failed spoken render and a timed-out, delivery-unknown play included; a sub-2 s "ok" excluded), or the SIP cordless took it (a dispatch with a target reached, or a timed-out one the entity state confirms — **v1.187.10:** only a target that reports playback can confirm one; the Switchboard announce entity cannot, so a timed-out cordless dispatch is unknown and not counted, §3.2).

`lastConditionPlayedLevel` (a verified, error-free play) stays the storm gates' evidence. A test or dedicated announcement never counts. The most severe rather than the last, because the SIP outcome lands seconds after the dispatch and a maximum does not depend on that order; a green made audible after the restart is a recovery, which ends the restart decisions.

(3) `SnapshotStore` writes each unknown pool's onset and last-seen time to `pool-unknown.json` (`POOL_UNKNOWN_PATH` overrides; only under the Supervisor otherwise), read at construction.

It is written when an onset starts or clears, and at most every `POOL_UNKNOWN_PERSIST_EVERY_MS` (1 min) while one stands — from the panel's projections and from every device-list attempt of the poll loop (`markDeviceListAttempt`), so a panel gone dark keeps its onset across a restart as it does in the process.

A panel's first projection in a new process consumes its entry: unknown again, it carries the onset when last seen at most `POOL_UNKNOWN_CARRY_MAX_GAP_MS` (60 min) before (`carriedPoolUnknownSince`; never later than now); readable, the entry is retired.

Until then a listed panel's carriable entry is pending for the settled set (`poolUnknownCarryPending` → `debouncedOnsetsPending`), so a green read before the panel reports is no all-clear; it is refreshed with every save (this process holds it), and a panel still dark (no projection) is blind since the carried onset rather than since it was first listed (`poolUnknownCarriedSinceBySn` → `secondaryPanelAlerts`).

Another panel's carriable entry is kept until that panel is projected. A failed save removes the file (an old onset is never carried; the log line says when the removal failed too), and an entry spanning more than `POOL_UNKNOWN_MAX_EPISODE_MS` (7 days) is not believed. The outage is counted as blind time, the fail-loud direction.

Not carried: an outage over an hour, an unreadable file, the first boot of v1.187.4 itself; (1) still holds the green then. (4) A deferred retry of a CONDITION broadcast (`scheduleBroadcastRetry`) belongs to the condition episode it was requested in (`conditionEpisode`, advanced by every commit that changes the level; a broadcast reads it when requested, a retry passes its own).

It runs only while that episode is current (`conditionRetryStale`), checked when it runs (it may wait in the single-flight chain), and a stale pending retry never keeps a newer deferral from arming.

Before, a red retry still pending when its green had committed and been spoken was played after the all-clear, a green that deferred too was "kept pending" behind it and never retried, and a red → green → red sequence replayed the first red's text while the second was "given up" with no attempt.

A level comparison (the first cut) dropped the retry of a warning spoken while the committed level stays red (`keepRed`); the episode keeps it.

(review) Within one episode a DIFFERENT condition announcement at the same or a higher level (a new critical replacing the retried one on one tick) takes the slot with its own budget (`outranked`), and an audible same-or-higher condition delivery in the episode cancels the pending retry: before, the new critical "gave up after 3" with no attempt, or was heard and then followed by the cleared critical's text once the same-level gap had passed.

A held de-escalation commits nothing, so a red retried while its clearing stands the dwell still plays. Dedicated retries are unchanged. Residual, documented: a restart inside the open question boots on the hold's demoted record (unheard), so a red heard after the previous boot gets no all-clear after the second (as for any restart inside a hold).

Each return of a red that cannot be delivered is a fresh attempt (nothing is heard when delivery definitely fails, but a timed-out cordless call that rings after the 8 s entity check can ring again per return). Audibility is per episode, not per critical (a second critical never heard, returning alone in the same red episode, is absorbed).

A warning's retry under a kept red is not stale while the red's episode lasts, even once the warning has cleared. A lower deferral kept pending behind a higher retry (a warning under a kept red behind the red's retry) is not re-presented when the slot frees.

The bound counts from the broadcast monitor's boot, so a first panel projection more than ~40 s late (the cloud slow during the very wedge that blinds the pool) can let the question close before an uncarried warning returns. A clock behind at boot (no RTC) can make a long outage look short and carry the onset (fail-loud).

The carried alarm's off-grid escalation follows the boot grid verdict, as in-process.

Tests: `restartRecoveryAllClear.test.ts` (the 10-02 lead, the late-green path, the settle past the warm-up and the patience at the bound, the margin, an unheard red returning, the continuation after an audible red, the waits for a retry in flight and a pending cordless outcome; tone-only, SIP-only, SIP timeout confirmed by the entity, refused SIP, sub-2 s, an operator test),

`restartRecoverySettledSet.test.ts` (a carried onset and a pending unprojected panel through the real alert monitor),

`poolUnknownCarry.test.ts` (the restart through `SnapshotStore` instances and `computeAlerts`, a dark panel, pending, a failed save, the refresh, the bounds, retirement, other panels, the pure rules),

`staleConditionRetry.test.ts` (dropped after the all-clear, the green taking the slot, a red retried during its dwell, the run-time check behind a broadcast in flight, a dedicated retry, the `keepRed` warning, red → green → red, unheard and heard returns). `BroadcastMonitorOpts.retryDelaysMs` is a test seam.

Harness: `scripts/mutate-v1187-4.mjs` (64 mutants); anchors re-pointed in `mutate-v1187-3h.mjs` (B-ii, B-x, B-xi, Q-ii, L-i, L-ii), `mutate-v1187-b.mjs` (ix) and `mutate-broadcast-retry.mjs` (vi, vii).

**v1.187.5 — condition retries are newest-wins.**

Defect (v1.187.4 final review, LOW; not a regression from v1.187.3): the deferred condition retry decided "outranked" by its text (`message !== retryMessage`), was checked at run time for episode staleness only, and was cancelled by any same-episode condition delivery at the same or a higher level.

Red A failed to play (Music Assistant 500s) and armed a retry; on one tick A cleared and critical C appeared, so C was announced; C's play was slow and failed; A's retry fired while C was still playing and queued behind it; C's failure armed C's own retry; then A's retry ran.

Played, its delivery cancelled C's retry: the house heard the cleared A and C was never named. Failed, its re-arm read as a different announcement, outranked C, took the slot with a fresh 1/3 budget and later played the cleared A. The level was right; the named subject was wrong.

(1) Every broadcast takes a generation when it runs (`broadcastGeneration`, set by `runBroadcastInner` as `attemptGeneration`); a deferred retry keeps the one of the announcement it replays (`retryOf`, captured in the timer closure), and the slot records the pending retry's (`retryGeneration`).

(2) Per level, `conditionNewestGeneration` holds the newest generation of a condition announcement that took the slot (`scheduleBroadcastRetry`, condition kind only) or reached the speakers (Music Assistant returned ok after a real play, the branch of the v1.187.4 cancel).

A condition retry is dropped when it runs, after the episode check, if a newer announcement at its level or above is recorded (`conditionRetrySuperseded`) — whether it was waiting on its timer or already in the single-flight chain. Generations only grow and requests run in order, so an older episode's record never supersedes a retry of the current one.

(3) Only a higher generation outranks the pending retry (`generation > retryGeneration`): a retry's re-arm carries the slot's generation and keeps its budget. A new announcement takes the slot whatever its text (in v1.187.4 a newer announcement with the pending retry's text shared its budget).

(4) A delivery cancels the pending condition retry only when its generation is at least the pending retry's: a red retry reaching the speakers late no longer cancels the retry of a newer warning spoken under the kept red (`keepRed`).

A LOWER newer announcement supersedes nothing: such a warning, armed while the slot was free, leaves the red's queued retry to play. Its own retry then runs inside the same-level gap that delivery armed (`SAME_LEVEL_GAP_MS`, 120 s; the warning's first retry is due 30 s after its failure and the red's play takes 17–34 s) and is refused.

A refused retry is neither re-armed nor re-presented (`deferredCondition` is the tick's), so the warning is spoken by the transition when the condition commits down to it, once the held critical has cleared (`SOUNDED_VDIFF_ABSENT_HOLD_MS`) and the lower level has stood its dwell.

A red retry that plays tone-only (the spoken render failed) is audible but unverified and arms no gap, so the warning's retry then plays. In v1.187.4 that retry was cancelled outright. (5) (review) The checks above compare announcements, not alerts, and a retry that passed them replayed its armed text whether or not the alert it named still stood.

A red naming A (C standing too) failed and armed; A cleared while C kept the red (C was counted, so nothing new was announced); the retry spoke the cleared A at +30 s and C was never named.

And a retry already waiting in the chain when A cleared and C appeared ran ahead of C's announcement (a generation is taken when a broadcast runs, so C had none yet), spoke the cleared A, and C was refused by the same-level gap until its re-present 120 s later.

Both behaved the same in v1.187.4 and are NOT fixed in v1.187.5 (known limit): a run-time re-derivation of the words was prototyped and withdrawn after review — comparing words as text missed the render cache when the same alert's reading moved (a tone-only retry if TTS was stalled) and `skipSip` then kept the cordless from ever hearing C.

The follow-up re-derives the words only when the named alert's fingerprint changes and lets SIP skip only for the same alert. Not done: a generation taken when a broadcast is REQUESTED, so that a retry queued ahead of a newer announcement is dropped — an announcement that is then storm-gated or fails would supersede a retry it never replaced.

Kept from v1.187.4: the episode drop at run time, a newer same-level announcement taking the slot, a lower deferral kept pending behind a higher retry (`retrySlotDecision`), `skipSip` on retries, the budget, the enable check, and dedicated retries (never superseded, never superseding).

Residual, documented: the slot is still released when a broadcast ahead of a fired retry ends without arming (`releaseRetrySlotIfIdle`, v1.160.0), so that retry, failing again, re-arms at 1/3 — pre-existing, and bounded by the broadcasts that can run ahead of it.

A retry that runs while the observed condition is below its level replays the alert it was armed with, though that alert may have cleared (the committed level is still the retry's and the lower level's transition follows).

A newer warning's retry refused by the same-level gap just after an older red's retry has played waits for the transition down to it (point 4).

Routing a refused condition retry into the tick's one re-present (`deferredCondition`) was not done: that arming path must re-present only a refusal by that gap (a failed retry re-presented after its give-up would start a fresh ladder, so a failing announcement would be retried without end) and must never displace a re-present already waiting (a red carrying a new critical, refused by the same gap, would be lost behind the warning), and the warning it would recover sits under a red heard seconds before.

Tests: `conditionRetryNewestWins.test.ts` (both branches of the scenario through the real monitor — Music Assistant back at A's turn, and still failing with C counting 1/3 then 2/3; a newer delivery dropping a retry waiting in the chain;

the red retry behind a newer warning playing without cancelling the warning's retry, which the gap then refuses under production timing, the warning spoken at the commit down to it; the same with the red's retry played tone-only (speech stalled), which arms no gap, so the warning's retry plays;

a newer warning failing while the red's retry is armed kept pending; a dedicated retry behind a newer condition arm; a standing red's retry behind a dedicated arm; a newer red delivered while the older red's timer is armed freeing the slot, so a warning failing under the kept red arms its own retry and is heard; the pure rules).

Harness: `scripts/mutate-v1187-5.mjs` (13 mutants); anchors re-pointed in `mutate-v1187-4.mjs` (R-i, R-iii, R-ix, R-x; the new test file joins its subset, so R-x no longer depends on the keepRed test's race with the speakers' return; R-xi's stated consequence is now the slot the cancel frees, killed by the slot test above rather than by its log line alone) and `mutate-broadcast-retry.mjs` (vii).

**v1.187.5 (review) — the restored critical's mark past the restart question is pinned; no behaviour change.** v1.187.4 opened the restart question to boot + 16 min (19 on a set settled by then), which decides the case the mark (`deescalationHold.soundedHeldInWarmup`, v1.187.3) was added for: a restored absent cell-spread critical held 7 min from the boot, its green due near boot + 10.

The tests exercised only that case, so five of the mark's mutants survived (`mutate-v1187-3h.mjs` Q-i, Q-ii, Q-vii, Q-x, Q-xi), on v1.187.4 as well. The mark is still reached: a restored critical held past boot + 6 min (9 on a set settled by then) and then gone has its green due after the question has closed.

The knee mute back on a restored cell-spread critical after the restart does this: its bound runs 20 min from the crossing before the restart (the knee-session file carries it), and the absent hold (7 min) and the dwell (3 min) follow its end.

Unmarked, that green takes the late-green path, an ordinary transition, and is spoken on a set that never settled.

Tests: `restartRecoveryAllClear.test.ts` (knee-muted to boot + 8 on a set that never settles: held one more dwell past the due tick, then adopted silently; knee-muted to boot + 10 with the set settling 30 s after the due tick: announced when the patience runs out; knee-muted to boot + 10 with the settled stamp reset 30 s before the due tick: announced as a recovery once it has stood its dwell on the settled set, not on the next tick).

Harness: `mutate-v1187-3h.mjs` Q-i and Q-x re-pointed to those harms, Q-ii and Q-x relabelled; every mutant killed.

**v1.187.10 — fixes from the 10-03 log review: the APS season follows the billing cycle; a cloud offline flag contradicted by live data is held for its onset; a frozen panel reads unknown; the degradation window follows retention; NWS is logged and a stale feed is unknown.**

*Night charge and money.* (1) The APS season goes by usage month — April–September summer, October–March winter (`APS_SUMMER_MONTHS = [4..9]`); it was the calendar months May–October, so October usage was priced as summer with no super-off-peak tier.

One season source, `seasonAt` (tariff.ts), serves `rateAt`, `resolveTariffCents` (`apsSeasonIsSummer`), `tariffPricingView` and the plan's tariff snapshot; the boundary is the 1st of the month, so it can be off by the meter-read day. (2) The ledger captures a row only once `max(completeMs, issued_at_ms + 24 h)` has passed (`ledgerRowsDueForCapture`).

A one-time boot repair (`repairShortForecastSpanOutcomes`) resets rows captured ≥ 1 h short of their forecast span inside the re-capture horizon and tags older ones, and tags too a row today's devices cannot re-score (`forecastSpanRecapturable`: no `pv_model_sns`, or a pre-v1.187.3 `delivered_kwh` with no `delivered_basis`). A re-captured row's realized cost is re-priced on the new season map.

(3) `ownerReserveFloorPct` holds the prior floor through the revert readback (`isRevertSettling`). (4) The dispatch plan tops off only ahead of an on-peak hour at the cheapest rate before it (`dispatchTopOffHours`). (5) The readiness blocker says "sizing bias"; settings-drift's new `panel-side` class covers force-charge movements the add-on did not command; the §9 entity table separates `target_soc` (setpoint) from `expected_soc` (prediction).

*What Home Assistant is sent.* (6) A Smart Home Panel 2 failing `shp2ReadbackFresh` is not a reading: `publishReadiness` `panel` needs every projected panel fresh, and a new `panelLive` group (with `READINESS_PATTERNS` for `circuit_<ch>_watts`) governs grid power and status, the backup pool, remaining and timers; lifetime counters, battery net, capacity and reserve settings are not governed.

(7) `analytics.homeBasisPending` (a panel-connected Core listed ONLINE with no projection yet, bounded by `HOME_BASIS_PENDING_MAX_MS`, 10 min from module load) makes the forecast structurally incomplete, marks the runway `basisPending` (uncached, no to-empty hysteresis), does not advance the lighting posture, and withholds Projected Low SoC and the four runway fields (`runwayBasis`); the alarm path is unchanged.

(8) `audibleStatus` is `unknown` before the first probe. (9) The process's first connect runs `publishStateCycle` (circuit configs, state, then `online` in a `finally`); a reconnect still asserts availability first. (10) `pv_curtailment_kwh_today` and `pv_clipped_kwh_today` are `state_class: total` with `last_reset_value_template` (`dailyFigureResetIso`), audit rule `daily-figure-needs-total-with-reset`. (11) `repairIssues.syncCloudOfflineFirstSeen` keeps a restart-persistent `cloud-offline-<SN>` stamp that feeds the offline hint's "since at least <age> ago". *Alarms.*

(12) A home Core listed offline while its own MQTT data still arrives (within `CLOUD_OFFLINE_MQTT_LIVE_MS`, 90 s) is `annunciate:false` (`MUTE_REASON_CLOUD_OFFLINE_MQTT_LIVE`, an `Onset hold` fact) for at most `CLOUD_OFFLINE_ONSET_HOLD_MS` (3 min) from `onlineChangedAtMs` (`cloudOfflineOnsetHeld`), re-judged every evaluation; never at boot, without MQTT data, for a peripheral, a bench spare or the panel (whose projection is frozen while it is listed offline).

(13) `verbalizeForTts` reads no `(s)` plurals, word-initial API paths or glued seconds ages. (14) A timed-out cordless dispatch is logged as delivery unknown (`sipProbeUnknownLine`), never counted as heard; the restart decision and continuation wait for an armed condition retry (`conditionRetryCouldRaise`); residual: when every re-fire also times out, the green can be adopted silently.

(15) `bootYellowDropLine` names held warnings still active; the cleared ledger keeps an info reserve (`CLEARED_INFO_RESERVE_DIVISOR`, 1 in 15) and never evicts a pushed row in the noise tiers, while every ordinary warning that is not warranty evidence leaves before one that is (`clearedLedgerCapNote`); the rate-floor card freezes its onset (`surfacedCollapseEntry`, `rateFloorCollapseLine`); `blindRestoredLine` claims no cause and the stale-shadow latch logs at warn (`setWarnLogger`); `outcomeTag` names the kind and generation.

*Telemetry, logging, forecast.* (16) The degradation window is the configured samples retention clamped to 120–365 days (`degradationWindowDays`, `windowDays` on the report).

(17) The NWS client logs transitions through `setNwsLog` sinks and reads a last-good feed older than `NWS_ALERTS_MAX_CARRY_MS` (60 min) as unknown on the alarm path; answers built from a carried feed are not cached; the display route keeps the last good feed.

(18) Poll failures are logged as a delta (`pollFailureLines`), quota-failure causes per episode and code (`quotaErrorCode`); unchanged fleet-status ticks are compact (`fleetStatusDump`); the MPPT drift card is a reading-consistency check; `healthPollErrorKind` is null while healthy; the GHI tick line comes from `createGhiTickLogger`; request logging is off through a `LogController` (`panelFastifyOptions`); phone pushes mask device serials (`maskDeviceSerials`, `maskSerialsInId`).

Not in this release: curtailment release hysteresis and a weather cache shared between the main thread and the analytics worker. Harnesses: `scripts/mutate-v1187-10-g1.mjs` (39), `-g2.mjs` (40), `-g3.mjs` (36), `-g4.mjs` (44).

**v1.187.11 — a condition retry says what the identity of its alert decides when it runs.** Defect (the v1.187.5 known limit, unchanged since v1.187.4): the run-time checks compare announcements, not alerts, so a retry that passed them replayed its armed words whether or not the alert they named still stood.

(a) A red naming A (C counted too) failed and armed; A cleared while C kept the red, so nothing new was announced; the retry spoke the cleared A at +30 s and C was never named.

(b) A retry already waiting in the chain when A cleared and C appeared ran ahead of C's announcement (a generation is taken when a broadcast runs), spoke A, and C was refused by the same-level gap until its re-present 120 s later.

A first fix (withdrawn in v1.187.5) rebuilt the words whenever their TEXT differed: a reading that moved (a spread from 101 to 104 mV) missed the rendered file, so with the speech service stalled the retry played the tone alone, and `skipSip` stayed set, so the cordless never heard C.

(1) Identity: every condition announcement carries the fingerprint of the alert its words name (`conditionNamedFingerprint`: `alertFingerprint(pickPrimaryAlert(...))` over the array the words are built from, null for green), passed by `speakCondition` and the v1.45.0 spoken retry, recorded per attempt (`attemptNamed`) and carried by the retry and its re-arm.

(2) At the head of the chain, after the episode and newest checks, `conditionRetryAtRun` reads the tick's chain as it stands (`speakableAlerts` over the store, the one array the tick derives both level and words from) and `conditionRetryWords` decides: at the retry's level naming the SAME alert → the armed words (a cache hit) with `skipSip` as armed.

A DIFFERENT alert → the words, the Spanish words and the rung as the tick would build them now, from that one array (tone and words agree), with `skipSip` false.

Not at the retry's level → the armed words (below: a de-escalation standing its dwell, or a sounded critical held by its mute — fail-loud, as in v1.187.5; above: that transition is in hand), unless the armed alert is still in the store and `speakableAlerts` now drops it (a silenced priority, `audible:false`, a cell-imbalance warning inside its speak hold) → dropped.

Green → the armed words, or dropped while `allClearSpeechBlocked`.

(3) New words pass the identity gates the tick applies to the alert it names (`sameWarningRepeat` for yellow, `redReplayGate.shouldSuppress` for red), and a retry is dropped when a NEW condition announcement naming that alert at its level is waiting behind it (`queuedConditionNames`: counted in when `runBroadcast` queues it, out when it starts to run).

Spoken by both, the alert was told twice: its reading could move between the two derivations, so the identical-message gate did not see it, and the same-level gap refused the second and re-presented it 120 s later. (4) A throw while reading the condition replays the armed words and logs it.

(5) A deferred condition retry's result was discarded: a failed spoken render (the tone alone) now schedules the one spoken retry (`noteSpokenRenderFailure`), and a refusal by the same-level gap one re-present when the gap expires (`refusedRetryRepresent` into `deferredCondition`: only that refusal — a failure is the retry ladder's, an identical-message refusal means the words were heard;

below the level that armed the gap the level is the news, at it only while the named alert is counted, never for a retry that named none; never over a re-present already waiting, so a red carrying a new critical refused by the same gap is not lost behind the warning).

The warning under a kept red, refused just after the red's own retry played, is therefore spoken 120 s later instead of at the commit down to it. (6) The v1.45.0 spoken retry of a condition takes the tick's current rung, as its words are the tick's current words; the stored rung belonged to the set the failed render saw.

(7) (review) Naming: every naming site names from the alerts the condition counts (`conditionNamePool`: `conditionFromAlerts` returns its `counted` array) — the tick's words, its red replay fingerprint, the repeat-warning gate's identity, a retry's words.

`pickPrimaryAlert` dropped only non-annunciating and `audible:false` alerts, not the ids the count drops, so a backup-SoC band (Battery, ranked first) was named in place of the Grid warning that raised a yellow — an alarm the SoC ladder owns — and its title carries the live SoC ("Backup pool low — 28%"; likewise the runway projection and the device telemetry gap), so the named identity moved with the reading: a retry rebuilt its words (the tone alone with speech stalled) and called the cordless again.

The words now always name an alert that raised the level.

A yellow retry that reached the speakers is recorded by the repeat-warning gate (`lastVoicedWarning`, with the warnings counted as it played), as the tick's own is: a warning named only through a rebuilt retry was new to the gate, and its flicker back into a held yellow was told again.

A green retry is dropped while `allClearSpeechBlocked` whatever the level observed (a counted critical not yet committed blocked nothing). An armed alert that is a policy mute (`annunciate:false` with no bounded mute; a critical held by one, `mutedBy`, still replays) is dropped.

The one spoken-retry slot goes to the spoken retry that would speak: a dedicated one always would; a condition one only if the condition is then at its level, judged by the level observed when the retry ran. A pending one that would speak is kept unless the retry's would too, for a more serious level.

Replaced unconditionally, a dedicated alarm's speech was lost and the tick's own pushed back.

(round 3) A first version judged a pending condition retry by the RETRY's level: under a kept red, a red retry's failed render (its spoken retry dropped at its fire, the level reading yellow) took the slot from the warning's, and the warning's words were never spoken — on v1.187.8 they were.

(review, round 2) The v1.45.0 spoken retry itself — which a retry's render failure now reaches — was not gated by `allClearSpeechBlocked`: an all-clear whose render stalled was spoken 90 s later though a critical the condition does not count had appeared (the reserve floor, a held telemetry-blind alarm); it is now dropped then, as the tick's own green is.

Its yellow is recorded by the repeat-warning gate, as a deferred retry's is. Tests: `restartRecoverySettledSet.test.ts` waits for the all-clear's play to return before it ends (`stop()` does not cancel a broadcast in flight, and a play still running landed in the next test's count).

A deferral below the committed level (a warning under a kept red) waits while the observed level is the committed one — dropped, it waited for the commit down — and its re-present does not end the red's held de-escalation (`endDeescalationHold` only when the deferral is at the committed level; ending it there logged an abandoned de-escalation, flipped the record's heard flag twice and lost the hold's restart mark).

Both apply to the tick's own deferrals under a kept red too. Dedicated retries are unchanged.

Residual, documented: a deferral below the committed level waits as long as the observed level is the committed one, and is re-presented whenever the level returns to its own, naming what that level names then (fail-loud: binding it to the alert it named would drop a warning that stood under the red and was never named).

While one waits, a later refused retry's re-present is not armed (a refused red retry, which would matter, cannot occur there: a red delivery new enough to arm the gap supersedes an older red retry, which is dropped before the gate).

A retry that replays its own alert does not yield to a new announcement naming the same alert waiting behind it (a new critical beside it, the same one named): told by both, as in v1.187.5.

Below or above the retry's level the armed words are replayed though their alert may have cleared (v1.187.5, fail-loud; the lower or higher level's own announcement follows).

A retry whose words now name a critical the house heard earlier in the episode names it again (the tick repeats a red only on a transition; one retry, and an unchanged text is absorbed by the identical-message gate). The dedupe sees only announcements already in the chain, not a transition the tick deferred for a broadcast in flight.

Quiet hours and the minimum severity are not rechecked at run time (the retry delivers an announcement those gates admitted; the enable check at the fire is kept). A retry's verified red is not recorded as red replay evidence (only the tick's own announcement is: not recording costs at most one klaxon after a restart, the safe direction).

`skipSip` still reads the last SIP dispatch when the timer fires.

**v1.187.12 — the force-charge ON readback grace is 15 min; a warning-level cell spread is push-only.** (1) `FORCE_CHARGE_ON_VERIFY_AFTER_MS` 6 → 15 min (nightForceCharge.ts).

On 2026-10-05 and 10-06 a slot still reading `FORCE_CHARGE_OFF` was re-issued at +7 min and given up (`onFailed`, the forfeited-buy warning) at +14 min, yet on 10-06 the pool reached the night's 68.5% target at 04:41, 19 min ahead of a plan sized for all three slots: the slot was charging and its readback lagged.

The re-issue now comes at +15 min and the give-up at +30 min; 15 min is the longest grace `FORCE_CHARGE_ON_RETRY_CUTOFF_MS` (20 min) allows with the 5-min per-slot cooldown (pinned in edges.test.ts).

(2) `vdiff-warn` is `audible: false`: it recurred on the same two packs as the morning charge began (10 rises by 10-08, median 40 min, longest 111 min), each time a spoken yellow and an all-clear. The card and the push stand; `vdiff-crit` still raises the red.

Residual: a warning-level spread is no longer heard on any speaker; the critical line and the push are the audible and remote signals. Tests: `forceChargeOn.test.ts` (no re-issue at +7/+14 min, re-issue at +15, give-up at +30, a late ON verifies), `alertVdiffBalancing.test.ts` (warning pushes but raises no condition; critical still red). Harness: `scripts/mutate-v1187-12.mjs` (F-i, V-i).

**v1.187.13 — APS off-peak holidays.** The R-EV model's holiday list was empty (`holidays: rates.holidays ?? []`, pending confirmation), so each APS off-peak holiday was priced as a weekday: 4–7 pm as on-peak, 11 pm–5 am as overnight and, in winter, 10 am–3 pm as super off-peak.

The rule now comes from Rate Schedule R-EV itself (`apsOffPeakHolidays`, see the tariff section), and the APS model defaults to it for 2015–2045; explicit `rates.holidays` still override.

Effects: a night whose early hours fall on a holiday has no overnight hours after midnight (the window search uses `rateAt`), a holiday has no on-peak period to govern, and ledger pricing uses the off-peak rate. Next affected dates: 2026-10-12 (Indigenous Peoples' Day), 2026-11-11, 2026-11-26, 2026-12-24/25/31.

Tests: `tariffHolidays.test.ts` (2026–2028 lists, observed shifts, all-day off-peak pricing, override); `tariffBillingSeason.test.ts`'s Mar 31 row moved to Mar 30 (Mar 31 is Cesar Chavez Day). Harness: `scripts/mutate-v1187-13.mjs` (H-i–H-iii).

**v1.187.14 — a warning-level cell spread stops pushing on the plateau.** `plateauQuietWarnSpread` (cellSpread.ts) quiets the `vdiff-warn` push from `VOL_DIFF_PLATEAU_SOC_PCT` (85%), where `topOfChargeQuietSpread` quieted it only from 95%. On 2026-10-10 a manual top-up pushed nine warn-band spreads across three Cores within 30 min as the packs climbed through 85-95%.

The warning stays visible (and has not been voiced since v1.187.12); below 85% it still pushes (the morning reversal on the same two packs). Unchanged: the 95% line for the peer outlier and the critical mutes, and `vdiff-crit` (the 90 mV plateau line) still pushes and sounds.

Tests: `alertVdiffBalancing.test.ts` (94% and 85% visible without a push; 84% and 64% push; a plateau critical still annunciates). Harness: `scripts/mutate-v1187-14.mjs` (Q-i).

**v1.187.15 — the AppArmor profile is narrowed to what the add-on uses.** Capabilities `chown` and `dac_override` only (eight unused ones removed), network restricted to TCP/UDP over IPv4/IPv6, unix and netlink (no raw or packet sockets), and `/etc`, `/package`, `/command` and the persistent `/var` subtrees write-locked alongside the code directories. Profiled in complain mode on the running add-on and on an isolated boot of the released image before shipping (see the AppArmor section). The blanket `file,` rule and the `wl` masks stay (the v1.7.0 and v1.9.0 outages). Tests: `apparmorProfile.test.ts`; harness `scripts/mutate-v1187-15.mjs` (A-i–A-iv).

**v1.187.16 — every write route is behind the write gate; the last three actions are pinned; the documentation is reviewed against the code.**

`POST /api/alerts/outcome` and `POST /api/energy-history/backfill` were the only POST/PUT/DELETE routes without `requireWriteAuth`: a bare LAN request could append to the alert-outcome ledger (and update the online pack-risk model) or start a vendor-history fetch of up to 30 days. Both now carry it; the dashboard's outcome buttons pass through Ingress or same-origin.

`writeRoutesGated.test.ts` scans every write-route registration in `index.ts` and fails on one without the gate (harness `scripts/mutate-v1187-16.mjs`, W-i–W-ii). `actions/setup-node@v4` (`ci.yml`) and `actions/checkout@v5` (`release.yml`, `tag-release.yml`) are pinned to the full commit SHAs used by the other workflows, so every `uses:` line is SHA-pinned.

`check-mutant-anchors.mjs` resolves `.txt` targets, so the four anchors of `mutate-v1187-15.mjs` in `apparmor.txt` are checked in CI (they were reported as "no resolvable target").

Documentation: chapter 12's addenda (12a–12o, the vendor API notes and two supplements, now 12p and 12q) moved from after Appendix A into chapter 12, headings renumbered and the table of contents extended; about 375 statements in DOCS.md, README.md, SECURITY.md and `docs/` corrected against the code; SECURITY.md rewritten to the current posture; `docs/PERFORMANCE.md` adds runtime latency (§4c) and test/harness cost (§7); the `apparmor.txt` comments describe the v1.187.15 profile (no rule changed).

**v1.187.17 — one pin per action across every workflow; workflow and origin comments corrected.**

Dependabot ignores majors here, so each workflow kept the major it was written with: `actions/checkout` v5.0.1 in `ci.yml`, `images.yml`, `release.yml` and `tag-release.yml` against v7.0.1 in `codeql.yml`; `actions/upload-artifact` v4.6.2 (`ci.yml`) against v7.0.1; and the `ci.yml` Dockerfile smoke build on `docker/setup-buildx-action` v3.12.0 and `docker/build-push-action` v5.4.0 (Node 20) against `images.yml`'s v4.1.0 and v7.3.0.

The grouped github-actions update then proposed one version for every checkout (#516, v5.1.0), downgrading `codeql.yml`. All are now on the newest pin already in the tree (no `with:` input changes; release notes for each major checked against the inputs used), and `github/codeql-action` is v4.38.3.

`workflowActionPins.test.ts` fails on a `uses:` line without a full commit SHA and a version comment (a line it cannot parse fails rather than being skipped), on one action (owner/repo) at two commits, and on a `#` line inside a `build-args: |` block — the smoke build passed two such lines to `docker build` as build args (harness `scripts/mutate-v1187-17.mjs`, P-i–P-vii).

Comments corrected against current state: the suite's run time, the advisory gate's rationale (both alert endpoints now return data), native-runner image builds with an unused QEMU step, the add-on's store name in the release summaries, which commits `tag-release.yml` acts on, `release.yml` not being the release path, and `codeql.yml` being the only CodeQL analysis.

`LAN_ORIGIN_RE`'s JSDoc stated "ports 8123 or 8787 only"; the port has been optional and unrestricted since v1.47.2, and the comment now lists the matched host classes and where the regex is read (CORS and the `/ws` and `/console/ws` upgrades, never `requireWriteAuth`). README gives the home pool as 92.16 kWh nameplate (15 × 6.144 kWh), not usable.

**v1.187.18 — no invented fleet shape; worker reports never outlive a partial boot map; the release pipeline reconciles tags with main.**

Fleet shape: the DPU card draws its pack tiles from `dpuPackSlots` (the Core's `bpNum` and the packs present, keyed by pack number) instead of `p?.packs.length ?? 5`, and shows one line when the count is unknown. `computeProbabilisticForecast` reads `DayForecast.poolFullWh` (the SHP2 `backupFullCapWh` the trajectory used) and its last resort counts home Cores, not every DPU (153.6 against 92.16 kWh).

`/api/dispatch/recommend` answers 503 through `mpcPoolBasis` instead of planning a 60 kWh pool at 50 % (harness `mutate-v1187-18f.mjs`, F-i–F-xvii).

Boot basis: after the 2026-10-11 restart the degradation report was built on a map holding one bench Core and served for 30 min (HA `degradation_packs_total` 4 of 24); 13 of the worker's 25 reports could do the same, and the v1.186.3 hydration guard reached only the main-thread cache.

Every worker report request now computes its device basis (projected Cores, projected panels, the Cores the panels list as sources).

An element arriving in it resets the worker's result caches (a re-arrival at most once per five minutes), each flight runs in the basis generation it was asked in (`analytics/flightBasis.ts`, AsyncLocalStorage) and a flight on an older generation writes no cache, and the runway's carried load lives outside the reset caches.

The degradation report also keys on every projected pack and on whether panel membership was known; a report built while a Core or panel listed online had no projection is pending (two-minute cache) and its six `degradation_*` HA fields publish unknown.

Pack-risk, the dispatch plan and the multi-day rollup are reused only for the reports they were computed from (harness `mutate-v1187-18d.mjs`, 36 mutants). Release pipeline: `tag-release.yml` runs on every push to `main` and on dispatch, one run at a time, with no paths filter and no subject gate.

It tags the version `config.yaml` declares when it is new and above every strict `vX.Y.Z` tag, at the commit that brought it, and fails the run while `main` declares a version below a released tag (HA offers any differing version, a lower one included), on a reused published number, a `Release vX` merge that changed no version, a non-strict version or a tag off `main`.

Only an HTTP 404 from the Releases API counts as "no Release". The release-PR check moved to `release-pr.yml` (same required-check name, re-runs on title edits) and compares the version across GitHub's test merge, including a one-commit PR's own subject.

Every job runs on `ubuntu-24.04`/`ubuntu-24.04-arm` (a trial of every check on `ubuntu-26.04` passed), `images.yml` drops its unused QEMU step and picks the Latest release from strict tags compared as numbers (harness `mutate-v1187-18r.mjs`, 56 mutants). The v1.187.17 pin mutants insert a step instead of anchoring on a pinned line, so a pin bump cannot break an anchor (#519).

README: the panel's pool capacity is the packs' nameplate sum; their BMS full-charge capacity is 94.4 % of it (PERFORMANCE §4, 2026-10-11).

**v1.187.19 — the runway counts the pool's measured energy.**

The panel's pool percent is a fraction of the packs' BMS full-charge capacity, but the panel converts it to energy against nameplate, and the runway's drain (`load/0.94`) left out the Cores' own consumption; replayed against 30 clean pack-only discharge spans (2026-09-02..10-11), the runway overstated the hours in every span, by +7.0 % to +18.7 %.

The runway, the day and multi-day SoC trajectories and the probabilistic band now scale the panel's energies by the measured full-charge ratio of its connected Cores (`poolEnergyBasis.ts`: clamped 0.80–1.00; a Core not reporting uses its persisted ratio for 30 days, then the lowest known; increases wait 24 h, and only a complete measurement moves the applied figure).

The pool drains at `max(load/0.94, overhead + load/0.94)`, where the overhead never falls below a fitted 270 W floor while the panel reports a pool (measured per slot at about 41 / 52 / 175 W) and rises by 90 W per Core only above three. The same 30 spans replay within −2.6 % to +1.5 % (`runwayReplayBacktest.test.ts`, PERFORMANCE §4a).

`/api/runway` publishes `capacityScale`, `capacityBasis` and `overheadW`; the runway alarms, lighting posture and Projected Low SoC move earlier to match, with thresholds unchanged.

The Backup Capacity / Backup Remaining sensors, the floor alarm, the night-charge planner and its cushion, force-charge, the actuator and the dispatch recommendations keep the panel's own figures, pinned by a test that builds every report on both bases (harness `scripts/mutate-v1187-19.mjs`, 38 mutants).

**v1.187.20 — log-review fixes (2026-10-10..12); every workflow on Ubuntu 26.04.**

Host pressure: `host-pressure-warn` keeps its card and push from the first non-ok assessment but counts toward the audible condition only after `HOST_PRESSURE_WARN_DWELL_S` (default 300 s); an audible episode ends only after ok has stood 180 s, and the episode (onset, audible, last held) survives a restart through `host-pressure-state.json` — the 10-10 22:33 yellow came from a 59 s spike during the HA Core 2026.10.1 update (harness `mutate-v1187-20b.mjs`).

Settings drift: an external change held through the notify quiet window is written atomically to `settings-drift-held.json` before the baseline that hides it, rehydrated at boot, offered on every tick by `settleDriftTick` and cleared only after the push resolves — the 10-10 23:02 `smartBackupMode` 0 → 2 push was lost to the 23:25 deploy restart (`mutate-v1187-20a.mjs`).

Backups: `backup_pre` / `backup_post` run `/usr/bin/ecoflow-panel-backup-hook`, which always exits 0 within ~8 s and calls the loopback-only `POST /api/internal/backup-window/{pre,post}`; `pre` runs `wal_checkpoint(TRUNCATE)` and sets `wal_autocheckpoint = 0` on the recorder's write connection (refused after the hook's deadline), `post` restores 1000 and checkpoints, a 10-minute dead-man restores it, and each phase is journaled to `/share/ecoflow-panel/backup-window.jsonl` (`mutate-v1187-20d.mjs`); `writeRoutesGated.test.ts` now scans every server module and accepts `requireWriteAuth` or `requireLoopbackPeer` (W-iii).

Charge curve: `computeChargeCurveFingerprint` serves its previous value while one background rebuild runs, refreshes 8 min ahead of its 60-min TTL, never across a basis reset, and the client gives `chargeCurve` 90 s per attempt (`mutate-v1187-20c.mjs`).

CI: every job runs on `ubuntu-26.04` / `ubuntu-26.04-arm` after trials of all fifteen checks (#520) and of both native image builds (#523); `codeql.yml` stays on `ubuntu-24.04` because CodeQL's system requirements list only Ubuntu 22.04 and 24.04, and `workflowRunners.test.ts` pins both.

**v1.187.21 — a peer cell-spread warning is pushed, not announced.**

A `peer-voldiff` outlier at warning now carries `audible: false` at any SoC: its card and push stand, and it never raises or voices the broadcast condition, as `vdiff-warn` has not since v1.187.12; `vdiff-crit` remains the audible signal for a cell spread, and the thermal, SoC and SoH peer warnings are unchanged.

On 2026-10-12 at 18:31:59 the outlier for Core 2 pack 4 (an evening discharge at 63-65 % SoC, 20 mV against a 4-5 mV sibling median) was the only speakable alert and spoke a yellow, while the same pack's `vdiff-warn` stayed off the speakers.

With the warning never audible, the v1.187.0 top-of-charge gate (`topOfChargeQuietSpread`) and `alertMonitor.quietPeerSpreadUnderHeldCritical` decided nothing and were removed. Tests: `peerSpreadPushedNotAnnounced.test.ts`; harness `scripts/mutate-v1187-21.mjs` (P-i–P-vi); `mutate-v1187-a.mjs` xxx–xxxix retired.

**v1.187.23 — what is spoken or pushed states only what the system measures.**

(1) The long-offline reconnect report (`renderReconnectReport`, §12e) ends at its measured checkpoints, the PV-coverage change being the outcome; it no longer appends a fixed solar-yield prediction written for one device of one installation, which was pushed whichever device returned after 24 h offline.

(2) The on-peak idle-pool notice states the kWh above the reserve on the pool's measured capacity — the forecast feed's `poolFullWh` (`backupFullCapWh × poolCapacityScale`), passed by the monitor to `idlePoolInputsFrom` with the forecast's own `poolCapacityBasis`, and taken only when that basis is a measured one (`measured`, `held`, `min-known`) — with the nameplate only as a fallback the alert names (`poolCapacityBasis`, §10.1).

A forecast on the `nameplate` basis (no capacity ratio ever measured) gets the named fallback, not the measured label, and so does a measured figure outside 0.8-1 × the live nameplate (a forecast built before a Core left or joined).

(3) Both TTS normalizers read a range as "to" / "a" (`readRanges`): a dash tight between two numbers or two weekday names, and a hyphen between two numbers whose right one carries a unit or am/pm; a spaced dash stays a pause, and a negative number, a date or an id is never a range (§8.2, §8.3).

Tests: `reconnectAudit.test.ts`, `peakIdlePool.test.ts`, `peakIdlePoolMeasuredCapacity.test.ts` (the real monitor), `ttsRangeRead.test.ts`; harness `scripts/mutate-v1187-23.mjs` (33 mutants, 33 killed).

**v1.186.2 — no phantom battery discharge at the grid handover; curtailment hour pairing, cloudy hours and freeze membership.**

(1) Measured 2026-09-27 01:34–01:40 at a handover to the grid (pool at its 16% floor, grid 4.45–4.54 kW = house load, panel `sourceWatts` [0,0,0]): `fleet_battery_net_watts` alternated 88, 2671, 21, 1436, 11, 125, 9, 92, 0 W.

The recorder's per-pack rows show the cause: every Core's REST `/quota/all` (60 s, :22) returns each pack's last NON-ZERO `inputWatts`/`outputWatts` (a zero is never cached), while the MQTT stream (per-change deltas plus a full pack burst ~:42) carries the zeros; `setDeviceQuota` replaces the raw map, so the :22 publish summed the replay and the :52 publish the stream.

The store now records each MQTT-delivered pack flow field with its arrival time and sets a display-only `pack.liveFlow` when one is at most `STREAM_FLOW_WINDOW_MS` (150 s) old; `aggregateFleetFlow` returns `fleetBatteryNetDisplay` beside the unchanged raw `fleetBatteryNet`, and the Battery Net sensor (`/api/ha-state`, MQTT discovery) and the Energy-flow card read the display sum.

While the stream is alive the REST value cannot be fresher (the cloud caches what the device published); a silent stream hands back to the poll after the window. `gridState`'s at-floor `poolDischargingObserved` still reads the raw sum. (2) Open-Meteo's hourly `shortwave_radiation` is the average of the preceding hour, so the value labelled H covers [H−1, H).

`coveringRadiationEpoch` (weather.ts) pairs the recorder hour [H, H+1) with the label H+1 in `sampleCurtailmentHour`, the live `currentHourGhi`, the Bayesian solar fit (and its OLS comparison) whose posterior curtailment applies, and `curtailmentDaySettled`'s coverage (a day needs the labels 01:00 through the next midnight).

Other consumers of the same hours still pair by label: the per-hour and clear-sky PV coefficient fits, forecast skill scoring and the realized-GHI capture in the recorder (insert-once rows keyed by label); they are unchanged here.

(3) A measured hour (present, not `radiationMissing`) below `CURTAIL_MIN_GHI_WM2` returns no sample, and a measured hour the posterior cannot predict returns none; the μ × 900 W/m² heuristic runs only for an hour with no weather value.

(4) `curtailmentMembershipSound` gates the freeze: the live roster is non-empty, `membership-history.json` is `stable` across the day and `membershipAt(dayStart)` equals the roster's fingerprint, and every roster Core was walked and reported `soc` in at least one hour of the day; an unsound day stays live.

The sidecar schema is now `v: 2` (`CURTAIL_FREEZE_SCHEMA`): a v1 file is dropped on load and rewritten, so the ≤ 7 days frozen under the old pairing and heuristic are re-walked from the recorder. Harness: `scripts/mutate-v1186-2.mjs` (15 mutants).

**v1.186.1 — the 7-day curtailment figure stops rewriting history.**

`computeCurtailment` re-walked all 168 past hours on every refresh through the current Bayesian posterior and the worker's current Open-Meteo cache, so `recent7dKwh` (`ecoflow_pv_curtailment_kwh_7d`, the card's "Past 7d lost") and the 7-day histogram moved with no new curtailment in the window (2026-09-25: 12.6 → 10.5 → 16.09 kWh).

`curtailmentFreeze.ts` freezes a finished local day the first time a walk finds it settled — `curtailmentDaySettled`: the weather's `fetchedAt` ≥ day end + `CURTAIL_SETTLE_LAG_MS` (12 h;

the cache mixes forecasts and past-hour estimates, an hour is a past-hour estimate only if it had ended at `fetchedAt` — the realized-GHI capture's rule — a failed fetch keeps serving the stale cache, and past hours are revised until the model runs covering them are ingested, ≤ ~7.2 h per the provider's model metadata), all 24 hours present without `radiationMissing`, and a posterior (`bayes.hourly.length > 0`, so a model-less walk never freezes a week of zeros).

The frozen record holds the day's kWh and curtailed hours (hour of day, surplus W); `recent7dKwh`, `recent7dHoursCount` and `hourlyHistogram` read it, only unsettled days are re-walked, today stays live, and the new `recent7dSettledDays` counts the frozen days.

Persisted in `curtailment-days.json` beside the database (atomic temp + rename; `CURTAILMENT_DAYS_PATH` overrides; memory only when neither it nor `SUPERVISOR_TOKEN` is set), pruned to the window, invalid entries dropped on load; a failed save is logged once and retried on each refresh.

`computeCurtailment` takes the worker's logger and an injectable clock for the live state and day walk (the report cache stays on the real clock). Entity ids are unchanged. Harness: `scripts/mutate-curtail-freeze.mjs` (8 mutants).

**v1.186.0 — fixes from the 09-24 log review, and solar headroom on long-gap nights.**

(0) Long gap: the cost ceiling on a `longGapAhead` night is min(`ARB_COST_MAX_SOC_PCT`, 100% − `pessimisticPrePeakSurplus`) — the P10 PV surplus over forecast load from window close to the first on-peak hour (≤14 h), basis `p10` (`none` when unknown ⇒ the old full buy); non-long-gap nights unchanged.

Boot: the alert monitor's first evaluation waits for `store.markFirstPollSettled()` (`hydrated`), bounded by `BOOT_HYDRATION_MAX_MS` (30 s); the broadcast's first tick routes a non-green level through the boot gates; the worker's first-snapshot gate needs projections; HA alarm counts wait for `alertsComplete` (≤90 s).

(1) Readiness: each plan persists `cushionTroughSocPct` / `cushionLineSocPct` (the trough that set `cushionShortfall` and reserve floor + applied cushion; legacy-pct keeps the whole-house trough and floor + `cushionPct`); `scoreNightOutcome` grades `plan_traj_floor_breached` on them (0.05 %-pt tolerance; no trough ⇒ null, never graded on the disclosure trough `minProjSocPct`).

`nightChargeGate` counts a stored trajectory flag only with the new trough column or a NULL `cushion_shortfall`; a pre-v1.186 row with `cushion_shortfall` 0 and no trough is set aside (`metrics.trajStrikesSetAside`); actual-night breaches still strike. New ledger columns `cushion_trough_soc_pct`, `cushion_line_soc_pct`.

(2) Auto-tune: rollups count only annunciating episodes (`rollupScope` on the tracked alert; `autoTuneCounts` / `autoTuneClearCounts`); telemetry lines carry `scope:'annunciating'` and `replayTelemetryEvents` skips unscoped lines, lifting verdicts earned by the old counting (`liftedAutoTuneVerdicts`, logged at boot); dispatch rates the rules at max(own, exemplar) severity (`autoTuneDispatchVerdict`); every suppressed or demoted dispatch is logged with its rule and counts.

(3) Worker: live-snapshot alarms `store.setAlerts` before any worker await; forecast, NWS storm-prep, curtailmentAlerts, baselineAlerts and forecastAlerts are last-good feeds under `ALERT_FEED_BUDGET_MS` (2.5 s; a timed-out read carries its last good value, never an empty list); onset pruning and the boot orphan sweep hold while a feed has not delivered (≤10 min); `captureLrFeatures` runs detached.

`reports.buildReport` is single-flight by name + args (stuck after 5 min). A client retry joins the running computation and either answer settles the caller. The warm pass yields between reports. The charge-curve scan reads week slices aligned to 60 s buckets with a yield per slice (equivalence-tested).

The HA state publish settles each report on its own (5 s, else last good ≤120 s, else null; runway null never publishes 999; the lighting posture publishes only with runway, forecast and curtailment present). Report requests wait for the worker's first device snapshot (≤5 s once without devices). (4) Broadcast: kinds `condition` / `dedicated` / `test`.

Tests arm nothing and take no retry slot. Only condition deliveries arm the same-level storm gap and cancel a condition's pending spoken retry. The boot baseline is a persisted condition record (`broadcast-last.json`) written on every adoption and marked heard only by a verified condition delivery. `system-audible-degraded` (warning) while usable MA targets < configured, 3-probe debounce. Per-broadcast `usable/configured` logging.

`/api/broadcast/status` adds `audibleConfiguredTargets`, `audibleDegraded`, `audibleUnusableTargets`, `lastBroadcastKind`, `conditionLevel`, `conditionSpoken`, `conditionAt`, `bootBaselineLevel`. (5) Force-charge: `verifyForceChargeOn` (one-shot, fresh readback only, a slot at the stop ceiling counts as applied) after `FORCE_CHARGE_ON_VERIFY_AFTER_MS` (6 min); one `onRetry` to the slots still OFF (grid present, vitals not red, write interlock honoured); then `onFailed` (warning push `night_charge_force_charge_on_failure`); OFF triggers are always evaluated first.

State `forceChargeOnVerifiedAtMs`, `forceChargeOnLastAttemptMs`, `forceChargeOnRetries`, `forceChargeOnFailedAtMs`; `/api/night-charge/status` `actuation.forceChargeOnVerify`. Harnesses: `mutate-readiness-gate` (10), `mutate-alert-monitor` (16), `mutate-analytics-worker` (12), `mutate-broadcast` (12), `mutate-force-charge-on` (10).

**v1.185.1 — the speaker test.** `POST /api/broadcast/test` validated `level` against `CHIME_LEVELS`, which v1.59.0 made the five alarm rungs, so every documented level (and the empty-body default `red`) got 400 and a rung name was spoken as "All clear". It now uses `parseBroadcastTestLevel` (broadcast.ts: `BROADCAST_TEST_LEVELS` = red / yellow / green, default red). Harness: `scripts/mutate-broadcast-test-level.mjs` (3 mutants).

**v1.185.0 — two smart panels, supported.**

The house panel is pinned (`resolveHousePanel`, persisted `house-panel.json`, `DeviceSnapshot.housePanel`) and `findShp2` returns only it — undefined while it has no projection or while the pin is missing from the account (the pin never moves by itself; `PANEL_ABSENT_LISTS`, `FIRST_PIN_LISTS`) — so a lower-serial second panel can no longer become the target of the SoC ladder, HA backup sensors or night-charge writes; every inline `find(kind === 'shp2')` resolves through it (web: `findHousePanel`).

`multiPanelWriteBlock` stands only while two panels have none pinned; `GET/POST /api/house-panel` reports the pools and pins a panel (write-auth, refused mid-actuation). The grid resolver reads every panel: presence is Grid OK only if every fresh panel agrees and false if any fresh panel reports not-OK. `gridWatt` is summed over fresh panels.

A panel freshly reporting no grid drops its own Cores' ac_in. The declared-grid veto is any panel's last not-OK reading (`panelVetoes`), clearable only when no vetoing panel is fresh. `atReserveFloor` is any panel's. Every pool alarm reads its own panel's verdict (`livePoolGridBackstop` over `panelScopedDevices`) and the plant backstops only when every pool does. Panel rosters persist with the pin (`lastRoster`).

Each secondary panel carries `-<serial>` reserve, source, circuit, reserve-blind and SoC-band alerts (`secondaryPanelAlerts`), its own spoken SoC ladder and a drain-measured runway alarm (`panelRunway.ts`, "at the current drain").

`housePoolFallbackSoc` keeps the house ladder's blind fallback on the house panel's own Cores; `panelLoad` and the web flow model sum every panel; bench-spare muting is disarmed only while a panel's roster is missing (`multiPanelRosterUnsound`). One panel: unchanged. Harness: `scripts/mutate-multi-panel.mjs`; nine harnesses repointed.

**v1.184.0 — three small gaps.**

(1) `POST /api/grid-veto/clear` (write-auth) and the dashboard's "Grid is back — clear" (`components/GridVetoClear.tsx`, driven by the snapshot's top-level `grid`, so it also appears with no projected panel): offered only while `GridBackstop.vetoClearable` (a declared grid vetoed by a reading the panel is not refreshing: `panelFresh !== true`).

It stamps `DeviceSnapshot.gridVetoClearedAtMs` on the panel(s) (carried through `setDeviceList`), resets their `lastGridReading` (so the next not-OK reading is persisted again) and forgets the persisted readings. The veto ignores readings taken at or before the stamp — the panel's next reading counts again.

(2) The v1.79.0 starved-feed rule for `baseline-*` anomalies never ran: `computeBaselineAlerts` runs in the analytics worker, where the message-rate-floor collapse state is never set. `alertMonitor` now applies `applyStarvedFeedFilter` on the main thread (by the alert's new `sourceSn`), exempting idle-held Cores (`rateFloorIdleHeldSns`); a `baseline-*` entry already raised is frozen on the falling edge, not resolved, while its Core is in `starvedFeedSns`.

(3) `server/src/logHooks.ts`: the Fastify logger's `logMethod` hook demotes an end-of-stream "premature close" (a client hang-up) from error to debug. Harness: `scripts/mutate-three-small-gaps.mjs` (11 mutants).

**v1.183.0 — the last three audit findings.**

`web/src/cards/cardText.ts`: `outlookOf` (no projection → "—", neutral), `strategyExclusion` (`loadIsEnable: false` is the load-strategy flag from `LoadStrategyCfg`, not the relay — "not in the SHP2's load strategy", with the power drawn; no strike-through; listed after the shed order, unranked and untiered), `remainSuffix` (the DPU countdown is "to full" / "to empty" by `batAmp` sign; `packCountdownLabel` does the same for the Thermal page's pack readout by pack input vs output, and the telnet tag is `GEN.n.TTF.MIN` while charging, `RUN.MIN` otherwise).

`web/src/charts/axisFormat.ts`: `kwTick` for the Forecast chart's labelled kW axis and `compactTick` for the trend charts (two decimals, trimmed: recharts steps in 50 W multiples), whose unit moved from every tick to the axis label. Harness: `scripts/mutate-audit-last-three.mjs` (8 mutants).

**v1.182.0 — dashboard figures cover the home.**

`computeTotals` adds `fleet.homeCoverage` (home Cores and the panel only, averaged per device so a dark home Core — counting 0 — weighs as one device, not one series against ~14) and `fleet.panelLoadCoverage` (lowest across panels; null with no panel); the Today card reads them ("not measured today" at 0).

`computeDegradation`, `computeChargeCurveFingerprint` and `computeThermalEvents` tag packs `home` (`tagHomePacks`, panel membership); the Battery page scopes fleet capacity, the SoH range and the charge-curve/thermal lists to home packs (`web/src/cards/batteryScope.ts`). The Alerts badge (`alertBadge`) counts a learned CRITICAL. `energyFlowModel.membershipUnknown` keeps the Batteries title honest while the panel's source list is unknown.

The night-charge status carries `reserveWriteMaxPct`; the card shows the clamped write (`reserveWriteLabel`) and clears an actuation banner by `actuationBannerVisible` (6 h after the CONFIRMED revert, `revertVerifiedAtMs`; a restore the panel has not confirmed while retrying or escalated — `revertUnconfirmed` — stays up and is not called "Completed"). Harness: `scripts/mutate-dashboard-audit-four.mjs` (10 mutants).

**v1.181.0 — a replayed Core proves no grid flow; the runtime alert's grid rule runs on the main thread.** `DeviceSnapshot.contentChangedAtMs` (set by `SnapshotStore` from `dpuContentWitness`, carried through `setDeviceList`) replaces `lastTelemetryAtMs` in the Core-import freshness gate, and `resolveGridBackstop` zeroes Core import while the panel freshly reports no grid. `computeForecastAlerts` (analytics worker) no longer resolves the grid; `alertMonitor` applies `applyRuntimeGrid` with its live verdict. Harness: `scripts/mutate-core-replay-runtime-grid.mjs` (7 mutants).

**v1.180.0 — the declared-grid veto survives a restart.**

`SnapshotStore` persists the SHP2's last not-OK grid reading per serial (`grid-reading.json`, `GRID_READING_PATH`; written on change, deleted on Grid OK, production-only by default) and rehydrates it as `lastGridReading` on first sight; `resolveGridBackstop` finds an unprojected panel by identity for the veto (Grid backstop resolver, "Surviving a restart").

The store loads the file at construction, and until the panel's own serial appears in a `/device/list` it hands the reading to the resolver directly (`persistedGridAbsent`), so a restart made while the cloud is unreachable (or while lists come back without the panel) keeps the veto too; a different panel listed prunes a replaced one's entry.

Harness: `scripts/mutate-grid-reading-persist.mjs` (15 mutants); `mutate-grid-veto-boot-zero.mjs` veto anchors repointed.

**v1.179.0 — a stale "Grid OK" asserts nothing, and neither does a stale grid flow.**

`computeShp2GridConnected` (the resolver's presence term and the `shp2_grid_connected` sensor) and `computeHomeGridWatts` (`gridWatt`) require `shp2ReadbackFresh` — online, a REST quota within `SHP2_READBACK_STALE_MS`, not shadowed — instead of online-and-unshadowed alone; `computeGridImportWatts` counts a Core only while its `lastTelemetryAtMs` is within the same window (Grid backstop resolver, "Presence freshness").

`GridBackstop.presenceUnknown` separates "nothing can be heard" from evidence of absence, and the night-charge and force-charge deciders get `gridPresent: null` in that case. EcoFlow REST reads carry `ECOFLOW_REST_TIMEOUT_MS` (30 s) so a hung read cannot hold the poll past the window; writes keep undici's defaults. `GridBackstop.panelFresh` publishes the panel verdict, and the Energy flow card treats a stale panel as frozen.

`resolveGridBackstop` takes an optional `nowMs`. The declared-grid veto still reads the last reading. Harness: `scripts/mutate-presence-fresh-readback.mjs` (13 mutants); `mutate-cloud-shadow.mjs` viii and ix repointed at the new gate.

**v1.178.1 — sums and readiness read the same moment.** Both publishers (`buildState`, `/api/ha-state`) now take `aggregateFleetFlow(snap.devices)` after the reports' `await Promise.all`, with no await between it and `publishReadiness`. `snap` is the store's live object: taken before the await, the sums were computed before the first poll while readiness — evaluated after it — saw projected devices, so `fleet_battery_net_watts` and `panel_load_watts` still published a boot-time 0 at the v1.178.0 deploy. Pinned by a source-order test; harness `scripts/mutate-grid-veto-boot-zero.mjs` (32 mutants).

**v1.178.0 — a measured "no grid" outranks a declared grid; boot placeholders are null.**

`resolveGridBackstop` vetoes a declaration (`input_boolean.grid_available` or `GRID_AVAILABLE`) when the panel's last reading is any `gridSta` other than 1 (`declared = declaredRaw && panel.projection.gridConnected !== false`), at any SoC, until a newer reading says Grid OK or grid flow is measured; before, away from the reserve floor a toggle left ON kept the grid backstopping through an outage and the runway audible gated silent (Grid backstop resolver, 4.2).

Both state publishers pass their payload through `publishReadiness.ts`, which nulls each field group until its own input exists ("Publish readiness" in the honest-null summary). The veto is not lifted by silence (offline, cloud-shadowed, unrefreshed or just-reconnected panels, or a reply without `gridSta` — `DeviceSnapshot.lastGridReading`): each such lift republished "grid present" mid-outage.

`getDayForecast` sets `pvForecastUnavailable` (no PV history on the published display basis), and the curtailment, carbon and tariff reports carry `basisComplete`; `pv_curtailment_active`'s template renders null as unknown. Harness: `scripts/mutate-grid-veto-boot-zero.mjs` (29 mutants).

**v1.177.0 — the Runway card says what it computes.** `computeRunway` publishes `troughKwh`/`troughAtMs`/`endKwh` (the islanded trajectory's minimum and end, reporting only — the crossing detectors and the alarm are unchanged) and `recentLoadBasis` (`hour-mean` | `live` | `single-sample` | `carried`). The card's wording follows (see RunwayCard below).

`getDayForecast`'s display next-24 h PV (`forecastPvWhNext24Display`, published to Home Assistant) now applies `pvBiasFactor` and the same per-hour ceiling as the alarm series, and with no missing Core `restoredSolarModel` IS `solarModel` — restoring the v0.78.0 contract that the display figure equals `forecastPvWhNext24` when every Core reports (v0.93.0 had bias-corrected only the alarm series, and the F11 full-coverage gate fits `solarModel` on hours the ungated display refit included).

`troughAtMs` is the empty crossing when the pool empties. Harness: `scripts/mutate-runway-card.mjs` (15 mutants).

**v1.176.0 — dashboard freshness.** The header age and link pill read `lastTelemetryAtMs` (new server clock, content-only) capped at a panel's `contentStaleSinceMs`, over the panel (by identity) and online connected Cores, on the server's clock (`serverNowMs` stamped per WebSocket frame, minimum offset per socket); the pill adds a **stale** state.

Runway, Today and Curtailment poll through `usePolled` and mark a payload that has missed its polls; Today and the Solar tab drop a finished day's totals (`dayEndMs`). The Solar tab and circuit popup no longer store an HTTP error body as data (each crashed the whole dashboard), and a failed Solar history series keeps the last good chart. Harness: `scripts/mutate-dashboard-freshness.mjs` (23 mutants).

**v1.175.0 — the Energy flow card and `panel_load`.**

The card draws the grid to its destinations (`gridToCoresW` into the Batteries, `gridToHouseW` into Loads) instead of drawing the whole main-line total into the Batteries with the only Loads edge leaving them; Loads edges are attributed from the fresher meter (the Cores' `acOut`) and always sum to the Loads node, instead of `Math.max(load, acOut)`; a frozen or silent panel reads "—"; the Loads subtitle counts paired circuits.

The recorder's `panel_load` sum starts at null, so a silent panel writes no row instead of a fabricated 0 W, and the runway's carried-forward recent load expires two hours after the last real reading (`RUNWAY_LOAD_CARRY_MAX_MS`). Harness: `scripts/mutate-energy-flow.mjs` (15 mutants).

**v1.174.0 — two transients stop speaking.** The MPPT string error codes are debounced (see the
alert catalogue above). `vdiff-warn-*` and `peer-voldiff-*` are held off the spoken condition until
the spread has stood for `IMBALANCE_SPEAK_HOLD_MS` (10 min) — `heldForImbalanceConfirm` filters the
array that feeds both `conditionFromAlerts` and `messageFor`, reading age from the
restart-persistent onset sidecar (`getAlertOnset`) so a daily restart does not reset the hold. The
filter is severity-scoped: the `vdiff-crit-` CRITICAL is never held, and cards, pushes and the
digest are untouched. Harness: `scripts/mutate-alarm-transients.mjs` (12 mutants).

**v1.172.0 — ghost pack slots are hidden** (`packPresence.ts`, applied after every DPU projection in
`snapshot.ts`). The cached raw quota never forgets a `hs_yj751_bms_slave_addr.N.*` slot, so a removed or
renumbered pack lingered at its last readings.

A slot frozen ≥ 10 min behind every kept pack is hidden when the Core's `bpNum` is below the slot count,
or when it repeats another slot's `packSn`. **v1.187.1 — the hide survives a restart.**

After a restart every slot is first seen at the same instant, so a ghost was projected again for ~10
minutes after each one: alerts raised on a pack that does not exist, HA's warning count one higher, stale
`pack<n>_*` samples written to the recorder and rows added to the cleared-alert ledger.

A slot hidden by the serial rule is now recorded as a ghost (`PackGhost`: its exact `packFingerprint`, the
time its readings have stood unchanged since, and whether that time is an observed change) and persisted
by the store in `pack-ghosts.json` beside the database (`PACK_GHOSTS_PATH` overrides; outside the add-on,
only that variable enables it), written atomically only when a ghost changes (a failed write is logged
once and retried). **v1.187.1 (log review)** — a save pending only from an earlier failure is retried at
most once per `PACK_GHOSTS_RETRY_MS` (60 s), and at once after a backward clock step.

A ghost change still saves at once. The store projects on every MQTT delta (~1 Hz per Core), and a full or
read-only `/data` made every projection a synchronous temp-file write and rename on the event loop that
also evaluates the alarms.

A slot whose reading in a new process is byte-identical to its ghost, while another slot carries its
`packSn`, keeps the ghost's time (clamped to now) instead of "now", so the same rules hide it on the first
projection.

Only the serial rule's evidence is carried: a slot hidden by the count rule alone is what a pack that has
stopped reporting looks like (a loose cable, a BMS that shut down), and no alert stands for a hidden slot,
so it is not recorded and keeps the v1.172.0 restart behaviour — shown after each restart until the live
packs move past it.

A ghost whose serial no other slot carries is not carried; with its readings unchanged it is kept.

Neither rule is loosened — the count rule still needs a positive `bpNum` below the slot count, the serial
rule a repeated `packSn` — and any other reading in the slot (a re-inserted pack, anything that moved) is
first seen "now" as before and retires the ghost. A malformed file or entry is ignored
(`parsePackGhosts`).

The hide line states the time as what it is: `readings unchanged since <ISO>` for an observed change, `…
or earlier` for a first sighting (v1.172.0 printed the boot instant as "frozen since").

**v1.171.1 — the 2026-09-20 audit fixes.** (1) `cancelStalePriorArm` (index.ts): every
non-charge evening decision cancels a prior night's never-applied arm whose window has not
opened — the Sat→Sun shared-window case wrote against tonight's own HOLD. (2) `ecoflow/rest.ts`
rejects a code-0 reply with a null payload by name, and `snapshot.ts setDeviceQuota` refuses an
empty raw quota, which together stop a vendor empty-success from emptying `packs` and resolving
every pack alert. (3) `alertMonitor.ts` holds a failed push for the morning digest.

**v1.171.0 — the hourly charge-curve scan is bucketed** (`CHARGE_CURVE_BUCKET_SEC` = 60,
analytics.ts). Unbucketed it stalled the single analytics worker 16-20 s per hour and doubled
alarm latency for every condition that worker serves; the 200-day window is unchanged and the
report is identical (checkpoints ±1.5%, medians, a >100 W charge gate).

**v1.170.0 — the 80+ coast is retired** (2026-09-18). The software stop applies at every
target again, at `forceChargeStopPct` = min(target, the synced whole-number ceiling). The live rate
is also bounded by connected slots × `FORCE_CHARGE_PROVEN_KW_PER_SLOT` (5.5 kW, the least each Core
has been seen to take).

**v1.169.0 — the force-charge start follows the live charge rate.**

The panel caps its total grid import (measured pinned at 19.0-19.1 kW) and the house shares it, so `forceChargeRateKw` =
max(1, (`ARB_GRID_INPUT_CAP_KW` − live house load) × √RTE), with the house load summed from the SHP2 circuits
(`shp2HouseLoadKw`, = `panel_load`); `forceChargeStartAtMs` takes it, falling back to the fixed 10 kW when unknown; a
known rate under 1 kW is floored, never replaced by the faster fixed rate.

The start also budgets the planner's P90 EV energy for the rest of the same window (`evDisplacedKwh` =
`evContention.windowEvKwh` × √RTE), which a pre-switch-on reading cannot see. The cap has one reader
(`gridInputCapKwFromEnv`) shared with the planner.

Measured 2026-09-18: at an 80+ ceiling the panel stops importing and the house draws the pack (90 → 86% by 05:00) — the
"coast on grid" of v1.168.0 did not hold; wording corrected, behaviour unchanged.

**v1.168.0 — the Thursday rule, the median surplus, coast on grid, and an OFF deadline**
(2026-09-17).

(1) When tonight is a full-length cheap window (≥ 3 h) and the next full-length one opens more
than 24 h after it closes (`longGapAhead`, from the tariff calendar; shorter windows are stepped
over by `nextFullCheapWindow`), cost mode sets the morning-solar headroom aside and fills to
`ARB_COST_MAX_SOC_PCT` — Thursday nights, before Friday's 1-hour window and the all-off-peak
weekend.

(2) The cost ceiling leaves room for the **P50** morning surplus (`morningPvSurplusP50Kwh`; the
P90 stands in when it is unknown, and still drives the resilience over-buy flag). The plan reports
`longGapAhead` and `costCeilingSurplusKwh`.

(3) For targets ≥ 80 the panel's own `foceChargeHight` holds the pack at the target with the house
on grid, so the software `target` OFF applies only below 80 (`panelHoldsTarget`); force-charge
stays on until the window-end OFF. (4) `forceChargeOffDeadlineMs` — the later of first-OFF
+ 30 min and window-end + 60 min: a force-charge of ours not verified off by then escalates once
(audible + push) whatever the readback or ACK state, saying "could not confirm" when there is no
readback; `runForceChargeTick` runs it even with the panel missing from the device list. It
pages on its own record (`forceChargeOffDeadlinePagedAtMs`), so a quiet-hours-silenced earlier
escalation cannot disarm it; once escalated, the OFF is re-sent blind every 15 min.

**v1.167.0 — force-charge runs to the target, just in time** (design 2026-09-17).

Any target above the 50% reserve is reachable: force-charge stops the moment the pool reaches the
announced target (`forceChargeCeilingPct`), and the panel's `foceChargeHight` — synced to
`clamp(target, 80, 100)` when the night goes live and restored afterwards — is only a backstop.

It starts late: `forceChargeStartAtMs` = window end − (kWh still needed ÷ 10 kW planned + 15 min),
recomputed each tick from the live pool, because a pack filled early is drawn back toward the 50%
reserve by the house once force-charge is off, while the reserve itself holds the house on grid
until the start.

Unknown SoC never starts it or stops it early; the v1.165.0 OFF rails all apply.

★ Outage behaviour with force-charge ON remains **unestablished** (no vendor text, never happened
here); just-in-time shrinks the nightly exposure to ~1 h but does not settle it — see the attended
breaker test in the module header.

**v1.166.0 — the telemetry-blind alarm remediates first** (policy decision 2026-09-17).

When the `telemetry-blind` alert first goes active, `blindRemediation.ts` fires the MQTT session
rebuild immediately and holds the alert non-annunciating (no voice, no push; still on-screen and in
`/api/health`) for at most 5 min. Telemetry back ⇒ it clears never having sounded; still blind at
the deadline ⇒ the alarm fires as before.

No remediation available (the shared 6/rolling-24h heal budget spent, or a heal under 15 min ago —
the last remedy did not hold) ⇒ it sounds immediately; with no remedy registered nothing is held.
Only this alert is gated. The force-charge now logs why it declines to start, and a critical held
silent by policy logs once per episode.

Harness: `scripts/mutate-blind-remediation.mjs`. **v1.187.10** — the end of a held episode no longer
claims a cause ("telemetry RESTORED by the remediation"): the phase goes idle whenever the blind
verdict clears, including when the stale-shadow latch is released because the payload became
unmeasurable.

It reads `the blind condition cleared N s after the MQTT rebuild (inside the 5-min hold) — … the
timing suggests the rebuild, it does not prove it` (`blindRestoredLine`). The stale-shadow latch
SETTING (grid presence UNKNOWN) logs at warn (`SnapshotStore.setWarnLogger`, wired by
`startPollLoop`); its movement and release lines stay info.

**v1.165.0 — force-charge continues past the reserve.** The reserve cannot exceed 50% (the device's
own limit, v1.164.0), and on 2026-09-16 the panel reached 49% by 01:00 and sat flat until 05:00.

On a night whose reserve write is applied **and** readback-verified, `nightForceCharge.ts` switches
`ch{n}ForceCharge` ON for the connected slots and holds it until the window closes; the panel's
`foceChargeHight` is synced first to the night's **economic ceiling** — `min(ARB_COST_MAX_SOC_PCT,
full − P90 morning-solar surplus)`, captured at arming (`forceChargeCeilingPct`) from the same
`costCeilingKwh` the planner uses — and the device ends the charge.

A ceiling below the panel's 80% force-charge minimum leaves the night reserve-only. It does **not**
stop at the ceiling in software: with the reserve at 50%, that would let the pack serve the house
back down toward 50% for the rest of the window.

OFF fires on window end, cancel, revert, grid loss (resolver or `gridSta=0`), disable, or a 7 h
backstop; it is write-ahead, readback-verified (6 min grace, above the 5 min per-slot cooldown),
re-issued, escalated, and keeps verifying after escalation. `armFromPlan` refuses to bury an
unverified force-charge. Kill switch: `ARB_COST_MAX_SOC_PCT` ≤ 50. Harness:
`scripts/mutate-force-charge.mjs`.

**v1.161.0 — the write ceiling is 90%, raised from 50% (2026-09-16).** `ARB_COST_MAX_SOC_PCT` has been set to **90** in
the live options all along; the 50 in `RESERVE_WRITE_MAX_PCT` is what made every value the option's `int(50,100)` schema
allows above 50 inert.

On 2026-09-16 the engine asked for `setpointSocPct: 100` and wrote 50.

★★ The old bound described itself as *the device's documented [10, 50] range* in four places **without citing a
document**, and no vendor source on disk mentions `backupReserveSoc` at all — so whether the SHP2 enforces a ceiling of
its own is **unverified**.

The actuator no longer needs that answer in advance: see *Device-ceiling adoption* in §15 (8b. Supervised write mode,
Apply step), which turns a hardware limit into one log line instead of a false forfeiture page, and makes the first
raised night settle the question from the readback.
