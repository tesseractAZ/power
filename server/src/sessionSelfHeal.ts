/**
 * v1.76.0 — EcoFlow cloud-session SELF-HEAL.
 *
 * The nightly starvation record (90.5h audit, 2026-08-05..09): the cloud session
 * degrades most evenings — Cores drop to ~2-4 msg/min while staying "fresh" on
 * REST — and recovery timing is a lottery: 43 min, 69 min, 5h15m, 11h47m, ~9h.
 * The two long nights ran the entire drawdown on ~2.7 msg/min telemetry.
 *
 * Three facts from that record shape this design:
 *  1. The 11h47m episode self-healed with NO restart and NO reconnect — so the
 *     transport can recover, but nothing forces it to. A proactive session
 *     rebuild (stop + certificate re-fetch + fresh MQTT connect) is the only
 *     lever on our side of the cloud.
 *  2. Two episodes recovered at exactly 23:01 — the night-charge window opening
 *     — suggesting cloud-side activity can wake the stream. A rebuild is a
 *     stronger version of the same nudge.
 *  3. The 08-08 13:1x flap storm shows the failure can thrash. The cooldown and
 *     daily cap exist so the healer can never become its own storm.
 *
 * SCOPE: this rebuilds OUR OWN MQTT client only. It never writes to a device,
 * never touches REST polling (the alarm data path), and a failed rebuild simply
 * falls back to the existing startMqttWithRetry backoff. Worst case equals the
 * status quo; best case turns a 9-hour starvation into a ~20-minute one.
 *
 * Pure and deterministic (time injected, state explicit) so it unit-tests
 * without a clock and the harness can mutate it meaningfully.
 */

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { config, option } from './config.js';
import { BLIND_RETRIES_MAX } from './blindRemediation.js';

/**
 * v1.144.0 — F7 was investigated and DELIBERATELY NOT CHANGED. Recorded here so
 * the next reader of a 133-minute starvation log does not "fix" it.
 *
 * OBSERVED 2026-09-08: Core 2 collapsed to 1.00 msg/min (baseline ~62) at
 * 14:27:32 and recovered 16:40:32 — 133 minutes — with NO heal, because
 * `starvedCount` was 1, Core 2 is not the alarm-path panel, and the quorum of 2
 * was never met. The heal budget was not the blocker (4 of 6, cooldown expired).
 *
 * Three reasons to leave it:
 *
 *  1. The cost is far smaller than the duration suggests. REST /quota/all
 *     refreshed Core 2 every 60 s throughout; its last-message age stayed 7-35 s
 *     against a 180 s staleness threshold; HA history across the window shows
 *     fleet_devices_online = 10, cloud_wedged_devices = 0, telemetry_gaps_24h = 0.
 *     Real resolution loss is ~1 s -> ~20 s against a 60 s REST floor. The
 *     operator was notified at both edges.
 *
 *  2. There is no evidence a rebuild would have cured it. Every ~60 s heal
 *     restoration in the record cured a MULTI-device session wedge. A wedge
 *     confined to one device while three others stream normally on the same
 *     session is evidence the session is healthy.
 *
 *  3. ★ The budget is SHARED with the alarm-critical exception, and that
 *     exception reached 5 of 6 in the rolling 24 h on 2026-09-09 05:37. Every one
 *     of the six heals in that window was reachable ONLY through it — replaying
 *     the quorum gate without it yields zero. Solo-Core heals drawing on the same
 *     budget could have starved the 04:31:23 SHP2 heal. A quorum of 2 is not
 *     timidity here; it is what protects the one device that matters.
 *
 * If it is ever pursued: a long dwell (60+ min) for a solo non-alarm-path device,
 * gated behind explicit budget RESERVATION for the alarm path (e.g. solo heals
 * only while healTimesMs.length <= 3). Do not simply lower the quorum.
 */

