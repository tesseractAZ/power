/**
 * chargeCycle.ts — the charge cycle's record: the legs one evening arms, applied in order. PURE:
 * every clock is an argument, nothing here reads a file or writes a device.
 *
 * THE LEGS. A cycle belongs to the plan date (YYYY-MM-DD) that armed it and holds one or two legs
 * (chargeWindows.chooseChargeCycle): today's single overnight cost leg, or, in a winter mid-day
 * cycle, a resilience-only overnight BACKUP leg followed by the super off-peak COST leg. Each leg is
 * the per-night actuation record (nightChargeActuator.NightActuationState) plus what names it
 * (ChargeLegFields), so every per-night rule — one apply, one ON, the write-ahead intent, the
 * readback ladders, the on-peak guard — holds per leg. Only one leg is ACTIVE at a time: the one
 * the actuator ticks drive.
 *
 * THE FILE. One JSON object (`.night-charge-actuation.json`): the active leg at the top level, in
 * the shape every release since v1.50.0 reads, plus `pendingLegs` (legs armed and not yet active —
 * they have written nothing) and `trailing` (see below). A release from before the cycle record
 * (v1.187, v1.188) reads the top level and ignores the rest: rolled back, it still finds, reverts
 * and switches off the active leg. What it drops is a pending leg (never written: dropping it can
 * only cancel a write) and a trailing leg (only the verification of a force-charge OFF already
 * due). A file it writes back reads here as a one-leg cycle.
 *
 * PROMOTION. When the active leg is resolved (legResolved) the first pending leg becomes active.
 * One predicate gates it, built on the same open-item check that refuses an arm
 * (nightChargeActuator.armOpenItem): a leg is resolved when it is finished (cancelled, restored,
 * settled as someone else's reserve, or past its apply window with no write), holds nothing of
 * ours (armOpenItem), and its restore and force-charge OFF have read back. An unconfirmed write
 * therefore blocks promotion, and the active leg's ADOPT can still revert it; a leg still
 * unresolved when the next one's apply window passes makes that one MISSED (missedApplyDue).
 *
 * TRAILING. A backup leg is reserve-only, so a prior leg whose only open item is a force-charge
 * OFF not yet verified does not stop it arming: that leg moves to `trailing`, which keeps its OFF
 * verification, its re-sends and its ceiling restore, and the cost leg waits for it to resolve.
 *
 * With one leg — every cycle the add-on arms until the mid-day switch — the record is the per-night
 * record it always was: armCycle arms exactly what armFromPlan arms and refuses exactly what it
 * refuses, nothing is pending or trailing, and the drift attribution of the overnight leg is the
 * one it always had (legDriftActive), but for a night whose reserve settled as someone else's (the
 * foreign rule, R1): a change of their value is theirs.
 */
import {
  APPLY_LATE_MS, APPLY_VERIFY_AFTER_MS, FOREIGN_RESERVE_SETTLE_MS, RESERVE_WRITE_MAX_PCT, RESERVE_WRITE_MIN_PCT,
  armFromPlan, armOpenItem, armRefusalReason, coerceActuationState, emptyActuationState, isForeignReserveReading, nightUndone, onPeakGuardActive, restoreAsksFirst, revertDueMs, undoGivenUp, undoStillOurs,
  writeWindowEndMs, type ArmablePlan, type NightActuationState,
} from './nightChargeActuator.js';
import {
  forceChargeInFlight, forceChargeLineNightPct, FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS,
  // v1.200.0 (Fix10) — a line night whose start is closed, in the status route's words.
  armedLineStartClosed, lineStartClosedWords, lineAboveReserveWords, type ForceChargeGates, type LineClosure,
} from './nightForceCharge.js';
import type { ChargeLegRole, ChargeWindowKind } from './chargeWindows.js';

/** What names a leg, beside its per-night actuation record. */
export interface ChargeLegFields {
  /** The leg's role: the cost buy, or the resilience-only outage backup ahead of a mid-day one. */
  leg: ChargeLegRole;
  /** The tariff window it charges in. */
  windowKind: ChargeWindowKind;
  /** The level the evening announcement named — the consent ceiling a morning refresh may lower,
   *  never raise. null on a record armed before the cycle record. */
  announcedLevelPct: number | null;
  /** The expected draw the evening announcement named, kWh. */
  announcedExpectedKwh: number | null;
  /** v1.213.2 — the evening announcement said the window closes before the level it named: the spoken notice's "toward" ("which
   *  ends before it gets there", nightChargeAdvisor.chargeEndsShortOfLevel). The push words its own "toward" by chargeIsWindowBound,
   *  which agrees on every night with no line walk, the only nights this is read. The morning summary then states the close without
   *  calling it a low finish (notify.ts lowFinish). null on a record armed before it, which is judged as before. */
  announcedWindowBound: boolean | null;
  /** When the morning refresh re-planned this leg (stamped before any push). */
  refreshedAtMs: number | null;
  /** When the missed-apply info push went for this leg (once). */
  missedApplyPushedAtMs: number | null;
  /** v1.227.0 — the reserve as that push read it, where it already stood at or above the write's target (nothingWasToRaise). Absent otherwise. */
  nothingToRaisePct?: number;
}

/** One leg: the per-night actuation record plus its name. */
export type ChargeLegState = NightActuationState & ChargeLegFields;

/** A cycle: the active leg, the legs after it, and the prior leg still verifying its OFF. */
export interface ChargeCycleState {
  active: ChargeLegState;
  pendingLegs: ChargeLegState[];
  trailing: ChargeLegState | null;
}

/** The file's cycle version (absent on every file written before the cycle record). */
export const CYCLE_FILE_VERSION = 2;
/** At most this many pending legs are read back from a file (a cycle has at most two legs). */
export const MAX_PENDING_LEGS = 3;

/** The name a record armed before the cycle record carries: the overnight cost leg. */
export const LEGACY_LEG_FIELDS: Readonly<ChargeLegFields> = Object.freeze({
  leg: 'cost', windowKind: 'overnight',
  announcedLevelPct: null, announcedExpectedKwh: null, announcedWindowBound: null, refreshedAtMs: null, missedApplyPushedAtMs: null,
});

export function emptyLegState(): ChargeLegState {
  return { ...emptyActuationState(), ...LEGACY_LEG_FIELDS };
}

export function emptyCycle(): ChargeCycleState {
  return { active: emptyLegState(), pendingLegs: [], trailing: null };
}

/**
 * A record with its name: `s`'s own leg fields when it has them, else `fields`, else the legacy
 * overnight cost leg. Every actuation write in index.ts spreads the active record, so its name
 * rides along; a record built fresh (emptyActuationState, armFromPlan) takes the defaults. PURE.
 */
export function asChargeLeg(s: NightActuationState & Partial<ChargeLegFields>, fields: Partial<ChargeLegFields> = {}): ChargeLegState {
  return {
    ...s,
    leg: s.leg ?? fields.leg ?? LEGACY_LEG_FIELDS.leg,
    windowKind: s.windowKind ?? fields.windowKind ?? LEGACY_LEG_FIELDS.windowKind,
    announcedLevelPct: s.announcedLevelPct !== undefined ? s.announcedLevelPct : fields.announcedLevelPct ?? null,
    announcedExpectedKwh: s.announcedExpectedKwh !== undefined ? s.announcedExpectedKwh : fields.announcedExpectedKwh ?? null,
    announcedWindowBound: s.announcedWindowBound !== undefined ? s.announcedWindowBound : fields.announcedWindowBound ?? null,
    refreshedAtMs: s.refreshedAtMs !== undefined ? s.refreshedAtMs : fields.refreshedAtMs ?? null,
    missedApplyPushedAtMs: s.missedApplyPushedAtMs !== undefined ? s.missedApplyPushedAtMs : fields.missedApplyPushedAtMs ?? null,
  };
}

