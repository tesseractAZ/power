/**
 * v1.230.0 — A CRITICAL ALARM STANDS UNTIL SOMEBODY HAS SEEN IT, AND A FAULT IN THE EQUIPMENT IS REPEATED UNTIL THEN.
 *
 * WHAT HAPPENED. A critical was announced and pushed once, when it came, and never again: after every restart the replay gates hold it as
 * already announced. One that came while the house was asleep or empty was played for less than a minute and then stood for days on a list
 * nobody opened. Its announcement ended "Acknowledge at console", and there was nothing on the console to acknowledge.
 *
 * WHAT THIS MODULE IS. The memory of every critical that stands (one record a fault: the alert's id and its error code), who acknowledged
 * it and when, and the reminders a fault in the equipment owes until then. Pure functions over the records, and a controller that keeps
 * them in a file. It raises nothing, mutes nothing and ends nothing: the alert, its card, its push and its first announcement are the alert
 * monitor's and the broadcast's, before and after an acknowledgement. What an acknowledgement ends is the reminders.
 * Four warnings are a fault in the equipment as well (EQUIPMENT_WARNINGS): they keep their level and are in here beside the criticals.
 *
 * WHEN A RECORD ENDS. Once the fault has been out of the published set for CRITICAL_GONE_MS: a panel that drops off EcoFlow's cloud for a
 * few seconds takes its alarms with it, and the acknowledgement must not go with them. A different error code is a different fault.
 */
import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from './atomicWrite.js';
import type { Alert } from './alerts.js';

/** The fault has been out of the published set for this long: it is over, and its next coming is a new one. */
export const CRITICAL_GONE_MS = 30 * 60_000;
/** A reminder falls due this long after the fault was first seen, and then at each of REMIND_HOURS on the site clock. */
export const REMIND_FIRST_MS = 60 * 60_000;
export const REMIND_HOURS: readonly number[] = [9, 18];
/** The first one is made only when it falls in these hours of the site clock; outside them the next of REMIND_HOURS is. */
export const REMIND_DAY_HOURS: readonly [number, number] = [7, 22];
/** A reminder that could not be made when it fell due is made late by at most this much. */
export const REMIND_LATE_MS = 3 * 60 * 60_000;

/** The criticals that say a part of the equipment itself is at fault, by id. Every critical temperature counts as well (category Thermal). */
const EQUIPMENT_FAULTS: readonly string[] = ['shp2-src-err-', 'dpu-err-', 'shp2-pool-out', 'vdiff-crit-', 'cell-ovp-', 'soh-crit-'];
/** The warnings that say so: a battery's slot without its hardware link, a battery out of the pool (a warning while more than half of the pool is
 *  left and the grid is there: one of three), the error code of a solar input, a pack with a confirmed defect. */
const EQUIPMENT_WARNINGS: readonly string[] = ['shp2-src-hw-', 'shp2-pool-out', 'dpu-pvh-err-', 'dpu-pvl-err-', 'pack-defective-'];

/** An alarm about a physical part: an error code, a battery out of the pool, a cell, a temperature. Not the battery level, the reserve,
 *  the weather, the feeds or the computer this runs on: those have alarms of their own. */
export function isEquipmentFault(a: Pick<Alert, 'id' | 'severity' | 'category' | 'source'>): boolean {
  if (a.source === 'learned') return false;
  if (a.severity === 'critical' && a.category === 'Thermal') return true;
  return (a.severity === 'critical' ? EQUIPMENT_FAULTS : a.severity === 'warning' ? EQUIPMENT_WARNINGS : []).some((p) => a.id.startsWith(p));
}

/** Who pressed it. */
export type AckSource = 'web' | 'api';

