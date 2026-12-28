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
export const REARM_MARGIN_PCT = 2;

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
/** v1.221.0 — how far below the figure last taken from the pool's Cores a reading the guard would refuse may lie and be
 *  BORNE OUT by it (update()). Five points: over the add-on's own records (27 August to 15 October 2026) the panel's percent
 *  stood within half a point of the mean of its Cores in 98 % of samples, and the pool fell half a point a minute at most,
 *  while the false body the guard is for reads zero, or tens of points low. */
export const STAND_IN_CONFIRMS_PCT = 5;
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
  /** armed[pct] === true → eligible to fire on the next downward crossing.
   *  v1.221.0 — the map of a ladder fed the PANEL'S figure alone (update(), `panelArmed`): what the version before writes
   *  at the same readings, so that version, put back, stands where it would have stood. The rungs crossed on the Cores'
   *  word besides are in `early`. */
  armed: Record<string, boolean>;
  lastSoc: number | null;
  /** v0.54.4 — wall-clock of the last honored reading; lets the slew guard tell a fresh
   *  baseline (quick restart) from a stale one (long downtime). Absent in older state files
   *  → treated as null → first read re-baselines (safe).
   *  v1.221.0 — with the ladder on the pool's stand-in the two are still the PANEL's: the kept figure the stand-in was
   *  read beside, saved when a ladder fed that figure alone would have saved it (update()). */
  lastSocAtMs?: number | null;
  /** v1.221.0 — the figure last taken from the pool's Cores (update()): the one thing that can bear out a reading the
   *  plausibility guard would refuse. Absent where the figure last taken was one the guard took by itself, and in
   *  older state files. */
  taken?: number;
  /** v1.221.0 — the rungs crossed on the Cores' word alone. `armed` has them armed still: they are crossed once more when
   *  the panel's own figure crosses them (update(), `panelArmed`). Absent where there is none, and in older state files. */
  early?: number[];
  /** v1.221.0 — the rungs spoken as a grid advisory whose own alarm is still owed (BatterySocAlarmOptions.downgraded).
   *  Absent in older state files → none on record, as after every restart before this version. */
  downgraded?: number[];
  /** v1.221.0 — of those, the rungs whose own alarm has been spoken on the Cores' word and is still owed when the grid
   *  goes (BatterySocAlarmOptions.told). Absent where there is none, and in older state files. */
  told?: number[];
  /** v1.221.0 — what the consumer holds of the pool's Cores beside a kept panel figure (BatterySocAlarmOptions.carry).
   *  Absent in older state files → nothing held. */
  standIn?: SocAlarmStandIn;
}

/** v1.221.0 — a figure the consumer holds across ticks and restarts (ladderFeed.ts LadderStandIn, which says what the
 *  fields mean). The engine only keeps it: it never reads it. */
export interface SocAlarmStandIn { pct: number; atMs: number; beside: number; of: string }