/** The leg's role from a record (a record from before the cycle record is the cost leg). PURE. */
export function legRoleOf(s: Partial<Pick<ChargeLegFields, 'leg'>>): ChargeLegRole {
  return s.leg ?? 'cost';
}

/* ── the file ─────────────────────────────────────────────────────────────── */

/**
 * One leg read back. The per-night fields go through coerceActuationState (a malformed record is
 * idle; a plausible applied write is kept). The name fails closed: no `leg` is the legacy cost
 * leg; a `leg` that is neither role reads as the backup, which never force-charges. PURE.
 */
export function coerceLegState(raw: unknown): ChargeLegState {
  const base = coerceActuationState(raw);
  const o = raw != null && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  const leg: ChargeLegRole = o.leg === undefined || o.leg === 'cost' ? 'cost' : 'backup';
  const windowKind: ChargeWindowKind = o.windowKind === 'super_off_peak' ? 'super_off_peak' : 'overnight';
  return {
    ...base, leg, windowKind,
    announcedLevelPct: num(o.announcedLevelPct),
    announcedExpectedKwh: num(o.announcedExpectedKwh),
    announcedWindowBound: typeof o.announcedWindowBound === 'boolean' ? o.announcedWindowBound : null,
    refreshedAtMs: num(o.refreshedAtMs),
    missedApplyPushedAtMs: num(o.missedApplyPushedAtMs),
    ...(num(o.nothingToRaisePct) != null ? { nothingToRaisePct: num(o.nothingToRaisePct)! } : {}),
  };
}

/**
 * The cycle read back from the file (restart path). PURE. The top level is the active leg — every
 * file written since v1.50.0 is a one-leg cycle. A pending leg must belong to the active leg's plan
 * date (it was armed with it); one that does not, or reads idle, is dropped — a pending leg has
 * written nothing, so dropping it can only cancel a write. A trailing leg is kept when it reads as
 * a record at all (it may hold a force-charge to switch off).
 */
export function coerceCycle(raw: unknown): ChargeCycleState {
  const active = coerceLegState(raw);
  const o = raw != null && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const pendingLegs = Array.isArray(o.pendingLegs)
    ? o.pendingLegs.map(coerceLegState).filter((l) => l.day != null && l.day === active.day).slice(0, MAX_PENDING_LEGS)
    : [];
  const t = o.trailing != null ? coerceLegState(o.trailing) : null;
  return { active, pendingLegs, trailing: t != null && t.day != null ? t : null };
}

/** The file's JSON object: the active leg at the top level (the v1 shape), then the cycle. PURE. */
export function serializeCycle(c: ChargeCycleState): Record<string, unknown> {
  return { ...c.active, cycleVersion: CYCLE_FILE_VERSION, pendingLegs: c.pendingLegs, trailing: c.trailing };
}

/* ── resolution and promotion ─────────────────────────────────────────────── */

/**
 * A leg is FINISHED: idle, cancelled, restored, settled as someone else's reserve, or past its apply
 * window (decideActuation's APPLY_LATE_MS) with no write applied. PURE.
 * v1.200.1 — a stood leg rides past its apply window: it finishes at the add-on's close (writeWindowEndMs). A grid loss (gridLostAtMs) ends
 * it at once, stamped or not, as a written leg finishes at its abort: no write and no ride can follow it, inside the apply window too.
 */
export function legFinished(s: NightActuationState, nowMs: number): boolean {
  if (s.day == null) return true;
  if (s.cancelled || s.revertedAtMs != null || s.foreignSettledAtMs != null || s.gridLostAtMs != null) return true;
  if (s.reserveStandingAtMs != null) {
    const closeMs = writeWindowEndMs(s);
    return closeMs == null || nowMs >= closeMs;
  }
  return s.appliedAtMs == null && s.windowStartMs != null && nowMs > s.windowStartMs + APPLY_LATE_MS;
}

/**
 * legResolved — the one predicate that lets the next leg go (plan §3.2). PURE. All of:
 *  1. the leg is finished (legFinished);
 *  2. it holds nothing of ours on the device (armOpenItem — armFromPlan's own refusal, which
 *     arming the next cycle reads too): no applied write unrestored, no force-charge ON with its
 *     OFF unverified, no attempted write confirmed neither way (a live reading of the
 *     attempt-time baseline proves an attempt never landed);
 *  3. an applied write's restore has read back (or the reserve settled as someone else's); a
 *     force-charge's OFF has read back (condition 2 already asks it: armOpenItem's second item).
 * The panel's force-charge ceiling is not a condition: as armFromPlan has done since v1.165.0, an
 * original not yet restored travels on to the next leg (carryCeilingPrior), which restores it.
 */
export function legResolved(s: NightActuationState, nowMs: number, liveReservePct: number | null): boolean {
  if (s.day == null) return true;
  if (!legFinished(s, nowMs)) return false;
  if (armOpenItem(s, liveReservePct) != null) return false; // includes a force-charge OFF not read back
  return !(s.appliedAtMs != null && s.revertVerifiedAtMs == null && s.foreignSettledAtMs == null);
}

/** The panel's force-charge ceiling original is still to be restored on this record. PURE. */
export function ceilingRestorePending(s: NightActuationState): boolean {
  return s.forceChargeCeilingPriorPct != null && s.forceChargeCeilingRestoredAtMs == null;
}

/** v1.227.0 — and it is still put back with night charging switched off, as the reserve is (nightChargeActuator.reserveUndoDue): the safety tick
 *  went on only while slots of ours were on, and the panel kept the night's 80 % as the limit of its own Charge Now. PURE. */
export function ceilingUndoDue(s: NightActuationState, nowMs: number): boolean {
  return ceilingRestorePending(s) && undoStillOurs(s, nowMs);
}

/**
 * A trailing leg is done: its force-charge OFF has read back, and its ceiling original is restored
 * or no longer being attempted (the restore's attempts are spent — it then travels on). PURE.
 */
export function trailingResolved(t: NightActuationState): boolean {
  if (forceChargeInFlight(t)) return false;
  return !ceilingRestorePending(t) || t.forceChargeCeilingRestoreAttempts >= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS;
}

/** `to` with the panel's ceiling original `from` still owes, when `to` carries none: the restore
 *  travels on with it, with a fresh budget (as armFromPlan carries it to the next night). PURE. */
export function carryCeilingPrior<T extends NightActuationState>(from: NightActuationState, to: T): T {
  if (!ceilingRestorePending(from) || to.forceChargeCeilingPriorPct != null) return to;
  return { ...to, forceChargeCeilingPriorPct: from.forceChargeCeilingPriorPct, forceChargeCeilingRestoredAtMs: null,
    forceChargeCeilingRestoreAttempts: 0, forceChargeCeilingRestoreLastAttemptMs: null };
}

/** What one cycle tick changed (promoteCycle). */
export interface CycleStep {
  cycle: ChargeCycleState;
  /** The trailing leg that resolved and left the cycle, if any. */
  trailingDone: ChargeLegState | null;
  /** The leg that left (resolved) and the one now active, when a promotion happened. */
  promoted: { from: ChargeLegState; to: ChargeLegState } | null;
}