export interface SelfHealConfig {
  /** Devices simultaneously in a surfaced rate-collapse that `selfHealQuorum` counts
   *  (not electrically idle this tick, or the alarm-path panel) before the fleet counts as starved.
   *  2 = a single flaky device can never trigger a session rebuild. */
  minStarvedDevices: number;
  /** How long the fleet must stay starved before healing. Above transients
   *  (compressor bursts, brief dips); far below the 5-12 h pain. */
  starvedForMs: number;
  /** Minimum gap between rebuilds — the anti-thrash guarantee for flap storms. */
  cooldownMs: number;
  /** v1.90.0 — hard cap per ROLLING 24 h. The v1.76.0 UTC-day cap rolled at
   *  17:00 MST — mid-evening, splitting every night's episode across two
   *  budget days (night 9 spent 5 heals before 05:58 and banked the 6th into
   *  the next "day" at 09:31). A rolling window matches the phenomenon. */
  maxPerDay: number;
}

export const DEFAULT_SELF_HEAL_CONFIG: SelfHealConfig = {
  // v1.191.0 — through the option table (config.ts SELF_HEAL_MIN_DEVICES: bare Number, 2 when absent).
  minStarvedDevices: option<number>('SELF_HEAL_MIN_DEVICES'),
  starvedForMs: Number(process.env.SELF_HEAL_AFTER_MS ?? 20 * 60_000),
  cooldownMs: Number(process.env.SELF_HEAL_COOLDOWN_MS ?? 60 * 60_000),
  maxPerDay: Number(process.env.SELF_HEAL_MAX_PER_DAY ?? 6),
};

export interface SelfHealState {
  /** When ≥minStarvedDevices first became continuously true; null when below. */
  starvedSinceMs: number | null;
  /** Last rebuild we initiated. */
  lastHealMs: number | null;
  /** v1.90.0 — timestamps of every heal in (at least) the last 24 h; pruned on
   *  each evaluation. Replaces the UTC-day counter (dayKey/healsToday). */
  healTimesMs: number[];
  /** v1.230.1 — the further rebuilds that blind episodes were given beside their alarms (canRetryWhileBlind), those of the last 24 h. They take
   *  nothing from the budget and do not move the cooldown: through one stall every rebuild made without them is still made, and at the same time. */
  retryTimesMs?: number[];
}

/* ─── budget sidecar ──────────────────────────────────────────────────────
 * v1.93.0 — `healTimesMs` used to live only in process memory, so the "6 per
 * rolling 24 h" anti-thrash guarantee was really "6 per PROCESS LIFETIME". This
 * add-on restarts several times a day (deploys, supervisor updates), and on
 * 2026-08-20/21 that produced 10 rebuilds in 22 h 14 m against a nominal cap of
 * 6: heals at 02:02/03:02/04:02/05:02, a restart at 09:53, then a fresh budget
 * that reported "heal 1/6" at 19:16 while 02:02 was still inside the window.
 * Persist it the way messageRateFloor persists its learned baselines.
 * ─────────────────────────────────────────────────────────────────────── */

const SIDECAR = (): string =>
  process.env.SELF_HEAL_STATE_PATH
  ?? resolve(process.cwd(), config.dbPath, '..', 'self-heal-budget.json');

/** Load the persisted heal budget, pruned to the rolling window. Never throws. */
export function loadSelfHealState(nowMs: number = Date.now()): SelfHealState {
  const fresh = freshSelfHealState();
  try {
    if (!existsSync(SIDECAR())) return fresh;
    const raw = JSON.parse(readFileSync(SIDECAR(), 'utf8'));
    if (Array.isArray(raw?.healTimesMs)) {
      fresh.healTimesMs = raw.healTimesMs
        .filter((t: unknown): t is number => typeof t === 'number' && Number.isFinite(t))
        .filter((t: number) => nowMs - t < HEAL_BUDGET_WINDOW_MS)
        .sort((a: number, b: number) => a - b);
    }
    if (typeof raw?.lastHealMs === 'number' && Number.isFinite(raw.lastHealMs)) {
      fresh.lastHealMs = raw.lastHealMs;  // the cooldown must also survive a restart
    }
    if (Array.isArray(raw?.retryTimesMs)) {
      fresh.retryTimesMs = raw.retryTimesMs.filter((t: unknown): t is number => typeof t === 'number' && Number.isFinite(t));
    }
    // starvedSinceMs is deliberately NOT restored: the dwell must be re-earned
    // against live telemetry after a restart, not inherited from a dead process.
    return fresh;
  } catch {
    return fresh;
  }
}