/** v1.221.0 — the consumer's own state, saved with the arming state (BatterySocAlarmOptions.carry). */
export interface SocAlarmCarry { standIn: SocAlarmStandIn | null }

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
   *  `nowMs` is injectable for deterministic tests (defaults to Date.now()).
   *  v1.221.0 — `beside`: the reading is the pool's stand-in (ladderFeed.ts), read beside this figure of the panel's,
   *  which the panel is only keeping. Null or absent: a figure of the panel's own, or the fallback mean. The
   *  implausible-drop guard does not hold a stand-in back, and its baseline stays the panel's: see the guard below. A
   *  rung crossed on a stand-in is crossed once more when the panel's own figure crosses it: see the crossing below.
   *  v1.225.0 — `borneOut`: the panel's own figure, given by three different bodies since the pool was last read more than ten
   *  minutes before them (LadderFeed.borneOut). The guard, which is against ONE false body, does not refuse a fall to it. */
  update(socPct: number | null | undefined, nowMs?: number, beside?: number | null, borneOut?: boolean): void;
  /** v1.221.0 — the readings that follow are of ANOTHER pool (the house role moved to a second panel): what was last taken
   *  from the Cores of the one before bears out none of them, and the rungs crossed on their word alone are armed again.
   *  What the first panel's own figure crossed stays crossed, as before. */
  forgetCores(): void;
  /** Current armed map — exposed for tests/diagnostics. */
  armed(): Record<number, boolean>;
  /** v1.221.0 — write what is held to the state file now: the consumer's own state (`downgraded`, `carry`) and the engine's,
   *  all but the baseline. For the consumer, after it changed either of its two outside a crossing: the grid-drop pass spoke a record or dropped one whose rung re-armed (a record
   *  already spoken must not come back from the file at the next start and be spoken again), or what it holds in
   *  `carry` changed. The baseline in the file is left as the engine last wrote it: its age decides, at the next
   *  start, how long the plausibility guard still stands, and that is the engine's own schedule. Nothing is written
   *  before the first reading. */
  save(): void;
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
   * v1.221.0 — `own`: a ladder fed the panel's figure alone crosses this rung at this reading (update()); false for one
   * crossed on the Cores' word alone.
   */
  onCross: (t: SocThreshold, isPrimary: boolean, own: boolean) => void;
  /**
   * v1.221.0 — THE CONSUMER'S GRID-DOWNGRADE RECORDS, KEPT WITH THE ARMING STATE. The map the consumer keeps of rungs
   * it spoke as a grid advisory (pct → the rung's own priority; socLadders.ts sets a record in onCross and
   * socGridDispatch.ts reEscalateGridDrop removes it). It lived in memory only, so a restart forgot which criticals
   * were still owed: a pool that crossed 10 % on the grid, then a restart, then a grid drop, said nothing until 8 %.
   * The engine fills this map from its state file when it is created — a rung on file is taken only if it is a rung of
   * the ladder and is DISARMED, the one state in which a record can be owed — and writes it with every save: the
   * crossing that sets a record and disarms its rung is one atomic write (the save follows onCross).
   */
  downgraded?: Map<number, AlarmPriority>;
  /** v1.221.0 — of those records, the rungs whose alarm has been spoken on the Cores' word (socGridDispatch.ts
   *  reEscalateGridDrop `told`), kept in the same file: filled from it when the engine is created, written with every
   *  save. A record read back without it was spoken once more after each restart. */
  told?: Set<number>;
  /**
   * v1.221.0 — THE CONSUMER'S OWN STATE, KEPT IN THE SAME FILE. A box the consumer owns and changes freely; the engine
   * fills it from its state file when it is created (a value that is not three finite numbers and a serial is dropped,
   * and so is any value beside an arming state that is not complete) and writes
   * what it holds with every save, so the arming state and what the consumer held when it was reached are one atomic
   * write. socLadders.ts keeps the pool's stand-in here (ladderFeed.ts).
   */
  carry?: SocAlarmCarry;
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

/** ONE READING AGAINST AN ARMING MAP (changed in place): the rungs it crosses, shallowest first, and whether it
 *  re-armed any. */
