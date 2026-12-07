/**
 * ★★★ v1.204.0 — THE NIGHT PLAN'S SOLAR BASIS, SELECTED (index.ts recomputeNightChargePlan), and the words that say which.
 *
 * With the house Cores dark on the vendor cloud, the published band (the Cores' own solar meter) has no scored days and v1.203.0
 * plans the night cushion-only. The panel still measures each slot's solar; the worker's planning layer (analytics.ts
 * getPlanningForecast, panelPvBasis.ts) fits a planning band on that reading and judges it by a 7-day full-day energy balance as of
 * the evening E that owns the window. This module decides, from ONE device snapshot and the reports of one recompute:
 *
 *  (a) the PUBLISHED band, when it passes its own gate (nightChargeAdvisor.solarBasisGate) AND covers the Cores of every connected
 *      slot of the house panel: v1.203.0's plan, byte for byte (no field of this module is put on it);
 *  (b) else the PLANNING band, when the panel basis may be used tonight (a write mode, a fresh panel, the night not cancelled, the
 *      live overnight leg), its reports are as of E, its keys are the connected slots, its verdict passes, every connected slot
 *      resolves (G7), a pack capacity ratio is known (G8) and the planning band passes the same gate;
 *  (c) else the published band EXACTLY as v1.203.0 reads it — passed as REFUSED where it passed its gate without covering every
 *      connected slot (M2), so (c) is always v1.203.0's plan where eligible (cushion-only, or before a long gap its long-gap fill),
 *      with its transient flag as computed.
 *
 * One reason per clause of (b), in a fixed precedence (L1): the mode, the panel, the cancel; then the TRANSIENT class (no planning
 * report yet, one built for another evening or another slot set, a planning band refused the way a start-up leaves it), which prints
 * no refusal and keeps the 22:30 deferral; then the verdict's own reason (the record, the capacity, the constants, the holds, a
 * restart, the count, staleness, the balance: panelPvBasis.upperCheck's precedence); then G7, G8 and the planning band's gate.
 *
 * EVENING OWNERSHIP (M1, L2). E is the site day of the evening decision that owns the window: the evening job's own day; for every
 * other recompute the day of the latch that planned this window, else the plan date that will own it (chargeWindows
 * planDateOwningCycle). The evening job's own (arming) call selects afresh as of its own day and reads no latch (index.ts passes
 * none): Saturday's latch for the Monday window Saturday and Sunday share never decides Sunday's evening, whose own latch then
 * governs the window. The latch records the basis it chose: every other recompute inside the latched window selects that basis when
 * its report is available, and keeps the previous served plan when it is not — never a fresh (c) inside a latched window. A latch with
 * no basis (written before v1.204.0, an evening that decided with no plan or no window, or an evening that reached its cutoff without a
 * decision) reads as the published basis to its window's close; its 'latched' words name the latch's own day, say no evening decision
 * was made where none was, and say a latch written before v1.204.0 (it carries no pvRecorded marker) records no panel basis. Where an arm
 * for the window may still hold or write and may be on the panel's readings (armMayHold: an earlier evening's, after a cutoff with no
 * decision or an arm refused or not delivered; or the window's own evening's on the planning band), every refusal's words speak of the
 * plan shown only and claim nothing of that arm or of tonight's write.
 *
 * THE MID-DAY SHADOW (v1.210.0, shadowPvBasis). Each leg the shadow sizes selects on its own: the same (a)/(b)/(c) as the evening
 * job's own call (no latch), as of the evening that owns its window, on the install's write mode and a fresh panel, never the live
 * night's cancel, plus the daylight rule (an hour its walks read must be a fitted solar figure of the band). It reads no latch, writes
 * no state, and nothing of it is put on a live plan.
 *
 * Slot keys ('<panelSn>#<n>') and serials are never printed: the words carry slot numbers and days only. PURE throughout.
 */
import type { UcChecks, UcReason, UcVerdict, SlotSource, UncountedCause } from './panelPvBasis.js';
import { NIGHT_FIT_CN_RANGE, NIGHT_FIT_EN_RANGE_W } from './panelPvBasis.js';
import { addDaysYmd } from './siteTime.js';
import type { NightActuationState } from './nightChargeActuator.js';

export type PvBasisKind = 'panel' | 'mixed';
export type PvSource = SlotSource;

/** One reason per clause of selection (b): the verdict's own, and the selection's. Figures only; the words are below. Any reason a
 *  recompute inside a latched window gives carries `armedDay` (G2) when an arm for that window may still hold or write and may be on the
 *  panel's readings (LatchedPv.armedDay): the words then speak of the plan shown only, and claim nothing of that arm. */
export type PvBasisReason = PvBasisReasonCore & { armedDay?: string };
type PvBasisReasonCore =
  | Exclude<UcReason, { code: 'night-reading' }>
  | (Extract<UcReason, { code: 'night-reading' }> & {
    /** The add-on's force-charge in that hour, from the armed record (the night ledger's ON/OFF stamps): index.ts adds it. */
    forceCharge?: 'on' | 'off' | 'unknown';
    /** The hour's site clock ("1:00 AM"): index.ts adds it. */
    hourClock?: string;
  })
  /** Every connected slot's Core covered E−1's daylight with its own meter: no slot takes the panel's readings. */
  | { code: 'not-needed'; day: string }
  /** The panel basis is made only in a write mode (supervised or auto). */
  | { code: 'advisory' }
  /** The panel's reading is stale (the 22:30 last resort on a stale reading). */
  | { code: 'stale-panel' }
  /** Tonight's write was cancelled. */
  | { code: 'cancelled' }
  /** G7: a connected slot neither its Core nor a checked panel reading covers. */
  | { code: 'slot-unresolved'; slot: number }
  /** G8: no pack capacity ratio is known for the pool. */
  | { code: 'no-capacity-ratio' }
  /** The planning band's own gate (solarBasisGate's words), refused persistently. */
  | { code: 'band'; blockedBy: string }
  /** Inside a window whose latch reads the published basis (a recompute other than the evening job's own): `asOfDay` is the day the
   *  latch was written for; `decided` false when that evening reached its cutoff without a decision (no evening decision was made),
   *  null when the latch was written before v1.204.0 (it records no panel basis, nor whether a decision was made). */
  | { code: 'latched'; asOfDay: string; decided: boolean | null };

/** What a plan carries of the selection (NightChargePlan.pvBasis*): set on every live overnight plan but the published band's (a). */
export interface PvBasisDecoration {
  /** 'panel' | 'mixed': planned on the planning band; null: not (v1.203.0's plan, cushion-only or its long-gap fill, or no plan). */
  pvBasis: PvBasisKind | null;
  /** E. */
  pvBasisAsOfDay: string;
  /** Each connected slot's source (that of its E−1 daylight), slot numbers only; null with no verdict. */
  pvBasisSlots: Array<{ slot: number; source: PvSource }> | null;
  /** The verdict's figures; null with no verdict. */
  pvBasisChecks: UcChecks | null;
  /** Why the panel basis is not used (figures only; with `armedDay`, said of the plan shown only, G2); null when it is used, and on
   *  the transient class. */
  pvBasisRefusedBy: PvBasisReason | null;
  /** The transient class: no refusal is printed, and the evening job keeps the 22:30 deferral (eveningBasisDefers). */
  pvBasisTransient?: true;
  /** The sentence the rationale closes with ('' when none): the card shows it word for word. */
  pvBasisText: string;
}

/* ─── E and the latch (M1, L2) ─────────────────────────────────────────────────────────────── */

/** The basis an evening latched for its window (index.ts NightChargeLatch.pv). */
export interface PvBasisLatch {
  basis: 'published' | 'planning';
  /** E: the evening's own site day. */
  asOfDay: string;
  windowStartMs: number;
  windowEndMs: number;
}

/** The latch governing a recompute (latchedPvBasis): its basis, the evening day it was written for, and whether that evening reached a
 *  decision (false: the evening job did not decide before its cutoff, so the latch, written with no basis, reads as the published one;
 *  null: written before v1.204.0, it records neither); `armedDay`: the evening whose arm for this window may still hold or write and may
 *  be on the panel's readings (an earlier evening's, or this latch's own on the planning band; armMayHold). */