export interface CriticalRecord {
  /** When the alarm began, as far as anybody knows. */
  sinceMs: number;
  /** When this module first saw it, and last saw it standing. */
  seenMs: number;
  lastMs: number;
  ackMs: number | null;
  ackBy: AckSource | null;
  /** v1.231.0 — of a fault that is a warning and a critical in turn (standsAs): since when it is a warning, and no critical; 0, it has never been
   *  one. Not there while it is a critical… */
  warnMs?: number;
  /** …since when it is a critical, where it was a warning before… */
  worseMs?: number;
  /** …and that it was acknowledged before that. */
  ackedBefore?: true;
  /** The reminder last pushed, and last spoken, by the time it fell due. */
  pushedForMs: number | null;
  spokenForMs: number | null;
  /** v1.230.1 — its start is not looked up in the recorded readings: this version noted it, or has looked already. */
  dated?: true;
}
export type CriticalRecords = Map<string, CriticalRecord>;

/** v1.231.0 — it has been no critical for longer than CRITICAL_GONE_MS, or never one: as a critical it is a new one, as a fault that was gone is. */
const newAsCritical = (rec: Pick<CriticalRecord, 'warnMs'>, nowMs: number): boolean => rec.warnMs != null && nowMs - rec.warnMs > CRITICAL_GONE_MS;

/**
 * v1.231.0 — THE RECORD AS THE ALERT STANDS NOW: since when, from when its reminders count, and when it was acknowledged. One battery of three out
 * of the pool is a warning while the grid is there, and a critical in every outage. A new critical (newAsCritical) stands since it became one: its
 * first reminder falls due an hour later, and what was acknowledged before does not count for it, as a warning or in the last outage. What was
 * acknowledged of the critical holds for the warning. The page tells by `sinceMs` whether what was acknowledged on it is still this one.
 */
export function standsAs(rec: CriticalRecord, a: Pick<Alert, 'severity'>, nowMs: number): Pick<CriticalRecord, 'sinceMs' | 'seenMs' | 'ackMs'> {
  if (a.severity !== 'critical') return rec;
  if (newAsCritical(rec, nowMs)) return { sinceMs: nowMs, seenMs: nowMs, ackMs: null };
  return { sinceMs: rec.worseMs ?? rec.sinceMs, seenMs: rec.worseMs ?? rec.seenMs, ackMs: rec.ackedBefore === true ? null : rec.ackMs };
}

/** One fault: the alert and, where the same alert stands for different ones, its error code. */
export const criticalKey = (a: Pick<Alert, 'id' | 'fault'>): string => (a.fault ? `${a.id}|${a.fault}` : a.id);

/** The alarms somebody should see, every critical and every fault in the equipment: not one that annunciates nowhere (a bench spare, a Core in
 *  maintenance). */
export const criticalsOf = (alerts: readonly Alert[]): Alert[] => alerts.filter((a) => (a.severity === 'critical' || isEquipmentFault(a)) && a.annunciate !== false);

/** Bring the records up to `alerts`. True when there is something to save (`lastMs` alone is not: parseCriticals). */
export function syncCriticals(recs: CriticalRecords, alerts: readonly Alert[], nowMs: number, onsetOf: (id: string) => number | undefined): boolean {
  let changed = false;
  const standing = new Set<string>();
  for (const a of criticalsOf(alerts)) {
    const key = criticalKey(a);
    standing.add(key);
    const rec = recs.get(key);
    if (rec == null) {
      const onset = onsetOf(a.id);
      recs.set(key, {
        // The onset is the id's: of an alert whose code has just changed it is the first code's, and the new fault is as old as its code.
        sinceMs: onset != null && onset <= nowMs && ![...recs.keys()].some((k) => k.startsWith(`${a.id}|`)) ? onset : nowMs,
        seenMs: nowMs, lastMs: nowMs, ackMs: null, ackBy: null, pushedForMs: null, spokenForMs: null, dated: true,
        ...(a.severity === 'critical' ? {} : { warnMs: 0 }),
      });
      changed = true;
    } else {
      rec.lastMs = nowMs;
      const critical = a.severity === 'critical'; // v1.231.0
      if (critical && newAsCritical(rec, nowMs)) {
        rec.worseMs = nowMs;
        if (rec.ackMs != null) rec.ackedBefore = true;
      }
      if (critical === (rec.warnMs != null)) {
        if (critical) delete rec.warnMs; else rec.warnMs = nowMs;
        changed = true;
      }
    }
  }
  for (const [key, rec] of recs) {
    if (standing.has(key)) continue;
    if (nowMs < rec.lastMs) rec.lastMs = nowMs; // the clock was set back
    if (nowMs - rec.lastMs > CRITICAL_GONE_MS) {
      recs.delete(key);
      changed = true;
    }
  }
  return changed;
}