/**
 * The cycle's own step, before the actuator steps of a tick. PURE. A trailing leg that has resolved
 * leaves (its unrestored ceiling original, if any, travels to the active leg). Then, while legs are
 * pending, the active leg's resolution promotes the first of them — never while a trailing leg is
 * still open, and never while the active leg's missed-apply push is still due: a leg whose apply
 * window passed with no write is resolved at the same instant its push falls due, and promoted
 * first it would leave the cycle unannounced (the push step reads the cycle's legs). null when
 * nothing changes.
 */
export function promoteCycle(c: ChargeCycleState, nowMs: number, liveReservePct: number | null): CycleStep | null {
  let cycle = c;
  let trailingDone: ChargeLegState | null = null;
  if (cycle.trailing != null && trailingResolved(cycle.trailing)) {
    trailingDone = cycle.trailing;
    const active = cycle.active.day != null ? carryCeilingPrior(trailingDone, cycle.active) : cycle.active;
    cycle = { ...cycle, active, trailing: null };
  }
  let promoted: CycleStep['promoted'] = null;
  if (cycle.pendingLegs.length > 0 && cycle.trailing == null && legResolved(cycle.active, nowMs, liveReservePct)
      && !missedApplyDue(cycle.active, nowMs)) {
    const [next, ...rest] = cycle.pendingLegs;
    const to = carryCeilingPrior(cycle.active, next);
    promoted = { from: cycle.active, to };
    cycle = { active: to, pendingLegs: rest, trailing: null };
  }
  return trailingDone == null && promoted == null ? null : { cycle, trailingDone, promoted };
}

/**
 * Where blind force-charge OFF re-sends for `leg` stop at the latest (nightForceCharge
 * blindResendStopMs): the open of the next window a force-charge of ours may run in after `leg`
 * closes. That is the first COST leg among `after` (the legs behind it in the cycle) opening at or
 * after `leg`'s close — a backup leg never force-charges, so an OFF sent inside its window can cut
 * nothing of ours — and with none, the latest plan's window when it opens at or after the close
 * (the next evening's arm). null when there is neither. With one leg nothing is behind it, and this
 * is the plan's window alone, as the force-charge step has bounded it since the on-peak guard. PURE.
 */
export function nextForceChargeOpenMs(
  leg: Pick<NightActuationState, 'windowEndMs'>,
  after: readonly ChargeLegState[],
  planWindowStartMs: number | null | undefined,
): number | null {
  const end = leg.windowEndMs;
  if (end == null) return null;
  const next = after.find((l) => l.day != null && l.leg === 'cost' && l.windowStartMs != null && l.windowStartMs >= end);
  if (next != null) return next.windowStartMs;
  return planWindowStartMs != null && planWindowStartMs >= end ? planWindowStartMs : null;
}

/* ── arming ───────────────────────────────────────────────────────────────── */

/** One leg the evening job asks to arm: its name and the plan it is armed from. */
export interface LegCandidate {
  role: ChargeLegRole;
  kind: ChargeWindowKind;
  plan: ArmablePlan;
  /** Force-charge enabled for this leg (index.ts forceChargeOn(role)); a backup leg never is. */
  forceChargeEnabled?: boolean;
  /** v1.200.0 — the outage-line force-charge enabled for this leg (index.ts lineForceChargeOn(role)); a
   *  backup leg never is. */
  lineForceChargeEnabled?: boolean;
  /** The on-peak start after the leg's window open (chargeWindows.nextOnPeakStartMs). */
  nextOnPeakStartMs?: number | null;
  announcedLevelPct?: number | null;
  announcedExpectedKwh?: number | null;
  announcedWindowBound?: boolean | null;
}

export interface ArmCycleResult {
  /** The cycle to persist once the announcement is delivered; null when no leg arms (the record
   *  in place then stays, as an unarmed evening has always left it). */
  cycle: ChargeCycleState | null;
  /** The legs armed, in order (cycle.active, then cycle.pendingLegs). */
  legs: ChargeLegState[];
  /** Each leg that did not arm, with armRefusalReason's words. */
  refused: Array<{ role: ChargeLegRole; reason: string }>;
  /** The prior leg moved to `trailing` so a backup leg could arm over its unverified OFF. */
  trailingFrom: ChargeLegState | null;
}

/** The prior leg's only open item is a force-charge OFF not yet verified: its reserve is restored
 *  (or someone else's) and no attempt is unconfirmed. PURE. */
export function onlyForceChargeOffOpen(prev: NightActuationState, liveReservePct: number | null): boolean {
  if (!forceChargeInFlight(prev)) return false;
  return armOpenItem({ ...prev, forceChargeOnAtMs: null }, liveReservePct) == null;
}

/**
 * armCycle — arm an evening's legs against the cycle in place (plan §3.2). PURE; index.ts persists
 * the result only once an announcement channel has delivered it.
 *  - A trailing leg still open refuses the cycle (one trailing leg at a time).
 *  - The first leg is armed by armFromPlan against the active leg in place, so it refuses exactly
 *    what armFromPlan refuses and carries the ceiling original armFromPlan carries — EXCEPT that a
 *    backup first leg (reserve-only) arms over a prior leg whose only open item is an unverified
 *    force-charge OFF: that leg moves to `trailing`, keeping its OFF and its ceiling restore.
 *  - Any other open item refuses every leg, with the same words.
 *  - Later legs arm from an empty record (the open-item check is the cycle's, made once); the
 *    first leg that arms carries the ceiling original, so one leg owns its restore.
 *  - A backup leg never force-charges: its ceiling is null, it carries no outage line (v1.200.0), and
 *    force-charge never rides it.
 * With one cost leg this is armFromPlan / armRefusalReason against the active leg, unchanged.
 */
export function armCycle(
  prev: ChargeCycleState,
  day: string,
  candidates: readonly LegCandidate[],
  nowMs: number,
  liveReservePct: number | null,
): ArmCycleResult {
  const refused: ArmCycleResult['refused'] = [];
  if (prev.trailing != null && !trailingResolved(prev.trailing)) {
    const why = `the ${prev.trailing.day ?? 'a previous night'} force-charge was switched ON and its OFF has not verified`;
    for (const c of candidates) refused.push({ role: c.role, reason: why });
    return { cycle: null, legs: [], refused, trailingFrom: null };
  }
  // The record armFromPlan checks the next leg against: the active leg in place until a leg arms
  // (its open items refuse every leg), then an empty one (the first armed leg carries the ceiling).
  let carrier: NightActuationState = prev.active;
  let trailingFrom: ChargeLegState | null = null;
  const legs: ChargeLegState[] = [];
  candidates.forEach((c, i) => {
    const backup = c.role === 'backup';
    const plan: ArmablePlan = backup ? { ...c.plan, costCeilingSocPct: null, forceChargeLine: null } : c.plan;
    const fc = backup ? false : c.forceChargeEnabled;
    const lineFc = backup ? false : c.lineForceChargeEnabled;
    // The trailing exception: only when the backup itself arms. A backup that does not leaves the
    // open item in place, and every later leg is refused on it.
    const over = i === 0 && backup && onlyForceChargeOffOpen(prev.active, liveReservePct) ? emptyActuationState() : carrier;
    const armed = armFromPlan(over, day, plan, nowMs, liveReservePct, fc, c.nextOnPeakStartMs, lineFc);
    if (armed == null) {
      refused.push({ role: c.role, reason: armRefusalReason(over, plan, nowMs, liveReservePct) ?? 'the plan does not arm' });
      return;
    }
    if (over !== carrier) trailingFrom = prev.active;
    legs.push(asChargeLeg(armed, {
      leg: c.role, windowKind: c.kind,
      announcedLevelPct: c.announcedLevelPct ?? null, announcedExpectedKwh: c.announcedExpectedKwh ?? null,
      announcedWindowBound: c.announcedWindowBound ?? null,
    }));
    carrier = emptyActuationState();
  });
  if (legs.length === 0) return { cycle: null, legs, refused, trailingFrom: null };
  // A trailing leg that resolved is done; its unrestored ceiling original goes with the first leg.
  if (prev.trailing != null) legs[0] = carryCeilingPrior(prev.trailing, legs[0]);
  return {
    cycle: { active: legs[0], pendingLegs: legs.slice(1), trailing: trailingFrom },
    legs, refused, trailingFrom,
  };
}