function readRungs(armed: Map<number, boolean>, soc: number): { crossed: SocThreshold[]; rearmed: boolean } {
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
  return { crossed, rearmed };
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
  // v1.221.0 — THE ARMING MAP OF A LADDER FED THE PANEL'S FIGURE ALONE, which is what the version before was, and the one
  // the state file carries. What it crosses is crossed, whatever the Cores' reading crossed before it; and it says when
  // that ladder saves its baseline: at each of ITS crossings and re-arms (update()). This ladder's own map (`armed`) has
  // the rungs crossed on the Cores' word (`early`) disarmed besides. Never the other way round: a reading of the Cores is
  // never above the panel's figure, so what re-arms a rung here re-arms it there.
  const panelArmed = new Map(armed);
  for (const pct of Array.isArray(persisted?.early) ? persisted.early : []) if (armed.has(pct)) armed.set(pct, false);
  // v1.221.0 — the consumer's records, back from the file: only for a rung that is disarmed (see `downgraded`).
  const downgraded = opts.downgraded;
  if (downgraded && Array.isArray(persisted?.downgraded)) {
    for (const t of BATTERY_SOC_THRESHOLDS) {
      if (persisted.downgraded.includes(t.pct) && armed.get(t.pct) === false) downgraded.set(t.pct, t.priority);
    }
  }
  const told = opts.told;
  for (const pct of Array.isArray(persisted?.told) ? persisted.told : []) if (downgraded?.has(pct)) told?.add(pct);
  // v1.221.0 — and the consumer's own state. Only beside a COMPLETE arming state: without one (no file, or a ladder
  // whose rungs changed) the first reading sets the arming in silence, and that reading must be the figure the ladder
  // read before it held anything of its own. Set in silence on a stand-in of 9 % beside a panel figure of 30 %, the
  // critical for 10 % was never spoken.
  const carry = opts.carry;
  if (carry) {
    const f = initialized ? (persisted?.standIn as Partial<SocAlarmStandIn> | undefined) : undefined;
    const ok = f != null && typeof f.of === 'string' && [f.pct, f.atMs, f.beside].every((v) => typeof v === 'number' && Number.isFinite(v));
    carry.standIn = ok ? { pct: f!.pct as number, atMs: f!.atMs as number, beside: f!.beside as number, of: f!.of as string } : null;
  }
  let lastSoc: number | null = persisted?.lastSoc ?? null;
  let lastSocAtMs: number | null = persisted?.lastSocAtMs ?? null;
  // v1.221.0 — the baseline as the file holds it (save() writes these, not the newer ones in memory).
  let fileSoc: number | null = lastSoc;
  let fileSocAtMs: number | null = lastSocAtMs;
  // v1.221.0 — the figure last taken from the pool's Cores (PersistState.taken).
  let taken: number | null = typeof persisted?.taken === 'number' && Number.isFinite(persisted.taken) ? persisted.taken : null;
  // v1.108.0 — rate-limit for the implausible-drop suppression log.
  let lastImplausibleLogMs = 0;
  // v0.54.4 — the on-disk baseline must stay fresh enough that the plausibility guard is still
  // active on the FIRST reading after a quick restart (SHP2 reconnects often coincide with
  // add-on restart boundaries). Without this, a long quiet period (no crossings → no persist)
  // leaves a stale `lastSocAtMs` on disk, so a coherent-zero arriving right at restart would
  // slip past the guard. Persisting on a throttle bounds the on-disk staleness.
  let lastPersistAtMs: number | null = lastSocAtMs;

  /** The arming map as the file carries it (PersistState.armed). */
  function armedMap(): Record<string, boolean> {
    const armedObj: Record<string, boolean> = {};
    for (const t of BATTERY_SOC_THRESHOLDS) armedObj[t.pct] = panelArmed.get(t.pct) ?? true;
    return armedObj;
  }
  const earlyRungs = (): Pick<PersistState, 'early'> => {
    const early = [...panelArmed].filter(([pct, on]) => on && !(armed.get(pct) ?? true)).map(([pct]) => pct);
    return early.length > 0 ? { early } : {};
  };
  /** v1.221.0 — what is written beside the arming map and the baseline: the figure last taken from the Cores, the rungs
   *  crossed on their word alone, and what the consumer keeps in the file. */
  const besideBaseline = (): Pick<PersistState, 'taken' | 'early' | 'downgraded' | 'told' | 'standIn'> => ({
    ...(taken != null ? { taken } : {}),
    ...earlyRungs(),
    ...(downgraded ? { downgraded: [...downgraded.keys()] } : {}),
    ...(told && told.size > 0 ? { told: [...told] } : {}),
    ...(carry?.standIn ? { standIn: carry.standIn } : {}),
  });
  function persist() {
    saveState(path, { armed: armedMap(), lastSoc, lastSocAtMs, ...besideBaseline() });
    fileSoc = lastSoc;
    fileSocAtMs = lastSocAtMs;
    lastPersistAtMs = lastSocAtMs;
  }
  /** v1.221.0 — everything but the baseline, which is written back as the file holds it. */
  function persistBesideBaseline() {
    saveState(path, { armed: armedMap(), lastSoc: fileSoc, lastSocAtMs: fileSocAtMs, ...besideBaseline() });
  }

  return {
    update(socPct, nowMs = Date.now(), beside = null, borneOutByPanel = false) {
      if (socPct == null || !Number.isFinite(socPct)) return;
      const soc = socPct;

      // v0.54.4 — ignore an implausibly-large single-tick DROP from a FRESH, healthy baseline
      // (a stale SHP2 reconnect reads 0 while the pool is fine). Don't fire, don't advance the
      // baseline → it self-heals the instant a real read returns, and a SUSTAINED stale 0 keeps
      // being rejected (the baseline never moves). A real discharge is gradual (each tick well
      // under the cap) and never trips this; a real deep discharge reaches 0 from an already-low
      // (<HEALTHY_BASELINE_PCT) baseline, where the guard is inactive so the critical bands fire.
      // v1.221.0 — NOT FOR A STAND-IN READING. The guard is against one false body of the panel. The pool's stand-in
      // has a guard of its own (every Core, each on the percent its own stream sent, its REST body agreeing, stood for
      // ninety seconds) and is never above the panel's figure. Refused here it stood unread for ten more minutes,
      // and through them a step down of the panel's kept figure, which this engine would have taken on its own, went
      // unspoken.
      // v1.221.0 — AND THE BASELINE STAYS THE PANEL'S: the one of a ladder fed the panel's figure alone, reading for
      // reading. A stand-in is read beside a figure the panel is keeping (`beside`), and it is that figure the guard
      // judges, and takes for its baseline or not. The false body comes when the panel reconnects, which is how an
      // outage ends: judged against a stand-in of 24 % (under the healthy floor, where nothing is refused) a first
      // body of 0 % said "Backup pool at 2 percent. Restore charge immediately.", where the kept 80 % refuses it.
      // One thing more is known now, though: a reading no further than STAND_IN_CONFIRMS_PCT below the figure last
      // taken from the Cores (`taken`) says what they say. It is taken at once, and the baseline stays where it was for
      // the ten minutes it would have refused that reading: the first bodies after a reconnect often carry no pool
      // figure (the Cores' mean is read then), and a false one can follow them.
      // v1.225.0 — AND A FALL THE PANEL ITSELF BEARS OUT IS TAKEN, AND IS THE BASELINE. The baseline's age is that of the last
      // TICK: through an outage of hours the kept percent is fed at every one, so a pool that had fallen from 80 to 9 % was
      // refused for ten minutes from the panel's return, and its critical spoken only then.
      const own = beside ?? soc;
      const implausible =
        !borneOutByPanel &&
        initialized && lastSoc != null && lastSocAtMs != null &&
        nowMs - lastSocAtMs <= SLEW_BASELINE_MAX_AGE_MS &&
        lastSoc >= HEALTHY_BASELINE_PCT &&
        lastSoc - own > MAX_PLAUSIBLE_DROP_PCT;
      const borneOut = beside != null || (taken != null && soc >= taken - STAND_IN_CONFIRMS_PCT);
      if (implausible && !borneOut) {
        // v1.108.0 — one line per episode, not one per evaluation: the 08-23
        // host reboots produced 11 identical lines in 3 s as every consumer of
        // the alarm hit the same stale read.
        if (nowMs - lastImplausibleLogMs > 60_000) {
          lastImplausibleLogMs = nowMs;
          log(`battery-soc-alarm: ignoring implausible ${(lastSoc as number).toFixed(1)}→${soc.toFixed(1)}% single-tick drop (stale reconnect?)`);
        }
        return;
      }

      // First real reading with no persisted state: arm only thresholds the
      // battery is currently ABOVE, so already-crossed ones don't re-fire.
      if (!initialized) {
        for (const t of BATTERY_SOC_THRESHOLDS) armed.set(t.pct, soc > t.pct);
        for (const t of BATTERY_SOC_THRESHOLDS) panelArmed.set(t.pct, own > t.pct);
        initialized = true;
        lastSoc = own;
        lastSocAtMs = nowMs;
        taken = beside != null ? soc : null;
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
      // v1.221.0 — AND WHAT A LADDER FED THE PANEL'S FIGURE ALONE CROSSES AT THIS READING IS CROSSED, a rung the Cores'
      // reading crossed before included: once early, on the Cores' word, and once when the panel itself reads it. A
      // crossing says nothing of whether anyone heard it. Announced in quiet hours it was refused, with its priority
      // switched off it was not made, on the grid it was an advisory whose critical waits for the grid to drop; and the
      // rung was spent each time. A pool that fell from 62 to 9 % in the night with the panel dark was silent when the
      // panel came back in the morning, where the version before said "Backup pool at 10 percent. Restore charge
      // immediately." So everything that version spoke is spoken at the same reading. (Of the two, the broadcast refuses the
      // second where the first was the LAST message it played and is less than ten minutes old: broadcast.ts
      // SAME_MESSAGE_GAP_MS. With anything else played between them both are heard.)
      const read = readRungs(armed, soc);
      const alone = implausible ? { crossed: [], rearmed: false } : readRungs(panelArmed, own);
      const crossed = BATTERY_SOC_THRESHOLDS.filter((t) => read.crossed.includes(t) || alone.crossed.includes(t));
      if (crossed.length > 0) {
        // BATTERY_SOC_THRESHOLDS descends by pct, so the LAST crossed entry is the
        // lowest pct = highest priority = the most-severe band (the one to announce).
        const worstIdx = crossed.length - 1;
        const worst = crossed[worstIdx];
        const collapsed =
          crossed.length > 1
            ? ` [collapsed ${crossed.length} same-tick crossings: ${crossed.map((c) => `${c.pct}%(${c.priority})`).join('/')} → one announcement at most, for ${worst.pct}%]`
            : '';
        const again = crossed.filter((c) => !read.crossed.includes(c)).map((c) => `${c.pct}%`);
        log(`battery-soc-alarm: crossed ${worst.pct}% (${worst.priority}) — SoC ${soc.toFixed(1)}%${collapsed}${again.length > 0 ? ` [${again.join('/')} crossed before on the Cores' word, and once more now]` : ''}`);
        // Notify the consumer of EVERY crossed band (so per-band state like the
        // grid-downgrade re-escalation map stays complete), flagging only the
        // most-severe as the one to ANNOUNCE. Collapsing the audible ladder must
        // not drop the per-band bookkeeping the consumer needs.
        for (let i = 0; i < crossed.length; i++) {
          try {
            opts.onCross(crossed[i], i === worstIdx, alone.crossed.includes(crossed[i]));
          } catch (e: any) {
            log(`battery-soc-alarm: onCross error: ${e?.message ?? e}`);
          }
        }
      }
      taken = beside != null || implausible ? soc : null;
      // Persist on a crossing/re-arm, or on the throttle so the on-disk baseline stays fresh
      // enough that the plausibility guard survives a quick restart.
      // v1.221.0 — THE BASELINE, AND THE MOMENT IT GOES TO THE FILE, ARE THOSE OF A LADDER FED THE PANEL'S FIGURE ALONE.
      // A rung crossed on the Cores' word is written at once (`early`) and leaves the baseline as the file holds it.
      // Written then too, the baseline on file was up to five minutes younger, and after a restart the guard stood that
      // much longer against a true reading: a critical came almost five minutes later than from the version before, and
      // where the pool gained a point in those minutes, not at all.
      let due = false;
      if (!implausible) {
        lastSoc = own;
        lastSocAtMs = nowMs;
        due = alone.crossed.length > 0 || alone.rearmed || lastPersistAtMs == null || nowMs - lastPersistAtMs >= BASELINE_PERSIST_THROTTLE_MS;
      }
      if (due) persist();
      else if (read.crossed.length > 0 || read.rearmed) persistBesideBaseline();
    },
    forgetCores() {
      taken = null;
      const early = earlyRungs().early;
      if (early == null) return;
      for (const pct of early) armed.set(pct, true);
      if (initialized) persistBesideBaseline();
    },
    armed() {
      const out: Record<number, boolean> = {};
      for (const t of BATTERY_SOC_THRESHOLDS) out[t.pct] = armed.get(t.pct) ?? true;
      return out;
    },
    save() {
      // Never before the first reading: a file written then would carry a full arming map, and the next start would
      // skip the first-reading rule that keeps a boot at 18 % from speaking 50/40/30/20.
      // The arming map is the one in memory: every change of it has been written already (a crossing or a re-arm
      // saves at once), so this writes the file's own map back. The baseline is the file's own too.
      if (initialized) persistBesideBaseline();
    },
  };
}

/** Test-only reset helper is unnecessary — pass a unique statePath per test. */
