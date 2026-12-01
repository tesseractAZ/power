/**
 * plannedSessionRebuild.ts — v1.210.3. THE EcoFlow MQTT SESSION IS RENEWED ONCE A DAY, AT A QUIET HOUR.
 *
 * THE OBSERVATION. The panel's cloud feed stalled about every 48 h (four stalls, each about 48 h after the
 * previous session rebuild): the message rate fell to zero, the shadow staleness detector latched, and
 * about 5 minutes later the telemetry-blind remediation rebuilt the session (blindRemediation.ts) and data
 * returned within about 2 minutes. The likeliest cause is the broker ending a session about 48 h after it
 * opened, the clock restarting at every rebuild. One stall fell inside a running force-charge: it recovered
 * in time, but a stall at the moment the software stop is due leaves the add-on briefly blind.
 *
 * THE CHANGE. The session is rebuilt on purpose, through the same `rebuildMqttSession` the self-heal uses
 * (index.ts), once a day inside the day's PLANNED HOUR (plannedHourStart): an hour of the site day in which no
 * tariff window is open or opens within PLANNED_REBUILD_MARGIN_MS and which keeps that margin before the evening
 * plan and stays out of its catch-up, starting at PLANNED_REBUILD_START_MIN (20:00) or as close before it as
 * there is one. On the APS preset at its 21:30 evening time that is 20:00–21:00 every day; a tariff or an evening
 * time that covers 20:00 moves it to an earlier clear hour (or the first one after 20:00), and a day with none is
 * skipped. So no session lives long enough to reach the expiry, and the expiry never lands in a charge window.
 * The session is one per account (one certificate, one client, every device's topics on it), so one rebuild
 * renews both panels of a two-panel plant.
 *
 * ONLY WHEN SAFE (decidePlannedRebuild): a session open and connected, the telemetry-blind path idle, no
 * rate-collapse heal clock running, the self-heal able to remediate (a rebuild that brought no data back
 * would otherwise alarm with no remedy), no device write in flight or settling, no smart-panel slot reading
 * force-charge ON, nothing of the night-charge record open (nightChargeHold; a leg armed for a window that
 * opens more than the margin away, with nothing written, holds nothing: legDormant), no tariff window now or
 * within the margin (tariffWindowNear), not within that margin of the evening plan, and a session at least
 * PLANNED_REBUILD_MIN_AGE_MS old. A guard re-checks each minute inside the hour; a day it holds to the end is
 * skipped, and the next try is the next day.
 *
 * THE AGE BOUND. With the same planned hour each day and no day skipped whole, a session is rebuilt before it
 * is 24 h + MIN_AGE = 30 h old (plus one tick, and one hour across a daylight-saving change in a zone that has
 * one): a session opened just after the hour's start minus 5 h is under 6 h old for the whole hour and goes to
 * the next day's. Where the planned hour moves later from one day to the next, the bound grows by as much; a
 * day skipped whole adds 24 h.
 *
 * ACCOUNTING. The planned rebuild books nothing: the self-heal's rolling budget, its cooldown and the
 * blind path's minimum gap are untouched, it is not logged as a heal (its lines start `mqtt:`, never
 * `self-heal:`), and, because it runs only while the self-heal could remediate, a planned rebuild that brings
 * no data back meets the existing blind detection with its remedy available, as an outage would then.
 *
 * PURE apart from the scheduler's own memory (the day of its last rebuild, the day's planned hour and the skip
 * reasons it has logged); the clock, the zone and every input are arguments.
 */
import { zonedParts, zonedWallTimeMs } from './siteTime.js';
import { rateAt, localParts, inHourWindow, type TariffModel } from './tariff.js';
import { nominalCheapWindow } from './chargeWindows.js';
import { legResolved, trailingResolved, ceilingRestorePending, type ChargeCycleState } from './chargeCycle.js';
import { forceChargeInFlight, FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS } from './nightForceCharge.js';
import { REVERT_READBACK_GRACE_MS, APPLY_LEAD_MS, type NightActuationState } from './nightChargeActuator.js';
import type { BlindRemediationPhase } from './blindRemediation.js';

const MINUTE_MS = 60_000;
const HOUR_MS = 3_600_000;
const DAY_MIN = 24 * 60;