/**
 * The armed cycle as it is persisted once delivered: armCycle's result with its trailing leg re-read
 * from the record in place. The evening job awaits the announcement between the arm and the
 * persist, and the actuator ticks in between may advance the leg armCycle moved to `trailing` (its
 * OFF read back, a re-send or a page stamped); persisting the arm-time copy would erase that. Only
 * the same leg is taken — same plan date and window — otherwise the arm-time copy stands. With one
 * leg nothing trails, and the cycle is persisted exactly as armed. PURE.
 */
export function withLiveTrailing(armed: ChargeCycleState, liveActive: ChargeLegState): ChargeCycleState {
  const t = armed.trailing;
  if (t == null || liveActive.day == null || liveActive.day !== t.day || liveActive.windowStartMs !== t.windowStartMs) return armed;
  return { ...armed, trailing: liveActive };
}

/**
 * The rule the evening job has stamped a prior arm 'superseded' by since v1.79.0: an earlier evening's, neither applied nor attempted,
 * with a target (Saturday's arm for the Monday window Sunday re-arms). PURE. v1.200.0 (Fix10 review 1) — not a leg whose missed push
 * went: its window passed, no later arm shares it, and the stamp would replace the 'missed — ' disposition, the only evidence the
 * strike rule has of a night whose write never went (nightChargeGate lineWriteNeverHeld: a row with a line ask; v1.227.0 stamps every
 * leg). v1.200.1 — nor a leg whose reserve stood, or that read the grid lost where the stamp would
 * have gone: its window was its own, and the stamp would replace the disposition the strike rule grades it by (lineReserveStood).
 */
export function priorArmSuperseded(
  a: Pick<ChargeLegState, 'day' | 'appliedAtMs' | 'applyAttemptedAtMs' | 'targetPct' | 'missedApplyPushedAtMs'>
    & Partial<Pick<ChargeLegState, 'reserveStandingAtMs' | 'gridLostAtMs'>>,
  today: string,
): boolean {
  return a.day != null && a.day !== today && a.appliedAtMs == null && a.applyAttemptedAtMs == null && a.reserveStandingAtMs == null
    && a.gridLostAtMs == null && a.targetPct != null && a.missedApplyPushedAtMs == null;
}

/**
 * The prior legs a newly armed cycle replaces without their having written anything (the
 * supersede stamp, plan §3.2 "Supersede compares legs"). PURE.
 *  - the active leg, by that rule (priorArmSuperseded);
 *  - a pending leg whose apply window has not passed.
 * `sharedWindow` = a leg of the new cycle has the same window.
 */
export function supersededLegs(
  prev: ChargeCycleState,
  next: readonly ChargeLegState[],
  today: string,
  nowMs: number,
): Array<{ leg: ChargeLegState; sharedWindow: boolean }> {
  const shares = (l: ChargeLegState): boolean => next.some((n) => n.windowStartMs === l.windowStartMs && n.windowEndMs === l.windowEndMs);
  const out: Array<{ leg: ChargeLegState; sharedWindow: boolean }> = [];
  const a = prev.active;
  if (priorArmSuperseded(a, today)) out.push({ leg: a, sharedWindow: shares(a) });
  for (const p of prev.pendingLegs) {
    if (p.day == null || p.day === today || p.applyAttemptedAtMs != null || p.appliedAtMs != null) continue;
    if (p.windowStartMs != null && nowMs > p.windowStartMs + APPLY_LATE_MS) continue;
    out.push({ leg: p, sharedWindow: shares(p) });
  }
  return out;
}

/* ── the owner's cancel ───────────────────────────────────────────────────── */

export type CancelLegResult =
  | { ok: true; cycle: ChargeCycleState; leg: ChargeLegState; where: 'active' | 'pending' }
  | { ok: false; error: string };

/**
 * POST /api/night-charge/cancel, by leg (plan §5 "API"). PURE.
 *  - `req` null (no leg named): the cost leg, wherever it is — active or pending — else the active
 *    leg. With one leg that is the active leg, as the route has always cancelled.
 *  - `req` 'cost' / 'backup': that leg, or a 409 when the cycle has none.
 * The pending legs are looked at before any 409: at 05:02 the backup leg has just reverted and the
 * cost leg is still pending, and "already completed" would answer for the wrong leg. A leg already
 * restored, or settled as someone else's reserve, has nothing left to cancel (409, the route's own
 * words). Cancelling a pending leg disarms it; cancelling the active leg disarms it before its write
 * and restores it (on the next tick) after.
 */
export function cancelLeg(c: ChargeCycleState, req: ChargeLegRole | null): CancelLegResult {
  const legs: Array<{ leg: ChargeLegState; where: 'active' | 'pending'; i: number }> = [];
  if (c.active.day != null) legs.push({ leg: c.active, where: 'active', i: -1 });
  c.pendingLegs.forEach((leg, i) => legs.push({ leg, where: 'pending', i }));
  const target = req == null
    ? legs.find((l) => l.leg.leg === 'cost') ?? legs.find((l) => l.where === 'active')
    : legs.find((l) => l.leg.leg === req);
  if (target == null) {
    return { ok: false, error: req === 'backup' ? 'no outage backup is armed' : 'no supervised write is armed' };
  }
  const s = target.leg;
  // v1.228.0 — a daytime charge is not tonight's.
  const whose = s.windowKind === 'super_off_peak' ? 'this charge’s' : 'tonight’s';
  if (s.revertedAtMs != null) return { ok: false, error: `${whose} write already completed and reverted` };
  // v1.200.1 — a stood night names neither the app nor a write: the add-on's own floor route lands here too, and no write went.
  if (s.foreignSettledAtMs != null && s.reserveStandingAtMs != null) {
    return { ok: false, error: `the reserve was changed to ${s.foreignReservePct ?? '?'}% after it read the night’s target; nothing of tonight’s is left to cancel` };
  }
  if (s.foreignSettledAtMs != null) {
    return { ok: false, error: `the reserve was set to ${s.foreignReservePct ?? '?'}% outside the add-on; nothing of ${whose} write is left to cancel` };
  }
  const leg: ChargeLegState = { ...s, cancelled: true };
  const cycle: ChargeCycleState = target.where === 'active'
    ? { ...c, active: leg }
    : { ...c, pendingLegs: c.pendingLegs.map((p, i) => (i === target.i ? leg : p)) };
  return { ok: true, cycle, leg, where: target.where };
}

/** The leg a cancel request names: 'cost' or 'backup'; null for none; undefined for an invalid
 *  value (the route answers 400). PURE. */