export interface LatchedPv {
  basis: 'published' | 'planning';
  asOfDay: string;
  decided: boolean | null;
  armedDay?: string;
}

/**
 * The latched basis that governs a recompute of `window` now, or null (a fresh selection). A latch written with a basis owns the
 * window it recorded until that window's close. A latch with none (written before v1.204.0, an evening that decided with no plan or
 * no window, or one that reached its cutoff without a decision) owns the window its evening planned — the plan date owning the window
 * now, or the armed record's day for this window — and reads as the published basis; `decided` is false for the last only, and null
 * for a latch without v1.204.0's marker (G3: written before this release, it records no decision either way). The armed record's day
 * comes with it where that arm may still hold or write and may be on the panel's readings (G2: armed.standing is armMayHold). The evening job's own (arming) call never selects on
 * it (index.ts passes no latch there, F1). PURE.
 */
export function latchedPvBasis(o: {
  lastNotifyDay: string | null;
  pv: PvBasisLatch | null | undefined;
  /** The latch's evening reached its cutoff without a decision (index.ts NightChargeLatch.noDecision). */
  noDecision: boolean;
  /** G3 — the latch carries v1.204.0's marker (index.ts NightChargeLatch.pvRecorded): false, written before this release. */
  recorded: boolean;
  windowStartMs: number | null;
  windowEndMs: number | null;
  nowMs: number;
  /** chargeWindows.planDateOwningCycle for this window now. */
  planDate: string;
  /** The armed record: the plan date that armed it, its window, and whether its arm may still hold or write (armMayHold). */
  armed: { day: string | null; windowStartMs: number | null; standing: boolean };
}): LatchedPv | null {
  if (o.lastNotifyDay == null || o.windowStartMs == null || o.windowEndMs == null || !(o.nowMs < o.windowEndMs)) return null;
  // G2 — an arm for this window that may still hold or write and may be on the panel's readings: an earlier evening's (whatever its
  // basis), or this latch's own evening's on the planning band. The refusal words then speak of the plan shown only. This latch's own
  // arm on the published basis is not on the panel's readings: "not used tonight" is true of it.
  const mayBeOnPanel = o.armed.day !== o.lastNotifyDay || (o.pv?.basis === 'planning' && o.pv.asOfDay === o.armed.day);
  const armedDay = o.armed.standing && o.armed.day != null && o.armed.windowStartMs === o.windowStartMs && mayBeOnPanel
    ? { armedDay: o.armed.day } : {};
  if (o.pv != null) {
    return o.pv.windowStartMs === o.windowStartMs && o.pv.asOfDay === o.lastNotifyDay && o.nowMs < o.pv.windowEndMs
      ? { basis: o.pv.basis, asOfDay: o.pv.asOfDay, decided: true, ...armedDay } : null;
  }
  const owns = o.planDate === o.lastNotifyDay || (o.armed.day === o.lastNotifyDay && o.armed.windowStartMs === o.windowStartMs);
  const decided = o.noDecision ? false : o.recorded ? true : null;
  return owns ? { basis: 'published', asOfDay: o.lastNotifyDay, decided, ...armedDay } : null;
}

/**
 * G2 — whether the armed record's arm may still hold a raise or still write: it has a target, was not cancelled before anything was
 * written (a cancelled write holds its raise until the restore reads back), is not settled as someone else's reserve, not grid-lost, and
 * its restore has not read back. Deliberately broad: it only chooses the refusal words' opener, which
 * then speaks of the plan shown and claims nothing of the arm, so counting an arm that will in fact do nothing costs nothing, while
 * missing one that holds would leave "not used tonight" said of a night an arm on the panel's readings may hold. PURE.
 */
export function armMayHold(
  a: Pick<NightActuationState, 'targetPct' | 'cancelled' | 'revertedAtMs' | 'appliedAtMs'>
    & Partial<Pick<NightActuationState, 'applyAttemptedAtMs' | 'revertVerifiedAtMs' | 'foreignSettledAtMs' | 'gridLostAtMs'>>,
): boolean {
  if (a.targetPct == null) return false;
  if (a.cancelled === true && a.appliedAtMs == null && a.applyAttemptedAtMs == null) return false;
  if (a.foreignSettledAtMs != null || a.gridLostAtMs != null) return false;
  return !(a.revertedAtMs != null && a.revertVerifiedAtMs != null);
}

/** E for a recompute (M1): the evening job's own day; else the latch's; else the plan date that will own the window. PURE. */
export function planAsOfDay(o: { arming: boolean; todayYmd: string; latched: { asOfDay: string } | null; planDate: string }): string {
  if (o.arming) return o.todayYmd;
  return o.latched?.asOfDay ?? o.planDate;
}

/* ─── the selection ─────────────────────────────────────────────────────────────────────────── */

/** A band's gate result (nightChargeAdvisor.solarBasisGate). */
export interface BandGate { basisComplete: boolean; basisBlockedBy: string | null; transient: boolean }

export interface PvSelectionInput {
  /** E. */
  asOfDay: string;
  /** May the panel basis be used tonight at all: a write mode, a fresh panel, the night not cancelled (the live overnight leg's terms;
   *  a mid-day shadow leg passes its own, shadowPvBasis). */
  eligible: { writeMode: boolean; panelFresh: boolean; cancelled: boolean };
  /** The latch governing this recompute (latchedPvBasis), or null: none, or the evening job's own (arming) call, which selects afresh as
   *  of its own day (F1: index.ts passes null there whatever the latch holds). */
  latched: LatchedPv | null;
  /** The published band: its gate, and the connected slots whose Core it does not cover (empty: it covers every one). */
  published: { gate: BandGate; uncoveredSlots: number[] };
  /** The planning band's report as of E, or null (none, a timeout, no planning layer). */
  planning: null | {
    asOfDay: string | null | undefined;
    keys: readonly string[];
    verdict: UcVerdict | null | undefined;
    gate: BandGate;
  };
  /** The planning rollup's report is as of E. */
  planningRollupOk: boolean;
  /** The house panel's connected slot keys now, ascending by slot. */
  connectedKeys: readonly string[];
  /** G8: a pack capacity ratio is known (nightChargeAdvisor.cushionRatioKnown). */
  ratioKnown: boolean;
}

export interface PvSelection {
  /** Which band sizes the plan; 'keep-previous': inside a latched planning window with its report unavailable (L2). */
  use: 'published' | 'planning' | 'keep-previous';
  /** (a): the published band passed and covers every connected slot. Nothing of this module is put on that plan. */
  published: boolean;
  /** M2: the published band passed its gate without covering every connected slot — passed to the planner as refused, with these
   *  words. Null otherwise. */
  bandCoverageRefusedBy: string | null;
  /** (b) refused: why (null when used, on (a), and on the transient class). */
  reason: PvBasisReason | null;
  transient: boolean;
  /** The planning verdict, when one was read. */
  verdict: UcVerdict | null;
}

type BEval = { ok: true } | { ok: false; transient: true } | { ok: false; transient: false; reason: PvBasisReason };