export function saveSelfHealState(state: SelfHealState): void {
  try {
    atomicWriteFileSync(SIDECAR(), JSON.stringify({
      healTimesMs: state.healTimesMs, lastHealMs: state.lastHealMs, retryTimesMs: state.retryTimesMs,
    }));
  } catch { /* best-effort: the budget is a guard, never a data source */ }
}

export function freshSelfHealState(): SelfHealState {
  return { starvedSinceMs: null, lastHealMs: null, healTimesMs: [] };
}

export const HEAL_BUDGET_WINDOW_MS = 24 * 60 * 60 * 1000;

/** UTC day key — deliberately NOT Intl/locale-based (locale data is incomplete
 *  on the Pi image and has bitten this codebase before). */
export function utcDayKey(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export interface SelfHealVerdict {
  heal: boolean;
  /** For the log line — why we did or did not act. */
  reason: string;
}

/**
 * v1.157.0 — WHO COUNTS TOWARD THE HEAL QUORUM.
 *
 * `decideCollapseSurfacing` HOLDS a surfaced collapse through idleness (the v1.111.0
 * anti-flap rule), and an idle Core reports ~4.7 msg/min, under the tracker's absolute
 * 10 msg/min recovery bar, so its latch cannot clear while it idles. On 2026-09-13 three
 * Cores surfaced at 21:31 while discharging, the 21:35 heal restored the session, and
 * about two minutes later the packs reached reserve and went idle inside the recovery
 * dwell. Their
 * held collapses kept a three-device quorum all night: heals at 22:35, 23:35, 00:35 and
 * 01:35 rebuilt a healthy session and changed nothing, the cap stood the healer down at
 * 02:35, and the panel's genuine wedges the next evening each ran on the last slot.
 *
 * A surfaced device counts when it is the alarm-path panel (by IDENTITY, never
 * idle-filtered, whatever its projection reads) or when it is NOT electrically idle on
 * this tick. Entry already required activity, so a counted Core was not idle both when
 * it starved and when the heal is decided (a missing power reading counts as not idle). Only the QUORUM changes: the alert set,
 * its push dwell, the latch and every guard in `evaluateSelfHeal` are untouched.
 *
 * Pure: the caller passes this tick's idle set, built from the same `isElectricallyIdle`
 * reading the entry gate used, so the idle rule stays single-sourced.
 */
export interface HealQuorumMember { sn: string; deviceName: string }
export interface HealQuorum {
  /** What `evaluateSelfHeal` receives as `starvedCount`. */
  count: number;
  counted: HealQuorumMember[];
  /** Surfaced, idle this tick and not the alarm path: the alert holds, the heal vote does not. */
  idleExcluded: HealQuorumMember[];
}

export function selfHealQuorum(
  surfaced: readonly HealQuorumMember[],
  idleSns: ReadonlySet<string>,
  alarmPathSns: ReadonlySet<string>,
): HealQuorum {
  const counted: HealQuorumMember[] = [];
  const idleExcluded: HealQuorumMember[] = [];
  for (const c of surfaced) {
    const member = { sn: c.sn, deviceName: c.deviceName };
    if (alarmPathSns.has(c.sn) || !idleSns.has(c.sn)) counted.push(member);
    else idleExcluded.push(member);
  }
  return { count: counted.length, counted, idleExcluded };
}

/**
 * v1.157.0 — which idle exclusions are NEW on this tick, so the caller logs each once.
 *
 * `logged` is the caller's persistent set. A device joins it the first tick it is
 * excluded and leaves it as soon as it is not (it votes again, recovers, or drops out of
 * the surfaced set), so a later exclusion is reported again. Pure apart from `logged`.
 */
export function idleExclusionEdges(logged: Set<string>, excluded: readonly HealQuorumMember[]): HealQuorumMember[] {
  const current = new Set(excluded.map((m) => m.sn));
  for (const sn of [...logged]) if (!current.has(sn)) logged.delete(sn);
  const fresh: HealQuorumMember[] = [];
  for (const m of excluded) {
    if (logged.has(m.sn)) continue;
    logged.add(m.sn);
    fresh.push(m);
  }
  return fresh;
}

/**
 * v1.166.0 — the telemetry-blind remediation's own minimum gap between rebuilds.
 * Deliberately shorter than the rate-floor healer's 60-min cooldown: the blind alarm
 * is the critical path, and the policy is to alarm only after remediation has
 * failed — so a fresh blind episode gets a remedy unless one ran under this long
 * ago, which means the last remedy did not HOLD (and that is a failure: alarm now).
 * The rolling-24h budget is SHARED with the rate-floor healer, so the two paths
 * together can never exceed `maxPerDay` rebuilds (v1.230.1: and, beside it, the
 * BLIND_RETRIES_MAX further ones of canRetryWhileBlind).
 */
export const BLIND_REMEDIATION_MIN_GAP_MS = 15 * 60_000;

const retriesOfTheDay = (s: Pick<SelfHealState, 'retryTimesMs'>, nowMs: number): number[] => (s.retryTimesMs ?? []).filter((t) => nowMs - t < HEAL_BUDGET_WINDOW_MS);

/** PURE. May a telemetry-blind remediation run now? Budget + minimum gap, from the last rebuild of any kind. */
export function canRemediateNow(
  state: Pick<SelfHealState, 'lastHealMs' | 'healTimesMs' | 'retryTimesMs'>,
  nowMs: number,
  cfg: Pick<SelfHealConfig, 'maxPerDay'> = DEFAULT_SELF_HEAL_CONFIG,
): boolean {
  const inWindow = state.healTimesMs.filter((t) => nowMs - t < HEAL_BUDGET_WINDOW_MS).length;
  if (inWindow >= cfg.maxPerDay) return false;
  if (state.lastHealMs != null && nowMs - state.lastHealMs < BLIND_REMEDIATION_MIN_GAP_MS) return false;
  if (retriesOfTheDay(state, nowMs).some((t) => nowMs - t < BLIND_REMEDIATION_MIN_GAP_MS)) return false; // v1.230.1 — a further one (canRetryWhileBlind) did not hold either
  return true;
}

/** v1.230.1 — EcoFlow's cloud answers: its device list, asked every minute, came within this time. */
export const CLOUD_ANSWERS_MS = 3 * 60_000;

/**
 * v1.230.1 — PURE. May a blind episode that outlived its first answer be given another rebuild now, beside its alarm? BLIND_RETRIES_MAX in 24 hours,
 * beside the budget: taken from it, the quick ones at the start of a long episode would be missing at its end, and the add-on would stay blind until
 * the next day. The same gap after the last rebuild of any kind, and only while the cloud answers: where it does not, a new session finds nothing
 * at the other end.
 */
export function canRetryWhileBlind(state: Pick<SelfHealState, 'lastHealMs' | 'retryTimesMs'>, nowMs: number, cloudAnsweredAtMs: number): boolean {
  const retries = retriesOfTheDay(state, nowMs);
  return nowMs - cloudAnsweredAtMs < CLOUD_ANSWERS_MS
    && retries.length < BLIND_RETRIES_MAX
    && nowMs - Math.max(state.lastHealMs ?? -Infinity, ...retries) >= BLIND_REMEDIATION_MIN_GAP_MS;
}

/** v1.230.1 — book such a rebuild, and say which one of the 24 hours it is. MUTATES `state`. */
export function recordBlindRetry(state: SelfHealState, nowMs: number): number {
  state.retryTimesMs = [...retriesOfTheDay(state, nowMs), nowMs];
  return state.retryTimesMs.length;
}

/** Book a telemetry-blind remediation against the SHARED heal budget and cooldown,
 *  exactly as evaluateSelfHeal books its own. MUTATES `state`. */
export function recordRemediationHeal(state: SelfHealState, nowMs: number): void {
  state.lastHealMs = nowMs;
  state.healTimesMs.push(nowMs);
  state.starvedSinceMs = null;
}

/**
 * v1.191.0 (Z5) — the quorum this account can reach: min(the setting, the devices ON THE ACCOUNT).
 * A one-device account could never gather the default two starved devices, so its session was never
 * rebuilt however long it starved. The count is every device on the account, not the eligible or
 * online ones: on a plant with more devices than the setting the quorum is the setting in every
 * degraded state (a dark half of the fleet does not lower it). No device count (none known yet, or a
 * count below 1) leaves the setting as it is; a non-finite setting stays non-finite (as today, it is
 * never met).
 */
export function effectiveQuorum(minStarvedDevices: number, accountDevices?: number | null): number {
  if (accountDevices == null || !Number.isFinite(accountDevices) || accountDevices < 1) return minStarvedDevices;
  return Math.min(minStarvedDevices, Math.floor(accountDevices));
}

/**
 * One evaluation tick. MUTATES `state` (onset tracking, day rollover, and — when
 * healing — the cooldown/day counters), so the caller only acts on `heal`.
 */
export function evaluateSelfHeal(
  nowMs: number,
  starvedCount: number,
  state: SelfHealState,
  cfg: SelfHealConfig = DEFAULT_SELF_HEAL_CONFIG,
  opts?: { alarmCriticalStarved?: boolean; accountDevices?: number | null },
): SelfHealVerdict {
  // v1.90.0 — prune the rolling window; the budget is heals within 24 h.
  state.healTimesMs = state.healTimesMs.filter((t) => nowMs - t < HEAL_BUDGET_WINDOW_MS);

  // Onset tracking: the fleet-starved clock runs only while the condition holds.
  // v1.121.0 — THE QUORUM HAS AN EXCEPTION, because the fleet's most important
  // device is a single device.
  //
  // `minStarvedDevices` (2) is an anti-thrash guard sized against "one flaky
  // device". But the SHP2 is the single-point-critical input for the floor / SoC
  // / runway alarm chain, and messageRateFloor's own header cites the case of the
  // SHP2 crawling at 0.24 msg/min for ~13 h ALONE. A wedge confined to it can
  // never reach a 2-device quorum, so `starvedSinceMs` was reset to null on every
  // tick and no rebuild was ever attempted — the one device whose silence blinds
  // the alarms was also the one device that could not trigger the remedy.
  //
  // Everything else still applies: the 20-min dwell, the 60-min cooldown and the
  // 6-per-rolling-24h budget are untouched, so this cannot thrash. It only lets
  // the clock START. In the fleet-wide episodes actually observed, the SHP2 fired
  // 16 minutes before the Cores reached quorum; that head start was discarded.
  const quorum = effectiveQuorum(cfg.minStarvedDevices, opts?.accountDevices);
  const quorumMet = starvedCount >= quorum || opts?.alarmCriticalStarved === true;
  if (!quorumMet) {
    state.starvedSinceMs = null;
    return { heal: false, reason: `only ${starvedCount} device(s) starved (< ${quorum})` };
  }
  if (state.starvedSinceMs == null) state.starvedSinceMs = nowMs;

  const starvedFor = nowMs - state.starvedSinceMs;
  if (starvedFor < cfg.starvedForMs) {
    return { heal: false, reason: `fleet starved ${Math.round(starvedFor / 60_000)}m (< ${Math.round(cfg.starvedForMs / 60_000)}m dwell)` };
  }
  if (state.lastHealMs != null && nowMs - state.lastHealMs < cfg.cooldownMs) {
    return { heal: false, reason: `cooldown (${Math.round((nowMs - state.lastHealMs) / 60_000)}m since last heal < ${Math.round(cfg.cooldownMs / 60_000)}m)` };
  }
  if (state.healTimesMs.length >= cfg.maxPerDay) {
    return { heal: false, reason: `daily cap reached (${state.healTimesMs.length}/${cfg.maxPerDay} in the rolling 24h)` };
  }

  // Heal. Reset the onset so a PERSISTING starvation must dwell again on top of
  // the cooldown before the next attempt — the rebuild deserves time to work.
  state.lastHealMs = nowMs;
  state.healTimesMs.push(nowMs);
  state.starvedSinceMs = null;
  return {
    heal: true,
    reason: `${starvedCount} devices starved ${Math.round(starvedFor / 60_000)}m — rebuilding the EcoFlow MQTT session (heal ${state.healTimesMs.length}/${cfg.maxPerDay} in the rolling 24h)`,
  };
}