/** The preferred start of the planned hour, a minute of the site day (20:00): after on-peak (16:00–19:00 on the
 *  APS preset), before the 21:30 evening plan, far from the overnight (23:00–05:00) and mid-day (10:00–15:00)
 *  windows. The day's planned hour starts here, or at the latest clear minute before it (plannedHourStart). */
export const PLANNED_REBUILD_START_MIN = 20 * 60;
/** How long the planned hour stays open: a guard that clears inside it still gets the day's rebuild. */
export const PLANNED_REBUILD_WINDOW_MS = 60 * MINUTE_MS;
/** A session younger than this is not rebuilt: a heal or a restart renewed it recently. */
export const PLANNED_REBUILD_MIN_AGE_MS = 6 * HOUR_MS;
/** No rebuild starts within this long of a tariff window or the evening plan: a failed rebuild is seen by
 *  the telemetry-blind detector 5 min after the last good data and remediated at once by the existing
 *  path, well inside it. */
export const PLANNED_REBUILD_MARGIN_MS = 30 * MINUTE_MS;
/** A device write that ended under this long ago may still be settling on the readback it is verified by
 *  (the restore's readback grace). */
export const WRITE_SETTLE_MS = REVERT_READBACK_GRACE_MS;
/** The documented age bound with the same planned hour each day and no day skipped whole (before the tick and a
 *  daylight-saving hour). */
export const PLANNED_REBUILD_AGE_BOUND_MS = 24 * HOUR_MS + PLANNED_REBUILD_MIN_AGE_MS;

export type PlannedRebuildSkipReason =
  | 'no-session' | 'blind' | 'starved' | 'no-remedy' | 'write' | 'force-charge' | 'night-charge' | 'tariff' | 'evening'
  | 'young' | 'no-quiet-hour' | 'unreadable';

/** The evening plan's fire time and catch-up cut-off, minutes of the site day (nightSchedule.ts). */
export interface EveningSpan { fireMin: number; cutoffMin: number }

export interface PlannedRebuildInputs {
  nowMs: number;
  /** The site time zone (siteTime.ts siteTimeZone). */
  zone: string;
  /** When the scheduler started: a day whose planned time is at or before it is not tried. */
  armedAtMs: number;
  /** The site day (YYYY-MM-DD) of the last planned rebuild: at most one a day. */
  lastRebuildDay: string | null;
  /** When the current session was opened (start-up, a heal or a planned rebuild); null when no session is
   *  open and connected. */
  sessionOpenedAtMs: number | null;
  /** `canRemediate`: the self-heal could remediate now (sessionSelfHeal.ts canRemediateNow: its rolling budget
   *  not spent, its last heal 15 min ago or more). */
  selfHeal: { blindPhase: BlindRemediationPhase; starvedSinceMs: number | null; canRemediate: boolean };
  writes: {
    /** Device writes whose call has not returned (ecoflow/commands.ts deviceWriteActivity). */
    inFlight: number;
    /** When the last device write returned; null when none has since start-up. */
    lastEndedAtMs: number | null;
    /** The night-charge actuation tick is running. */
    actuationTick: boolean;
    /** A Charge Now write is awaiting its readback. */
    chargeNowVerify: boolean;
  };
  /** A smart-panel slot reads force-charge ON now (panelForceChargeOn). */
  forceChargeOn: boolean;
  /** What the night-charge record still holds open (nightChargeHold), or null. */
  nightCharge: string | null;
  /** The tariff window open now or within the margin (tariffWindowNear), or null. */
  tariffWindow: string | null;
  /** The evening plan's fire time and cut-off, minutes of the site day; null when there is no evening job. */
  evening: EveningSpan | null;
  /** The day's planned hour, its first minute of the site day (plannedHourStart); absent: PLANNED_REBUILD_START_MIN. */
  windowStartMin?: number;
}

export type PlannedRebuildDecision =
  | { kind: 'notYet' }
  | { kind: 'skip'; day: string; reason: PlannedRebuildSkipReason; text: string }
  | { kind: 'rebuild'; day: string; ageMs: number };

const NOT_YET: PlannedRebuildDecision = Object.freeze({ kind: 'notYet' }) as PlannedRebuildDecision;

