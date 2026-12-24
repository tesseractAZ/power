/**
 * v0.12.0 — Backup-pool state-of-charge (SoC) audible alarm.
 *
 * Fires an escalating audible announcement when the SHP2 backup pool SoC crosses
 * DOWN through a threshold: 50 / 40 / 30 / 20 / 15 / 10 / 8 / 4 / 2 %, with the alarm
 * PRIORITY rising as the reserve gets lower (Low → Medium → High → Critical),
 * hysteresis so a value hovering on a boundary doesn't chatter, and persisted
 * state so a restart doesn't re-announce thresholds already crossed.
 *
 * v0.75.0 — at most ONE announcement per tick: if a single update crosses several
 * bands at once (a long-offline source returning at a low SoC, or a fast discharge
 * spanning bands in one ~60s poll), only the MOST-SEVERE band crossed is announced.
 * onCross still fires for EVERY crossed band (with isPrimary=true only on the worst)
 * so the consumer's per-band bookkeeping — notably socLadders.ts's grid-downgrade
 * re-escalation map — stays complete; only the audible announce collapses. A normal
 * gradual discharge (one band per tick) is unchanged.
 *
 * This is a DEDICATED audible path (it calls broadcast.announce directly)
 * rather than riding the normal alert→condition→broadcast pipeline, because
 * that pipeline only chimes for warning/critical conditions — and the user
 * wants the 40 % / 30 % (Low-priority) crossings to be audible too. The matching
 * on-screen alert is emitted separately by alerts.ts (and is excluded from the
 * broadcast condition there/in broadcast.ts so it never double-chimes).
 *
 * The actual chime + speech is delegated via the `announce` callback so this
 * module stays dependency-light and unit-testable; the annunciation gate
 * (per-priority enable from alertSettings) is applied by the caller (socLadders.ts, v1.187.22;
 * index.ts before).
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { config } from './config.js';
import { type AlarmPriority, priorityAnnouncementPrefix } from './alertPriority.js';
import { priorityAnnouncementPrefixEs } from './ttsService.js';
import { limits, SOC_HEALTHY_BASELINE_PCT } from './limits.js';

export interface SocThreshold {
  /** SoC percent at/below which (on the way down) this alarm fires. */
  pct: number;
  /** ISA alarm priority — escalates as the reserve gets lower. */
  priority: AlarmPriority;
}

/**
 * Thresholds, highest → lowest SoC, with escalating priority. The user asked
 * for 50/40/30/20/15/10/8/4/2 % with "increased priority as capacity gets lowest".
 *
 * audit #24 — 10 % and 8 % are 'critical', not 'high'. alerts.ts's
 * `shp2-below-reserve` reserve-floor classifier treats ANY backupBatPercent
 * under the reserve floor (default `backupReserveSoc ?? 15`) as severity
 * 'critical' while off-grid. 10 % and 8 % both sit BELOW that default 15 %
 * floor, so this ladder must call them 'critical' too — a 'high' classification
 * here let the on-screen reserve alert read Critical while the dedicated audible
 * (and its independently user-mutable Alert Settings toggle, isPriorityEnabled
 * in index.ts) stayed on the lesser High tier, so a user who muted only "High"
 * could go silent on a genuinely reserve-floor-critical SoC. Reconciled UPWARD
 * only — 4 %/2 % were already 'critical' and are unchanged, and grid-aware
 * downgrading (socGridCrossDecision / downgradePriorityForGrid) already treats
 * 'critical' and 'high' identically, so on-grid advisory behaviour is
 * unaffected. NOTE: `backupReserveSoc` is user-configurable; a reserve set far
 * from the 15 % default can still let this fixed ladder diverge from the floor
 * classifier at other pcts — this targets the concrete default-configuration,
 * off-grid disagreement, not a fully dynamic reserve-aware ladder.
 *
 * v1.191.0 (Z6) — the built-in ladder; the BATTERY_SOC_LADDER option replaces it when set
 * (`pct:tier,…`, limits.ts parseSocLadder). A reserve-relative ladder is later work.
 */