/** How far back the recorded readings are asked for the start of an error code: some 9,000 samples, one every 5 minutes. */
export const CODE_RUN_LOOKBACK_MS = 30 * 24 * 60 * 60_000;

/** v1.230.1 — the recorded series that holds the error code of a slot's alarm, and the code it stands on; null for every other alarm. */
export function slotCodeSeries(a: Pick<Alert, 'id' | 'fault' | 'sourceSn'>): { sn: string; metric: string; code: number } | null {
  const slot = /^shp2-src-err-(\d+)(?:-|$)/.exec(a.id)?.[1];
  const code = /^err(\d+)$/.exec(a.fault ?? '')?.[1];
  return slot != null && code != null && a.sourceSn != null ? { sn: a.sourceSn, metric: `src${slot}_err`, code: Number(code) } : null;
}

/** The site clock, as the reminders read it. */
export interface SiteClock {
  ymd: (ms: number) => string;
  hour: (ms: number) => number;
  /** That hour of that day, in epoch ms. */
  at: (ymd: string, hour: number) => number;
}

/** When the newest reminder fell due that this fault can still be reminded of at `nowMs`, or null. */
export function reminderDueAt(rec: Pick<CriticalRecord, 'seenMs' | 'ackMs'>, nowMs: number, clock: SiteClock): number | null {
  if (rec.ackMs != null) return null;
  const first = rec.seenMs + REMIND_FIRST_MS;
  const h = clock.hour(first);
  const times = REMIND_HOURS.map((x) => clock.at(clock.ymd(nowMs), x)).filter((t) => t >= first);
  if (h >= REMIND_DAY_HOURS[0] && h < REMIND_DAY_HOURS[1]) times.push(first);
  const last = Math.max(...times.filter((t) => t <= nowMs));
  return Number.isFinite(last) && nowMs - last <= REMIND_LATE_MS ? last : null;
}

/** What the page shows of one critical. */
export interface CriticalView {
  key: string;
  title: string;
  device: string;
  detail: string;
  /** A fault in the equipment: repeated until acknowledged. */
  equipment: boolean;
  sinceMs: number;
  ackMs: number | null;
}

/** The criticals that stand now, the ones nobody has acknowledged first, then the faults in the equipment, then the oldest. */
export function criticalsView(recs: CriticalRecords, alerts: readonly Alert[], nowMs: number, onsetOf: (id: string) => number | undefined): CriticalView[] {
  return criticalsOf(alerts).map((a) => {
    const key = criticalKey(a);
    const rec = recs.get(key);
    const now = rec == null ? { sinceMs: Math.min(onsetOf(a.id) ?? nowMs, nowMs), ackMs: null } : standsAs(rec, a, nowMs);
    return { key, title: a.title, device: a.device, detail: a.detail, equipment: isEquipmentFault(a), sinceMs: now.sinceMs, ackMs: now.ackMs };
  }).sort((x, y) => Number(x.ackMs != null) - Number(y.ackMs != null) || Number(y.equipment) - Number(x.equipment) || x.sinceMs - y.sinceMs);
}

/* ───────────────────────────── the file ───────────────────────────── */

const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const timeOrNull = (v: unknown): number | null => (time(v) ? v : null);