const pad2 = (n: number): string => String(n).padStart(2, '0');
/** A minute of the day as HH:MM. */
export function fmtMinuteOfDay(min: number): string {
  return `${pad2(Math.floor(min / 60) % 24)}:${pad2(min % 60)}`;
}
/** An age in hours, one decimal, rounded down (5 h 59 min reads 5.9 h, never 6.0 h). */
export function fmtAgeHours(ms: number): string {
  return `${(Math.floor(ms / (HOUR_MS / 10)) / 10).toFixed(1)} h`;
}

/**
 * PURE. The site day whose planned hour `nowMs` lies in, or null: outside [startMin, startMin + 60 min) on the
 * zone's wall clock, on a day whose planned hour began at or before the scheduler started (the first planned
 * time after start-up), or on the day of the last planned rebuild (one a day).
 */
export function plannedWindowDay(
  nowMs: number, zone: string, armedAtMs: number, lastRebuildDay: string | null, startMin: number = PLANNED_REBUILD_START_MIN,
): string | null {
  const p = zonedParts(nowMs, zone);
  const nowMin = p.hour * 60 + p.minute;
  const endMin = startMin + PLANNED_REBUILD_WINDOW_MS / MINUTE_MS;
  if (nowMin < startMin || nowMin >= endMin) return null;
  const a = zonedParts(armedAtMs, zone);
  if (a.ymd === p.ymd && a.hour * 60 + a.minute >= startMin) return null;
  if (lastRebuildDay === p.ymd) return null;
  return p.ymd;
}

/** PURE. The day's decision at `nowMs`. */
export function decidePlannedRebuild(i: PlannedRebuildInputs): PlannedRebuildDecision {
  const day = plannedWindowDay(i.nowMs, i.zone, i.armedAtMs, i.lastRebuildDay, i.windowStartMin);
  if (day == null) return NOT_YET;
  const p = zonedParts(i.nowMs, i.zone);
  const nowMin = p.hour * 60 + p.minute;

  const skip = (reason: PlannedRebuildSkipReason, text: string): PlannedRebuildDecision =>
    ({ kind: 'skip', day, reason, text });
  if (i.sessionOpenedAtMs == null) {
    return skip('no-session', 'no MQTT session is open and connected (a session that is down is the self-heal\'s)');
  }
  if (i.selfHeal.blindPhase !== 'idle') {
    return skip('blind', `the telemetry-blind path is ${i.selfHeal.blindPhase} (the outage is the self-heal's)`);
  }
  if (i.selfHeal.starvedSinceMs != null) {
    return skip('starved', 'the self-heal is timing a message-rate collapse');
  }
  if (!i.selfHeal.canRemediate) {
    return skip('no-remedy', 'the self-heal could not remediate a rebuild that brought no data back (its rolling budget is spent, or its last heal was under 15 min ago)');
  }
  if (i.writes.inFlight > 0 || i.writes.actuationTick || i.writes.chargeNowVerify) {
    return skip('write', 'a device write is in flight or awaiting its readback');
  }
  if (i.writes.lastEndedAtMs != null && i.nowMs - i.writes.lastEndedAtMs < WRITE_SETTLE_MS) {
    return skip('write', `a device write returned under ${WRITE_SETTLE_MS / MINUTE_MS} min ago, so its readback may still be settling`);
  }
  if (i.forceChargeOn) return skip('force-charge', 'a smart-panel slot reads force-charge ON');
  if (i.nightCharge != null) return skip('night-charge', i.nightCharge);
  if (i.tariffWindow != null) return skip('tariff', i.tariffWindow);
  const marginMin = PLANNED_REBUILD_MARGIN_MS / MINUTE_MS;
  if (i.evening != null && nowMin + marginMin >= i.evening.fireMin && nowMin < i.evening.cutoffMin) {
    return skip('evening', `the evening plan runs at ${fmtMinuteOfDay(i.evening.fireMin)}, within ${marginMin} min`);
  }
  const ageMs = i.nowMs - i.sessionOpenedAtMs;
  if (ageMs < PLANNED_REBUILD_MIN_AGE_MS) {
    return skip('young', `the session is only ${fmtAgeHours(ageMs)} old (under ${PLANNED_REBUILD_MIN_AGE_MS / HOUR_MS} h)`);
  }
  return { kind: 'rebuild', day, ageMs };
}