export function parseCancelLeg(body: unknown): ChargeLegRole | null | undefined {
  const leg = body != null && typeof body === 'object' ? (body as Record<string, unknown>).leg : undefined;
  if (leg === undefined || leg === null) return null;
  return leg === 'cost' || leg === 'backup' ? leg : undefined;
}

/* ── status ───────────────────────────────────────────────────────────────── */

export type LegStatusState =
  | 'idle' | 'armed' | 'cancelled' | 'applied' | 'restoring' | 'completed' | 'foreign' | 'missed' | 'unconfirmed' | 'forceChargeOff';

/** One leg as /api/night-charge/status serves it in `legs[]`. */
export interface LegStatus {
  leg: ChargeLegRole;
  windowKind: ChargeWindowKind;
  position: 'active' | 'pending' | 'trailing';
  state: LegStatusState;
  day: string | null;
  windowStartMs: number | null;
  windowEndMs: number | null;
  /** The write moment, which is the cancel deadline (APPLY_LEAD_MS is 0). */
  cancelDeadlineMs: number | null;
  targetPct: number | null;
  priorReservePct: number | null;
  announcedLevelPct: number | null;
  announcedExpectedKwh: number | null;
  cancelled: boolean;
  appliedAtMs: number | null;
  revertedAtMs: number | null;
  revertVerifiedAtMs: number | null;
  foreignSettledAtMs: number | null;
  forceChargeOnAtMs: number | null;
  forceChargeOffVerifiedAtMs: number | null;
}

/** A leg's state in one word. PURE. */
export function legStatusState(s: NightActuationState, nowMs: number): LegStatusState {
  if (s.day == null) return 'idle';
  if (s.foreignSettledAtMs != null) return 'foreign';
  if (s.revertedAtMs != null) {
    if (s.revertVerifiedAtMs == null && s.appliedAtMs != null) return 'restoring';
    return forceChargeInFlight(s) ? 'forceChargeOff' : 'completed';
  }
  if (s.appliedAtMs != null) return s.cancelled ? 'restoring' : 'applied';
  if (forceChargeInFlight(s)) return 'forceChargeOff';
  if (s.cancelled) return 'cancelled';
  // v1.200.1 — a stood leg has no write to miss, and none to complete: done when it finishes (legFinished), never 'armed' with a Cancel. A grid
  // loss where its stamp would have gone is that leg too, finished from its own tick.
  if (s.reserveStandingAtMs != null || s.gridLostAtMs != null) return legFinished(s, nowMs) ? 'completed' : 'armed';
  if (applyWindowPassed(s, nowMs)) return s.applyAttemptedAtMs == null ? 'missed' : 'unconfirmed'; // v1.227.0 — 'armed' until then only
  return 'armed';
}

/** v1.200.0 (Fix10) — the status route's words for a line night whose start is closed (armedLineStartClosed): the banner names why in
 *  place of "write armed", and keeps its Cancel only while something can still come of the write (a leg 'missed' has neither a write
 *  to stop nor an attempt to adopt). `{}` on any other night, so its status is as it was. PURE. */
export function lineStartClosedStatus(
  s: NightActuationState, nowMs: number, gates: ForceChargeGates,
): { lineStartClosed?: { text: string; cancel: boolean } } {
  const closed = armedLineStartClosed(s, nowMs, gates);
  if (closed == null) return {};
  const words = lineStartClosedWords(lineAboveReserveWords(forceChargeLineNightPct(s)!, 'the ', ' outage line'), closed.why);
  const state = legStatusState(s, nowMs);
  // v1.200.1 — nor a stood leg that has finished, nor one a grid loss ended before any stamp: nothing of it is left to cancel.
  return { lineStartClosed: { text: `${words.charAt(0).toUpperCase()}${words.slice(1)}.`, cancel: state !== 'missed' && !(state === 'completed' && (s.reserveStandingAtMs != null || s.gridLostAtMs != null)) } };
}

/** v1.200.0 (Fix10 review 1) — the status route's word for a write the cloud acknowledged and the panel has not read back, on a line
 *  night: the banner says so, never "raised" (the 2026-08-16 phantom write: the push says the reserve never moved). Its words hold in the
 *  apply's normal grace too. `{}` on any other night, so its status is as it was. PURE. */
export function lineWriteUnreadStatus(
  s: Pick<ChargeLegState, 'appliedAtMs' | 'applyVerifiedAtMs' | 'forceChargeLineAskPct' | 'forceChargeLinePct'>,
): { lineWriteUnread?: true } {
  return s.appliedAtMs != null && s.applyVerifiedAtMs == null && forceChargeLineNightPct(s) != null ? { lineWriteUnread: true } : {};
}

/**
 * v1.200.0 (Fix10 review 1) — no evening job can still arm a window opening at `windowStartMs`. PURE. The job fires once a site day,
 * at `fireMin`; `consumed` is today's latched, or its cutoff passed (eveningCutoffMin: at the open at the latest). Its next run is then
 * tomorrow's, else today's, and a job that fires at or after the open cannot arm that window. The weekend's shared Monday window keeps Sunday's job on Saturday
 * evening; past midnight inside a window the new day's job fires after that window opened. A clock change moves a fire by an hour,
 * which this does not read: what a true here discloses, that no write is armed, holds as it is said.
 */
export function noEveningArmLeft(
  windowStartMs: number, nowMs: number, job: { consumed: boolean; fireMin: number; nowMin: number },
): boolean {
  const fireTodayMs = nowMs + (job.fireMin - job.nowMin) * 60_000;
  return (job.consumed ? fireTodayMs + 24 * 3_600_000 : fireTodayMs) >= windowStartMs;
}

/**
 * v1.200.0 (Fix10 review 1) — what the plan the card and the entities serve reads of the window `windowStartMs`: the active record's
 * closure where it is that window's (armedLineStartClosed); else nothing where any leg of the cycle holds the window (a record with no
 * ask is armedNoLine's, one with a start to come is armed); else, with no evening job left (noEveningArmLeft), 'noArm': the job was
 * missed, held, or refused, nothing re-arms after it, and no later surface knows the night (no record: no missed push, no close
 * account). No write stands behind it. PURE.
 */
export function servedLineClosure(
  c: ChargeCycleState, windowStartMs: number | null, recordClosure: LineClosure | null, noArmLeft: boolean,
): LineClosure | null {
  if (windowStartMs == null) return null;
  if (recordClosure?.windowStartMs === windowStartMs) return recordClosure;
  const legs = [c.active, ...c.pendingLegs, ...(c.trailing != null ? [c.trailing] : [])];
  if (legs.some((l) => l.windowStartMs === windowStartMs)) return null;
  return noArmLeft ? { windowStartMs, why: 'noArm' } : null;
}

/**
 * v1.200.0 (Fix10 review 1) — the one push of a window no record holds: on a served plan that claims no force-charge for its line for
 * that reason (`plan`, disclosed 'startClosed' by a 'noArm' closure: a write mode, a charge plan, a line above the reserve), once a
 * window (`pushedWindowStartMs`, the latch's), and not where the evening's push already said so (`refusal`, servedArmRefusal). PURE.
 */
export function lineNotArmedPushDue(
  closure: LineClosure | null,
  plan: { cushionEnvelopeReason?: string | null; cushionLineSocPct?: number | null; window: { startMs: number; endMs: number } | null } | null,
  pushedWindowStartMs: number | null,
  refusal: string | null,
): { windowStartMs: number; windowEndMs: number; linePct: number } | null {
  if (closure?.why !== 'noArm' || plan == null || plan.cushionEnvelopeReason !== 'startClosed') return null;
  const w = plan.window;
  const linePct = plan.cushionLineSocPct;
  if (w == null || linePct == null || refusal != null || pushedWindowStartMs === w.startMs) return null;
  return { windowStartMs: w.startMs, windowEndMs: w.endMs, linePct };
}

