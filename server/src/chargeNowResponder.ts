/**
 * chargeNowResponder.ts — v1.84.0. The Charge Now auto-off responder.
 *
 * The 2026-08-04 incident: "Charge Now" (the SHP2's per-channel force-charge)
 * left ON bought grid energy at the day's highest rate for hours, and the
 * operator's ask was "switch it now … and put code in to address that in the
 * future." v1.80.0 made the setting READABLE (the peak-grid-draw alert names
 * the culprit); this module closes the loop with a bounded, audited response.
 *
 * MODES (CHARGE_NOW_RESPONSE option; default 'advisory'):
 *  - 'off'        — the responder is inert.
 *  - 'advisory'   — one [Medium] push per episode naming the channel and how
 *                   to fix it (app, or flip this option to supervised).
 *  - 'supervised' — announce + audited `ch{n}ForceCharge = FORCE_CHARGE_OFF`
 *                   write + readback verification (the v1.79.0 lesson: a
 *                   cloud ACK is not an actuation), with one retry and an
 *                   honest failure push. v1.225.0: by what the panel has sent
 *                   SINCE the write, and "not confirmed" where that is nothing.
 *
 * SAFETY RAILS (each pinned by the committed harness):
 *  - Fires only on an ACTIVE peak-grid-draw verdict — which already encodes:
 *    grid present, genuinely on-peak, pool comfortably above reserve, and a
 *    10-minute dwell. The responder never re-derives those judgments.
 *  - STORM HOLD: while any storm-prep advisory is active, the responder stands
 *    down entirely — an operator pre-charging ahead of a storm, even on-peak,
 *    is exercising judgment this module must not override.
 *  - ONE response per episode (latched until the condition clears), and a hard
 *    daily cap of 2 — the responder can never fight a determined operator.
 *  - Turning force-charge OFF is the only write it can ever issue. It never
 *    writes ON, never touches any other setting.
 */

export type ChargeNowMode = 'off' | 'advisory' | 'supervised';

export function resolveChargeNowMode(raw: unknown): ChargeNowMode {
  return raw === 'supervised' || raw === 'off' ? raw : 'advisory'; // fail to advisory
}

export const CHARGE_NOW_DAILY_CAP = 2;
/** Readback: how long after a write before the device must show OFF. */
export const FORCE_OFF_VERIFY_AFTER_MS = 3 * 60_000;
/** v1.225.0 — how long after it the one retry goes out: the write path takes no second OFF of a slot within five minutes (commands.ts
 *  FORCE_CHARGE_COOLDOWN_MS). Sent after three it was refused every time, and the push said "after a retry". */
export const FORCE_OFF_RETRY_AFTER_MS = 6 * 60_000;
export const FORCE_OFF_MAX_RETRIES = 1;

export interface ResponderState {
  day: string | null;          // Phoenix YYYY-MM-DD for the daily cap
  actionsToday: number;
  episodeLatched: boolean;     // one response per continuous episode
  stormHoldLogged: boolean;
  /** Supervised write awaiting device readback; null = none in flight. */
  pendingVerify: {
    /** The slots not confirmed yet; v1.225.0 — and those a reading since the write has shown OFF: what reads ON there later is someone's own. */
    slots: number[];
    off: number[];
    writtenAtMs: number;
    retries: number;
  } | null;
}

export function freshResponderState(): ResponderState {
  return { day: null, actionsToday: 0, episodeLatched: false, stormHoldLogged: false, pendingVerify: null };
}

export interface ResponderInputs {
  mode: ChargeNowMode;
  /** The peak-grid-draw verdict's active flag (post-dwell, post-guards). */
  verdictActive: boolean;
  /** v1.231.0 — the slots that showed the charging are not read now: it is not active, and not over. */
  verdictUnread?: boolean;
  /** Slot-numbered force-charge states from the same observation; null = not reported. */
  slots: { slot: number; label: string; on: boolean }[] | null;
  /** v1.225.0 — when the panel sent the body that gives `slots`; null = nothing that is known to be new. */
  slotsReadAtMs: number | null;
  /** v1.225.0 — the night's own force charge has switched slots ON, and not confirmed them OFF (nightForceCharge.ts forceChargeInFlight). */
  nightCharging: boolean;
  stormPrepActive: boolean;
  nowMs: number;
  /** The site-local calendar day (siteTime.ts siteYmd) the twice-a-day cap counts in. v1.191.0 — was
   *  `phoenixDay`; an input, never persisted (the stored `day` is a plain YYYY-MM-DD). */
  siteDay: string;
}

export type ResponderAction =
  | { kind: 'none' }
  | { kind: 'stormHold' }                                  // log once per episode
  | { kind: 'advise'; on: { slot: number; label: string }[] }
  | { kind: 'turnOff'; on: { slot: number; label: string }[] }
  | { kind: 'verified'; slots: number[] }                  // readback shows all OFF
  | { kind: 'retryWrite'; slots: number[] }                // still ON past the grace
  | { kind: 'verifyFailed'; slots: number[]; retried: boolean } // a reading from after the write shows them ON
  | { kind: 'unconfirmed'; slots: number[]; retried: boolean }  // v1.225.0 — no such reading: whether they are OFF is not known
  | { kind: 'handedOver'; slots: number[] };                    // v1.225.0 — the night's force charge has them now