/**
 * PURE. An armed leg that holds nothing yet: nothing of it attempted on the device (the reserve write, the
 * force-charge ON, the panel ceiling sync) and its first write (APPLY_LEAD_MS before its window opens) more than
 * PLANNED_REBUILD_MARGIN_MS away. A rebuild then cannot reach that write: one that brings no data back is
 * detected and remediated or alarmed long before it. The case it exists for: on the APS preset a Saturday plan
 * arms Monday 00:00–05:00 (no weekend night is a charge window), and holding Sunday's planned hour for it let a
 * session reach the ~48 h expiry every Monday. A leg with no window is never dormant.
 */
export function legDormant(l: NightActuationState, nowMs: number): boolean {
  if (l.applyAttemptedAtMs != null || l.appliedAtMs != null) return false;
  if (l.forceChargeOnAtMs != null) return false;
  if (l.forceChargeCeilingAttemptedAtMs != null) return false;
  return l.windowStartMs != null && l.windowStartMs - APPLY_LEAD_MS > nowMs + PLANNED_REBUILD_MARGIN_MS;
}

/**
 * PURE. What the night-charge record still holds open, in words, or null: a force-charge of ours ON or its
 * OFF unverified; the active leg due to write within the margin, or holding a write not yet restored and read
 * back (legResolved, unless legDormant); a leg armed behind it and due within the margin; a trailing leg still
 * confirming its OFF; the panel's force-charge ceiling still to be restored while restore attempts remain.
 */
export function nightChargeHold(c: ChargeCycleState, nowMs: number, liveReservePct: number | null): string | null {
  const a = c.active;
  if (forceChargeInFlight(a)) return 'a night-charge force-charge is ON or its OFF has not verified';
  if (a.day != null && !legResolved(a, nowMs, liveReservePct) && !legDormant(a, nowMs)) {
    return `the ${a.day} night-charge leg writes within ${PLANNED_REBUILD_MARGIN_MS / MINUTE_MS} min, or holds a write not yet restored and read back`;
  }
  if (c.pendingLegs.some((l) => !legDormant(l, nowMs))) {
    return `a night-charge leg armed behind the active one writes within ${PLANNED_REBUILD_MARGIN_MS / MINUTE_MS} min`;
  }
  if (c.trailing != null && !trailingResolved(c.trailing)) {
    return 'a previous night-charge leg is still confirming its force-charge OFF';
  }
  if (ceilingRestorePending(a) && a.forceChargeCeilingRestoreAttempts < FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS) {
    return 'the panel\'s force-charge ceiling is still to be restored';
  }
  return null;
}

/**
 * PURE. The tariff window an instant lies in, or null: a period of the plan other than its off-peak
 * catch-all (on the APS preset the on-peak, winter super off-peak and overnight periods), or the nominal
 * cheap window when that window IS the catch-all (a two-tier plan charging off-peak).
 */
export function tariffWindowAt(model: TariffModel, tsMs: number): string | null {
  const slice = rateAt(model, tsMs);
  if (slice.periodId !== model.offPeak.id) return slice.periodId;
  const cheap = nominalCheapWindow(model);
  if (cheap != null && cheap.periodId === model.offPeak.id) {
    const hour = localParts(tsMs, model.timezone).hour;
    if (inHourWindow(hour, cheap.startHour, (cheap.startHour + cheap.lengthHours) % 24)) return `${cheap.periodId} charge`;
  }
  return null;
}

/** PURE. The tariff window open at `nowMs` or opening within `marginMs`, in words, or null. Windows are
 *  hour-aligned, so the two ends of a span under an hour see every window that touches it. */
export function tariffWindowNear(model: TariffModel, nowMs: number, marginMs: number = PLANNED_REBUILD_MARGIN_MS): string | null {
  const now = tariffWindowAt(model, nowMs);
  if (now != null) return `the tariff's ${now} window is open`;
  const soon = tariffWindowAt(model, nowMs + marginMs);
  if (soon != null) return `the tariff's ${soon} window opens within ${marginMs / MINUTE_MS} min`;
  return null;
}