/** The cycle's legs in order — trailing (if any), active, pending — for the status route. PURE. */
export function cycleLegsStatus(c: ChargeCycleState, nowMs: number): LegStatus[] {
  const one = (s: ChargeLegState, position: LegStatus['position']): LegStatus => ({
    leg: s.leg, windowKind: s.windowKind, position, state: legStatusState(s, nowMs), day: s.day,
    windowStartMs: s.windowStartMs, windowEndMs: s.windowEndMs, cancelDeadlineMs: s.windowStartMs,
    targetPct: s.targetPct, priorReservePct: s.priorReservePct,
    announcedLevelPct: s.announcedLevelPct, announcedExpectedKwh: s.announcedExpectedKwh,
    cancelled: s.cancelled, appliedAtMs: s.appliedAtMs, revertedAtMs: s.revertedAtMs,
    revertVerifiedAtMs: s.revertVerifiedAtMs, foreignSettledAtMs: s.foreignSettledAtMs,
    forceChargeOnAtMs: s.forceChargeOnAtMs, forceChargeOffVerifiedAtMs: s.forceChargeOffVerifiedAtMs,
  });
  const out: LegStatus[] = [];
  if (c.trailing != null) out.push(one(c.trailing, 'trailing'));
  if (c.active.day != null) out.push(one(c.active, 'active'));
  for (const p of c.pendingLegs) out.push(one(p, 'pending'));
  return out;
}

/* ── settings-drift attribution, per leg (plan §4.6) ──────────────────────── */

/** A reserve change confirmed this long after our restore is still ours (settings-drift confirms a
 *  change a poll or two after the panel takes it). */
export const DRIFT_TAIL_MS = 15 * 60_000;
/** A mid-day leg's write is ours from this long before its window opens. */
export const DRIFT_LEAD_MS = 10 * 60_000;

/**
 * Whether a reserve change to this leg's target or restore value is the add-on's own write. PURE.
 *  - The OVERNIGHT leg keeps the rule settings-drift has used since v1.83.0: its write applied and
 *    unrestored, armed and uncancelled, or restored within DRIFT_TAIL_MS (v1.228.0: of the last order of it, which
 *    now goes on for a day; the restore the panel carried out at 8:05 was reported as somebody's) — with one exception R1
 *    adds, a write whose reserve settled as someone else's (foreignSettledAtMs), whose later changes
 *    are theirs. A one-leg night is otherwise attributed exactly as before.
 *  - A MID-DAY leg is armed at 21:30 for a 10:00 write, and a change to its 50% target overnight is
 *    not ours: its write spans are [window open − DRIFT_LEAD_MS, open + APPLY_LATE_MS] (the apply
 *    window, unless cancelled before any attempt) and from its attempt to DRIFT_TAIL_MS after the
 *    last restore attempt — the armed 21:30 → 10:00 span is dropped.
 */
export function legDriftActive(leg: ChargeLegState, nowMs: number): boolean {
  if (leg.day == null) return false;
  if (leg.windowKind === 'overnight') {
    return (leg.appliedAtMs != null && leg.revertedAtMs == null && leg.foreignSettledAtMs == null) ||
      (leg.announcedAtMs != null && leg.appliedAtMs == null && leg.cancelled !== true) ||
      (leg.revertedAtMs != null && nowMs - lastRestoreMs(leg.revertedAtMs, leg.revertLastAttemptMs) < DRIFT_TAIL_MS);
  }
  const open = leg.windowStartMs;
  if (open != null && nowMs >= open - DRIFT_LEAD_MS && nowMs <= open + APPLY_LATE_MS
      && !(leg.cancelled && leg.applyAttemptedAtMs == null)) return true;
  const wrote = leg.appliedAtMs != null || leg.applyAttemptedAtMs != null;
  if (wrote && leg.revertedAtMs == null && leg.foreignSettledAtMs == null) return true;
  return leg.revertedAtMs != null && nowMs - lastRestoreMs(leg.revertedAtMs, leg.revertLastAttemptMs) < DRIFT_TAIL_MS;
}

/** When the restore was last ordered: accepted once, and again for each time the panel did not carry it out. */
const lastRestoreMs = (revertedAtMs: number, again: number | null): number => Math.max(revertedAtMs, again ?? revertedAtMs);

/**
 * A leg that has LEFT the cycle — the leg a promotion moved on from, or a trailing leg done — and
 * when. promoteCycle drops a leg the moment it resolves, which is the tick its restore (or its
 * force-charge OFF) reads back; settings-drift confirms a change only on its second sighting, a
 * drift tick or two later, by when the leg was gone, and the add-on's own restore or OFF was pushed
 * as an external change. A departed leg stays in the drift attribution for DRIFT_TAIL_MS after it
 * left (in memory: a restart in that minute costs at most one such push).
 */
export interface DepartedLeg {
  leg: ChargeLegState;
  leftAtMs: number;
}

/** The departed legs after a cycle step: those still within DRIFT_TAIL_MS of leaving, plus the
 *  legs this step took out (its finished trailing leg, the leg it promoted from). PURE. */
export function departedAfterStep(prev: readonly DepartedLeg[], step: CycleStep | null, nowMs: number): DepartedLeg[] {
  const out = prev.filter((d) => nowMs - d.leftAtMs < DRIFT_TAIL_MS);
  if (step?.trailingDone != null) out.push({ leg: step.trailingDone, leftAtMs: nowMs });
  if (step?.promoted != null) out.push({ leg: step.promoted.from, leftAtMs: nowMs });
  return out;
}

/** The legs that left the cycle less than DRIFT_TAIL_MS ago, latest first. PURE. */
export function recentlyDeparted(departed: readonly DepartedLeg[], nowMs: number): ChargeLegState[] {
  return departed.filter((d) => nowMs - d.leftAtMs < DRIFT_TAIL_MS && nowMs >= d.leftAtMs)
    .sort((a, b) => b.leftAtMs - a.leftAtMs).map((d) => d.leg);
}

/** The leg whose write a reserve change now could be: the first of trailing, active and pending
 *  legs whose drift span is open (legDriftActive), then the legs that left the cycle within
 *  DRIFT_TAIL_MS (recentlyDeparted) whose span is still open; null when none is. With one leg
 *  nothing departs, and this is the overnight leg's rule alone. PURE. */
export function cycleDriftLeg(c: ChargeCycleState, nowMs: number, departed: readonly DepartedLeg[] = []): ChargeLegState | null {
  for (const l of [c.trailing, c.active, ...c.pendingLegs, ...recentlyDeparted(departed, nowMs)]) {
    if (l != null && legDriftActive(l, nowMs)) return l;
  }
  return null;
}

/** The record whose force-charge writes a force-charge change now could be: the trailing leg while
 *  its writes are in flight or recent (`active`, index.ts forceChargeDriftActive), else the active
 *  leg when its are, else a leg that left the cycle within DRIFT_TAIL_MS whose are (the trailing
 *  leg whose OFF read back on the tick it left), else the active leg. PURE. */
