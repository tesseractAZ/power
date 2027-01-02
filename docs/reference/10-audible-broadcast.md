## 10. Audible Broadcast, Chimes & Text-to-Speech

This cluster documents how the ecoflow-panel add-on turns an in-memory alert
condition into **audible sound in the house** — a synthesized alarm chime
followed by a spoken, TTS-rendered description of the alert, pushed to every
configured speaker. It is the "last mile" of a life-safety alarm: the on-screen
tiles and HA push notifications tell you *what* is wrong; this pipeline makes
sure someone who is not looking at a screen *hears* it.

The design philosophy that recurs throughout every module below is: **collapse
the delivery method, never the measurement, and never let a cosmetic sub-step
silence an alarm.** A missing custom tone falls back to a built-in klaxon; a
failed Spanish pass still plays English; a failed "End of message" terminator
still plays the message; a dead speaker channel raises a *push* alert about
itself rather than trying to chime over the broken channel.

Source files covered:

| File | Role |
|------|------|
| `server/src/broadcast.ts` | The monitor: condition derivation, gates, per-target volume pin, MA + SIP dispatch, retries, health probe |
| `server/src/audioRenderer.ts` | Assembles chime + TTS PCM into one cached WAV; the cache key |
| `server/src/audioAssets.ts` | Synthesizes the built-in klaxons + named tone library at boot |
| `server/src/chimeStore.ts` | Operator WAV uploads: normalize-on-ingest + content-addressed storage |
| `server/src/chimeConfig.ts` | Per-rung tone assignment (`resolveChime`) + the 3-level→5-rung migration |
| `server/src/ttsService.ts` | Alert → spoken sentence; the TTS text normalizer (`verbalizeForTts`) |
| `server/src/wyomingTts.ts` | Wyoming-protocol Piper TCP client + `pcmToWav` |
| `server/src/broadcastRuntimeConfig.ts` | Live enable override layer on top of env |
| `server/src/haService.ts` | `callHaService` and friends — every HA call, never throws |
| `server/src/broadcastHealth.ts` | Audible-delivery health signal + self-alert builder |

---

### 1. Pipeline overview

At the top level, the flow is:

```
alert condition transition (or a dedicated announce()/test()/preview() call)
        │
        ▼
 gates: enabled? minSeverity? quiet hours? storm gate? restart/boot grace?
        │
        ▼
 resolveChime(rung)       →  which WAV prepends this rung
        │
        ▼
 renderAnnouncement(...)  →  build (or cache-hit) the combined WAV:
        │                     [lead silence][chime][gap][TTS][terminator], ×repeat
        │                     TTS rendered via Wyoming/Piper over TCP
        ▼
 url = audioBase + /audio-render/<sha1>.wav
        │
        ├─► SIP side-channel  (fire-and-forget, BEFORE MA pre-flight)
        │      media_player.play_media(announce=true) → an announce-capable SIP phone
        │
        ▼
 MA pre-flight: ≥1 target registered & not 'unavailable'? else defer+retry
        │
        ▼
 per-target volume_set (pin standing volume)  →  music_assistant.play_announcement
        │
        ▼
 verify: call ok AND the call itself ≥ 2 s (a sub-2 s "ok" = HA dropped it)
        │
        ▼
 record lastPlayed*, persist broadcast-last.json
```

Two distinct output channels carry the **same rendered WAV**:

1. **Music Assistant** (`music_assistant.play_announcement`) → the primary
   speakers, `BROADCAST_TARGETS` (on the reference plant, two ecobee thermostats
   exposed as MA AirPlay players). This is the verified, retried, health-tracked path.
2. **SIP / announce-only** (`media_player.play_media` with `announce: true`) →
   `BROADCAST_SIP_TARGETS`, an optional announce-capable SIP phone exposed as a
   media player (on the reference plant, a cordless handset on a home PBX). MA cannot
   drive a SIP phone, so this is a parallel, fire-and-forget side-channel.

---

### 2. Condition derivation & annunciation gates (`broadcast.ts`)

#### 2.1 `conditionFromAlerts(alerts)` → level

The audible **condition level** is a 3-value collapse of the alert list:

```
crit  = count of counted alerts with severity === 'critical'
warn  = count of counted alerts with severity === 'warning'
level = crit > 0 ? 'red' : warn > 0 ? 'yellow' : 'green'
```

Before counting, alerts are filtered out ("not counted") when:

- `a.annunciate === false` (e.g. an expected-offline bench spare — visible but silent; or, from v1.197.0, a Core's own alert held by its maintenance window, which carries `shelvedUntilMs` — see the alert monitor's maintenance windows);
- `a.id` starts with `backup-soc` (owned by the dedicated `announce()` SoC path);
- `a.id` starts with `shp2-below-reserve` (owned by the grid-aware runway alarm; its severity falls from critical to warning or info with grid backstop);
- `a.id` starts with `forecast-runtime` (owned by the runway-alarm `announce()` path);
- `a.id` starts with `system-outage` (a retrospective event, fires its own one-shot push);
- `a.id` starts with `system-audible` (the audible-unreachable self-alert — must never chime over the channel it reports broken);
- `a.id` starts with `soiling-pv` (v1.187.1 — the panel-soiling estimate is maintenance, never danger: push and card only). A second guard: the alert carries `audible: false`, which `speakableAlerts` drops before this count and before the spoken message is built.
- `a.id` starts with `peak-idle-pool` (v1.187.0 — the on-peak idle-pool notice reports spend, never danger: push and card only, §7.10.1). A second guard: the notice also carries `audible: false`, which the tick's `speakableAlerts` drops before this count and before the spoken message is built — the id exclusion alone left it eligible to be the alert a yellow names aloud.
- `a.audible === false` (v1.187.0 — card and push only; e.g. `vdiff-warn-*` since v1.187.12, a `peer-voldiff-*` warning since v1.187.21, `ems-volt-*`, the soiling and idle-pool notices);
- `a.id` starts with `msg-rate-floor-` or `stale-` (v1.173.0 — stale-data warnings sound only after the remediation has failed: push and card only; the `telemetry-blind` critical is the audible, remediate-first path).

These exclusions keep the standing chime/all-clear from double-announcing a
crossing that a dedicated `announce()` path already owns.

Additionally, on every tick the alert list passes through `speakableAlerts` *before*
`conditionFromAlerts` and `messageFor` run.

- **Severity for the voice:** An alert that carries a `voiceSeverity` is taken at that severity
  here, whatever its card says (v1.221.0: "Reserve alarm blind", critical on the Cores' word
  alone, stays the warning it was: its own red would be the one alert named, in place of "Alarm
  system is blind").
- **Alerts that are dropped:** It then drops alerts whose **ISA priority is silenced** on the
  Alert Settings page (`isPriorityEnabled(priorityOf(a))`), alerts carrying `audible: false`,
  and a cell-imbalance warning (`vdiff-warn-*`, `peer-voldiff-*`) that has not yet stood
  `IMBALANCE_SPEAK_HOLD_MS` (10 min, from the restart-persistent onset;
  `heldForImbalanceConfirm`). None of them can raise the level or be the alert named aloud. The
  alerts stay visible in the UI — only the audible annunciation is gated.
- **Cell-imbalance warnings:** Both cell-imbalance warning families now carry `audible: false`
  (`vdiff-warn-*` since v1.187.12, `peer-voldiff-*` since v1.187.21), so the `audible` filter
  drops them first; the speak hold is the second guard.

##### What counts as news (v1.229.2, `voiceNews.ts`)

While the EcoFlow cloud lists a device offline, `alerts.ts` raises "Device offline" for it and skips its
other rules, so a drop-out of seconds takes every alert of the panel out of the set and puts it back. The
speakers have a rule for each part of that, as the push path has (`fallingEdgeFrozenByEvidence`, the 60 s
debounce):

- **A critical that is only out of sight is not over** (`withCriticalsOutOfSight`, ahead of `speakableAlerts`).
  A published critical that leaves the set while its device is not being read stands for the voice for up to
  `CRITICAL_OUT_OF_SIGHT_MS` (5 min) after its last reading.
  - **Whether the device is read:** Whether the device is being read is the push path's own question
    (`leftOutOfSight`: `fallingEdgeFrozenByEvidence`, and for a battery temperature read from the panel's slot
    `panelSlotTempLeftOnRecord`).
  - **Which alert is named:** Such a critical yields the words to every other one (`codeUnread`), so "Alarm
    system is blind", which rises inside that time, is the one named. Past it the condition falls, without an
    all-clear (the gates of section 2.2), and the critical is announced again once it is read.
  - **Return and log line:** The set can be one look of the alert monitor old, so for `LOOKED_AGAIN_MS` (30 s)
    after the device is back a missing critical still counts as out of sight. One log line names each critical
    that goes out of sight.
- **"Device offline" waits a minute** (`offlineUnconfirmed`, `DEBOUNCE_MS`), as its push does. Until then it
  neither raises the level nor is named. A Core's is an advisory since v1.230.0 (`coreFeedIsAdvisory`), on
  the card only, unless the panel reads its slot as not connected or the account has no panel.
- **A warning that has stood for more than a day is not news** (`isOldNews`, `OLD_NEWS_MS`). It counts for the
  level, and every other warning is named before it (`Alert.oldNews`).
  - **Age of the warning:** Its age runs from the noted start (`alertOnset.ts`); for "Device offline" from the
    first time the device was listed offline, where that is earlier (`voiceOnset`), because the start of an
    alert older than a week is noted anew at a restart.
  - **Coming down from red**
    - When the condition comes down from red and every warning left is that old, the words are "The critical
      alarm has cleared. Earlier warnings remain active.", in both languages.
    - They are said only when they are true: with a critical still active on a path of its own, or one never
      read as over (an error code no longer sent, a device that has gone dark), the yellow is adopted
      silently, with a log line that says why.
  - **Retries and a lone yellow:** A condition retry whose words would turn to such a warning is dropped. With
    no red before it, a yellow that has nothing younger to name names the old warning, as it did before.

A critical is never old news. The pushes, the cards and the history do not pass through these rules.
Harness: `scripts/mutate-voice-news.mjs` (i to xxxv).

#### 2.2 The tick loop and its guards (`tick()`, every 10 s)

The monitor polls `store.get().alerts` on a **10 s `setInterval`** and fires on
**condition transitions**, not per-tick. Ordered guard logic:

| Guard | Behavior |
|-------|----------|
| `firstTick` | A **green** first observation only records `prevLevel`/`prevCrit` and returns (an unpopulated store reads green; it never wipes the red-replay evidence). Since v1.186.0 a **non-green** first observation is not joined silently: it is treated as a transition from green on that tick and passes through the boot gates below (restart continuation, the boot yellow hold, `holdBootRed`, the red replay gate). Since v1.195.0 a green first observation **resumes** a held de-escalation of an audible level the add-on stopped in, instead of joining green (`restoredHeldDeescalation`, in the de-escalation dwell row). |
| `transitioned` | `level !== prevLevel`, `newWarn`, or `unheardReturn`. More below the table. |
| `newCrit` | `level === 'red'` and either `crit > prevCrit` or a counted critical whose **fingerprint** (`alertFingerprint`: `id` + `title` + `fault`) was not in the set recorded when the standing level was committed (`prevCritFps`, `hasNewIdentity`) — a *new* critical while already red re-fires, including a different critical that replaces a cleared one at the same count. More below the table. |
| `newWarn` | (Any other new warning: section 2.7.) `level === 'yellow'` while a de-escalation is held (below a held red, or returning inside a held yellow→green), with a counted warning whose fingerprint was not in the set recorded at the last commit (`prevWarnFps`; `conditionFromAlerts` returns `warningFingerprints`). More below the table. |
| **De-escalation dwell** (`deescalationDue`, `CONDITION_CLEAR_DWELL_MS` = 3 min, v1.187.0) | A move to a **lower** level commits only once the condition has stood at or below it for the dwell — the same 3 min as the push path's cell-imbalance resolve dwell (`VDIFF_RESOLVE_DWELL_MS`). More below the table. |
| **Restart continuation** (`isRestartContinuation`) | Within `BROADCAST_BOOT_WARMUP_MS` (default **10 min**), a yellow/green transition at or below the persisted pre-restart baseline is adopted silently (analytics warm-up re-presents an already-broadcast advisory as a fresh rise). More below the table. |
| **Boot phantom-red hold** (`holdBootRed`) | Within the warm-up window, the *first* fresh red is held for **one tick** to confirm it is standing and not a telemetry-populate phantom (`prevLevel` is NOT advanced, so a persisting red re-fires ≤10 s late; a one-tick phantom clears and is never spoken). More below the table. |
| **Red replay gate** (`redReplayGate`, v1.64.0) | Runs *after* the phantom hold, so only a confirmed red reaches it. More below the table. |
| **In-flight** (`tickInFlight`) | An MA announcement blocks 20–105 s (>> the 10 s tick). If a different level arrives mid-flight, the tick returns WITHOUT advancing `prevLevel`, so the missed transition re-presents next tick (prevents a lost yellow→green). |
| `cfg.enabled` | Disabled → adopt level, no broadcast. |
| **All-clear-vs-critical** | A `green` is adopted silently (no spoken all-clear) while a critical with `annunciate !== false` is active, while the `telemetry-blind` critical is held silent by its remediate-first gate (`allClearSpeechBlocked`: held is not cleared), or while a maintenance window holds a critical (`shelvedUntilMs`: announced when the window ends if it still stands). More below the table. |
| `minSeverity` | `yellow` is skipped when `cfg.minSeverity === 'critical'` (the default). |
| **Quiet hours** | `BROADCAST_QUIET_HOURS`, judged on the site hour (`inQuietWindow`, v1.191.0). `yellow`/`green` always respect quiet hours. `red` breaks through ONLY when `criticalBreakThrough` is opted in; default OFF ⇒ red is also suppressed overnight (alert stays on-screen; push queues the morning digest, except for a Core out of the backup pool). A critical not yet said that still stands at their end is said then (section 2.7). |

**More on `transitioned`:**

- **Return to an unheard level:** The last of these (v1.187.4): a return to the level a de-escalation hold is holding is a transition when that level was never audible in its episode (`committedAudible`). Only a heard level's return is a flicker the dwell absorbs.
- **Red with an unheard critical:** **v1.195.0** — for red, also when the critical the return's words would name (`voicedFingerprint`) was never made audible in the episode (`unheardNamed`). `audibleCritFps` holds the criticals a condition broadcast **named** while audible (`noteConditionAudible`), and the one a heard adoption matched (the red replay gate's voiced critical, not those counted beside it). Every commit that changes the level starts it afresh.
- **Named against counted:** One heard critical made every later critical of the same red read as heard, so a critical that took another's place and never reached the speakers was absorbed when it returned inside the dwell, and never named. Named, not counted: two criticals returning together whose words name the heard one are the flicker they were.
- **Refusal by the storm gate:** Such a critical counts as `fresh`, so a same-level storm-gate refusal of its return is re-presented when the gap expires.

**More on `newCrit`:**

- **The recorded set during red:** While the committed level stays red the recorded set **accumulates** (`adoptLevel` unions it), so each distinct critical is announced once per red episode: a critical whose fault code alternates between two values is announced once per value, not on every flip. A commit of a lower level starts the set afresh.

**More on `newWarn`:**

- **Below a sounded critical:** A new warning is never held. Below a sounded critical that is only held (`soundedCriticalHeld`, next row) it is spoken at once, but the committed level **stays red** (`keepRed`: `adoptLevel('red', prevCrit, …)`, also on the restart-continuation path): committing yellow there ended the red episode (`prevCritFps` started afresh), so the held critical's next loud reading was a new red and could sound the klaxon again.

**More on De-escalation dwell (`deescalationDue`, `CONDITION_CLEAR_DWELL_MS` = 3 min, v1.187.0):**

- **Green and yellow commits**
  - Green commits after **green** has stood 3 min (from yellow or red); yellow commits from red after the level has been **below red** for 3 min. Until then `prevLevel` is not advanced and nothing is spoken, so a flicker back up is no transition at all.
  - A peer outlier whose z-score crosses the warning line as sibling readings land no longer speaks a false "All clear". The clocks (`belowRedSinceMs`, `greenSinceMs`) run on every tick. Rises, `newCrit` and `newWarn` never wait. One log line per held episode, one when it is abandoned.