export const DEFAULT_BATTERY_SOC_THRESHOLDS: readonly SocThreshold[] = [
  { pct: 50, priority: 'low' },
  { pct: 40, priority: 'low' },
  { pct: 30, priority: 'low' },
  { pct: 20, priority: 'medium' },
  { pct: 15, priority: 'medium' },
  { pct: 10, priority: 'critical' },
  { pct: 8, priority: 'critical' },
  { pct: 4, priority: 'critical' },
  { pct: 2, priority: 'critical' },
] as const;

/** The ladder in force: BATTERY_SOC_LADDER when it parses to at least one rung, else the built-in
 *  one. Read once at import (the alarm's persisted armed map is keyed by these percents). */
export const BATTERY_SOC_THRESHOLDS: readonly SocThreshold[] = limits.batterySocLadder ?? DEFAULT_BATTERY_SOC_THRESHOLDS;

/** Re-arm a crossed threshold only once SoC climbs this many points back above
 *  it — stops a value sitting exactly on a boundary from chattering. */
const REARM_MARGIN_PCT = 2;

/** v0.54.4 — physical-plausibility guard. The ~92 kWh backup pool moves well under ~0.3 %
 *  per poll even at rated discharge, so a single-tick SoC FALL larger than this from a
 *  FRESH, healthy baseline is a stale/reconnect artifact (the SHP2's backupIncreInfo briefly
 *  reads 0 on an EcoFlow-cloud reconnect — it laddered the whole 50→2 % cascade on
 *  2026-06-21 18:12), not a real discharge. We ignore such a read rather than fire. This is
 *  the depth backstop for the (rare) perfectly-coherent zero the source coherence gate
 *  (ecoflow/project.ts coherentBackupPool) can't distinguish from a real empty pool. */
const MAX_PLAUSIBLE_DROP_PCT = limits.batterySocMaxDropPct; // BATTERY_SOC_MAX_DROP_PCT (config.ts; 25 while unset)
/** Only guard collapses FROM a healthy pool — a real deep discharge reaches 0 from an
 *  already-low baseline, where the critical bands must still fire. */
const HEALTHY_BASELINE_PCT = SOC_HEALTHY_BASELINE_PCT;
/** The slew check only applies against a RECENT baseline. After a long gap (restart, hours
 *  cloud-offline) the persisted lastSoc is stale and a large real change is plausible, so the
 *  first fresh read re-baselines instead of being wrongly rejected. */
const SLEW_BASELINE_MAX_AGE_MS = 10 * 60 * 1000;
/** v0.54.4 — persist the baseline at least this often (even on a quiet, non-firing tick) so the
 *  on-disk `lastSocAtMs` is never more than this stale; keeps the slew guard active across a
 *  quick restart. Comfortably under SLEW_BASELINE_MAX_AGE_MS. */
const BASELINE_PERSIST_THROTTLE_MS = 5 * 60 * 1000;

/** The spoken message for a crossing, e.g. "Medium priority alarm. Backup pool at 20 percent."
 *  v0.15.16 — the alert type leads so the listener hears the severity before
 *  the detail (matches buildAlertMessage and the runway critical/high paths). */
export function socAlarmMessage(t: SocThreshold, poolName?: string): string {
  const prefix = priorityAnnouncementPrefix(t.priority);
  const tail = t.priority === 'critical' ? ' Restore charge immediately.' : '';
  // v1.185.0 — a SECONDARY panel's ladder names its pool; the house ladder passes nothing.
  return `${prefix} ${poolName ? `${poolName} backup pool` : 'Backup pool'} at ${t.pct} percent.${tail}`;
}

/** v0.62.0 — Spanish (Latin American) counterpart of socAlarmMessage for the
 *  bilingual second pass. Numbers are interpolated from the same threshold. */
export function socAlarmMessageEs(t: SocThreshold, poolName?: string): string {
  const prefix = priorityAnnouncementPrefixEs(t.priority);
  const tail = t.priority === 'critical' ? ' Restablezca la carga de inmediato.' : '';
  return `${prefix} Reserva de respaldo${poolName ? ` de ${poolName}` : ''} al ${t.pct} por ciento.${tail}`;
}

