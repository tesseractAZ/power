### 4. The alert monitor — `startAlertMonitor()` (`alertMonitor.ts`)

**WHAT.** Runs `evaluate()` every `EVAL_INTERVAL_MS` (`ALERT_EVAL_MS`, default 20 s), re-entrancy-guarded (`evaluating` latch — an overlapping tick during a hung send is skipped).

- **Boot gate (v1.186.0):** no pass runs (no publish, no first-run seeding, no onset prune) until the store is hydrated by its first complete poll or `BOOT_HYDRATION_MAX_MS` (`ALERT_BOOT_HYDRATION_MAX_MS`, default 30 s) passes. Past that bound the monitor evaluates on the data that exists and logs a WARNING; offline and telemetry-blind alarms still fire.
- **Order of a tick:** Each tick: assembles the full alert list from all sources above, `store.setAlerts()`, `buildIncidents()`, then processes rising edges, the morning digest, and falling edges.
- **One state of the store (v1.197.1):** the HA state refresh for the grid verdict (`haStateCache.refreshIfStale`, when `GRID_PRESENCE_ENTITY` is set) is awaited BEFORE the connectivity context is built, and nothing is awaited from the context to `computeAlerts`.
- `store.get()` is the live map, so a quota landing during an await between the two projected a panel the context still described as dark: its reserve-alarm-blind read blind since that quota and was missing for one pass (a "Resolved" push, then the alarm again).

**Worker-served inputs.** forecast, storm-prep, curtailmentAlerts, baselineAlerts and forecastAlerts are last-good feeds (`createLastGoodFeed`): each tick waits at most `ALERT_FEED_BUDGET_MS` (2.5 s) and otherwise carries the last good value, never an empty list.

- **Budget carries:** The worker's recompute of the four analytics feeds routinely outlasts the budget, so a one-pass budget carry is the normal path and is **not logged** (v1.187.0).
- **What is logged:** A carry is logged when the read FAILED (at once) and when a budget carry reaches `ALERT_FEED_CARRY_LOG_PASSES` (2) consecutive passes. It is also logged, as a WARNING through the monitor's warn sink, once per episode, at `ALERT_FEED_STUCK_WARN_PASSES` (15, ~5 min; the four worker feeds — storm-prep keeps the info sink, its line still reads "WARNING —"). The line "fresh again" is logged only for an episode whose carry was.
- **Status route:** `/api/notify/status` `alertFeeds[]` reports each feed's `warm`, `ageMs`, `carrying`, `lastError` and `carryEpisodes` (every carry since boot, logged or not).

#### 4.1 Rising edges, debounce, dispatch decision

