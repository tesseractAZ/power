/**
 * blindRemediation.ts — v1.166.0. REMEDIATE FIRST, ALARM ONLY IF IT FAILS.
 *
 * Policy (2026-09-17): the stale-data alarm sounds only after the retry has been
 * initiated and has failed. It still alarms, but only once the immediate remediation
 * has failed. That settles the open question from v1.154.0 about the telemetry-blind
 * alarm speaking at 4-5 minutes.
 *
 * THE INCIDENT THAT DECIDED IT (2026-09-17, during on-peak):
 *   16:27:48  the EcoFlow cloud replays a stale SHP2 shadow; message rate 34 -> 0/min
 *   16:31:48  telemetry-blind CRITICAL; spoken aloud at 16:32
 *   16:47:48  self-heal rebuilds the MQTT session — after its 20-minute dwell
 *   16:49:48  data moving again; the alarm resolves
 * The order was backwards: the alarm spoke at ~4 minutes and the remedy that fixed
 * it in two minutes did not start until 20. Weather and NWS fetches succeeded in the
 * same second the panel froze — the Pi was fine; the cloud session was wedged.
 *
 * WHAT. When the telemetry-blind alert first goes active, the integrator's
 * remediation (an MQTT session rebuild) fires IMMEDIATELY, and the alert is held
 * non-annunciating — no voice, no push; still on-screen and in /api/health — for at
 * most BLIND_REMEDIATION_VERIFY_MS. Telemetry back inside the window: the alert
 * clears having never sounded. Still blind when the window ends: the remediation
 * FAILED, the hold releases, and the alarm fires exactly as it always did.
 *
 * ★★★ SAFETY RAILS:
 *  - The hold has a hard DEADLINE (VERIFY window from the remediation). It cannot
 *    be extended, re-armed within an episode, or held by a remediation that never
 *    reports back — absence is not success.
 *  - NO remediation available (the rolling-24h heal budget is spent, or a heal ran
 *    under BLIND_REMEDIATION_MIN_GAP_MS ago — i.e. the last remedy did not hold)
 *    means there is nothing to wait for: the alarm fires IMMEDIATELY, as before.
 *  - One HELD remediation per episode. A blind episode that persists is never re-held.
 *  - v1.230.1: an episode that outlived it, or had none to begin with, is given further rebuilds BESIDE the alarm, each a
 *    minimum gap after the last one of any kind: BLIND_RETRIES_MAX in 24 hours, beside the shared budget and the hourly
 *    self-heal, which stay as they are (sessionSelfHeal.canRetryWhileBlind). Before, an alarm that came nine minutes after
 *    a rebuild was given none; the next one came an hour after the last, and brought the readings back within a minute,
 *    after 58 minutes blind. A retry holds nothing.
 *  - It gates ONLY the telemetry-blind alert. Every other alarm is untouched.
 *  - ★ THE COST, STATED PLAINLY: the hold does NOT look at the cause. A genuine blind
 *    condition an MQTT rebuild cannot fix (the internet down, a clock-skew auth failure,
 *    the panel offline) alarms up to the verify window LATER than before — about 10 min
 *    after the last good reading instead of about 5 (TELEMETRY_BLIND_STALE_MS 5 min + this
 *    5 min). (v1.220.1: a replayed panel body too; its clock used to start only once the
 *    replay was recognised, some 4 min in, so its alarm was due at about 14 min.) That is within the policy (alarm only after the immediate remediation has
 *    failed), and it is also a debounce for a blip that clears in the window. Scoping
 *    the hold to rebuild-fixable causes is a possible refinement, not done here.
 *  - The all-clear SPEECH gate (broadcast.ts allClearSpeechBlocked) still counts the
 *    held alert: held is not cleared, so "All clear" is never spoken while blind.
 */

/** How long a remediation gets to restore telemetry before the alarm is released.
 *  On 2026-09-17 the rebuild restored a moving payload in ~2 min (the shadow latch
 *  needs two distinct readings to clear); 5 min is that with margin. */