/** Selection (b)'s clauses, in the fixed precedence (L1). PURE. */
export function planningClauses(i: PvSelectionInput): BEval {
  if (!i.eligible.writeMode) return { ok: false, transient: false, reason: { code: 'advisory' } };
  if (!i.eligible.panelFresh) return { ok: false, transient: false, reason: { code: 'stale-panel' } };
  if (i.eligible.cancelled) return { ok: false, transient: false, reason: { code: 'cancelled' } };
  const p = i.planning;
  // TRANSIENT: no report yet (a start-up, a timeout), one built for another evening, or for another slot set (the report predates
  // a slot change: the next one is rebuilt for the slots connected now).
  if (p == null || p.asOfDay !== i.asOfDay || p.verdict == null || !i.planningRollupOk) return { ok: false, transient: true };
  if (p.keys.join(',') !== i.connectedKeys.join(',')) return { ok: false, transient: true };
  const v = p.verdict;
  if (v.asOfDay !== i.asOfDay) return { ok: false, transient: true };
  if (v.state === 'not-needed') return { ok: false, transient: false, reason: { code: 'not-needed', day: addDaysYmd(i.asOfDay, -1) } };
  if (v.state !== 'pass') {
    return v.reason != null
      ? { ok: false, transient: false, reason: v.reason as PvBasisReason }
      : { ok: false, transient: true };
  }
  const unresolved = v.sources.find((s) => s.source === 'none');
  if (unresolved) return { ok: false, transient: false, reason: { code: 'slot-unresolved', slot: unresolved.slot } };
  if (!i.ratioKnown) return { ok: false, transient: false, reason: { code: 'no-capacity-ratio' } };
  if (!p.gate.basisComplete) {
    return p.gate.transient
      ? { ok: false, transient: true }
      : { ok: false, transient: false, reason: { code: 'band', blockedBy: p.gate.basisBlockedBy ?? 'refused' } };
  }
  return { ok: true };
}

/** M2's words: the connected slots whose Core the published band leaves out. PURE. */
export function bandCoverageRefusalText(uncoveredSlots: readonly number[]): string {
  const s = [...uncoveredSlots].sort((a, b) => a - b);
  return `the Cores' solar band leaves out the Core${s.length === 1 ? '' : 's'} of slot${s.length === 1 ? '' : 's'} ${slotList(s)}`;
}

const armedDayOf = (l: LatchedPv): { armedDay?: string } => (l.armedDay != null ? { armedDay: l.armedDay } : {});
/** G2: a refusal inside a latched window, whatever its clause, carries the latch's armedDay (its words then speak of the plan shown). */
const withArmedDay = (b: BEval, l: LatchedPv): BEval =>
  (!b.ok && !b.transient && l.armedDay != null ? { ...b, reason: { ...b.reason, armedDay: l.armedDay } } : b);

/** The selection (a)/(b)/(c), from one recompute's inputs. PURE. */
export function selectPvBasis(i: PvSelectionInput): PvSelection {
  const pubGate = i.published.gate.basisComplete;
  const covers = i.published.uncoveredSlots.length === 0;
  const bandCoverageRefusedBy = pubGate && !covers ? bandCoverageRefusalText(i.published.uncoveredSlots) : null;
  const verdict = i.planning?.verdict ?? null;
  const out = (use: PvSelection['use'], b: BEval | null, published = false): PvSelection => ({
    use, published, bandCoverageRefusedBy: use === 'published' && !published ? bandCoverageRefusedBy : null,
    reason: b != null && !b.ok && !b.transient ? b.reason : null,
    transient: b != null && !b.ok && b.transient,
    verdict: published ? null : verdict,
  });
  if (i.latched?.basis === 'planning') {
    const b = planningClauses(i);
    if (b.ok) return out('planning', b);
    // L2: the latched basis's report is unavailable — the previous served plan stands (never a fresh (c) inside a latched window).
    if (b.transient) return out('keep-previous', b);
    // A refusal the evening's verdict could not have made (the slots changed, the mode, the panel): the published deps, said so.
    if (pubGate && covers) return out('published', null, true);
    return out('published', withArmedDay(b, i.latched));
  }
  if (pubGate && covers) return out('published', null, true);
  if (i.latched?.basis === 'published') {
    const b = planningClauses(i);
    // The window's evening decided without the panel's readings (or made no decision): a reading that would pass now is not taken,
    // and says so — naming the day the latch was written for, never this recompute's.
    const r: BEval = b.ok || b.transient
      ? { ok: false, transient: false, reason: { code: 'latched', asOfDay: i.latched.asOfDay, decided: i.latched.decided, ...armedDayOf(i.latched) } }
      : withArmedDay(b, i.latched);
    return out('published', r);
  }
  const b = planningClauses(i);
  if (b.ok) return out('planning', b);
  return out('published', b);
}

/* ─── ★★★ v1.210.0 — the mid-day shadow's own selection ─────────────────────────────────────────────────────────────────── */

const HOUR = 3_600_000;

/** What one leg of the mid-day shadow selects on (index.ts recomputeNightChargePlan, opted into by the shadow's sizer alone: never a
 *  live plan, never the live morning refresh). No latch and no armed record: the shadow writes nothing, so neither is its. */
export interface ShadowPvBasisInput {
  /** E: the evening that owns the leg's pinned window (chargeWindows.planDateOwningCycle). */
  asOfDay: string;
  /** The add-on is in a write mode (the live overnight cost leg's term): the install's mode, never the leg's role. */
  writeMode: boolean;
  panelFresh: boolean;
  published: PvSelectionInput['published'];
  planning: PvSelectionInput['planning'];
  planningRollupOk: boolean;
  connectedKeys: readonly string[];
  ratioKnown: boolean;
  /** The planning band's hour starts, and those of them whose PV is the typical-day fallback while the sun may be up
   *  (analytics.unfittedDaylightHourTs); null: the report does not say. */
  bandHourTs: readonly number[];
  unfittedDaylightTs: readonly number[] | null;
  /** The hours the leg's walks read the band over: the plan instant to the leg's horizon end. */
  fromMs: number;
  toMs: number;
  /** The site clock hour (0-23) of an instant, and its words ("7:00 AM"). */
  clockHourOf: (ms: number) => number;
  clockText: (ms: number) => string;
  /** The reason's figures completed by what only the main thread knows (G4: the hour's clock, the add-on's force-charge in it). */
  enrich: (r: PvBasisReason) => PvBasisReason;
}

export interface ShadowPvBasis {
  /** The band the leg is sized on: 'planning' the panel-measured band as of `asOfDay`; 'published' the Cores' band, the panel's
   *  readings refused (panelBasisRefusal says why). */
  use: 'published' | 'planning';
  asOfDay: string;
  /** M2's words, for the planner (a refused plan). */
  bandCoverageRefusedBy: string | null;
  /** Why the panel's readings are not used, in words, for a refused plan's basisBlockedBy. Null on (a) and when used. */
  panelBasisRefusal: string | null;
}

/** The daylight rule's words. PURE. */
export function shadowDaylightRefusalText(r: { atText: string; missing: boolean }): string {
  return r.missing
    ? `the panel-measured band carries no figure for the hour from ${r.atText}`
    : `the panel-measured band has no fitted solar response for the daylight hour from ${r.atText}`;
}

/**
 * The selection a mid-day shadow leg is sized on: selection (a)/(b)/(c) as the evening job's own call makes it (no latch, F1), on the
 * install's write mode (a backup leg is no advisory leg), never the live night's cancel (the shadow has no write to cancel), and one
 * rule of its own — THE DAYLIGHT RULE: the panel-measured band is a fitted solar figure only where its hour is modelled
 * (forecastHourPvW on the slope of that clock hour); a leg is sized on it only when no hour its walks read, from the plan instant to
 * its horizon end, falls on a clock hour the band lacks or reads as the typical-day fallback in daylight (an hour beyond the 24-hour
 * band is judged by the band hour of the same clock hour: the slope is per clock hour). Null — the shadow as before, to the letter —
 * on (a) (the Cores' band passes and covers every connected slot), on the transient class (no report yet, one for another evening
 * or slot set, a refusal with no reason), and where the daylight rule cannot be judged (a report that does not list its unfitted
 * hours; a span of hours that is not finite or not after the plan instant). PURE.
 */