For each alert not yet tracked, the monitor queues a feature snapshot (§6; taken detached after the tick's dispatches since v1.186.0, `captureFeaturesDetached`) and counts the rise with `recordRise()` only when the alert annunciates (`autoTuneCounts`) and is not a re-track of a condition that predates the restart (`bootRetrackDecision`).

- **Seeding and its exceptions**
  - It then seeds a `TrackedAlert` with `notified = bootSeedNotified(...)`. A boot-standing alert is seeded as already notified, except an outage event, one a maintenance window held (4.7), one that took over from a milder alert (section 14), and a critical or a `temp-slot-` alert with no notify-state record.
  - Since v1.208.0 a `shp2-pool-out` alert with no such record is excepted too: the store restores that alarm from its own state file, so a restart between its raise and its push would otherwise leave it standing and never pushed.
  - Since v1.220.2 so is an alert the process before this one left on file as never announced (*The restart record* below). Since v1.220.3 so is one left on file as muted and never announced, which is judged at the first evaluation on which it stands without a mute.
  - The last exception, also since then, is one whose delivered record the boot sweep read as ended in the quiet hours.
- **Pool-out alarm raised anew**
  - Before that, a standing `shp2-pool-out` alert whose notification on record is an earlier episode's is made a new one (`poolOutEndedEpisodeAt`, v1.208.0): when the tracker holds an end record at or after that push (`SnapshotStore.poolOutEndedSince`), the alarm that was pushed is over and the one standing was raised since.
  - The old tracked entry, if there is one (its "Resolved" was waiting for the quiet hours), is retired at that end through the path a clear uses, the notify record is dropped, and the fresh entry is pushed at the next evaluation under the same card, with the delivered-push flag carried so the card is still owed its dismissal.
  - Without it a second loss in one night, or one after a restart, continued the old entry and was never pushed.
- **Alerts already tracked:** For an already-tracked alert it updates `peakSeverity` (the most-severe severity ever reached), refreshes the notify-state record if older than `NOTIFY_STATE_REFRESH_MS` (12 h), and — if annunciating — computes the dispatch decision.

**Debounce.** `DEBOUNCE_MS` (`ALERT_DEBOUNCE_MS`, default 60 s). Critical alerts bypass this debounce (0 ms) so a brief critical isn't swallowed. The push hold-downs of `pushDebounceMsFor` (§4.5) still apply on top, so a fresh `vdiff-crit-` push waits `SETTLE_PUSH_DEBOUNCE_MS` (5 min); only an escalation to critical skips every hold (`escDebounceMs = 0`). The per-circuit load-anomaly family (`baseline-(ch|pair)N_w-…`, `isSustainGatedLoadAnomaly`) uses a much longer fire debounce `BASELINE_LOAD_SUSTAIN_MS` (`BASELINE_LOAD_SUSTAIN_MS`, default 8 min) so a normal compressor cycle clears inside the window and never pushes.

**Escalation.** `isAlertEscalation(prev, severity)` — an alert that has escalated above the severity it was last acted on (dispatched OR queued) re-notifies even after a prior push; a critical escalation bypasses debounce.

**The pure decision** `decideAlertDispatch({qualifies, alreadyNotified, alreadyQueued, escalated, debounceElapsed, inQuiet, breaksThrough})`:

```
eligible = (!alreadyNotified && !alreadyQueued) || escalated
if !eligible || !debounceElapsed || !qualifies → 'none'
return inQuiet && !breaksThrough ? 'queue' : 'dispatch'
```

`qualifies(sev, cfg.minSeverity)` gates on the configured minimum severity.

**After the first push (v1.230.0).** A fault in the equipment (`isEquipmentFault`) is pushed and spoken again until it is acknowledged or over: an hour after it was first seen when that falls between 7 AM and 10 PM, then at 9 AM and 6 PM on the site clock. A timer of its own makes these, not this decision; a fault read from a Core itself is not repeated while that Core is offline in the cloud (broadcast chapter, section 2.7).

#### 4.2 Quiet hours (F1) and the morning digest

- `QUIET_WINDOW` = `NOTIFY_QUIET_HOURS` parsed as whole hours `HH-HH` (`parseQuietHours`, read through its `config.ts` row; default `"22-06"`; a blank or malformed value is no window). `inQuietWindow` judges the **site hour** (`siteHour`: `SITE_TIMEZONE`, else the container's `TZ`, else `America/Phoenix`; v1.191.0 — the host's `getHours()` before) and handles the midnight wrap; the audible quiet hours (`BROADCAST_QUIET_HOURS`) go through the same function. During quiet hours warning/info are queued for the morning digest.
- `CRITICAL_BREAKS_QUIET` (`CRITICAL_BREAKS_QUIET_HOURS`, default **false**) — when false, critical alerts are ALSO held for the digest (nights stay truly quiet); set `true`/`1` to be woken for criticals.
  - **The digest's last line:** At the default, every tier including critical is held until `DIGEST_HOUR`, and the digest's last line says so and names the option; with it set, that line says that criticals are pushed at any hour. Either names the one exception (next sentence), and since v1.223.0 neither speaks of the list above it: a critical whose push had failed stood over "the items above are warning/info".
  - **Alerts pushed in quiet hours:** An alert that carries `pushInQuietHours` (v1.208.0: `shp2-pool-out` only, stamped from `poolOutDelivery`) is dispatched inside the window at any severity, because the digest prints a title and none of the detail; its speech is unaffected. The same flag exempts the alert from the push debounce. A send of it that failed is tried again after a wait, as every alert's is since v1.220.2 (see *Notify-state persistence & boot reconcile* below).
  - **Digest while a push is owed**
    - The digest does not mark such an alert notified: a digest that goes out while its push is still failing lists it by title, clears its wait, and leaves the push owed.
    - Since v1.220.2 the same holds for every hold that is a push that failed (`failedSends`), whatever the alert: only a hold for the quiet hours is settled by the digest, and the digest line of a failed push ends "(its own push failed)".
  - **Ended with the push undelivered**
    - Since v1.223.0 so does the line of an alert that ended with its push undelivered, also where the push failed in the evening and the alert was held from the start of the quiet hours on (`pushMissed`); it stands under "Ended before their own push could be sent:", and the title counts it apart ("+ 1 whose push failed").
    - That line is the only word of it, and it had stood under "self-resolved (informational)" like any other. Such an episode has a record of its own, so the same alert's next one of that night, held or over, does not take its place.
    - The mark is of one run of the add-on: an alert that stands through a restart in the quiet hours and ends after it is listed as any of the night.
  - **Heading for failed pushes**
    - Since v1.220.3 the failed pushes that still stand have a heading of their own, "Alerts whose own push failed:", below the quiet-hours list, which reads "(none)" when every line is a failed push: by day a failed push was not held for the quiet hours, and the first heading said it was.
    - The note says no more than that: such a hold may also have stood through the night (restored after a restart, or held and risen after the quiet hours).
  - **Failed rise that eased**
    - One case is settled there after all: an alert that was already announced and whose failed rise has eased back to the announced level is no longer owed a push, so the digest line is its report and its mark goes (left queued, its end by day was filed for the next digest as an overnight one).
    - Since v1.220.3 this is asked before the `pushInQuietHours` case, so it holds for `shp2-pool-out` as well. Settled there, a critical whose push failed in or just before the digest hour arrived only as a line of an info-priority digest.
- `DIGEST_HOUR` (`NOTIFY_DIGEST_HOUR`, default 7; a cleared field reads as 0, midnight). `dispatchDigest()` fires once a site day (`digestMayGoOut`, v1.220.2): in the `DIGEST_HOUR` hour, or, when that hour passed with the add-on down or with every send failing, at the first evaluation after it on the same site day that is outside the quiet hours.
  - **Missed hour and site day:** Until then a missed hour left everything held for the next day's digest. The settled day is on file with the queue (`digestDay` in `digest-queue.json`), so a restart neither repeats a digest nor loses the catch-up; after its hour with nothing held the day is settled with no message. Its day key (the vendor-ledger line) and the clock times of its overnight section are on the site clock too.
  - **The digest's order and entries:** It is sorted most-severe first, one line per subject with ISA-priority labels. It only digests entries still legitimately held (`tracked.get(id)?.queued === true`), and on success marks them notified + `pushSent` + persisted (deferred from queue-time, so a pre-digest restart re-queues rather than drops).
  - **Level the digest settles**
    - The level it settles is the one that was told: since v1.223.0 a held critical that has eased by then is settled at the level announced before the night, and at least as a warning.
    - Its line is a report after the fact; settled at critical, the next critical of the same episode was no rise any more and was never pushed (the pool at its reserve, the grid out from 02:00 to 03:00 and out again at 10:00).
    - A critical that still stands is settled as one. The same rule (`heldCountsAs`) is asked at every evaluation while an alert is held, so a critical that comes back after the quiet hours and before the digest is pushed there and then, and leaves the digest.
    - That the digest listed a critical is kept beside the level it settled (`listedCritical`, on file too): the end is owed for what was told, also with `NOTIFY_MIN_SEVERITY` at `critical`.
  - **Failed send or no channel:** A failed digest send does not settle the day: it is tried again at each evaluation within the hour, and after the hour at the waits of a push that failed (`pushRetryDelayMs`), and at the last evaluation before the quiet hours whatever its wait (v1.223.0). No channel configured ⇒ it logs loudly and drops the queue.
  - **Panel-slot temperature alerts:** A held panel-slot battery temperature id (`temp-slot-…`, v1.219.0) that left the set overnight did so on a transition its producer recorded, which may be a change of level or an end that says nothing of a cooling. The digest lists it under "Fired overnight and then replaced or ended", with the transition's own word and title (`panelSlotTempNotice`), never as "self-resolved". The title counts it as "changed or ended overnight".

**What is held, and what became of it (v1.220.1).**

- **Push policy at the hold:** An alert that rises in quiet hours is held only if the day would have pushed it: `pushPolicy` (the auto-tune verdict, then the priority switch) is asked at the hold as at a push, and one it keeps on screen gets the notify-state record of a suppressed push instead of a queue entry. Until then the digest pushed at 06:00 what the auto-tune keeps off the phone by day.
- **Label of a line:** A line is labelled at the tier the alert's own push would carry (`[Low]` for a family the auto-tune demotes).

The digest calls an alert "self-resolved" only when it simply ended:

| What happened overnight | Section and text |
|---|---|
| ended | "self-resolved HH:MM" |
| ended in any of these ways, its own push undelivered (v1.223.0) | that line with "(its own push failed)", under "Ended before their own push could be sent" |
| ended, and a worse alert of its family stands when the digest is sent (v1.220.2) | "ended HH:MM, since HH:MM Replaced: `<title of the worse alert>`" |
| ended in words other than a clear (an end notice: an unread energy-source slot, an MPPT string that went dark, a circuit that reads 0 W; v1.220.2) | "then at HH:MM `<the notice's word and title>`" |
| replaced by a worse alert (`resolveHandoffOwner`, *Ownership handoff* below) | "then at HH:MM Replaced: `<title of the worse alert>`" |
| ended, and standing again when the digest is sent | "… and active again since HH:MM", with "as [tier] title" when it stands at another level |
| held before a restart, replaced while the add-on was down | "held before the add-on restarted, since then Replaced: `<title>`" |
| held before a restart and not seen since | its title, under "Held before the add-on restarted and not seen since, so whether they ended is not on record" |

The three in between are listed under "Fired overnight and then replaced or ended".

- **Several lines for one id:** An id is listed once, except that an ended episode more severe than the one held now keeps its own line, and one whose own push failed has its own beside any other (v1.223.0).
- **Waiting after a start:** Within ten minutes of a start (`LEARNED_RESOLVE_GRACE_MS`) the digest waits while a held alert is missing only because its feed has not delivered or no poll has completed (`coldFeedOwns`, `heldForHydration`), and never into the last five minutes of the time it may go out in (`DIGEST_LATEST_WAIT_MS`: of its hour, or of the day before the quiet hours begin).

**Times and lines as they stand (v1.220.2).** An ended alert is dated when it left the alert set (`TrackedAlert.absentSince`), not when its "Resolved:" could be sent: an alert pushed by day that ended at 01:10 was printed with 05:00.

- **Title of a held line:** A held line prints the alert's title as it stands when the digest is sent, not as it was when it was held; one that has eased since keeps the line and the level of its most severe hold.
- **Source that cannot be read:** When the source of a held alert cannot be read at that moment (its device offline or stale, or the panel leaving its slot unread), the line ends with a note of the last reading: "(last read HH:MM)", or "(its slot is not read now)" for an energy-source error (`digestLastReadNote`).

Queue mechanics: `action === 'queue'` sets the `queued` flag and `notifiedSeverity` (NOT `notified`, and no notify-state record), so a restart re-evaluates the alert.

- **What the queue holds:** The queue holds only alerts that still stand; an episode that ends leaves it for `overnightResolved` with a copy of the alert (`noteOvernightEnd`, v1.220.1), one record per id (and one more for an episode whose own push failed, v1.223.0): the most severe, and of equals the latest.
- **On file across restarts:** The held queue and those records persist to `digest-queue.json` beside the DB (`DIGEST_STATE_PATH`, v1.86.0, written on every change) and are rehydrated at boot, so a hold that spans a restart still reaches the digest (`queuedRehydrated`, v1.130.0).
- **Escalation and easing:** An escalation-while-queued replaces the held entry in place (one line, escalated severity), and since v1.223.0 a milder one does not: a critical whose push failed and that was tried again as the warning it had eased to was listed as the warning.
- **Holds already pushed:** A hold that has been pushed since (a critical restored by a night restart, sent after 05:00) leaves the queue, and a settled digest forgets every restored hold (v1.220.1).

#### 4.3 Incident clustering — `buildIncidents(alerts)`

Groups the current alert list into `Incident`s so a cascade fires one notification, not five:

- **Pack-scoped** (`inc-core{N}.pack{M}`) — 2+ alerts on the same (Core, Pack); title "N concurrent alerts on Core X · Pack Y".
- **Core-scoped** (`inc-core{N}`) — 2+ alerts on the same Core with no pack; a same-category Thermal cluster is titled "Thermal cascade on Core X".
- **System-scoped** (`inc-system-<id>`) — orphans with no Core/pack pass through as 1-alert incidents.

A single alert on a pack or a Core is a 1-alert incident under its own title (on a Core: `inc-core{N}-<alertId>`). Sorted by severity then alert-count desc. Served at **`/api/incidents`** (`{ incidents }`, cached 15 s).

#### 4.4 Cooldown / churn auto-silence

Family rollups (`AlertActionStats`, keyed by `familyOf`) track `riseCount`, `shortClearsCount`, `neverClearedCount` (longActive), `medianDurationMs` (EWMA), etc. Clear-duration classification (`classifyClearDuration`): `shortClear` = duration ≤ `SHORT_CLEAR_MS` (10 min), `longActive` = duration ≥ `CHRONIC_NOISE_LONG_MS` (4 h). **Every** cleared rise is counted (a sub-debounce <60 s flap is the most transient clear and MUST count as a shortClear — F for auto-demote reachability). Durations are clamped `max(0, ...)` against the Pi's backward clock jumps.

`applySilencingRules(t)` re-derives three flags from current counters on every evaluation (never one-way latches):

| Rule | Trigger | Effect |
|------|---------|--------|
| 1 (info silence) | `severity==='info'` & `riseCount≥5` & shortFrac ≥ 0.7 | `downgradedSilenced` → skip dispatch |
| 2 (warn→info) | `severity==='warning'` & `riseCount≥10` & shortFrac ≥ 0.8 | `warningDemotedToInfo` → notify at info priority |
| 3 (chronic noise) | not critical & `riseCount≥10` & neverClearFrac ≥ 0.5 | `chronicNoiseSilenced` → skip dispatch |
| 4 (high-volume) | not critical & `riseCount≥150` & neverClearFrac ≤ 0.2 | warning→demote, info→silence |

**The rules gate rises only (v1.187.0).**

- **Verdict for a resolve:** `autoTuneDispatchVerdict(t, alert, 'resolved')` always passes: whether a resolve is owed is decided by `shouldSendResolve`, and the resolve carries the HA drawer dismissal and the same-tag phone replacement, so a family that latches after a push can no longer strand that push's card (a latch flipping mid-tick used to drop whichever same-family resolve came last).
- **What resolves do not read:** Neither resolve path reads the rollups or the alert's `annunciate` flag (§4.5), nor (**v1.187.3**) the tier a Rule 2 demotion showed: a "[Low]" push owes its resolve like any other.
- **Remaining difference:** One difference remains by design: a falling-edge resolve goes through dispatch, which honours an ISA priority the operator has turned off in Alert Settings since the push (the resolve is suppressed and logged, and that card stands); the boot orphan sweep sends from a notify-state record, which carries no priority to consult.

**Rebased families (v1.187.0).** `TELEMETRY_FAMILY_BASIS` (alertTelemetry.ts) lists families whose emitter changed what it lets annunciate.

- **Families and their basis:** `baseline-mppt_hv_temp` and `baseline-mppt_lv_temp` have the basis `mppt-load-comparable`: cooler-than-typical and load-explained MPPT readings stopped annunciating. **v1.187.3** `peer-voldiff` has the basis `peer-voldiff-high-side`: since v1.187.1 a lower cell spread than the siblings' is info and `annunciate:false`. Its earlier short episodes were part of the 80.0% that held Rule 2 at its cutoff on 2026-10-01, and without three of them the family read 78.1%.
- **Replay of older lines:** `appendTelemetryEvent` stamps their basis on every new line, and `replayTelemetryEvents` does not replay a line of such a family without it (`rebasedSkipped` / `rebasedFamilies`, logged at boot by `rebasedReplayLine` with what each basis left out — `TELEMETRY_BASIS_DROPPED` — and the verdicts lifted). Like the v1.186.0 scope reset, this can only lift a silence or demotion; a family that is genuinely noisy re-latches from current-rule events (Rule 2 after 10 rises).

**Critical is never silenced or demoted.** `ENERGY_STATE_FAMILIES` are exempt from all four rules (a fast clear is a genuine recovery, not jitter): `backup-soc`, `shp2-below-reserve`, `shp2-near-reserve`, `soc-low`, `forecast-runtime`, `offline`, `stale`, `msg-rate-floor` (v1.120.0), `forecast-soc-dip`, `reserve-alarm-blind`, `shp2-pool-out` (v1.208.0: an episode stands for as long as the Core is out, which is the shape the chronic-noise rule silences). Bench-spare churn rolls up under separate `offline-spare` / `stale-spare` families so it can still be auto-tuned without poisoning home-device stats.

**v1.95.0 — off-panel annunciation demotion.**

- **Before v1.95.0:** Annunciation used to be gated solely by the static `SPARE_DPU_SNS` literal, which describes the bench only at the moment it was written; the 2026-08-20 reconfiguration inverted it, so a benched Core chimed at full volume (19 of 19 pushes and 48 of 67 s of audio in one window) while a live home Core sat inside the literal.
- **Guards on the demotion**
  - A DPU absent from a **non-empty** SHP2 roster is now demoted to `annunciate:false`, with three guards, each mutation-proven load-bearing (`scripts/mutate-off-panel-annunciation.mjs`, 6/6): **hysteresis** — `OFF_PANEL_DEMOTE_TICKS` (3) consecutive absences to demote but **one** sighting to re-arm, so a flickering `isConnect` can never silence a live home Core.
  - **empty roster demotes nobody**, because an unreadable panel is not evidence. And a **thermal-critical carve-out** — a `critical` alert in category `Thermal` is never demoted, since a bench pack that is overheating must page regardless of where it is wired. Pure cores `advanceOffPanelStreaks` / `shouldDemoteAnnunciation` are exported for tests.

**v1.102.0 — pack identity follows the hardware.** Alert ids are keyed `(chassis, slot)`, so a physical pack swap silently re-points a live id at different hardware — on 2026-08-20 `vdiff-crit-<sn>-1` carried through with no resolve and no re-raise, its detail changing from "Deviant cell #31" to "cell #32" mid-episode, merging two batteries into one cleared-alert record.

- **Pack serial on each alert:** Every pack-scoped alert now carries `sourcePackSn` (the BMS reports it on every read). When that serial changes under a live id, `alertMonitor` retires the episode through the SAME helper a natural clear uses — honest duration, cleared-log record — and the rising-edge pass opens a fresh one.
- **Warranty export**
  - `/api/warranty-export` matches on the pack serials a device currently holds, and `?packSn=` narrows the bundle to one pack wherever it has lived; records predating the field still fall back to the chassis match.
  - With no `?sn=`, the export picks its chassis (`warrantyChassis`, v1.191.0): the built-in default while that serial is on the account, else the chassis holding the one latched defective pack, else a 400 listing each Core's serial tail; the `pack-defective-*` details link the export with their own chassis serial (`?sn=`).
- **Ids are deliberately unchanged**: re-keying them would force a one-time fleet-wide resolve/re-raise and break the persisted notified-state dedup, a large blast radius for a narrow correctness problem.

**v1.101.0 — the quiet half.** Demoting off-panel hardware removed the noise but left the inversion: the defective warranty pack, sitting on a bench chassis, was the one battery nobody was paged about.

- **Signature of a defective pack**
  - `pack-defective-<sn>-<pack>` is a STANDING alert (one per device+pack, deduped to a single push, resolving on replacement) raised on a two-leg signature — a BMS protection latch (`packLatchSignature`: SoC ≥ 20 pts below the sibling median, < 25 W exchanged, siblings ≥ 100 W) AND a deviant cell at least `DEFECTIVE_PACK_MIN_DEVIANT_MV` (50 mV) from the pack median.
  - The second leg is a threshold, not a null check, because `packCellForensics` names its most-deviant cell even on a matched pack.
- **Exemption from muting:** Both demotion paths (the bench-spare stamp in `alerts.ts`, the off-panel demotion in `alertMonitor.ts`) consult one shared predicate `isNeverMutedAlert` — critical Thermal, a confirmed-defective pack, a cell at the overvoltage line (v1.187.0) or the multi-panel guard (v1.129.0) — so they cannot drift apart. Harness `scripts/mutate-never-muted.mjs` (8/8). In `dispatch()`, a critical alert is never suppressed even if its family latch was set from info/warning noise.

**v1.108.0 — the LATCH.** The first day the TOU window let the bench bank charge (2026-08-24), the alert fired and resolved three times.

- **Cause of the flapping:** Leg 3 of the live signature (siblings ≥ 100 W) tracks the charger's burst duty cycle, so the alert cleared every time a burst ended. That was a [High] push plus a Resolved push per burst, a cry-wolf cadence on the one alert exempt from every mute path. "Confirmed defective" is a diagnosis, not a live condition.
- **What is recorded:** `defectivePackLatch.ts` records the first full-signature observation per PHYSICAL pack serial (`/data/defective-pack-latch.json`; the 08-20 swap proved faults travel with the pack, so the key is packSn, never the slot). From then on the standing alert is emitted whenever that pack is present — legs or no legs — with a detail that names the confirmation date and the captured evidence.
- **When it clears:** The alert clears when the pack leaves the fleet or via the operator's `POST /api/defective-packs/clear?packSn=…` (write-auth). When the pack leaves, emission stops at once; the record itself retires 48 h later so a replacement with the same SN does not inherit the verdict.
- **Log of a retirement**
  - *v1.187.1:* the retirement is logged through the alert monitor's warn sink, a timestamped structured line at level 40. The line names the pack serial, Core, slot, chassis serial and confirmation date, whether it was the 48 h absence or the 90-day backstop, and the full evidence snapshot.
  - Unwired, it falls back to `console.warn`. The confirmation time is rendered by `isoOrRaw` — the number itself when it is outside the `Date` range, since the file is validated only as a number.
  - A sink that throws falls back to `console.warn` of the record, so a log line can never block the retirement or the alert tick.
- **Confirmation date shown:** The quiescent emission's confirmation date is the site-calendar date, or the value's own first ten characters when it is not a valid instant (`siteYmdOrRaw`, v1.191.0, which replaced fixed UTC−7 arithmetic).
- **API, restarts and tests:** `GET /api/defective-packs` lists the latched records. Without a reported packSn the legs-only v1.101.0 behavior stands — nothing may latch on a slot alone. Confirmations survive restarts; presence tracking is in-memory (a restart merely restarts the 48 h absence clock). Harness mutants vii/viii pin the two silent failure modes: quiescent-emission dropped (the flap returns) and confirmation-never-recorded (latch inert).

#### 4.5 Falling edges + resolve-side dwells

An alert absent this tick is a candidate for "Resolved:". Several family-specific dwells hold the falling edge to stop good-news spam from boundary flapping:

| Family predicate | Dwell | Env |
|------------------|-------|-----|
| `learned` alert within post-boot window | `LEARNED_RESOLVE_GRACE_MS` (10 min) | — (warm-up guard) |
| `isSustainGatedLoadAnomaly` | `BASELINE_LOAD_RESOLVE_DWELL_MS` (8 min) | `BASELINE_LOAD_RESOLVE_DWELL_MS` |
| `isSocResolveDwellFamily` (`soc-low-`; `forecast-runtime-` since v1.220.1: one delivery of the worker without it is not an end, and an end just before the quiet hours is still said, but since v1.220.2 only within `SOC_RESOLVE_QUIET_LATE_MS`, 2 min, after the wait: later than that it waits for the morning like any end) | `SOC_RESOLVE_DWELL_MS` (3 min) | `SOC_RESOLVE_DWELL_MS` |
| `isCellImbalanceResolveDwellFamily` (`vdiff-(warn\|crit)-`, `peer-voldiff-`) | `VDIFF_RESOLVE_DWELL_MS` (3 min) | `VDIFF_RESOLVE_DWELL_MS` |
| `isForecastDipResolveDwellFamily` (`forecast-soc-dip`) | `FORECAST_DIP_RESOLVE_DWELL_MS` (90 min) | `FORECAST_DIP_RESOLVE_DWELL_MS` |

The PUSH side has its own hold-downs in `pushDebounceMsFor`: the settle families
`vdiff-crit-`, **`vdiff-warn-` (v1.158.0)**, `peer-voldiff-`, `peer-soc-`, `soc-low-` and
`dpu-imbalance-` wait `SETTLE_PUSH_DEBOUNCE_MS` (5 min), and `msg-rate-floor-` waits
`MSG_RATE_PUSH_DEBOUNCE_MS` (20 min). v1.158.0 closed a push/resolve asymmetry: the warning
tier of the cell-imbalance family dwelled on the way OUT but not on the way IN, so three of
twenty pushes in the 09-13..15 window were ~3-minute settling excursions. Real home-pool
episodes there ran 12-37 min, so the hold costs under 5 minutes of notice.

Dwells are resolve-ONLY — they can never delay a fire, an escalation, or the audible alarm. If the alert reappears mid-dwell the rising-edge path clears `clearedSince`.

Once the dwell passes, `shouldSendResolve(t, notifyResolved, minSeverity)` gates the "Resolved:" push on `pushSent === true` (a REAL delivered fire, NOT boot-seeded `notified`), `notifyResolved`, and qualifying on the severity the fire was notified at — its source severity (`notifiedSeverity`).

- **Severity it goes by**
  - *v1.187.3* — that is never the tier auto-tune demoted it to. Since v1.88.0 the delivered tier had been recorded (`notifiedEffectiveSeverity`, now removed) and a fire pushed as "[Low] … via auto-tune" owed no resolve.
  - Its HA drawer card and same-tag phone notification therefore stood after the condition cleared (2026-10-01: a "[Low]" peer cell-spread card pushed at 13:16 that cleared at 13:26 was still in the drawer at 19:11).
  - The boot orphan sweep always resolved such a fire from its record's source severity; both paths now agree.
- **Mutes after the push**
  - An owed resolve is not subject to the auto-tune rules (v1.187.0; §4.4), nor to the alert's current `annunciate` flag (v1.187.0). The v0.16.4 `annunciate !== false` term guarded a boot-seeded spare that `pushSent` already excludes, and otherwise stranded the card of an alert muted after its push.
  - Such alerts are an MPPT warning re-tracked as a cooler reading across the v1.187.0 deploy, a hot MPPT warning that turns load-explained, a vdiff critical pushed and then muted by balancing, and an on-panel push followed by an off-panel demotion. Outage events never resolve.
- **A "Resolved:" that could not be sent is a debt (v1.220.2).**
- The tracked entry is retired at the alert's true end, and the notify-state record becomes `{sent: false, owed: true}` (`oweFailedResolve`, the form *Ownership handoff* uses): the owed loop sends it at a later evaluation, the boot sweep after a restart, and the record never silences a new episode of the id.
- That holds for a send that failed and for an end inside the quiet hours, and since v1.220.3 for an end the boot sweep read after a restart in the quiet hours, once the alert is back (`sweepReadEnded`, *Notify-state persistence & boot reconcile* below).
- **Retrying a failed send**
  - A send of the owed loop that fails is tried again at the waits of a failed push (v1.220.3: 20 s doubling to 10 min, one WARNING line per failed try; until then at every evaluation).
  - Each try is due `END_RETRY_EARLY_MS` before its wait is over, as a push's is, so it is made at the evaluation the wait names, and the same holds for the hold-deadline notice.
  - No wait holds at the last evaluation before the quiet hours, told by a time an evaluation and a half ahead being inside them.
  - The reason is that no end is sent in the quiet hours, and a wait that ran past their start left the card of an ended alert standing all night. `endTriedAtMs` keeps the evaluation that has just failed from sending a second time.
  - After a long outage of the notification service a "Resolved:" can therefore follow the service's return by up to ten minutes.
- **Earlier handling of ends:** Until then a quiet-hours end kept the entry tracked, so an alert that came back the same night continued the old entry and was never announced, and a failed send was retried only while the process lived.
- **Families that keep their entry:** Three families keep their held entry through the quiet hours instead, because their end is read from live state when it is said (`quietEndKeepsEntry`): `msg-rate-floor-*`, the panel-slot temperature ids, and `shp2-pool-out`.
- **Cleared log and telemetry:** Clears with `duration ≥ DEBOUNCE_MS` are recorded to `clearedLog` (at peak severity). `recordClear()` updates telemetry regardless of duration.
- **Owed error-code ends**
  - An owed energy-source error is not held by a slot that went unread after its end was read, unless the slot's last reading since is a fault (`owedFaultSeen`: set by a fault reading, released by a clear one); an owed inverter error code waits while its Core reports a code that is not raised yet (`dpuErrCodeUnraised`).
  - An owed energy-source error held by such a fault is not left standing on a slot that is never read again: after `SRC_ERR_UNREAD_END_MS` unread since that fault, on a panel that answers, the debt is closed outside the quiet hours with "Ended: Energy source error no longer read" (`srcErrOwedUnreadNotice`, v1.220.3), never "Resolved:".

**The return notice (v1.208.0).** For `shp2-pool-out` and its per-panel ids, and for no other id, `poolOutResolveText` replaces the resolve push's title and body with the tracker's newest end record (`SnapshotStore.poolOutEndNotice`): "Core back in the backup pool: slot 1", or "Backup pool capacity back at the sum of its 3 slots" when only the capacity is the evidence.

- **What the body states**
  - The body states the capacity and since when, when it first read short and how long before, and the returned slot's watts and percent with their time. For several slots confirmed on different evidence it states instead that each was confirmed by its power or by the pool percent.
  - It gives the pool percent before and after, with the sentence that the capacity it is a percent of changed between those two readings, so the step is not a measure of charging. It ends with the backup and its time.
  - Every figure carries its own time because a resolve waits out the quiet hours.
- **Which end on record counts:** With no end on record the usual text stands. The boot orphan sweep sends the same notice when it resolves this alert and an end at or after the push is on file (an alarm that ended before a restart while its resolve waited for the quiet hours); an end older than the push is another episode's, and the sweep's own text is sent.

The panel-slot battery temperature notices (`panelSlotTemp.ts`, `temp-slot-` ids, v1.219.0).

- **The producer's record**
  - A `temp-slot-` id is judged by its producer alone: it passes the falling edge only when the producer recorded a transition of that id since it last emitted it (`panelSlotTempLeftOnRecord`).
  - That is asked by order, not by time, because the host clock can be set back between a raise and its end. An id that leaves the set with no record (its producer failed, its state was lost) is frozen like an unevaluable alert, never resolved.
  - The evidence gate is not applied, because its source device is the dark battery itself.
- **Word and notice**
  - The resolve push carries that record's notice (`panelSlotTempNotice`), built at send time, with the word it puts in place of "Resolved".
  - The word is "Replaced:" for a change of level ("Battery temperature alarm raised to critical (panel slot reading)", the counted reading that changed it), and "Resolved:" for a counted reading under the info line (with the peak).
  - It is "Ended:" when the battery reports its own cell temperatures again, or when its panel lists its slot as not connected or with another battery in it.
  - In the first of these cases the notice gives the hottest of the cells and the last counted panel reading, and says it does not say the battery cooled.
  - When that reading was the higher one and is over 10 min old, it says that instead, and that a pack may be missing from the battery's telemetry.
- **Changes after the record**
  - A notice of a change of level that goes out after a later change or an end (held for the quiet hours, say) adds one sentence with that later change and its time.
  - A notice of an end, or of a change that an end followed, adds that an alarm for the battery stands again, with its level and since when, if one does when the notice is built (a raise writes no transition record).
- **Hand-off and delivery rules:** No `resolveHandoffOwner` hand-off applies: a notice is owed for every id whose alert was pushed, under the same rules as any resolve push (quiet hours, `NOTIFY_RESOLVED`).
- **An id that stands again**
  - Beside the pool-out check, a `temp-slot-` id that stands again is a new episode, and is pushed as one, when the monitor's entry for it is marked as ended on record (`endedOnRecordMs`).
  - The mark is set when the id left the set on a transition record, and kept while its resolve has not gone out, held for the quiet hours or its send failed. That goes by order, never by comparing times.
- **First evaluation after a restart:** At the first evaluation after a restart there is no entry and the times decide: the standing id is a new episode when its notify record predates a transition of the same id (`panelSlotTempEndedEpisodeAt`), unless the level standing was raised at or before that push, which is then taken as its own.

**An input that cannot be read is not an end (v1.220.2).** The evidence gate freezes an alert whose source DEVICE is absent or stale. These alerts left the set while their device answered, because the one input they are read from was missing, and "Resolved:" followed:

| Alert | What made it leave the set | Now |
|---|---|---|
| `shp2-src-err-<slot>`, `dpu-err-<sn>` (critical) | a change of error code restarted the 3-minute debounce | the clock is the slot's, or the Core's: how long it has reported any code without a break (`trackShp2SrcErrOnsets`, `trackDpuErrOnset`). For a slot, a body that says nothing of it is no break and is not counted, and the clock is dropped after `SRC_ERR_ONSET_UNREAD_KEEP_MS` (30 min) of such bodies, or after `SRC_ERR_ONSET_UNRAISED_KEEP_MS` (3 min) of them when it had raised no alarm (v1.220.3); for a Core the same since v1.225.0 (`dpuErrOnset`). While the cloud serves older bodies of the panel the clock runs on only if each of them carries a code for the slot (v1.225.0, chapter 2.1) |
| `dpu-err-<sn>` (critical) | the Core answers without its code, which was taken for a reading of 0: "Resolved", and "All clear" from the speakers three minutes later | the alarm stands on the code last read (`standingErrCode`), its text saying that the newest replies carry none, for `ERR_CODE_UNREAD_END_MS` (30 min) from the first of them. Then it ends, on the phone and in the cleared list, with "Ended: Inverter error code" (`coreErrEndNotice`), which says that no reading shows the fault cleared (v1.225.0). A code read as 0 meanwhile is a clear: "Resolved" |
| `shp2-src-err-<slot>` | the panel answers and no longer lists the slot as connected, or its body has no code for it (a Core that dropped out with a protection fault) | frozen while unread (`srcErrSlotReading`: only a connected slot whose code reads 0 ends it). More below the table. |
| `shp2-src-hw-<slot>` | a body that leaves the slot out | the last verdict is held (`HeldVerdicts.srcHw`) until a body lists the slot; after a restart the boot sweep holds the record while the slot is not listed (`srcHwSlotUnlisted`), and at the hold deadline closes it with "Ended: Source link issue" when the panel answers (`srcHwUnlistedEnd`, v1.220.3) |
| `reserve-alarm-blind` | the panel's online flag or its pool reading flipped for one pass, or the cloud replayed the body it held from before the outage | a standing alarm keeps its onset and ends only on a reading of the pool (`standingReserveBlindSince`). More below the table. |
| `host-temp-warn`/`-crit`, `host-power-undervoltage` | no thermal zone readable for 5 minutes; the entity `unavailable` or `unknown` | the last verdict read is held. An under-voltage entity that is not configured is not unread |
| `forecast-soc-dip` | a forecast built with no pool basis (no projected low) for longer than its 90-minute wait | frozen while the forecast has no projected low (`forecastDipUnevaluable`) |
| on-peak idle-pool notice | the panel unread during the on-peak window | the episode stands, and is not shown, while unread (`stepIdlePool`); an unread pass is neither an outage nor an end |

**More on `shp2-src-err-<slot>`:**

- **Unread without a break:** After `SRC_ERR_UNREAD_END_MS` (30 min, a choice: longer than the pool-out alarm's longest dwell) unread without a break it ends with "Ended: Energy source error no longer read", which says the reading was lost and that whether the fault cleared is not known.
- **On the alert list:** Since v1.225.0 the alarm stands on the alert list through those minutes too (it had left it at the first such body, and the speakers said "All clear" three minutes later), and they are counted from the first body without the code.
- **Quiet hours and failed sends:** Held for the quiet hours with the alarm still tracked, and tried again when its send fails (at the waits of a failed push, v1.220.3); its record stays on file until the notice has not failed

**More on `reserve-alarm-blind`:**

- **Bodies that do not count:** A replayed body is not one, nor is a new body that carries no pool figure, one whose figure the store refuses, or an older copy served again (`poolRead`, v1.223.0); while the shadow latch is set the first new body is not believed, and the second releases it; a body with no witness is believed.
- **The memory of bodies seen** is the running process's, started from what the process before it saved (`shadow-witness.json`: the last body since v1.220.3, the last 64 since v1.225.0): a body of before a restart, replayed, is not new content. With nothing on file the first body is new

The MPPT error-code alerts (`dpu-pvh-err`, `dpu-pvl-err`) and `circuit-overload` do end on their reading, and the end says what the reading shows (`endNotices.ts` `readingEndNotice`): "Ended:" for an MPPT code whose string stopped producing (the notice gives the string's reading and says nothing was read as repaired; only a string producing with code 0 reads "Resolved:"), and "Ended:" with the circuit's present reading for an overload that ended at 0 W or unread (a finished load and a tripped breaker read alike; a load read under the limit keeps "Resolved:"). A change of MPPT code still restarts that alert's own debounce.

#### 4.6 Notify-state persistence & boot reconcile

`persistedNotified: Map<id, NotifyRecord{ts, sent, sev?, title?, sourceSn?, owed?, listedCritical?}>` survives restarts at `NOTIFY_STATE_PATH` (default sibling of the DB).

- **Loading and age:** A record with no `sourceSn` whose id is one of the house panel's bare ids is judged on the house panel (`legacyRecordSourceSn`, v1.220.3). Loaded with a `NOTIFY_STATE_MAX_AGE_MS` (24 h) TTL; still-active records are refreshed every 12 h so a >25 h cloud wedge keeps its owed "Resolved:" across the daily reboot.
- **Orphans after the warm-up:** `orphanedNotifiedIds()` runs after the `LEARNED_RESOLVE_GRACE_MS` warm-up: persisted ids neither firing nor tracked are retired — resolved (if owed, dismissing the exact HA card via the id-as-dedupId) or merely dropped. An id whose worse successor stands (`resolveHandoffOwner`, v1.220.1) is neither: its resolve is owed until the successor has ended (*Ownership handoff* below).
- **Sweep in the quiet hours**
  - The sweep waits out notify quiet hours (v1.129.0). Since v1.220.3 it takes its reading in the quiet hours and does not act on it: a delivered record it would resolve by day is noted in memory (`sweepReadEnded`) with one log line, no message and no change to the file.
  - An alert of such a record that is back before the sweep has run gets the owed form of its record and is judged as a new alert (held for the digest, or pushed where a critical breaks the quiet hours); one that stays away is resolved when the quiet hours end, in the same words as before.
  - Held and dropped records are not noted. One that a worse alert of its family has taken over from is, since v1.223.0: back that night when the worse one ended, it continued its evening card and was neither pushed nor in the digest.
  - The note does not survive a second restart, and an alert that is back inside the ten minutes before the first reading continues its card.
- **Sources that cannot be judged**
  - An orphan whose source cannot be judged is HELD and re-checked each tick (v1.140.0, v1.186.0): its device absent or stale (`fallingEdgeFrozenByEvidence`, read through the record's `sourceSn`), a worker feed that owns it not yet delivered, or no complete poll yet.
  - The `telemetry-blind` record names no device, and is held while a panel has answered since the start only with bodies it had sent before (`telemetryBlindOrphanUnread`, v1.225.0): older ones in turn are a replay only after four minutes, later where the cloud lets go of them in between, and the sweep had resolved it at minute ten.
- **Reserve alarm blind records**
  - A `reserve-alarm-blind` record is held as well while its panel has answered only with a body it had already sent (`reserveBlindOrphanReplayed`, v1.220.3: the replay latch is set, or the body carries a witness and the pool has not been read in this process, v1.223.0), and while its panel answers with no pool percent (`poolPercentUnread`).
  - That is the alarm's own condition, but after a restart the pool's unknown clock starts again at the first such body when the panel had been listed offline with a kept figure, so the alarm is back in the set only fifteen minutes later; the sweep, ten minutes in, had pushed "Resolved: Reserve alarm blind" five minutes before the alarm was pushed again as new.
  - Held, the alarm stands again on its record with no second push. A body with no witness is believed, an owed end is sent, and the log line names which of these holds the record.
- **Pool-out records**
  - An id of the `shp2-pool-out` family is held as well (`poolOutOrphanHeld`, v1.208.0) until the tracker for its panel has, in this process, raised (the alert is then in the set).
  - It is also released once the tracker has, in this process, seen 18 healthy capacity readings over 30 minutes against a roster of every slot of the panel.
  - The other release is the end of that alarm on file: an end record dated at or after the push the record is of (`SnapshotStore.poolOutOrphanReleased(sn, rec.ts)`).
  - A lost or unreadable state file is not evidence of a return, and the tracker needs 10 to 15 minutes of readings to raise again.
  - A roster that leaves a slot out (no reference on file and a Core unplugged, or a panel with an empty slot) reads healthy against itself and never earns the 30 minutes. On such a panel the end on file is therefore the only release.
- **At the hold deadline**
  - A held orphan still unobservable at `bootMs + LEARNED_RESOLVE_GRACE_MS + ORPHAN_HOLD_MAX_MS` (`ALERT_ORPHAN_HOLD_MAX_MS`, default 6 h) is dropped with a WARNING and no "Resolved:"; its card stays on the phone.
  - Since v1.220.2 the sweep also holds a host temperature or under-voltage record while that input cannot be read (`hostSelfAlertUnread`), an energy-source error whose slot is unread, and `forecast-soc-dip` without a projected low; at the deadline these three close their card with an "Ended:" notice that says the reading was lost since the restart (`hostSelfAlertUnreadEnd`, `srcErrUnreadNotice`), never "Resolved:".
- **Failed notice at the deadline**
  - A notice whose send fails at the deadline is not dropped: the record stays on file, and the notice is tried again outside the quiet hours until it is sent or a reading decides the alert.
  - Those are the tries of one run of the add-on: a restart starts a new hold, at whose end a panel that is still dark has its record dropped with the WARNING, and a record older than 24 h at a start is not read.
  - The card then stands until it is dismissed.
- **Waits between notice tries**
  - Since v1.220.3 the tries wait as those of a failed push do (20 s doubling to 10 min), each failed try with its WARNING line; until then the notice was tried at each evaluation and the failure logged once.
  - A pass on which the source of an energy-source error says nothing (its panel offline, or its body stale) is not a reason to drop the record: the notice waits for a pass the panel answers.
  - A record kept this way is no change to the notify-state file, which is not rewritten for it.
- **Link and inverter records**
  - The sweep also holds a `shp2-src-hw` record while its panel answers without listing the slot (`srcHwSlotUnlisted`: the verdict `computeAlerts` holds does not survive a restart) and a `dpu-err` record while its Core reports a code that is not raised yet (inside its debounce); the `dpu-err` record is dropped at the deadline as any unobservable orphan is.
  - The link record is closed there, since v1.220.3, with "Ended: Source link issue" when its panel answers (`srcHwUnlistedEnd`: the notice says that the link of the slot is not read, never that it is restored), and dropped only when the panel does not answer.
- **Words of a sweep resolve**
  - The "Resolved:" of a record that was already owed before the restart reads "(condition cleared)": its end was read by the process before, not across the restart.
  - A "Resolved:" sent from a record of before a restart carries the title alone, for the record holds neither the device nor the text.
  - The "Resolved:" of an orphan the sweep had held first reads "condition cleared at some time since the add-on restarted at `<clock>`, or while it was down; it could not be judged until now" (`lateOrphanWords`, v1.220.3): hours after the start, "while the add-on was restarting" named a time the code does not know.
- **Failed resolve of the sweep:** A "Resolved:" of the sweep whose send fails is no longer dropped: it becomes a debt (`owedAfterHandoff`, record `{sent: false, owed: true}`) and is tried again at the next evaluation, then at the waits of a failed push (v1.220.3). One `notify: boot reconcile` line reports how many records were resolved, dropped and held.
- **At-least-once dispatch:** Dispatch is **at-least-once** (F): send first, mark `notified`/persist only when not `failed`. A failed send also holds the alert for the morning digest (`queued`, v1.171.1), and it is tried again (v1.220.2: every alert; from v1.208.0 only one carrying `pushInQuietHours`, and any other was left for the next digest, up to a day away, with a rise to critical in between not pushed).
- **Waits of a failed push**
  - The retries wait `pushRetryDelayMs`: 20 s after the first failure (`PUSH_RETRY_FIRST_MS`), doubling to 10 minutes (`PUSH_RETRY_MAX_MS`), whether the send that failed was a first push or an escalation's. The wait before a critical's next try is at most 60 s (`PUSH_RETRY_CRITICAL_MAX_MS`).
  - Since v1.220.3 a try is due half an evaluation before its wait is over (`PUSH_RETRY_EARLY_MS`, 10 s at the 20 s evaluation), so it is made at the evaluation the wait names.
  - Two tries of a critical are therefore 60 s apart (until that version 60 s or one evaluation more).
- **Failed pushes carried over:** A hold that is a failed push is written to the restart record as a push still to make, so the tries go on after a restart, counted as v1.220.2 counted them. A hold that v1.220.2 put back too (never announced, at the push tier when the add-on stopped) keeps its count: the try of the start is its second, and the next is 40 s on.
- **Holds only v1.220.3 restores**
  - A hold that only v1.220.3 puts back is the failed rise of an announced alert, or a failed push whose alert stood below the push tier at the stop.
  - Where v1.220.2 pushed such an alert after the start, it pushed it as new, so there the first failed try of the new process is the first, and the next is 20 s on (`noteFailedTry`, `restoredFromOne`). The restart record says which is which (its `fromOne` list, below).
  - Once a try of such a hold has failed at the push tier it is a hold like any other, so after a second restart the try of that start is its second; v1.220.2, where it had taken the alert as announced, tried a rise there 20 s on (pinned as by design in `sendsAndDigestSmall.test.ts`).
- **Rises during a wait:** A rise above the level of the failed send (`failedSeverity`, the level of the last try that failed) does not wait and starts the waits again. A return to critical after a failed try of the warning is such a rise, so an alert that alternates between the two levels is tried at every change while the channel is down; that is what pushes a returning critical at once.
- **Tries and quiet hours**
  - A retry that falls in the quiet hours is not sent: the alert is then held for the digest like any other, and the tries end.
  - So nothing waits at the last evaluation before them (`lastPassBeforeQuiet`: the next one, an evaluation and a half on at most, is in them): a "Resolved:" since v1.220.3, and since v1.223.0 a push, a notice at its hold deadline and a digest whose hour was missed.
  - A wait that ran past 23:00 left them for the morning, or the digest for the next day, with the channel back. An alert that is tried in the quiet hours too keeps its waits.
- **Log lines and queue file**
  - The hold is logged once, and the queue file is rewritten only when the held line changes. When a send goes out the alert leaves the digest queue, in memory and on file (`dropDeliveredHold`), so a restart before the digest does not restore it as a hold.
  - The failure line says what follows (a resolve "it is kept and tried again: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)", v1.220.3; an alert "is tried again while it stands: after 20 s, then at doubling waits up to 10 min (in the quiet hours, only if it is one that is pushed in them)", 1 min for a critical).
- **The restart record (v1.220.2).** After each evaluation the monitor writes `notify-state-pending.json` beside the notify-state file (written only when its content changes): every tracked alert with its state. State 0 is decided: announced, held for the digest, kept on screen, or muted after it was announced.
- State 1 is its push still to make: `pushPending`, or a hold whose push failed, also while its alert is below the push tier (v1.220.3). State 2 is below the push tier and, since v1.220.3, state 3 is muted and never announced.
- Beside these the file carries `fromOne` (v1.220.3, `pushPendingFromOne`): the ids filed 1 whose hold v1.220.2 would not have put back (the alert is already announced, or stands below the push tier, or its hold was itself put back from this list and no try has failed since).
- A file written by v1.220.2 has no list, and every hold it files 1 is one it puts back itself; v1.220.2 reads `v` and `tracked` alone, so a rollback is unaffected.
- **Alerts judged as new**
  - At the first evaluation after a restart an alert that stands is judged as a new alert instead of being seeded as announced in these cases (`bootUnannounced`).
  - The record of the process before says its push was pending, or it was below the push tier there and is at it now. Or it was not tracked there and no onset is on file for it, so it rose while the add-on was down.
  - By day it is pushed after its usual dwell; in the quiet hours it is held for the digest. Until then an alert that rose inside its push dwell before a restart, or during one, was never announced.
- **Restored holds**
  - A notify-state record still dedups, and a restored hold is left to the digest unless it was a push that failed (state 1).
  - That one is put back as a failed hold (`queued`, `failedSends`): it is tried again after its dwell, a digest that goes out first lists it with its note and leaves its push owed, and the restart record keeps saying 1 until the push is made, so a second restart does not change that.
- **Failed rise of announced alerts**
  - A failed rise of an alert already announced at a lower level is filed 1 since v1.220.3 (`failedAboveAnnounced`: the alert stands above the announced level, or the level of the last failed try is above it).
  - After a restart it is restored as a failed hold: a digest that goes out first lists it with its note and leaves its push owed, and the delivery record keeps the announced level.
  - Until then it was filed 0, and a digest still due in the first pass after the restart listed it as a night hold and settled it at the higher level, so the rise was never pushed.
- **Kept on screen or muted**
  - A failed push whose retry the owner's settings then kept on screen is announced at the level that failed and stays 0.
  - An alert whose push failed and that is muted when the add-on stops is filed 0: it comes back as an ordinary hold, the next digest lists it without the note, and it is not pushed when the mute ends.
  - An alert filed 3 is tracked as not announced at the next start and judged at the first evaluation on which it stands without a mute (pushed after its dwell, or held for the digest); until then it was seeded as announced and never pushed.
- **Roster guard:** In front of that stands the roster guard (`rosterGuardHolds`): a non-critical alert that names a Core whose roster mute has not settled in this process waits, for at most `ROSTER_GUARD_MAX_MS` (10 min), so the standing warnings of a Core that is off the panel are not pushed after each restart.
- **Older or missing records:** A record written by v1.220.2 holds no 3, so the first start after the update changes nothing for a standing alert; v1.220.2 reading a newer record leaves a 3 out and seeds the alert, as it did. With no record on file (the first start of this version, or a lost file) every standing alert is seeded as before: nothing is announced on the strength of a missing file.

A `temp-slot-` orphan (v1.219.0) is held unless the producer holds a transition of that id at or after the push (`panelSlotTempOrphanHeld`; the log names that reason), and resolves with that transition's notice; one never released is dropped at the hold deadline, never resolved blind.

Cleared history persists to `CLEARED_LOG_PATH` (default sibling of DB), cap `CLEARED_LOG_MAX` (`CLEARED_LOG_MAX`, default 1500, min 50).

- **Severity and worst reading**
  - Eviction (`pruneOldestNonSignificant`) is severity-tiered; a critical is evicted only when the whole log is criticals. **v1.227.0** — a row's `severity` is the worst the episode reached, while its `title` and `detail` are those of the reading that raised it (v1.123.0): a critical stood in the record in the words of the notice it began as.
  - The monitor keeps the first reading at the episode's worst level (`TrackedAlert.worst`, set by `worseReading`: the severity, then the ISA priority of two readings that share it), and a row whose worst reading is not its opening one carries it as `peakAs` (`title`, `detail`, `atMs`).
  - Its ISA priority is that reading's too, where the opening one's had listed a critical as Medium and left it out under "Critical + High".
- **Pushed and roster-muted flags**
  - *v1.187.1* — each new row records `pushed` (the episode's push went out) and `rosterMuted` (`clearedRetention`).
  - The second flag means that the alert never annunciated on any tick of the episode, its push never went out, and its id carries a serial the roster mutes — a bench spare or an off-panel Core — when it cleared.
  - A tick on which the alert's Core has no settled roster mute does not count as annunciating (`rosterMuteUnsettledSns`: the panel roster not yet read in this process, or the Core part-way through its `OFF_PANEL_DEMOTE_TICKS` off-panel streak), since the streak restarts at 0 in every process and an off-panel Core's standing alerts annunciated on the first ticks after each restart.
  - The mute, the push and the speech are unchanged, and a push still records `pushed`.
- **Order of eviction**
  - Order: first the oldest info, except a `CLEARED_INFO_KEPT_AS_WARNING_PREFIXES` row (**v1.187.3**; `ems-volt-*`, a warning until v1.187.3), which is evicted as a warning. The reason is that at the cap the info tier is nearly empty, and its rows are the band episodes' record and warranty evidence.
  - Next comes the oldest roster-muted warning older than `CLEARED_ROSTER_MUTED_KEEP_MS` (30 days; the last month of bench-spare record stays whole). Then comes the oldest noise-flagged warning (auto-tune family flags) recorded as not pushed, and after it the oldest noise-flagged warning not recorded as pushed (**v1.187.10**).
  - Then comes the oldest warning that is not `isNeverMutedAlert` and not warranty evidence (**v1.187.10 review**). A pushed noise row no longer leaves in the noise tiers, so it reaches this tier, and it must not outlive the evidence it used to leave before.
  - Then comes the oldest warning that is not `isNeverMutedAlert`, and after it the oldest warning that is not `pack-defective-*` (the other never-muted ids, such as `shp2-multi-panel`, leave before it). Last comes the oldest warning, and after it the oldest overall.
- **Evidence and condition mutes**
  - Warranty evidence (`warrantyEvidence`: every `pack-defective-*` row, the rows of its Core whose episode overlaps a pack-defective episode, and every row carrying that pack's `sourcePackSn`) never leaves in the roster or noise tiers, and `pack-defective-*` rows leave after every other warning.
  - A row muted by a condition (balancing, top of charge) is not roster-muted and stays in the plain oldest-warning tier, so the record of whether a mute hid a real fault is kept like annunciated history.
- **Broken rows, full ledger**
  - Rows written before v1.187.1 carry neither field and stay there too.
  - *v1.187.1 (log review)* — `loadClearedLog` keeps a row only when its alert's `id` and `severity` are strings. The never-muted tier and `warrantyEvidence` read a non-string id as no id (such a row leaves with the ordinary warnings and is no one's evidence).
  - A hand-edited or corrupt row without them threw in the eviction on every clear at the cap, so the tick aborted before its pushes, or re-sent the same "Resolved" push every tick.
  - The monitor never writes such a row. **v1.187.10 (log review)** — at the live cap the ledger held 1417 warnings, 83 criticals and 0 info rows over 85 days: with no info row left, the oldest info row was the one just added, so every info clear left on arrival.
  - And the window's only push (a noise-flagged `peer-voldiff` row) left on its own arrival through the noise tier while 85-day-old rows whose push is unknown stayed.
- **Reserve for info rows**
  - The newest info rows now keep a reserve of one row in `CLEARED_INFO_RESERVE_DIVISOR` (15: 100 of 1500) — an info row leaves first only beyond it, and the reserved ones leave after every warning, still before any critical — and a row recorded as pushed never leaves in the noise tiers (it ages out with the ordinary warnings).
  - The rehydrate line at the cap says what the ledger holds and what each new clear evicts (`clearedLedgerCapNote`: warning / critical / info counts, the oldest warning's age, the eviction order) instead of "older records are being dropped".
- **History route**
  - Served at **`/api/alerts/history`** (cached 30 s per query) as a window of the ledger — `?days=N` (1..365, default 7), `?since=<ms>` or `?all=1` — newest first. Each row is reduced to the fields the Cleared table renders (`clearedHistory.ts`: `ClearedHistoryRow`, with `total`, `shown`, `windowDays` and `since`).
  - The whole ledger was 1,500 rows and 1.2 MB a request, the 7-day window is about 7 % of that. The ledger, its cap and `history()` are unchanged, and the warranty export reads the file.

The `AlertMonitor` handle exposes `incidents()`, `telemetry()`, `history()`, `stats()`, `getConfig()`, `sendTest()`, `stop()`, `activeAlertIds()` and (**v1.187.3**) `alertSetSettledSince()`: since when every pass has published a set a green can be trusted from (`alertSetTrusted`; read by the broadcast's post-restart recovery, §10.2), or null. `setLadderFeedSource()` (v1.221.0) gives it the SoC ladders, from which `reserve-alarm-blind` words what a pool's ladder was last fed.

**The noted start of an alert** (`alert-onset.json`, `alertOnset.ts`) is pruned when the alert has left the tracked set; after a start only once what raises the alert has answered (its worker feed, else the first complete poll: `onsetPrunable`), or ten minutes after that poll (after the start, for an alert that is not read from a device).

- **Restarts and error codes**
  - One older than 7 days (`ALERT_ONSET_MAX_AGE_MS`) is dropped at a restart.
  - The alarm of an error code (`shp2-src-err-`, `dpu-err-`, `dpu-pvh-err-`, `dpu-pvl-err-`) is held back for its first `DPU_ERR_DEBOUNCE_MS` after every start of the add-on, so its noted start goes with each of them, and the history of cleared alarms counts such a fault from the last start.
  - It is not kept longer, because it also says what is no news: kept over a start, it would make a fault of the quiet hours one that had been announced, and another code of the same slot the old one.
- **What is remembered elsewhere:** What has been said is remembered by itself (`said-alarms.json`), and so is the start that the page shows (`critical-ack.json`).

#### 4.7 Maintenance windows — `maintenanceWindow.ts`

A maintenance window holds one Core's OWN alerts for a set time while it is worked on (powered down, re-wired, a pack swapped, a setting changed): they stay in `snapshot.alerts` and on the card, but are neither pushed nor counted by the broadcast. Every house-wide alarm still sounds. Introduced in v1.197.0 because the only runtime lever was the Alert Settings per-priority switch, which applies to the whole plant (the battery-level ladder and the runway included) and never expires; on 2026-08-20 the reconfiguration of two Cores produced 42 pushes and 7 broadcasts, three of them red.

- **Scope.** Only a Core can be shelved (`isCoreDevice`: a DPU projection, or a DPU product name before one exists); the API refuses the panel, which carries the pool alarms, and the stamp ignores a window naming any other device (`windowsOnCores`, against the live map).
  - **When an alert is held:** An alert is held when it names the Core — its `sourceSn`, or the serial as a whole `-`-separated id segment, so a serial that is a prefix of another names only itself (`alertNamesDevice`) — and its family is on `MAINTENANCE_SHELVABLE_PREFIXES`, a positive list of Core-scoped families: `offline-`, `stale-`, `msg-rate-floor-`, `system-outage-device-`, `dpu-err-`, `dpu-pvh-err-`, `dpu-pvl-err-`, `dpu-imbalance-`, `mppt-`, `ems-volt-`, `soh-`, `vdiff-`, `balancing-`, `temp-`, `soc-low-`, `peer-`, `baseline-`, `forecast-soh-`, `forecast-imbalance-`.
  - **Families that stay loud:** A family not on the list stays loud; a test pins every id stem `computeAlerts` and the learned engines build on a Core serial to the list or to the loud set (`cell-ovp-`, `pack-defective-`).
- **Never held.** `isNeverMutedAlert` is checked first: a critical Thermal alert, a cell at the over-voltage line, a confirmed-defective pack and the multi-panel guard page from a shelved Core as from anywhere. No pool, panel or plant-level alarm is on the list — `backup-soc-*`, `shp2-below-reserve`, `shp2-near-reserve`, `shp2-src-*` (the panel's alerts for the Core's slot included), `reserve-alarm-blind`, `forecast-runtime-*`, the telemetry-blind alarm, `grid-offgrid`, the host and storm alerts — so none is held, even when the shelved Core causes it. The SoC ladder and the runway alarm do not read alerts at all.
- **Limits.** 15 minutes to 4 hours (`MAINT_MIN_MS`, `MAINT_MAX_MS`), 2 hours by default; the card offers 30 minutes, 1, 2 and 4 hours. A request outside the limits is refused, never clamped.
  - **Extending a window:** Starting a window on a Core that already has one extends it, to at most its start plus 4 hours: 409 at the limit, and 409 for a request that would not move the end (an extension never shortens a window; End now does); a new window may start once one is over.
  - **More than one home Core**
    - On a plant with more than one home Core, a start that would leave none of them with its alarms is refused (409).
    - The home set (`guardHomeSet`) is the panel's live roster, its last-known value and every Core a panel lists on a slot, connected or not, plus every Core shelved now that was home when its window opened (`homeAtStart`): a Core off the roster while it is re-wired still counts, on either side of the check.
- **The stamp.** In `assemble`, after `applyRosterMute`, on both publishes of the tick: `applyMaintenanceMute` sets `annunciate:false`, `muteReason` (`MUTE_REASON_MAINTENANCE`, diagnostic only) and `shelvedUntilMs` (the window's end), and drops `mutedBy` (the window is the mute in force).
  - **Checks by the stamp:** It checks the window's end and the 4-hour limit itself (`windowInForce`), so a step that never runs cannot stretch a window. The push gate (`risingEdgePushes`) and the broadcast (`conditionFromAlerts`) both read the stamp.
  - **All-clear speech:** A shelved critical blocks the all-clear speech (`allClearSpeechBlocked` reads `shelvedUntilMs`): shelved is held, not cleared. The all-clear it holds back is owed, not dropped: it is said once no shelved critical stands and the gate has been open 3 minutes, across a restart too (the broadcast reference's all-clear-vs-critical row).
  - **Log, resolves and auto-tune:** Its silent-critical log line names the maintenance reason. A "Resolved:" owed for a push made before the window still goes out, and a held rise never feeds the auto-tune rollups (`autoTuneCounts`).
- **The end.** After the final publish the monitor hands the set to the controller's `observe`, which steps every window (`stepMaintenance`) and ends: at its end (`expired`).
  - **Core back to normal:** Once the Core, having been seen abnormal in the window, has been back to normal for `MAINT_RETURN_DWELL_MS` (15 minutes; `returned-to-normal`). Abnormal is not reporting (offline, or its last reading older than the 3-minute stale line) or one of its own alerts standing at warning or above that it did not carry when the window opened, a telemetry-gap event aside. A Core never seen abnormal is not released early, mid-job.
  - **By hand, clock or removal:** By hand (`ended-by-owner`: the card, `POST /api/maintenance/end`, or Home Assistant's End All Maintenance button). When the clock steps back more than 60 s before its start (`clock-stepped-back`; the host has no RTC). When its span is over the limit (`over-limit`). Or when the Core leaves a hydrated device map (`device-removed`; an unhydrated boot map ends nothing).
  - **What an end does:** An end takes effect on the next tick: whatever is still active annunciates as an ordinary alert — one push, and the broadcast counts it. A window that has run out since the last step is ended (`lapseReason`, with its end push) before a start or an end by hand acts on the list, so a start in those seconds never opens a second window beside it.
- **Telemetry gaps.** A per-device gap (`system-outage-device-<sn>-<start>`) that began inside a window stays held after the window ends: the Core was dark because it was being worked on, and the retrospective event would otherwise push when the window ended. The recorder files such a gap 6 hours into the darkness and it stands a day after that, so an ended window is kept `MAINT_ENDED_KEEP_MS` (24 hours) past the later of its end and the last time a gap it absorbs was on screen (`gapSeenAtMs`, moved at most hourly). A gap that began outside every window is untouched.
- **Pushes and the record.** One push goes out at the start (warning; dedup id `maintenance_<sn>`, no serial in the text), naming the end and what still sounds, and one at the end on the same card.
  - **The push at the end**
    - The end push says why it ended, every alert held (title, worst severity, how many times it rose, first seen), what is still active, and the settings changed on the Core during the window.
    - It is a warning when anything is still active (or unknown: a window found ended at start-up whose first alert check ran before the device data was in), otherwise info. A window found ended at start-up is pushed on the monitor's first alert check, with what is still active then.
  - **Delivery and write log:** These pushes go out directly, not through the quiet-hours queue. Each start, extension and end is in the write log (`maintenance-start`, `maintenance-extend`, `maintenance-end`) and logged at warn.
- **Settings.** A confirmed settings-drift change of a shelved Core (its settings-surface label, unless another device shares it) is classified `maintenance`: logged at info, its baseline saved, listed in the end push instead of pushed on its own. A panel's reserve floor is never one.
- **Persistence, fail closed.** `/data/maintenance-windows.json` (`MAINTENANCE_STATE_PATH` for tests), written atomically; a start is saved before it is in force, and a failed save refuses it (500, nothing shelved).
  - **Loading the file:** An unreadable file loads as no windows. At load, an open window over the limit ends `over-limit`, one starting in the future `clock-stepped-back`, one whose end passed while the add-on was down `expired`, and a second open window for one Core `over-limit` — each owed its end push.
  - **Alerts across a restart:** A window open across a restart stays in force; its held alerts are not pushed again. A held alert is never boot-seeded as already pushed (`heldUnpushed`, `bootSeedNotified`): a warning a window held across a restart, or one standing on the Core of a window found ended at start-up, is pushed once it annunciates, unless it has a delivery record.
  - **Failed save of an end:** An end that cannot be saved removes the file (the file would still hold the window open), so until a save succeeds a restart shelves nothing.

---

### 5. Notification delivery, dedupe, digest — `notify.ts`

**Channels** (`NOTIFY_CHANNEL`, default `none`): `ha` or `none`. Home Assistant owns the
delivery; the add-on does not run a second push stack. The Energy settings check's one-time
notification ([chapter 2](02-2-home-assistant-wiring.md#energy-settings-check-energysettingscheckts-energysettingshats-hacorewsts))
is not an alert and does not pass through here: it is created whatever this is set to. A stored value from before
v1.124.0 (`ntfy` / `pushover` / `webhook`) fails **safe to `none`** rather than pretending
to deliver.

The `ha` channel does two things:

1. **`persistent_notification`** — the durable drawer card, one per active condition,
   dismissed when the condition clears.
2. **`notify.mobile_app_*`** — the actual phone push, to every service listed in
   `NOTIFY_HA_PUSH_TARGETS`. **With no targets there is no push at all** — only the
   drawer card, which the companion app shows when you open it: no lock-screen alert and
   no sound. `isConfigured()` answers "can we dispatch"; `reachesAPhone()` answers "does
   anything actually arrive", and they are deliberately separate questions.

**Config** (`loadNotifyConfig`):

| Env | Field | Default |
|-----|-------|---------|
| `NOTIFY_CHANNEL` | channel (`ha` \| `none`) | `none` |
| `NOTIFY_MIN_SEVERITY` | minSeverity (`warning`=warn+crit, `critical`=crit only) | `warning` |
| `NOTIFY_RESOLVED` | notifyResolved (`!= '0'`) | true |
| `NOTIFY_HA_PUSH_TARGETS` | pushTargets (comma-separated, `notify.` prefix optional) | `''` |
| `NOTIFY_CRITICAL_BYPASS_DND` | criticalBypassDnd (`!= '0'`) | true |

**Critical alerts break Do Not Disturb.** `buildMobilePushPayload` emits one payload that
serves both platforms, since each ignores the other's keys:

| Platform | Keys |
|---|---|
| iOS | `data.push.sound = { name: 'default', critical: 1, volume: 1.0 }` |
| Android | `data.ttl: 0`, `data.priority: 'high'`, `data.channel: 'alarm_stream'` |

Only `critical` gets it, and only while `NOTIFY_CRITICAL_BYPASS_DND` is on; with the
bypass off a critical still goes out promptly (`ttl 0`, `priority high`) but respects the
phone's settings. Warnings and advisories are always ordinary pushes — a warning that
behaves like an emergency teaches the owner to silence the channel that carries the
emergencies.

**Dedupe.** `NotifyMessage.dedupId` (= `notifyDedupId(alert)` = the alert id) drives per-subject card identity for the HA channel.

- **Card ids and dismissal:** `haNotificationId(dedupId, severity)` slugs the dedupId to `[a-z0-9_]` (≤96 chars, prefixed `ecoflow_panel_`); without a dedupId it falls back to the legacy per-severity id. `haNotifyCall(msg)`: a "Resolved:" with a dedupId issues `persistent_notification.dismiss` (drawer shows ACTIVE conditions only); a fire issues `create`.
- **Title of a card:** The title carries the ISA bracket and a device locator (`notifyLocator`), e.g. `Power · [High] Pack nearly empty — Core 3 pack 1`, with the last six characters of the pack's serial behind it when that is known (v1.173.0).
- **Digest and test cards:** The morning digest, the manual test push, and the `digest`/`test` cards each get distinct dedupIds so they never overwrite each other.

**Dispatch outcomes** (`dispatch()` in the monitor): `'sent'` (delivered), `'suppressed'` (policy gate — no channel / auto-tune silence / disabled priority), `'failed'` (send errored → tried again after a wait, 4.6). Auto-tune warning→info demotion changes the `effectiveSeverity`: the title's bracket reads `[Low]`, and `NotifyMessage.severity` is `info` too.

---

### 6. Outcome-capture feedback loop & feature snapshots

#### Feature snapshots — `featureSnapshot.ts`

On every RISE the monitor calls `captureSnapshot()` (in-memory LRU of `MAX_IN_MEMORY` = 500, persisted JSONL at `FEATURE_SNAPSHOTS_PATH`). Captures the feature vector AS IT WAS at fire time, since the operator may not ack for hours.

- **Generic features by category:** `extractFeatures(alert, snap)` returns category-specific generic features (Thermal: pack temps + MPPT, and for a `temp-slot-` id the panel's last counted reading `panel_slot_temp_c` and its slot, never the dark battery's kept projection; Battery: SoC/power/voltage + pack SoH/cycles/vdiff; SHP2: pool SoC/reserve/panel load; Solar: PV totals/volts/amps; Grid/Connectivity: online + snapshot age).
- **Model features:** `captureLrFeatures(alert, snap, recorder)` additionally captures the REAL normalized ML feature vector (same `ml.ts` `extractFeatures` path `computePackRiskV2` uses) — only for pack-level alerts (`packNum != null`); null otherwise.
- **Repeats and file size:** A `SAME_RISE_GUARD_MS` (60 s, `Math.abs` for clock jumps) absorbs same-rise double-invocation; the file compacts at boot past `COMPACT_BYTES` (512 KB).

#### Outcome capture — `alertOutcomes.ts` + `POST /api/alerts/outcome`

The operator's response is the ground-truth label. `AlertOutcome ∈ {ack, dismiss, failed, resolved}`:

- `ack` → true positive; `dismiss` → false positive; `failed` → strong TP (preceded actual failure); `resolved` → ambiguous (excluded from precision).

`POST /api/alerts/outcome` (`{alertId, outcome, notes?}`; `requireWriteAuth` since v1.187.16) looks up the live alert (for category/severity) and the captured snapshot, appends an `AlertOutcomeEntry` (sanitized: verdict allow-listed, numbers coerced finite, strings control-stripped/length-bounded; IP+UA recorded for audit) to `ALERT_OUTCOMES_PATH` (append-only JSONL, kept forever), fires an online-LR weight update (`updateFromOutcome` — only when labelable and features exist; writes a shadow model, never overwrites the baseline), then drops the in-memory snapshot. Returns `{ ok, onlineLrUpdated }`.

`GET /api/alerts/outcomes?limit=` → `{ entries }` (tail, newest-first). `GET /api/alerts/outcomes/stats` → `{ families }`: `computeFamilyStats()` groups by `familyOf`, precision = `(ack+failed)/(ack+failed+dismiss)` — `null` unless the family has at least one dismissal and `FAMILY_MIN_DECIDED_OUTCOMES` (3) decided outcomes (`familyPrecision`, v1.123.0), plus median time-to-action — **null** for `PERSISTENT_FAMILIES` (`offline`, `grid-offgrid`) where `ts−alertFiredAt` is condition-age, not response latency.

#### Machine telemetry — `alertTelemetry.ts`

Separate from outcomes (machine-generated, valuable ~weeks). `appendTelemetryEvent()` writes `{familyKey, alertId, event: 'rise'|'shortClear'|'longActive', ts, durationMs?}` JSONL to `ALERT_TELEMETRY_PATH`. On boot `replayPersistedTelemetry()` re-hydrates rollups from the last `REPLAY_WINDOW_MS` (30 d) / `REPLAY_MAX_BYTES` (4 MB) so auto-silencing survives restarts; the file rotates past `ROTATE_AT_BYTES` (8 MB). `parseTelemetryLine()` strips a leading NUL run (F31 — recovers records torn by the daily power-cut mid-append). A `FamilyMeta` sidecar (`ALERT_FAMILY_META_PATH`) persists real title/severity/category **and (v1.131.0) the exemplar `alertId`** so a replayed family boots with true metadata instead of the `familyKey`/`info`/`Battery` placeholder. Served at **`/api/alert-telemetry`** (`{ telemetry }`, cached 30 s).

**v1.131.0 — the exemplar described two different alerts.** A rollup's
`alertId`/`title`/`severity`/`category` are one tuple: on the live path they are
always written together from a single `Alert`, so they are coherent by
construction.

- **Before v1.131.0:** The sidecar persisted only three of the four, so a replay
  restored the title/severity/category of the family's most recent member while
  taking `alertId` from whichever event happened to come first in the JSONL window
  — routinely a different device. `/api/alert-telemetry` therefore published, for
  instance, Core 3's title next to Core 1's id, and anything keying off `alertId`
  to reach the alert landed on the wrong subject.
- **One tuple, pinned id:** `familyMetaFor(alert)` now assembles the tuple in one
  place so a field can only go missing by editing the invariant, and
  `replaySeedExemplar(meta, eventAlertId, familyKey)` returns `pinned: true` when
  the id comes from the sidecar — later events must not move it, because it is the
  id that belongs to the sidecar's title.
- **Older sidecars:** Sidecars written before v1.131.0 have no `alertId`; those
  seed `pinned: false` (title falls back to the subject-neutral `familyKey`, id
  tracks the family's LAST replayed event, matching the documented "most recent
  member" contract) and self-heal on the family's first live sighting.
  Mutation-proven load-bearing (`scripts/mutate-detector-honesty.mjs`, mutants
  vi–viii).

---

### 7. Repair issues — `repairIssues.ts`

**WHAT.** A curated ACTIONABLE subset of alerts — only conditions the operator can physically fix — served at `/api/repair-issues` only; no MQTT entity or UI renders them. `computeRepairIssues(ctx)` builds them with a persistent first-seen map (`REPAIR_FIRST_SEEN_PATH`) so "active for N hours" survives restarts.

Issues emitted:

- `cloud-offline-<SN>` (Connectivity) — offline device (skips bench spares via `isBenchSpareSn`, which the last-known home roster overrides); severity mirrors the alert engine via `isCoreOrShp2()` (Core/SHP2 = warning, peripheral = info). 5-step reconnect/power-cycle guide.
- `wash-panels` (Cleaning) — per-DPU soiling ≥ `SOILING_CARD_DROP_PCT` (12%, aligned to the soiling alert) with `cleanDays ≥ 6` and, since v1.187.1, the row's `recentCovered` (as the alert requires it: a thin or stale recent window gives no card); warning if worst ≥ 22%.
- `peer-outlier-<SN>-<pk>` (Battery, warning) — a `degradation.peerOutlier` pack fading fastest.
- `mppt-drift-<SN>-<string>` (Hardware, info) — MPPT reading drift `< -3` pp. **v1.187.10** — titled "MPPT reading drift" and worded as a W ÷ V·A reading-consistency ratio; the steps are a meter check of the string's V and A at the MPPT input (it sent the operator to MC4 connectors, panel clamp checks and a warranty inquiry, none of which the ratio can indicate).
- `forecast-bias` (Configuration, info) — `|biasFactor − 1| > 0.25`.
- `storm-*` — active NWS storm alerts converted to a storm-prep checklist.
- Configuration (v1.191.0) — `device-aliases-unreadable-<option|data>` (warning: a `DEVICE_ALIASES` value or `/data/device-aliases.json` that is not a JSON object of serial → name; that layer is skipped) and `bench-spare-unknown` (info: a `BENCH_SPARE_SNS` serial that no device on the account carries, named by its last four characters).

Stale ids are pruned each cycle. Served at **`/api/repair-issues`** (cached 60 s), assembled from the `forecastSkill`, `degradation`, `soilingDecomposition`, `equipmentHealth` analytics reports plus live devices + `snapshot.alerts`; the route appends the configuration issues raised outside this module (v1.191.0): the site clock's (`site-timezone-invalid-<source>`, `site-timezone-differs-from-ha`), the tariff's (`tariff-spec-invalid`, `tariff-currency-invalid`), the night schedule's (`night-charge-notify-after-window`) and the site's own (`reference-home-defaults`, `site-location-far-from-home`, `site-location-from-ha-pending`, `site-pv-strings-invalid`).

---

### 8. SHP2-membership zombie gate — `shp2Membership.ts`

**WHAT.** The safety machinery that decides which DPUs count as home fleet and which are expected-offline bench spares, so a spare's offline state is muted while a real home Core's is NEVER muted.

- `shp2ConnectedDpuSns(devices)` — set of DPU SNs the SHP2 reports as connected sources (`s.isConnected && s.sn`). Empty when no SHP2 observed → `isShp2Connected` returns true for every SN (DPU-only fallback; don't zero the dashboard), except, since v1.191.0, a unit `BENCH_SPARE_SNS` names and the roster does not override (with the option unset, every SN, as before).
- **The bench-spare floor** (`benchSpareFloor`, v1.191.0) — the explicit SN set that is the SAFETY FLOOR for bench spares: `BENCH_SPARE_SNS` when set (comma-separated serials, or `none` for no spares), which REPLACES the built-in **`SPARE_DPU_SNS`** literal and is never added to it, else that literal.
  - **Home Cores and the floor:** A DPU the floor does not name is never treated as a spare, so a faulted/unplugged home Core — which drops out of the SHP2's connected sources — still annunciates its genuine offline alarm.
  - **Role of the roster:** The floor can drift from the wiring (a swap can move a listed serial into the home pool; the built-in literal already has), so since v1.121.0 `isBenchSpareSn(sn, lastKnownRoster?)` removes spare status from any listed serial that the durable last-known home roster (`setLastKnownHomeRoster`) names as a home-pool source. The roster can only remove spare status, never add it.
  - **Readers and membership rule:** The three last-resort home-pool fallbacks used while no panel roster is known (`homeCoreCoverage`, `isHomePoolDpu`, `housePoolFallbackCoverage`) read the same floor. This is the "zombie gate": membership is by explicit SN, not by dynamic `isConnected` (which would mute a faulted core).
- `isExpectedOfflineSpare(sn, connected, lastKnownRoster?)` — `!connected.has(sn) && isBenchSpareSn(sn, lastKnownRoster)` (v1.121.0; previously `SPARE_DPU_SNS.has(sn) && !connected.has(sn)`, which used the literal alone whenever the SHP2 went cloud-dark and `connected` emptied). The positive connected-source check RE-ARMS a spare the instant it is wired into an SHP2. Overloaded to accept a pre-computed Set (hot loop) or the raw devices Record.
- The monitor applies a central roster gate each tick (`applyRosterMute`): any alert whose id carries the serial of a bench spare, or of a Core absent from a non-empty panel roster for `OFF_PANEL_DEMOTE_TICKS` ticks, is stamped `annunciate: false` with its `muteReason`, except the `isNeverMutedAlert` ids (idempotent with the per-emitter spare stamp in `alerts.ts`). Then the maintenance stamp (`applyMaintenanceMute`, 4.7), which takes precedence for a shelved Core's own alerts while its window is in force.
- Supporting helpers: `isSourceDpuStale` (observability-only `dpuStale` flag), `homeCoreCoverage` (`{connected, reporting, complete}` — can we see the whole pool?), `homeFleetMeanSoc` (mean SoC of the home Cores listed online — the fallback the SoC ladder reads when the panel's figure is null; `housePoolFallbackNewestAtMs` is when one of them last brought something new), `aggregateFleetFlow` (SHP2-membership-filtered fleet power totals).

---

### 9. Root-cause & counterfactual (`analytics.ts`)

**Root-cause graph.** A static, hand-curated causal DAG (`CAUSE_GRAPH`) over the EcoFlow LFP architecture (cell imbalance / high temp → fade rate; SoH fade → EOL; MPPT temp → efficiency drop → low solar forecast; PV anomaly → soiling → low solar forecast; low solar forecast / high load / storm → SoC dip; stale cloud session → offline devices). `rootCausesFor(alertId)` walks one hop backwards (matching by 2-token id family or `to`-prefix) and returns upstream `{id, description}` causes.

**Counterfactual driver analysis** lives inside `forecastDayAlerts` (§3.4): it decomposes a PV shortfall into cloud-cover vs everything-else and writes the `why` narrative into `forecast-low-solar`, so the operator learns *why*, not just *that*, the forecast is low. `forecast-soc-dip` states the solar its projection counts and names no cause (v1.218.0, [chapter 8.1](08-1-alerts.md)).

Served at **`/api/root-cause?alertId=<id>`** → `{ causes }`.

---

### 10. Confidence — `computeConfidenceSnapshot()` (`analytics.ts`)

**WHAT.** A model-health headline used by the UI to say how much to trust the learned outputs. `GET /api/confidence` assembles it from the `degradation`, `ambientThermal`, and a **30-day** `forecastSkill` report (the window its r²≈0.94 premise was validated on), cached 60 s.

`ConfidenceSnapshot`: `degradationMedianR2`, `forecastDayR2` (Pearson r² of predicted vs actual daily PV kWh across ≥5 scored weather-covered days — replaced the degenerate within-slot median r²), `thermalMedianR2`, `forecastSkillBiasFactor`, `forecastSkillMaePct`.

---

### 11. Alert-annunciation settings — `alertSettings.ts`

A small user-mutable layer on top of the env baseline, persisted atomically to `ALERT_SETTINGS_PATH` (default sibling of DB). `AlertSettings`: `priorityEnabled: Record<AlarmPriority, boolean>` (default all true).

`sanitize()` starts from `defaults()` and copies across only RECOGNISED keys, so a persisted file written by an older build (carrying a knob a later build retired) loads cleanly and the stale field disappears on the next write — removing a settings field needs no migration.

**SEMANTICS.** Disabling a priority silences its *annunciation* (push + audible + chime) — it does NOT hide the alarm (the alert stays in the lists, rendered muted). In the monitor's `dispatch()`, `isPriorityEnabled(priorityOf(alert))` false → the push is `'suppressed'`.

Served at **`GET /api/alert-settings`** (`alertSettingsResponse()`, cached in-process, read-rate-limited 120/60 s) and **`PUT /api/alert-settings`** (`{priorityEnabled?}`, write-auth-gated, audit-logged, notifies listeners e.g. to re-publish HA switch states).

---

### 12. API endpoint summary

| Endpoint | Method | Payload / shape |
|----------|--------|-----------------|
| `/api/snapshot` | GET | `snapshot.alerts` (the `computeAlerts` + learned output) among the full frame; also pushed over WS |
| `/api/incidents` | GET | `{ incidents: Incident[] }` (cached 15 s) |
| `/api/alerts/history` | GET | `?days=N` (1..365, default 7) / `?since=<ms>` / `?all=1` → `{ cleared: ClearedHistoryRow[], total, shown, windowDays, since }`, newest first (cached 30 s per query) |
| `/api/alert-telemetry` | GET | `{ telemetry: AlertActionStats[] }` (cached 30 s) |
| `/api/alerts/outcome` | POST | `{alertId, outcome, notes?}` → `{ok, onlineLrUpdated}` (write-auth since v1.187.16) |
| `/api/alerts/outcomes` | GET | `{ entries }` (tail, `?limit=`) |
| `/api/alerts/outcomes/stats` | GET | `{ families: AlertFamilyStats[] }` |
| `/api/root-cause` | GET | `?alertId=` → `{ causes: [{id, description}] }` |
| `/api/repair-issues` | GET | `RepairIssuesReport { generatedAt, issues: RepairIssue[] }` |
| `/api/confidence` | GET | `ConfidenceSnapshot` (cached 60 s) |
| `/api/alert-settings` | GET/PUT | `AlertSettings` (PUT write-gated) |
| `/api/notify/status` | GET | notify config (`channel`, `configured`, `minSeverity`, `notifyResolved`, `reachesAPhone`, `pushTargets`, `criticalBypassDnd`, `lastPushFailures`) plus `monitor.stats()`, including `alertFeeds[]` |
| `/api/notify/test` | POST | sends a test push (write-gated) |
| `/api/telemetry-gaps` | GET | gap ledger plus `telemetryGapLedgerSummary()` (cached 30 s) |
| `/api/defective-packs` | GET | latched defective-pack records; `POST /api/defective-packs/clear?packSn=` clears one (write-gated) |
| `/api/models/health` | GET | `ModelHealthReport` (cached 60 s, §9) |
| `/api/maintenance` | GET | `{ windows, recentlyEnded, defaultMinutes, minMinutes, maxMinutes, choicesMinutes }`: each window in force with its label, Core number, start, end, time left, held and held-critical counts, source and note; the windows ended in the last 24 h with their reason (120 a minute) |
| `/api/maintenance` | POST | `{ sn, minutes, note?, source? }` starts or extends one Core's window (write-gated, 10 a minute; the serial travels in the body); 400 not a Core or outside 15–240 minutes, 404 unknown device, 409 at the limit, a request that would not move the end, or the last home Core, 500 not saved |
| `/api/maintenance/end` | POST | `{ sn }` ends one Core's window (404 when none is open), `{ all: true }` every window (write-gated, 10 a minute) |
| `/api/criticals/ack` | POST | `{ key }` acknowledges one alarm of the snapshot's `criticals`, a critical or a warning that is a fault in the equipment (its `key`; 404 when it no longer stands), `{ all: true }` every one (write-gated, 20 a minute; the key travels in the body); 400 with neither, 500 when it could not be saved, and then nothing is acknowledged. It ends that fault's reminders, nothing else (broadcast chapter, section 2.7) |

---

### 13. Honest-null behaviour, edge cases & guards

- **Debounce onsets are optional.** When `connectivity` (or a specific onset map) is absent — older callers/tests — the `dpu-err` / `shp2-src-err` debounce is skipped and the CRITICAL fires immediately (pre-v1.11 behaviour). No path silently loses a real fault.
- **Reserve default.** Every reserve consumer defaults `backupReserveSoc ?? 15`, kept consistent between the near/below pair and the SoC-band dedup; a projection reads the owner's floor before it (`ownerFloorOr`, v1.227.0).
- **`mpptProducing` fallback.** `amps == null` (device doesn't report current) falls back to the watt test alone rather than suppressing an MPPT error.
- **Bench-spare mute is bidirectional & self-re-arming.** A spare wired into an SHP2 immediately loses `annunciate:false` (it becomes a connected source); a Core the last-known home roster names is never treated as a spare (`isBenchSpareSn`, v1.121.0), and a DPU the bench-spare floor (`BENCH_SPARE_SNS` when set, else the built-in literal) does not name never is.
- **Auto-silence never touches criticals** and never touches `ENERGY_STATE_FAMILIES`; flags are re-derived (not latched) each evaluation, so a family that stops flapping sheds its latch as the 30-day replay window decays.
- **Delivery integrity.** At-least-once dispatch; a failed send retries (v1.220.2: every alert's, at waits of 20 s doubling to 10 min, at most 60 s for a critical, and across a restart); a "Resolved:" gates on a REAL delivered fire (`pushSent`), not boot-seeding; a "Resolved:" that could not be sent is kept as an owed record (`{sent: false, owed: true}`), which survives a restart and never suppresses a new episode of the id (v1.220.2; before it the record was deleted ahead of the attempt, and a restart before a retry left the card up).
- **Clock skew.** The Pi is RTC-less and jumps at NTP resync; `recordClear` clamps durations `max(0, …)`, `SAME_RISE_GUARD_MS` uses `Math.abs`, and torn-append NUL runs are stripped from telemetry lines.
- **Outage events don't "recover"** — they age off the list silently (no resolve push) and re-notify only when their duration tier changes.
- **Warm-up grace.** Learned alerts absent in the first `LEARNED_RESOLVE_GRACE_MS` (10 min) after boot are treated as warm-up, not recovery, so a restart can't emit a premature "Resolved:". The quiet-hours reading of the sweep (v1.220.3) starts after the same ten minutes.
- **Confidence honesty.** `forecastDayR2` returns null with <5 scored days; the within-slot solar r² is diagnostic-only (degenerate in a low-variance climate) and nothing gates on it.


---

### 14. Resolve integrity — positive evidence only (v1.75.0, extended v1.77.0/v1.78.0)

**v1.77.0** — a device flagged `online: false` is not positive evidence regardless of
data freshness (`deviceEvidencePositive` = fresh **and** not currently offline);
`online: undefined` stays neutral. Since v1.225.0 a panel whose body on show is older than its newest
one (`bodyOlder`) is not either: with the pool at 9 % and the critical pushed, the add-on restarted, the
cloud answered with the 30 % body of the evening, and "Resolved" followed ten minutes later.

**v1.78.0** — three extensions:

- **`Alert.sourceSn`** — an alert constructor that knows its source device declares
  it; `fallingEdgeFrozenByEvidence` reads the declaration first and falls back to
  searching the id for a serial. The fallback silently skipped every SN-less id
  (`shp2-src-err-<slot>`, `backup-soc-<pct>`), which is how a 7-second SHP2
  `/status` blip pushed a false "Resolved: Energy source error" on 2026-08-12.
  Every alert that `computeAlerts` raises from a panel's reading declares `sourceSn`;
  the on-peak cost notices of `peakGridDraw.ts` do not. Evidence-exempt families
  (`offline-*`, `msg-rate-floor-*`, `zombie-*`) stay exempt even when declared.
- **Ownership handoff** (`resolveHandoffOwner`) — `backup-soc-<pct>` vanishing while
  `shp2-below-reserve`/`shp2-near-reserve` is active in the same tick is the v0.44.0 dedup transferring the story on a *worsening*
  transition, not a recovery: the tracked entry retires with **no resolve push** and one log line.
  - **Bands and the audible channel:** A genuine band recovery (successor absent) resolves unchanged. **v1.185.0** — a
    secondary panel's band (`backup-soc-<pct>-<serial>`) hands off only to that panel's own pair. **v1.186.0** —
    `system-audible-degraded` vanishing while `system-audible-unreachable` is active is likewise a worsening handoff: no
    "Resolved: Audible alarm channel degraded". **v1.158.0 — `forecast-runtime-<SN>` joins the same rule.**
  - **Projected runtime alert**
    - Its producer stops AT the floor by construction (analytics gates the projection on `cur > reserve`, while
      `shp2-below-reserve` raises on `<= reserve`: complements on the same field), so its vanish is always a handoff.
    - On 2026-09-13 the pool reached the floor at 21:42 and stayed there until 07:55, yet the phone read *"Resolved:
      Projected runtime ≈0h 12m to reserve"* at 21:47 — a false all-clear during an active drawdown, the same class the
      band family's handoff was built for. **v1.220.1 — every id that leaves the set by getting worse.**
  - **Pairs that take over:** The rest of the pairs whose producer raises one level at a time: `shp2-near-reserve` →
    `shp2-below-reserve` (same panel), `host-temp-warn` and `host-pressure-warn` → `…-crit`, `temp-cell/mos/board-…` and
    `mppt-hv/lv-temp-…` `-warning` → `-critical`, `vdiff-warn` → `vdiff-crit`, `soh-warn` → `soh-crit`,
    `forecast-imbalance` → `vdiff-crit`/`vdiff-warn`, `msg-rate-floor-<SN>` → `offline-<SN>` (`WORSENED_AS`).
  - **Storm products and lower bands**
    - And a National Weather Service product raised to a more dangerous one for the same hazard (`stormHandoff.ts`
      `stormSuccessor`). That is any Watch or Advisory → the Warning of the same name, and a table of the upgrades whose
      name changes, such as Winter Storm Watch → Blizzard Warning.
    - And one `backup-soc-<pct>` level → a lower one of the same panel (reachable with a `BATTERY_SOC_LADDER` that
      pushes two levels above the reserve pair). On 2026-12-22 "Resolved: Freeze Watch" was pushed at 05:00 with a
      Freeze Warning in force since the night.
    - A lowering, an end and an unrelated hazard still resolve.
  - **The withheld resolve is owed, not waived (v1.220.1).**
  - A resolve is the only thing that dismisses an alert's card, so a pushed alert that was handed off keeps its
    notify-state record and gets its "Resolved:" once no successor is tracked any more (`owedAfterHandoff`), under the
    usual rules (quiet hours, source evidence, retry on a failed send).
  - Since v1.220.2 the same debt holds an end that waits for the quiet hours and a "Resolved:" whose send failed, and
    the record goes only once the send has not failed.
  - The record is kept alive like a standing alert's (every 12 h) and is stored as `{sent: false, owed: true}`: v1.220.0
    drops such a record, where on `sent: true` its boot sweep would send the "Resolved:" while the successor stands.
  - **Owed record and new episode**
    - An owed record never suppresses a push: whatever rises under that id is announced, whether it is a step back down
      (as in v1.220.0) or a new episode, such as tomorrow's Freeze Watch under tonight's Freeze Warning, or a warning of
      00:30 while two earlier ends wait for the quiet hours.
    - The two cannot be told apart.
    - The new entry starts clean, and the debt is kept apart from it until it has been announced (a push, a digest line,
      or the auto-tune's decision to keep it on screen): from then on the card is the new episode's, and its own end
      closes it (`takeOverCard`).
    - One that ends unannounced leaves the older card's end owed as before.
  - **Boot sweep and exception:** The boot sweep applies the same rules, and restores the debt from the record. Not for
    `msg-rate-floor-*`, which is never resolved without a measured rate.
  - **And the worse alert is announced (v1.220.1).**
  - An alert standing at the first evaluation after a restart is taken as announced before it, unless it took over from
    one that was pushed or held, or its own record is an owed one (`bootSeedNotified` `tookOver`): what the phone had
    was the milder alert, or an episode that is over.
  - One that is itself a restored hold is left to the digest, which has it at the most severe it was held at.
- **Resolves respect quiet hours** — a resolve owed inside `NOTIFY_QUIET_HOURS`
  holds and delivers when the window opens (v1.220.2: as an owed record, with the tracked entry retired at the alert's
  true end; three families keep the entry, see *Falling edges*).
  Fires were already gated; resolves were not, and landed at 00:02/00:53.

On 2026-08-08 a cloud presence-flap made device projections unevaluable and the
falling-edge loop read "alert no longer computed" as "condition recovered",
emitting false **"Resolved:"** pushes for a standing battery-protection CRITICAL.
Three rules now hold:

- **Falling-edge evidence gate.** (v1.229.2: the speakers ask the same question of a critical, for five minutes:
  `leftOutOfSight`, chapter 10, section 2.1.) `fallingEdgeFrozenByEvidence` maps an alert id to its source SN (exact
  match against the live device roster; ids carry their subject SN by construction, and keys under 8 chars never bind).
  - **Absent or stale source:** If the source device is absent or its `lastUpdated` is older than
    `ALERT_EVIDENCE_STALE_MS` (default 5 min, the telemetry-blind bound), the falling edge FREEZES and any accrued
    resolve-dwell resets. Unevaluable is not recovered.
  - **No readable pool percent**
    - *v1.220.1* — the same for `shp2-below-reserve`, `shp2-near-reserve`, `backup-soc-*` and `forecast-runtime-*` while
      the panel answers without a readable pool percent (`POOL_PERCENT_ID`). That answer renews `lastUpdated`, so
      "Resolved: Backup at reserve" was owed with nobody knowing the pool, 15 minutes before `reserve-alarm-blind` says
      so.
    - The worker's cached `forecastAlerts` list is keyed on that too (`poolRead`): a list made without a percent holds
      no runtime alert, and is not served once there is one.
  - **Exempt families and system alerts:** Exempt families (`offline-*`, `msg-rate-floor-*`, `zombie-*`, and since
    v1.155.0 the per-device gap ids `system-outage-device-*`): their subject IS absence, so their clear is computed from
    the very signal that gates here. System alerts with no source SN never freeze — `telemetry-blind` resolving while
    devices are absent is exactly its recovery.
- **No boot-time "Resolved:" for starvation orphans.** The orphan sweep drops
  `msg-rate-floor-*` records silently at boot instead of resolve-pushing them:
  message rates are unknowable in the boot window, so there is no positive
  evidence to resolve on. A persisting collapse re-fires within its dwell.
- **The digest reports what self-resolved overnight.** Digest-held alerts that
  clear before the digest hour are captured (`raisedAt`/`clearedAt`) and
  rendered as an informational "fired overnight and self-resolved" section with
  durations, stamping **no** notified-record — the v0.97.0 re-fire-suppression
  fix is preserved. (Known cosmetic gap: the post-send log line counts only
  still-pending items; the sent notification itself carries both sections.)

Committed harness: `scripts/mutate-resolve-evidence.mjs` — 7/7, including
gate-becomes-no-op, exempt-list-emptied, and the boot resolve-push returning.