/**
 * PURE. The first minute of `ymd`'s planned hour on the site clock, or null when the day has none. A minute is
 * QUIET when no tariff window is open at it or opens within the margin (tariffWindowNear, on the tariff in
 * effect) and it is not within the margin before the evening plan's fire time or inside its catch-up
 * [fire, cut-off). The planned hour is a run of PLANNED_REBUILD_WINDOW_MS quiet minutes inside the day: the one
 * starting latest at or before PLANNED_REBUILD_START_MIN, or with none the one starting earliest after it. On the
 * APS preset with its 21:30 evening time that is 20:00 every day; an earlier evening time, or a tariff with a
 * window over 20:00, moves it to an earlier clear hour (a weekday afternoon or morning, a weekend afternoon). A
 * two-tier plan charging off-peak from 20:00 with on-peak 15–20 on weekdays has none on a weekday. Preferring
 * the earlier side keeps the hour from jumping late on a day with more quiet minutes (a weekend), which would
 * lengthen the session that spans the jump. Every minute of the day is evaluated, so it is computed once a day
 * (PlannedRebuildScheduler).
 */
export function plannedHourStart(ymd: string, zone: string, model: TariffModel, evening: EveningSpan | null): number | null {
  const marginMin = PLANNED_REBUILD_MARGIN_MS / MINUTE_MS;
  const lenMin = PLANNED_REBUILD_WINDOW_MS / MINUTE_MS;
  const quietRun = new Array<number>(DAY_MIN + 1).fill(0); // quiet minutes in a row from each minute
  for (let m = DAY_MIN - 1; m >= 0; m--) {
    const nearEvening = evening != null && m + marginMin >= evening.fireMin && m < evening.cutoffMin;
    const quiet = !nearEvening && tariffWindowNear(model, zonedWallTimeMs(ymd, Math.floor(m / 60), m % 60, zone)) == null;
    quietRun[m] = quiet ? quietRun[m + 1] + 1 : 0;
  }
  let atOrBefore: number | null = null;
  let after: number | null = null;
  for (let m = 0; m + lenMin <= DAY_MIN; m++) {
    if (quietRun[m] < lenMin) continue;
    if (m <= PLANNED_REBUILD_START_MIN) atOrBefore = m;
    else if (after == null) after = m;
  }
  return atOrBefore ?? after;
}

/** PURE. A slot of any smart panel reads force-charge ON (every panel: one session serves them all). */
export function panelForceChargeOn(devices: Record<string, { projection?: unknown } | undefined>): boolean {
  for (const d of Object.values(devices)) {
    const proj = d?.projection as { kind?: string; sources?: Array<{ forceCharge?: string | null } | null> } | undefined;
    if (proj?.kind !== 'shp2') continue;
    if ((proj.sources ?? []).some((s) => s?.forceCharge === 'FORCE_CHARGE_ON')) return true;
  }
  return false;
}

/** The scheduler's skip line is due: the first time `reason` holds on `day`. Forgets other days. MUTATES `logged`. */
export function skipLogDue(logged: Set<string>, day: string, reason: PlannedRebuildSkipReason): boolean {
  for (const k of [...logged]) if (!k.startsWith(`${day}|`)) logged.delete(k);
  const key = `${day}|${reason}`;
  if (logged.has(key)) return false;
  logged.add(key);
  return true;
}

/** The info line of a planned rebuild. */
export function plannedRebuildLine(ageMs: number): string {
  return `mqtt: planned session rebuild — the EcoFlow MQTT session is ${fmtAgeHours(ageMs)} old; it is renewed once a day `
    + 'at a quiet hour because the cloud feed has stalled about 48 h after a session opened. Not a heal: the self-heal budget is not spent.';
}

/** The info line of a skip (once per reason per site day), inside the planned hour that starts at `startMin`. */
export function plannedSkipLine(text: string, startMin: number = PLANNED_REBUILD_START_MIN): string {
  const endMin = startMin + PLANNED_REBUILD_WINDOW_MS / MINUTE_MS;
  return `mqtt: planned session rebuild skipped for now — ${text} (checked again each minute until ${fmtMinuteOfDay(endMin)}; `
    + 'otherwise the next try is tomorrow)';
}

/** The info line of a day with no planned hour (once a site day). */
export function plannedNoHourLine(text: string): string {
  return `mqtt: planned session rebuild skipped today — ${text}; the next try is tomorrow`;
}