/** The records as the file holds them. What cannot be read is left out: its fault is then a new one, and is repeated. Each counts as standing at
 *  `nowMs`: nobody read it as gone while this process was not running, and its alert is not raised again in the first moments after a start. */
export function parseCriticals(text: string, nowMs: number): CriticalRecords {
  const out: CriticalRecords = new Map();
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return out; }
  const alarms = (raw as { alarms?: unknown } | null)?.alarms;
  if (alarms == null || typeof alarms !== 'object') return out;
  for (const [key, v] of Object.entries(alarms as Record<string, Partial<CriticalRecord> | null>)) {
    if (v == null || !time(v.sinceMs) || !time(v.seenMs)) continue;
    const ackMs = timeOrNull(v.ackMs);
    out.set(key, {
      sinceMs: v.sinceMs, seenMs: v.seenMs, lastMs: nowMs, ackMs, ackBy: ackMs != null && (v.ackBy === 'web' || v.ackBy === 'api') ? v.ackBy : null,
      ...(v.warnMs === 0 || time(v.warnMs) ? { warnMs: v.warnMs } : {}), ...(time(v.worseMs) ? { worseMs: v.worseMs } : {}),
      ...(ackMs != null && v.ackedBefore === true ? { ackedBefore: true } : {}),
      pushedForMs: timeOrNull(v.pushedForMs), spokenForMs: timeOrNull(v.spokenForMs), ...(v.dated === true ? { dated: true } : {}),
    });
  }
  return out;
}

export const serializeCriticals = (recs: CriticalRecords): string => JSON.stringify({ version: 1, alarms: Object.fromEntries(recs) });

/* ───────────────────────────── the controller ───────────────────────────── */

/** Where the request came from, for the write log. */
export interface Requester { ip?: string; ua?: string }

export interface CriticalAckDeps {
  path: string;
  now: () => number;
  /** When the alert with this id began, kept over restarts (alertOnset.getAlertOnset). */
  onsetOf: (id: string) => number | undefined;
  /** v1.230.1 — since when the recorded readings say this very fault (slotCodeSeries, recorder.runSince); null where nothing is recorded. */
  readSince?: (a: Alert) => number | null;
  log: { info: (m: string) => void; warn: (m: string) => void };
  /** The write log's line for an acknowledgement. */
  audit?: (e: { action: string; params: Record<string, unknown>; source: Requester }) => void;
  save?: (path: string, text: string) => void;
}

export interface CriticalAck {
  /** Bring the records up to the published alerts, and save what changed. */
  step: (alerts: readonly Alert[]) => void;
  view: (alerts: readonly Alert[]) => CriticalView[];
  /** Acknowledge one critical that stands, or all of them (`key` null). Saved before the answer: unsaved, nothing is acknowledged. */
  ack: (key: string | null, by: AckSource, alerts: readonly Alert[], from?: Requester) => { ok: true; acknowledged: number } | { ok: false; code: 404 | 500; error: string };
  /** The faults in the equipment that owe a reminder now, and when it fell due. */
  due: (alerts: readonly Alert[], clock: SiteClock) => Array<{ alert: Alert; rec: CriticalRecord; sinceMs: number; dueMs: number }>;
  /** A reminder was pushed, or spoken. */
  reminded: (how: 'pushed' | 'spoken', items: ReadonlyArray<{ rec: CriticalRecord; dueMs: number }>) => void;
}