/** v0.62.0 — Spanish counterpart of the grid-backstopped SoC advisory
 *  ("drawing from grid power, no action needed"). */
export function socAlarmAdvisoryEs(pct: number, poolName?: string, importLive?: boolean): string {
  // v1.186.3 — "tomando energía de la red" only while grid import is measured.
  return `Aviso. Reserva de respaldo${poolName ? ` de ${poolName}` : ''} al ${pct} por ciento. ${importLive === true ? 'Ahora se está tomando energía de la red' : 'La red está disponible como respaldo'}; no se requiere acción.`;
}

/** v1.186.3 — the English grid-downgraded SoC advisory. "Backstopping" means the grid would take
 *  over at the reserve floor, not that it is supplying the house: "drawing from grid power" needs
 *  measured grid import. */
export function socAlarmAdvisory(pct: number, poolName?: string, importLive?: boolean): string {
  return `Advisory. ${poolName ? `${poolName} backup pool` : 'Backup pool'} at ${pct} percent — ${importLive === true ? 'drawing from grid power' : 'the grid is available as backup'}, no action needed.`;
}

/**
 * The highest-pct threshold the given SoC currently sits at/below — i.e. the
 * "active band". Returns null when SoC is null or above the top threshold.
 * Used by alerts.ts to surface a single on-screen "backup low" alert.
 */
export function activeSocBand(socPct: number | null | undefined): SocThreshold | null {
  if (socPct == null || !Number.isFinite(socPct)) return null;
  let band: SocThreshold | null = null;
  for (const t of BATTERY_SOC_THRESHOLDS) {
    if (socPct <= t.pct) band = t; // thresholds descend, so the last match is the lowest crossed
  }
  return band;
}

/**
 * v1.17.0 (engine-review F15) — the on-screen band with the audible ladder's
 * 2% re-arm margin. Pure banding had zero hysteresis: SoC oscillating 40↔41
 * toggled backup-soc-40 on/off every sample — 399 on-screen rises in 30 days
 * against only ~115 hysteresis-qualified real downward crossings (replay of
 * the ladder's own re-arm rules over the same data), a 3.5× churn multiplier
 * polluting cleared-history and the telemetry that trains the auto-silencer.
 *
 * Semantics track the audible ladder's re-arm margin, with one deliberate
 * boundary difference:
 *  - a DEEPER crossing takes effect immediately (never delays escalation);
 *  - the held band clears/ascends only once SoC has climbed ABOVE
 *    band + REARM_MARGIN_PCT. The ladder re-arms AT band + margin (`>=`,
 *    line ~334); the screen holds one point longer (`<=`) because integer
 *    telemetry pins at exact values for hours and display-side favors
 *    hold-stability — the ladder's re-arm is a silent internal flip, so the
 *    boundary point produces no operator-visible divergence;
 *  - a null/non-finite SoC drops the band (no fabricated hold).
 *
 * Pure: the caller (alerts.ts) owns the held-band state and passes the
 * previous result's pct back in.
 */
export function activeSocBandWithHysteresis(
  socPct: number | null | undefined,
  prevBandPct: number | null,
): SocThreshold | null {
  const raw = activeSocBand(socPct);
  if (prevBandPct == null || socPct == null || !Number.isFinite(socPct)) return raw;
  if (raw != null && raw.pct < prevBandPct) return raw; // deeper crossing — escalate now
  if (socPct <= prevBandPct + REARM_MARGIN_PCT) {
    return BATTERY_SOC_THRESHOLDS.find((t) => t.pct === prevBandPct) ?? raw;
  }
  return raw;
}

/**
 * The (severity, source, priority) to stamp on the on-screen alert so that the
 * web/TUI's priorityOf() derives the SAME ISA priority as the audible alarm —
 * giving all four tiers (Low/Medium/High/Critical) from this one alert.
 *
 * v0.44.0 — these reserve-band crossings are REAL measured threshold crossings,
 * so they are always source='threshold' (they belong on the operational Alerts
 * page, not the Predictive/learned page, and the cleared-history badge must not
 * mislabel them "learned"). The Medium tier used to ride source='learned' purely
 * so priorityOf mapped warning+learned → Medium; that conflated a measurement
 * with a forecast. Instead we carry an EXPLICIT ISA `priority` field that
 * priorityOf reads first, so Medium stays reachable without faking the source.
 * Reserve source='learned' for genuine forecasts (forecast-… / baseline-… ids).
 */