export function shadowPvBasis(i: ShadowPvBasisInput): ShadowPvBasis | null {
  const sel = selectPvBasis({
    asOfDay: i.asOfDay,
    eligible: { writeMode: i.writeMode, panelFresh: i.panelFresh, cancelled: false },
    latched: null,
    published: i.published, planning: i.planning, planningRollupOk: i.planningRollupOk, connectedKeys: i.connectedKeys, ratioKnown: i.ratioKnown,
  });
  // (a) and the transient class carry no reason: the shadow as before. (c) with a reason: refused, and said so.
  if (sel.use !== 'planning') {
    return sel.reason == null ? null
      : { use: 'published', asOfDay: i.asOfDay, bandCoverageRefusedBy: sel.bandCoverageRefusedBy, panelBasisRefusal: pvBasisReasonText(i.enrich(sel.reason)) };
  }
  const refused = (words: string): ShadowPvBasis => ({
    use: 'published', asOfDay: i.asOfDay, panelBasisRefusal: words,
    bandCoverageRefusedBy: i.published.gate.basisComplete && i.published.uncoveredSlots.length > 0 ? bandCoverageRefusalText(i.published.uncoveredSlots) : null,
  });
  // The daylight rule unknown (no list of unfitted hours, no span of hours to judge): the shadow as before, never sized unjudged.
  if (i.unfittedDaylightTs == null) return null;
  if (!Number.isFinite(i.fromMs) || !Number.isFinite(i.toMs) || i.toMs <= i.fromMs) return null;
  const carried = new Set(i.bandHourTs.map(i.clockHourOf));
  const unfitted = new Set(i.unfittedDaylightTs.map(i.clockHourOf));
  for (let t = Math.floor(i.fromMs / HOUR) * HOUR; t < i.toMs; t += HOUR) {
    const c = i.clockHourOf(t);
    if (!carried.has(c) || unfitted.has(c)) return refused(shadowDaylightRefusalText({ atText: i.clockText(t), missing: !carried.has(c) }));
  }
  return { use: 'planning', asOfDay: i.asOfDay, bandCoverageRefusedBy: null, panelBasisRefusal: null };
}

/** The planner deps a shadow leg's selection overrides (index.ts, the last entry of the deps): none without one. PURE. */
export function shadowPvPlannerDeps(s: ShadowPvBasis | null): { bandCoverageRefusedBy?: string | null; panelBasisRefusal?: string | null } {
  return s == null ? {} : { bandCoverageRefusedBy: s.bandCoverageRefusedBy, panelBasisRefusal: s.panelBasisRefusal };
}

/* ─── the words ─────────────────────────────────────────────────────────────────────────────── */

export type Lang = 'en' | 'es';

/** "1", "1 and 3", "1, 2 and 3" (es: "1 y 3"). */
export function slotList(slots: readonly number[], lang: Lang = 'en'): string {
  const s = slots.map(String);
  if (s.length <= 1) return s.join('');
  return `${s.slice(0, -1).join(', ')} ${lang === 'es' ? 'y' : 'and'} ${s[s.length - 1]}`;
}

const f2 = (n: number): string => n.toFixed(2);
const kwh2 = (n: number): string => (Math.round(n * 100) / 100).toFixed(2);
/** A balance figure: four decimals, so a ratio a hair above the threshold never prints equal to it. */
const r4s = (n: number): string => n.toFixed(4);
/** A signed kWh figure with a true minus sign. */
const signedKwh = (n: number): string => `${n < 0 ? '−' : n > 0 ? '+' : ''}${kwh2(Math.abs(n))}`;
/** A nights' scale ŝ: three decimals, rounded once from the figure as computed (the verdict carries ŝ unrounded). */
const s3 = (n: number): string => n.toFixed(3);
/** v1.212.0 — a kWh figure of the low-solar allowance: one decimal in the plan's sentence, two in a refusal. */
const k1 = (n: number): string => n.toFixed(1);
const k2 = (n: number): string => n.toFixed(2);

/** v1.211.0 — the balance's night terms over the field slots, as a balance refusal carries them (UcReason 'balance') or as the
 *  checks of a passing verdict give them (nightTermsOfChecks). */
export interface NightTerms {
  nightBasis?: 'panel-nights' | 'core-fit' | 'mixed';
  nightPanelSlots?: number[];
  nightCoreSlots?: number[];
  nightFrom?: string | null;
  nightTo?: string | null;
  /** ŝ of each field slot whose scale guard is on (κ > 0). */
  scale?: Record<number, number | null>;
}

/** The night terms of a verdict's field slots, from its checks (nightConstants). PURE. */
export function nightTermsOfChecks(c: Pick<UcChecks, 'fieldSlots' | 'nightConstants'>): NightTerms {
  const nc = c.nightConstants ?? {};
  const F = c.fieldSlots ?? [];
  const panel = F.filter((s) => nc[s]?.basis === 'panel-nights');
  const core = F.filter((s) => nc[s]?.basis !== 'panel-nights');
  const firsts = panel.map((s) => nc[s].firstNight as string).sort();
  const lasts = panel.map((s) => nc[s].lastNight as string).sort();
  const scale: Record<number, number | null> = {};
  for (const s of F) if ((nc[s]?.kappa ?? 0) > 0) scale[s] = nc[s].scale;
  return {
    nightBasis: panel.length === 0 ? 'core-fit' : core.length === 0 ? 'panel-nights' : 'mixed',
    nightPanelSlots: panel, nightCoreSlots: core, nightFrom: firsts[0] ?? null, nightTo: lasts[lasts.length - 1] ?? null, scale,
  };
}

const slotsNamed = (slots: readonly number[], lang: Lang): string => (lang === 'es'
  ? `${slots.length === 1 ? 'la ranura' : 'las ranuras'} ${slotList(slots, 'es')}`
  : `slot${slots.length === 1 ? '' : 's'} ${slotList(slots)}`);

/** "; the daylight battery energy read at the scale those nights show (slot 1 1.027, slot 2 1.045)", or '' with no guard on. */
function scaleClauseText(t: NightTerms, lang: Lang): string {
  const sc = t.scale ?? {};
  const slots = Object.keys(sc).map(Number).filter((s) => typeof sc[s] === 'number').sort((a, b) => a - b);
  if (slots.length === 0) return '';
  const es = lang === 'es';
  const parts = slots.map((s) => (es ? `ranura ${s} ${s3(sc[s] as number)}` : `slot ${s} ${s3(sc[s] as number)}`)).join(', ');
  return es
    ? `; la energía diurna de la batería leída a la escala que muestran esas noches (${parts})`
    : `; the daylight battery energy read at the scale those nights show (${parts})`;
}

/** v1.211.0 — whether a refusal's words carry the scale clause: night terms refitted on the panel's own nights with a span, and a
 *  slot whose guard is on. PURE. */
function scaleClauseOn(t: NightTerms): boolean {
  const sc = t.scale ?? {};
  return (t.nightBasis ?? 'core-fit') !== 'core-fit' && t.nightFrom != null && t.nightTo != null && Object.values(sc).some((x) => typeof x === 'number');
}

/** v1.211.0 — what a balance refusal's night residual was measured against: the Core fit's ("the measured constants", as before),
 *  the night constants refitted on the panel's own nights of a span, or each for its slots; with the scale guard's clause where a
 *  slot's is on. A reason without the night basis (built before v1.211.0) reads the Core fit's. Slot numbers and days only. PURE. */
export function nightBasisText(t: NightTerms, lang: Lang = 'en'): string {
  const es = lang === 'es';
  const basis = t.nightBasis ?? 'core-fit';
  if (basis === 'core-fit' || t.nightFrom == null || t.nightTo == null) return es ? 'frente a las constantes medidas' : 'against the measured constants';
  const clause = scaleClauseText(t, lang);
  if (basis === 'panel-nights') {
    return es
      ? `frente a constantes nocturnas reajustadas sobre las propias noches del panel del ${t.nightFrom} al ${t.nightTo}${clause}`
      : `against night constants refitted on the panel's own nights of ${t.nightFrom} to ${t.nightTo}${clause}`;
  }
  const panel = t.nightPanelSlots ?? [];
  const core = t.nightCoreSlots ?? [];
  return es
    ? `frente a constantes nocturnas reajustadas sobre las propias noches del panel (del ${t.nightFrom} al ${t.nightTo}) para ${slotsNamed(panel, 'es')} y las constantes medidas para ${slotsNamed(core, 'es')}${clause}`
    : `against night constants refitted on the panel's own nights (${t.nightFrom} to ${t.nightTo}) for ${slotsNamed(panel, 'en')} and the measured constants for ${slotsNamed(core, 'en')}${clause}`;
}