export const BLIND_REMEDIATION_VERIFY_MS = 5 * 60_000;

/** v1.230.1 — how many further rebuilds are made in 24 hours, and so in one blind episode, while its alarm stands. */
export const BLIND_RETRIES_MAX = 3;

export interface BlindRemediationState {
  /** When the current blind episode began; null = not blind. */
  episodeStartMs: number | null;
  /** When this episode's remediation fired; null = none was available. */
  remediatedAtMs: number | null;
  /** v1.230.1 — the rebuilds made while its alarm stood, and when the last one was. */
  retries?: number;
  retriedAtMs?: number;
}

export type BlindRemediationPhase = 'idle' | 'remediating' | 'failed' | 'unavailable';

export interface BlindRemediationDecision {
  phase: BlindRemediationPhase;
  /** Hold the alert non-annunciating this tick. */
  hold: boolean;
  /** Fire the remediation now (at most once per episode). */
  triggerHeal: boolean;
  next: BlindRemediationState;
}

export function freshBlindRemediationState(): BlindRemediationState {
  return { episodeStartMs: null, remediatedAtMs: null };
}

/** PURE. The per-tick decision. */
export function decideBlindRemediation(
  s: BlindRemediationState,
  nowMs: number,
  i: { blindActive: boolean; healAvailable: boolean; retryAvailable?: boolean },
): BlindRemediationDecision {
  if (!i.blindActive) {
    return { phase: 'idle', hold: false, triggerHeal: false, next: freshBlindRemediationState() };
  }
  if (s.episodeStartMs == null) {
    // A new episode: remediate first, if there is anything to remediate with.
    return i.healAvailable
      ? { phase: 'remediating', hold: true, triggerHeal: true, next: { episodeStartMs: nowMs, remediatedAtMs: nowMs } }
      : { phase: 'unavailable', hold: false, triggerHeal: false, next: { episodeStartMs: nowMs, remediatedAtMs: null } };
  }
  // An episode in progress: held only inside its one verify window.
  if (s.remediatedAtMs != null && nowMs - s.remediatedAtMs < BLIND_REMEDIATION_VERIFY_MS) {
    return { phase: 'remediating', hold: true, triggerHeal: false, next: s };
  }
  const phase = s.remediatedAtMs != null ? 'failed' : 'unavailable';
  const retries = s.retries ?? 0;
  if (i.retryAvailable === true && retries < BLIND_RETRIES_MAX) {
    return { phase, hold: false, triggerHeal: true, next: { ...s, retries: retries + 1, retriedAtMs: nowMs } };
  }
  return { phase, hold: false, triggerHeal: false, next: s };
}

/**
 * v1.187.10 (log review) — the line for a blind episode that ends inside the hold. It said
 * "telemetry RESTORED by the remediation", a cause read from timing alone: the phase goes idle
 * whenever the blind verdict clears — telemetry returning on its own, or the stale-shadow latch
 * released because the panel's payload became unmeasurable, with no telemetry back at all. It now
 * states the elapsed time since the rebuild and that the cause is inferred. PURE; exported for tests.
 */
export function blindRestoredLine(remediatedAtMs: number | null, nowMs: number): string {
  const after = remediatedAtMs != null ? ` ${Math.max(0, Math.round((nowMs - remediatedAtMs) / 1000))} s after the MQTT rebuild` : '';
  return `telemetry-blind: the blind condition cleared${after} (inside the ${Math.round(BLIND_REMEDIATION_VERIFY_MS / 60_000)}-min hold) — the alarm never sounded; the timing suggests the rebuild, it does not prove it`;
}

/** v1.230.1 — the same for a further rebuild, made while the alarm stood; null where the readings came later than a rebuild is given to bring them. */
export function blindRetriedLine(s: BlindRemediationState, nowMs: number): string | null {
  const afterMs = nowMs - (s.retriedAtMs ?? -Infinity);
  return afterMs >= 0 && afterMs <= BLIND_REMEDIATION_VERIFY_MS
    ? `telemetry-blind: the blind condition cleared ${Math.round(afterMs / 1000)} s after a further MQTT rebuild; the timing suggests the rebuild, it does not prove it` : null;
}