export function forceChargeDriftLeg(
  c: ChargeCycleState,
  departed: readonly DepartedLeg[],
  nowMs: number,
  active: (l: NightActuationState) => boolean,
): NightActuationState {
  if (c.trailing != null && active(c.trailing)) return c.trailing;
  if (active(c.active)) return c.active;
  return recentlyDeparted(departed, nowMs).find(active) ?? c.active;
}

/* ── the missed apply (plan §4.8) ─────────────────────────────────────────── */

/** How long after a leg's window closed its missed apply is still said (v1.227.0): one the add-on was down for is news the next day, not next week. */
export const MISSED_APPLY_SAY_FOR_MS = 24 * 3_600_000;

/**
 * A leg's apply window passed with no confirmed write: armed, not cancelled, past windowStartMs + APPLY_LATE_MS, not yet pushed. PURE.
 *
 * v1.227.0 — EVERY leg. It was said for a backup or a mid-day leg (v1.189.0) and for any leg with a line ask (v1.200.0); an ordinary overnight
 * charge that never started, and on every leg with no line ask an attempt the cloud never confirmed, went unsaid: the card read "write armed"
 * through the night, and nothing else speaks (applyFailed needs an accepted write, the declined start a verified one, the summary a restore).
 * The apply stops for good at the end of its window, so an attempt's push falls due once the last one has had its readback grace (a write that
 * landed with its confirmation lost is adopted on its reading first). Not later than MISSED_APPLY_SAY_FOR_MS after the close.
 * v1.200.1 — a leg whose reserve stood missed nothing: no write was due on it. Nor did one that read the grid lost where the stamp would have
 * gone: its own push told the person, and "no write was issued" would give a false cause.
 */
export function missedApplyDue(leg: ChargeLegState, nowMs: number): boolean {
  if (leg.day == null || leg.announcedAtMs == null || leg.cancelled) return false;
  if (leg.missedApplyPushedAtMs != null) return false;
  if (leg.appliedAtMs != null || leg.reserveStandingAtMs != null || leg.gridLostAtMs != null) return false;
  if (leg.applyAttemptedAtMs != null && nowMs - leg.applyAttemptedAtMs < APPLY_VERIFY_AFTER_MS) return false;
  return applyWindowPassed(leg, nowMs) && !(leg.windowEndMs != null && nowMs > leg.windowEndMs + MISSED_APPLY_SAY_FOR_MS);
}

/** Past the last moment a leg's write may go (decideActuation: no late write). PURE. */
function applyWindowPassed(s: Pick<NightActuationState, 'windowStartMs'>, nowMs: number): boolean {
  return s.windowStartMs != null && nowMs > s.windowStartMs + APPLY_LATE_MS;
}

/** v1.227.0 — the status route's words for a charge whose write never went or was never confirmed, once its apply window is over: the banner said
 *  "write armed" to the end of the night. Its Cancel stays while an attempt may still read back and stand (past the close it is taken back at once).
 *  `reservePct`: a fresh reading of the reserve; with none it is not known whether an attempt landed. `lead`: the same in short, which stands where the
 *  card shows the plan's expected charge. `{}` on any other record. PURE. */
export function writeNeverHeldStatus(
  s: NightActuationState & Partial<Pick<ChargeLegState, 'nothingToRaisePct'>>, nowMs: number, reservePct: number | null, featureOn = true,
): { writeNeverHeld?: { text: string; cancel: boolean; lead: string } } {
  if (!featureOn) return {}; // served as cancelled (index.ts, the status route)
  const state = legStatusState(s, nowMs);
  if (state === 'missed' && s.nothingToRaisePct != null && s.targetPct != null) { // as the push said it
    const lead = 'There was nothing to raise';
    return { writeNeverHeld: { text: `${lead}: ${nothingToRaiseReason(s.nothingToRaisePct, s.targetPct)}.`, cancel: false, lead } };
  }
  if (state === 'missed') {
    const lead = 'The charge did not start';
    return { writeNeverHeld: { text: `${lead}: no reserve write was made in the ${APPLY_LATE_MS / 60_000} minutes after its window opened.`, cancel: false, lead } };
  }
  if (state !== 'unconfirmed') return {};
  const closeMs = revertDueMs(s);
  const over = closeMs != null && nowMs >= closeMs;
  const unsaid = 'the EcoFlow cloud did not confirm the reserve write';
  // Past the close a write proven never to have landed is not in the panel, whatever that reads by then (attemptAdoptable): 50% is somebody's own setting.
  if (over && s.attemptUnlandedAtMs != null) return { writeNeverHeld: { text: `The charge did not start: ${unsaid}, and the panel did not take it.`, cancel: false, lead: 'The charge did not start' } };
  const lead = `The charge ${reservePct == null || reservePct === s.targetPct ? 'is not confirmed' : over ? 'did not start' : 'has not started'}`;
  const text = reservePct == null ? `${lead}: ${unsaid}, and the panel is not reporting its reserve.`
    : reservePct === s.targetPct ? `The panel reads ${reservePct}%, a reserve write the EcoFlow cloud did not confirm.`
      : `${lead}: ${unsaid}, and the panel reads ${reservePct}%.`;
  return { writeNeverHeld: { text, cancel: !over, lead } };
}

/** v1.227.0 — how long after its window's close the card says that the restore was given up (restoreWaitsStatus): no later night ends that record. */
export const UNDO_ENDED_SAY_FOR_MS = 7 * 24 * 60 * 60_000;

/**
 * v1.227.0 — what the restore of a cancelled charge still waits for, in the banner's words: "reverts within a minute" stood there for as long as the
 * panel could not be read with night charging switched off (it asks first then: restoreAsksFirst), over a value it does not write over, and in the
 * write path's pause after an order (`pauseMs`). `{}` where it goes within a minute, and on every other record.
 * And, cancelled or not, the end of an undo that never got through (undoGivenUp): `undoEnded` for a week, and with night charging switched off no banner
 * at all (`day: null`) after it or once the panel reads another value than the raise. PURE.
 */
export function restoreWaitsStatus(
  s: NightActuationState, nowMs: number, o: { featureOn: boolean; reservePct: number | null; pauseMs: number },
): { restoreWaits?: string; undoEnded?: string; day?: null } {
  if (undoGivenUp(s, nowMs, o.featureOn)) {
    const from = writeWindowEndMs(s) ?? s.appliedAtMs!;
    // v1.228.0 — with night charging on the record's own words stand again then: the next evening ends it.
    if ((o.reservePct != null && o.reservePct !== s.targetPct) || nowMs > from + UNDO_ENDED_SAY_FOR_MS) return o.featureOn ? {} : { day: null };
    return { undoEnded: `Not restored — the panel has not read the reserve back at ${s.priorReservePct ?? '—'}%, and ${o.featureOn ? 'a day after its window' : 'with night charging switched off'} nothing more is written to it. Set it in the EcoFlow app if it still reads ${s.targetPct}%.` };
  }
  if (!s.cancelled || s.appliedAtMs == null || s.revertedAtMs != null || s.foreignSettledAtMs != null) return {};
  const goes = `Cancelled — the reserve goes back to ${s.priorReservePct ?? '—'}%`;
  if (nightUndone(s, nowMs, o.featureOn) && o.reservePct == null) return { restoreWaits: `${goes} once the panel can be read${o.featureOn ? ', or when the window closes' : ''}.` };
  if (restoreAsksFirst(s, nowMs, nightUndone(s, nowMs, o.featureOn)) && isForeignReserveReading(s, o.reservePct)) {
    return { restoreWaits: `Cancelled — the reserve reads ${o.reservePct}%, which this charge did not set: it is left alone once it has stood for ${FOREIGN_RESERVE_SETTLE_MS / 60_000} minutes.` };
  }
  const last = s.applyLastAttemptMs ?? s.applyAttemptedAtMs;
  return last != null && nowMs - last < o.pauseMs ? { restoreWaits: `${goes} within about ${Math.round(o.pauseMs / 60_000)} minutes.` } : {};
}