/** Why a day did not count, in words. PURE. */
export function uncountedCauseText(c: { day: string } & UncountedCause, lang: Lang = 'en'): string {
  const es = lang === 'es';
  switch (c.cause) {
    case 'no-record': return es ? 'no tiene registro de los Cores de las ranuras' : "has no record of the slots' Cores";
    case 'map': return es ? 'estuvo bajo otra asignación de Cores a ranuras' : 'was under another slot-to-Core map';
    case 'no-vendor-row': return es ? 'no tiene total diario en el registro propio del panel' : "has no daily total from the panel's own ledger";
    case 'vendor-mismatch': return es ? 'no coincidió con el total diario propio del panel' : "did not match the panel's own daily total";
    case 'night-reading': return es
      ? `tuvo una lectura de la ranura ${c.slot} de ${c.w.toFixed(1)} W sin sol`
      : `had a slot ${c.slot} reading of ${c.w.toFixed(1)} W with the sun down`;
    case 'core-day': return es ? `tuvo la ranura ${c.slot} con el medidor propio de su Core` : `had slot ${c.slot} on its Core's own meter`;
    case 'field-share': return es
      ? `tuvo lecturas de la ranura ${c.slot} en solo el ${Math.round(c.frac * 100)} % de sus horas de sol`
      : `had slot ${c.slot}'s readings on only ${Math.round(c.frac * 100)}% of its daylight hours`;
    case 'slot-incomplete':
      switch (c.what) {
        case 'pct': return es ? `le faltó el nivel de carga de la ranura ${c.slot} en alguna hora` : `had slot ${c.slot}'s charge level missing in some hour`;
        case 'meter': return es ? `le faltó el medidor de red de la ranura ${c.slot} en alguna hora` : `had slot ${c.slot}'s grid meter missing in some hour`;
        case 'coverage': return es ? `le faltó la lectura de la ranura ${c.slot} en alguna hora` : `had slot ${c.slot}'s reading missing in some hour`;
        case 'bridge': return es ? `tuvo la lectura de la ranura ${c.slot} sin verificar por el puente de energía` : `had slot ${c.slot}'s reading not checked by the energy bridge`;
        case 'frozen': return es
          ? `tuvo la lectura de la ranura ${c.slot} sin cambio durante ${c.frozenHours} h`
          : `had slot ${c.slot}'s reading unchanged for ${c.frozenHours} h`;
        case 'ac-charge': return es
          ? `tuvo la ranura ${c.slot} cargando de la red con sol, antes de una prueba nocturna`
          : `had slot ${c.slot} charging from the grid in daylight before a night proof`;
        case 'no-hours': return es ? `no tiene horas de la ranura ${c.slot}` : `had no hours for slot ${c.slot}`;
        default: return es ? `tuvo la ranura ${c.slot} incompleta` : `had slot ${c.slot} incomplete`;
      }
    case 'no-estimate': return es ? `no tiene estimación de balance para la ranura ${c.slot}` : `had no energy-balance estimate for slot ${c.slot}`;
    default: return es ? 'no contó' : 'did not count';
  }
}

/**
 * Why the panel's own solar readings are not used, in words, from the reason's figures only (M3: no cause is asserted). Every hold
 * names the evening it is held through. Nothing is said of an armed record: whether an arm holds or writes is the armed record's to
 * show, and a sentence about it would go stale between recomputes. PURE.
 */