/* ─── integration (module state + hooks, like messageRateFloorAlert's set/get) ─── */

export interface BlindRemediationHooks {
  /** True when a remediation may run now (budget + minimum gap). */
  canHeal: () => boolean;
  /** v1.230.1 — true when a further rebuild may run while the alarm stands (gap, its own allowance, the cloud answers). */
  canRetry?: () => boolean;
  /** Run the remediation; `retry`: a further one, beside the alarm. Must not throw into the alert tick. */
  heal: (reason: string, retry: boolean) => void;
}

let hooks: BlindRemediationHooks | null = null;
let state: BlindRemediationState = freshBlindRemediationState();
let lastPhase: BlindRemediationPhase = 'idle';

/** index.ts registers the remediation it owns (the MQTT session and the heal budget). */
export function setBlindRemediationHooks(h: BlindRemediationHooks | null): void {
  hooks = h;
}

/** Test seam. */
export function resetBlindRemediation(): void {
  state = freshBlindRemediationState();
  lastPhase = 'idle';
}

/**
 * Called by the alert engine in the same tick that builds the telemetry-blind alert,
 * so the hold can never lag the alert by a tick (a lag would let the first tick
 * speak). With no hooks registered there is no remediation, and the alarm is never
 * held — fail toward sounding.
 */
export function blindRemediationStep(
  nowMs: number,
  blindActive: boolean,
  log: (m: string) => void,
): { hold: boolean; phase: BlindRemediationPhase } {
  let healAvailable = false;
  try { healAvailable = hooks?.canHeal() === true; } catch { healAvailable = false; }
  let retryAvailable = false;
  try { retryAvailable = hooks?.canRetry?.() === true; } catch { retryAvailable = false; }
  const d = decideBlindRemediation(state, nowMs, { blindActive, healAvailable, retryAvailable });
  const retry = d.triggerHeal && !d.hold;
  if (d.triggerHeal && hooks) {
    try {
      hooks.heal(retry ? 'telemetry still blind — trying again beside the alarm' : 'telemetry blind — remediating before alarming', retry);
    } catch (e: any) {
      if (retry) {
        log(`telemetry-blind: the further rebuild failed to start (${e?.message ?? e})`);
        state = d.next;
        return { hold: false, phase: d.phase };
      }
      // The remedy could not even start: nothing to wait for. Sound now.
      log(`telemetry-blind: remediation failed to start (${e?.message ?? e}) — alarming now`);
      state = { episodeStartMs: d.next.episodeStartMs, remediatedAtMs: null };
      lastPhase = 'unavailable';
      return { hold: false, phase: 'unavailable' };
    }
  }
  if (d.phase !== lastPhase) {
    if (d.phase === 'remediating') {
      log(`telemetry-blind: remediating FIRST — rebuilding the EcoFlow MQTT session now; the alarm is held for up to ${Math.round(BLIND_REMEDIATION_VERIFY_MS / 60_000)} min and sounds only if telemetry does not return`);
    } else if (d.phase === 'failed') {
      log(`telemetry-blind: remediation did NOT restore telemetry within ${Math.round(BLIND_REMEDIATION_VERIFY_MS / 60_000)} min — releasing the alarm`);
    } else if (d.phase === 'unavailable') {
      log('telemetry-blind: no remediation available (heal budget spent, or the last heal was too recent to have held) — alarming now');
    } else if (d.phase === 'idle' && lastPhase === 'remediating') {
      log(blindRestoredLine(state.remediatedAtMs, nowMs));
    } else if (d.phase === 'idle') {
      const line = blindRetriedLine(state, nowMs);
      if (line != null) log(line);
    }
  }
  state = d.next;
  lastPhase = d.phase;
  return { hold: d.hold, phase: d.phase };
}