export function createCriticalAck(deps: CriticalAckDeps): CriticalAck {
  const save = deps.save ?? atomicWriteFileSync;
  let recs: CriticalRecords = new Map();
  try {
    if (existsSync(deps.path)) recs = parseCriticals(readFileSync(deps.path, 'utf8'), deps.now());
  } catch (e) {
    deps.log.warn(`critical-ack: the record of acknowledged alarms could not be read (${(e as Error)?.message ?? e}); every critical that stands counts as not acknowledged`);
  }
  let saveFailed = false;
  const persist = (): boolean => {
    try {
      save(deps.path, serializeCriticals(recs));
      saveFailed = false;
      return true;
    } catch (e) {
      if (!saveFailed) deps.log.warn(`critical-ack: the record of acknowledged alarms could not be saved (${(e as Error)?.message ?? e})`);
      saveFailed = true;
      return false;
    }
  };
  const asked = new WeakSet<CriticalRecord>();
  /** v1.230.1 — v1.230.0 took the time of an update for the start of an error code that stood before it: the noted start of such an alarm does not
   *  outlive a start of the add-on. Its records are put right once, from the recorded readings, and only to an earlier time. Not a record made
   *  since: the readings may reach back, over hours without any, to a fault that has ended. */
  const sinceRead = (a: Alert, rec: CriticalRecord): boolean => {
    if (rec.dated === true || asked.has(rec)) return false;
    asked.add(rec);
    try {
      const since = deps.readSince?.(a) ?? null;
      if (since != null) rec.sinceMs = Math.min(rec.sinceMs, since);
    } catch (e) {
      deps.log.warn(`critical-ack: since when "${a.title}" is read could not be looked up (${(e as Error)?.message ?? e})`);
      return false; // asked again after the next start
    }
    rec.dated = true;
    return true;
  };
  const step = (alerts: readonly Alert[]): void => {
    let changed = syncCriticals(recs, alerts, deps.now(), deps.onsetOf);
    for (const a of criticalsOf(alerts)) {
      const rec = recs.get(criticalKey(a));
      if (rec != null && sinceRead(a, rec)) changed = true;
    }
    if (changed) persist();
  };
  return {
    step,
    view: (alerts) => criticalsView(recs, alerts, deps.now(), deps.onsetOf),
    ack: (key, by, alerts, from) => {
      step(alerts);
      const nowMs = deps.now();
      const named = criticalsOf(alerts).filter((a) => key == null || criticalKey(a) === key);
      if (named.length === 0) return { ok: false, code: 404, error: 'that alarm does not stand any more' };
      const fresh = named.map((a) => ({ a, rec: recs.get(criticalKey(a)) })).filter((x): x is { a: Alert; rec: CriticalRecord } => x.rec != null && standsAs(x.rec, x.a, nowMs).ackMs == null);
      const before = fresh.map(({ rec }) => ({ ...rec }));
      for (const { rec } of fresh) { rec.ackMs = nowMs; rec.ackBy = by; delete rec.ackedBefore; }
      if (fresh.length > 0 && !persist()) {
        fresh.forEach(({ rec }, i) => Object.assign(rec, before[i]));
        return { ok: false, code: 500, error: 'the acknowledgement could not be saved, so nothing is acknowledged' };
      }
      for (const { a } of fresh) {
        deps.log.info(`critical-ack: "${a.title}" acknowledged (${by})${isEquipmentFault(a) ? '; its reminders end' : ''}`);
        deps.audit?.({ action: 'critical-ack', params: { title: a.title, fault: a.fault ?? null, by }, source: from ?? {} });
      }
      return { ok: true, acknowledged: fresh.length };
    },
    due: (alerts, clock) => {
      const nowMs = deps.now();
      return criticalsOf(alerts).filter(isEquipmentFault).flatMap((alert) => {
        const rec = recs.get(criticalKey(alert));
        const now = rec == null ? null : standsAs(rec, alert, nowMs);
        const dueMs = now == null ? null : reminderDueAt(now, nowMs, clock);
        return rec == null || now == null || dueMs == null ? [] : [{ alert, rec, sinceMs: now.sinceMs, dueMs }];
      });
    },
    reminded: (how, items) => {
      for (const { rec, dueMs } of items) if (how === 'pushed') rec.pushedForMs = dueMs; else rec.spokenForMs = dueMs;
      if (items.length > 0) persist();
    },
  };
}