- **Heard flag during a hold**
  - While a hold stands, the condition record's heard flag (`conditionSpoken`) is demoted to unheard, so a restart inside the dwell never boots on a heard baseline of a level the house has left (it would swallow a standing yellow as a restart continuation of a cleared red).
  - The flag is restored when the level returns to the committed one with nothing new (`endDeescalationHold`). **v1.195.0 — a restart inside the hold still owes the all-clear.**
- **Held level that was heard**
  - The held level may have been audible (`conditionSpoken || committedAudible`: the tone alone and the cordless count), or may become audible inside its own hold.
  - The second happens when it cleared while its announcement was still playing, or its retry played in the dwell (`noteHeldLevelAudible`, which gives a verified delivery's heard flag to the hold, not the record).
  - In both cases the hold's level and start are written with the record (`conditionHeldFrom` / `conditionHeldAt`; cleared by any commit and by a hold that ends with the level back).
- **Restart inside the hold**
  - A restart within `HELD_ALLCLEAR_RESTORE_MAX_AGE_MS` (60 min) of the hold's start resumes it (`restoredHeldDeescalation`; the age counts from the original start).
  - A **green** first tick sets `prevLevel` to the held level with nothing counted and nothing audible in this process (a red or yellow that appears is new and takes the boot gates). The green is then a restart question on `recoveryBaseline` (the heard baseline, else the resumed hold's level).
  - It is announced as a recovery once it has stood the dwell on a settled set, and adopted silently if the question closes first. Before, the demoted record gave no baseline and the boot green was joined silently.
  - A non-green first tick resumes nothing and drops the hold, and a condition that cleared while the add-on was down still gets no all-clear. Green **observed** under a held level destroys the red-replay evidence at once (below).
- **A critical that sounded and is then held by a bounded cell-spread mute is held, not cleared** (`soundedCriticalHeld`, v1.187.0 log review). This is a critical whose fingerprint was counted at a committed red and that is present with `mutedBy` set.
- While it is, the tick treats the observation as red for both clocks, so no move below red — nor yellow → green — commits.
- The fingerprints are in `soundedCritFps`, a map of fingerprint → the last tick it was present, recorded by `adoptLevel` at a red commit **and on every tick the committed level is red**.
- The reason for the second is that a critical that clears and comes back loud inside a hold is a flicker the hold absorbs and commits nothing.
- **A sounded `vdiff-crit-` that is ABSENT holds too**, until it has been gone `SOUNDED_VDIFF_ABSENT_HOLD_MS` (7 min: two ~180 s BMS reading periods plus a 20 s monitor tick, rounded up).
- A spread that follows the charge current is loud on alternate readings and absent 180-200 s between them — as long as the dwell. Green had therefore committed between two klaxons (8 cycles: 8 klaxons, 7 all-clears). One missed reading makes the gap 360 s.
- A genuine clear of a sounded cell-spread critical therefore gets its all-clear about 7 + 3 minutes after the clear. Any other critical is released the tick it clears, as before.
- **Before this hold:** A `vdiff-crit` that sounded and was then muted again by balancing (a pack below 95%, where the balancing mute holds up to 20 min) made the level green, and `allClearSpeechBlocked`, which reads `annunciate`, let the all-clear be spoken with the card open, between two klaxons for the same pack.
- **When the hold ends**
  - The hold ends when that critical has cleared and stayed gone the absent hold (the lower level then stands its own full dwell and the all-clear is spoken) or annunciates again (a flicker absorbed, nothing re-spoken).
  - A new critical inside it is still announced at once; a new warning is spoken at once with the red kept committed (`newWarn`). A muted critical that never sounded, or one muted by policy (bench spare, off-panel Core), holds nothing, as before.
- *v1.187.1* — a policy stamp that takes precedence over a bounded mute clears `mutedBy` (the bench-spare stamp in `computeAlerts`, `applyRosterMute` in the monitor). Both used to overwrite `annunciate` and `muteReason` and leave `mutedBy` set. A sounded `vdiff-crit` muted by policy that also carried a knee mute therefore held the red and delayed the all-clear for as long as the knee mute lasted.
- **Sounded record across restarts**
  - `muteReason` stays diagnostic only; `mutedBy` names the mute in force. **v1.187.3 (log review) — the sounded record survives a restart** (`restoreSoundedCriticals`): `soundedCritFps` lived only in memory, so after a restart a sounded `vdiff-crit` muted again by its knee mute (the knee session survives an outage under `VDIFF_KNEE_GAP_CARRY_MS`), or absent between two readings, held nothing.
  - A warning standing at the first tick was adopted as a continuation of the heard red, it cleared, and the green was announced as a recovery (`isRestartRecovery`, next row): "All clear" with the critical's card open, then the klaxon when the mute lapsed.
- **What is written to file**
  - The record's cell-spread entries (`soundedCritPersists`) are written to `broadcast-last.json` (`soundedCrit`: fingerprint → last-present ms) whenever their set changes, and at most every `SOUNDED_CRIT_PERSIST_EVERY_MS` (1 min) while there are any. They are the `vdiff-crit-` entries, the only criticals that can hold after a restart.
  - The reason is that `mutedBy`, which holds a present critical, is stamped only on a `vdiff-crit`, and the absent hold applies only to `vdiff-crit-`.
  - Any other sounded critical stays in memory only: persisted, a standing critical whose fault code alternates rewrote the file on every flip (the absent code pruned, the present one recorded), and every minute while it stood.
- **Restoring the record**
  - The record is restored before the first tick: each cell-spread entry with a well-formed fingerprint and a finite last-present time at most `SOUNDED_CRIT_RESTORE_MAX_AGE_MS` old (= `VDIFF_KNEE_GAP_CARRY_MS`, 60 min: after a longer outage the knee mute starts a new session, and its critical is a new episode), stamped at the boot.
  - Nothing is observed during the outage, so it is not counted as absence: an absent cell-spread critical is held `SOUNDED_VDIFF_ABSENT_HOLD_MS` from the boot.
- **The boot stamp**
  - The boot stamp is for the hold only: the file keeps the entry's own last-present time, never later than the boot (a clock stepped back), until the critical is present again, muted or loud (`soundedCritRestoredAt`).
  - The 60-min bound therefore counts from when the critical was last present, however many restarts follow; written back at the first tick, the boot stamp renewed an absent critical at every restart, and restarts under 7 min apart kept it restorable for ever.
- **Sounded record and condition record:** It is restored whatever the condition record says, because only a red writes an entry and the record prunes itself, while the hold demotes the record's heard flag exactly when a sounded critical is muted.
- **Files before v1.187.3**
  - A status file written before v1.187.3 has no record; under a **committed** red on record (`conditionLevel` red, heard or not) the cell-spread criticals of the red announcement on record (`redReplayGate.state().activeFingerprints`, read at boot before the first green observed under a hold can clear it) are seeded instead.
  - Keyed on a heard red, the fallback seeded nothing when the upgrade restart landed inside such a hold, the heard flag demoted while the critical was muted; below a committed yellow (the red's criticals released) nothing is seeded. One boot line names what was restored.

**More on Restart continuation (`isRestartContinuation`):**

- **RED is never suppressed here** — this function sees only levels, and a level-only red≤red match would swallow a new critical behind a stale one.
- **Recovery, not continuation:** **v1.187.3 — a green that has stood its dwell on a settled alert set is a recovery, not a continuation** (`isRestartRecovery`). The first tick joins a green silently, so a green transition always follows a yellow or red committed since boot, and its clearing is news.
- **When the green is announced**
  - When a heard baseline exists (v1.195.0: or a resumed held de-escalation; the recovery decisions read `recoveryBaseline`) and the green has stood `CONDITION_CLEAR_DWELL_MS` **on a settled alert set**, the green goes on as an ordinary transition.
  - The dwell is measured from the later of `greenSinceMs` and the alert monitor's settled stamp (`BroadcastMonitorOpts.alertSetSettledSince`, wired in index.ts to `AlertMonitor.alertSetSettledSince`). A stamp that is absent, throwing or not a finite number means never settled. The all-clear speech gate, quiet hours and the storm gates still apply to that green.
  - The continuation baseline ends (`continuationBaseline`), so the green is announced once and a later warning inside the warm-up is spoken as new.
  - A heard yellow standing at a deploy was once adopted as a continuation, cleared, and its green was adopted in silence 3 minutes later, leaving the cleared warning as the last words.
- **When the set is settled**
  - **The settled stamp** (`alertSetTrusted`, stamped by the alert monitor at the publish of the first set of a run of trusted ones and cleared before the first publish of any pass whose set is not one): the store hydrated.
  - Every worker/NWS feed's value in the published set is a delivery computed on a hydrated store, judged on the value each read returned (`AlertFeedRead.warm`), not on `warm()`, which turns true when a fetch lands, before its alerts reach the set.
  - The live alarms computed at least `BOOT_RESET_ONSET_DEBOUNCE_MS` (3 min) after `firstPollSettledAt`.
  - And no in-memory onset clock withholding a fault the device reports now (`debouncedOnsetsPending`: an inverter error or an SHP2 source error inside its 3-minute window, both critical; an MPPT string error inside its window; a backup pool unknown for under 15 min, which withholds `reserve-alarm-blind`).
- **Onset clocks after a restart:** These clocks restart at zero in every process, so a fault that stood before the restart is absent after it for one window (3 min for the device error codes, as long as the green's dwell). Measured from the green alone, a green that began on that set could be spoken seconds before the critical re-published ("All clear", then the klaxon).
- **How long the green waits**
  - Until the green has stood its dwell on a settled set it is **held** like any de-escalation (logged once: `green has stood 180 s but is held, not adopted`).
  - If the restart question closes first (`restartQuestionOpen`, v1.187.4), the green is announced as a transition when a condition above green has been audible since the boot (`conditionAudibleSinceBootLevel`) or the set is settled at that moment. Otherwise it is adopted silently as a continuation.
  - The question is open until `LONGEST_RESTARTED_ONSET_MS` + `RESTARTED_ONSET_HOLD_MARGIN_MS` = 16 min after the boot, and at least the warm-up. On a set settled by then it stays open for one more `CONDITION_CLEAR_DWELL_MS`.
  - The decision waits while a broadcast is in flight or queued, a SIP outcome is pending, or a condition retry could still raise the level (`conditionRetryCouldRaise`).
- **A yellow or first-tick green**
  - A yellow at or below the baseline is still adopted as a continuation, except when a higher level has been audible since the boot and has since cleared (`higherAudible`, v1.187.4; not while that level is only held, `keepRed`).
  - A green first tick is still joined silently, unless the add-on stopped inside the held de-escalation of an audible level (v1.195.0, `restoredHeldDeescalation`, in the de-escalation dwell row): that hold is resumed, and its green is held as a restart question and announced as a recovery.
  - The continuation gate still reads `continuationBaseline` alone, null for the demoted record, so a warning standing below the cleared red is spoken, not filed as its continuation. `bootBaselineLevel` (status) stays the value read at boot.
- **Criticals sounded before the restart**
  - *v1.187.3 (log review)* — a cell-spread critical that sounded before the restart and is muted by its knee mute after it, or absent between two readings, holds the green as it does in one process. The sounded record is restored at boot (`soundedCriticalHeld` in the row above).
  - The green clock does not start, so no recovery is announced while the critical's card is open. A genuine clear gets its all-clear after the absent hold and the dwell.
  - A failed first NWS fetch keeps the storm-prep feed cold (`stormPrepAlerts`), so the set is not settled while its storm alerts are unknown.
- **A dwell ending after warm-up**
  - **(seam fix)** A green held inside the warm-up by such a sounded critical has its recovery decided even when its dwell ends after the warm-up. The mark for it is `deescalationHold.soundedHeldInWarmup`, set on each hold tick such a critical holds inside the warm-up.
  - The restored absent hold (7 min from the boot) plus the dwell (3 min) ended exactly as the 10-min warm-up did, so the green always took the late-green path, an ordinary transition. It was spoken with the set never settled, where the same restart without the record adopted it silently.
- **Patience from the due tick**
  - From its first due tick (`recoveryHoldSinceMs`) it is a recovery as soon as it has stood its dwell on a settled set, for at most one more `CONDITION_CLEAR_DWELL_MS`, the patience the warm-up path gives; then it is adopted silently as a continuation.
  - Decided on the due tick alone, a settled stamp reset by one transient onset 30 s before it silenced the all-clear.
  - This holds whenever the dwell ends, so a green after a long knee mute that began inside the warm-up is also adopted silently if the set has still not settled (a feed that has never delivered).
- **Who decides since v1.187.4**
  - Since v1.187.4 the restart question itself (open to boot + 16 min, 19 on a set settled by then) decides the absent-hold case above (the green due near boot + 10) **(v1.187.5)**.
  - The mark decides a green whose dwell ends after the question has closed: a restored critical held past boot + 6 min (9 on a set settled by then) and then gone, such as its knee mute back after the restart (bounded 20 min from the crossing before the restart).
  - Decided on the due tick alone, such a green would now be announced 30 s after a stamp reset, before it had stood its dwell on the settled set, and adopted in silence when the set settled 30 s after the due tick (a set settled at the decision is announced since v1.187.4).
- **Which criticals mark the hold**
  - A hold that ends (the level back up, or a commit) forgets the mark. **(seam review)** Only a critical of before the restart marks the hold: one restored or seeded at the boot and not released since (`bootSoundedFps`, read on a copy of the record).
  - A critical that first sounded after the boot, or a restored one released and back, is the house's own news, so its green is an ordinary transition, as is a green that any sounded critical first holds after the warm-up.
  - Marked by a cell-spread red heard after the restart, the green was decided on one tick and, on an unsettled set, adopted in silence, so the cleared critical stayed the last words.
- **A condition audible since boot**
  - A green still held for its recovery **(seam review)** when the restart question closes is announced as an ordinary transition, not adopted silently, when a condition above green has been made audible since the boot on any channel. The evidence is `conditionAudibleSinceBootLevel`, in memory only.
  - Since v1.187.4 a tone-only play after a failed spoken render, a delivery-unknown Music Assistant timeout and a confirmed SIP delivery all count. `lastConditionPlayedLevel` remains the storm gates' evidence. The last words in the house are then that condition, not the pre-restart level.

**More on Boot phantom-red hold (`holdBootRed`):**

- **A fresh yellow** in the window is held until it has stood `BOOT_YELLOW_CONFIRM_MS` (`holdBootYellow`, v1.173.1).
- **Log lines of a hold**
  - *v1.187.1* — each hold line names what it holds (`describeFingerprint` of the counted warnings or criticals), and a hold that ends below its level writes one line naming what it held.
  - When a held yellow falls to green, the line is `boot yellow dropped after N s — cleared inside the hold, not spoken (…)`, with every warning seen during the hold.
  - For a red it is `boot red dropped — the level fell to <level> inside its one-tick confirmation; not spoken (…)`. A rise from a held yellow to red is not a drop (red logs its own hold and transition).
  - A hold that is adopted (`adoptLevel`: spoken, or silenced by a gate with its own line) ends without a drop line.
- **Cleared or no longer counted**
  - *v1.187.10* — the drop line splits the held warnings against the alerts of the dropping tick (`bootYellowDropLine`): one no longer present is "cleared inside the hold". One still present is "still active but no longer counted toward the condition", named with why (its `muteReason`, `annunciate:false`, `audible:false`, or a new severity).
  - An off-panel Core's standing imbalance, muted only once its roster streak rebuilds a few ticks after each restart, had been logged as cleared.

**More on Red replay gate (`redReplayGate`, v1.64.0):**

- **When it suppresses**
  - Suppresses a red re-announce **only when all of these hold**: inside the warm-up window. The last verified broadcast of any level was itself a red (so this is **not an escalation** — same `LEVEL_RANK` ladder as the storm gate).
  - The critical that would be **spoken now** has the same **fingerprint** (`id` + `title` + `fault` code, ★ never the bare id — `dpu-err-<sn>` spans every `sysErrCode`) as the one that **was spoken** then, or as one named earlier in that red (`spokenFingerprints`, v1.230.0).
  - No unrecognised critical is active alongside it. And the announcement is not older than `BROADCAST_RED_REPLAY_MIN_GAP_MS` — **default `Infinity` since v1.78.0** ("announced since this fault began"): an unchanged, verifiably announced fault never replays at boot.
- **Timed reminder, other faults:** Setting the env var restores the v1.64.0 timed reminder. A changed fault, a new fault or an escalation announces immediately at any age.
- **When the evidence is gone**
  - Reaching **green** destroys the evidence (all-clear ⇒ the next red is a new event). That is a green committed by `adoptLevel`, and since v1.187.0 a green first **observed** under a held de-escalation, before the dwell commits it. The evidence is read only at boot.
  - A restart inside the dwell (the boot green is joined silently and never wipes) otherwise muted the same critical re-raising in the warm-up. Missing/corrupt/future-dated/legacy-shape state ⇒ announce. Level adopted on suppression (no retry).

**More on All-clear-vs-critical:**

- **Owed behind a shelved critical:** **Behind a shelved critical the all-clear is owed, not dropped** (v1.197.0, `oweShelvedAllClear`, `shelvedAllClearStep`); behind the gate's others, which are audible on their own paths, it is dropped. It becomes owed where the gate holds back a green under a committed green with a shelved critical among those that gate it (`shelvedCriticalStands`): the tick's own green, a storm-gated green's re-present, or the all-clear's spoken retry or deferred retry.
- **When the owed all-clear ends**
  - It is said (quiet hours and the storm gates apply, as to any green) once no shelved critical stands and the gate has been open `CONDITION_CLEAR_DWELL_MS` (3 min; a held critical back for one publish restarts it).
  - Dropped if the gate is then held only by a critical it always drops for (the reserve floor, the held telemetry-blind alarm), by quiet hours or with broadcasts disabled. Cancelled by any commit (a red at the window's end owes an all-clear of its own).
- **Owed all-clear across a restart:** It is written with the condition record (`shelvedAllClearOwedAt`) and resumed after a restart within `SHELVED_ALLCLEAR_RESTORE_MAX_AGE_MS` (= `MAINT_MAX_MS`, 4 h) of when it became owed, on a committed green (`restoredShelvedAllClear`) and only on a settled alert set, the open clock measured from the later of the gate's opening and the settled stamp.
- **While a pool is unread**
  - **Nor is it said while a pool is not being read** (v1.224.0): no reading for `ALL_CLEAR_POOL_READ_MS` (5 min; `SnapshotStore.poolsUnread`, by `DeviceSnapshot.poolRead`; a stamp further ahead of a clock that was set back is none), or older answers from the cloud (v1.225.0, `DeviceSnapshot.shownBodySinceMs`).
  - The green commits as before, so a critical that follows is new and is announced; its words are owed, at the same four places and by the same step, until every pool is being read.
  - Not owed where the quiet hours drop the green, and not held back where the alarm that tells of the pool has its priority switched off (`unreadPoolsUntold`). `test/allClearPoolUnread.test.ts` plays such nights.
- **Error codes not read again**
  - **Nor over an error code nobody has read as gone** (v1.225.0).
  - An inverter or energy-source error stands half an hour on a code its device no longer says, and then ends; a Core's ends at once where the Core goes offline (for the voice 5 minutes later, section 2.1) or out of its slot in fault.
  - The green that follows is adopted silently (the alarms counted since the last green whose code `SnapshotStore.errCodeLast` has as unread or as in error, where no maintenance window holds the alarm), and its all-clear is dropped, not owed: a Core taken out of its slot is not read again.
- **Codes behind a maintenance window:** Behind an alarm that a window holds it is owed, as above, whatever the code reads; when that one is due it is dropped where an alarm the window held has ended without its code read as 0 (`heldFaults`, kept as long as an all-clear is held back). Where the code is read as 0 the all-clear is said, and so is that of the next condition.
- **Criticals out of sight**
  - **Nor over a critical that only went out of sight** (v1.231.0). Since v1.230.0 a Core that is offline in the cloud is an advisory, so nothing else keeps the level up when a critical read from that Core (its cells, packs or temperatures) leaves the alerts with it.
  - For the voice it stands 5 minutes more (section 2.1); then the green is adopted silently and its all-clear dropped, not owed: for the criticals counted since the last green, and for those a window held while an all-clear was owed (`spokenFor`, `lostFromSight`).
- **Core read again, or restart:** Where the Core is read again in just that moment, the decision waits for the next look, at most half a minute (`lostReadAgain`). These criticals go on record with the condition (`criticalsOpen`), and the next start takes them up as out of sight, until they are published or their Core is read (`takeUpCriticals`). The codes of before a restart are not known after it (`test/errCodeUnread.test.ts`, `test/voiceNews.test.ts`, `test/maintenanceOwedAllClear.test.ts`).

Only after all guards pass does `tick()` set `tickInFlight`, build the message
(`messageFor` / `messageEsFor`), and call `runBroadcast`.

#### 2.3 Storm gates (`runBroadcastInner`)

Two suppression gates prevent an alarm storm from wedging Music Assistant (the
Jun 12 event fired 5 broadcasts in 50 min from 3 sources and drove MA into HTTP
500s). Both are **bypassed by a genuine escalation** (a level higher than the
last thing that *actually played*) and by test/preview:

- **`SAME_MESSAGE_GAP_MS = 10 min`** — an identical spoken message within the window is suppressed (tier-boundary flapping repeats the exact text).
- **`SAME_LEVEL_GAP_MS = 2 min`** — any same-or-lower level within the window is suppressed (at most one non-escalating voice alarm per gap).

The identical-message gate keys off `lastPlayedAt`/`lastPlayedLevel`/`lastPlayedMessage`.
Since v1.186.0 the same-level gap keys off `lastConditionPlayedAt`/`lastConditionPlayedLevel`,
armed only by a **condition** delivery: a dedicated SoC/runway/notice announcement arms the
identical-message gate only, and a test arms neither. Both are set **only on error-free playback** (a
timed-out call counts), so a failed or too fast dispatch never blocks its own retry. A dedicated
`consentNotice` (the supervised night-charge arm/cancel, v1.122.0) bypasses both gates. `stormSuppressedCount` is surfaced in `/api/broadcast/status`.

**What the identical-message gate compares for `reserve-alarm-blind` (v1.220.3).** The gate compares whole messages.

- **Spoken age and v1.220.2**
  - From 90 minutes into an outage the alarm's age is spoken in hours (90 to 149 minutes are "2 hours"), so its words
    stand for an hour unless a figure in them changes. v1.220.2's words carried the Cores' mean.
  - The case is a second red that fell due within ten minutes of this alarm's announcement while this alarm was the one
    `pickPrimaryAlert` named. That means another critical arriving behind it, or this alarm turning critical again after
    the grid had been back for a few minutes.
  - The red was then spoken again, in this alarm's words, if the mean had moved a point, and refused as identical if it
    had not.
- **The kept percent:** The spoken form carries the panel's kept percent instead, which stands through an outage. With
  the Cores reporting, that repeat is refused while the kept figure stands. With no Core reporting, where v1.220.2's
  words ("fully dark") never changed, it is spoken when the kept figure or what is said of it has changed (a first new
  body after repeated ones). `ladderPanelOutage.test.ts` holds both sets of words; the gate is unchanged.
- **The Cores' mean**
  - Where the ladder reads the pool's Cores, or holds a last mean of them below the kept figure (v1.221.0), the spoken
    form carries that mean as a whole percent: the words change when it moves a point, as v1.220.2's did, and when the
    ladder turns from reading the Cores to holding their last mean.
  - A last mean at or above the kept figure is not spoken of, and the words are those of a kept figure.
- **No percent, another critical:** With no percent held (v1.222.0) the words carry the mean of the Cores listed online,
  or say that the ladder is dark, which does not change. Since v1.230.0 a second red for another critical names that one
  (`criticalNewsFirst`), not this alarm again.

**Repeat-warning gate** (`sameWarningRepeat`, `SAME_WARNING_REPEAT_GAP_MS` = 30 min, v1.187.0). A
warning's spoken detail carries its live reading, so the identical-message gate never matches a
repeat of the same alert.

- **What is compared:** Before a condition yellow is spoken, its identity is compared with the last
  condition yellow that reached the speakers (`lastVoicedWarning`). The identity is the fingerprint
  of the alert `pickPrimaryAlert` names aloud (from the counted alerts, `conditionNamePool`,
  v1.187.11), the rung, and the counted `warningFingerprints`. The last yellow is recorded only
  when its dispatch returned `ok` (v1.187.11: a deferred condition retry's yellow and the v1.45.0
  spoken retry's too).
- **When it suppresses or forgets:** The yellow is suppressed only when the named alert and rung
  match, every warning counted now was counted then, and it is inside the window. The memory is
  dropped the moment any condition green or red passes the storm gates on its way to the speakers,
  so a warning returning after a **spoken** all-clear is always spoken again.

**Storm-gated condition re-present** (`deferredCondition`, v1.187.0).

- **What is re-presented**
  - A condition transition refused by the same-level gap is re-presented **once**, at
    `lastConditionPlayedAt + SAME_LEVEL_GAP_MS`, in two cases. One is a **de-escalation** (a green, or
    a yellow after a red — a level below `lastConditionPlayedLevel`).
  - The other is a **same-level transition that carried something new** (`fresh`: the counted
    identities at that level not counted at the previous commit — a new warning inside a held
    yellow→green, a different critical while red).
- **Gates it must pass:** It passes the tick's own gates: the condition must still be that level, at
  least one of a same-level deferral's `fresh` identities must still be counted, broadcasts enabled,
  the all-clear speech gate clear (green), minimum severity met (yellow), and outside quiet hours (a
  red breaks through only when `criticalBreakThrough` is set, as the tick's own red).
- **When the level moves on**
  - A **higher** level drops it (that transition announces itself); a **lower** level does not: the
    deferral waits while the lower level stands its dwell, is superseded when that level commits, and
    is re-presented if the condition returns to the deferred level first (a flicker the dwell absorbs
    would otherwise leave a warning nobody heard unspoken).
  - Any newer commit (`adoptLevel`) supersedes it; the re-present never arms another, and it passes
    the identical-message and repeat-warning gates like any condition broadcast.
- **Before v1.187.0** the refusal was final (the tick had already committed the
  level), so the last words spoken could be a critical that had cleared.

**Suppressions are not broadcasts** (`isStormSuppression`, v1.187.0). A storm-gate refusal
renders and dispatches nothing. It is recorded in `lastSuppressedAt` / `lastSuppressedLevel`
/ `lastSuppressedKind` / `lastSuppressedReason` (persisted in `broadcast-last.json`) and no
longer overwrites `lastBroadcastAt` / `lastLevel` / `lastOutcome` / `lastErrors`, which keep
describing the last broadcast that was attempted.

#### 2.4 Single-flight serialization

Every broadcast that goes through `runBroadcast` (tick, `announce()`, `test()`, deferred and
spoken retries), and the boot terminator pre-warm, is serialized through one promise chain
(`broadcastChain`). The `preview()` speakers target is not: it calls `playAnnounce` and
`playSipAnnounce` directly, so a speaker preview can overlap a real announcement. A second request
waits for the first playback to finish rather than overlapping `play_announcement`
calls (which wedged MA into 500s).

#### 2.5 Deferred retry

`scheduleBroadcastRetry` provides a single-slot deferred retry with delays
`RETRY_DELAYS_MS = [30 s, 90 s, 180 s]` for broadcasts that could not be
*verified* (all targets unavailable, MA call failure, or a suspiciously fast
completion). A retry:

- re-checks `cfg.enabled` (an operator who disabled broadcasts must not hear an armed retry);
- skips the SIP cordless while the last SIP dispatch delivered (`lastSipDispatchOk`, v1.32.0) — it already took the audio, so it isn't replayed at +30/+90/+180 s — and, for a condition retry, only while the retry names the alert that dispatch named (v1.187.11);
- resets `retryAttempt` to 0 on a verified, error-free delivery of a real broadcast (v1.186.0: a test never resets the budget);
- replays the words it was armed with — a dedicated retry unless its caller's own test says they no longer hold (`announce`'s `opts.replayStale`, v1.213.1; only the night-charge notice has one); a condition retry while the alert they name is the one the condition names when it runs (v1.187.11 — see below).

**v1.159.0 — the budget now COUNTS.**

- **The endless first retry:** The timer callback used to clear `retryLevel` before
  re-running the broadcast, and `scheduleBroadcastRetry` only sees a pending slot while that
  is set — so every failure started a fresh budget and the ladder logged `1/3` forever. On
  2026-09-15, with `music_assistant.play_announcement` returning HTTP 500 for ten minutes,
  the log shows `deferred retry 1/3` at 20:47:12, 20:50:16 and 20:53:20 for ONE condition.
- **How the slot is released:** The slot now survives the fire (so the ladder is 1 → 2 → 3 →
  give up) and is released by `releaseRetrySlotIfIdle()` whenever a broadcast ends with no
  retry armed, so a stale level cannot make later milder deferrals "keep-pending" against a
  retry that no longer exists.
- **Why it matters:** (A milder CONDITION deferral kept against a live retry is re-presented
  once that retry is done: v1.195.0, below.) This matters beyond the noise: the single-flight
  note below records that overlapping `play_announcement` calls are what wedge MA into those
  500s, so an uncountable retry can sustain the failure it is retrying. Harness:
  `scripts/mutate-broadcast-retry.mjs`.

**v1.160.0 — the slot is released on every exit.** v1.159.0 released it only at the
completion tail, but the broadcast routine returns early in six places before it can arm
anything: not supervised, no MA targets, the two storm gates, and the two render failures.

- **The phantom slot**
  - A fired retry that met one of those — most plausibly the **same-level storm gate**, since
    a retry replays the same rung ~30 s later, which is exactly what `SAME_LEVEL_GAP_MS`
    absorbs — left the slot held with **no timer armed**.
  - That phantom slot is worse than the defect it came from: every later milder deferral logs
    "keeping the pending `<level>` retry" against a retry that does not exist, and the next
    same-level failure can reach "giving up after 3" having made zero attempts.
- **The wrapper**
  - `runBroadcastInner` is now a wrapper that calls the gated routine inside `try { … }
    finally { releaseRetrySlotIfIdle(); }`, so every exit — including a throw — releases an
    idle slot.
  - The call is idempotent (a no-op while a timer is armed) and `scheduleBroadcastRetry` runs *inside*
    the routine, so a retry this broadcast armed is always already armed when the release
    runs. Releasing on the way **in** would be the v1.159.0 defect restored, and is pinned
    against.

**v1.187.4 — a condition retry is replayed only within its condition episode.**

- **The retry's episode:** A condition retry (`kind === 'condition'`) is the tick's commit spoken
  late. It carries the condition episode it was requested in (`conditionEpisode`, advanced by every
  commit that changes the level) and runs only while that episode is current
  (`conditionRetryStale`). This is checked when the retry reaches the head of the single-flight
  chain. Otherwise the retry is dropped with a log line (the slot released by the `finally`).
- **Stale, kept-red and dedicated retries:** A stale pending condition retry does not count as
  pending for `retrySlotDecision`, so a newer deferral — a green after a red — supersedes it. A
  warning spoken while the committed level stays red (`keepRed`) is in the red's episode and is
  retried. Dedicated retries (SoC ladder, runway, notices) are unchanged.

**v1.187.5 — inside an episode the newest announcement wins.** Every broadcast takes a generation when it runs
(`attemptGeneration`).

- **Generations in the log:** A deferred retry keeps its announcement's (`retryOf`). **v1.187.10** — every outcome line
  ends with the kind and that generation (`outcomeTag`: `… → ok in 58918ms (…) [dedicated #7]`, `[condition #N]`, `[test #N]`),
  appended so a `broadcast: <level> → ok in` prefix still matches. The night-charge notice (a dedicated yellow) had
  logged exactly as a condition yellow, and a retry could be matched to its announcement only by timing.
- **Which announcement wins**
  - Per level, `conditionNewestGeneration` records the newest condition announcement that armed the slot or reached the
    speakers, and a condition retry superseded by a newer one at its level or above is dropped when it runs
    (`conditionRetrySuperseded`, after the episode check).
  - Only a higher generation outranks the pending retry (a retry's re-arm keeps its budget), and only a delivery at
    least as new as the pending retry cancels it. A lower announcement never supersedes a higher retry; dedicated
    retries neither supersede nor are superseded.
- **Known limit until v1.187.11**
  - Those checks compare announcements, not alerts. In v1.187.5 a retry that passed them replayed its armed words, so a
    red naming A that cleared while C kept the red could still speak A at its retry.
  - A retry already queued ahead of C's announcement when A cleared could speak A while C waited out the same-level gap
    (known limit until v1.187.11, below). A retry that runs inside the same-level gap is refused like any broadcast and
    is not re-armed (v1.187.11: it is re-presented once).

**A condition deferral kept behind a higher retry is re-presented** (v1.195.0).

**What was lost before:** The slot holds one retry and a lower deferral never takes a higher retry's
place (`retrySlotDecision`: keep-pending), but nothing remembered it, and its transition was already
committed: a warning under a held critical, or a warning or an all-clear behind a dedicated battery or
runway alarm's retry, was never spoken while it stood.

The same loss came in the other order, a condition retry armed and then a dedicated alarm at its level
or above (or an older condition retry re-arming above it) taking the slot (`clearTimeout`).

**What is recorded now:** Both orders now record it (`keptDeferral`, with its episode and the alert its
words named). `keepDeferral` keeps one at a time, the newest unless the one kept in the current episode
is more severe. A dedicated deferral and a stale or outranked retry are not kept.

**The log line:** The keep-pending or superseding line ends `; the <level> is re-presented once that
retry is done, if the condition has not moved` (or
`; the more severe <level> kept before it is re-presented instead`).

**When it is taken up:** The tick takes it once the slot is free, nothing is in the chain
(`retryTimer`, `retryLevel`, `realAudibleInFlight`: a fired retry still queued plays first) and no
re-present is waiting (`keptDeferralRepresent`).

- It is dropped if the condition has been committed at another level since.
- Otherwise it is the one `deferredCondition` re-present (a re-present is never re-armed). It is due at
  once or, when the last condition played is not below it, when the same-level gap since that play
  expires.

**When it is spoken:** Below the level last played the level is the news (`fresh` null); otherwise it
is spoken only while the alert it named is counted. The tick's re-present gates apply; a warning under
a kept red does not end the red's hold; disabling broadcasts drops it with the retry.

**v1.187.11 — a condition retry says what the identity of its alert decides when it runs.** Every condition announcement
carries the fingerprint of the alert its words name (`conditionNamedFingerprint`: `pickPrimaryAlert` over the array the
words are built from); a retry keeps it, and so does its re-arm.

- **Where the names come from**
  - Every naming site names from the alerts the condition COUNTS (`conditionNamePool`, the `counted` array
    `conditionFromAlerts` returns): the tick's words (`messageFor`), its red replay fingerprint, the repeat-warning
    gate's identity and a retry's words.
  - `pickPrimaryAlert` excluded only non-annunciating and `audible:false` alerts, so an id the count drops could be
    named in place of the alert that raised the level when it ranked first.
  - Such ids are a backup-SoC band, the runway projection, a device telemetry gap, a stale-telemetry or message-rate
    warning, the soiling and idle-pool notices. Those titles carry the live reading, so the named identity moved with
    it.
- **Same or different alert**
  - At the head of the chain, after the episode and newest checks, `conditionRetryWords` reads the tick's chain as it
    stands (`speakableAlerts` over the store) and decides.
  - The condition at the retry's level naming the SAME alert → the armed words, rendered already (a reading that moved,
    101 → 104 mV, is not a different alarm), with the cordless skipped as armed.
  - A DIFFERENT alert → the words and the rung (tone) as the tick would build them now, from one array, with the
    cordless dispatched again.
- **Another level, or green**
  - The condition not at the retry's level → the armed words. Below it, that is a de-escalation standing its dwell or a
    sounded critical held by its mute, fail-loud; above it, that transition is in hand.
  - The retry is dropped instead when the armed alert is still raised but `speakableAlerts` now drops it (a silenced
    priority, `audible:false`, a cell-imbalance warning inside its speak hold).
  - It is also dropped when that alert is a policy mute (`annunciate:false` with no bounded mute behind it; a critical
    held by one, `mutedBy`, replays). A green retry → dropped while `allClearSpeechBlocked` or a pool is unread
    (v1.224.0), whatever the level observed.
- **Identity gates**
  - New words then pass the identity gates the tick applies to the alert it names (`sameWarningRepeat`, the red replay
    gate).
  - A retry yields — is dropped — when a new announcement naming that alert is waiting behind it in the chain
    (`queuedConditionNames`, counted in at the request and out at the run).
  - Spoken by both, the alert was told twice, since its reading could move in between (the identical-message gate does
    not see it). The same-level gap then refused and re-presented it. A failure to read the condition replays the armed
    words and logs it (`conditionRetryAtRun`).
  - A yellow retry that reached the speakers is what the repeat-warning gate remembers (`lastVoicedWarning`, with the
    warnings counted as it played), as the tick's own yellow is.
- **A failed spoken render**
  - A failed spoken render of a condition retry now earns the one spoken retry (`noteSpokenRenderFailure`). It does not
    where one already pending would speak and this one would not, or is not for a more serious level. A dedicated one
    replays its own words whatever the level.
  - A condition one speaks only if the condition is then at its level, judged by the level observed when the retry ran.
    That spoken retry's tone is the tick's current rung, as its words are.
  - It is never an "All clear" while `allClearSpeechBlocked` or a pool is unread (v1.224.0), and its yellow is recorded
    by the repeat-warning gate.
- **A refusal by the same-level gap** earns one re-present when the gap expires
  (`refusedRetryRepresent` into `deferredCondition`; only that refusal, never over a re-present already waiting). A
  re-present below the committed level (a warning under a kept red) waits while the observed level is the committed one,
  and does not end the red's held de-escalation.
- **Dedicated retries and residual:** Dedicated retries are unchanged. Residual: a cordless dispatch that timed out is
  re-fired only by a retry that runs; a condition retry dropped when it runs (a speech gate, the repeat-warning check,
  the restart replay check, or giving way to a waiting announcement) neither re-fires the cordless nor gives the restart
  decision its evidence. Harness: `scripts/mutate-v1187-5.mjs` (W-i to W-xlix).

#### 2.6 Engineering history (moved)

The per-release notes that stood here are frozen, unedited, in [engineering-release-log-1.md](../history/engineering-release-log-1.md)
and [engineering-release-log-2.md](../history/engineering-release-log-2.md); what each release changed is in the [CHANGELOG](../../ecoflow_panel/CHANGELOG.md).

#### 2.7 After the first announcement (`criticalAck.ts`, `newAlarms.ts`, `standingAlarms.ts`, v1.230.0)

The tick above announces an alarm once, when it comes. What is said of it later is the work of one timer of its own (`startStandingAlarms`, every 30 s), which speaks through `announce` (quiet hours, gates and targets as for the charge ladder) and pushes through the notify channel. It says and pushes nothing in the first 5 minutes after a start.

- **Acknowledging.** Every critical, and every warning that is a fault in the equipment (next item), that stands and annunciates is in the snapshot's `criticals`, and the page shows it at the top of every tab with an **Acknowledge** button (`POST /api/criticals/ack`).
  - **What the record holds:** The record is one a fault: the alert's id and its `fault` code. It survives a restart (`critical-ack.json`) and up to 30 minutes in which the fault is out of the published set (a panel that drops off the cloud for some seconds takes its alarms with it); after that, or with another code, it is a new fault and nobody has acknowledged it.
  - **Start of the fault:** Its start is the alert's noted one (for a changed code, the time of the change), kept with the record. v1.230.0 noted its own start for an error code that stood before it. A slot's is put right once (v1.230.1, `dated`), to the first recorded reading of that code with no other one since, where that is earlier (`recorder.runSince`, up to 30 days back).
  - **Warning and critical in turn:** A fault can be a warning and a critical in turn (v1.231.0, `standsAs`). A critical that was none for more than 30 minutes, or never one, is a new one: it stands since it became one, is repeated from an hour later, and needs an acknowledgement of its own, which holds for the warning too.
  - **What an acknowledgement ends:** An acknowledgement that cannot be saved is refused (500). It ends the reminders below and nothing else: the alert, its card, the level and every count stay.
- **Reminders of a fault in the equipment** (`isEquipmentFault`): a critical about a physical part, and five warnings, which keep their level.
  - **Which alarms:** The criticals, by id, are `shp2-src-err-`, `dpu-err-`, `shp2-pool-out`, `vdiff-crit-`, `cell-ovp-`, `soh-crit-` and any critical temperature. The warnings are `shp2-src-hw-`, `shp2-pool-out` (v1.231.0: one Core of three out of the pool is a warning, a critical once the grid is gone or half the pool is out), `dpu-pvh-err-`, `dpu-pvl-err-` and `pack-defective-`. Battery level, reserve, weather, feeds and the host have alarms of their own and are not repeated.
  - **Cores offline in the cloud:** Those read from a Core itself (all but `shp2-…` and `temp-slot-…`) cannot be judged while that Core is offline in the cloud: they leave the page, are not repeated, and come back as new faults after more than 30 minutes.
  - **When it is repeated**
    - While nobody has acknowledged it, it is spoken and pushed again one hour after it was first seen (if that is between 7 AM and 10 PM) and then at 9 AM and 6 PM on the site clock, with how long it has stood.
    - Each is made once on the speakers and once on the phone (a warning, where that channel takes warnings); one that failed is tried again every 3 minutes, for at most 3 hours.
  - **Alert Settings and the card:** An alarm whose priority is switched off in Alert Settings is not repeated, and without a notify channel nothing counts as pushed (v1.231.0). The phone notification and the card are one, replaced by the next; the card is taken down once no such fault is left unacknowledged.
- **The words of an error code** (`errorCodeSpoken`, v1.230.1): "The battery unit in slot N reports error code C." A fault that the EcoFlow app names is said by that name and with the number the app shows for it, which is not the panel's: 63 is "an internal software communication error, code 1063 in the EcoFlow app". The pairs are entries of a table (`APP_FAULTS`), not a sum.
- **A new alarm is said once, in its own words.** The tick speaks where the level changes, and for a new critical, and it names one alarm.
  - **Which alarms are said**
    - Each other critical and warning the condition counts (`BroadcastMonitorOpts.onCounted`) is announced once, in the words the tick would use, when it has stood for 3 minutes (a warning 5, one about the host 10) and the tick has not named it aloud (`namedAloudAt`).
    - Not news: a warning older than a day, an alarm that began before the last start and is not remembered as still to be said, and one already said that was gone for less than 6 hours.
  - **New alarms in quiet hours:** It waits for the end of the quiet hours, a warning also until 7 AM; with `CRITICAL_BREAKS_QUIET_HOURS` a critical does not wait, and a warning still does, whatever its priority (`quietHeld`, v1.231.0).
  - **Order, memory, minimum severity:** A critical goes before a warning; the next one follows a minute after a critical and 3 minutes after a warning. What has been said is remembered over a restart (`said-alarms.json`). With `BROADCAST_MIN_SEVERITY` at `critical` no warning is said.

---

### 3. The audible dispatch: MA + SIP (`broadcast.ts`)

#### 3.1 Per-target volume pin (v1.24.0)

Before the MA announcement, `playAnnounce(url)` pins each target's **standing
volume** to `announceVolumeLevel(cfg.announceVolume)` (0..1), derived from the
same `announceVolume` (0..100) that is sent as `announce_volume`. This exists
because RAOP/AirPlay speakers (ecobees especially) handle MA's
set→play→restore `announce_volume` unreliably and fall back to a standing
volume that can silently drift low (~0.2 after re-provisioning).

**v1.24.0 audit fix — per-target, not batched:** the volume_set is issued **one call per target in
parallel** (`Promise.all(cfg.targets.map(...))`), not as one batched `entity_id` list.

- **Why not one batch:** HA resolves a batched list before executing, so a single
  VOLUME_SET-incapable target (on the reference plant the cordless lacks the feature bit; the two
  ecobees have it) would make the whole call raise `ServiceNotSupported` and pin *nobody*.
  Per-target isolates the incapable one so capable speakers are always pinned.
- **Pin failures and escape hatch:** It is best-effort — a failure is logged and never blocks the
  announcement; after any success there is a 300 ms pause to let RAOP apply before the stream.
  Skipped entirely when `announceVolume` is `null` (`'standing'`/`'off'` escape hatch).

The MA call itself:

```js
music_assistant.play_announcement({
  entity_id: cfg.targets,          // all MA targets in one call
  url,                             // http://<audioBase>/audio-render/<sha1>.wav
  use_pre_announce: cfg.usePreAnnounce,
  announce_volume: cfg.announceVolume,   // omitted entirely when null
})
```

Retried up to `cfg.announceRetries` times (1.5 s apart) on a definite call failure (an HTTP error or a refused connection). A timeout is delivery UNKNOWN (v1.118.1, §12i): it is retried neither in-call nor by the deferred ladder, and the play reports `ok` but not `verified`. The call's timeout is sized to the clip (`announceTimeoutMs`: play time at 44 100 B/s + 45 s, floor 75 s, ceiling 10 min; body timeout = that + 45 s).

#### 3.2 SIP side-channel (v1.25.0)

`playSipAnnounce(url)` delivers the **same rendered WAV** to `cfg.sipTargets`
via `media_player.play_media` with `announce: true`, `media_content_type:
'music'`. Key properties:

- Dispatched **BEFORE the MA pre-flight** and **fire-and-forget** — so the cordless is a genuine *alternate* channel that still speaks even when the MA pre-flight defers because the ecobees are mid-restart / unavailable.
- **No volume pre-pin** — the cordless has no volume feature (a `volume_set` on it 500s).
- Fire-and-forget so the ~3–5 s play_media → switchboard render+originate round-trip never delays the (already 17–34 s) MA announcement.
- Skipped on deferred MA retries (`skipSip`) so the identical alarm isn't replayed on the cordless — only when the first dispatch is **confirmed**.
  - **What counts as confirmed:** Confirmed means that it resolved with a target reached, or (v1.48.3) it timed out and a target read `playing` / `on` 8 s later (`SIP_TIMEOUT_PROBE_DELAY_MS`). `BroadcastMonitorOpts.sipTimeoutProbeDelayMs` is a test seam, its default pinned through the real monitor and by `mutate-v1187-4.mjs` S-i..S-iii.
  - **The Switchboard entity**
    - *v1.187.10 — the limit of that probe:* it can confirm only a target that reports playback. The Switchboard announce entity writes no state during an announce call (HA history reads `idle` through every announcement), so on it a timed-out dispatch is delivery **unknown**.
    - The line says so and names what each target read (`sipProbeUnknownLine`). The dispatch is not counted as heard (`noteConditionAudible`) or as delivered, and a deferred retry re-fires the cordless (Switchboard drops an identical clip still in flight or just heard).
  - **The restart decisions** (§10.2) wait while a condition retry armed on its timer could still make a level above the one decided audible (`conditionRetryCouldRaise`), as they wait for a broadcast in flight. Residual: when every re-fire also times out, the red is never counted as audible and its green can be adopted silently when the restart question closes; evidence of a placed call has to come from Switchboard itself.
- A target listed in **both** `BROADCAST_TARGETS` and `BROADCAST_SIP_TARGETS` is dropped from the SIP list at load — MA wins.
- **At least one MA target is required.** A SIP-only configuration is treated as "no targets" (`cfg.targets.length === 0` → `no targets configured`), because the whole outcome/retry/health machinery keys on `cfg.targets` and SIP dispatch is unverifiable.

#### 3.3 MA pre-flight & verification

After the SIP dispatch, before the MA call:

- **Pre-flight:** `getEntityState` each MA target; require `≥1` registered and not `'unavailable'`. During HA/MA restart windows entities briefly deregister and HA *accepts* `play_announcement` then silently drops it (3 confirmed swallowed broadcasts, each "ok" in 20–34 ms). If `usable === 0`, defer + retry, mark `lastOutcome = 'failure'`, and force a health probe (it counts toward the debounce run but does not restart or shorten its span, §13).
- **Post-call verification:** a real MA announcement blocks until playback completes (17–34 s).
  - **Too fast for playback:** If the call returns `ok` in **< 2000 ms**, it is treated as unverified (`unverified: completed in <n>ms — too fast for real playback`) and a retry is scheduled — a success no one heard is not reported as success.
  - **Which time is measured:** Since v1.213.0 the time is the successful `play_announcement` call's own (`playAnnounce`'s `callMs`). Before, it ran from the start of the attempt, so a fresh render (about 7 s for a new text), the preflight and the volume pin counted toward it, and a play answered at once after them read as heard.

Outcome (`'success'` / `'partial'` / `'failure'`), errors, level, spoken message, and last render diagnostics are
persisted to `broadcast-last.json` (next to the SQLite DB) so "what played last and did it work" survives the very
restarts that most need auditing.

- **The condition record:** The same file carries the condition record the next boot's baseline is read from
  (`conditionLevel` / `conditionSpoken` / `conditionAt`, v1.186.0) and, while a de-escalation of an audible level is
  held, that hold (`conditionHeldFrom` / `conditionHeldAt`, v1.195.0, the de-escalation dwell row of the tick's guards),
  so a restart inside the hold still owes the all-clear.
- **An owed all-clear:** And, while an all-clear a shelved critical or an unread pool held back is owed, when it became
  owed (`shelvedAllClearOwedAt`, v1.197.0, the all-clear-vs-critical row), so a restart inside a maintenance window
  keeps it.

A second sidecar, `broadcast-red-replay.json`, records `{lastRedAnnouncedAtMs, voicedFingerprint, spokenFingerprints,
activeFingerprints, lastPlayedLevel}` on every **verified-successful RED** condition broadcast — the evidence the
v1.64.0 red replay gate (§2.2) needs to tell *the same standing fault* from *a new emergency* after a restart.

- **When this sidecar is written:** It is written only on a verified delivery (`ok`, and no timed-out call), on the
  same reasoning as the storm gates: a dispatch nobody heard must not buy silence. No other red path writes it
  (deferred retry, spoken retry, and the dedicated SoC/runway announcers all leave it alone) — not recording costs at
  most one extra klaxon, which is the safe direction.

★ `spokenFingerprints` (v1.230.0) lists every critical named since the last all-clear that still stands:
any of them counts as the one voiced below. `voicedFingerprint` is the fingerprint of the **one** alert that was actually
said aloud — `ttsService.pickPrimaryAlert`'s choice, since `buildAlertMessage`
voices exactly one. `activeFingerprints` is context only: it can force an extra
announcement when something unrecognised appears, never justify one fewer, because
a counted critical is not necessarily a *spoken* one. A verified **yellow** demotes
`lastPlayedLevel` (making the next red an escalation); a **green** condition
tombstones the whole file.

---

### 4. Announcement rendering (`audioRenderer.ts`)

#### 4.1 Layout

`renderAnnouncement(opts)` assembles one WAV, per repeated/language block:

```
[lead-in silence][chime][chime gap][TTS pass] ... [terminator]
```

Multiple blocks are joined with `repeatGapMs` of silence. The full ordering is
built by the pure, unit-tested `assembleAnnouncementParts(silence, blocks, gap,
tails, endGap)`. Silence buffers are frame-aligned zero-filled PCM
(`makeSilencePcm`).

Timing knobs (all resolved once and folded into the cache key):

| Knob | Default | Meaning |
|------|---------|---------|
| `leadSilenceMs` | 1000 ms (add-on option default; 1500 ms only when `BROADCAST_LEAD_SILENCE_MS` is unset) | Digital silence before the first chime so AirPlay/multi-room speakers sync up (prevents clipped chime starts + slow devices missing short clips). 0 disables. |
| `chimeGapMs` | 1000 ms | Silence after the chime group, before the spoken message (chime decays first). |
| `announceRepeat` (`cfg.repeat`) | 2 | Whole (chime+message) block repeats so a missed first pass gets a second. Clamped 1..3. **Ignored when bilingual** (the two languages ARE the redundancy). |
| `repeatGapMs` | 1500 ms | Silence between repeated blocks. |
| `endOfMessageGapMs` | 700 ms | Silence before the "End of message" terminator on the final block. |

#### 4.2 TTS passes & the bilingual second language

Spanish is the only second language: the verbalizers, the Spanish message builder and the
title map exist for `es` alone, and the English verbalizer reads en_US. Another language would
need its own builder and verbalizer; it is not configurable.

By default there is **one pass** (`message`), repeated `announceRepeat` times.
When `opts.messages` is supplied (bilingual active), each entry
(`{ text, voice, lang }`) is its own pass, played once in order — e.g. English
then Spanish. Each unique `(lang, voice, text)` is rendered once via Wyoming and
de-duped. Each pass's text is normalized with its language's verbalizer
(`verbalizeForTts` for `en`, `verbalizeForTtsEs` for `es`) at render time.

A pass whose TTS fails, or whose WAV format doesn't match the klaxon
(rate/width/channels), is **dropped** — non-fatal; the other passes still play.
`≥1` pass must survive or the render is a hard error.

##### Time limits of the spoken phase

Nothing plays until the spoken phase ends: every pass and terminator is rendered first, and
only then does the assembled announcement go to the outputs. Render time is alarm delay, so
`audioRenderer.ts` bounds it three ways:

| Limit | Default | Set by |
|---|---|---|
| The whole spoken phase (passes and terminators) | 25 s | `BROADCAST_TTS_TOTAL_BUDGET_MS`, environment only, 5000..120000 |
| One attempt at a pass or a terminator | 12 s; for the only pass of an announcement, or its last, 1.5 s and 50 ms for each character where that is more, 20 s at the most (v1.222.0) | the add-on option `BROADCAST_TTS_PASS_TIMEOUT_MS`, 3000..60000, which then holds for every pass and text; not a number or outside the range counts as unset |
| The reserve for each pass still to render | 8 s | fixed (`PASS_RESERVE_MS`); held only by an option set above 12 s |

With *R* of the budget left and *m* spoken passes still to render after the one in hand, and the option unset, an
attempt is handed `min(12 s, R)` when *m* is above 0.

- **Last pass, option unset:** When *m* is 0 it is handed `min(L, R)`, with *L* the 12 s or more of the table, by the
  length of the text handed to the engine (units and names said in words).
- **With the option set** it is handed `min(limit, R)` when *m* is 0 or the limit is 12 s or under,
  and `min(limit, R, max(R − m × 8 s, 3 s))` otherwise (`attemptLimitMs`); the speech client's own timer runs on that
  figure. *m* is 0 for a one-language announcement, for the last pass and for every terminator.
- **Floor and spent budget:** The 3 s floor (or *R*, when less is left) applies where the reserve would leave under 3 s,
  so while any budget is left an attempt is never handed zero or a negative limit, and never more than the budget has.
  An item reached with the budget spent is not attempted; a retry whose pause outlasted the budget is handed 0 and ends
  at once.

Unset, every pass but the last is handed what it was handed before v1.222.0, so the passes
start with the same budget, and the last has as much time as before or more: no language that
was spoken then is lost, at any speed of the engine.

- **A long pass before another:** That is why a long pass with another behind it is not given
  more. In the draft it had 17 s and left the other 8: on an engine about twice as slow as the
  one measured below the first was lost all the same, and with it the other, which needed 8 to
  12 s and had had 12.
- **With the option set:** Set to 12 s or under no reserve is held either: every attempt is
  handed `min(limit, R)`. A limit set above 12 s holds the reserve on a first try and on the
  retry alike.

What happens when a pass is late or lost:

- **An attempt that reaches its limit, or fails after 3 s or more,** is dropped and not retried:
  the server is wedged or starved, and a second attempt would double the delay. An attempt that
  fails in under 3 s without a timeout (a dropped socket) is retried once after 0.3 s, while
  more than 3 s of budget are left, under the same rule.
- **One language** (the shipped default). The tones wait for the pass. If it never returns, the
  render fails at the limit and the tones play alone (the chime-only fallback in section 4.7):
  at 12 s by default (18.75 s for a text of 345 characters), at 20 s with the option at 20000,
  and at 25 s from 25000 up.
- **Two languages.** Passes render resident-voice-first.
  - **By default**
    - By default the first has 12 s and the other 12 s, or up to the 13 s then left where its
      text is long (up to 20 s when the first was ready early): with neither returning, the tones
      play alone at 24 or 25 s.
    - A long English sentence is spoken where the Spanish pass is rendered first, which is when
      the Spanish voice is the resident one; rendered first itself, it can lose its 12 s, and the
      other is spoken.
  - **With a longer limit set:** With the option at 20000 the pass rendered first has 17 s and
    the other the 8 s or more that are left: with neither returning, the tones play alone at 25
    s; with the first lost and the second rendered, one language is spoken once the 17 s and the
    second's render time have passed.
- **A terminator that never returns** holds the speech for its own limit as well, inside the
  budget. After a pass ready at 1 s, the speech, without that terminator, is ready at 13 s by
  default and at 21 s with the option at 20000. While no English voice is named (the shipped
  default) its terminator is kept in memory only (section 4.3), so it is rendered again after
  each start.
- **A lost pass,** while another rendered, leaves an incomplete render (section 4.6). The
  announcement plays without that language, the delivery is recorded as completed, and the lost
  pass is not retried.

Measured on the reference install on 2026-11-18 (silent renders, the voices in service): with
its voice resident the English voice took 0.67 to 0.80 s to render each second of audio, over
six renders.

- **English render times:** A 318-character critical (18.4 s of audio) took 12.8 and 13.9 s, a
  289-character critical 11.2 s, a 173-character notice 6.8 s, and a charge-level sentence 0.85
  s, or 2.2 s after a change of voice.
- **Spanish and voice changes:** The Spanish voice rendered about 23 s of audio in 2.9 s
  resident and in 4.0 s after a change of voice. A change of voice cost 1.1 to 1.6 s.
- **The limit before v1.222.0:** Both renders of the 318-character critical exceed 12 s, so at
  the flat 12 s of v1.221.0 and earlier its English pass was lost unless the option was raised
  (seen in service on 2026-11-17: the tones and the Spanish pass played).
- **The last pass's default:** The slower of the two is 44 ms a character with the voice
  resident; the default for a last pass gives 50, and 1.5 s for the change of voice, so that
  sentence has 17.4 s for the 15.5 s it can take.

#### 4.3 "End of message" terminator (per-language)

When enabled, a terminator utterance ("End of message" / "Fin del mensaje")
rides the **last block of each language**. A bilingual alarm gets the English
phrase after the English pass and the Spanish phrase after the Spanish pass; a
monolingual alarm gets one terminator on the final block. A terminator that
fails to render or mismatches format is **omitted** (message still plays) and
marks the render incomplete.

Terminator audio is **cached permanently** at `/data/audio-render/term-<hash>.wav` (keyed on render
version + language + voice + phrase; the WAV header is validated against the chime format at read
time, and the age-based cache prune exempts `term-*` files).

- **Voice pinned or unset:** The disk cache applies only when the voice is explicitly pinned — with
  the voice unset the audio depends on the TTS server's own default voice, so only the in-memory memo
  (cleared on restart) is used. The phrases never change, so only the first announcement per key pays
  a render.
- **Pre-warm at boot**
  - At boot the monitor **pre-warms** this cache (~20 s after start, Spanish first so Piper is left
    holding the primary English voice), serialized through the broadcast single-flight: each entry is
    its own queue slot, a pending real broadcast makes remaining entries yield instantly, and a
    failed entry halts the pre-warm rather than sending more requests to a struggling server.
  - After any voice change or cache wipe the cost is paid once at boot, never during an alarm.
- **Voice switches:** Because Piper holds one voice model resident and a model switch costs time
  (about 4 s measured in v1.47.6, 1.1 to 1.6 s on 2026-11-18), a fresh bilingual alarm with warmed
  terminators performs at most **one** voice switch — passes render resident-voice-first (tracking
  updates only on real renders, never on cache hits), and message passes always take budget priority
  over terminators.

#### 4.4 Format & concat

Everything is a **byte-splice of raw PCM** — there is no per-render resampling.
The renderer requires the chime WAV and every TTS WAV to be **identical format**
(22050 Hz / 16-bit / mono). Piper's default voice matches exactly. A mismatched
Piper voice (e.g. a 16 kHz voice) causes that pass to drop with a diagnostic like
`format mismatch — klaxon=22050/16/1 tts=16000/16/1`. `parseWavHeader` tolerates
extra chunks (Piper sometimes emits a LIST chunk) by scanning for `data`.

#### 4.5 Klaxon-only path

If **no** pass has spoken text (`anySpoken === false`), the render is chime-only
(lead silence + `announceRepeat` blocks of one chime each) — still cached, no
Wyoming call. With `leadMs === 0 && announceRepeat === 1` this is byte-identical
to the source klaxon WAV.

#### 4.6 Cache & the cache key

Renders are cached at `/data/audio-render/<hash>.wav`. On a cache hit a single
async `stat` short-circuits (returns `fromCache: true`). Writes are atomic:
unpredictable temp name (`<path>.<pid>.<rand>.tmp`) + exclusive create (`flag:
'wx'`) + `rename`, so the HTTP route can never serve a partially-written WAV.

**`renderCacheKey(...)`** is `sha1(...).slice(0,16)` over a `|`-joined string:

```
v<RENDER_VERSION>|<level>|r<announceRepeat>|s<leadMs>|g<repeatGapMs>|c<chimeGapMs>
  <tagPart><eomPart><msgPart><voicePart>|<message ?? '<null>'>
```

- `RENDER_VERSION = 6` — bumping it invalidates every cached render without touching disk.
- **Zero-churn design:** components are *omitted* for their neutral/default value so a default operator's key is byte-identical to the pre-feature string. Built-in chime tag omits `tagPart`; disabled terminator omits `eomPart`; monolingual omits `msgPart`; unpinned voice omits `voicePart`.
- `tagPart` for a named/custom tone also folds in `AUDIO_ASSETS_VERSION`, so regenerating a tone asset invalidates dependent combined renders.
- A null `message` hashes distinctly from empty string (klaxon-only vs empty-spoken don't share a slot).
- `wyomingVoice` (`BROADCAST_WYOMING_VOICE`) is folded in so a voice change re-renders (the monolingual path historically had no voice token → cache-hit the wrong voice's WAV; fixed v0.64.0).

**Incomplete renders** (a dropped pass or dropped terminator) are written to a
distinct `<hash>.partial.wav` name — served for this announcement but never
cache-hit — so once a Spanish voice is provisioned the next render is complete
and caches properly. Both are pruned by age.

`pruneRenderCache(dir, maxAgeMs, log)` runs hourly with
`CACHE_MAX_AGE_MS = 7 days`, and also sweeps crash-orphaned `*.tmp` files older
than 1 h.

#### 4.7 Render health — the dead-voice self-alert (v1.44.0)

The cache creates a blind spot: a wedged TTS engine (a Home Assistant Core
update can kill the Piper add-on's Wyoming socket while the add-on still reports
`started`) renders nothing, yet previously-cached WAVs keep playing, so the
alarm's voice can be dead for days while every repeated announcement still
sounds normal. The failure only surfaces when a *changed* message forces a fresh
render — which is precisely when speech matters.

`audioRenderer.ts` therefore tracks **fresh-render health** in a module holder
(`ttsRenderHealth()`): each render request whose spoken passes *all* fail
increments a consecutive-failure counter (recording the last error and
timestamp); a successful fresh render resets it. Cache hits never touch the
counter in either direction — they prove the disk file exists, not that the
engine is alive.

`alerts.ts` raises **`tts-render-degraded`** (warning, Connectivity/System)
when the counter reaches **≥ 2** — one blown render is tolerated as transient;
two consecutive failures with no intervening success indicates a wedged engine.
The alert names the failure count and last error, states that critical chimes
still deliver (the klaxon path needs no TTS) while speech is dropped, and
carries the remedy: restart the Piper add-on, after which the next changed
message re-renders and the alert self-resolves.

**Failure-path delivery (v1.45.0).** A spoken-render failure never silences a
condition broadcast: the announcement falls back to a **chime-only render**
(cached, no Wyoming dependency) so the klaxon still sounds.

- **The spoken retry**
  - The outcome reports `partial` with the render error retained, and the tick
    layer schedules **one spoken retry 90 s later**. That is past a transient
    host stall (the observed failure class: nightly backup I/O saturating the
    host at 04:58–05:02, colliding with quiet-hours end).
  - The retry re-checks the condition level, enablement, and quiet hours,
    bypasses the storm gate (the identical message is intentional), and is never
    repeated — a second consecutive failure is this alert's job.
- **The failure counter:** The chime-only fallback does not touch the failure
  counter; only a fresh spoken render success resets it.

---

### 5. The tone library (`audioAssets.ts`)

All alarm audio is **synthesized in-process at server startup** (speakers can't
synthesize on the fly, they need URLs). Format is fixed **PCM 22050 Hz / 16-bit
mono** (`SAMPLE_RATE`/`BITS_PER_SAMPLE`/`NUM_CHANNELS`). The synth primitive
`addTone` supports `square`, `sine`, and additive-harmonic `bell` waveforms with
attack/release envelopes; `addTone` floors the onset attack at ~4 ms to kill a
sample-0 DC click.

#### 5.1 The rung klaxons

Asset ids are written to `/data/audio/<id>.wav` and mapped to rungs by:

```
KLAXON_FOR_LEVEL = {
  critical: 'red-alert.wav',              high: 'powerplant-red-alert.wav',
  medium:   'yellow-alert.wav',           low:  'powerplant-yellow-alert.wav',
  clear:    'all-clear.wav',
}
```

**v1.59.0** widened this from three entries to five, giving P1/P2 and P3/P4
distinct klaxons. No `AUDIO_ASSETS_VERSION` bump was needed: all five WAVs were
already synthesized on disk (the two `powerplant-*` ids were promoted to
first-class named tones in v1.55.0), so this is a remap of existing assets, not
new synthesis. `boatswain` remains an asset id but is not a rung klaxon.

v1.56.0 — the `BROADCAST_CHIME_PACK` option is **removed**. The klaxons are one
fixed set (the melodic struck-bell waveforms). Both historical sets survive
individually as named tones, so an operator selects any of them per rung in the
Alert Console rather than choosing a set globally:

| Pack | red | yellow | green |
|------|-----|--------|-------|
| **`powerplant`** (named tones `powerplant-*`; the `builtin` tone of the high and low rungs) | Fast hi/lo square warble ~4 alt/s, 880/587 Hz, ~2.6 s ("drop everything") | Slow ~1.5 Hz single-tone sine, 620 Hz, 3 beeps, ~1.9 s | Soft descending bell double-chime 660→554 Hz, ~1.0 s |
| **`airport`** (named tones `airport-*`; also the synthesized `red-alert`/`yellow-alert`/`all-clear` level klaxons, the `builtin` tone of critical, medium and clear) | Descending struck-bell Am arpeggio C5→A4→F4, ×2, ~3.0 s | Two-note "bing-bong" E5→C5 bell, ~1.4 s | Rising C-major arpeggio C5→E5→G5 bell, ~1.3 s |

The `powerplant` pack follows ISA-18.2 / EEMUA-191 convention (priority conveyed
by *cadence*: fast warble = emergency, slow pulse = caution, soft chime =
advisory). `boatswain` (a two-tone sine sweep) is pack-independent.

#### 5.2 Named built-in tone library (v0.17.0)

A fixed, **selectable** library of 22 short tones (separate from the 4 klaxons),
synthesized once to `/data/audio/<id>.wav`, pack-independent. Catalog
(`BUILTIN_TONES`, ordered as shown in the UI dropdown):

`airport-red-alert`, `airport-yellow-alert`, `airport-all-clear`, `powerplant-red-alert`,
`powerplant-yellow-alert`, `powerplant-all-clear` (v1.55.0 — the six pack klaxons, listed first),
`ping-single` (Single Ping), `ping-double` (Double Ping), `triad-bell` (Triad
Bell), `triad-up` (Rising Triad), `marimba-run` (Marimba Run), `cascade` (Chime
Cascade), `doorbell` (Two-Tone Doorbell), `chirp-rise` (Rising Chirp),
`sweep-down` (Descending Sweep), `sonar-ping` (Sonar Ping), `pulse-slow` (Slow
Pulse (caution)), `warble-fast` (Fast Warble (emergency)), `buzz-alarm` (Alarm
Buzz), `klaxon-honk` (Klaxon Honk), `knock-soft` (Soft Knock), `gong` (Gong).

**Immutability contract:** a tone id is a permanent identity for one sound (its
render-cache tag is `b:<id>`, with no version component). To *change* a sound,
ship a new id — never edit an existing builder's waveform in place (it would
serve stale cached renders). Module load asserts every `BUILTIN_TONES` entry has
a matching `NAMED_TONE_BUILDERS` fn (a refused deploy is better than a catalog
tone that writes no WAV). A named-tone id must match
`BUILTIN_TONE_ID_RE = /^[a-z][a-z0-9-]{1,30}$/`.

#### 5.3 Version-gated regeneration

`AUDIO_ASSETS_VERSION = 6`. A marker file `/data/audio/.assets-version` stores
`v<version>` (`v6`). Since v1.56.0 removed the chime-pack option, the marker is version-only and
matches no earlier `<n>` or `<n>:<pack>` marker, so every install regenerated once. If it doesn't
match, all WAVs are force-regenerated at boot (atomic tmp→rename), so bumping the version
regenerates without manual `/data/audio` cleanup.
`regenerateAudioAssets` (tests / explicit reset) deletes all assets + the marker
first.

---

### 6. Operator-uploaded tones (`chimeStore.ts`)

The operator can upload their own short WAV to prepend the spoken message.
Library lives at `CHIMES_DIR` (`<$CHIMES_DIR, else $DATA_DIR, else /data>/chimes`, default
`/data/chimes`): `<id>.wav` (normalized) + `manifest.json`.

**Two hard safety rules:**

1. **Normalize on ingest.** The renderer requires exactly 22050/16/mono. Rather
   than reject the ~99% of real files that are 44.1 kHz stereo, `normalizeToTarget`
   decodes (PCM int 8/16/24/32 or IEEE float 32), downmixes to mono, linear-resamples
   to 22050 Hz, and requantizes to 16-bit — ONCE, at upload. The
   per-render path stays a byte-splice.
2. **Server-generated ids only.** The id is `sha1(normalized PCM).slice(0,16)`
   (16 hex) — content-addressed, so a re-upload de-dupes. A client filename
   never touches a path/URL; it lives in the manifest only as a display label
   (`sanitizeName`). Every id passes through `chimeFilePath` which enforces
   `/^[a-f0-9]{16}$/` + a directory-containment check.

**Caps:** `MAX_UPLOAD_BYTES = 2 MB` raw, `MAX_CHIME_COUNT = 20` tones,
`MAX_DURATION_MS = 15 s`. The manifest is read into a null-prototype object with
per-key hex validation (prototype-pollution defense). `listChimes` self-heals
after manual file deletes (only surfaces entries whose file exists).

---

### 7. Per-rung chime assignment (`chimeConfig.ts`)

Persisted at `$CHIME_CONFIG_PATH` (default `chime-config.json` next to the DB).
Stores one assignment per **rung** — `CHIME_LEVELS` = `critical` / `high` /
`medium` / `low` / `clear`, pinned exhaustive against `AnnouncementLevel` by a
compile-time `Exclude<>` check:

```
{ kind: 'builtin' }        // the rung's synthesized klaxon
{ kind: 'named', id }      // a named built-in tone (the shipped default)
{ kind: 'custom', id }     // an uploaded tone
```

Granularity is per-rung as of **v1.59.0**; it was per-level (`red`/`yellow`/
`green`) before that, which made P1 indistinguishable from P2 by ear. Shipped
defaults are one DISTINCT named tone per rung (`warble-fast`, `klaxon-honk`,
`pulse-slow`, `doorbell`, `triad-up`) rather than all-`builtin` — on the
chime-only fallback the tone is the *entire* message, so identical defaults
would erase the severity distinction exactly when the spoken text is missing.

**Migration (v1.59.0).** `sanitize()` fans a legacy 3-key file out across the
five rungs — `red` → critical + high, `yellow` → medium + low, `green` → clear —
the inverse of the old `klaxonLevelForPriority` collapse, so whatever played for
a given alarm still plays for it.

- **Resolution order and read path:** Resolution order per rung is: the rung's
  own key, else its legacy level, else the shipped default. It runs on the **read**
  path with no one-shot rewrite and is idempotent, which matters because /data
  loss and partial restores are demonstrated events on this host.
- **A wrong migration** fails silently — the file still
  parses, the console still renders, and the operator's hand-picked tones are
  quietly replaced by defaults with nothing logged. Pinned by
  `test/chimeConfigMigration.test.ts` (mutation-verified: the fan-out, its
  direction, and own-key precedence each have a killing test).

**`resolveChime(rung, klaxonDir)`** is the single resolution seam (used at
every render call site). It returns `{ path, tag, fellBack }`:

| Assignment | path | tag |
|------------|------|-----|
| `builtin` (or malformed) | `klaxonDir/KLAXON_FOR_LEVEL[level]` | `'builtin'` (omitted from cache key) |
| `named` (file present) | `builtinTonePath(id, klaxonDir)` | `b:<id>` |
| `custom` (file present) | `chimePath(id)` | `<16-hex id>` |
| named/custom **file missing** | **falls back** to the builtin klaxon path | `'builtin'`, `fellBack: true` |

The tag **always matches the returned path**, so the render cache can never
serve a stale tone for a swapped id. A dangling/deleted assignment degrades to
"wrong tone, message still plays" — never a silent alarm. `updateChimeConfig`
rejects assignments to ids that don't exist (keeps the prior value);
`revertAssignmentsFor(id)` reverts every level using a custom id back to builtin
when that tone is deleted.

---

### 8. Text-to-speech: message building & normalization (`ttsService.ts`)

#### 8.1 `buildAlertMessage(level, alerts)` → spoken English sentence

- `green` → `"All clear. All stations report normal."`
- `yellow` after a red, with no warning left that is younger than a day → `"The critical alarm has cleared. Earlier warnings remain active."` (v1.229.2, `CRITICAL_CLEARED_MESSAGE` in `voiceNews.ts`; section 2.1)
- `red`/`yellow` → picks a **primary alert** (`pickPrimaryAlert`).
  - **Severity and new criticals:** Only alerts of the level's severity are considered: critical for red, warning for yellow. Then, since v1.230.0, a critical that has just come goes before those announced earlier (`voiceNews.criticalNewsFirst`). Until then a new critical of a lower category sounded the alarm and the words named the old one.
  - **A Core out of the pool:** Then, since v1.208.0, any alert goes before `shp2-pool-out`. A Core out of the backup pool can stand for days, and yields the message to every other alert of its level. The test is the exact id, or the id, `-` and a panel serial, never a bare prefix.
  - **Codes no longer sent:** Since v1.225.0 both go before an alarm on an error code that its device no longer sends (`Alert.codeUnread`). Such an alarm stands for half an hour on the last code, and in that time the device may fall silent altogether or leave the pool, which is then what is named.
  - **Old warnings, location, category:** Since v1.229.2 every other one goes before a warning that has stood for more than a day (`Alert.oldNews`, section 2.1). Then come those with a location (`coreNum`), then category rank Battery > SHP2 > Solar > Grid > Thermal > Connectivity. A non-annunciating or `audible: false` alert is never picked. The tick passes only the alerts the condition counts (`conditionNamePool`, v1.187.11).

  From the primary alert it builds:

  ```
  <ISA priority prefix> <Category clause> <Location>. <Title>. <detail>[ Acknowledge at console.][ Repeat. <prefix> <Title>.]
  ```

  Critical uses a doubled prefix ("Critical alarm. Critical alarm.") and appends
  an acknowledge + a brief repeat. Category is spoken-friendly ("Battery" →
  "Battery system", "SHP2" → "Smart panel"); location is number-worded ("Core 3
  Pack 2" → "Core three pack two").

  - **Detail is shortened** to ~200 chars
    (`shortenDetail`): at the last sentence end past char 100, else at the last
    whitespace, with an ellipsis. A sentence end is a `.`, `!` or `?` (and any
    closing quote or bracket) followed by whitespace or the end of the detail.
  - **Before v1.187.22** the cut was the last `.` of
    the first 200 chars, and a decimal point is one, so a spoken figure was cut
    short. Examples are "about $2." for $2.19 on every spoken `peak-grid-draw`
    with confirmed rates, and "load1 6." for 6.37 on host pressure.
  - **Without a primary alert:** A no-primary fallback derives the prefix from
    the level's severity.

  **An alert's own spoken sentence (v1.208.0).** An alert that carries `spokenDetail` is read with it in place
  of that cut, in both languages. Four producers set it (`shp2-src-err-`: section 2.7).

  - **Core out of the pool:** `shp2-pool-out` (`poolOut.ts` `poolOutSpoken`) reads "Backup capacity reads 61.4
    of 92.2 kWh." and, when the grid made the alarm critical, "No grid reported at 23:13."
  - **Length of the pool alarm**
    - Its detail is written for the push and the card, and a critical says the title twice around the detail.
      With the detail's lead the English message ran to 349–446 characters, more than the first of two passes
      has time for at a 20 s pass limit (17 s).
    - That time is about 354 characters at the rate measured for v1.207.2: 318 characters in 12.8 to 13.9 s,
      about 1.5 s more after a change of voice. The critical shapes the tests build are 253 to 341 characters,
      and `poolOutAlert.test.ts` holds every one at or under `POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS` (345).
    - With the limit unset the first of two passes has 12 s, and a critical of this alarm can lose its English
      pass there on a slow engine: the frame alone, with the title twice, is 182 to 234 characters.
    - The only pass, or the last, has 14.2 to 18.6 s.
  - **Panel-slot battery temperature**
    - The panel-slot battery temperature alarm (`temp-slot-`, `panelSlotTemp.ts`, v1.219.0) reads "The panel
      read 118°F for Core 2, not the hottest cell." (a battery with no name of its own: "Smart Home Panel 2
      read 118°F for slot 2, ..."), and "Held: no reading counted since." after it while no reading is counted.
    - The critical shapes its tests build are 276 to 341 characters, and `panelSlotTemp.test.ts` holds each at
      or under the same 345.
  - **Blind reserve alarm**
    - `reserve-alarm-blind` (`blindAlarmVoice.ts`) sets it in every state of the alarm since v1.222.0: how long
      the pool has been unread, then what the SoC alarm ladder is doing meanwhile.
    - "SHP2 backup-pool telemetry has been unreadable for 75 min. The SoC alarm ladder ..." and one of: "is not
      following the pool: it holds an older reading, 40%.". "reads the panel's last figure, 40%, not confirmed
      as live.". "reads the mean of the pool's Cores, 19%.".
    - "is not following the pool: it holds an old Core mean, 39%.". "reads the panel's last figure, 80%. Cores
      at 85%.".
  - **No percent, or ladder off:** With no percent of the panel held, "reads the mean of the pool's Cores
    listed online, 18%.", or the sentence on an old Core mean where none of them has brought anything new for
    ten minutes, or "is dark: it has no Core to read.". With the ladder switched off
    (`BATTERY_SOC_ALARM_ENABLED`), "is switched off." Percents are whole, as the card prints them.
  - **The wording is chosen** by measure: the whole announcement is built with the
    functions of this section, in each language, and the first of a few wordings (longest first) that makes it
    at most 345 characters is carried. For the house panel the first one always fits: its critical is at most
    341 characters in English and 343 in Spanish, its warning 225 and 207.
  - **Long panel names**
    - Another panel's title names it, and a critical says the title twice: a name of twelve characters leaves
      room for "Its pool has been unreadable for 75 min." in place of the full lead (343 characters), a longer
      one for "Its alarm ladder holds an older reading, 40%." after that, and from there on the age gives way
      before the ladder does.
    - What the ladder reads is said at any length. A critical fits one pass for names of up to 55 characters in
      English, as they are spoken ("200A" is said "200 amps"), and 36 in Spanish (a device name keeps 48).
  - **Voiced as a warning; tests:** Where the card is critical on the Cores' word alone, the voice takes it as
    a warning (`voiceSeverity`): the wording is measured as that warning's, and the Spanish title does not say
    that the grid is out. `blindAlarmVoice.test.ts` holds every state at every age, percent and name length;
    `ladderPanelOutage.test.ts` and `ladderStandInOutage.test.ts` hold the words in real outages.
  - **Until v1.222.0**
    - Until v1.222.0 the alarm carried a spoken form only where v1.220.2's voice had reached its own sentence
      of the ladder. With no percent held its critical was read from the detail (370 and 399 characters).
    - With the Cores' mean printing 100% in the first 89 minutes, and under a long panel name, the voice said
      the lead alone and nothing of the ladder. Another panel's critical ran to 369 characters and more.

#### 8.2 `verbalizeForTts(s)` — the normalizer

Makes Piper read symbols/units naturally. It is the **v0.57.0 chokepoint**:
`buildAlertMessage` normalizes the title/detail, and the renderer normalizes the
whole assembled message a second time (so hand-built SoC/runway/test/preview
strings get the same treatment). It is therefore **idempotent at the function
level** (`verbalizeForTts(verbalizeForTts(x)) === verbalizeForTts(x)`).

Rules (order matters — longest token first):

- plural `(s)` → plain plural (`month(s)` → `months`; **v1.187.10** any word: `message(s)` had been read "message s");
- rate slashes → "per unit" (`%/h` → `percent per hour`);
- **v1.187.10** — an API path is read as its words, without slashes (`EcoFlow's /device/list` → `EcoFlow's device list`; only a slash that starts a word, after the rate slashes);
- relational/math symbols (`≥`→"at or above", `≤`→"at or below", `≈`/`~`→"about", `<`→"below", `>`→"above", `→`→"to", `²`→"squared"), plus ASCII `>=`/`<=`;
- **v1.187.23** — a range is read "to" (`readRanges`, first in the chain).
  - **Em and en dashes:** The rule takes an em/en dash with no space on either side between two numbers or between two weekday names. The left number may carry a unit, am/pm or `%`; the right one may start with `$` or a weekday name. `On-Peak (4–7pm Mon–Fri)` → `On-Peak 4 to 7pm Mon to Fri`, read "On-Peak 4, 7pm Mon, Fri" on every spoken `peak-grid-draw` before. `23:00–Tue 05:00` → `23:00 to Tue 05:00`.
  - **Hyphens**
    - A hyphen-minus is read so between two weekday names, or between two numbers only when the right one carries am/pm, `%` or a unit (`4-7pm`, `36-38%`, `5-10 min`). The left number must not follow a word character, `.`, `:` or a hyphen.
    - So a negative number (`-3%`), a date (`2026-10-12`), a serial or alert id (`XXX0015-2`) or a version is never read as a range.
    - The hyphen rule's unit list holds every unit spelling a unit rule matches (`min` and `mins` alike) and every word the unit rules expand it to, which keeps the function idempotent (`ttsRangeRead.test.ts` walks every spelling, spaced and glued);
- em/en dash, middot → a spoken pause; parens dropped. A **spaced** dash is always a pause, between numbers too (`Core 3 — 45%` → `Core 3, 45 percent`): prose dashes are written spaced;
- energy/power/electrical units, **number-anchored** (`(\d…)\s*UNIT\b`): `kWh`→"kilowatt hours", `Wh`, `kWp`, `kW`, `W`→"watts", `mAh`, `Ah`, `mA`, `A`→"amps", `mV`, `kV`, `V`→"volts";
- time units: `h`/`hr`/`hrs`/`hours`→"hours", `min`→"minutes", `mo`→"months", combo `3h 7m`→"3 hours 7 minutes"; **v1.187.10** a glued seconds age `31s`→"31 seconds" (the alert ages, `fmtAge`); **v1.222.0** an age in days, `2 d`→"2 days" (from 48 hours on; it was read as the letter);
- `°F`/`°C`→degrees, `%`→"percent";
- domain abbreviations: `SoC`→"state of charge", `SoH`→"state of health", `IR`→"internal resistance", `EVSE`→"charger" (before `EV`), `RTE`, `TOU`, `PV`→"solar", `MPPT`→"M P P T", `BMS`/`EMS`, `HV`/`LV`, `EV`→"E V", `SHP2`→"smart panel", `DPU`→"D P U";
- singularize the realistic `1 <time>s` cases (`in 1 hours` → `1 hour`; `second` too since v1.187.10);
- collapse whitespace runs, tidy space-before-punctuation.

Unit rules are number-anchored so device SNs (`XXX0015`), error codes, and prose
("a breaker") are never corrupted. A name that ends in a number and a unit's letter is read as a measure
("Shop 2 A" → "Shop 2 amps"). en_US only.

#### 8.3 Spanish second pass

`buildAlertMessageEs` mirrors the English builder with fully Spanish framing (`priorityAnnouncementPrefixEs`,
`categoryEs`, `locationEs`, `numberWordEs`).

- **Titles**
  - The **title** is translated for broadcast-eligible families via `ES_TITLE_BY_ID_PREFIX` (an id-prefix map, longer
    prefixes first; `shp2-pool-out` reads "Core fuera del respaldo", and with two or three Cores out the count latched
    in its `fault` token is read in front of the plural, "2 Cores fuera del respaldo", v1.208.0), else the English title
    is read.
  - Since v1.223.0 every family the voice can name has a Spanish title (until then the blind alarm system, the alarm
    host, a pack's temperatures, the weather and the learned alerts were read with their English one), and
    `spanishTitles.test.ts` walks the source for a family without.
- The free-form **detail tail** falls back to the English original (verbalized) — by design, no
  translation API on the alarm path.
- **Alerts with own Spanish words:** An alert that carries its own Spanish words is read with them (`spokenTitleEs`,
  `spokenDetailEs`, v1.222.0): title and detail for `reserve-alarm-blind` alone, "Alarma de reserva a ciegas, sin red
  eléctrica. La reserva lleva 75 minutos sin lectura. La alarma de nivel de carga no sigue la reserva: conserva una
  lectura anterior, 40 por ciento." Its Spanish pass had read the English title and detail. The detail alone (v1.230.0)
  for `shp2-src-err-…`.
- **Title alone in Spanish**
  - The title alone (v1.223.0) is given for the families whose English title varies under one id or names something. One
    is `dpu-err-…`: codes 500 to 599 are "Falla de protección de la batería"; the pass had called them an inverter
    error.
  - Others are `telemetry-blind` where it concerns the panel, `shp2-multi-panel`, and `shp2-near-reserve-…` of a second
    panel (its name in front). The last is `storm-…`, which names the event in the words the Weather Service uses in
    Spanish ("Aviso de Tornado", "Vigilancia de Huracán"; `stormTitleEs`), or in English where there is none.
- **The normalizer, and green:** `verbalizeForTtsEs` is the light Spanish normalizer (templates are authored
  spoken-ready, so it only converts stray symbols). **v1.187.23** — it reads ranges by the same rules with "a" (`4–7pm
  lun–vie` → `4 a 7pm lun a vie`, `20-30%` → `20 a 30 por ciento`; Spanish weekday names as well as English), and keeps
  a spaced dash as a pause. Green → `"Todo despejado. Todas las estaciones reportan normalidad."`

---

### 9. Wyoming / Piper TTS client (`wyomingTts.ts`)

`renderWyomingTts({host, port, text, voice, timeoutMs})` speaks the **Wyoming
protocol directly to the Piper add-on over TCP** — no HA Core, no
`tts_get_url`, no Supervisor proxy in the path (that path went through six
failed iterations v0.9.18–v0.9.69; HA 2026.6.0b0's proxy started 500ing on
`tts_get_url`, so HA was removed from the TTS critical path entirely).

Protocol: JSON events over TCP with optional binary payloads. The client sends a
`synthesize` event (`{ text, voice?: { name } }` — voice omitted → Piper's
configured default), then assembles `audio-start` (format metadata) +
`audio-chunk` (binary PCM, repeated) + `audio-stop` into a WAV via `pcmToWav`.
Default `timeoutMs = 15000`. It is resilient to connect-refused, mid-stream RST,
malformed events, a hung server, empty payloads, and surfaces a Wyoming `error`
event (e.g. unknown voice name) verbatim. It does **not** retry — the renderer
owns retry/fallback policy (a failed pass simply drops).

`pcmToWav(pcm, rate, width, channels)` writes a 44-byte RIFF/WAVE header (single
allocation) byte-identical to `audioAssets.buildWavBuffer`, so the two renderers
produce concat-compatible WAVs.

---

### 10. `callHaService` — total, never throws (`haService.ts`)

The pipeline's HA calls go through `haService.ts`, which reads `SUPERVISOR_TOKEN`
and POSTs to `http://supervisor/core/api`. Outside Supervisor
(`isSupervised() === false`) every call is a no-op returning `{ ok: false,
error }` so the rest of the pipeline still runs in dev.

**`callHaService(domain, service, data)`** never throws — a network error is
caught and returned as `{ ok: false, error }`. It surfaces HA's actual error
message (`{"message": "..."}` body) rather than just a status code. Timeouts are
tuned per service:

| Call | headersTimeout | bodyTimeout | Why |
|------|----------------|-------------|-----|
| `music_assistant.play_announcement` | caller's budget, else **75 s** | caller's budget + 45 s, else **120 s** | MA blocks until playback finishes. Since v1.119.0 the broadcast monitor passes a budget sized to the clip (`announceTimeoutMs`: play time + 45 s, floor 75 s, ceiling 10 min); 75 s / 120 s remain the defaults for a caller that passes none. A timeout is delivery unknown, not a failure (§12i). |
| everything else | 5 s | 10 s | Keep hangs visible. |

Helpers used by the broadcast monitor: `getEntityState` (pre-flight + health
probe; returns null when HA doesn't know the entity), `getAllStates`
(discover + config-drift resolver), `probeService` (three-state
`present`/`absent`/`unknown` MA detection — `unknown` is not treated as a
confirmed negative, avoiding the boot-race "broadcasts will fail" false alarm),
`getServiceCatalog`, `startConfigFlow`/`submitConfigFlow`/`deleteConfigEntry`
(the `/api/broadcast/setup-piper` + `/reset-piper` Wyoming integration
management), and the legacy `ttsGetUrl` (with its en_US↔en-US language-toggle
retry chain — retained but off the current critical path).

---

### 11. Runtime config: env baseline + live override

#### 11.1 The two-layer model (`broadcastRuntimeConfig.ts`)

The add-on's env vars (from the HA options UI) set the **baseline**. A small, user-mutable **override** layer persisted
at `broadcast-runtime-config.json` (next to the DB) sits on top.

- **How the layers merge:** Each field is an override: `null` = defer to env, a concrete value wins.
  `loadBroadcastConfig()` re-merges the override every tick (~10 s) and per broadcast, so a UI change takes effect
  within one tick with **no restart**.
- **Enabled and volume:** Only `enabled` is overridable this way. Since v1.57.0 `volume` has one source, the
  `BROADCAST_VOLUME` add-on option (applied on restart), and the Alert Console carries no volume slider.
- **Writes and listeners:** Writes are atomic (tmp+rename) with change listeners; the monitor subscribes
  (`onBroadcastRuntimeConfigChange`) to keep its closure `cfg` coherent for immediate read-back on
  `/api/broadcast/config` + `/status`.

**Important coupling:** `volume` is the abstract 0..1 master level from
`BROADCAST_VOLUME`. What actually reaches the speakers is `announceVolume` (0..100), which
`loadBroadcastConfig` derives from it. When `BROADCAST_ANNOUNCE_VOLUME` is pinned in env (a
number or `'off'`/`'standing'`), that advanced override wins and `BROADCAST_VOLUME` is
informational only (`announceVolumePinned` in `GET /api/broadcast/config` discloses this).

#### 11.2 `resolveAnnounceVolume` / `announceVolumeLevel`

- `BROADCAST_ANNOUNCE_VOLUME` = `'off'`/`'none'`/`'standing'` → `null` (omit `announce_volume`, play at standing level — more reliable on ecobees, and the pre-pin is skipped).
- a `0..100` number → that value.
- empty → `round(BROADCAST_VOLUME × 100)`.

`announceVolumeLevel(announceVolume)` divides by 100 back to 0..1 for the
standing-volume pin — both knobs carry one value, not competing sources.

---

### 12. Full config knob reference

Loaded by `loadBroadcastConfig()` (env, with the runtime override for
`enabled`). Booleans accept `true`/`1`.

| Env var | Default | Effect |
|---------|---------|--------|
| `BROADCAST_ENABLED` | `false` | Opt-in master enable (overridable live). |
| `BROADCAST_TARGETS` | — | Comma-separated `media_player.*` entity ids (MA speakers). Non-`media_player.` entries dropped. |
| `BROADCAST_SIP_TARGETS` | — | Comma-separated `media_player.*` SIP/announce-only targets. Entries also in `BROADCAST_TARGETS` dropped. |
| `BROADCAST_AUDIO_BASE` | `http://homeassistant.local:8787` | URL prefix speakers fetch the rendered WAV from (trailing slash stripped). |
| `BROADCAST_VOLUME` | `0.5` | 0..1 master level, the only volume source (v1.57.0; applied on restart). Clamped. |
| `BROADCAST_ANNOUNCE_VOLUME` | (empty → volume×100) | Pins announce volume: a `0..100` number, or `off`/`none`/`standing` to omit it. |
| `BROADCAST_MIN_SEVERITY` | `critical` | `critical` or `warning` — the lowest level that broadcasts (`yellow` skipped when `critical`). |
| `BROADCAST_QUIET_HOURS` | `22-06` | Whole site-clock hours `HH-HH` (`SITE_TIMEZONE`, else `TZ`, else `America/Phoenix`), wrapping past midnight; empty = no quiet window. Suppresses non-critical (and critical unless break-through) in-window. |
| `CRITICAL_BREAKS_QUIET_HOURS` | `false` | When true, red/high/critical break through quiet hours; default OFF ⇒ everything held overnight. |
| `BROADCAST_WYOMING_HOST` | `core-piper` | Wyoming/Piper TCP host. |
| `BROADCAST_WYOMING_PORT` | `10200` | Wyoming/Piper TCP port. |
| `BROADCAST_WYOMING_VOICE` | (Piper default) | Piper voice override (e.g. `en_US-amy-medium`). Folded into the cache key. |
| `BROADCAST_WYOMING_VOICE_ES` | (empty) | Second-language (Spanish) Piper voice. Empty → bilingual inactive. |
| `BROADCAST_BILINGUAL` | `false` (the shipped default; absent in a bare environment reads as on) | Enable the Spanish second pass (no-op until `_VOICE_ES` set). |
| `BROADCAST_LEAD_SILENCE_MS` | `1000` | Lead-in silence, clamped 0..5000 (1500 when the variable is unset). |
| `BROADCAST_REPEAT` | `2` | Whole-block repeats, clamped 1..3. |
| `BROADCAST_REPEAT_GAP_MS` | `1500` | Silence between repeats, clamped 0..5000. |
| `BROADCAST_CHIME_GAP_MS` | `1000` | Post-chime gap, clamped 0..5000. |
| `BROADCAST_USE_PRE_ANNOUNCE` | `false` | MA pre-announce wake tone. |
| `BROADCAST_ANNOUNCE_RETRIES` | `1` | In-call MA retries, clamped 0..3. |
| `BROADCAST_END_OF_MESSAGE` | `true` | Append the terminator to the final play. |
| `BROADCAST_END_OF_MESSAGE_PHRASE` | `End of message` | English terminator (blank disables). |
| `BROADCAST_END_OF_MESSAGE_PHRASE_ES` | `Fin del mensaje` | Spanish terminator. |
| `BROADCAST_END_OF_MESSAGE_GAP_MS` | `700` | Pre-terminator gap, clamped 0..5000. |
| `BROADCAST_TTS_PASS_TIMEOUT_MS` | unset (`12000`, more for a long last pass) | The longest one attempt at a spoken pass or a terminator may take, 3000..60000 ms; an add-on option, read by `audioRenderer.ts` at each attempt. Outside the range or not a number: as unset ([time limits](#time-limits-of-the-spoken-phase)). |
| `BROADCAST_TTS_TOTAL_BUDGET_MS` | unset (`25000`) | The budget of the whole spoken phase, 5000..120000 ms; environment only, read by `audioRenderer.ts` once per announcement. |
| `BROADCAST_BOOT_WARMUP_MS` | `600000` (10 min) | Restart-continuation + boot phantom-red + red-replay window. |
| `BROADCAST_RED_REPLAY_MIN_GAP_MS` | unset (`Infinity`, v1.78.0) | Unset: an unchanged, verifiably announced standing red never replays at boot. A positive value restores the v1.64.0 timed reminder (that many ms of silence per announcement). A changed or new fault, or an escalation, ignores it. |
| `BROADCAST_RED_REPLAY_STATE_PATH` | `<db>/../broadcast-red-replay.json` | Persisted `{lastRedAnnouncedAtMs, voicedFingerprint, spokenFingerprints, activeFingerprints, lastPlayedLevel}` — the only channel the gate has across a restart. |
| `BROADCAST_HEALTH_PROBE_MS` | `60000` | Audible-health probe period P. The periodic probe runs once P − min(1 s, P/10) has passed since the last probe of any kind (a tolerance for the interval's own jitter); a probe is also armed at a pending run's span end (§13, v1.187.22). |
| `BROADCAST_UNREACHABLE_CONFIRM` | `3` | C: the unreachable and degraded runs are confirmed after C failing probes **and** (C − 1) × `BROADCAST_HEALTH_PROBE_MS` since the run's first failing probe (v1.187.22; a count alone before). Forced probes count but do not restart or shorten the span. `1` confirms on the first failing probe. |
| `DATA_DIR` / `CHIMES_DIR` / `CHIME_CONFIG_PATH` / `BROADCAST_RUNTIME_CONFIG_PATH` | `/data`-relative | Storage locations. |

Alert-settings knob consumed by rendering: the per-priority annunciation enable
flags. The chime itself plays exactly once per block and is not operator-tunable.

---

### 13. Audible-delivery health & self-alert (`broadcastHealth.ts`)

The audible channel can be **enabled yet reach zero speakers** — the exact
silent failure that once hid a dead alarm channel (Music Assistant fell into
`setup_error`, every MA media_player went `unavailable`, and nothing said so).
This module makes that self-announcing.

The monitor runs `computeAudibleHealth()` on its own throttle (`AUDIBLE_HEALTH_PROBE_MS` from
`BROADCAST_HEALTH_PROBE_MS`, P below, default 60 s) — **not** only when a broadcast fires — so a
dead channel is caught even while the fleet is green.

- **Forced probes:** Three kinds of probe are *forced* past the throttle: the boot kick (~15 s
  after start), the probe a broadcast forces when its pre-flight finds no usable speaker, and
  the deadline probe at the end of a run's span (below).
- **What a probe reads:** Each probe reads target availability (`getEntityState` each target;
  usable = present and not `'unavailable'`) and publishes a `BroadcastHealth` snapshot via
  `setBroadcastHealth`. A re-entrancy guard (`audibleProbeInFlight`) coalesces overlapping
  probes, so one real window is counted once.

**Debounce — a run that spans time (v1.187.22).** The unreachable state (zero usable speakers)
and the degraded state (fewer usable than configured) are each debounced by a *run* of failing
probes (`audibleRunStep`: the run's count and the time of its first failing probe).

- **When a run is confirmed:** A run is confirmed only once it holds C failing probes
  (`AUDIBLE_UNREACHABLE_CONFIRM` from `BROADCAST_UNREACHABLE_CONFIRM`, default 3) **and** (C − 1)
  × P has passed since its first failing probe — two minutes at the defaults; C = 1 confirms on
  the first failing probe.
- **Forced probes** count toward C but neither restart nor shorten the
  span, so a Music Assistant restart that puts a failed broadcast, the boot kick and a failed
  retry within ~30 s is not confirmed as a dead channel (a count alone confirmed it, and pushed
  "unreachable" and its "Resolved" within two minutes).
- **Before confirmation, clock steps:** Until a run is confirmed, `reachable` holds its prior
  published value (`null` at boot, which never alarms; `true` after a usable read); a probe
  that reads any usable speaker publishes `true` at once and ends the unreachable run. A wall
  clock stepped back past the run's first failing probe re-anchors the span at the current
  probe.

**Probe timing.** A forced probe restarts the periodic throttle, so the tick that would have
reached a run's span can be skipped, and a run opened by a forced probe reaches its span between
ticks.

- **The deadline probe**
  - After every probe that ran, a **deadline probe** is therefore armed at the earlier span end
    of the open, unconfirmed runs (`audibleProbeDeadline`, judged from the probe's start, so a
    deadline probe dropped by the re-entrancy guard is re-armed by the probe it ran into):
    confirmation lands at the span, not up to two periods past it.
  - A run already past its span with a short count is left to the periodic probe, so rapid
    probes cannot make up the count.
- **The periodic throttle**
  - The periodic throttle (`audibleProbeDue`) runs a tick once P − min(1 s, P/10) has passed
    since the last probe of any kind: a tolerance for the interval's own jitter (a tick read P −
    1 ms after the last one was skipped, the run lost a probe, and confirmation waited a further
    period).
  - The periodic probe therefore never runs within P − min(1 s, P/10) after another probe, and a
    clock stepped back past the last probe is due at once.

**Holds.** A confirmed unreachable channel reads `false` until a probe reads a usable speaker. A
confirmed degraded channel holds through every failing probe until a probe reads every
configured speaker usable (`audibleDegradedStep`), so a re-anchored run cannot read as
"restored" and push the degraded alert a second time.

**Immediate paths (unchanged).** No speakers configured (`BROADCAST_TARGETS` empty) reads
unreachable on the first probe, and the config-drift resolver's rename signature (below) marks
the channel unreachable at once: neither is a transient, so neither is debounced.

**Read at dispatch.** The alert monitor reads the two audible-channel alerts afresh every time it
assembles an alert set, including the set it dispatches after its wait on the analytics worker (up
to `ALERT_FEED_BUDGET_MS`). A probe that clears the channel during that wait therefore keeps the
stale alert out of the push. Rising edges are then dispatched one at a time, so a probe that clears
the channel between assembly and that alert's own dispatch can still let one stale push through; the
next tick resolves it.

Two not-usable signatures are distinguished for triage: all-`null`
(entities NOT FOUND → MA likely down/removed its players, or HA API unreachable)
vs all-`unavailable` (integration loaded, speakers offline). A one-shot
**config-drift resolver** (`resolveTargetDriftOnce`, ~16 s after boot) resolves
every configured target against the full HA registry and, when *other*
`media_player` entities exist but the specific target does not (the unambiguous
rename signature), logs a loud named WARN and, where every target is missing, marks the channel
unreachable un-debounced — a rename never self-heals.

**`broadcastHealthAlert(h, nowMs)`** is a pure builder: an enabled + supervised
channel that is CONFIRMED unreachable becomes a **WARNING / MEDIUM** push alert
`system-audible-unreachable` (`AUDIBLE_UNREACHABLE_ALERT_ID`).

- **Null states and the chime:** It returns null in every other state (disabled /
  unsupervised / `reachable !== false`), so an unwarmed monitor never
  false-alarms. It is deliberately NOT `annunciate: false` (that would suppress
  the push too); instead `conditionFromAlerts` excludes its id so it can never
  circularly try to chime over the channel it reports broken.
- **Severity and sensors:** Severity is medium so it never wakes the household
  through quiet hours — an unreachable speaker is not itself an emergency (the
  real emergencies push on their own alerts). It also mirrors to HA diagnostic
  sensors via `mqttDiscovery`.

**`broadcastDegradedAlert(h, nowMs)`** (v1.186.0): while fewer Music Assistant targets are usable
than configured, confirmed by the same time-spanned debounce (`audibleDegradedStep`, held once
confirmed — see above), a **WARNING / MEDIUM** push alert `system-audible-degraded`
(`AUDIBLE_DEGRADED_ALERT_ID`) names the speakers that will not play.

- **When the degraded alert yields:** It yields to `system-audible-unreachable` once that is
  confirmed, resolves when every target is usable again, and shares the `system-audible` prefix
  that keeps it out of the audible condition. Each broadcast also logs `only N of M Music
  Assistant target(s) usable`.
- **The status sensor** (`audible_status`, "Audible Alarm Channel") has four
  values, from `audibleStatus(h)`. They are `unknown` before the first probe (`lastProbeAt`
  null), then `disabled` when broadcast is off, `reachable` / `UNREACHABLE` by the debounced
  `reachable`, and `unknown` while that is null.
- **Status before the first probe**
  - *v1.187.10:* the pre-probe default carries `enabled: false` only because nothing has been
    read yet, and the publisher tested `enabled` first. So every restart published `disabled` for
    one 30 s cycle on a channel configured on.
  - The first state publish lands ~5 s after broker connect, the first probe ~15 s after
    broadcast init, and the probe does not trigger a republish. The probe runs when broadcast is
    disabled too, so a disabled channel reads `disabled` from the first probe on.

---

### 14. HTTP API surface (`index.ts`)

Static routes (all `decorateReply: false`; render/chime dirs use `wildcard:
true` for on-demand files):

| Route | Serves |
|-------|--------|
| `/audio/<id>.wav` | Built-in klaxons + named tones (generated at boot; `wildcard: false`). |
| `/audio-render/<sha1>.wav` | On-demand combined announcement renders. |
| `/chimes/<id>.wav` | Operator-uploaded tones (in-browser preview). |

JSON endpoints:

| Method + path | Auth | Purpose |
|---------------|------|---------|
| `GET /api/broadcast/status` | none (read-only) | Full status snapshot, with these fields. More below the table. |
| `GET /api/broadcast/config` | none (120/min bucket) | Effective enable/volume + `announceVolume` + `announceVolumePinned` + `override` + `envBaseline`. |
| `PUT /api/broadcast/config` | write (30/min) | Set/clear the runtime `enabled` override (`{ enabled }`: `true`, `false`, or `null` to clear to env). Volume is not settable here (v1.57.0). Audit-logged. |
| `POST /api/broadcast/test` | write | Fire a test broadcast at `{ level }` — `red`, `yellow` or `green` (default `red`; any other value is refused with 400, v1.185.1). Bypasses all gates except the 10 s test cooldown (`TEST_COOLDOWN_MS`). 429 on cooldown, 502 on failure. |
| `GET /api/broadcast/discover` | write | Enumerate every `media_player` HA knows (friendly name, inferred family, state, volume, `currently_configured`) so the operator picks targets from a real list. 503 if unsupervised/unreachable. |
| `POST /api/broadcast/setup-piper` / `reset-piper` | write | Add/reset the Wyoming Protocol integration via config-flow helpers. |
| `GET /api/chimes`, `GET /api/chime-config` | none | Console payload: the five rungs, their labels, per-rung `assignments`, uploaded `chimes`, `builtinTones`, `maxUploadBytes`. |
| `POST /api/chimes?name=` | write (rate-limited) | Upload a raw WAV body; `saveChime` validates + normalizes + stores. 400 on bad WAV / full library. |
| `DELETE /api/chimes/:id` | write | Delete a tone; reverts any level assigned to it back to builtin. 404 if absent. |
| `PUT /api/chime-config` | write | Assign tones per level (`{ assignments }`). 422 with `rejected[]` for unknown ids (prior value kept). |
| `GET/PUT /api/alert-settings` | read/write | Per-priority enable flags. |
| `POST /api/alert-preview` | write | Preview a `{ priority, target }` announcement; `priority` is any rung, `clear` included (v1.186.4). `browser` renders only (returns `audioPath` for the web app to play); `speakers` also plays it to every configured speaker, the MA targets and the SIP targets together (v1.186.4), and returns `delivered` (speakers that accepted it) and an optional `note` (`previewSpeakerOutcome`: a timed-out SIP dispatch is unconfirmed, not failed; Switchboard skips an identical announcement repeated inside its dedupe window). Short 2 s cooldown (`PREVIEW_COOLDOWN_MS`). |

**More on `GET /api/broadcast/status`:**

- **Targets and last broadcast:** `enabled`, and `targetCount` (**v1.131.0**: Music-Assistant **plus** SIP targets, itemised as `maTargets`/`sipTargets`; `targets` is retained for back-compat and still lists the MA set only). `lastBroadcastAt/Level/Outcome/Errors` is the last broadcast attempted. Since **v1.187.0** a storm-gate refusal is reported apart in `lastSuppressedAt/Level/Kind/Reason` and never becomes the last broadcast.
- **Channel health:** `musicAssistantAvailable` (honest: present AND not confirmed-unreachable), `wyomingReachable`, `stormSuppressedCount`, `audibleReachable`/`audibleUsableTargets`/`audibleReason`, and the degraded channel `audibleConfiguredTargets`/`audibleDegraded`/`audibleUnusableTargets` (v1.186.0).
- **Condition and owed all-clear:** `lastBroadcastKind`, and the restart-baseline record `conditionLevel`/`conditionSpoken`/`conditionAt`/`bootBaselineLevel`. `conditionHeldFrom` (v1.195.0) is the level of a held de-escalation of an audible level, written with the record while the hold stands so a restart inside it still owes the all-clear; null otherwise. `shelvedAllClearOwedAt` (v1.197.0) is when an all-clear a shelved critical, or since v1.224.0 an unread pool, held back became owed; null when none is.
- **Render, grid and config:** `lastRender` (filename/bytes/ttsRenderMs/fromCache/error), live `grid` backstop, and a resolved `config` block (all knobs + `announceVolume`).
- **SIP targets in the status:** `sipTargets` arrived in v1.25.0 and was threaded through dispatch and the log lines ("2 MA + 1 SIP") but not through `status()`, so the route named two of three speakers — and the one it omitted is specifically the redundant channel designed to work when Music Assistant is down, which is exactly when an operator reads this.

#### The three operator-initiated render paths

- **`test(level)`** — 10 s cooldown; bypasses storm gate + all annunciation gates; speaks an ISA-prefixed "Test broadcast. This is only a test." (bilingual when a Spanish voice is set).
- **`preview(priority, target)`** — 2 s cooldown; renders via the identical `renderAnnouncement` call so it sounds exactly like a real alarm; `browser` never touches MA (works even when broadcasts are disabled / no targets).
- **`announce(priority, message, messageEs, opts?)`** — the dedicated path (kind `dedicated`). It serves the SoC ladder, the runway alarm, the Charge Now notice, the reminders and new alarms of section 2.7, and the night-charge notice and its critical pages.
  - **The critical pages:** Those pages are a force charge not switched off, and a reserve restore that failed, did not take, or has not read back by its deadline or the on-peak start (v1.189.0).
  - **Gates:** Returns at once when broadcasts are disabled; maps priority → level via `klaxonLevelForPriority`, reuses `runBroadcast`, applies the quiet-hours gate (high/critical break through only with `CRITICAL_BREAKS_QUIET_HOURS`) but **no cooldown** (the callers edge-limit). `opts.consentNotice` (the supervised night-charge arm/cancel, v1.122.0) bypasses the storm gates.
  - **Spoken retry:** A failed spoken render earns the one spoken retry with its own words. `opts.selfRetried` (v1.213.0): the caller retries it itself, so nothing here replays it.
  - **Stale replays and errors:** `opts.replayStale` (v1.213.1): why a later replay must not be said, or null. It is asked as each deferred retry reaches the head of the chain, and at the spoken retry's tick and again at the head of the chain; never on the first attempt or when a replay is scheduled. One that throws drops nothing. Never throws.

---

### 15. Honest-null & edge-case behavior (summary)

- **Missing/corrupt custom or named tone** → `resolveChime` / renderer fall back to the built-in klaxon (`fellBack: true`); never a silent alarm.
- **Failed TTS pass** (Wyoming down, unknown voice, format mismatch) → that pass drops; other passes still play; `≥1` must survive or it's a hard error.
- **Failed terminator** → omitted; message still plays; render marked incomplete → written to `.partial.wav` (served but not cached).
- **All MA targets unavailable** → deferred + retried at 30/90/180 s; SIP side-channel already delivered independently.
- **Sub-2 s MA "ok"** → treated as unverified (HA accepted but dropped it) → retried.
- **`musicAssistantAvailable`** reported true only when the service is present AND audible isn't confirmed-unreachable (MA in `setup_error` keeps its services registered while playing to no one).
- **`audibleReachable = null`** (pre-probe / transient restart) never raises the self-alert — only a debounced `false` does.
- **VOLUME_SET-incapable target** (cordless) → per-target pin isolates it so capable ecobees are still pinned.
- **Renderer cache** keyed on version + every timing/tone/voice/message input; incomplete renders never occupy the complete key; hourly prune at 7-day age plus a 1-hour orphan-`.tmp` sweep.
- **Restart** → boot warm-up (10 min) suppresses re-spoken yellow/green advisories; the first fresh red is held one tick to filter a telemetry-populate phantom.
  - **When a red is skipped**
    - A red is **never** suppressed on level alone, and **never on the bare alert id** either (`dpu-err-<sn>` is emitted for every `sysErrCode`, so one id spans many faults).
    - Only a red whose **spoken** critical carries the same `id`+`title`+`fault` fingerprint already verifiably announced since that fault began, with nothing new alongside it and no escalation, is skipped for that boot (`redReplayGate`). There is no time bound by default (v1.78.0); `BROADCAST_RED_REPLAY_MIN_GAP_MS` restores a timed one.
  - **What always fires:** A standing fault re-klaxoning on every deploy trains the household to ignore the loudest tone the system has; a changed fault, a new fault, an escalation, or an intervening all-clear always fires.


---