export function pvBasisReasonText(r: PvBasisReason, lang: Lang = 'en'): string {
  const es = lang === 'es';
  switch (r.code) {
    case 'no-membership-record': return es
      ? 'el complemento no tiene registro de qué Core ocupa cada ranura del panel'
      : "the add-on has no record of which Core sits in each of the panel's slots";
    case 'no-capacity': return es ? `el panel no informa la capacidad de la ranura ${r.slot}` : `the panel reports no capacity for slot ${r.slot}`;
    case 'no-constants': return es
      ? `el Core de la ranura ${r.slot} no tiene constantes de balance medidas: necesitan ${r.needDays} días completos del propio medidor solar de ese Core en esa ranura (tiene ${r.days}) y ${r.needChargeHours} horas nocturnas de carga desde la red (tiene ${r.chargeHours})`
      : `slot ${r.slot}'s Core has no measured energy-balance constants: they need ${r.needDays} whole days of that Core's own solar meter in that slot (it has ${r.days}) and ${r.needChargeHours} night hours of grid charge (it has ${r.chargeHours})`;
    case 'overlap-hold': {
      const pct = ((r.ratio - 1) * 100).toFixed(1);
      return es
        ? `la lectura de la ranura ${r.slot} superó en un ${pct} % la cifra propia de su Core el ${r.day}; las lecturas quedan retenidas hasta la noche del ${r.lastHeldDay} inclusive`
        : `slot ${r.slot}'s reading ran ${pct}% above its Core's own figure on ${r.day}; the readings are held through the evening of ${r.lastHeldDay}`;
    }
    case 'night-reading': {
      const at = r.hourClock != null ? (es ? ` a las ${r.hourClock}` : ` at ${r.hourClock}`) : '';
      const fc = r.forceCharge === 'on'
        ? (es ? 'la carga forzada del complemento estaba activa en esa hora' : "the add-on's force-charge was on in that hour")
        : r.forceCharge === 'off'
          ? (es ? 'la carga forzada del complemento estaba inactiva en esa hora' : "the add-on's force-charge was off in that hour")
          : (es ? 'el estado de la carga forzada del complemento en esa hora no consta' : "the add-on's force-charge state in that hour is not on record");
      return es
        ? `la ranura ${r.slot} leyó ${r.w.toFixed(1)} W sin sol${at} del ${r.day} (su entrada de red en esa hora: ${kwh2(r.acInWh / 1000)} kWh; ${fc}); una lectura nocturna de más de 20 W no es solar, y las lecturas quedan retenidas hasta la noche del ${r.lastHeldDay} inclusive`
        : `slot ${r.slot} read ${r.w.toFixed(1)} W with the sun down${at} on ${r.day} (its grid input in that hour ${kwh2(r.acInWh / 1000)} kWh; ${fc}); a night reading above 20 W is not a solar reading, and the readings are held through the evening of ${r.lastHeldDay}`;
    }
    case 'vendor-mismatch': {
      const above = r.diffKwh > 0;
      return es
        ? `el ${r.day} las lecturas del panel sumaron ${kwh2(Math.abs(r.diffKwh))} kWh ${above ? 'por encima' : 'por debajo'} del total solar diario propio del panel (${kwh2(r.fieldKwh)} frente a ${kwh2(r.vendorKwh)} kWh); las lecturas quedan retenidas hasta la noche del ${r.lastHeldDay} inclusive`
        : `on ${r.day} the panel's readings summed ${kwh2(Math.abs(r.diffKwh))} kWh ${above ? 'above' : 'below'} the panel's own daily solar total (${kwh2(r.fieldKwh)} against ${kwh2(r.vendorKwh)} kWh); the readings are held through the evening of ${r.lastHeldDay}`;
    }
    case 'restart':
      if (r.kind === 'slot-set-changed') {
        return es
          ? `cambiaron las ranuras conectadas del panel; los días completos de lecturas vuelven a contar desde el ${r.day}`
          : `the panel's connected slots changed; whole days of panel readings count again from ${r.day}`;
      }
      return es
        ? `cambió el Core de ${r.slot != null ? `la ranura ${r.slot}` : 'una ranura'}; los días completos de lecturas vuelven a contar desde el ${r.day}`
        : `the Core in ${r.slot != null ? `slot ${r.slot}` : 'a slot'} changed; whole days of panel readings count again from ${r.day}`;
    case 'too-few-field-days': {
      const newest = [...r.uncounted].sort((a, b) => (a.day < b.day ? 1 : -1))[0];
      const why = newest != null
        ? (es ? `; el día más reciente sin contar, ${newest.day}, ${uncountedCauseText(newest, 'es')}` : `; the newest day not counted, ${newest.day}, ${uncountedCauseText(newest, 'en')}`)
        : '';
      if (r.n === 0) {
        return es
          ? `aún ninguno de los ${r.need} días completos de lecturas del panel que necesita el balance de energía${why}`
          : `none yet of the ${r.need} whole days of panel readings the energy balance needs${why}`;
      }
      return es
        ? `solo ${r.n} de los ${r.need} días completos de lecturas del panel que necesita el balance de energía (cuentan desde el ${r.firstFieldDay})${why}`
        : `only ${r.n} of the ${r.need} whole days of panel readings the energy balance needs (they count from ${r.firstFieldDay})${why}`;
    }
    case 'stale': return es
      ? `el día completo más reciente de lecturas del panel que la comprobación pudo contar es el ${r.newest}; necesita uno no anterior al ${r.minNewest}`
      : `the newest whole day of panel readings the check could count is ${r.newest}; it needs one no older than ${r.minNewest}`;
    case 'balance': {
      // v1.212.0 — a week with no finite ratio (its estimate at or below 0; from v1.212.0 also a week whose solar or estimate is not
      // a number, which is refused where it passed before): the refusal says so and prints none of the week's figures, which would
      // read "Infinity" and "NaN".
      if (!Number.isFinite(r.ratio)) {
        return es
          ? `el balance de energía de 7 días no pudo leerse en la semana hasta el ${r.windowEnd} (se rechaza una semana cuya estimación es 0 o menos, o cuya solar o estimación no es un número); las lecturas no vuelven a usarse antes de que pasen todas las semanas que terminan en 7 días completos posteriores`
          : `the 7-day energy balance could not be read on the week to ${r.windowEnd} (a week whose estimate is at or below 0, or whose solar or estimate is not a number, is refused); the readings are not used again before the weeks ending on 7 later whole days have all passed`;
      }
      const day = r.daylightRatio != null
        ? (es ? `${r4s(r.daylightRatio)} solo en horas de sol; ` : `${r4s(r.daylightRatio)} on daylight hours alone; `) : '';
      // v1.211.0 — a refusal the %-scale guard alone decides (the week at or below the line without it) says so, with that figure,
      // after the scale clause it follows from. v1.212.0 — the week without the guard is read against its own line (the unguarded
      // estimate's; the threshold on a reason built before it, and whenever the low-solar allowance does not set the line).
      const guardOnly = scaleClauseOn(r) && r.ratioUnguarded != null && r.ratioUnguarded <= (r.lineUnguarded ?? r.threshold)
        ? (es ? `; ${r4s(r.ratioUnguarded)} con esa energía leída a la capacidad nominal` : `; ${r4s(r.ratioUnguarded)} with that energy read at the nameplate`) : '';
      // v1.212.0 — a week refused above the line of a low-solar week names that line (4 decimals) and the kWh behind it: the week's
      // solar over its estimate, and what the line allowed. Every other refusal (lowSolar not true: a reason built before these
      // fields included) reads exactly as before.
      const low = r.lowSolar === true && r.line != null && r.excessKwh != null && r.allowedKwh != null;
      const lineText = low ? r4s(r.line!) : f2(r.threshold);
      const lowClause = !low ? '' : es
        ? `la línea de una semana de poca solar: ${k2(r.excessKwh!)} kWh sobre la estimación, ${k2(r.allowedKwh!)} admitidos; `
        : `the line of a low-solar week: ${k2(r.excessKwh!)} kWh over the estimate, ${k2(r.allowedKwh!)} allowed; `;
      return es
        ? `el balance de energía de 7 días leyó ${r4s(r.ratio)} en la semana hasta el ${r.windowEnd}, por encima de ${lineText} (${lowClause}${day}sus noches cerraron en ${signedKwh(r.nightResidualKwhPerNight)} kWh por noche ${nightBasisText(r, 'es')}${guardOnly}); las lecturas no vuelven a usarse antes de que pasen todas las semanas que terminan en 7 días completos posteriores`
        : `the 7-day energy balance read ${r4s(r.ratio)} on the week to ${r.windowEnd}, above ${lineText} (${lowClause}${day}its nights closed at ${signedKwh(r.nightResidualKwhPerNight)} kWh a night ${nightBasisText(r, 'en')}${guardOnly}); the readings are not used again before the weeks ending on 7 later whole days have all passed`;
    }
    case 'not-needed': return es
      ? `el Core de cada ranura conectada informó su propia solar el ${r.day}, así que ninguna ranura toma las lecturas del panel`
      : `every connected slot's Core reported its own solar on ${r.day}, so no slot takes the panel's readings`;
    case 'advisory': return es
      ? 'el complemento está en modo consultivo (un plan sobre las lecturas del panel solo se hace en un modo de escritura)'
      : 'the add-on is in advisory mode (a plan on the panel\'s readings is made only in a write mode)';
    case 'stale-panel': return es
      ? 'la lectura del panel está desactualizada (un plan sobre sus lecturas necesita una lectura reciente)'
      : "the panel's reading is stale (a plan on its readings needs a fresh one)";
    case 'cancelled': return es ? 'la escritura de esta noche se canceló' : "tonight's write was cancelled";
    case 'slot-unresolved': return es
      ? `la ranura ${r.slot} está conectada, pero ni su Core ni una lectura verificada del panel la cubren`
      : `slot ${r.slot} is connected but neither its Core nor a checked panel reading covers it`;
    case 'no-capacity-ratio': return es
      ? 'no se conoce ninguna relación de capacidad de las baterías (un plan sobre las lecturas del panel necesita una)'
      : 'no pack capacity ratio is known (a plan on the panel\'s readings needs one)';
    case 'band': return es ? `sobre las lecturas del panel: ${r.blockedBy}` : `on the panel's readings: ${r.blockedBy}`;
    case 'latched': return (r.decided === false
      ? (es
        ? `el ${r.asOfDay} no se tomó ninguna decisión de la tarde para esta ventana (el trabajo de la tarde no decidió antes de su hora límite)`
        : `no evening decision was made for this window on ${r.asOfDay} (the evening job did not decide before its cutoff)`)
      : r.decided == null
        ? (es
          ? `el registro de esta ventana lo escribió el ${r.asOfDay} una versión anterior a la v1.204.0, y no guarda ninguna base del panel`
          : `this window's latch was written on ${r.asOfDay} by a release before v1.204.0 and records no panel basis`)
        : (es
          ? `la decisión de la tarde para esta ventana se tomó el ${r.asOfDay} sin ellas`
          : `this window's evening decision was made on ${r.asOfDay} without them`));
    default: return es ? 'rechazadas' : 'refused';
  }
}

/** The machine code of a reason, for HA's pv_basis_refused_by and the ledger's column. PURE. */
export function pvBasisReasonCode(r: PvBasisReason | null | undefined): string | null {
  return r == null ? null : r.code;
}

/** The sentence a refused night's rationale closes with (the cushion-only plan's, after v1.203.0's disclosure). Where an arm for the
 *  window may still hold or write and may be on the panel's readings (G2: `armedDay`), the sentence is about the plan shown only and
 *  claims nothing of tonight's write. PURE. */
export function pvBasisRefusedText(r: PvBasisReason, lang: Lang = 'en'): string {
  if (r.armedDay != null) {
    return lang === 'es'
      ? ` El plan que se muestra se calcula sin las lecturas solares propias del panel: ${pvBasisReasonText(r, 'es')}.`
      : ` The plan shown is computed without the panel's own solar readings: ${pvBasisReasonText(r, 'en')}.`;
  }
  return lang === 'es'
    ? ` Las lecturas solares propias del panel no se usan esta noche: ${pvBasisReasonText(r, 'es')}.`
    : ` The panel's own solar readings are not used tonight: ${pvBasisReasonText(r, 'en')}.`;
}

/**
 * The sentence a plan on the PANEL-MEASURED basis closes with (panelPvBasisText): which slots take which solar (each slot's source is
 * that of its E−1 daylight, L7), the band's calibration and the window mix, the balance with its threshold, and what the runway alarm
 * reads. True in every state it can be printed in (panel, mixed). PURE.
 */