export function socAlertSeverity(priority: AlarmPriority): {
  severity: 'critical' | 'warning' | 'info';
  source: 'threshold';
  priority: AlarmPriority;
} {
  switch (priority) {
    case 'critical':
      return { severity: 'critical', source: 'threshold', priority: 'critical' }; // → Critical (P1)
    case 'high':
      return { severity: 'warning', source: 'threshold', priority: 'high' }; // → High (P2)
    case 'medium':
      return { severity: 'warning', source: 'threshold', priority: 'medium' }; // → Medium (P3) via explicit field
    case 'low':
      return { severity: 'info', source: 'threshold', priority: 'low' }; // → Low (P4)
  }
}

interface PersistState {
  /** armed[pct] === true → eligible to fire on the next downward crossing. */
  armed: Record<string, boolean>;
  lastSoc: number | null;
  /** v0.54.4 — wall-clock of the last honored reading; lets the slew guard tell a fresh
   *  baseline (quick restart) from a stale one (long downtime). Absent in older state files
   *  → treated as null → first read re-baselines (safe). */
  lastSocAtMs?: number | null;
}

const STATE_PATH = process.env.BATTERY_SOC_ALARM_PATH
  ?? resolve(process.cwd(), config.dbPath, '..', 'battery-soc-alarm.json');

/** v1.185.0 — a SECONDARY panel's ladder state, beside the house ladder's (`-<serial>.json`). */
export function socAlarmStatePathFor(sn: string): string {
  return STATE_PATH.replace(/\.json$/, '') + `-${sn.replace(/[^A-Za-z0-9]/g, '')}.json`;
}

/**
 * v1.187.22 — THE SoC LADDERS' BOOT GATE: may a store tick feed the SoC ladders (the house ladder,
 * every secondary panel's, and the grid-drop re-escalation pass)? 'hydrated' once the store is
 * hydrated (SnapshotStore.firstPollSettledAt > 0: the first poll asked every listed-online device for
 * its quota); 'bound' once `maxMs` (BOOT_HYDRATION_MAX_MS) has elapsed without that, after which what
 * exists is fed exactly as before (a cloud outage at boot never holds the ladders for good);
 * 'withhold' before either. Before hydration the device map is partial: on 2026-10-12 22:04:09 the
 * first tick after a host reboot carried one of the three roster Cores (49 %) and no panel pool %, the
 * fallback mean read 49 % against a real 52 %, and the armed 50 % rung was spoken twenty minutes
 * before the real crossing was spoken again. Pure; the caller (socLadders.ts) latches the first open.
 */
export type SocLadderBootGate = 'hydrated' | 'bound' | 'withhold';

export function socLadderBootGate(p: { firstPollSettledAt: number; elapsedMs: number; maxMs: number }): SocLadderBootGate {
  if (p.firstPollSettledAt > 0) return 'hydrated';
  if (p.elapsedMs >= p.maxMs) return 'bound';
  return 'withhold';
}

export interface BatterySocAlarm {
  /** Feed the latest backup-pool SoC (%). Fires onCross for each downward crossing.
   *  `nowMs` is injectable for deterministic tests (defaults to Date.now()). */
  update(socPct: number | null | undefined, nowMs?: number): void;
  /** Current armed map — exposed for tests/diagnostics. */
  armed(): Record<number, boolean>;
  /** v1.220.3 — when the engine last ACCEPTED a reading as its baseline (ms; from the state on file until the first of
   *  this process), or null before any. A reading it refuses (the plausibility hold) does not move it, so a caller can
   *  tell a reading the engine has not taken yet from one it has (socLadders.ts liveFigure). */
  lastAcceptedAtMs(): number | null;
}