/** The text of a day with no planned hour. */
export const NO_QUIET_HOUR_TEXT = `no hour of the site day is clear of the tariff's windows (and ${PLANNED_REBUILD_MARGIN_MS / MINUTE_MS} min before each) and of the evening plan`;

/** What the scheduler reads at each tick: every input but the clock, the zone, the planned hour and its own memory. */
export type PlannedRebuildReadings = Omit<PlannedRebuildInputs, 'nowMs' | 'zone' | 'armedAtMs' | 'lastRebuildDay' | 'windowStartMin'>;

export interface PlannedRebuildDeps {
  armedAtMs: number;
  zone: string;
  /** The first minute of a site day's planned hour, or null when the day has none (plannedHourStart on the tariff
   *  and the evening plan in effect). Asked once a site day. Absent: PLANNED_REBUILD_START_MIN every day. */
  hourOf?: (ymd: string) => number | null;
  read: (nowMs: number) => PlannedRebuildReadings;
  /** The self-heal's rebuild, with nothing booked. */
  rebuild: () => void;
  log: (m: string) => void;
}

/**
 * The thin driver: one call a minute. Books nothing; its only memory is the day, the day's planned hour and the
 * logged skips. Outside an eligible planned hour it reads nothing, logs nothing and rebuilds nothing. Readings
 * that cannot be taken, or a planned hour that cannot be worked out, hold the rebuild (a skip, logged once a
 * day), never let it through. A day with no planned hour logs its one line in the hour it would have had by
 * preference (from PLANNED_REBUILD_START_MIN).
 */
export class PlannedRebuildScheduler {
  private lastRebuildDay: string | null = null;
  private readonly logged = new Set<string>();
  private hourDay: string | null = null;
  private hour: { startMin: number | null; error: string | null } = { startMin: null, error: null };
  constructor(private readonly deps: PlannedRebuildDeps) {}

  /** The planned hour of `ymd`, worked out on the first tick of the site day. */
  private plannedHour(ymd: string): { startMin: number | null; error: string | null } {
    if (this.hourDay !== ymd) {
      this.hourDay = ymd;
      try {
        this.hour = { startMin: this.deps.hourOf != null ? this.deps.hourOf(ymd) : PLANNED_REBUILD_START_MIN, error: null };
      } catch (e: any) {
        this.hour = { startMin: null, error: String(e?.message ?? e) };
      }
    }
    return this.hour;
  }

  tick(nowMs: number): PlannedRebuildDecision {
    const hour = this.plannedHour(zonedParts(nowMs, this.deps.zone).ymd);
    const startMin = hour.startMin ?? PLANNED_REBUILD_START_MIN;
    const day = plannedWindowDay(nowMs, this.deps.zone, this.deps.armedAtMs, this.lastRebuildDay, startMin);
    if (day == null) return NOT_YET;
    let d: PlannedRebuildDecision;
    if (hour.startMin == null) {
      d = hour.error == null
        ? { kind: 'skip', day, reason: 'no-quiet-hour', text: NO_QUIET_HOUR_TEXT }
        : { kind: 'skip', day, reason: 'unreadable', text: `the planned hour could not be worked out (${hour.error})` };
    } else {
      try {
        d = decidePlannedRebuild({
          ...this.deps.read(nowMs), nowMs, zone: this.deps.zone, armedAtMs: this.deps.armedAtMs, lastRebuildDay: this.lastRebuildDay,
          windowStartMin: hour.startMin,
        });
      } catch (e: any) {
        d = { kind: 'skip', day, reason: 'unreadable', text: `the readings could not be taken (${e?.message ?? e})` };
      }
    }
    if (d.kind === 'rebuild') {
      this.lastRebuildDay = d.day; // the day is spent before the rebuild runs: a throw is not retried
      this.deps.log(plannedRebuildLine(d.ageMs));
      try {
        this.deps.rebuild();
      } catch (e: any) {
        this.deps.log(`mqtt: planned session rebuild failed to start (${e?.message ?? e})`);
      }
    } else if (d.kind === 'skip' && skipLogDue(this.logged, d.day, d.reason)) {
      this.deps.log(hour.startMin == null ? plannedNoHourLine(d.text) : plannedSkipLine(d.text, hour.startMin));
    }
    return d;
  }
}