export function panelPvBasisText(o: {
  verdict: Pick<UcVerdict, 'asOfDay' | 'sources' | 'checks' | 'basis'>;
  calScoredDays: number;
  /** Days of the 30-day window with an admitted panel reading (PlanningForecast.planningAdmittedDays); null when unknown. */
  admittedDays: number | null;
}, lang: Lang = 'en'): string {
  const es = lang === 'es';
  const v = o.verdict;
  const yday = addDaysYmd(v.asOfDay, -1);
  const panel = v.sources.filter((s) => s.source === 'panel').map((s) => s.slot);
  const core = v.sources.filter((s) => s.source === 'core').map((s) => s.slot);
  const T = f2(v.checks.threshold);
  const ratio = v.checks.ratio != null ? r4s(v.checks.ratio) : null;
  const slotsText = es
    ? (core.length === 0
      ? `${panel.length === 1 ? 'la ranura' : 'las ranuras'} ${slotList(panel, 'es')} ${panel.length === 1 ? 'toma' : 'toman'} su solar de la lectura propia del panel sobre los cargadores de cada Core (sus Cores no informaron su propia solar el ${yday})`
      : `${core.length === 1 ? 'la ranura' : 'las ranuras'} ${slotList(core, 'es')} con la cifra propia de su Core; ${panel.length === 1 ? 'la ranura' : 'las ranuras'} ${slotList(panel, 'es')} con la lectura propia del panel sobre los cargadores de su Core (${panel.length === 1 ? 'su Core no informó' : 'sus Cores no informaron'} su propia solar el ${yday})`)
    : (core.length === 0
      ? `slot${panel.length === 1 ? '' : 's'} ${slotList(panel)} take${panel.length === 1 ? 's' : ''} ${panel.length === 1 ? 'its' : 'their'} solar from the panel's own reading of each Core's chargers (${panel.length === 1 ? 'its Core' : 'their Cores'} did not report ${panel.length === 1 ? 'its' : 'their'} own solar on ${yday})`
      : `slot${core.length === 1 ? '' : 's'} ${slotList(core)} on ${core.length === 1 ? "its Core's" : "their Cores'"} own figure; slot${panel.length === 1 ? '' : 's'} ${slotList(panel)} on the panel's own reading of ${panel.length === 1 ? "its Core's" : "their Cores'"} chargers (${panel.length === 1 ? 'its Core' : 'their Cores'} did not report ${panel.length === 1 ? 'its' : 'their'} own solar on ${yday})`);
  const mix = o.admittedDays != null
    ? (es ? ` (las lecturas del panel cubren ${o.admittedDays} de los últimos 30 días)` : ` (the panel's readings stand in on ${o.admittedDays} of the last 30 days)`)
    : '';
  // v1.212.0 — in a low-solar week the sentence names the week's own line and what it allows in kWh; otherwise it reads as before.
  const c = v.checks;
  const low = c.lowSolar === true && c.line != null && c.allowedKwh != null;
  const pct = Math.round((c.threshold - 1) * 1000) / 10;
  const refusedAbove = !low
    ? (es ? `se rechaza por encima de ${T}` : `refused above ${T}`)
    : (es
      ? `se rechaza por encima de ${r4s(c.line!)} esta semana: con poca solar la línea admite ${k1(c.allowedKwh!)} kWh sobre la estimación en lugar del ${pct} %`
      : `refused above ${r4s(c.line!)} this week: with little solar the line allows ${k1(c.allowedKwh!)} kWh over the estimate instead of ${pct}%`);
  const bal = ratio != null
    ? (es
      ? `, y el balance de energía de 7 días lee ${ratio} en la semana hasta el ${v.checks.newestFieldDay}: la solar del panel frente a lo que explican los flujos medidos de la propia planta en 7 días completos, ${constantsPhrase(v.checks, 'es')} (${refusedAbove})`
      : `, and the 7-day energy balance reads ${ratio} on the week to ${v.checks.newestFieldDay}: the panel's solar against what the plant's own metered flows account for over 7 whole days, ${constantsPhrase(v.checks, 'en')} (${refusedAbove})`)
    : '';
  return es
    ? ` SOLAR DE LAS LECTURAS DEL PANEL: ${slotsText}; la banda está calibrada en ${o.calScoredDays} días puntuados${mix}${bal}. La alarma de autonomía no lee estas lecturas: solo cuenta la solar de los Cores que informan la suya.`
    : ` SOLAR FROM THE PANEL'S READINGS: ${slotsText}; the band is calibrated on ${o.calScoredDays} scored days${mix}${bal}. The runway alarm does not read these readings: it counts only the solar of Cores that report their own.`;
}

/** v1.211.0 — the constants a passing balance was read on: the Core fit's ("on constants measured against each Core's own solar
 *  meter", as before) when every field slot's night terms are the Core fit's; else daylight constants measured against each Core's
 *  own solar meter and night constants refitted on the panel's own nights of a span (for the slots on them, when mixed), with the
 *  scale guard's clause where a slot's is on. PURE. */
function constantsPhrase(c: Pick<UcChecks, 'fieldSlots' | 'nightConstants'>, lang: Lang): string {
  const es = lang === 'es';
  const t = nightTermsOfChecks(c);
  if (t.nightBasis === 'core-fit' || t.nightFrom == null || t.nightTo == null) {
    return es ? 'con constantes medidas contra el propio medidor solar de cada Core' : "on constants measured against each Core's own solar meter";
  }
  const clause = scaleClauseText(t, lang);
  const mixed = t.nightBasis === 'mixed'
    ? (es
      ? ` para ${slotsNamed(t.nightPanelSlots ?? [], 'es')} (las constantes nocturnas medidas para ${slotsNamed(t.nightCoreSlots ?? [], 'es')})`
      : ` for ${slotsNamed(t.nightPanelSlots ?? [], 'en')} (the measured night constants for ${slotsNamed(t.nightCoreSlots ?? [], 'en')})`)
    : '';
  return es
    ? `con constantes diurnas medidas contra el propio medidor solar de cada Core y constantes nocturnas reajustadas sobre las propias noches del panel del ${t.nightFrom} al ${t.nightTo}${mixed}${clause}`
    : `on daylight constants measured against each Core's own solar meter and night constants refitted on the panel's own nights of ${t.nightFrom} to ${t.nightTo}${mixed}${clause}`;
}

/** v1.211.0 — the night ledger's columns of the balance's night terms over the field slots, in the form of pv_basis_slots:
 *  pv_night_basis ('1:N,2:N,3:C': N the panel's own nights, C the Cores' fit) and pv_upper_scale ('1:1.0269,2:1.0450,3:-': ŝ to
 *  4 decimals where the scale guard is on, '-' where it is off). Null with no field slot. PURE. */
export function pvNightLedgerColumns(c: Pick<UcChecks, 'fieldSlots' | 'nightConstants'>): { pvNightBasis: string | null; pvUpperScale: string | null } {
  const F = c.fieldSlots ?? [];
  if (F.length === 0) return { pvNightBasis: null, pvUpperScale: null };
  const nc = c.nightConstants ?? {};
  return {
    pvNightBasis: F.map((s) => `${s}:${nc[s]?.basis === 'panel-nights' ? 'N' : 'C'}`).join(','),
    pvUpperScale: F.map((s) => `${s}:${(nc[s]?.kappa ?? 0) > 0 && nc[s].scale != null ? (nc[s].scale as number).toFixed(4) : '-'}`).join(','),
  };
}

/** v1.211.0 — the log line's account of the balance's night terms (index.ts logPvBasisOnChange): the daylight-only ratio plain and at
 *  the nights' scale, the night residual on the night basis with each slot's nights (a Core-fit slot names why: too few nights, a
 *  singular fit, a fitted value out of bounds, no Core fit, or no capacity), the span, the residual on the Cores' fit, each slot's ŝ
 *  to 3 decimals ("(off)" where the guard is off), and R without the guard. A Core-fit fallback raises R by the stale bias, so its cause is logged. Slot numbers only. PURE. */