export interface BatterySocAlarmOptions {
  /**
   * Invoked once per band crossed in a tick. `isPrimary` is true ONLY for the
   * most-severe band crossed this tick (the lowest pct = highest priority). The
   * consumer should ANNOUNCE only when `isPrimary` is true — this collapses a
   * same-tick multi-band crossing (a long-offline reconnect at low SoC, or a fast
   * discharge) to a single audible alarm — but should apply any PER-BAND
   * bookkeeping (e.g. the grid-downgrade re-escalation record in socLadders.ts) on
   * EVERY call, so a later grid drop can still re-escalate every band the pool
   * crossed. Collapsing the announce must never collapse the bookkeeping.
   */
  onCross: (t: SocThreshold, isPrimary: boolean) => void;
  /** Override the persistence path (tests). */
  statePath?: string;
  /** Optional logger. */
  log?: (msg: string) => void;
}

function loadState(path: string): PersistState | null {
  try {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8')) as PersistState;
  } catch {
    /* corrupt → null → re-derive from current SoC */
  }
  return null;
}

function saveState(path: string, s: PersistState): void {
  try {
    atomicWriteFileSync(path, JSON.stringify(s));
  } catch {
    /* best effort — losing this just risks one extra announcement after a crash */
  }
}

export function createBatterySocAlarm(opts: BatterySocAlarmOptions): BatterySocAlarm {
  const path = opts.statePath ?? STATE_PATH;
  const log = opts.log ?? (() => {});
  const persisted = loadState(path);
  // armed by pct. If no persisted state, arming is derived lazily on the first
  // real reading so a boot at e.g. 18% doesn't re-announce 40/30/20.
  const armed = new Map<number, boolean>();
  if (persisted?.armed) {
    for (const t of BATTERY_SOC_THRESHOLDS) {
      if (typeof persisted.armed[t.pct] === 'boolean') armed.set(t.pct, persisted.armed[t.pct]);
    }
  }
  let initialized = armed.size === BATTERY_SOC_THRESHOLDS.length;
  let lastSoc: number | null = persisted?.lastSoc ?? null;
  let lastSocAtMs: number | null = persisted?.lastSocAtMs ?? null;
  // v1.108.0 — rate-limit for the implausible-drop suppression log.
  let lastImplausibleLogMs = 0;
  // v0.54.4 — the on-disk baseline must stay fresh enough that the plausibility guard is still
  // active on the FIRST reading after a quick restart (SHP2 reconnects often coincide with
  // add-on restart boundaries). Without this, a long quiet period (no crossings → no persist)
  // leaves a stale `lastSocAtMs` on disk, so a coherent-zero arriving right at restart would
  // slip past the guard. Persisting on a throttle bounds the on-disk staleness.
  let lastPersistAtMs: number | null = lastSocAtMs;

  function persist() {
    const armedObj: Record<string, boolean> = {};
    for (const t of BATTERY_SOC_THRESHOLDS) armedObj[t.pct] = armed.get(t.pct) ?? true;
    saveState(path, { armed: armedObj, lastSoc, lastSocAtMs });
    lastPersistAtMs = lastSocAtMs;
  }

  return {
    update(socPct, nowMs = Date.now()) {
      if (socPct == null || !Number.isFinite(socPct)) return;
      const soc = socPct;

      // v0.54.4 — ignore an implausibly-large single-tick DROP from a FRESH, healthy baseline
      // (a stale SHP2 reconnect reads 0 while the pool is fine). Don't fire, don't advance the
      // baseline → it self-heals the instant a real read returns, and a SUSTAINED stale 0 keeps
      // being rejected (the baseline never moves). A real discharge is gradual (each tick well
      // under the cap) and never trips this; a real deep discharge reaches 0 from an already-low
      // (<HEALTHY_BASELINE_PCT) baseline, where the guard is inactive so the critical bands fire.
      if (
        initialized && lastSoc != null && lastSocAtMs != null &&
        nowMs - lastSocAtMs <= SLEW_BASELINE_MAX_AGE_MS &&
        lastSoc >= HEALTHY_BASELINE_PCT &&
        lastSoc - soc > MAX_PLAUSIBLE_DROP_PCT
      ) {
        // v1.108.0 — one line per episode, not one per evaluation: the 08-23
        // host reboots produced 11 identical lines in 3 s as every consumer of
        // the alarm hit the same stale read.
        if (nowMs - lastImplausibleLogMs > 60_000) {
          lastImplausibleLogMs = nowMs;
          log(`battery-soc-alarm: ignoring implausible ${lastSoc.toFixed(1)}→${soc.toFixed(1)}% single-tick drop (stale reconnect?)`);
        }
        return;
      }

      // First real reading with no persisted state: arm only thresholds the
      // battery is currently ABOVE, so already-crossed ones don't re-fire.
      if (!initialized) {
        for (const t of BATTERY_SOC_THRESHOLDS) armed.set(t.pct, soc > t.pct);
        initialized = true;
        lastSoc = soc;
        lastSocAtMs = nowMs;
        persist();
        return;
      }

      // v0.75.0 — gather ALL newly-crossed armed thresholds this tick (and any
      // re-arms), then announce ONCE for the MOST-SEVERE band crossed instead of
      // laddering a separate announcement per band. A long-offline source that
      // returns at a low SoC (the SHP2 reconnecting at 17% laddered 50/40/30/20 in
      // one tick on 2026-06-29) — or a genuine fast discharge spanning several
      // bands in a single ~60s poll — used to fire every band. The operator needs
      // the worst (most actionable) band, not a replay of bands already passed;
      // the on-screen alert (activeSocBand) shows the current band independently.
      // This NEVER suppresses a real alarm: the most-severe crossed band is always
      // announced, and a gradual discharge (one band per tick) is unchanged — only
      // multi-band SAME-TICK crossings collapse from N announcements to one.
      const crossed: SocThreshold[] = [];
      let rearmed = false;
      for (const t of BATTERY_SOC_THRESHOLDS) {
        const isArmed = armed.get(t.pct) ?? true;
        if (isArmed && soc <= t.pct) {
          armed.set(t.pct, false); // disarm every band we crossed this tick
          crossed.push(t);
        } else if (!isArmed && soc >= t.pct + REARM_MARGIN_PCT) {
          // Recovered above the threshold (+hysteresis) → re-arm for next time.
          armed.set(t.pct, true);
          rearmed = true;
        }
      }
      if (crossed.length > 0) {
        // BATTERY_SOC_THRESHOLDS descends by pct, so the LAST crossed entry is the
        // lowest pct = highest priority = the most-severe band (the one to announce).
        const worstIdx = crossed.length - 1;
        const worst = crossed[worstIdx];
        const collapsed =
          crossed.length > 1
            ? ` [collapsed ${crossed.length} same-tick crossings: ${crossed.map((c) => `${c.pct}%(${c.priority})`).join('/')} → announce ${worst.pct}%(${worst.priority})]`
            : '';
        log(`battery-soc-alarm: crossed ${worst.pct}% (${worst.priority}) — SoC ${soc.toFixed(1)}%${collapsed}`);
        // Notify the consumer of EVERY crossed band (so per-band state like the
        // grid-downgrade re-escalation map stays complete), flagging only the
        // most-severe as the one to ANNOUNCE. Collapsing the audible ladder must
        // not drop the per-band bookkeeping the consumer needs.
        for (let i = 0; i < crossed.length; i++) {
          try {
            opts.onCross(crossed[i], i === worstIdx);
          } catch (e: any) {
            log(`battery-soc-alarm: onCross error: ${e?.message ?? e}`);
          }
        }
      }
      lastSoc = soc;
      lastSocAtMs = nowMs;
      // Persist on a crossing/re-arm, or on the throttle so the on-disk baseline stays fresh
      // enough that the plausibility guard survives a quick restart.
      if (crossed.length > 0 || rearmed || lastPersistAtMs == null || nowMs - lastPersistAtMs >= BASELINE_PERSIST_THROTTLE_MS) {
        persist();
      }
    },
    armed() {
      const out: Record<number, boolean> = {};
      for (const t of BATTERY_SOC_THRESHOLDS) out[t.pct] = armed.get(t.pct) ?? true;
      return out;
    },
    lastAcceptedAtMs() {
      return lastSocAtMs;
    },
  };
}

/** Test-only reset helper is unnecessary — pass a unique statePath per test. */