/** The missed apply's reason when no guard names one (or the tick could not read them). */
export const MISSED_APPLY_FALLBACK_REASON = `no write was issued in the ${APPLY_LATE_MS / 60_000} minutes after the window opened`;

/** v1.227.0 — an add-on that started this close to the end of the apply window had no first reading and no tick in it: as one that started past it. */
export const MISSED_APPLY_START_GRACE_MS = 2 * 60_000;

/** v1.200.1 — the missed apply's reason on a leg with a line ask whose reserve reads the target at the push: no stamp came, so no reading of
 *  it in the window passed the stamp's checks. Stale for the whole window, or any other of them; these words hold for each. */
export const MISSED_STAND_REASON = `the panel's reserve reading did not reach the add-on with every check clear while the ${APPLY_LATE_MS / 60_000}-minute apply window was open`;

/** What the tick saw, for the missed-apply reason. */
export interface MissedApplyContext {
  /** The leg was still pending: the leg ahead of it (the active leg) had not resolved. */
  blockedBy: ChargeLegState | null;
  mode: 'advisory' | 'supervised' | 'auto';
  vitalsRed: boolean;
  /** v1.227.0 — false: the panel had given no answer of the last minutes, so none of its figures was there to be judged. */
  panelRead?: boolean;
  socCoherent: boolean;
  currentReservePct: number | null;
  /** index.ts multiPanelWriteBlock(): why no panel write is made, or null. */
  panelBlock: string | null;
  /** v1.228.0 — false: the grid reads as lost, and no reserve is raised into that; unless that is no reading of now (`gridGoneNow` false: ActuationTickOpts). */
  gridPresent?: boolean | null;
  gridGoneNow?: boolean;
  liveReservePct?: number | null;
  /** v1.227.0 — when this process began, and that as clock text. */
  startedAtMs?: number | null;
  startedAtText?: string | null;
}

/** The reason on a reserve that already stood where the write would have put it. */
const nothingToRaiseReason = (cur: number, targetPct: number): string => `the backup reserve already read ${cur}%, at or above the ${targetPct}% this charge sets`;

/** v1.227.0 — nothing failed: the reserve already stood where the write would have put it, and that is the reason missedApplyReason gives. PURE. */
export function nothingWasToRaise(leg: ChargeLegState, ctx: MissedApplyContext): boolean {
  return ctx.currentReservePct != null && leg.targetPct != null && missedApplyReason(leg, ctx) === nothingToRaiseReason(ctx.currentReservePct, leg.targetPct);
}

/**
 * Why a leg's apply window passed with no write, in words for the push. PURE. The checks are
 * decideActuation's apply guards, in its order, read as of the window (the time guards aside),
 * after the cycle's own: a leg still pending behind an unresolved one. v1.227.0 — and after the add-on's own: one that began past the apply window
 * reads now what says nothing of then (the panel unread for its first minutes was given as the cause of a night it had been down for).
 */
export function missedApplyReason(leg: ChargeLegState, ctx: MissedApplyContext): string {
  // v1.200.0 (Fix9 review 1) — an attempt on record is the cloud's answer, whatever the guards read now. v1.227.0 — on every leg.
  if (leg.applyAttemptedAtMs != null) return 'the EcoFlow cloud did not confirm the reserve write';
  if (ctx.startedAtMs != null && leg.windowStartMs != null && ctx.startedAtMs > leg.windowStartMs + APPLY_LATE_MS - MISSED_APPLY_START_GRACE_MS) {
    if (leg.switchedOffAtMs != null) return `night charging was switched off until ${ctx.startedAtText ?? 'after that'}`; // it was running, and wrote nothing
    return `${MISSED_APPLY_FALLBACK_REASON}, and the add-on has been running only since ${ctx.startedAtText ?? 'after that'}`;
  }
  if (ctx.blockedBy != null) {
    const b = ctx.blockedBy;
    const what = b.leg === 'backup' ? 'the outage backup before it' : 'the leg before it';
    const open = armOpenItem(b, ctx.liveReservePct ?? ctx.currentReservePct);
    if (open != null) return `${what} still held the reserve (${open})`;
    if (b.appliedAtMs != null && b.revertVerifiedAtMs == null && b.foreignSettledAtMs == null) {
      return `${what} was restored but the panel had not confirmed it`;
    }
    return `${what} had not finished`;
  }
  if (ctx.mode === 'advisory') return 'the night-charge mode is advisory';
  if (leg.windowStartMs != null && onPeakGuardActive(leg, leg.windowStartMs)) return 'its window opens within an hour of on-peak';
  if (ctx.vitalsRed) return 'the add-on\'s host was under critical load';
  if (ctx.panelRead === false) return 'the panel could not be read';
  if (!ctx.socCoherent) return 'the pool\'s charge reading was incoherent';
  const cur = ctx.currentReservePct;
  if (cur == null) return 'the panel did not report its backup reserve';
  if (!Number.isInteger(cur) || cur < RESERVE_WRITE_MIN_PCT || cur > RESERVE_WRITE_MAX_PCT) {
    return `the backup reserve read ${cur}%, outside the ${RESERVE_WRITE_MIN_PCT}–${RESERVE_WRITE_MAX_PCT}% the add-on writes`;
  }
  // v1.200.1 — on a leg with a line ask a reading of the target no longer says nothing was due: the ride needed it, in the window, with every
  // check clear (the stamp's). The block goes first, for it names the remedy, and the words hold whichever check it was. A no-ask leg is unchanged.
  const line = forceChargeLineNightPct(leg) != null;
  if (line && ctx.panelBlock) return ctx.panelBlock;
  if (line && cur === leg.targetPct) return MISSED_STAND_REASON;
  if (leg.targetPct != null && leg.targetPct <= cur) return nothingToRaiseReason(cur, leg.targetPct);
  if (ctx.gridPresent === false && ctx.gridGoneNow !== false) return 'the grid reads as lost';
  if (ctx.panelBlock) return ctx.panelBlock;
  return MISSED_APPLY_FALLBACK_REASON;
}

/* ── the ledger, per leg ──────────────────────────────────────────────────── */

/** The columns a BACKUP leg's stamps go to: the row's own columns hold the cost leg (plan §6).
 *  A stamp with no backup column is not written for a backup leg. */
export const BACKUP_LEDGER_COLUMN: Readonly<Record<string, string>> = Object.freeze({
  actuated: 'backup_actuated',
  actuation_applied_at_ms: 'backup_applied_at_ms',
  actuation_reverted_at_ms: 'backup_reverted_at_ms',
  arm_disposition: 'backup_arm_disposition',
});

/** A leg's outcome stamp, mapped to its columns: the cost leg's as given; a backup leg's to the
 *  backup_* columns (BACKUP_LEDGER_COLUMN), dropping any that have none. PURE. */
export function legLedgerFields(role: ChargeLegRole, fields: Record<string, unknown>): Record<string, unknown> {
  if (role !== 'backup') return fields;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) {
    const col = BACKUP_LEDGER_COLUMN[k];
    if (col != null) out[col] = v;
  }
  return out;
}