export function nightTermsLogText(c: UcChecks): string {
  if (c.ratio == null || c.nightConstants == null) return '';
  const F = c.fieldSlots ?? [];
  const nc = c.nightConstants;
  const t = nightTermsOfChecks(c);
  const four = (n: number | null | undefined): string => (n == null ? '—' : n.toFixed(4));
  const kwh = (n: number | null | undefined): string => (n == null ? '—' : signedKwh(n));
  const why = (s: number): string => {
    const x = nc[s];
    if (x == null) return "the Cores' fit";
    if (x.why === 'too-few-nights') return `the Cores' fit (too few nights: ${x.nights})`;
    if (x.why === 'singular') return "the Cores' fit (a singular fit)";
    if (x.why === 'no-core-fit') return "the Cores' fit (none)";
    if (x.why === 'no-capacity') return "the Cores' fit (no capacity)";
    const r = x.rejected;
    if (x.why === 'bounds' && r != null) {
      // c_n and e_n are always fitted; g only on enough charge hours (a held g is never what refused the fit), so it is named last.
      const out = r.cn < NIGHT_FIT_CN_RANGE[0] || r.cn > NIGHT_FIT_CN_RANGE[1] ? `c_n ${r.cn.toFixed(2)}`
        : r.en < NIGHT_FIT_EN_RANGE_W[0] || r.en > NIGHT_FIT_EN_RANGE_W[1] ? `e_n ${Math.round(r.en)} W` : `g ${r.gn.toFixed(3)}`;
      return `the Cores' fit (bounds: ${out})`;
    }
    return `the Cores' fit (${x.why ?? 'fallback'})`;
  };
  const firstPanel = F.find((s) => nc[s]?.basis === 'panel-nights');
  const per = F.map((s) => `slot ${s} ${nc[s]?.basis === 'panel-nights' ? `${nc[s].nights}${s === firstPanel ? ' nights' : ''}` : why(s)}`).join(', ');
  const basisWords = t.nightBasis === 'panel-nights' ? "the panel's own nights" : t.nightBasis === 'mixed' ? "the panel's own nights and the Cores' fit" : "the Cores' fit";
  const span = t.nightFrom != null && t.nightTo != null ? `, ${t.nightFrom}..${t.nightTo}` : '';
  const scale = F.map((s) => {
    const x = nc[s];
    if (x?.scale == null) return `slot ${s} —`;
    return `slot ${s} ${x.scale.toFixed(3)}${x.kappa > 0 ? '' : ' (off)'}`;
  }).join(', ');
  return `; daylight alone ${four(c.balanceDaylightRatio)} (${four(c.guardedDaylightRatio)} at the nights' scale), nights ${kwh(c.nightResidualKwhPerNight)} kWh a night on ${basisWords} (${per}${span}; ${kwh(c.nightResidualCoreFitKwhPerNight)} on the Cores' fit); scale ${scale}; ${four(c.ratioUnguarded)} without the scale guard`;
}

/** The change key's part for the night terms: the night basis and each field slot's κ rounded to 0.005 (a basis or guard change logs
 *  once). PURE. */
export function nightTermsLogKey(c: Pick<UcChecks, 'fieldSlots' | 'nightConstants'>): string {
  const nc = c.nightConstants ?? {};
  return (c.fieldSlots ?? []).map((s) => `${s}${nc[s]?.basis === 'panel-nights' ? 'N' : 'C'}${(Math.round((nc[s]?.kappa ?? 0) / 0.005) * 0.005).toFixed(3)}`).join(',');
}

/** The evening push's short basis sentence. PURE. */
export function pvBasisPushText(d: Pick<PvBasisDecoration, 'pvBasis' | 'pvBasisChecks' | 'pvBasisRefusedBy'>, lang: Lang = 'en'): string {
  const es = lang === 'es';
  if (d.pvBasis != null) {
    const c = d.pvBasisChecks;
    // v1.212.0 — in a low-solar week the push names the week's own line (4 decimals); otherwise it reads as before.
    const low = c?.lowSolar === true && c.line != null;
    const fig = c?.ratio == null ? ''
      : low
        ? (es ? ` (balance de energía de 7 días ${r4s(c.ratio)}, se rechaza por encima de ${r4s(c.line as number)} en esta semana de poca solar)` : ` (7-day energy balance ${r4s(c.ratio)}, refused above ${r4s(c.line as number)} in this low-solar week)`)
        : (es ? ` (balance de energía de 7 días ${r4s(c.ratio)}, se rechaza por encima de ${f2(c.threshold)})` : ` (7-day energy balance ${r4s(c.ratio)}, refused above ${f2(c.threshold)})`);
    return es ? ` Solar de las lecturas del panel${fig}.` : ` Solar from the panel's readings${fig}.`;
  }
  if (d.pvBasisRefusedBy != null) {
    // G2: with an arm on the panel's readings that may hold or write (armedDay), about the plan shown only.
    const shown = d.pvBasisRefusedBy.armedDay != null;
    return es ? ` Solar del panel no usada${shown ? ' en el plan que se muestra' : ''}: ${pvBasisReasonText(d.pvBasisRefusedBy, 'es')}.` : ` Panel solar not used${shown ? ' in the plan shown' : ''}: ${pvBasisReasonText(d.pvBasisRefusedBy, 'en')}.`;
  }
  return '';
}

/**
 * What a plan carries of the selection (null on (a) and on a shadow leg: nothing is put on those). The sentence: the accepted text on
 * a plan sized on the planning band; the refused sentence on a cushion-only plan; none on a refused plan (its basisBlockedBy carries
 * the reason: nightChargeAdvisor's panelBasisRefusal) and none on the transient class. PURE.
 */
export function pvBasisDecoration(o: {
  sel: PvSelection;
  asOfDay: string;
  /** The plan sized: basisComplete with requiredExtraKwh set, and whether it is a cushion-only plan. */
  plan: { sized: boolean; cushionOnly: boolean };
  /** The planning band's calibration (when (b) was used). */
  calScoredDays: number;
  admittedDays: number | null;
}): PvBasisDecoration | null {
  const { sel } = o;
  if (sel.use === 'keep-previous' || sel.published) return null;
  const v = sel.verdict;
  const base = {
    pvBasisAsOfDay: o.asOfDay,
    pvBasisSlots: v != null && v.asOfDay === o.asOfDay ? v.sources.map((s) => ({ slot: s.slot, source: s.source })) : null,
    pvBasisChecks: v != null && v.asOfDay === o.asOfDay ? v.checks : null,
  };
  if (sel.use === 'planning' && v != null) {
    const basis: PvBasisKind = v.basis === 'mixed' ? 'mixed' : 'panel';
    return {
      ...base, pvBasis: basis, pvBasisRefusedBy: null,
      pvBasisText: o.plan.sized ? panelPvBasisText({ verdict: v, calScoredDays: o.calScoredDays, admittedDays: o.admittedDays }) : '',
    };
  }
  if (sel.transient) return { ...base, pvBasis: null, pvBasisRefusedBy: null, pvBasisTransient: true, pvBasisText: '' };
  const r = sel.reason;
  return {
    ...base, pvBasis: null, pvBasisRefusedBy: r,
    pvBasisText: r != null && o.plan.cushionOnly && o.plan.sized ? pvBasisRefusedText(r) : '',
  };
}

/** The plan with its selection put on it: the fields, and the sentence closing its rationale. Null ⇒ the plan as it is. PURE. */
export function withPvBasis<P extends { rationale: string }>(plan: P, d: PvBasisDecoration | null): P {
  if (d == null) return plan;
  return {
    ...plan,
    rationale: `${plan.rationale}${d.pvBasisText}`,
    pvBasis: d.pvBasis,
    pvBasisAsOfDay: d.pvBasisAsOfDay,
    pvBasisSlots: d.pvBasisSlots,
    pvBasisChecks: d.pvBasisChecks,
    pvBasisRefusedBy: d.pvBasisRefusedBy,
    ...(d.pvBasisTransient ? { pvBasisTransient: true as const } : {}),
    pvBasisText: d.pvBasisText,
  };
}