/**
 * One evaluation tick. MUTATES `state`. Pure w.r.t. inputs — the driver
 * executes the returned action (push / announce / audited write) and nothing
 * else carries state.
 */
export function decideChargeNowResponse(state: ResponderState, i: ResponderInputs): ResponderAction {
  if (state.day !== i.siteDay) {
    state.day = i.siteDay;
    state.actionsToday = 0;
  }

  const onNow = (i.slots ?? []).filter((s) => s.on);

  // ── PENDING VERIFY (supervised write in flight) — checked first, and
  // independent of the verdict: the write happened; its outcome is owed even
  // if the draw already stopped (turning OFF is exactly what stops it). ──
  if (state.pendingVerify != null) {
    const pv = state.pendingVerify;
    if (i.nightCharging) { // what the slots read is its doing from here on, and an OFF of ours would undo it
      state.pendingVerify = null;
      return { kind: 'handedOver', slots: pv.slots };
    }
    // v1.225.0 — THE OFF IS JUDGED BY WHAT THE PANEL HAS SENT SINCE. The slots on show stay those of the panel's newest body while the cloud
    // serves older ones or none: read as of now, a body from before the write was "the device still reads ON" six minutes after an OFF that
    // had landed, and an older one, from before Charge Now was switched on, was a confirmation of one that had not.
    const readAfterMs = (i.slotsReadAtMs ?? -Infinity) - pv.writtenAtMs;
    const reads = (n: number): boolean | undefined => (readAfterMs > 0 ? i.slots?.find((s) => s.slot === n)?.on : undefined);
    const open = pv.slots.filter((n) => reads(n) !== false); // one the body says nothing of is not confirmed either
    const off = [...pv.off, ...pv.slots.filter((n) => !open.includes(n))];
    if (open.length === 0) {
      state.pendingVerify = null;
      return { kind: 'verified', slots: off };
    }
    state.pendingVerify = { ...pv, slots: open, off };
    const sinceMs = i.nowMs - pv.writtenAtMs;
    // The retry: only while the draw itself, measured at the Cores, goes on. Once it has stopped there is nothing to switch off, and
    // someone may have switched Charge Now on again, for the hours after the peak. None ahead of a storm either, as at the first write.
    if (sinceMs >= FORCE_OFF_RETRY_AFTER_MS && i.verdictActive && !i.stormPrepActive && pv.retries < FORCE_OFF_MAX_RETRIES) {
      state.pendingVerify = { slots: open, off, writtenAtMs: i.nowMs, retries: pv.retries + 1 };
      return { kind: 'retryWrite', slots: open };
    }
    if (sinceMs < (pv.retries > 0 ? 1 : 2) * FORCE_OFF_RETRY_AFTER_MS) return { kind: 'none' }; // an answer can still come
    state.pendingVerify = null;
    const stillOn = readAfterMs >= FORCE_OFF_VERIFY_AFTER_MS ? open.filter((n) => reads(n) === true) : [];
    const retried = pv.retries > 0;
    return stillOn.length > 0 ? { kind: 'verifyFailed', slots: stillOn, retried } : { kind: 'unconfirmed', slots: open, retried };
  }

  // v1.231.0 — nothing is decided on slots that are not read, and the episode is not over: one advice an episode.
  if (i.verdictUnread === true) return { kind: 'none' };

  // ── EPISODE TRACKING. The latch releases only when the condition is gone —
  // verdict inactive, or force-charge no longer ON anywhere. ──
  if (!i.verdictActive || onNow.length === 0) {
    state.episodeLatched = false;
    state.stormHoldLogged = false;
    return { kind: 'none' };
  }
  if (state.episodeLatched) return { kind: 'none' };
  if (i.mode === 'off') return { kind: 'none' };

  // ── STORM HOLD — operator judgment outranks economics. ──
  if (i.stormPrepActive) {
    if (state.stormHoldLogged) return { kind: 'none' };
    state.stormHoldLogged = true;
    return { kind: 'stormHold' };
  }

  const named = onNow.map(({ slot, label }) => ({ slot, label }));
  if (i.mode === 'advisory') {
    state.episodeLatched = true;
    return { kind: 'advise', on: named };
  }

  // supervised
  if (state.actionsToday >= CHARGE_NOW_DAILY_CAP) {
    state.episodeLatched = true; // cap reached: fall back to naming it once
    return { kind: 'advise', on: named };
  }
  state.actionsToday += 1;
  state.episodeLatched = true;
  state.pendingVerify = { slots: named.map((s) => s.slot), off: [], writtenAtMs: i.nowMs, retries: 0 };
  return { kind: 'turnOff', on: named };
}
