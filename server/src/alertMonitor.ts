import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { atomicWriteFileSync } from './atomicWrite.js';
import { loadVendorEnergyState, vendorDigestLine, latestVendorDay, prevYmd } from './energyHistory.js';
import { config, option } from './config.js';
import { SnapshotStore, type DeviceSnapshot, type FleetSnapshot } from './snapshot.js';
import { coresPctOf, type LadderFeed } from './ladderFeed.js';
import { computeAlerts, errCodeKey, ERR_CODE_UNREAD_END_MS, withoutCodeUnread, outageAlerts, resolveOutageAlertOptions, envNum, isOutageEventFamily, isDeviceGapAlertId, isNeverMutedAlert, SEVERITY_ORDER, type Alert, type Severity, CELL_SPREAD_MUTE_TEXT, packSnTail, MUTE_REASON_BENCH_SPARE, MUTE_REASON_OFF_PANEL, MUTE_REASON_REMEDIATION, restoreVdiffKneeSessions, persistVdiffKneeSessions, type ConnectivityContext, newHeldVerdicts, ladderOnCores, debouncedOnsetsPending, BOOT_RESET_ONSET_DEBOUNCE_MS, restoreHostPressureEpisode, persistHostPressureEpisode, hostPressureCarryPendingHeldAt } from './alerts.js';
import { broadcastHealthAlert, broadcastDegradedAlert, getBroadcastHealth } from './broadcastHealth.js';
// v0.93.0 (audit #1 phase-2) — message-rate-floor collapses → real push alerts.
import { rateFloorAlerts, getRateFloorCollapses, rateFloorIdleHeldIds, rateFloorIdleHeldSns } from './messageRateFloorAlert.js';
import { resolve as resolvePath } from 'node:path';
import { assessBlind, telemetryBlindAlerts, blindAlertContext, pollState, TELEMETRY_BLIND_ALERT_ID } from './telemetryBlind.js';
import { blindRemediationStep } from './blindRemediation.js';
import { benchSpareSns, isOutsideHomePool, shp2ConnectedDpuSns, isExpectedOfflineSpare,
  aggregateFleetFlow, findShp2, shp2Panels, allShp2s, shp2AnswerCurrent, shp2ReadbackFresh, coreFeedIsAdvisory, dpuContentFresh, connectedSourceListings, isShp2Connected, onlineDpus } from './shp2Membership.js';
import { poolOutHouseSn } from './shp2Membership.js'; // v1.220.3 — the house panel, also while it has no projection (legacyRecordSourceSn)
// v1.70.0 — on-peak grid-to-battery detection. Reads the SAME tariff model as
// index.ts (tariffModelFromEnv, v1.191.0) so the two engines cannot disagree about when
// on-peak starts, and the SAME fleet flow aggregation the dashboard shows.
import { tariffModelFromEnv } from './tariff.js';
import { evaluatePeakDraw, peakGridDrawAlerts, setLastPeakDrawObservation, PEAK_GRID_DRAW_ALERT_ID, type CoreDraw, evaluateIdlePool, peakIdlePoolAlerts, type IdlePoolInputs, PEAK_IDLE_POOL_ALERT_ID, loadIdlePoolFiredDay, restoreIdlePoolFiredDay, idlePoolFiredDay, persistIdlePoolFiredDay } from './peakGridDraw.js';
import {
  computeLearnedAlerts,
  computeBaselineAlerts,
  computeForecastAlerts,
  applyRuntimeGrid,
  applyStarvedFeedFilter,
  starvedFeedSns,
  computeCurtailmentAlerts,
  getDayForecast,
  forecastDayAlerts,
  stormPrepAlerts,
  type DayForecast,
  alarmSolarPending, PANEL_BASIS_PENDING_MESSAGE, PANEL_BASIS_WAIT_MAX_MS,
} from './analytics.js';
import { loadNotifyConfig, sendNotification, isConfigured, type NotifyConfig } from './notify.js';
import { applyMaintenanceMute, windowsOnCores, type MaintenanceController } from './maintenanceWindow.js';
// v0.9.25 — feedback-loop snapshot capture at first fire.
// v0.9.59 — also capture the real normalized LR feature vector for
// pack-level alerts (was previously reconstructed from generic snapshot
// fields at training time, which produced garbage proxies — see audit).
import { captureSnapshot, extractFeatures, captureLrFeatures } from './featureSnapshot.js';
// v0.9.59 — rollups use family keys (so a condition spread across 5 packs
// aggregates as one family for threshold purposes).
import { familyOf } from './alertOutcomes.js';
import { setDefectivePackRetireLog } from './defectivePackLatch.js';
import { setNwsLog } from './nws.js';
// v0.9.59 — persist telemetry events so rise/short-clear/long-active
// counts survive restarts. Without this the auto-silencing rules can
// effectively never fire on a panel that gets occasional restarts.
import { appendTelemetryEvent, readRecentTelemetry, loadFamilyMeta, upsertFamilyMeta, TELEMETRY_SCOPE_ANNUNCIATING, TELEMETRY_BASIS_DROPPED, telemetryBasisFor, type FamilyMeta, type TelemetryEntry } from './alertTelemetry.js';
import type { Recorder } from './recorder.js';
import { CAPACITY_SCALE_MIN, type CapacityBasis } from './poolEnergyBasis.js';
// heldByChargeWrite — the on-peak money detectors measure past a night-charge write whose restore
// did not take (nightChargeActuator.moneyDetectorReservePct).
import { getChargeWriteHold, moneyDetectorReservePct, type ChargeWriteHold } from './nightChargeActuator.js';
import { getAnalytics, type AnalyticsClient } from './analyticsClient.js';
// v0.11.0 — ISA-18.2 / IEC 62682 annunciation gate. The internal severity
// union is unchanged; priority is DERIVED from (severity, source). Disabling
// a priority on the Alert Settings page silences its notification here (the
// alert stays visible in snapshot.alerts).
import { isPriorityEnabled } from './alertSettings.js';
import { priorityOf, priorityMeta, notifyBracketPriority, ALARM_PRIORITY_ORDER } from './alertPriority.js';
import * as haStateCache from './haStateCache.js';
import { liveHostTemp } from './hostThermal.js';
import { liveHostPower } from './hostPower.js';
import { shp2ContentWitness, poolReadAtMs } from './shp2Shadow.js';
import { liveGridBackstop, livePoolGridBackstop, ladderCardGrid, gridPresenceEntityId } from './gridState.js';
import { POOL_OUT_ALERT_ID, type PoolObservation } from './poolOut.js';
import { coreErrEndNotice, readingEndNotice } from './endNotices.js';
import { STORM_ID_PREFIX, stormSuccessor } from './stormHandoff.js';
import { restorePanelSlotTemp, persistPanelSlotTemp, isPanelSlotTempId, panelSlotTempLeftOnRecord, panelSlotTempNotice, panelSlotTempOrphanHeld, panelSlotTempEndedEpisodeAt } from './panelSlotTemp.js';
// v1.x — restart-persistent per-alert onset (first-seen) timestamps for the
// ALM screen; see alertOnset.ts.
import { syncAlertOnsets, getAlertOnset, restampAlertOnset } from './alertOnset.js';
// v1.187.10 — the restart-persistent "first seen listed offline" stamps (repair-first-seen.json).
import { syncCloudOfflineFirstSeen, cloudOfflineFirstSeenAt } from './repairIssues.js';
// v1.191.0 (lane A, T14/T15) — quiet hours, the digest hour and its day key on the site clock.
import { siteHour, siteYmd, siteTimeZone, fmtSiteClock } from './siteTime.js';

/**
 * Watches the fleet, attaches computed alerts to the snapshot, and pushes a
 * notification when a qualifying alert appears (rising edge) or clears.
 *
 * v0.7.5 enhancements:
 *   - **Incidents**: simultaneous related alerts (same Core, Pack, or
 *     thermal-cascade pattern) are grouped into one Incident so a
 *     cascade fires ONE notification, not five.
 *   - **Quiet hours**: low-severity alerts raised between 22-06 (configurable)
 *     are queued, then delivered as one morning digest at NOTIFY_DIGEST_HOUR.
 *     Critical alerts always go through immediately.
 *   - **Telemetry & auto-downgrade**: tracks rise count + median duration per
 *     alert ID; an info-severity alert that's raised repeatedly but clears
 *     within minutes each time gets auto-downgraded (silenced).
 */

export const EVAL_INTERVAL_MS = Number(process.env.ALERT_EVAL_MS ?? 20_000);
/** v1.143.0 — exported so pushDebounceMsFor’s per-family table is testable. */
export const DEBOUNCE_MS = Number(process.env.ALERT_DEBOUNCE_MS ?? 60_000);

/** v1.88.0 — BMS-SETTLE families flap open→resolve on minutes-scale boundary
 *  churn at deep discharge (25 of one audit window's 50 pushes; three ~5-min
 *  cell-imbalance cycles on 2026-08-16 alone). Their PUSH waits until the
 *  condition has stood 5 minutes — the on-screen alert, the audible path and
 *  critical escalation (escDebounceMs=0) are untouched; only the notification
 *  channel stops relaying settling noise. Pure + exported for the harness. */
/**
 * v1.95.0 — consecutive ticks a DPU must be absent from a non-empty SHP2 roster
 * before its alerts stop annunciating. Re-arming is immediate on the first
 * sighting, so the asymmetry always favours making noise.
 */
export const OFF_PANEL_DEMOTE_TICKS = Number(process.env.OFF_PANEL_DEMOTE_TICKS ?? 3);

/**
 * v1.95.0 — advance the off-panel streaks and return the SNs that have been
 * absent from a NON-EMPTY SHP2 roster for `ticks` consecutive evaluations.
 * MUTATES `streak` (same convention as evaluateReconnectWatch). Exported for tests.
 *
 * Asymmetric by design: one sighting clears the streak instantly, so a flickering
 * `isConnect` can never silence a live home Core; only sustained absence demotes.
 * An empty roster means the panel itself is unreadable — demote NOBODY then.
 */
export function advanceOffPanelStreaks(
  devices: Record<string, DeviceSnapshot>,
  connectedSns: ReadonlySet<string>,
  streak: Map<string, number>,
  ticks: number = OFF_PANEL_DEMOTE_TICKS,
): string[] {
  if (connectedSns.size === 0) { streak.clear(); return []; }
  const out: string[] = [];
  for (const d of Object.values(devices)) {
    if (d.projection?.kind !== 'dpu') continue;
    if (connectedSns.has(d.sn)) { streak.delete(d.sn); continue; }
    const n = (streak.get(d.sn) ?? 0) + 1;
    streak.set(d.sn, n);
    if (n >= ticks) out.push(d.sn);
  }
  return out;
}

/**
 * v1.187.1 (review) — the Cores whose ROSTER MUTE has not settled on this tick: the panel roster
 * has not been read yet in this process (`rosterSeen` false: every Core), or the Core is part-way
 * through its off-panel streak (0 < n < `ticks`). An alert carrying one of these serials is not
 * yet muted although its Core may be off the panel, so its annunciating on such a tick does not
 * mark the episode as annunciated (clearedRetention). The streak starts at 0 in every process, so
 * an off-panel Core's standing alerts annunciated on the first ticks after each restart and their
 * cleared rows never read as roster-muted — with restarts several a day, few did. Retention only:
 * the mute itself, the push and the speech are unchanged. A roster that empties mid-process clears
 * every streak and mutes nobody, so those ticks count (the alerts do annunciate). PURE; reads
 * `streak` after advanceOffPanelStreaks has advanced it.
 */
export function rosterMuteUnsettledSns(
  devices: Record<string, DeviceSnapshot>,
  streak: ReadonlyMap<string, number>,
  rosterSeen: boolean,
  ticks: number = OFF_PANEL_DEMOTE_TICKS,
): string[] {
  const out: string[] = [];
  for (const d of Object.values(devices)) {
    if (d.projection?.kind !== 'dpu') continue;
    const n = streak.get(d.sn) ?? 0;
    if (!rosterSeen || (n > 0 && n < ticks)) out.push(d.sn);
  }
  return out;
}

/**
 * v1.95.0 — should this alert stop annunciating because its hardware is not
 * wired into the home pool? A critical Thermal alert is NEVER demoted: a bench
 * pack that is overheating must page regardless of where it is wired.
 * Pure; exported for tests.
 */
/**
 * v1.166.0 — "CHOSE NOT TO" MUST NEVER READ LIKE "BROKE". A CRITICAL held
 * non-annunciating BY POLICY (a bench spare, an off-panel Core) is shown on-screen
 * but never spoken or pushed, and until now that silence left no trace — the same
 * gap the night force-charge had. Returns the alerts newly in that state, once per
 * episode. The telemetry-blind hold is excluded: it logs its own phases
 * (blindRemediation.ts). PURE — prunes `logged` to the current set, so an alert that
 * leaves and returns is announced again.
 *
 * v1.187.0 — "by policy" is not always a spare or an off-panel Core. On 09-29 15:29-15:34
 * the three lines were HOME-pool packs (Core 5 pack 3, Core 1 pack 1, Core 5 pack 1) muted
 * by the BMS-balancing gate (alerts.ts), and the line blamed "bench spare or off-panel Core"
 * with no device or pack. silentCriticalLine names the subject and the reason the muting
 * site stamped (Alert.muteReason).
 * v1.187.0 review — keyed on the id AND that reason, so a critical whose mute changes policy
 * mid-episode (balancing → off-panel roster, or a Core re-armed on the roster while its pack
 * still balances) is announced again with the reason now in force; a line logged once per id
 * would go on naming the first one. Diagnostic only: the key decides a log line, nothing else.
 */
export function silentCriticalEdges<T extends { id: string; severity: string; annunciate?: boolean; muteReason?: string }>(
  logged: Set<string>,
  alerts: readonly T[],
): T[] {
  const current = alerts.filter((a) =>
    a.severity === 'critical' && a.annunciate === false && a.id !== TELEMETRY_BLIND_ALERT_ID);
  const keyOf = (a: T): string => `${a.id}|${a.muteReason ?? ''}`;
  const keys = new Set(current.map(keyOf));
  for (const k of [...logged]) if (!keys.has(k)) logged.delete(k);
  const fresh: T[] = [];
  for (const a of current) {
    const k = keyOf(a);
    if (logged.has(k)) continue;
    logged.add(k);
    fresh.push(a);
  }
  return fresh;
}
const silentCriticalLogged = new Set<string>();


/**
 * v1.187.0 — the rising-edge PUSH gate, as a predicate so its inputs are pinned by test: a push
 * is owed unless the alert is `annunciate:false`. `Alert.audible` is deliberately NOT read — an
 * `audible:false` alert (a cell-spread warning: `vdiff-warn` since v1.187.12, the peer outlier since
 * v1.187.21) stays off the speakers but still reaches the phone.
 */
export function risingEdgePushes(a: Pick<Alert, 'annunciate'>): boolean {
  return a.annunciate !== false;
}

/**
 * v1.187.0 — the reason the monitor's own gate (shouldDemoteAnnunciation over the spare +
 * off-panel list) muted an alert: a bench spare when its id carries a muted spare's serial,
 * otherwise the off-panel demotion. Diagnostic only. Pure + exported for tests.
 */
export function monitorMuteReason(alert: Pick<Alert, 'id'>, mutedSpareSns: readonly string[]): string {
  return mutedSpareSns.some((sn) => alert.id.includes(sn)) ? MUTE_REASON_BENCH_SPARE : MUTE_REASON_OFF_PANEL;
}

/**
 * v1.187.10 — the roster mute the alert tick last computed (the muted serials — bench spares and
 * off-panel Cores — and which of them are spares), for a log line outside the tick: the rate-floor
 * collapse line logs a muted device at INFO (messageRateFloorAlert.rateFloorCollapseLine). Empty
 * until the first tick, so a collapse logged before it is a WARN (the loud direction).
 */
let lastRosterMute: { muted: readonly string[]; spares: readonly string[] } = { muted: [], spares: [] };
/** v1.187.10 — the reason the roster mutes `sn` as of the last alert tick, or null. */
export function rosterMuteReasonForSn(sn: string): string | null {
  if (!lastRosterMute.muted.includes(sn)) return null;
  return lastRosterMute.spares.includes(sn) ? MUTE_REASON_BENCH_SPARE : MUTE_REASON_OFF_PANEL;
}

/**
 * v1.187.0 — the silent-critical log line: the title, the subject (device and pack, as the push
 * title names them) and the reason stamped where the mute was applied. An alert muted by a
 * site that stamps no reason says so rather than guessing one. Pure + exported for tests.
 */
export function silentCriticalLine(a: Pick<Alert, 'title' | 'device' | 'coreNum' | 'packNum' | 'sourcePackSn' | 'muteReason' | 'mutedBy'>): string {
  const subject = notifyLocator(a);
  // A bounded cell-spread mute carries its typed reason (mutedBy) when no site stamped words.
  const reason = a.muteReason ?? (a.mutedBy != null ? CELL_SPREAD_MUTE_TEXT[a.mutedBy] : 'by policy — reason not recorded');
  return `alerts: "${a.title}"${subject ? ` — ${subject}` : ''} is CRITICAL but held non-annunciating (${reason}) — on-screen only, never spoken or pushed`;
}

export function shouldDemoteAnnunciation(
  alert: Pick<Alert, 'id' | 'severity' | 'category' | 'annunciate'>,
  mutedSns: readonly string[],
): boolean {
  if (alert.annunciate === false) return false;
  // v1.101.0 — one shared predicate with alerts.ts so the two demotion paths
  // can never disagree about what must always be heard.
  if (isNeverMutedAlert(alert)) return false;
  return mutedSns.some((sn) => alert.id.includes(sn));
}

/**
 * v1.187.0 review — the monitor's roster mute (bench spares + off-panel Cores), applied to one
 * alert: demote it (shouldDemoteAnnunciation) and stamp WHICH roster policy muted it. An alert a
 * CONDITION gate already muted (balancing, the plateau, a quiet self-baseline verdict) whose
 * subject is on the list takes the roster reason too: those mutes end with the condition, the
 * roster's does not — the precedence alerts.ts gives its own spare stamp. Without it an off-panel
 * Core's pack critical raised while balancing was logged as "the BMS is balancing the cells", and
 * nothing re-logged it once balancing stopped and the roster was the only mute left. Never-muted
 * alerts are untouched; `annunciate` changes exactly as shouldDemoteAnnunciation says. MUTATES.
 * v1.187.1 — the precedence covers `mutedBy` too: a roster-muted critical carries none.
 */
export function applyRosterMute(a: Alert, mutedSns: readonly string[], mutedSpareSns: readonly string[]): void {
  if (shouldDemoteAnnunciation(a, mutedSns)) {
    a.annunciate = false;
    a.muteReason = monitorMuteReason(a, mutedSpareSns);
  } else if (a.annunciate === false && !isNeverMutedAlert(a) && mutedSns.some((sn) => a.id.includes(sn))) {
    a.muteReason = monitorMuteReason(a, mutedSpareSns);
    // v1.187.1 — the roster now holds it, not the bounded cell-spread mute: mutedBy names the mute
    // in force, and soundedCriticalHeld holds a sounded critical red on it. Left set, an off-panel
    // Core's knee-muted vdiff-crit held the level red and delayed the all-clear (a policy mute holds
    // nothing). The branch above never meets one: alerts.ts sets mutedBy only with annunciate:false.
    delete a.mutedBy;
  }
}

export const SETTLE_PUSH_DEBOUNCE_MS = 5 * 60_000;
/**
 * v1.143.0 — the starvation family gets a push dwell aligned with self-heal.
 *
 * MEASURED over 52.5 h: 50 pushes reached the phone and **42 of them (84%) were
 * `msg-rate-floor`** — 25 rise/resolve episodes of which **23 lasted under 30
 * minutes, median 9.0 min, shortest 15 seconds**. Every one self-cleared with no
 * operator action available. Live telemetry agrees: riseCount 183,
 * medianDurationMs 685,623 (11.4 min), shortClearsCount 51.
 *
 * This is the shape v0.38.0 already fixed once, for the per-circuit load-anomaly
 * family — its comment reads "this one family fired/resolved 116x — 72% of all
 * immediate notifications — burying genuinely-actionable alerts." Same remedy:
 * the alert appears ON SCREEN immediately as it always did; only the PUSH waits
 * until the condition has outlived the add-on's own repair attempt.
 *
 * 20 minutes is not arbitrary — it is `sessionSelfHeal`'s own starvation trigger.
 * Below it the system is still trying to fix itself and the operator has nothing
 * to do; above it, the repair has been attempted and failed, which is exactly
 * when a human should hear about it. Against the observed window this suppresses
 * 15 of 21 rise pushes and their matching resolves — 30 of 42 — while still
 * paging for every episode that outlived the heal, including the 133-minute one.
 *
 * v1.157.0 caveat: the premise fails for a collapse held on a Core that went idle AFTER
 * a heal that worked. On 2026-09-13 the 21:35 rebuild restored the session, the packs
 * reached reserve two minutes later, and three "barely reporting" pushes went out at
 * 21:51 and stood until their rates recovered (logged 07:04-07:29): an idle Core cannot
 * clear the recovery bar.
 * Self-heal no longer counts such a device (selfHealQuorum); whether its alert should
 * still push is a separate decision, so the push is unchanged here.
 *
 * It also subsumes most of the same-tick duplication: four devices starving in
 * one tick produced four cards on four occasions, and under this dwell none of
 * those four bursts would page unless they persisted.
 *
 * The resolve needs no dwell of its own: a resolve only pushes when the rise was
 * notified, so a suppressed rise is silently followed by a suppressed resolve.
 */
export const MSG_RATE_PUSH_DEBOUNCE_MS = Number(
  process.env.MSG_RATE_PUSH_DEBOUNCE_MS ?? 20 * 60_000,
);

/**
 * v1.158.0 — WHEN the push dwell starts, which is not always when the alert was first seen.
 *
 * The dwell's premise is "after 20 minutes the repair has been attempted and failed". That is
 * false while a rate collapse is HELD on an electrically idle, non-alarm-path device: the
 * session may be healthy (2026-09-13, heal at 21:35, panel back at 21:41) and the card only
 * persists because an idle pack cannot reach the 10 msg/min recovery bar. Gating the rising
 * edge on idleness ALONE would merely move the push to the first active tick, because the
 * dwell is measured from firstSeen — so the clock is re-based for as long as the device stays
 * idle, and the 20 minutes are then re-earned against a device that is active AND still
 * starved. firstSeen is left alone: it owns the on-screen duration and the cleared record.
 * Pure + exported so the re-basing is unit-tested rather than inferred from the tick.
 */
export function pushDwellStart(
  prev: { firstSeen: number; dwellFrom?: number },
  idleHeld: boolean,
  nowMs: number,
): number {
  return idleHeld ? nowMs : (prev.dwellFrom ?? prev.firstSeen);
}

export function pushDebounceMsFor(id: string, defaultMs: number = DEBOUNCE_MS): number {
  if (id.startsWith('msg-rate-floor-')) return Math.max(defaultMs, MSG_RATE_PUSH_DEBOUNCE_MS);
  // v1.158.0 — `vdiff-warn-` joins its own family: the RESOLVE side already dwells on
  // /^(vdiff-(warn|crit)|peer-voldiff)-/ (isCellImbalanceResolveDwellFamily) while the PUSH
  // side held only the crit tier, so three of twenty pushes in the 09-13..15 window were
  // ~3-minute settling excursions ([High] = severity warning, i.e. vdiff-warn-). Real
  // home-pool episodes in that window ran 12-37 min, so the hold costs < 5 min of notice.
  return /^(vdiff-crit-|vdiff-warn-|peer-voldiff-|peer-soc-|soc-low-|dpu-imbalance-)/.test(id)
    ? Math.max(defaultMs, SETTLE_PUSH_DEBOUNCE_MS)
    : defaultMs;
}

// v0.83.0 — system data-gap / unplanned-outage alerting. The recorder records
// telemetry blackouts (host power loss / add-on stop / MQTT stall > 15 min) into
// its gaps sidecar; these surface each recent one as a push-worthy WARNING so the
// operator is flagged when the alarm went dark and can watch the trend after a
// UPS/power fix. Defaults: alert on any recorded gap (≥ the recorder's own 15-min
// floor), keep each visible for 24 h, then it ages off (event — no resolve push).
// v1.14.0 — resolved through the exported, unit-tested resolveOutageAlertOptions
// (alerts.ts): NaN-safe env parsing, and dropping the v1.13.0 restart floor from
// the options now fails a test instead of silently regressing to pre-F10 alerting.
const OUTAGE_ALERT_OPTS = resolveOutageAlertOptions(process.env);

// v0.38.0 — sustained-duration gate for the per-circuit load-anomaly family
// ("<Circuit> load unusual for the hour"). The detector already requires the
// excursion to hold for BASELINE_SUSTAINED_MS (30 min) of *history samples*
// before it emits the alert at all — but that gate is satisfied a few minutes
// into a normal AC compressor cycle (the recent real-time samples all sit on
// the same side of the off-state median), so the alert STILL surfaces here and
// then self-resolves when the compressor cycles off. Net effect (verified in a
// 58 h log): this one family fired/resolved 116× — 72% of all immediate
// notifications — as compressors cycled, burying genuinely-actionable alerts.
//
// The standard notify debounce (DEBOUNCE_MS, 60 s) is far too short to ride
// through a 4–24 min compressor cycle, so these trip the immediate "[Medium]"
// + "Resolved:" pair on every cycle. We give THIS family (only) a much longer
// fire debounce so the anomaly must PERSIST across the whole gate before the
// first push, plus a matching resolve dwell so a brief dip back to baseline
// (compressor momentarily off) doesn't emit a premature "Resolved:". A real
// stuck/faulted circuit holds well past the gate and still surfaces; a normal
// compressor cycle clears inside it and never notifies. Other alert families
// are untouched. Both windows are env-tunable, following the house pattern.
const BASELINE_LOAD_SUSTAIN_MS = Number(process.env.BASELINE_LOAD_SUSTAIN_MS ?? 8 * 60_000);
const BASELINE_LOAD_RESOLVE_DWELL_MS = Number(process.env.BASELINE_LOAD_RESOLVE_DWELL_MS ?? 8 * 60_000);

/**
 * v0.38.0 — does this alert belong to the per-circuit load-anomaly family that
 * needs the sustained-duration notify gate? Matches the learned self-baseline
 * load-circuit anomalies only (ids `baseline-ch{N}_w-{SN}` /
 * `baseline-pair{N}_w-{SN}`, all `source: 'learned'`). Thermal/SoC baselines
 * (`baseline-pack{N}_temp-…`, `baseline-mppt_*`) and every other family keep
 * the normal 60 s debounce + immediate resolve. Exported for tests.
 */
export function isSustainGatedLoadAnomaly(alert: Pick<Alert, 'id' | 'source'>): boolean {
  return alert.source === 'learned' && /^baseline-(ch\d+|pair\d+)_w-/.test(alert.id);
}

// v0.74.0 — resolve-side dwell for the per-pack low-SoC family ("Pack nearly
// empty", ids `soc-low-<sn>-<packNum>`). The FIRE side is already deduped by
// `notified`, but the RESOLVE side fires a "Resolved:" on the very first tick
// the alert is absent. When a pack's SoC sits ON the threshold it crosses back
// and forth every poll, so each absent tick emitted a fresh "Resolved:" and the
// next present tick re-fired — a 36 h log showed 22 resolves for 7 genuine
// fires across three packs. A short resolve dwell (mirroring the load-anomaly
// dwell at the falling edge) holds the entry until the SoC has been
// continuously back above threshold for SOC_RESOLVE_DWELL_MS, so a single
// boundary jitter no longer emits good-news spam. Resolve-only: it can never
// delay or suppress a FIRE, an escalation, or the audible alarm (those read the
// live snapshot on the main thread) — only the "condition cleared" push. If the
// pack dips back under threshold during the dwell the rising-edge path clears
// `clearedSince` and no spurious resolve is sent. Env-tunable, house pattern.
const SOC_RESOLVE_DWELL_MS = Number(process.env.SOC_RESOLVE_DWELL_MS ?? 3 * 60_000);
/** v1.220.2 — how long after that wait an end that began before the notify quiet hours may still be said inside them. The
 *  exception is for the wait's own overrun (an end of 22:58 said at 23:01); a send that comes later than this (its first
 *  tries failed, the host slept, the clock was set forward) waits for the quiet hours to end, like any other end. */
export const SOC_RESOLVE_QUIET_LATE_MS = 2 * 60_000;

/**
 * v0.74.0 — does this alert belong to the per-pack low-SoC family that gets the
 * resolve-side dwell? Matches `soc-low-<sn>-<packNum>` only. Pure + exported for
 * tests.
 * v1.220.1 — and `forecast-runtime-<sn>`. It comes from a worker list that is carried over a pass whenever the worker is
 * late (createLastGoodFeed), so the pass after a panel dropout can still hold the list made without a pool percent: one
 * absence is not an end, and "Resolved: Projected runtime" went out with the pool still draining.
 */
export function isSocResolveDwellFamily(alert: Pick<Alert, 'id'>): boolean {
  return /^(soc-low|forecast-runtime)-/.test(alert.id);
}

// v0.77.0 — resolve-side dwell for the per-pack cell-imbalance (vdiff) family. A
// pack whose max cell spread sits ON the warning threshold (e.g. 20 mV) crosses it
// every poll, so each absent tick emitted a premature "Resolved:" and the next
// present tick re-fired — a live v0.76 log showed Core 3 pack 4 pushing ~4× in
// 11 min, diluting the operator's sole live alarm channel (HA push). Same
// resolve-only mechanism as the soc-low family: it holds the "condition cleared"
// push until the spread has been continuously back under threshold for the dwell,
// and NEVER delays or suppresses a FIRE. Applies to both warning and critical
// vdiff (delaying a critical's good-news resolve is harmless; a flapping critical
// would be worse). Env-tunable, house pattern.
const VDIFF_RESOLVE_DWELL_MS = Number(process.env.VDIFF_RESOLVE_DWELL_MS ?? 3 * 60_000);

/**
 * v0.77.0 — does this alert belong to the per-pack cell-imbalance family that gets
 * the resolve-side dwell? Matches `vdiff-warn-<sn>-<pack>` / `vdiff-crit-<sn>-<pack>`.
 * v1.21.0 (engine-review F28) — `peer-voldiff-<sn>-<pack>` joins the family: in the
 * 30-day ground truth 100% of its rises short-cleared despite the v0.13.2
 * 3-consecutive-cycle RISE gate (the outlier persists the ~60 s it takes to emit,
 * then drops back under the floor minutes later — a rise gate can't absorb that;
 * only holding the RESOLVE can). Same semantics: never delays or suppresses a
 * fire, only the "Resolved:" push. The other peer families are untouched —
 * peer-temp was fixed at the floor (v1.17 F18) and peer-soc at v0.13.2's floor
 * raise; neither showed residual churn in the review.
 * Pure + exported for tests.
 */
export function isCellImbalanceResolveDwellFamily(alert: Pick<Alert, 'id'>): boolean {
  return /^(vdiff-(warn|crit)|peer-voldiff)-/.test(alert.id);
}

/* v1.17.0 (engine-review F13) — resolve-side dwell for the forecast-soc-dip
 * family. Unlike the 3-min sensor-boundary dwells above, this one absorbs
 * FORECAST-PIPELINE flicker: a regenerated forecast that momentarily reads
 * non-dipping (or a post-restart cold-cache null) clears the alert for a full
 * ~30-min forecast-cache cycle before the next regeneration re-rises it —
 * 185 rises in 40 days (up to 11/day) for an at-most-once-nightly condition.
 * 90 min comfortably outlasts one bad cache cycle. NaN/empty-safe parse
 * (Number('') === 0 would set a zero dwell and silently disable the fix). */
const FORECAST_DIP_RESOLVE_DWELL_MS = (() => {
  const raw = process.env.FORECAST_DIP_RESOLVE_DWELL_MS;
  if (raw == null || raw.trim() === '') return 90 * 60_000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 90 * 60_000;
})();

/** Pure + exported for tests. */
/** v1.220.2 — the forecast the dip is read from has no projected low: it was built with no pool basis (analytics.ts: fullWh
 *  or socWh null), or none has been delivered. The dip is then UNKNOWN, not absent. */
export function forecastDipUnevaluable(fc: { minProjectedSoc: number | null } | null | undefined): boolean {
  return fc == null || fc.minProjectedSoc == null;
}
export function isForecastDipResolveDwellFamily(alert: Pick<Alert, 'id'>): boolean {
  return alert.id === 'forecast-soc-dip';
}

/**
 * v0.74.0 — a short, human-facing device locator appended to the push TITLE so
 * the SAME condition on different subjects is distinguishable at a glance
 * (three packs all titled "Pack nearly empty" used to be indistinguishable in
 * the notification list). Prefers the device name, then the Core/pack numbers.
 * Returns '' for system-wide alerts (device 'System'/'EcoFlow Cloud' with no
 * Core scope) so their titles stay clean. Pure + exported for tests.
 */
export function notifyLocator(alert: Pick<Alert, 'device' | 'coreNum' | 'packNum' | 'sourcePackSn'>): string {
  const parts: string[] = [];
  const dev = alert.device?.trim();
  if (dev && dev !== 'System' && dev !== 'EcoFlow Cloud') {
    parts.push(dev);
  } else if (alert.coreNum != null) {
    parts.push(`Core ${alert.coreNum}`);
  }
  // v1.173.0 — the slot is an address; the serial tail names the BATTERY (slot 1 held a
  // different pack after the 2026-09-20 renumber). Push/digest title only — never spoken.
  if (alert.packNum != null) {
    parts.push(alert.sourcePackSn ? `pack ${alert.packNum} (SN ${packSnTail(alert.sourcePackSn)})` : `pack ${alert.packNum}`);
  }
  return parts.join(' ');
}


/**
 * v0.74.0 — stable per-subject notification identity. The alert `id` already
 * embeds the device SN (e.g. `soc-low-<sn>-<packNum>`, `dpu-err-<sn>`), so it is
 * the natural per-subject key: distinct packs get distinct ids, and a
 * "Resolved:" reuses its fire-side id so the channel updates the same card. The
 * channel slugifies it to its own safe charset. Pure + exported for tests.
 */
export function notifyDedupId(alert: Pick<Alert, 'id'>): string {
  return alert.id;
}

/**
 * v0.38.0 — the fire debounce for an alert: the long sustain window for the
 * gated load-anomaly family, else the standard debounce. Critical alerts keep
 * their 0 ms bypass (handled by the caller). Pure + exported for tests.
 */
export function notifyDebounceMsFor(alert: Pick<Alert, 'id' | 'source'>): number {
  return isSustainGatedLoadAnomaly(alert) ? BASELINE_LOAD_SUSTAIN_MS : DEBOUNCE_MS;
}

/** v0.76.0 — the rising-edge notify decision, extracted as a PURE function so the
 *  highest-stakes alarm-dispatch branch (quiet-hours queue vs immediate push vs
 *  suppress, plus escalation re-notify and the critical-breaks-quiet rule) is
 *  directly unit-testable instead of being buried in the `evaluate` closure.
 *  Returns:
 *   - 'dispatch' → push now (caller marks notified + persists),
 *   - 'queue'    → hold for the morning digest (caller sets the in-memory queued
 *                  flag but must NOT persist, so a restart re-queues it),
 *   - 'none'     → not eligible this tick.
 *  An alert is eligible if it hasn't already been notified AND isn't already
 *  queued, OR if it has ESCALATED above the severity it was last dispatched at
 *  (escalation re-notifies even after a prior push). Eligibility additionally
 *  requires the debounce to have elapsed and the severity to qualify. A qualifying
 *  alert in the quiet window queues unless it is a critical and criticals are
 *  configured to break through. */
export type AlertDispatchAction = 'dispatch' | 'queue' | 'none';
export function decideAlertDispatch(p: {
  qualifies: boolean;
  alreadyNotified: boolean;
  alreadyQueued: boolean;
  escalated: boolean;
  debounceElapsed: boolean;
  inQuiet: boolean;
  breaksThrough: boolean;
}): AlertDispatchAction {
  const eligible = (!p.alreadyNotified && !p.alreadyQueued) || p.escalated;
  if (!eligible || !p.debounceElapsed || !p.qualifies) return 'none';
  return p.inQuiet && !p.breaksThrough ? 'queue' : 'dispatch';
}

// v0.13.2 — clear-duration thresholds hoisted to module scope so the
// classification is a single pure function shared by recordClear and tests.
const SHORT_CLEAR_MS = 10 * 60 * 1000;            // resolved within 10 min = transient
const CHRONIC_NOISE_LONG_MS = 4 * 60 * 60 * 1000; // "long" = persists ≥ 4 hours

/**
 * v0.13.2 — classify a cleared alert's lifetime into the telemetry buckets.
 * Pure and exported so the short-clear accounting invariant is directly
 * testable (P1-3): a sub-debounce (<60s) flap is the MOST transient clear
 * and MUST count as a shortClear — the bug was that such clears were skipped
 * entirely (recordClear was gated on duration ≥ DEBOUNCE_MS), so the
 * short-clear fraction could never reach DEMOTE_WARN_SHORT_FRAC and
 * auto-demote could never fire.
 */
export function classifyClearDuration(durationMs: number): { shortClear: boolean; longActive: boolean } {
  return {
    shortClear: durationMs <= SHORT_CLEAR_MS,
    longActive: durationMs >= CHRONIC_NOISE_LONG_MS,
  };
}

/** v1.75.0 — an alert held for the morning digest whose episode ended before it (`overnightResolved`, by id; v1.223.0: noteOvernightEnd).
 *  v1.220.1 — `alert`: a copy, as it was held, so the digest's queue holds only alerts that still stand. `replacedBy`: it
 *  ended because the condition got worse and this alert (its title) took over. */
interface OvernightEnd { alert: Alert; raisedAt: number; clearedAt: number; replacedBy?: string; /** v1.220.2 — it ended in words other than a clear (an end notice): the word, and the title or the reading. */ endedAs?: string;
  /** v1.223.0 — its own push had failed and was still owed when it ended: this line of the digest is the only word of it. */ pushFailed?: true }

interface TrackedAlert {
  alert: Alert;
  /** v1.123.0 — an IMMUTABLE copy of the alert as first seen. `alert` above is
   *  refreshed every tick; this is what the permanent cleared record must carry,
   *  because it is the body that belongs to `firstSeen`. */
  openingAlert?: Alert;
  /** v1.158.0 — when the PUSH dwell started (pushDwellStart). Defaults to firstSeen;
   *  re-based while a rate collapse is held on an idle, non-alarm-path device. */
  dwellFrom?: number;
  firstSeen: number;
  notified: boolean;
  /** v0.23.0 — severity at which this alert was last dispatched to the push
   *  channel, so a later ESCALATION (e.g. shp2-below-reserve flipping info →
   *  critical when the grid drops out at the reserve floor) re-notifies instead
   *  of being silently swallowed by an already-true `notified`. */
  notifiedSeverity?: Severity;
  /** v1.223.0 — the morning digest LISTED this alert as a critical and settled it below that, because it had eased by then
   *  (dispatchDigest). The next rise is judged against `notifiedSeverity`; its end is owed for what was told (shouldSendResolve). */
  listedCritical?: true;
  /** v1.130.0 — this hold was restored from disk, not queued by this process. */
  queuedRehydrated?: boolean;
  /** v1.220.1 — the restored hold of this id is an EARLIER episode's: over by the restart, and this one rose after it. A push
   *  of this one does not settle it, so the digest still lists it. */
  earlierHold?: boolean;
  /** v1.186.0 — how this episode sits in the auto-tune rollup (autoTuneClearCounts):
   *  'rise' = its rise was counted; 'retrack' = re-tracked at boot while annunciating;
   *  undefined = muted as it rose, so neither end is counted. */
  rollupScope?: RollupScope;
  /** v1.14.0 (review of F19) — the MOST SEVERE severity this alert reached while
   *  active. The cleared-alert record previously carried the FINAL tick's
   *  severity, so shp2-below-reserve (critical during a grid outage, info once
   *  the grid restored, then clears) was persisted as 'info' and evicted before
   *  sensor noise — the forensic record of a critical event, gone first. */
  peakSeverity?: Severity;
  /** v1.227.0 — the first reading at the worst level of this episode (worseReading), when that was not its opening one: a frozen copy, and its
   *  evaluation. The cleared record takes the level from it, and its words beside the opening ones (ClearedAlert.peakAs). */
  worst?: { alert: Alert; atMs: number };
  /** v0.38.0 — first eval tick at which this alert went absent, for the
   *  resolve-dwell gate on the sustained load-anomaly family. The tracked
   *  entry is held (not resolved) until it has been continuously absent for
   *  BASELINE_LOAD_RESOLVE_DWELL_MS, so a compressor briefly cycling off
   *  mid-anomaly doesn't emit a premature "Resolved:". Reset to undefined if
   *  the alert reappears before the dwell elapses. */
  clearedSince?: number;
  /** v1.220.2 — the first evaluation, of the run of them that is still going on, at which this alert was missing from the
   *  set while its source could be read: when it ENDED. Every family has it, with or without a resolve dwell. The entry
   *  itself can be retired much later (its "Resolved" waits for the quiet hours, a dwell, a send that failed), and the
   *  morning digest printed that later instant as "self-resolved HH:MM". Reset where `clearedSince` is. */
  absentSince?: number;
  /** v0.76.0 — true while this alert is sitting in the in-memory quiet-hours
   *  digest queue but has NOT yet been dispatched/persisted. Lets the rising-edge
   *  gate avoid re-queueing it every tick, while deliberately NOT being persisted:
   *  a restart before the 08:00 digest leaves persistedNotified WITHOUT this id,
   *  so the alert is re-evaluated and re-queued rather than silently dropped (the
   *  in-memory quietQueue does not survive a restart). Cleared once the alert is
   *  actually dispatched or the digest sends. */
  queued?: boolean;
  /** v1.187.1 — the alert annunciated (annunciate !== false) on at least one tick of this episode
   *  (clearedRetention). */
  annunciated?: boolean;
  /** v0.80.0 — true only when a fire push for this alert was ACTUALLY delivered
   *  (dispatch succeeded, digest sent, or rehydrated from a persisted notify-state
   *  record — i.e. a real prior push). Distinct from `notified`, which boot-seeding
   *  sets true for alerts merely PRESENT at startup to suppress re-pushing them.
   *  The "Resolved:" push gates on THIS flag, so a fire that was never delivered
   *  (boot-seeded, or its send failed) can never emit a phantom all-clear — the
   *  68.9h log review found a spurious "Resolved: EcoFlow Cloud session stale"
   *  push after every daily reboot from exactly that boot-seeded path. */
  pushSent?: boolean;
  /** v1.208.0 — an alert pushed at any hour (Alert.pushInQuietHours) whose send FAILED: how many sends have failed in a
   *  row, and the earliest instant of the next try (pushRetryDelayMs). Cleared by a send that does not fail. */
  failedSends?: number;
  retryAtMs?: number;
  /** v1.223.0 — a push of this episode failed and none has arrived since. The quiet hours clear the count above (from there it is a
   *  hold for the digest and not tried), and with it went the word that the phone had been owed it: an alert of 22:40 whose tries all
   *  failed and that ended at 01:00 was listed as any alert of the night. */
  pushMissed?: true;
  /** v1.220.2 — the severity of the send that failed last: a rise above it is tried at once, and starts the waits again. */
  failedSeverity?: Severity;
  /** v1.220.3 — the hold put back at the start is one that v1.220.2 would not have put back (the restart record's `fromOne`
   *  list, pushPendingFromOne): v1.220.2 pushed that alert after the start as a new one, or as a new rise, so the first try
   *  of this process that fails is the hold's first (noteFailedTry). Any other hold put back is one v1.220.2 put back as
   *  well, and keeps the count it has there: that try is its second. */
  restoredFromOne?: boolean;
  /** v1.219.0 — a panel-slot battery temperature id (panelSlotTemp.ts) that left the set on its producer's record, and
   *  whose resolve has not gone out (held for the quiet hours, or its send failed): when. The same id standing again is a
   *  NEW alarm. Told by the order of the evaluations, never by comparing times: the host clock can be set back. */
  endedOnRecordMs?: number;
  /** v1.225.0 — since it left the list, an energy-source error's panel has not answered all along without its slot's code
   *  (it went dark, or the slot was read): its unread time is counted afresh. */
  unreadBroken?: boolean;
  /** v1.220.2 — an energy-source error whose slot the answering panel has left unread (srcErrUnread): since when, without
   *  a break. Cleared when the alert stands again, the slot reads a fault or a clear, or the panel goes dark. */
  unreadSince?: number;
  /** v1.220.3 — the process before this one left it on file as muted and never announced (restart record: 3), and this
   *  start did not take it as announced. Set until it has stood without a mute on an evaluation on which its Core's roster
   *  mute is settled (the roster guard, at the rising edge); filed 3 again meanwhile (pushPendingState). */
  mutedBefore?: boolean;
}

/** v1.208.0 — a push that failed, for an alert that is pushed at any hour: the wait before the next try. 20 s after the
 *  first failure (one evaluation), doubling to 10 minutes. Trying at every evaluation cost a WARN line and a file write
 *  every 20 s for as long as the channel was down (4,320 a day), and each try against a hung Home Assistant held the
 *  evaluation for its timeout. PURE. */
export const PUSH_RETRY_FIRST_MS = 20_000;
export const PUSH_RETRY_MAX_MS = 10 * 60_000;
/** v1.220.2 — the longest wait before the next try of a CRITICAL alert: the waits above would leave its push up to ten
 *  minutes behind the return of the channel. Until v1.220.3 a try was made at the first evaluation at or after its wait,
 *  so two tries were this far apart or one evaluation more (PUSH_RETRY_EARLY_MS, below). */
export const PUSH_RETRY_CRITICAL_MAX_MS = 60_000;
/** v1.220.3 — a try is DUE this long before its wait is over: half the time between two evaluations. Evaluations are
 *  EVAL_INTERVAL_MS apart give or take the milliseconds their inputs take to arrive, so a wait of a whole number of
 *  intervals was over at the evaluation it names or a few milliseconds after it, and the try then came one evaluation
 *  late: the first retry after 20 s or 40 s, a critical's tries 60 s or 80 s apart. Due half an interval early, each try
 *  is made at the evaluation its wait names. An alert is tried at most once in an evaluation, whatever this is. */
export const PUSH_RETRY_EARLY_MS = Number.isFinite(EVAL_INTERVAL_MS) && EVAL_INTERVAL_MS > 0 ? EVAL_INTERVAL_MS / 2 : 0;
/** v1.220.3 — the same for an END whose send failed ("Resolved", "Ended", the hold-deadline notice: endRetry and
 *  deadlineNoticeRetry in startAlertMonitor). Their waits were tested at-or-after, so the try its WARN line promises
 *  "after 20 s" came after 20 s or 40 s, and every later one an evaluation late as often. Never as much as the shortest
 *  wait: an end tried in this evaluation must still be waiting in it (the owed loop of the same evaluation would send it
 *  a second time). */
export const END_RETRY_EARLY_MS = Math.min(PUSH_RETRY_EARLY_MS, PUSH_RETRY_FIRST_MS / 2);
export function pushRetryDelayMs(failedSends: number): number {
  return Math.min(PUSH_RETRY_MAX_MS, PUSH_RETRY_FIRST_MS * 2 ** Math.max(0, Math.min(30, failedSends - 1)));
}
/** v1.220.3 — the rest of the bookkeeping of a try that FAILED, once its wait (retryAtMs) is set: the next try is due
 *  PUSH_RETRY_EARLY_MS before the wait is over.
 *  The level kept (failedSeverity) stays that of the LAST failed try, as on v1.220.2: an alert that goes back and forth
 *  between warning and critical "rises" at every return to critical, and is tried at each. That costs a try at every
 *  evaluation while the channel is down, and it is what pushes a returning critical at once. Kept at the most severe level
 *  that had failed, a returning critical waited: it was pushed 20 to 40 s later than on v1.220.2, or only as "[High]", and
 *  the one count, never started again, left a warning up to ten minutes behind the return of the channel. */
// `restored`: a hold put back at the start (failedSends 1, no failed level yet) that v1.220.2 would NOT have put back
// (TrackedAlert.restoredFromOne), at its first try in this process that fails. It is the first: the next is 20 s on.
// Two holds are of that kind: the failed rise of an announced alert, and a failed push whose alert stood below the push
// tier when the add-on stopped. v1.220.2 pushed both after the start as new (a new rise, a new alert), 20 s on after a
// failure; counted as the second, they waited 40 s.
// A hold that v1.220.2 put back as well (never announced, at the push tier at the stop) keeps the count it has there,
// where the try of the start is its second (40 s, then 80 s; a critical a minute apart). Counted as the first, its later
// tries fell 20 s, 60 s and 120 s after the try of the start where v1.220.2 made them 40 s, 100 s and 160 s after it: a
// channel back between two of them delivered a critical 20 s later than v1.220.2, or only as "[High]".
function noteFailedTry(t: TrackedAlert, restored: boolean, nowMs: number): void {
  if (restored) { t.failedSends = 1; t.retryAtMs = nowMs + pushRetryDelayMs(1); }
  if (t.retryAtMs != null) t.retryAtMs -= PUSH_RETRY_EARLY_MS;
}

/** A historical record of an alert that was raised and later cleared. */
export interface ClearedAlert {
  /**
   * v1.123.0 — the alert AS IT WAS AT `raisedAt`.
   *
   * THE DEFECT: `TrackedAlert.alert` is refreshed on every evaluation tick so the
   * live view shows current values, and the retirement path reused that same
   * mutable reference for the PERMANENT record. Every historical row therefore
   * paired the LAST tick's body with the FIRST tick's timestamp. Live example
   * from the ledger: raisedAt 09-02 22:56:56, detail "Backup pool 49% is at or
   * under the 50% reserve floor" — but the pool was ~28% at 22:56:56 (the same
   * tick that logged the 30% SoC crossing); 49% is where it ended up six hours
   * later. It reads as a physically impossible 19-point jump in one poll, and it
   * cost this audit a wrong intermediate conclusion.
   *
   * This ledger is the forensic record — it is what /api/warranty-export draws on
   * for the pending EcoFlow RMA — so the opening state is the one that must be
   * attributable to the opening timestamp. v1.14.0 recognised exactly this hazard
   * for `severity` and repaired that one field; the title/detail/facts body was
   * left on the last tick.
   */
  alert: Alert;
  /** v1.123.0 — the alert as it was at `clearedAt`, when that differs from the
   *  opening body. Nothing is lost; it is simply no longer mislabelled. */
  closedAs?: Pick<Alert, 'title' | 'detail' | 'severity'>;
  /**
   * ★★★ v1.227.0 — the reading that brought the episode to `alert.severity`, the worst level it reached, when it was not the opening one: its
   * words, and when it came. The body above belongs to `raisedAt`, its level to this reading, and nothing said so: a night whose first
   * reading was "Backup filling to arbitrage reserve … the grid is importing" and whose pool alarm turned critical five hours on, on a cloud
   * that repeated one answer, was on record as a critical of 23:00 in the words of a charge that was going well.
   */
  peakAs?: { title: string; detail: string; atMs: number };
  raisedAt: number;
  clearedAt: number;
  durationMs: number;
  /** v1.187.1 — whether the episode's push reached the phone (`pushSent` at the clear). Absent on
   *  records written before v1.187.1: unknown, and treated as possibly pushed. */
  pushed?: boolean;
  /** v1.187.1 — the episode never annunciated (never pushed, never spoken: on screen only) and its
   *  subject was muted by the ROSTER — a bench spare or an off-panel Core — when it cleared
   *  (clearedRetention). Such rows leave a full ledger early (pruneOldestNonSignificant). */
  rosterMuted?: true;
}

/**
 * v1.187.1 — how long a roster-muted row (ClearedAlert.rosterMuted) keeps its place in a full
 * ledger before it leaves ahead of annunciated history: the bench-spare record of the last month
 * stays whole — where a pack that is going bad on a bench chassis builds its record before any
 * confirmation — and older ones no longer push out what actually alarmed.
 */
export const CLEARED_ROSTER_MUTED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * v1.187.3 — info families whose cleared rows keep the WARNING tier in a full ledger
 * (pruneOldestNonSignificant). `ems-volt-` was a warning until v1.187.3 and is now an info notice
 * (the EMS band is relative, not a limit). Its rows are the record of the band episodes, and
 * warranty evidence for a Core while it carried a defective pack (warrantyEvidence). As info they
 * would be the first rows out of a ledger at its cap, where the info tier is nearly empty, so each
 * would leave on the next clear. About one episode a day: no pressure on the ledger.
 */
export const CLEARED_INFO_KEPT_AS_WARNING_PREFIXES: readonly string[] = ['ems-volt-'];

/**
 * v1.187.1 — WARRANTY EVIDENCE in the cleared ledger: the rows /api/warranty-export would put in
 * a claim for a confirmed-defective pack. For every `pack-defective-<core>-<pk>` row, the rows of
 * that Core (id or sourceSn, as the export matches them) whose episode overlaps the pack-defective
 * episode — the record that stood while the Core carried the pack, muted or not — and every row
 * carrying that pack's serial (sourcePackSn, the export's ?packSn= filter), wherever it lived.
 * The pack-defective rows are their own evidence. PURE; returns a predicate over the rows.
 */
export function warrantyEvidence(logArr: readonly ClearedAlert[]): (e: ClearedAlert) => boolean {
  const windows: Array<{ coreSn: string; raisedAt: number; clearedAt: number }> = [];
  const packSns = new Set<string>();
  // v1.187.1 (log review) — a row whose id is not a string (a hand-edited or corrupt file) is no
  // one's evidence; read as '' it cannot throw into the alert tick (loadClearedLog drops such rows).
  const idOf = (e: ClearedAlert): string => (typeof e.alert?.id === 'string' ? e.alert.id : '');
  for (const e of logArr) {
    const id = idOf(e);
    if (!id.startsWith('pack-defective-')) continue;
    const rest = id.slice('pack-defective-'.length);
    windows.push({ coreSn: rest.slice(0, rest.lastIndexOf('-')), raisedAt: e.raisedAt, clearedAt: e.clearedAt });
    if (e.alert.sourcePackSn) packSns.add(e.alert.sourcePackSn);
  }
  return (e) => {
    if (e.alert?.sourcePackSn != null && packSns.has(e.alert.sourcePackSn)) return true;
    const id = idOf(e);
    return windows.some((w) => (id.includes(w.coreSn) || e.alert?.sourceSn === w.coreSn)
      && e.raisedAt <= w.clearedAt && e.clearedAt >= w.raisedAt);
  };
}

/**
 * v1.187.10 — the share of a cleared ledger kept for its newest INFO rows: one row in this many
 * (100 of the 1500-row default cap, scaling with CLEARED_LOG_MAX). Beyond it the oldest info row
 * leaves first, as before; inside it info rows leave after every warning and before any critical
 * (pruneOldestNonSignificant). At the cap with no info row left, each info clear used to be the
 * row it evicted. About 7 % of the warnings' reach.
 */
export const CLEARED_INFO_RESERVE_DIVISOR = 15;

/** v1.12.0 (review F19) — evict ONE entry from a newest-first cleared-alert log.
 *
 *  v1.14.0 (review of F19) — TIERED eviction. The v1.12.0 version only protected
 *  against INFO churn: once the log was majority warning-severity noise (the
 *  chronic families auto-tune demotes are emitted at SOURCE severity 'warning',
 *  which is what the cleared record carries), it fell through to plain FIFO and
 *  the oldest genuine critical was amputated anyway. Order now: oldest info →
 *  oldest noise-flagged warning (via the optional `isNoise` predicate, wired to
 *  the auto-tune family flags) → oldest warning → oldest overall. A CRITICAL can
 *  only be evicted when the entire log is criticals. Mutates in place; pure +
 *  exported for tests.
 *
 *  v1.187.1 — the ledger sat at its cap (1500 rows, 82 days) dropping 82-day-old rows that had
 *  pushed while recent on-screen-only bench-spare rows stayed; and since v1.186.0 learns the
 *  auto-tune flags from annunciating alerts only, the noise tier was one family (peer-voldiff),
 *  so its PUSHED episodes went first. The pack-defective rows for a warranty pack were 738
 *  warnings from the front of the queue. Order now, among warnings, after info:
 *   1. a roster-muted row (never annunciated; a bench spare or off-panel Core) older than
 *      CLEARED_ROSTER_MUTED_KEEP_MS — not one that is warranty evidence;
 *   2. a noise-flagged row recorded as NOT pushed, then 3. any noise-flagged row — neither one
 *      that is warranty evidence;
 *   4. the oldest warning that is not never-muted (isNeverMutedAlert: pack-defective, cell-ovp,
 *      shp2-multi-panel, critical Thermal);
 *   5. (review) the oldest warning that is not pack-defective, so a pack-defective row leaves after
 *      every other warning, the other never-muted ones included;
 *   6. the oldest warning.
 *  A row muted by a CONDITION (balancing, top of charge) stays in the plain FIFO tier: it is the
 *  record that shows afterwards whether a mute hid a real fault. Rows written before v1.187.1
 *  carry neither flag and stay there too. `nowMs` dates tier 1.
 *
 *  v1.187.10 (log review) — two orders were wrong for a forensic record at the cap. (a) With no
 *  info row left, the oldest info row was the one just added: every info clear left on arrival,
 *  so an 85-day ledger held 0 info rows (v1.187.3 had patched this for `ems-volt-` alone). The
 *  newest info rows now keep up to one row in CLEARED_INFO_RESERVE_DIVISOR of the ledger (100 of
 *  1500); an info row leaves first only beyond that, and the reserved ones leave after every
 *  warning, still before any critical. (b) Tier 3 took a PUSHED noise row (one that reached the
 *  phone) on its own arrival, ahead of 85-day-old rows whose push is unknown: a row recorded as
 *  pushed now never leaves in the noise tiers — it ages out with the ordinary warnings. Tier 4 is
 *  split so that move cannot cost warranty evidence: 4a. the oldest ordinary warning that is not
 *  warranty evidence (pushed noise included), then 4b. the oldest ordinary warning. */
export function pruneOldestNonSignificant(
  logArr: ClearedAlert[],
  isNoise?: (e: ClearedAlert) => boolean,
  nowMs: number = Date.now(),
): void {
  // v1.187.3 — a CLEARED_INFO_KEPT_AS_WARNING_PREFIXES row is evicted as the warning it was.
  const sev = (i: number) => {
    const e = logArr[i];
    const s = e.alert?.severity ?? 'info';
    const id = e.alert?.id;
    return s === 'info' && typeof id === 'string' && CLEARED_INFO_KEPT_AS_WARNING_PREFIXES.some((p) => id.startsWith(p)) ? 'warning' : s;
  };
  const evictOldest = (pick: (e: ClearedAlert, i: number) => boolean): boolean => {
    for (let i = logArr.length - 1; i >= 0; i--) {
      if (pick(logArr[i], i)) { logArr.splice(i, 1); return true; }
    }
    return false;
  };
  // v1.187.10 — the newest info rows keep their reserve (CLEARED_INFO_RESERVE_DIVISOR).
  let infoRows = 0;
  for (let i = 0; i < logArr.length; i++) if (sev(i) === 'info') infoRows++;
  if (infoRows > Math.floor(logArr.length / CLEARED_INFO_RESERVE_DIVISOR) && evictOldest((_e, i) => sev(i) === 'info')) return;
  const evidence = warrantyEvidence(logArr);
  if (evictOldest((e, i) => sev(i) === 'warning' && e.rosterMuted === true
    && nowMs - e.clearedAt > CLEARED_ROSTER_MUTED_KEEP_MS && !evidence(e))) return;
  if (isNoise) {
    if (evictOldest((e, i) => sev(i) === 'warning' && isNoise(e) && e.pushed === false && !evidence(e))) return;
    if (evictOldest((e, i) => sev(i) === 'warning' && isNoise(e) && e.pushed !== true && !evidence(e))) return; // v1.187.10
  }
  // v1.187.1 (log review) — a row with no string id is not never-muted (isNeverMutedAlert reads the
  // id and would throw on it, every tick at the cap): it leaves with the ordinary warnings.
  const ordinary = (e: ClearedAlert): boolean => typeof e.alert?.id !== 'string' || !isNeverMutedAlert(e.alert);
  // v1.187.10 (review) — a pushed noise row no longer leaves in the noise tiers, so it reaches this
  // tier: every ordinary warning that is not warranty evidence leaves before one that is.
  if (evictOldest((e, i) => sev(i) === 'warning' && ordinary(e) && !evidence(e))) return;
  if (evictOldest((e, i) => sev(i) === 'warning' && ordinary(e))) return;
  if (evictOldest((e, i) => sev(i) === 'warning' && !String(e.alert?.id ?? '').startsWith('pack-defective-'))) return;
  if (evictOldest((_e, i) => sev(i) === 'warning')) return;
  // v1.187.10 — the reserved info rows, before any critical.
  if (evictOldest((_e, i) => sev(i) === 'info')) return;
  logArr.pop();
}

/**
 * v1.187.10 — the rehydrate line's note for a ledger at its cap: what it holds, and what each new
 * clear evicts. "older records are being dropped" was true only when an ordinary warning arrived;
 * an arriving info row (none left to evict) or unpushed noise row was itself the row dropped. The
 * tier order is pruneOldestNonSignificant's. PURE; exported for tests.
 */
export function clearedLedgerCapNote(logArr: readonly ClearedAlert[], cap: number, nowMs: number): string {
  let warn = 0;
  let crit = 0;
  let info = 0;
  let oldestWarnMs: number | null = null;
  for (const e of logArr) {
    const sv = e.alert?.severity;
    if (sv === 'critical') crit++;
    else if (sv === 'warning') {
      warn++;
      if (Number.isFinite(e.clearedAt) && (oldestWarnMs == null || e.clearedAt < oldestWarnMs)) oldestWarnMs = e.clearedAt;
    } else info++;
  }
  const age = oldestWarnMs != null ? ` (oldest ${Math.round((nowMs - oldestWarnMs) / 86_400_000)}d)` : '';
  const reserve = Math.floor((cap + 1) / CLEARED_INFO_RESERVE_DIVISOR);
  return ` [AT CAP ${cap} — ${warn} warning${age}, ${crit} critical, ${info} info; each new clear evicts one row: info beyond the newest ${reserve} first, then old roster-muted and noise warnings not recorded as pushed, then the oldest warning; criticals last]`;
}

/**
 * v1.187.1 — the retention facts stamped on a cleared row (ClearedAlert.pushed / rosterMuted): did
 * its push go out, and was it on screen only because the roster mutes its subject (`mutedSns`,
 * the tick's bench-spare + off-panel list, as applyRosterMute reads it). `annunciated` is whether
 * the alert annunciated on ANY tick of the episode. PURE; exported for tests.
 */
export function clearedRetention(
  t: { alert: Pick<Alert, 'id'>; pushSent?: boolean; annunciated?: boolean },
  mutedSns: readonly string[],
): { pushed: boolean; rosterMuted?: true } {
  const pushed = t.pushSent === true;
  const rosterMuted = !pushed && t.annunciated !== true && mutedSns.some((sn) => t.alert.id.includes(sn));
  return rosterMuted ? { pushed, rosterMuted: true } : { pushed };
}

/**
 * Cumulative rise/duration stats for an alert FAMILY, used by auto-downgrade.
 *
 * v0.9.59 — keyed by `familyOf(alertId)` rather than full alertId. A
 * condition that spreads across packs (e.g. "pack-hot" on packs 1/2/3)
 * now aggregates into one rollup, so the rise-count thresholds (chronic
 * noise: ≥10 rises) can actually fire instead of being spread across
 * multiple keys that each individually never hit 10. `alertId` on the
 * stats object retains an EXEMPLAR id from the most-recently-seen alert
 * — useful for the UI/API but no longer a primary key.
 */
/**
 * v1.131.0 — the family's descriptive tuple, assembled in ONE place.
 *
 * alertId/title/severity/category describe a single alert and are only coherent
 * if they are written together from a single alert. The sidecar upsert used to
 * spell three of them out at the call site, which is how the fourth came to be
 * missing for the sidecar's whole existence. Assembling here means a field can
 * only be dropped by editing this function, where the invariant is stated.
 *
 * Pure + exported for testing.
 */
export function familyMetaFor(
  alert: Pick<Alert, 'id' | 'title' | 'severity' | 'category'>,
): FamilyMeta {
  return { title: alert.title, severity: alert.severity, category: alert.category, alertId: alert.id };
}

/**
 * v1.131.0 — pick the replay-seed exemplar for a family, keeping the id and the
 * title describing the SAME alert.
 *
 * On the live path all four descriptive fields (alertId/title/severity/category)
 * are written together from one Alert, so they are coherent by construction.
 * Replay had no such guarantee: the title came from the sidecar (the family's
 * most recent member) while the alertId came from the first event in the JSONL
 * (whatever fired earliest in the window, frequently a different device).
 * `/api/alert-telemetry` then published Core 3's title beside Core 1's id.
 *
 * `pinned: true` means the id is the sidecar's and must not be overwritten by
 * later events — it is the id that belongs to the sidecar title. `pinned: false`
 * means we are falling back to event data (a pre-v1.131.0 sidecar, or a family
 * the sidecar has never seen), and the caller advances it to the LAST event so
 * the exemplar is at least the family's most recent member, as documented.
 *
 * Pure + exported for testing.
 */
export function replaySeedExemplar(
  meta: { title?: string; alertId?: string } | undefined,
  eventAlertId: string,
  familyKey: string,
): { alertId: string; title: string; pinned: boolean } {
  if (meta?.alertId) return { alertId: meta.alertId, title: meta.title ?? familyKey, pinned: true };
  return { alertId: eventAlertId, title: meta?.title ?? familyKey, pinned: false };
}

export interface AlertActionStats {
  /** v0.9.59 — primary key. e.g. `pack-hot`, `cell-imbalance`, `mppt-hot`. */
  familyKey: string;
  /** Exemplar alertId from the most recent member of the family (back-compat field). */
  alertId: string;
  title: string;
  severity: Severity;
  category: Alert['category'];
  riseCount: number;
  medianDurationMs: number;
  longestDurationMs: number;
  shortClearsCount: number;          // resolved within 10 min — likely auto-resolve / transient
  downgradedSilenced: boolean;       // info-tier silencing (v0.7.5: rises ≥5 + short-clear ≥70%)
  /** v0.9.3 — warning→info demotion (warning rises a lot AND mostly short-clears). */
  warningDemotedToInfo: boolean;
  /** v0.9.3 — chronic-noise silencing (alert rises a lot AND user almost never clears it). */
  chronicNoiseSilenced: boolean;
  /** v0.9.3 — count of "longActive" clears: the alert stayed alive past CHRONIC_NOISE_LONG_MS (4h) before clearing, i.e. the user effectively let it persist. Drives the chronic-noise rule. (v0.13.2 — every clear is now counted in telemetry regardless of the debounce window; sub-debounce flaps land in shortClearsCount, not here.) */
  neverClearedCount: number;
  lastSeenAt: number | null;
}

/**
 * Auto-silencing rules for a family rollup, applied after its counters change.
 * Pure + exported so the boot-time replay pass and the live-event path share
 * one implementation (a panel restart must not reset silencing the persisted
 * log says should still hold) — and so the rules are unit-testable in isolation.
 * Mutates the three boolean flags on `t` in place. Critical severity is never
 * silenced or demoted: it must always push.
 */
/** v0.80.0 — ENERGY-STATE families are exempt from every auto-tune rule. The
 *  silencing/demotion rules infer "sensor noise" from fast self-clears — but for
 *  these families a fast clear IS a genuine recovery (charging resumed, load
 *  dropped), not jitter, so the rules' premise doesn't hold. The 68.9h log review
 *  caught the real cost: a genuine backup-pool-at-17% event pushed as "[Low] …
 *  (severity warning→info via auto-tune)" because boundary flapping at the 20%
 *  band had accumulated enough short-clears to demote the family. Exported for
 *  tests. Keyed by familyOf(alert.id). */
export const ENERGY_STATE_FAMILIES: ReadonlySet<string> = new Set([
  'backup-soc',        // SHP2 backup-pool SoC ladder (backup-soc-50/40/30/20/…)
  'shp2-below-reserve',
  'shp2-near-reserve',
  'soc-low',           // per-pack nearly-empty
  'forecast-runtime',  // projected runtime to reserve
  // v1.8.0 (review F2) — the connectivity families ARE the wedge signal (the one
  // thing you need pushed when the reserve chain goes blind), and their fast
  // clears are genuine recoveries (device came back), not sensor jitter — the
  // auto-tune premise doesn't hold. The 30-day review found the 'offline' family
  // latched on 06-04 by bench-spare churn, silently dropping 134 real home-Core/
  // SHP2 offline warnings (incl. a 07-10 event where all four home devices went
  // dark within 15 min). Spares now roll up separately ('offline-spare' /
  // 'stale-spare' — NOT listed here, so spare churn can still be auto-tuned).
  'offline',
  'stale',
  // v1.120.0 — the THIRD connectivity family, omitted when v1.8.0 added the other
  // two. msg-rate-floor is the only detector that can see a device "barely
  // reporting while still appearing fresh" — the crawl that defeats BOTH the 180 s
  // staleness alarm and the 15-min gap detector, and the one the SHP2 (the alarm
  // chain's single-point-critical input) actually exhibits. Its live telemetry had
  // riseCount 207 with neverCleared 34/207 = 16.4% ≤ 20%, so churn Rule 4 latched
  // and warningDemotedToInfo went true: all 16 rate-collapse pushes in the 49 h
  // audit window arrived as "[Low] … No immediate action expected", for episodes
  // whose 30-day record includes one lasting 12.2 h.
  //
  // The omission was self-reinforcing: self-heal shortens episodes, which drives
  // neverCleared/rise DOWN, which keeps Rule 4 latched harder. Exactly the v1.8.0
  // rationale two comments up — "the connectivity families ARE the wedge signal …
  // their fast clears are genuine recoveries, not sensor jitter".
  'msg-rate-floor',
  'forecast-soc-dip',    // projected SoC dip — energy-state; was silenced same-day it last pushed
  'reserve-alarm-blind', // v1.8.0 F3 compensating alert — must never be eaten by its own monitor
  // v1.208.0 — a Core out of the panel's backup pool stands for as long as the Core is out (44.5 h on 2026-11-14):
  // the chronic-noise rule reads exactly that as noise and would silence the family after ten such episodes.
  'shp2-pool-out',
]);

/** v1.186.0 — one rule that fired, and what it does to a push. */
export interface SilencingRuleHit {
  rule: string;
  effect: 'silence' | 'demote';
}

/* v1.186.0 — returns the rules that fired, so a suppressed or demoted push can say WHICH
 * rule did it (the flags alone cannot: Rule 4 sets the same flag as Rule 1 or Rule 2).
 * Existing callers ignore the return value; the flag mutation is unchanged. */
export function applySilencingRules(t: AlertActionStats): SilencingRuleHit[] {
  const hits: SilencingRuleHit[] = [];
  // v1.8.0 (review F2) — RE-DERIVE the flags from the current counters + the
  // family's CURRENT exemplar severity on every evaluation, instead of one-way
  // latching. The old set-once flags were severity-blind: once 'offline' latched
  // downgradedSilenced from info-tier bench-spare churn, a later WARNING (or
  // critical) member of the family hit the dispatch gate and was dropped without
  // its own severity ever being consulted. Re-deriving means (a) a family whose
  // live severity re-classifies (info→warning) sheds an info-tier latch, (b) a
  // family newly added to ENERGY_STATE_FAMILIES sheds any stale latch on the
  // next evaluation, and (c) the natural decay of the 30-day telemetry replay
  // window can actually clear a latch after the noise stops — none of which the
  // sticky flags allowed. The rules below are pure functions of the counters, so
  // re-deriving never weakens a latch whose conditions still hold.
  t.downgradedSilenced = false;
  t.warningDemotedToInfo = false;
  t.chronicNoiseSilenced = false;
  // v0.80.0 — energy-state families always annunciate at their true severity.
  if (ENERGY_STATE_FAMILIES.has(t.familyKey)) return hits;
  const DOWNGRADE_MIN_RISES = 5;                  // need ≥ 5 rises before info-tier silencing
  const DOWNGRADE_SHORT_FRAC = 0.7;               // ≥ 70% of rises clear within SHORT_CLEAR_MS
  // v0.9.3 — extended self-tuning rules
  const DEMOTE_WARN_MIN_RISES = 10;               // need ≥ 10 rises before demoting warning→info
  const DEMOTE_WARN_SHORT_FRAC = 0.8;             // ≥ 80% short-clear → demote (stricter than info silencing)
  const CHRONIC_NOISE_MIN_RISES = 10;             // need ≥ 10 rises before chronic-noise silencing
  const CHRONIC_NOISE_NEVER_CLEAR_FRAC = 0.5;     // ≥ 50% of rises stayed alive past CHRONIC_NOISE_LONG_MS without user clearing
  // v0.30.0 — pure high-volume rate guard (Rule 4). The band rules (1/2) key on
  // the *cumulative* short-clear fraction, which a handful of early slow clears
  // can drag below the 0.70/0.80 cutoff even when every recent clear is fast —
  // so a family that churn-notifies on every transient rise slips through. The
  // 7-day log showed two warning families doing exactly this: vdiff-warn
  // (short-frac 0.68, 3-min median) and dpu-pvh-err (0.63, 1.3-min median) sit
  // 0.12–0.17 below DEMOTE_WARN_SHORT_FRAC yet pushed on every rise. Demote/
  // silence regardless of clear-band when a family is unambiguously high-volume
  // AND low-persistence (it clears on its own, so it's churn, not a standing
  // condition). The 150-rise floor keeps genuinely infrequent warnings the
  // operator acts on (e.g. soc-low) well clear of the gate.
  const HI_VOLUME_MIN_RISES = 150;                // ~>100/week of replay-window rises = churn
  const HI_VOLUME_MAX_NEVER_CLEAR_FRAC = 0.2;     // ≤ 20% long-active ⇒ transient, not a standing condition

  // Rule 1 (v0.7.5): info-severity alerts that recur a lot and always clear fast → silence
  if (
    t.severity === 'info' &&
    t.riseCount >= DOWNGRADE_MIN_RISES &&
    t.shortClearsCount / t.riseCount >= DOWNGRADE_SHORT_FRAC
  ) {
    t.downgradedSilenced = true;
    hits.push({ rule: 'Rule 1 (info churn)', effect: 'silence' });
  }
  // Rule 2 (v0.9.3): warning-severity alerts that mostly short-clear → demote to info
  // (still surface in the UI; just stop firing notifications at warning priority).
  if (
    t.severity === 'warning' &&
    t.riseCount >= DEMOTE_WARN_MIN_RISES &&
    t.shortClearsCount / t.riseCount >= DEMOTE_WARN_SHORT_FRAC
  ) {
    t.warningDemotedToInfo = true;
    hits.push({ rule: 'Rule 2 (warning short-clears)', effect: 'demote' });
  }
  // Rule 3 (v0.9.3): chronic-noise — alert persists a long time but the user
  // never actually acts on it. The condition exists but the user has accepted
  // it (e.g. a freezer with weird draw that they know about). Stop notifying
  // since they're not going to do anything; alert still shows. Applies to any
  // severity below critical (critical always notifies).
  if (
    t.severity !== 'critical' &&
    t.riseCount >= CHRONIC_NOISE_MIN_RISES &&
    t.neverClearedCount / t.riseCount >= CHRONIC_NOISE_NEVER_CLEAR_FRAC
  ) {
    t.chronicNoiseSilenced = true;
    hits.push({ rule: 'Rule 3 (chronic noise)', effect: 'silence' });
  }
  // Rule 4 (v0.30.0): high-volume churn that the band rules miss. A family
  // firing very often whose alerts almost always self-clear is transient noise
  // regardless of the exact short-clear fraction. Warning → demote to info
  // (warningDemotedToInfo → info priority, still on-screen); info → silence
  // (downgradedSilenced → skip dispatch, still on-screen). Critical never gated.
  if (
    t.severity !== 'critical' &&
    t.riseCount >= HI_VOLUME_MIN_RISES &&
    t.neverClearedCount / t.riseCount <= HI_VOLUME_MAX_NEVER_CLEAR_FRAC
  ) {
    if (t.severity === 'warning') t.warningDemotedToInfo = true;
    else t.downgradedSilenced = true;
    hits.push({ rule: 'Rule 4 (high-volume churn)', effect: t.severity === 'warning' ? 'demote' : 'silence' });
  }
  return hits;
}

/** v1.186.0 — the rollup numbers a rule reads, for the log line that names it. */
export function autoTuneBasis(t: Pick<AlertActionStats, 'riseCount' | 'shortClearsCount' | 'neverClearedCount'>): string {
  const pct = (n: number) => (t.riseCount > 0 ? `${Math.round((100 * n) / t.riseCount)}%` : '—');
  return `${t.riseCount} rises, ${t.shortClearsCount} short-clears (${pct(t.shortClearsCount)}), ${t.neverClearedCount} long-active (${pct(t.neverClearedCount)})`;
}

/**
 * v1.186.0 — what the auto-tune does to ONE push, judged at the right severity.
 *
 * The family flags are derived at the family's exemplar severity — the last member that
 * rose or cleared. Dispatch used to read those flags for every member, so an INFO rise
 * (or an info bench-spare clear) set the family to info, Rule 1/Rule 4 then latched
 * `downgradedSilenced`, and a later WARNING member was dropped with no log line. On
 * 2026-09-23 a home Core's peer-voldiff opened at info (z 3.5), escalated to warning, and
 * was never pushed. The same gap v1.8.0 described for criticals, still open for warnings.
 *
 * The rules are re-run at the MORE severe of the alert's own severity and the exemplar's.
 * Rated at the exemplar's tier (the alert is no more severe) this is exactly the old
 * flag read. Rated higher it can only lift: every warning-tier rule needs at least the
 * evidence its info-tier counterpart needs (Rule 2 ⊂ Rule 1; Rules 3 and 4 do not read
 * the tier), so no push is ever suppressed or demoted that the old read let through.
 * Critical is never gated. Pure + exported for tests.
 *
 * v1.187.0 — A RESOLVE IS NEVER GATED HERE. The rules decide whether a RISE is worth a push;
 * whether a resolve is owed was already decided by shouldSendResolve (a real delivered push, at
 * the tier the operator saw), and the resolve is what dismisses that card — the HA drawer entry
 * and the same-tag phone notification. On 09-29 05:00:10 three LV-MPPT clears landed in one
 * tick: Core 1 and Core 2 were resolved, and retiring them took the family's long-active count
 * from 3/10 to 5/10, so Rule 3 latched mid-tick and dropped Core 5's owed resolve. Its pushed
 * "[Medium]" card was never dismissed, purely by iteration order. A family that latches after a
 * push must not strand the card that push left; rises stay gated exactly as before. The boot
 * orphan sweep, which sends its resolves directly, never consulted the rules.
 * v1.187.0 review — nor, now, does either path read `annunciate` (shouldSendResolve). One
 * difference remains, deliberately: a falling-edge resolve goes through dispatch, which honours
 * an ISA priority the operator has turned OFF in Alert Settings since the push (the resolve is
 * suppressed and logged, and that card stands); the orphan sweep sends from a notify-state record,
 * which carries no priority to consult. An explicit operator setting outranks the dismissal.
 */
export interface AutoTuneVerdict {
  action: 'pass' | 'suppress' | 'demote';
  /** The rule(s) behind a suppress/demote, e.g. "Rule 4 (high-volume churn)". */
  rule: string | null;
  /** The rollup counts that rule read (autoTuneBasis). */
  basis: string | null;
  /** The severity the rules were evaluated at. */
  ratedAt: Severity | null;
}
export function autoTuneDispatchVerdict(
  t: AlertActionStats | undefined,
  alert: Pick<Alert, 'severity'>,
  kind: 'new' | 'resolved',
): AutoTuneVerdict {
  const pass: AutoTuneVerdict = { action: 'pass', rule: null, basis: null, ratedAt: null };
  if (kind === 'resolved') return pass; // v1.187.0 — an owed resolve carries the card's dismissal
  if (!t || alert.severity === 'critical') return pass;
  const ratedAt = moreSevere(alert.severity, t.severity);
  const probe: AlertActionStats = { ...t, severity: ratedAt };
  const hits = applySilencingRules(probe);
  const silencing = hits.filter((h) => h.effect === 'silence');
  if (silencing.length > 0) {
    return { action: 'suppress', rule: silencing.map((h) => h.rule).join(' + '), basis: autoTuneBasis(probe), ratedAt };
  }
  // v0.9.3 — the warning→info demotion applies to a new fire only, never to a resolve.
  const demoting = hits.filter((h) => h.effect === 'demote');
  if (demoting.length > 0 && alert.severity === 'warning' && kind === 'new') {
    return { action: 'demote', rule: demoting.map((h) => h.rule).join(' + '), basis: autoTuneBasis(probe), ratedAt };
  }
  return pass;
}

/**
 * v1.186.0 — AUTO-TUNE SCOPE: only alerts that can push may feed the rollups that decide
 * whether a push is demoted or silenced.
 *
 * familyOf() stops at the serial, so every device's pack alerts share one rollup. A
 * non-annunciating alert — a bench spare, an off-panel Core, a home pack muted while it
 * balances, a blind alarm held for remediation — never pushes, yet its rises and clears
 * were counted beside the home Cores'. vdiff-warn held 265 rises in its 30-day window; the
 * home Cores' own records came to 66, far under Rule 4's 150-rise floor, so the bench
 * spare's volume alone demoted every home-Core cell-imbalance push to "[Low]" (09-23
 * 06:24:43 and 07:08:25). v1.8.0 fixed this class for offline/stale only, by renaming the
 * spares' ids; the pack-level families (vdiff-warn, peer-voldiff, peer-soh) never split.
 *
 * Decided per EPISODE, and recorded on the tracked entry as `rollupScope`:
 *   - 'rise'    — the alert annunciated as it rose in THIS process and its rise was
 *                 counted, so its clear is counted too (the pair stays balanced).
 *   - 'retrack' — it annunciated when re-tracked at boot. Its rise was counted by a
 *                 previous process under a scope nobody recorded, so its clear counts only
 *                 if it still annunciates on its last present tick. An off-panel Core is
 *                 demoted three ticks AFTER boot (OFF_PANEL_DEMOTE_TICKS), so its standing
 *                 alerts re-track as annunciating; without this they would land a clear in
 *                 the home family on every restart.
 *   - undefined — muted as it rose: neither its rise nor its clear is counted.
 * Pure + exported for tests.
 */
export type RollupScope = 'rise' | 'retrack';
export function autoTuneCounts(alert: Pick<Alert, 'annunciate'>): boolean {
  return alert.annunciate !== false;
}
export function autoTuneClearCounts(t: { rollupScope?: RollupScope; alert: Pick<Alert, 'annunciate'> }): boolean {
  if (t.rollupScope === 'rise') return true;
  return t.rollupScope === 'retrack' && t.alert.annunciate !== false;
}

/**
 * v1.186.0 — rebuild the family rollups from the persisted telemetry log.
 *
 * Moved out of the monitor closure (unchanged in what it counts) so the scope rule is
 * testable, plus ONE change: a line without `scope` is not replayed unless asked.
 *
 * WHY RESET RATHER THAN REBUILD. Those lines were written before v1.186.0, when every
 * alert fed the rollups. Rebuilding "from annunciating-only evidence" would need to know
 * which of them came from an alert that could push, and the log cannot say: it never
 * recorded `annunciate`; a home pack muted while it balances has the same id as the same
 * pack when it pushes; and the roster at the time of each event (which decides off-panel)
 * was never persisted. A classifier keyed on today's bench-spare list would miss every
 * off-panel Core and every muted home pack, and would re-import most of the pollution.
 * So those lines are simply not trusted, and every verdict is re-earned from scoped
 * events. The direction is the fail-loud one: the reset can only LIFT a demotion or a
 * silence (nothing is counted that was not counted before), and criticals were never
 * gated. A family that is genuinely noisy on the home Cores re-latches from its own
 * evidence — Rule 2 after 10 rises, Rule 4 after 150. Nothing on disk is rewritten: the
 * legacy lines age out of the 30-day window on their own.
 * Pure + exported for tests.
 */
export interface TelemetryReplay {
  rollups: Map<string, AlertActionStats>;
  replayed: number;
  /** Pre-v1.186.0 lines not replayed, and the families they belonged to. */
  legacySkipped: number;
  legacyFamilies: Set<string>;
  /** v1.187.0 — scoped lines of a TELEMETRY_FAMILY_BASIS family written under an earlier emitter rule. */
  rebasedSkipped: number;
  rebasedFamilies: Set<string>;
}
/**
 * v1.187.3 — the boot line for the families TELEMETRY_FAMILY_BASIS rebased: how many events were
 * not replayed, of which families, what their earlier rule counted that no longer annunciates
 * (TELEMETRY_BASIS_DROPPED, one phrase per basis), and the verdicts that lifted. Until v1.187.3
 * the reason was the MPPT one for every family. Pure + exported for tests.
 */
export function rebasedReplayLine(
  r: Pick<TelemetryReplay, 'rebasedSkipped' | 'rebasedFamilies'>,
  lifted: readonly string[],
): string {
  const families = [...r.rebasedFamilies].sort();
  const dropped = [...new Set(families.map((f) => TELEMETRY_BASIS_DROPPED[telemetryBasisFor(f) ?? ''] ?? 'episodes an earlier rule counted'))];
  return `alert-telemetry: ${r.rebasedSkipped} event(s) of ${families.join(', ')} counted under an earlier emitter rule not replayed — ` +
    `they include ${dropped.join(' and ')}, which no longer annunciate; ` +
    'auto-tune verdicts are re-earned from the current rule' +
    (lifted.length > 0 ? `. Lifted: ${lifted.join('; ')}` : '');
}
export function replayTelemetryEvents(
  events: readonly TelemetryEntry[],
  familyMeta: Record<string, FamilyMeta>,
  opts: { includeLegacy?: boolean } = {},
): TelemetryReplay {
  const rollups = new Map<string, AlertActionStats>();
  // Families whose exemplar id came from the sidecar — pinned, because it is
  // the id that matches the sidecar title. Everything else tracks the last event.
  const exemplarFromSidecar = new Set<string>();
  const legacyFamilies = new Set<string>();
  const rebasedFamilies = new Set<string>();
  let replayed = 0;
  let legacySkipped = 0;
  let rebasedSkipped = 0;
  for (const e of events) {
    // Defensive shape check — guards against schema drift.
    if (!e.familyKey || !e.alertId || !e.event) continue;
    if (e.scope !== TELEMETRY_SCOPE_ANNUNCIATING && opts.includeLegacy !== true) {
      legacySkipped++;
      legacyFamilies.add(e.familyKey);
      continue;
    }
    // v1.187.0 — a family whose emitter changed what annunciates replays only the events
    // counted under its current rule (alertTelemetry.TELEMETRY_FAMILY_BASIS).
    const basis = telemetryBasisFor(e.familyKey);
    if (basis != null && e.basis !== basis && opts.includeLegacy !== true) {
      rebasedSkipped++;
      rebasedFamilies.add(e.familyKey);
      continue;
    }
    let t = rollups.get(e.familyKey);
    if (!t) {
      // v0.31.0 — prefer the persisted sidecar metadata so the rollup boots
      // with the family's true title/severity/category; the old
      // familyKey/'info'/'Battery' placeholders are only the fallback for a
      // family the sidecar has never seen (e.g. first boot after upgrade).
      // Real severity here also keeps the post-replay batch silencing pass
      // from running against a wrong 'info' default.
      const meta = familyMeta[e.familyKey];
      const exemplar = replaySeedExemplar(meta, e.alertId, e.familyKey);
      if (exemplar.pinned) exemplarFromSidecar.add(e.familyKey);
      t = {
        familyKey: e.familyKey,
        alertId: exemplar.alertId,
        title: exemplar.title,
        severity: (meta?.severity as Severity) ?? 'info',
        category: (meta?.category as Alert['category']) ?? ('Battery' as Alert['category']),
        riseCount: 0, medianDurationMs: 0, longestDurationMs: 0, shortClearsCount: 0,
        downgradedSilenced: false, warningDemotedToInfo: false, chronicNoiseSilenced: false,
        neverClearedCount: 0, lastSeenAt: null,
      };
      rollups.set(e.familyKey, t);
    }
    switch (e.event) {
      case 'rise':
        t.riseCount++;
        break;
      case 'shortClear':
        t.shortClearsCount++;
        if (e.durationMs != null) {
          t.medianDurationMs = t.medianDurationMs === 0 ? e.durationMs : Math.round((t.medianDurationMs + e.durationMs) / 2);
          if (e.durationMs > t.longestDurationMs) t.longestDurationMs = e.durationMs;
        }
        break;
      case 'longActive':
        t.neverClearedCount++;
        if (e.durationMs != null) {
          t.medianDurationMs = t.medianDurationMs === 0 ? e.durationMs : Math.round((t.medianDurationMs + e.durationMs) / 2);
          if (e.durationMs > t.longestDurationMs) t.longestDurationMs = e.durationMs;
        }
        break;
    }
    if (!exemplarFromSidecar.has(e.familyKey)) t.alertId = e.alertId;
    t.lastSeenAt = e.ts;
    replayed++;
  }
  // Re-evaluate silencing on every family after replay finishes —
  // single pass is fine since each evaluate is O(1).
  for (const t of rollups.values()) applySilencingRules(t);
  return { rollups, replayed, legacySkipped, legacyFamilies, rebasedSkipped, rebasedFamilies };
}

/**
 * v1.186.0 — the families whose auto-tune verdict the scope reset LIFTS, described for the
 * boot log so the change is observable (vdiff-warn and peer-voldiff are expected there on
 * the first v1.186.0 boot). Pure + exported for tests.
 */
export function liftedAutoTuneVerdicts(
  before: ReadonlyMap<string, AlertActionStats>,
  after: ReadonlyMap<string, AlertActionStats>,
): string[] {
  const out: string[] = [];
  for (const [fam, b] of before) {
    const a = after.get(fam);
    const lifted = [
      b.warningDemotedToInfo && !a?.warningDemotedToInfo ? 'warning→info demotion' : null,
      b.downgradedSilenced && !a?.downgradedSilenced ? 'push silence' : null,
      b.chronicNoiseSilenced && !a?.chronicNoiseSilenced ? 'chronic-noise silence' : null,
    ].filter((x): x is string => x != null);
    if (lifted.length > 0) {
      out.push(`${fam} (${lifted.join(', ')}; was ${autoTuneBasis(b)}; scoped ${a ? autoTuneBasis(a) : 'no events yet'})`);
    }
  }
  return out.sort();
}

/* ─── v1.186.0 — ALARMS DO NOT WAIT ON THE ANALYTICS WORKER ─────────────────────
 * evaluateInner awaited report('forecast'), the NWS storm-prep fetch,
 * report('curtailmentAlerts') and report('baselineAlerts'/'forecastAlerts') IN SEQUENCE,
 * and only then ran computeAlerts and store.setAlerts. Each worker request may take 30 s
 * plus a 30 s retry (analyticsClient.ts), all on ONE worker that also serves dashboards
 * and a 22-report warm loop. At the 09-23 11:28 boot the curtailment request timed out and
 * the alert store stayed EMPTY for 63 s — offline, blind, reserve and thermal alarms
 * included — and the broadcast (which reads store.get().alerts) could not speak. A failed
 * report also read as "no alerts" ([] in the catch), so a tracked forecast-runtime alert
 * fell and pushed "Resolved:" on nothing but a worker hiccup.
 *
 * Now each worker-served input is a LastGoodFeed: every tick asks for a fresh value and
 * waits at most ALERT_FEED_BUDGET_MS for it (all feeds concurrently); a feed that misses
 * its budget or fails CARRIES its last good value forward, so its alerts are held, never
 * cleared. The request keeps running and lands for the next tick. A feed that has not
 * delivered since boot has no value: its alerts are UNKNOWN, and the paths that would read
 * absence as recovery (the onset prune, the boot orphan sweep) wait for it. */

/** v1.186.0 — how long one tick waits for the worker before carrying the last good value. */
export const ALERT_FEED_BUDGET_MS = envNum(process.env.ALERT_FEED_BUDGET_MS, 2_500, 0);

/**
 * v1.186.0 — the id families each worker/NWS feed emits (the inputs of workerDerived). While a
 * feed has not delivered since boot, an id in ITS families is unknown rather than absent: the
 * onset prune and the boot orphan sweep wait for that feed, and for nothing else. A live-snapshot
 * id (offline, vdiff, reserve, blind, …) is computed every tick, so its absence is evidence and
 * goes through the ordinary paths. Keyed by LastGoodFeed name; a test pins every id literal each
 * producer emits (analytics.ts) to its feed's families, so a new family cannot slip past.
 */
export const ALERT_FEED_ID_PREFIXES: Readonly<Record<string, readonly string[]>> = {
  forecast: ['forecast-soc-dip', 'forecast-low-solar', 'soiling-pv'],
  'storm-prep': ['storm-'],
  curtailmentAlerts: ['pv-curtailment-'],
  baselineAlerts: ['baseline-'],
  forecastAlerts: ['forecast-runtime-', 'forecast-soh-', 'forecast-imbalance-'],
};

/** v1.186.0 — the feed (LastGoodFeed name) whose families own `id`, or null for a live-snapshot id. */
export function alertFeedOwning(id: string): string | null {
  for (const [feed, prefixes] of Object.entries(ALERT_FEED_ID_PREFIXES)) {
    if (prefixes.some((p) => id.startsWith(p))) return feed;
  }
  return null;
}

/**
 * v1.186.3 — the feeds the analytics worker computes on its copy of the DEVICE map. storm-prep
 * is not one: stormPrepAlerts reads only the NWS feed, so its answer is evidence whether or not
 * the store has hydrated.
 */
export const DEVICE_MAP_ALERT_FEEDS: ReadonlySet<string> = new Set(['forecast', 'curtailmentAlerts', 'baselineAlerts', 'forecastAlerts']);

/**
 * v1.186.3 — the live-snapshot families computed from the EcoFlow DEVICE map: computeAlerts'
 * per-device block (offline … soc-low) and per-panel block (shp2 … backup-soc),
 * computeLearnedAlerts (peer), the on-peak grid-to-battery verdict (peak-grid-draw, from the
 * panel and Core flows) and the per-device message-rate floor.
 */
export const DEVICE_ALERT_ID_PREFIXES: readonly string[] = [
  'offline-', 'stale-', 'dpu-', 'mppt-', 'ems-volt-', 'soh-', 'vdiff-', 'pack-defective-', 'balancing-', 'temp-', 'soc-low-',
  'cell-ovp-', // v1.187.0 — the pack's highest cell voltage, from the same per-pack block
  'shp2-', 'circuit-overload-', 'reserve-alarm-blind', 'backup-soc-',
  'peer-', 'peak-grid-draw', 'msg-rate-floor-',
  // v1.187.0 — the idle-pool on-peak notice reads the house panel's projection.
  'peak-idle-pool',
];

/**
 * v1.186.3 — is `id` DERIVED FROM DEVICE DATA: a family in DEVICE_ALERT_ID_PREFIXES, or owned by
 * a DEVICE_MAP_ALERT_FEEDS feed? Only such an id is absent merely because the device list has
 * not landed, so only such an id gets the unhydrated-store treatment: the orphan hold, the onset
 * warm-up counted from hydration, and the boot re-track on its first appearance since boot.
 * Everything else is computed without the device list and behaves as before v1.186.3: storm-*
 * (NWS), the alarm-host self-alerts (host-*, tts-render-degraded, system-audible-*), the
 * recorder's gap alerts (system-outage-*), cloud-session-stale, grid-offgrid (the grid
 * resolver) and telemetry-blind (poll state).
 * A POSITIVE list, deliberately: an unlisted family falls back to the pre-v1.186.3 behaviour
 * (resolved or pushed on its own evidence), where a wrongly-held one would withhold a push.
 * test/bootHydrationEdges pins every id stem the live producers emit to one side.
 */
export function isDeviceDerivedAlertId(id: string): boolean {
  const feed = alertFeedOwning(id);
  if (feed != null) return DEVICE_MAP_ALERT_FEEDS.has(feed);
  return DEVICE_ALERT_ID_PREFIXES.some((p) => id.startsWith(p));
}

/**
 * v1.186.0 — how long the FIRST evaluation waits for a hydrated store (SnapshotStore
 * firstPollSettledAt: the device list landed and every listed-online device was asked for its
 * quota). startAlertMonitor runs 0.4-0.6 s before the first poll settles (all seven 09-23
 * boots), so an unconditional first pass saw no projections — or no device list at all — and
 * its boot seeding (firstRun), boot re-track and first publish all stood on that empty map:
 * standing alarms rose as phantom rises on tick 2, a "cloud session stale" was published from
 * a list still in flight, and the broadcast's first tick read a partial set. Past this bound
 * (a cloud outage at boot) the monitor evaluates on what exists, so the offline and
 * telemetry-blind alarms are never held back by the wait.
 */
export const BOOT_HYDRATION_MAX_MS = envNum(process.env.ALERT_BOOT_HYDRATION_MAX_MS, 30_000, 0);

/**
 * v1.186.0 — the latest the alarm-count sensors wait for a COMPLETE alert set (a pass on a
 * hydrated store with every feed delivered) before publishing what exists. A feed that never
 * delivers (a wedged worker, an NWS outage) must not leave the counts unknown for good.
 */
export const ALERT_COUNTS_READY_MAX_MS = 90_000;

/**
 * v1.187.3 (review) — CAN A GREEN BE TRUSTED FROM THE ALERT SET THIS PASS PUBLISHED?
 *
 * The broadcast's post-restart recovery (broadcast.isRestartRecovery) speaks an all-clear for a
 * green under a level the house heard before the restart. A green read from a set that is still
 * missing an alert for a boot-only reason is not one. Every condition must hold:
 *   • the store hydrated (SnapshotStore.firstPollSettledAt > 0): an empty device map reads green;
 *   • every worker/NWS feed's value IN THIS SET is a delivery computed on a hydrated store
 *     (AlertFeedRead.warm, read with the value). Not LastGoodFeed.warm() read later: that turns
 *     true when a fetch lands, and the fetch's alerts reach the set only at the next publish. An
 *     empty list is not settled: production has five feeds, and none is a wiring fault;
 *   • the live alarms were computed at least BOOT_RESET_ONSET_DEBOUNCE_MS after the first poll:
 *     the dpu-err / shp2-src-err (critical) and MPPT-error onset clocks restart at zero in every
 *     process, so a fault that stood before the restart is withheld for one window after it;
 *   • no in-memory onset clock is inside its debounce (alerts.debouncedOnsetsPending): a fault the
 *     device reports now that is withheld only because it has not stood its window — a quota that
 *     landed after the first poll, or a backup pool unknown for less than 15 min.
 * Pure + exported for tests; the monitor stamps alertSetSettledSince from it.
 */
export function alertSetTrusted(p: {
  firstPollSettledAt: number;
  feedsInSet: readonly boolean[];
  liveAtMs: number;
  pendingOnsets: readonly string[];
  bootDebounceMs?: number;
}): boolean {
  if (!(p.firstPollSettledAt > 0)) return false;
  if (p.feedsInSet.length === 0 || !p.feedsInSet.every((w) => w === true)) return false;
  if (p.liveAtMs - p.firstPollSettledAt < (p.bootDebounceMs ?? BOOT_RESET_ONSET_DEBOUNCE_MS)) return false;
  return p.pendingOnsets.length === 0;
}

export interface AlertFeedRead<T> {
  /** A private copy of the freshest value this feed has (null: never delivered). */
  value: T | null;
  /** A value landed since the previous read (this read's fetch or one still in flight then). */
  fresh: boolean;
  /** True on exactly one read: the first that returns a value computed on a hydrated store
   *  (v1.186.3 — a value whose fetch started before the store hydrated does not count). */
  firstDelivery: boolean;
  ageMs: number | null;
  /** Why the value is carried rather than fresh (budget or failure), else null. */
  error: string | null;
  /** v1.187.3 (review) — the feed was warm (LastGoodFeed.warm) when THIS read returned, so `value`
   *  is a delivery computed on a hydrated store. Read with the value, not later: warm() turns true
   *  the moment a fetch lands, and a fetch that lands after its read has returned (past the budget,
   *  while the pass waits on another feed) is not in the set that pass publishes. */
  warm: boolean;
}
export interface LastGoodFeed<T> {
  readonly name: string;
  /** Start (or join the in-flight) fetch and wait at most budgetMs. Never rejects. */
  read(start: () => Promise<T>, budgetMs: number): Promise<AlertFeedRead<T>>;
  /** A private copy of the last good value without waiting (null: never delivered). */
  peek(): T | null;
  /** Has this feed ever delivered a value computed on a hydrated store (v1.186.3)? */
  warm(): boolean;
  status(): { name: string; warm: boolean; ageMs: number | null; carrying: boolean; lastError: string | null; carryEpisodes: number };
}

/**
 * v1.187.0 — WHEN A CARRY IS WORTH A LOG LINE.
 *
 * The 09-28/29 log (41.9 h) held 1260 alert-feed lines out of 2011 — 630 carry/fresh pairs,
 * every one "(22 s old)" and "fresh again after 1 pass(es)". forecastAlerts, baselineAlerts,
 * curtailmentAlerts and forecast each take longer than ALERT_FEED_BUDGET_MS whenever the worker
 * recomputes them (every TTL), so the value is carried for exactly one tick and lands for the
 * next: the carry path is the normal path, and a line meant for transitions read as routine.
 * (LOG_LEVEL=debug is standing on this install, so demoting it to debug would save nothing.)
 *
 * A one-pass budget carry is therefore not logged. What still is:
 *   - a FAILED read, at once (an error is never routine);
 *   - a budget carry reaching its second consecutive pass (the worker missed a whole tick);
 *   - a carry reaching ALERT_FEED_STUCK_WARN_PASSES, as a WARNING, once per episode (a stuck
 *     worker: the carried alerts are that old and are not being recomputed);
 *   - "fresh again", only for an episode whose carry was logged.
 * The live state stays in /api/notify/status alertFeeds (`carrying`, `carryEpisodes`), so the
 * routine carries remain countable without a line each.
 */
export const ALERT_FEED_CARRY_LOG_PASSES = 2;
/** v1.187.0 — about five minutes at the 20 s tick; see ALERT_FEED_CARRY_LOG_PASSES. */
export const ALERT_FEED_STUCK_WARN_PASSES = 15;

/**
 * v1.186.0 — a worker-served alert input that never blocks the tick and never reads a
 * timeout as "nothing to report". Pure over its `start`/`now` inputs; exported for tests.
 *
 * - At most ONE request is in flight: a tick that finds the previous one still running
 *   joins it instead of queueing another behind a stalled worker.
 * - Every returned value is a structured clone. alertMonitor stamps `annunciate` on the
 *   alert objects it receives (spare / off-panel / blind hold); a carried value must come
 *   back unstamped, or a Core re-armed on the roster would stay muted.
 * - Logs only on transitions: cold, first value, carrying, fresh again. v1.187.0 — "carrying"
 *   means a carry worth reporting (ALERT_FEED_CARRY_LOG_PASSES), not every one-tick budget miss.
 * - v1.186.3 — `hydrated` says whether the store is hydrated. A value whose fetch STARTED
 *   before that is carried and returned like any other (it is what exists), but it is not the
 *   feed's first delivery and does not make the feed warm: after a boot past the hydration
 *   bound (a cloud outage, a slow first poll) the worker answers from an empty map, and that
 *   empty answer used to be taken as "these alarms are absent" — the onset prune then erased
 *   the pre-restart onsets and the standing alarms rose again as new.
 */
export function createLastGoodFeed<T>(
  name: string,
  log: (m: string) => void = () => {},
  now: () => number = Date.now,
  hydrated: () => boolean = () => true,
  /** v1.187.0 — the stuck-feed line (ALERT_FEED_STUCK_WARN_PASSES). */
  warn: (m: string) => void = log,
): LastGoodFeed<T> {
  let last: { value: T; atMs: number } | null = null;
  let inflight: Promise<boolean> | null = null;
  let landedSinceRead = false;
  let delivered = false;
  /** v1.186.3 — a value landed from a fetch started on a hydrated store. */
  let hydratedLanded = false;
  let unhydratedLogged = false;
  let carrying = false;
  let carriedPasses = 0;
  /** v1.187.0 — this carry episode has been logged / warned about; episodes since boot. */
  let carryLogged = false;
  let carryWarned = false;
  let carryEpisodes = 0;
  let coldLogged = false;
  let lastError: string | null = null;
  const clone = (v: T): T => {
    try { return structuredClone(v); } catch { return v; }
  };
  // `start` runs on a later microtask, so a synchronous throw (an uninitialised analytics
  // singleton) becomes a rejection and the slot is released only after the caller has
  // stored this very promise in it.
  const startFetch = (start: () => Promise<T>): Promise<boolean> => {
    const startedHydrated = hydrated(); // v1.186.3 — judged when the fetch starts
    const p: Promise<boolean> = Promise.resolve()
      .then(start)
      .then(
        (v) => {
          last = { value: v, atMs: now() };
          landedSinceRead = true;
          lastError = null;
          if (startedHydrated) hydratedLanded = true;
          return true;
        },
        (e: any) => {
          lastError = e?.message ?? String(e);
          return false;
        },
      )
      .finally(() => { if (inflight === p) inflight = null; });
    return p;
  };
  return {
    name,
    async read(start, budgetMs) {
      const mine = inflight ?? (inflight = startFetch(start));
      let timer: NodeJS.Timeout | undefined;
      const outcome = await Promise.race([
        mine.then((ok) => (ok ? 'landed' as const : 'failed' as const)),
        new Promise<'budget'>((res) => {
          timer = setTimeout(() => res('budget'), budgetMs);
          (timer as any).unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
      const fresh = landedSinceRead;
      landedSinceRead = false;
      const firstDelivery = hydratedLanded && !delivered;
      if (hydratedLanded) delivered = true;
      const error = fresh ? null
        : outcome === 'budget' ? `still running after its ${budgetMs} ms budget`
        : `failed — ${lastError ?? 'unknown error'}`;
      const ageMs = last != null ? now() - last.atMs : null;
      if (firstDelivery && (coldLogged || unhydratedLogged)) {
        log(`alert-feed: ${name} delivered its first value — its alerts join the alarm set`);
      }
      if (last != null && !hydratedLanded && !unhydratedLogged) {
        unhydratedLogged = true;
        log(`alert-feed: ${name} answered before the store was hydrated — its alerts are provisional; its first delivery counts once computed on a hydrated snapshot`);
      }
      if (!fresh && last == null && !coldLogged) {
        coldLogged = true;
        log(`alert-feed: ${name} has no value yet (${error}) — its alerts are UNKNOWN this pass, not cleared`);
      } else if (!fresh && last != null) {
        if (!carrying) {
          carrying = true;
          carriedPasses = 0;
          carryLogged = false;
          carryWarned = false;
          carryEpisodes++;
        }
        carriedPasses++;
        const ageS = Math.round((ageMs ?? 0) / 1000);
        // v1.187.0 — a failure at once; a budget miss from its second pass (see ALERT_FEED_CARRY_LOG_PASSES).
        if (!carryLogged && (outcome === 'failed' || carriedPasses >= ALERT_FEED_CARRY_LOG_PASSES)) {
          carryLogged = true;
          log(`alert-feed: ${name} ${error} — carrying its last good value (${ageS} s old, ${carriedPasses} pass(es)); its alerts are held, not cleared`);
        }
        if (!carryWarned && carriedPasses >= ALERT_FEED_STUCK_WARN_PASSES) {
          carryWarned = true;
          warn(`alert-feed: WARNING — ${name} has carried its last good value for ${carriedPasses} passes (${ageS} s old; ${error}) — its alerts are held at that age and are not being recomputed`);
        }
      } else if (fresh && carrying) {
        carrying = false;
        if (carryLogged) log(`alert-feed: ${name} fresh again after ${carriedPasses} pass(es) on its last good value`);
      }
      return { value: last != null ? clone(last.value) : null, fresh, firstDelivery, ageMs, error, warm: hydratedLanded };
    },
    peek: () => (last != null ? clone(last.value) : null),
    warm: () => hydratedLanded,
    status: () => ({
      name,
      warm: hydratedLanded,
      ageMs: last != null ? now() - last.atMs : null,
      carrying,
      lastError,
      carryEpisodes, // v1.187.0 — every carry, logged or not
    }),
  };
}

/**
 * v1.186.0 — the boot re-track rule, extended to an alert feed's FIRST delivery.
 *
 * `firstRun` seeds every alert present on the first tick as already notified, and
 * isBootRetrack keeps a condition that predates the restart from counting as a rise. A
 * worker-served alert used to reach that first tick because the tick WAITED for the
 * worker (14-63 s after each 09-23 boot). It no longer waits, so such an alert typically
 * first appears on a later tick. Its feed's first delivery is its first run: an alert in
 * it whose persisted onset predates the boot is a re-track (no rise, seeded like any
 * tick-1 alert). One with no prior onset arose after the restart — a genuine rise, which
 * pushes normally. Pure + exported for tests.
 *
 * v1.186.3 — keyed on the alert's FIRST APPEARANCE since boot, not on its feed's first
 * delivery or the one late-hydration pass. Both missed an alert that first reappears on a
 * later pass (a cold worker past its budget on the first hydrated report; a feed answering
 * from an empty map after a boot into a cloud outage). A pre-restart onset survives only
 * while the id's absence is not evidence (the onset prune), so an id first seen since boot
 * whose onset predates the boot is a condition that never cleared: a re-track.
 */
export function bootRetrackDecision(p: {
  firstRun: boolean;
  /** v1.186.3 — a DEVICE-derived id (isDeviceDerivedAlertId) appears for the first time since
   *  boot on this tick; any other id, its feed delivers its first value on this tick. */
  firstAppearance: boolean;
  priorOnsetMs: number | undefined;
  bootMs: number;
}): { retrack: boolean; seedAsBoot: boolean } {
  const retrack = isBootRetrack({ firstRun: p.firstRun || p.firstAppearance, priorOnsetMs: p.priorOnsetMs, bootMs: p.bootMs });
  return { retrack, seedAsBoot: p.firstRun || (p.firstAppearance && retrack) };
}

export interface Incident {
  id: string;
  severity: Severity;
  scope: 'pack' | 'core' | 'category' | 'system';
  coreNum: number | null;
  packNum: number | null;
  category: Alert['category'] | 'Mixed';
  title: string;
  device: string;
  alertCount: number;
  alertIds: string[];                // members
  topAlertTitle: string;             // headline alert
  detail: string;                    // formatted summary
}

const sevRank = SEVERITY_ORDER;

function qualifies(sev: Severity, min: Severity): boolean {
  return sevRank[sev] <= sevRank[min];
}

/** v0.80.0 — the more-severe of two severities. Used to guarantee a notified
 *  severity can only ever RATCHET UP: the digest re-marks queued alerts from
 *  potentially-stale queue entries, and overwriting an escalated-and-dispatched
 *  alert's critical back down to its queued warning would make the next tick
 *  read "escalated" again and emit a duplicate critical push (and, with sev now
 *  persisted, re-fire it after a restart). Exported for tests. */
export function moreSevere(a: Severity, b: Severity): Severity {
  return sevRank[a] <= sevRank[b] ? a : b;
}

/** v1.227.0 — `a` is a worse reading of an episode than `than`: a more severe level, or the same one at a higher ISA priority (priorityOf: a
 *  warning beside a backstopping grid is Medium, and High once the grid is gone). Equal is not worse: the first at a level stays. PURE. */
export function worseReading(a: Alert, than: Alert): boolean {
  if (a.severity !== than.severity) return moreSevere(a.severity, than.severity) === a.severity;
  return ALARM_PRIORITY_ORDER.indexOf(priorityOf(a)) < ALARM_PRIORITY_ORDER.indexOf(priorityOf(than));
}

/** v0.80.0 — should a "Resolved:" push go out for this cleared alert? Pure +
 *  exported so the two delivery-integrity rules from the 68.9h log review are
 *  unit-testable on the exact runtime code path:
 *  (1) gate on pushSent (a REAL delivered fire), not `notified` — boot-seeding
 *      marks alerts merely present at startup as notified, which emitted a
 *      phantom "Resolved: EcoFlow Cloud session stale" after every daily reboot;
 *  (2) qualify on the severity the fire was NOTIFIED at (fallback: current) —
 *      two real warning-tier pushes never got their all-clear because the alert
 *      had downgraded below minSeverity by clear time. A pushed fire owes its
 *      resolve regardless of what the severity reads at clear time. */
/**
 * v0.83.0 — should a NEW alert present on the monitor's FIRST evaluate() tick be
 * boot-seeded as already-`notified` (suppressing its fire push)? A pre-existing
 * alert at boot is normally seeded so a sustained CONDITION (a still-low battery)
 * isn't re-announced on every restart. BUT a system-outage EVENT is recorded
 * synchronously in createRecorder() BEFORE startAlertMonitor(), so a
 * restart-spanning outage (the Pi lost power — the case this feature exists to
 * flag) is ALWAYS present on tick 1 with firstRun===true and would be silently
 * boot-suppressed forever. An outage is an event we WANT to push after the very
 * restart it spans, so it is NOT firstRun-seeded — only a genuine persisted record
 * (`alreadyNotified`) suppresses it, which dedups it across subsequent reboots.
 * Pure + exported so the firstRun path (untestable via the private evaluate loop)
 * is unit-testable. Behaviour is IDENTICAL to the old `firstRun || alreadyNotified`
 * for every non-outage alert — except a critical (v1.187.0 log review, below).
 */
/**
 * v1.130.0 — A RESTART IS NOT A RISING EDGE.
 *
 * `recordRise` sits in the `if (!existing)` new-alert branch, which on `firstRun`
 * is reached for EVERY currently-active alert. So each boot appended one phantom
 * rise per standing alert to the 30-day auto-silencer counters. Measured on
 * 2026-09-04: the replay counter went 3862 -> 4031 across 15 deploy restarts —
 * **+169 rises in 3.5 h against +32 in the preceding 18 h**, a ~28x rate increase
 * caused purely by restarting.
 *
 * That is doubly wrong for the tuner. Rule 4 latches on rise VOLUME against a low
 * long-active fraction, and a restart adds a rise while never adding a longActive
 * clear — so restarts drive a family toward auto-silence from both directions at
 * once. Families on the two faulted Cores are already latched, and
 * `pack-defective-*` — the alert carrying the RMA evidence — is in the same
 * population.
 *
 * The durable onset sidecar already knows the answer: if this id has a persisted
 * onset from BEFORE this process started, the condition predates the restart and
 * this tick is a re-track, not a rise.
 */
export function isBootRetrack(p: {
  firstRun: boolean;
  priorOnsetMs: number | undefined;
  bootMs: number;
}): boolean {
  return p.firstRun && p.priorOnsetMs != null && p.priorOnsetMs < p.bootMs;
}

/*
 * v1.187.0 (log review) — A CRITICAL IS NEVER SEEDED WITHOUT A DELIVERY RECORD. The firstRun seed
 * assumes that a condition standing at boot was announced before the restart. A critical held
 * silent before the restart — never pushed, so no notify-state record — broke that: a vdiff-crit
 * inside the end-of-charge or charging grace, re-tracked across an auto-update restart, was seeded
 * "already notified", and when the grace lapsed decideAlertDispatch returned 'none': the critical
 * was spoken but never pushed for that episode. A critical that WAS pushed has its record and stays
 * deduped (alreadyNotified); one that was not pushes once when it annunciates. A duplicate
 * critical push (a record lost with the sidecar) is the safe direction.
 */
export function bootSeedNotified(p: {
  alert: Pick<Alert, 'id' | 'severity'>;
  firstRun: boolean;
  alreadyNotified: boolean;
  /** v1.197.0 (review) — a maintenance window held it (maintenanceWindow.heldUnpushed). */
  heldByMaintenance?: boolean;
  /** v1.220.1 — it took over from an alert that was pushed or held before the restart (resolveHandoffOwner). */
  tookOver?: boolean;
  /** v1.220.2 — the process before this one left it on file as never announced (bootUnannounced). */
  unannounced?: boolean;
}): boolean {
  if (isOutageEventFamily(p.alert)) return p.alreadyNotified;
  if (p.alert.severity === 'critical') return p.alreadyNotified;
  // v1.197.0 (review) — NOR AN ALERT A MAINTENANCE WINDOW HELD. Held is not pushed: a warning standing
  // at the first tick of a window that spans a restart (or that ended while the add-on was down) was
  // seeded "already notified", and when the window ended it was never pushed, though the end push
  // said it would be. Seeded only on a delivery record, like a critical.
  if (p.heldByMaintenance === true) return p.alreadyNotified;
  // v1.220.1 — NOR THE WORSE ALERT THAT TOOK OVER WHILE THE ADD-ON WAS DOWN. What was announced is the alert it replaced:
  // seeded, "Backup at reserve" was never pushed, and the phone kept "Backup pool low — 20%" with nothing after it.
  if (p.tookOver === true) return p.alreadyNotified;
  // v1.220.2 — NOR ONE THE PROCESS BEFORE THIS ONE NEVER ANNOUNCED: it rose inside its push dwell before the restart, or
  // while the add-on was down. On the evidence of that process's own file (bootUnannounced), never on its absence.
  if (p.unannounced === true) return p.alreadyNotified;
  // v1.208.0 — NOR "CORE OUT OF THE BACKUP POOL". The store restores a standing episode from its own state file, so
  // this alarm standing at the first pass does not mean it was announced before the restart: a restart between the
  // raise and its push (the episode is saved at the raise; the push goes at the monitor's next evaluation, or later
  // when a send fails) left it on file with no notification anywhere, and the seed then kept it unpushed for the
  // whole episode. Seeded only on a delivery record, like a critical: one that was pushed stays deduped, one that
  // was not is pushed by this process.
  if (p.alert.id === POOL_OUT_ALERT_ID || p.alert.id.startsWith(`${POOL_OUT_ALERT_ID}-`)) return p.alreadyNotified;
  // v1.219.0 — NOR A PANEL-SLOT BATTERY TEMPERATURE, for the same reason: its episode is saved at the raise and restored
  // (panelSlotTemp.ts), and a warning's push waits out the debounce, so a restart in between left it standing and unpushed.
  if (isPanelSlotTempId(p.alert.id)) return p.alreadyNotified;
  return p.firstRun || p.alreadyNotified;
}

/**
 * v1.220.2 — is this tracked alert's push still OPEN: it qualifies and annunciates, and nothing has been decided about it
 * (not pushed, not kept on screen by policy, not held for the digest)? Only its push dwell stands between it and the
 * phone. PURE. An alert that is muted or below the push tier is not pending: a restart seeds it, as before.
 */
export function pushPending(
  t: { notified: boolean; queued?: boolean; queuedRehydrated?: boolean; alert: Pick<Alert, 'severity' | 'annunciate'> },
  minSeverity: Severity,
): boolean {
  return !t.notified && t.queued !== true && t.queuedRehydrated !== true && risingEdgePushes(t.alert) && qualifies(t.alert.severity, minSeverity);
}

/** v1.220.2 — what the restart record says of one tracked alert: 0 decided (announced, held for the quiet hours, kept on
 *  screen, or muted), 1 its push was still to make (pushPending, or a push that FAILED), 2 it was below the push tier at
 *  that evaluation. */
// v1.220.3 — and 3: MUTED AND NEVER ANNOUNCED. Nothing was decided about it: its mute alone kept it from the phone. Filed 0
// (the "or muted" above, which now holds only of an alert that was announced before its mute), the next start seeded it as
// announced, and it was never pushed when its mute ended. v1.220.2 reads only 0, 1 and 2 and leaves a 3 out
// (loadPushPending), which for an alert whose onset is on file is its own answer for a muted alert: seeded.
export type PushPendingState = 0 | 1 | 2 | 3;
/** v1.220.3 — a failed push that was of a level above the one announced: the alert stands above it now (isAlertEscalation), or
 *  the level of the last failed try is above it (the rise has eased back since; its line in the digest carries the note). */
export function failedAboveAnnounced(t: { notified: boolean; queued?: boolean; notifiedSeverity?: Severity; failedSeverity?: Severity; alert: Pick<Alert, 'severity'> }): boolean {
  if (isAlertEscalation(t, t.alert.severity)) return true;
  return t.failedSeverity != null && t.notifiedSeverity != null && sevRank[t.failedSeverity] < sevRank[t.notifiedSeverity];
}
export function pushPendingState(
  t: { notified: boolean; queued?: boolean; queuedRehydrated?: boolean; failedSends?: number; mutedBefore?: boolean; notifiedSeverity?: Severity; failedSeverity?: Severity; alert: Pick<Alert, 'severity' | 'annunciate'> },
  minSeverity: Severity,
): PushPendingState {
  // A hold that is a push that FAILED (failedSends) is a push still to make: the next start tries it again. Filed as
  // decided, a restart during the retries left a warning to the next morning digest.
  // v1.220.3 — asked before the tier: a failed push whose alert had eased below the push tier at the stop was filed as 2,
  // and back at the tier after the restart it was left to the digest, though without a restart it is pushed then.
  if (!t.notified && t.queued === true && (t.failedSends ?? 0) > 0 && risingEdgePushes(t.alert)) return 1;
  if (!qualifies(t.alert.severity, minSeverity)) return 2;
  // v1.220.3 — and so is the failed push of a RISE of an alert that was announced at a lower level (notified, with its
  // delivery record at that level). Filed as decided, the hold came back after a restart as a night hold: a digest still
  // due at the start listed it without its note and settled it at the higher level, and the critical never arrived on
  // its own. The start restores it as the failed hold it was (the rising edge's `unannounced` spread); its record keeps it
  // from being judged as a new alert. The failed try must have been ABOVE what is announced (the alert stands above it
  // now, or the level that failed was): a retry that the owner's settings then kept on screen leaves the same marks with
  // the alert announced at the level that failed, and that one is decided (its hold is the digest's line, no push is owed).
  if (t.notified && t.queued === true && (t.failedSends ?? 0) > 0 && risingEdgePushes(t.alert) && failedAboveAnnounced(t)) return 1;
  // v1.220.3 — muted, or let go by its mute and still held by the roster guard (mutedBefore), and never announced: 3.
  if (!t.notified && t.queued !== true && t.queuedRehydrated !== true && (t.mutedBefore === true || !risingEdgePushes(t.alert))) return 3;
  return pushPending(t, minSeverity) ? 1 : 0;
}

/**
 * v1.220.2 — WAS AN ALERT STANDING AT THE FIRST EVALUATION NEVER ANNOUNCED BEFORE THE RESTART? PURE.
 * `prior` is what the process before this one wrote at its last evaluation: every alert it tracked, and where its push
 * stood (pushPendingState). null: no such file (the first start of this version, or the file is lost): nothing is known,
 * and the seed stands as before.
 *   - pending there                         → it rose inside its push dwell and was never pushed: judged as a new alert.
 *   - below the push tier there, at it now  → it rose to the push tier while the add-on was down: judged as a new alert.
 *   - not tracked there, and no onset on file → it rose while the add-on was down: judged as a new alert.
 *   - anything else                         → that process had decided about it (announced, held, kept on screen, or
 *                                             muted), or it is below the push tier still: seeded, as before.
 */
export function bootUnannounced(p: { prior: ReadonlyMap<string, PushPendingState> | null; id: string; priorOnsetMs: number | undefined; qualifiesNow?: boolean }): boolean {
  if (p.prior == null) return false;
  const was = p.prior.get(p.id);
  if (was === 1) return true;
  if (was === 2) return p.qualifiesNow === true;
  return was === undefined && p.priorOnsetMs == null;
}

/**
 * v1.220.3 — THE ROSTER GUARD. PURE. An alert that was muted and unannounced when the add-on stopped (restart record: 3)
 * is not taken as announced at the next start, and is pushed once it stands without a mute. Standing without a mute is
 * not yet the end of its mute while its Core's roster mute has not settled (rosterMuteUnsettledSns: the panel roster not
 * read in this process, or the Core part-way through its off-panel count, which starts at 0 at every start): pushed on
 * such an evaluation, every restart would announce an off-panel Core's standing warnings once. Held then, for at most
 * ROSTER_GUARD_MAX_MS from the evaluation at which this process first saw the alert (`sinceMs`): with no roster read by
 * then (no Core connected, or the panel dark) the roster mutes nobody, and the alert is judged as it stands. A host clock
 * set back (`sinceMs` negative) holds nothing. Never a critical: that one was not seeded before either, and nothing is
 * put in its way.
 */
export const ROSTER_GUARD_MAX_MS = 10 * 60_000;
export function rosterGuardHolds(p: { id: string; severity: Severity; unsettledSns: readonly string[]; sinceMs: number }): boolean {
  if (p.severity === 'critical') return false;
  if (!(p.sinceMs >= 0 && p.sinceMs < ROSTER_GUARD_MAX_MS)) return false;
  return p.unsettledSns.some((sn) => p.id.includes(sn));
}

/** v1.220.2 — the push-pending sidecar: { v: 1, at, tracked: { id: 0 | 1 | 2 } }. null when absent or unreadable. */
// v1.220.3 — or 3 (pushPendingState). The file's `v` stays 1: v1.220.2 reads such a file, and leaves the 3s out.
export function loadPushPending(path: string): Map<string, PushPendingState> | null {
  try {
    if (!existsSync(path)) return null;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { v?: unknown; tracked?: unknown };
    if (raw?.v !== 1 || raw.tracked == null || typeof raw.tracked !== 'object' || Array.isArray(raw.tracked)) return null;
    const out = new Map<string, PushPendingState>();
    for (const [id, v] of Object.entries(raw.tracked as Record<string, unknown>)) if (v === 0 || v === 1 || v === 2) out.set(id, v);
      else if (v === 3) out.set(id, v); // v1.220.3 — any other value is left out: nothing is known of that alert
    return out;
  } catch {
    return null; // unreadable: nothing is known, the seed stands as before
  }
}
/**
 * v1.220.3 — THE `fromOne` LIST of the restart record. PURE. The ids filed 1 whose hold v1.220.2 would not have put back
 * at the next start: the alert is already announced (the failed rise: v1.220.2 filed it 0), or below the push tier
 * (v1.220.2 filed it 2), or its hold is itself one of these, put back in this process, of which no try has failed since
 * (v1.220.2 has no failed push of it on its books). v1.220.2 pushed such an alert after the start as a new one, or as a new
 * rise, so the first failed try of the next process is the hold's first (TrackedAlert.restoredFromOne). Every other 1 is
 * a push that v1.220.2 filed 1 as well. An entry carried from the process before (its alert not evaluated since the
 * start) keeps what that process said of it (`prior`).
 */
export function pushPendingFromOne(
  state: ReadonlyMap<string, PushPendingState>,
  tracked: ReadonlyMap<string, { notified: boolean; restoredFromOne?: boolean; failedSeverity?: Severity; alert: Pick<Alert, 'severity'> }>,
  minSeverity: Severity,
  prior: ReadonlySet<string>,
): string[] {
  return [...state].filter(([id, v]) => {
    if (v !== 1) return false;
    const t = tracked.get(id);
    if (t == null) return prior.has(id);
    return t.notified || !qualifies(t.alert.severity, minSeverity) || (t.restoredFromOne === true && t.failedSeverity == null);
  }).map(([id]) => id).sort();
}
/** v1.220.3 — the `fromOne` list of the push-pending sidecar. Empty when the file is absent or unreadable, and for a file
 *  written by v1.220.2, which has no list: every hold that version files 1 is one it puts back itself. v1.220.2 reads
 *  `v` and `tracked` alone, so the list changes nothing for it. */
export function loadPushPendingFromOne(path: string): Set<string> {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { v?: unknown; fromOne?: unknown } | null;
    return new Set(raw?.v === 1 && Array.isArray(raw.fromOne) ? raw.fromOne.filter((id): id is string => typeof id === 'string') : []);
  } catch {
    return new Set(); // absent or unreadable: nothing is listed
  }
}
/** The serialized body, without its time: what is compared to decide whether the file is written again. */
export function pushPendingBody(state: ReadonlyMap<string, PushPendingState>): string {
  return JSON.stringify(Object.fromEntries([...state].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))));
}

/**
 * v1.3.0 (audit rank 2) — reconcile the persisted notified-state against reality after a boot.
 *
 * `persistedNotified` survives a restart; the in-memory `tracked` map does not. The
 * falling-edge resolve loop only ever walks `tracked`. So an alert that FIRED, was pushed,
 * and then CLEARED while the process was down is never resolved:
 *
 *   - its HA persistent-notification card stays up forever (as of v1.1.0 only a resolve
 *     dismisses a card), and
 *   - its notified-record keeps suppressing a genuine RE-FIRE for the full 24 h TTL.
 *
 * On this host — which loses power daily — that is a live hole in the one push channel.
 * Observed on the msg-rate-floor family: "Device barely reporting" (SHP2) fired, the add-on
 * restarted ~66 min later, and no "Resolved:" ever followed in the next 13.8 h of log.
 *
 * So once per boot, after the alert engine is demonstrably warm (LEARNED_RESOLVE_GRACE_MS —
 * the same window that already keeps a cold analytics worker from looking like "recovery"),
 * every persisted id that is neither firing nor tracked is retired: resolved if it owed a
 * "Resolved:" by the ordinary rule, otherwise merely dropped so it cannot eat a future fire.
 *
 * A record whose alert is genuinely still active appears in `currentIds` and is left alone.
 * Pure + exported so this boot-only branch is unit-testable.
 */
/**
 * v1.140.0 — how long a held orphan may stay held before it is dropped silently.
 * Overridable so an operator can shorten it; never used to RESOLVE.
 */
export const ORPHAN_HOLD_MAX_MS = Number(process.env.ALERT_ORPHAN_HOLD_MAX_MS ?? 6 * 60 * 60 * 1000);

/**
 * v1.140.0 — S2: an orphan on an UNEVALUABLE device is held, not resolved.
 *
 * THE DEFECT THIS REPLACES: this sweep retired every persisted id absent from
 * (currentIds ∪ trackedIds) and pushed "Resolved: … (condition cleared while the
 * add-on was restarting)". But `computeAlerts` skips offline DPUs wholesale
 * (`if (!isDpuEvaluable(d)) continue;`), skips the whole SHP2 block, and the
 * learned peer family filters on `d.online` too. So a Core merely cloud-dark at
 * boot contributes ZERO alerts, and every standing fault on it — `dpu-err-*`,
 * `vdiff-crit-*`, thermal — was classified as an orphan, FALSELY RESOLVED with a
 * phone push, and its HA card dismissed. Live population at the time of writing:
 * two CRITICALs plus six warnings on Core 4 alone.
 *
 * The steady-state falling edge already gets this right, via
 * `fallingEdgeFrozenByEvidence` — "an alert vanishing because its source device
 * went absent/stale is UNEVALUABLE, not recovered." Two implementations of one
 * decision, one guarded and one not. This is the same doctrine, applied here.
 *
 * Three things make the hold safe rather than a garbage collector that never
 * collects, and the ORDER of the checks is load-bearing:
 *
 *   - A record that was never PUSHED (`sent:false` — spares, `annunciate:false`,
 *     auto-downgraded) cannot produce a false all-clear, so it is dropped before
 *     the evidence test is even consulted. Holding those would strand exactly
 *     the noisy families this sweep exists to clean up.
 *   - The hold has a DEADLINE. Several devices are permanently unevaluable by
 *     this gate — an RMA'd Core (`setDeviceList` never deletes, so it sits at
 *     `online:false` for the process lifetime), a designated bench spare whose
 *     offline state is by design, and the 1006 accessories which report
 *     `online:true` with `lastUpdated:0`. Without a deadline their cards would
 *     linger forever.
 *   - Hold expiry DROPS, never resolves. There is no positive evidence to
 *     resolve on, which is the v1.75.0 msg-rate-floor doctrine exactly.
 */
export function orphanedNotifiedIds(p: {
  persisted: Map<string, NotifyRecord>;
  currentIds: Set<string>;
  trackedIds: Set<string>;
  notifyResolved: boolean;
  minSeverity: Severity;
  nowMs: number;
  /** Absolute epoch past which a held id is DROPPED (not resolved). */
  holdUntilMs: number;
  /**
   * REQUIRED — deliberately no default. True means the source device is
   * absent or stale, so this id's disappearance is UNEVALUABLE, not a recovery.
   * Making it required is the forcing function: a new call site cannot silently
   * inherit the old unguarded behaviour.
   */
  unevaluable: (id: string, rec: NotifyRecord) => boolean;
  /** v1.220.2 — an alarm-host self-alert whose own input cannot be read now (hostSelfAlertUnread). Held and dropped as an
   *  unevaluable id is. Optional: these ids name no device, so no caller's evidence test could cover them by default. */
  unread?: (id: string) => boolean;
  /** v1.220.3 — "Reserve alarm blind" whose panel answers with a body it had already sent (reserveBlindOrphanReplayed).
   *  Held and dropped as an unevaluable id is. Optional: the evidence test passes on such a body, so no default covers it. */
  replayed?: (id: string, rec: NotifyRecord) => boolean;
}): { resolve: string[]; drop: string[]; hold: string[]; handedOff: Map<string, string> } {
  const handedOff = new Map<string, string>();
  const resolve: string[] = [];
  const drop: string[] = [];
  const hold: string[] = [];
  for (const [id, rec] of p.persisted) {
    if (p.currentIds.has(id) || p.trackedIds.has(id)) continue; // still active — not an orphan
    // v1.75.0 — a msg-rate-floor orphan is DROPPED, never resolve-pushed. The
    // collapse detector deliberately does not resurrect an in-flight collapse
    // across a restart, so during a live starvation the id is neither firing nor
    // tracked in the boot window — exactly this branch. On 08-05 two restarts
    // each emitted "Resolved: barely reporting" while the Cores were still at
    // 2-6 msg/min. Message rates are unknowable at boot, so there is no positive
    // evidence to resolve ON; drop silently. A persisting starvation re-fires
    // within its dwell and replaces the stale card; a real recovery costs only
    // that one card lingering until then.
    if (id.startsWith('msg-rate-floor-')) { drop.push(id); continue; }
    // v1.187.0 (log review) — the on-peak idle-pool notice, for the same reason: its episode is
    // not carried across a restart (only the day it fired is — persistIdlePoolFiredDay), so
    // after an auto-update inside an on-peak afternoon its id is absent at the sweep while the
    // house is still buying, and "Resolved: Buying grid power on-peak…" went out mid-episode.
    // Dropped without a resolve; a pushed card stands until the next day's notice replaces it.
    if (id.startsWith(PEAK_IDLE_POOL_ALERT_ID)) { drop.push(id); continue; }
    const owed = shouldSendResolve(
      { pushSent: recordDelivered(rec), notifiedSeverity: rec.sev, listedCritical: rec.listedCritical, alert: { id, severity: rec.sev ?? 'warning' } },
      p.notifyResolved,
      p.minSeverity,
    );
    // A never-pushed record cannot produce a false all-clear — drop it before
    // the evidence test, or the sweep stops collecting for the noisiest families.
    if (!owed) { drop.push(id); continue; }
    if (p.unevaluable(id, rec)) {
      // Held while the source cannot be observed; dropped SILENTLY once the
      // deadline passes. Never resolved — there is no evidence to resolve on.
      (p.nowMs >= p.holdUntilMs ? drop : hold).push(id);
      continue;
    }
    // v1.220.2 — the same for an alarm-host self-alert whose own input cannot be read now (`unread`).
    if (p.unread?.(id) === true) { (p.nowMs >= p.holdUntilMs ? drop : hold).push(id); continue; }
    // v1.220.3 — and for the blind alarm of a panel that answers with a body it had already sent (`replayed`).
    if (p.replayed?.(id, rec) === true) { (p.nowMs >= p.holdUntilMs ? drop : hold).push(id); continue; }
    // v1.220.1 — it left the set because the condition got WORSE while the add-on was down, and another alert stands for
    // it now: the falling edge's rule (resolveHandoffOwner), which this sweep never asked. A pool that ran from its 20%
    // band to the reserve across a restart was answered with "Resolved: Backup pool low — 20%". Neither resolved nor
    // dropped: `handedOff` names the alert that took over, and the resolve is owed until that one has ended too.
    const owner = resolveHandoffOwner(id, p.currentIds);
    if (owner != null) { handedOff.set(id, owner); continue; }
    resolve.push(id);
  }
  return { resolve, drop, hold, handedOff };
}

/**
 * v1.220.2 — AN ALARM-HOST SELF-ALERT WHOSE INPUT CANNOT BE READ NOW. While the process lives, computeAlerts holds the last
 * verdict of the host temperature and under-voltage alerts through an unreadable input (alerts.ts). A restart loses that, and
 * at the boot sweep the id is absent for no better reason: "Resolved: Alarm host overheating (condition cleared while the
 * add-on was restarting)" with no thermal zone read since the start. True: the sweep holds the record, and drops it at the
 * hold deadline, as for any id that cannot be evaluated. An under-voltage entity that is NOT configured is not unread:
 * nothing monitors it, and its record resolves as before. PURE.
 */
export function hostSelfAlertUnread(
  id: string,
  hostTempReadable: boolean,
  hostPower: { configured: boolean; underVoltage: boolean | null },
): boolean {
  if (id === 'host-temp-warn' || id === 'host-temp-crit') return !hostTempReadable;
  if (id === 'host-power-undervoltage') return hostPower.configured && hostPower.underVoltage == null;
  return false;
}

/** v1.220.2 — the body of the notice that ends a host self-alert whose own sensor stayed unreadable through the whole hold
 *  after a restart (the boot sweep's deadline). It says the reading was lost, never that the host recovered. `restartClock`:
 *  the restart, as printed. Null for any other id. PURE. */
export function hostSelfAlertUnreadEnd(id: string, restartClock: string): string | null {
  if (id === 'host-temp-warn' || id === 'host-temp-crit') {
    return `The temperature of the host running this monitor has not been readable since the add-on restarted at ${restartClock}, so whether it cooled is unknown. Not a recovery: it was not read as cooled. It is reported again if a reading shows it.`;
  }
  if (id === 'host-power-undervoltage') {
    return `The under-voltage sensor of the host running this monitor has not been readable since the add-on restarted at ${restartClock}, so whether its supply recovered is unknown. Not a recovery: it was not read as OK. It is reported again if the sensor reports under-voltage.`;
  }
  return null;
}

/**
 * v1.187.0 review — A MUTE AFTER THE PUSH DOES NOT CANCEL THE DISMISSAL THE PUSH IS OWED.
 * The v0.16.4 `annunciate !== false` term guarded a boot-seeded `notified` flag on a bench spare
 * that had never pushed; since v0.80.0 the gate is `pushSent` (a delivered push, or a record that
 * says one was delivered), which already excludes every never-pushed alert. What the term still
 * did was strand a card the operator HAD been sent, whenever its alert was muted before it
 * cleared: a pushed "[Medium] LV MPPT temperature unusual" re-tracked across the v1.187.0 deploy
 * as a cooler (annunciate:false) MPPT, a pushed hot-MPPT warning that became load-explained when
 * a night charge started, a vdiff critical pushed after balancing stopped and muted when it
 * resumed, an on-panel push followed by an off-panel demotion. Each lost its "Resolved:" — the HA
 * drawer entry and the same-tag phone notification stood as if active — which is the general-2
 * harm through a different gate. The resolve is good news about a card the operator saw; it is
 * owed on `pushSent` alone, exactly as the boot orphan sweep has always sent it.
 */
export function shouldSendResolve(
  t: { pushSent?: boolean; notifiedSeverity?: Severity; listedCritical?: boolean; alert: Pick<Alert, 'id' | 'severity'> },
  notifyResolved: boolean,
  minSeverity: Severity,
): boolean {
  // v0.83.0 — a system-outage alert is an EVENT (the outage already ended when we
  // detected it); it ages off the list silently and must never emit a "Resolved:"
  // push — that would be a meaningless "the past outage recovered" a day later.
  if (isOutageEventFamily(t.alert)) return false;
  return (
    t.pushSent === true &&
    notifyResolved &&
    // v1.187.3 — the SOURCE severity the push was dispatched at, never the tier auto-tune
    // demoted it to. v1.88.0 read the delivered tier, so a fire sent as "[Low]" owed no
    // "Resolved:" — and the resolve is the only thing that dismisses the HA drawer card and
    // replaces the same-tag phone notification. On 10-01 a "[Low] Cell-voltage spread — peer
    // outlier" pushed at 13:16 cleared at 13:26 and its drawer card was still standing at 19:11.
    // The boot orphan sweep always resolved such a fire (its record keeps the source severity);
    // the falling edge now agrees with it. An ISA priority turned off since the push still
    // suppresses the resolve in dispatch, as before.
    // v1.223.0 — a critical the morning digest listed as one is settled below it where it had eased by then (dispatchDigest). Its end is
    // owed for what was told: with NOTIFY_MIN_SEVERITY=critical the settled level did not meet the tier, and no "Resolved:" was sent.
    (t.listedCritical === true || qualifies(t.notifiedSeverity ?? t.alert.severity, minSeverity))
  );
}

/**
 * v1.223.0 — THE LEVEL AN ALERT HELD FOR THE MORNING DIGEST COUNTS AS ANNOUNCED AT: what the next rise is judged against. `heldAt` is the
 * level of its hold, `standsAt` the one it stands at now, `before` its notify-state record. A critical that has eased does not count as an
 * announced critical: held for the night and back in the morning, it was no rise any more and never reached the phone (the pool at its
 * reserve, the grid out from 02:00 to 03:00, and out again at 10:00). It counts as a warning, whatever it has eased to: its line in the
 * digest is a report of it, and a warning that follows is not news. What was announced before the hold counts where that was more severe.
 * One rule for the two places that ask: each evaluation while it is held (a return after the quiet hours and before the digest), and the
 * digest when it settles the alert. PURE.
 */
export function heldCountsAs(p: { heldAt: Severity; standsAt: Severity; before: Pick<NotifyRecord, 'sev' | 'owed'> | undefined }): Severity {
  const told: Severity = p.heldAt === 'critical' && p.standsAt !== 'critical' ? 'warning' : p.heldAt;
  return p.before?.sev && p.before.owed !== true ? moreSevere(p.before.sev, told) : told;
}

/**
 * v1.129.0 — should an owed resolve be HELD until quiet hours end?
 *
 * v1.78.0 added this rule to the falling-edge path inline, and it worked — but it
 * was never extracted or tested, so a refactor that reordered the `continue` past
 * `retireTrackedAlert` would silently reopen the defect with a green suite. It is
 * also the reason the ONE path that skipped it went unnoticed: the once-per-boot
 * orphan sweep called sendNotification directly with no quiet check at all.
 *
 * That gap mattered more after v1.124.0, which made a resolve reach the phone for
 * real. A restart inside the quiet window — this host takes deploys at all hours —
 * whose condition cleared while the process was down would push
 * "Resolved: <title>" to the handset around ten minutes after boot: exactly the
 * "good news wakes you" inversion v1.78.0 closed everywhere else.
 *
 * HOLD, never DROP. Both callers must retry rather than discard, so the resolve —
 * and the HA-card dismissal it carries — still lands once the window opens.
 */
export function holdResolveForQuietHours(
  owed: boolean,
  inQuiet: boolean,
): boolean {
  return owed && inQuiet;
}

/** v1.220.2 — PURE. The ids whose tracked entry is kept while their "Resolved:" waits for the quiet hours to end (see the
 *  falling edge): their end is judged on their producer's own record, and every other id's end becomes a debt at once. */
export function quietEndKeepsEntry(id: string): boolean {
  return id.startsWith('msg-rate-floor-') || isPanelSlotTempId(id) || id === POOL_OUT_ALERT_ID || id.startsWith(`${POOL_OUT_ALERT_ID}-`);
}

/* ─── v1.75.0 — falling-edge EVIDENCE gate ─────────────────────────────────────
 * On 2026-08-08 13:11-13:22 an EcoFlow cloud presence-flap storm plus an MQTT
 * keepalive death made device projections unevaluable for minutes at a time. The
 * falling-edge loop read "alert no longer computed" as "condition recovered" and
 * emitted false "Resolved:" pushes for the STANDING Core 3 err533 battery-
 * protection critical — then re-raised it when the flap passed. 12 pushes of
 * churn, and worse: an operator taught that "Resolved: Battery protection fault"
 * can be a lie. An alert may only resolve on POSITIVE evidence — the source
 * device present with fresh telemetry showing the condition gone. Absence of
 * data is absence of data. */

/** How stale a device's telemetry may be before its alerts become UNEVALUABLE
 *  (falling edges freeze). Matches the telemetry-blind staleMs default. */
export const DEVICE_EVIDENCE_STALE_MS = Number(process.env.ALERT_EVIDENCE_STALE_MS ?? 300_000);

/** The device SN an alert id embeds, or null. Ids carry their subject SN by
 *  construction (dpu-err-<SN>, vdiff-crit-<SN>-1, soc-low-<SN>-4, ...); matching
 *  against the ACTUAL roster is exact — no pattern list to drift. */
export function alertSourceSn(id: string, deviceSns: readonly string[]): string | null {
  for (const sn of deviceSns) if (sn.length >= 8 && id.includes(sn)) return sn;
  return null;
}

/** Families whose SUBJECT is absence/starvation itself. Gating their resolve on
 *  fresh evidence would hold them through the very condition they describe —
 *  their clear is already computed from the signal that would gate here. */
export function isEvidenceExemptFamily(id: string): boolean {
  // v1.155.0 — a per-device gap alert names the DARK device in its id, so the gate would
  // judge it by the very silence it reports and hold the tracked entry for as long as
  // the device stays dark. A fleet outage id carries no SN and was never gated; this
  // keeps the two event lifecycles the same.
  if (isDeviceGapAlertId(id)) return true;
  return id.startsWith('offline-') || id.startsWith('msg-rate-floor-') || id.startsWith('zombie-');
}

export function deviceEvidenceFresh(
  dev: { lastUpdated?: number } | undefined,
  nowMs: number,
  staleMs: number = DEVICE_EVIDENCE_STALE_MS,
): boolean {
  return dev != null && Number.isFinite(dev.lastUpdated) && nowMs - (dev.lastUpdated as number) < staleMs;
}

/** v1.77.0 — POSITIVE evidence requires fresh telemetry AND not-currently-offline.
 *  The 2026-08-12 04:17 blip: the SHP2 dropped off /status for 7 seconds while
 *  REST kept its lastUpdated fresh — the freshness-only gate waved the falling
 *  edge through and a false "Resolved: Energy source error" pushed at 4 AM for a
 *  fault that never cleared. A device flagged offline is unevaluable regardless
 *  of how fresh its last data is. `online === undefined` (no flag) stays neutral.
 *  v1.225.0 — nor is a panel one whose answer on show is itself an OLDER one (DeviceSnapshot.bodyOlder: after a restart, when it is all the
 *  cloud serves): the 30 % of before a critical 9 % read as the end of it, and "Resolved" went out ten minutes after the restart. */
export function deviceEvidencePositive(
  dev: { lastUpdated?: number; online?: boolean; bodyOlder?: boolean } | undefined,
  nowMs: number,
  staleMs: number = DEVICE_EVIDENCE_STALE_MS,
): boolean {
  if (dev?.online === false || dev?.bodyOlder === true) return false;
  return deviceEvidenceFresh(dev, nowMs, staleMs);
}

/**
 * v1.187.23 — the forecast capacity bases (poolEnergyBasis.ts CapacityBasis) whose `poolFullWh` is a
 * MEASURED capacity: every connected Core reporting complete packs now ('measured'), a Core's
 * persisted ratio ('held'), or the lowest ratio measured for any Core ('min-known'). Not
 * 'nameplate' (no ratio ever measured, scale 1: the figure is the nameplate), and not an absent
 * basis. An ALLOWLIST: a basis added later is not presented as measured until listed here.
 */
const MEASURED_POOL_BASES: ReadonlySet<CapacityBasis> = new Set<CapacityBasis>(['measured', 'held', 'min-known']);

/**
 * v1.187.0 — the on-peak idle-pool detector's inputs, read from the HOUSE panel
 * (findShp2) of one snapshot. PURE. Extracted from the monitor tick (review) so the
 * wiring is tested, not pinned: `fresh` is POSITIVE device evidence (fresh telemetry and
 * not flagged offline), because setDeviceList keeps a cloud-dark panel's projection
 * verbatim and its last channel watts would read "idle" for as long as it stays dark.
 * v1.225.0 — and an answer of now (shp2AnswerCurrent): one with 1.3 kW from the grid stays on show while the
 * cloud goes back to older ones or sends it again, and was pushed as ten minutes of buying.
 * No house panel ⇒ every reading null and `fresh` false (the detector's
 * insufficient-data suppression).
 *
 * v1.187.23 — `forecastPool` is the day forecast the monitor holds in its forecast feed; its
 * `poolFullWh` (the panel's nameplate `backupFullCapWh` × poolCapacityScale) is the house pool's
 * MEASURED capacity, the one the SoC percent is a share of since v1.187.19. The kWh "above the
 * reserve" the push states was (soc − reserve)% of the NAMEPLATE, high by the packs' whole
 * measured fade. The forecast's figure is taken only when its own `poolCapacityBasis` says it was
 * measured (MEASURED_POOL_BASES): with basis 'nameplate' — no Core capacity ratio ever measured,
 * scale 1 — the forecast's figure IS the nameplate, and an absent basis vouches for nothing. In
 * every other case (no forecast delivered yet, one with no pool, or one not measured) the panel's
 * own nameplate is read, and its basis travels with the figure, so the push names it.
 *
 * v1.187.23 (review) — the forecast can be up to its day TTL old, and the worker resets its
 * report caches when a Core JOINS the pool, not when one leaves. A measured figure is therefore
 * taken only while it still describes the panel's pool as it is now: between CAPACITY_SCALE_MIN
 * and 1 × the live nameplate (the measured scale's own clamp). Outside that band the forecast
 * was built on a different pool, and the live nameplate is read and named instead.
 */
export function idlePoolInputsFrom(
  devices: Record<string, DeviceSnapshot>,
  gridPresent: boolean,
  nowMs: number,
  forecastPool?: Pick<DayForecast, 'poolFullWh' | 'poolCapacityBasis'> | null,
  /** heldByChargeWrite: a night-charge write whose restore did not take (getChargeWriteHold). While
   *  the panel still reads its target past the restore, the reserve is the prior floor. */
  chargeHold?: ChargeWriteHold | null,
): IdlePoolInputs {
  const shp2 = findShp2(devices);
  const p = shp2?.projection;
  const reserve = moneyDetectorReservePct(p?.strategy?.backupReserveSoc ?? null, chargeHold ?? null, nowMs);
  const forecastWh = forecastPool?.poolFullWh;
  const forecastBasis = forecastPool?.poolCapacityBasis;
  const nameplate = p?.backupFullCapWh ?? null;
  const measured = forecastWh != null && Number.isFinite(forecastWh) && forecastWh > 0
    && forecastBasis != null && MEASURED_POOL_BASES.has(forecastBasis)
    && (nameplate == null || (forecastWh <= nameplate && forecastWh >= nameplate * CAPACITY_SCALE_MIN));
  return {
    nowMs,
    gridPresent,
    gridImportW: p?.gridWatt ?? null,
    socPct: p?.backupBatPercent ?? null,
    reserveSocPct: reserve.reservePct,
    // Only on a held write: every other input set is the shape it always was.
    ...(reserve.heldByChargeWrite ? { heldByChargeWrite: true, panelReserveSocPct: p?.strategy?.backupReserveSoc ?? null } : {}),
    sourceWatts: p?.sourceWatts ?? null,
    fresh: shp2 != null && deviceEvidencePositive(devices[shp2.sn], nowMs) && shp2AnswerCurrent(devices[shp2.sn], nowMs),
    poolFullWh: p == null ? null : measured ? forecastWh : nameplate,
    poolCapacityBasis: p == null ? null : measured ? 'measured' : nameplate != null ? 'nameplate' : null,
    smartBackupMode: p?.strategy?.smartBackupMode ?? null,
  };
}

/**
 * v1.231.0 — WHO TAKES GRID POWER IN, for the on-peak grid-to-battery check (peakGridDraw.ts). PURE. Each Core once:
 *   - one that reports, with its own AC input: its reading is one of now (dpuContentFresh). The device list can go on calling a Core online that
 *     sends nothing any more, and its last figure then stands for as long;
 *   - a connected one that does not, at its panel slot, whose meter reads what the Core takes in (sourceWatts > 0; below 0 it supplies the
 *     house). The slots of a panel are held to what that panel's main draws from the grid: what is above it came from another Core. While no body of
 *     the panel has come for five minutes (shp2ReadbackFresh; a flip of its online flag is none), or it says nothing of the slot or of its main, the
 *     Core is one of `unreadCores`: nothing is claimed of it, not even that it has ended.
 * `acInW` and `pvW` are the sums of the Cores that report.
 * Until v1.230.1 only the Cores' own readings counted: with every Core silent the check read 0 W, whatever was charging. On the reference
 * plant's record (78 days, every Core silent) no slot took anything in in 10,141 on-peak minutes, and in 2,802 minutes of charging the main
 * drew at least what the slots took in.
 */
export function peakDrawFlows(devices: Record<string, DeviceSnapshot>, nowMs: number): { acInW: number; pvW: number; slotIntakeW: number; unreadCores: string[]; coreDraws: CoreDraw[] } {
  const connected = shp2ConnectedDpuSns(devices);
  const listings = connectedSourceListings(devices, nowMs);
  const own = onlineDpus(devices).filter((d) => isShp2Connected(d.sn, connected) && (dpuContentFresh(d, nowMs) || !listings.some((l) => l.src.sn === d.sn)));
  const coreDraws: CoreDraw[] = own.map((d) => ({ sn: d.sn, label: d.deviceName ?? d.sn, acInWatts: d.projection.acInWatts ?? 0 }));
  const slots = new Map<string, { takenW: number; gridW: number }>();
  const unreadCores: string[] = [];
  for (const { panel, src, index } of listings) {
    const sn = src.sn as string;
    if (own.some((d) => d.sn === sn)) continue;
    const w = panel.projection.sourceWatts?.[index], main = panel.projection.gridWatt;
    if (typeof w !== 'number' || typeof main !== 'number' || panel.bodyOlder === true || !shp2ReadbackFresh(panel, nowMs)) { unreadCores.push(sn); continue; }
    if (w <= 0) continue;
    coreDraws.push({ sn, label: devices[sn]?.deviceName || `AC${src.slot}`, acInWatts: w });
    const s = slots.get(panel.sn) ?? { takenW: 0, gridW: Math.max(0, main) };
    s.takenW += w;
    slots.set(panel.sn, s);
  }
  return {
    acInW: own.reduce((sum, d) => sum + (d.projection.acInWatts ?? 0), 0), pvW: own.reduce((sum, d) => sum + (d.projection.pvTotalWatts ?? 0), 0),
    slotIntakeW: [...slots.values()].reduce((sum, s) => sum + Math.min(s.takenW, s.gridW), 0), unreadCores, coreDraws,
  };
}

/**
 * v1.208.0 — THE BOOT ORPHAN HOLD of "Core out of the backup pool".
 *
 * The boot sweep resolves a pushed alert that is absent ten minutes after a restart ("cleared while the add-on was
 * restarting"). For this alarm absence proves nothing: its state file may be lost or unreadable, and the tracker
 * needs ten to fifteen minutes of readings to raise again. So an id of this family is UNEVALUABLE until the tracker
 * for its panel has, IN THIS PROCESS, either raised (the alert is then in the set and is no orphan) or seen one full
 * clear dwell of healthy capacity against a roster of EVERY slot of the panel (the Core is demonstrably back; a roster
 * that leaves a slot out, which is what a lost state file gives with a Core unplugged, proves nothing about that
 * slot) — or until it holds the END of that alarm on file, dated at or after the push being resolved (the store's
 * `released` is asked with the record's time: the tracker saw it end, before the restart; on a panel with an empty
 * slot that is the only release there is). Held past the sweep's deadline it is dropped without a "Resolved", like
 * every held orphan. PURE.
 *
 * `sourceSn` is the notify record's (every pool-out push records its panel); a secondary panel's id also ends with
 * its serial. With neither there is no tracker to ask, and the id is held.
 */
export function poolOutOrphanHeld(id: string, sourceSn: string | undefined, released: (panelSn: string) => boolean): boolean {
  if (id !== POOL_OUT_ALERT_ID && !id.startsWith(`${POOL_OUT_ALERT_ID}-`)) return false;
  const panelSn = sourceSn ?? (id.length > POOL_OUT_ALERT_ID.length + 1 ? id.slice(POOL_OUT_ALERT_ID.length + 1) : undefined);
  return panelSn == null || !released(panelSn);
}

/**
 * v1.220.3 — THE BOOT ORPHAN HOLD of "Reserve alarm blind" WHILE ITS PANEL ANSWERS WITH A BODY IT HAD ALREADY SENT.
 *
 * In a running process a standing reserve-alarm-blind is kept through a body the cloud replays (alerts.ts
 * standingReserveBlindSince): the panel's body of before the outage, served again, is not a reading of the pool. That
 * memory is the process's. After a restart the alarm is not computed while the panel answers (it is listed online, the
 * frozen percent reads as a value), the source-evidence gate passes on the fresh arrival, and the boot sweep pushed
 * "Resolved: Reserve alarm blind (condition cleared while the add-on was restarting)" on a body that held nothing new.
 * True: the record is held, and dropped at the hold deadline, like any id that cannot be evaluated.
 *
 * Replayed, by the store's own marks on the panel (`rec.sourceSn`; snapshot.ts): its replay latch is set
 * (contentStaleSinceMs), or its body carries a witness and the POOL has not been read in this process (poolRead unset: the
 * store starts its body memory from the witness the process before it saved, so the body of before the restart is not new,
 * and a new body counts only with a pool figure of its own that the store took). Until v1.223.0 any new body counted: one
 * replayed body kept the store's hold fresh, the next one without a figure showed the percent of before the outage, and
 * the sweep pushed "Resolved" with the pool unread. A body with no witness cannot be judged and is believed; a panel with
 * no projection is the evidence gate's; a record whose end is OWED was read as ended before the restart, and is sent. PURE.
 *
 * AND WHILE ITS PANEL ANSWERS WITH NO POOL PERCENT (poolPercentUnread: its pool figures missing, or in disagreement past
 * the grace hold). That is this alarm's own condition, and in a running process the alarm stands through it. Where a
 * restart does not carry its onset (snapshot.ts: the add-on was down for more than an hour, or the file could not be saved;
 * until v1.224.0 also where the panel had been listed OFFLINE with a kept figure), the pool's unknown clock starts again at
 * the first such body, the alarm is back in the set only fifteen minutes later (alerts.ts RESERVE_BLIND_AFTER_MS), and the
 * sweep, ten minutes in, pushed "Resolved: Reserve alarm blind" five minutes before "[High] Reserve alarm blind" was pushed
 * as a new alarm. Held: the alarm then stands again on its record.
 */
export function reserveBlindOrphanReplayed(
  id: string,
  rec: NotifyRecord,
  dev: { poolRead?: { pct: number; atMs: number }; contentNewAtMs?: number; contentStaleSinceMs?: number | null; projection?: unknown } | undefined,
): boolean {
  if (id !== 'reserve-alarm-blind' && !id.startsWith('reserve-alarm-blind-')) return false;
  if (rec.owed === true || dev == null) return false;
  if (poolPercentUnread(dev)) return true; // an answer with no pool percent is not a reading of the pool either
  const latched = dev.contentStaleSinceMs != null;
  const poolUnread = shp2ContentWitness(dev.projection) != null && poolReadAtMs(dev) === 0;
  return latched || poolUnread;
}

/**
 * v1.225.0 — "ALARM SYSTEM IS BLIND" ON FILE AT A RESTART, AND NOTHING NEW FROM THE PANEL SINCE. The alarm names no device, so the evidence
 * gate never holds it. Older bodies in turn are a replay only after four minutes (snapshot.ts setDeviceQuota), the alarm waits up to five more for the
 * session to be rebuilt, and the sweep runs ten minutes in: it can push "Resolved: Panel data is stale" with no new word of the panel, and the alarm
 * after it. True: the record is held. It is resolved at a new body (contentNewAtMs). A body with no witness cannot be judged and is believed; with no
 * body at all, the alarm itself is back before the sweep. PURE.
 */
export function telemetryBlindOrphanUnread(id: string, devices: Record<string, { contentNewAtMs?: number; projection?: unknown }>): boolean {
  return id === TELEMETRY_BLIND_ALERT_ID && Object.values(devices).some((d) => shp2ContentWitness(d.projection) != null && d.contentNewAtMs == null);
}

/**
 * v1.208.0 — THE RETURN NOTICE: what the resolve push of "Core out of the backup pool" says, for that id and no other.
 *
 * Every other alert's resolve push repeats the alert's last detail with "(condition cleared)". For this alarm that
 * detail is the shortfall ("reads 61.4 kWh … under the 92.2 kWh of its 3 slots"), false by the time it is sent, and
 * the return is an event of its own: the pool percent steps (47 → 64 % on 2026-11-16) because a slot is counted
 * again, which reads as charging unless it is said. `endNotice(panelSn)` is the store's (SnapshotStore
 * .poolOutEndNotice): the tracker's newest end record, or null when none is on record — the usual text then stands.
 * PURE.
 */
export function poolOutResolveText(
  alert: Pick<Alert, 'id' | 'sourceSn'>,
  endNotice: (panelSn: string) => { title: string; body: string } | null,
): { title: string; body: string } | null {
  if (alert.id !== POOL_OUT_ALERT_ID && !alert.id.startsWith(`${POOL_OUT_ALERT_ID}-`)) return null;
  return alert.sourceSn == null ? null : endNotice(alert.sourceSn);
}

/**
 * v1.208.0 — IS THE NOTIFICATION ON RECORD AN EARLIER EPISODE'S? For a standing "Core out of the backup pool" alert:
 * the instant the alarm that was pushed at `rec.ts` ENDED, when the tracker holds an end record at or after that push
 * (`endedSince` is the store's SnapshotStore.poolOutEndedSince), else null. The alert standing now is then a new
 * episode, and the record must not keep it from being pushed. With no end on file (the usual case, and a lost state
 * file) the record is this alarm's own. Any other alert: null. PURE.
 */
export function poolOutEndedEpisodeAt(
  alert: Pick<Alert, 'id' | 'sourceSn'>,
  rec: { ts: number } | undefined,
  endedSince: (panelSn: string, pushedAtMs: number) => number | null,
): number | null {
  const thisAlarm = alert.id === POOL_OUT_ALERT_ID || alert.id.startsWith(`${POOL_OUT_ALERT_ID}-`);
  return !thisAlarm || rec == null || alert.sourceSn == null ? null : endedSince(alert.sourceSn, rec.ts);
}

/**
 * v1.208.0 — the add-on's grid verdict for ONE panel's pool, as the pool-out tracker takes it (its severity is
 * critical only when the grid is KNOWN absent). `present` false with `presenceUnknown` true means nothing can be
 * heard, which is not absence: both fields are handed over as the resolver gave them. PURE.
 */
export function poolOutGridVerdict(g: { present: boolean; presenceUnknown: boolean }): NonNullable<PoolObservation['grid']> {
  return { present: g.present, presenceUnknown: g.presenceUnknown };
}

/** The whole falling-edge freeze decision, pure. True = the alert is UNEVALUABLE
 *  right now (source device absent/stale) and its falling edge must not advance.
 *  An alert with no source SN (system alerts: telemetry-blind, peak-grid-draw)
 *  is never frozen — it has no device whose absence could fake its recovery. */
export function fallingEdgeFrozenByEvidence(p: {
  id: string;
  deviceSns: readonly string[];
  devices: Record<string, { lastUpdated?: number; online?: boolean; bodyOlder?: boolean; projection?: unknown }>;
  nowMs: number;
  /** v1.78.0 — the alert's own declared source device (Alert.sourceSn). The id
   *  search below misses every SN-less id (`shp2-src-err-<slot>` — the very
   *  alert the gate was built for), so an explicit declaration always wins. */
  sourceSn?: string;
  /** v1.220.2 — forecastDipUnevaluable of the forecast in this tick's set. forecast-soc-dip names no device, so nothing
   *  below can hold it; a forecast with no pool basis computes no dip, and that is not a recovery. */
  forecastUnread?: boolean;
}): boolean {
  if (isEvidenceExemptFamily(p.id)) return false;
  if (p.forecastUnread === true && isForecastDipResolveDwellFamily(p)) return true;
  const sn = p.sourceSn ?? alertSourceSn(p.id, p.deviceSns);
  if (sn == null) return false;
  if (POOL_PERCENT_ID.test(p.id) && poolPercentUnread(p.devices[sn])) return true;
  // v1.220.2 — an energy-source error ends only on a reading of its slot that shows it ended (srcErrSlotReading).
  const slot = srcErrSlotReading(p.id, p.devices[sn]);
  if (slot != null && slot !== 'clear') return true;
  return !deviceEvidencePositive(p.devices[sn], p.nowMs);
}

/** v1.229.2 — that question of an alert that has left the set, as the falling edge below asks it: is it only out of sight? A battery
 *  temperature read from the panel is judged by its producer's own record. Asked by the voice (voiceNews.ts). */
export function leftOutOfSight(p: Parameters<typeof fallingEdgeFrozenByEvidence>[0]): boolean {
  return isPanelSlotTempId(p.id) ? !panelSlotTempLeftOnRecord(p.id) : fallingEdgeFrozenByEvidence(p);
}

/**
 * v1.220.2 — THE DIGEST'S "LAST READ" NOTE. A held alert whose source device cannot be read when the digest is sent (offline
 * in the cloud, no reading inside the evidence window, the cloud replaying an old panel reading, or a panel that answers
 * without a pool percent) is listed with the words of its last reading. The note says so, and when that reading was:
 * " (last read 01:00)". Empty for an alert that can be read, for one with no source device, for the families whose subject
 * is the absence itself (isEvidenceExemptFamily: "Device offline" needs no note), and for a panel-slot battery temperature
 * id: its `sourceSn` is the dark battery, and it is read from the panel. `when` prints the instant. PURE.
 */
export function digestLastReadNote(p: {
  id: string;
  sourceSn?: string;
  deviceSns: readonly string[];
  devices: Record<string, { lastUpdated?: number; lastTelemetryAtMs?: number; contentStaleSinceMs?: number | null; bodyOlder?: boolean; shownBodySinceMs?: number; online?: boolean; projection?: unknown }>;
  nowMs: number;
  when: (ms: number) => string;
}): string {
  if (isEvidenceExemptFamily(p.id) || isPanelSlotTempId(p.id)) return '';
  const source = p.sourceSn ?? alertSourceSn(p.id, p.deviceSns); // (worded apart from the falling edge's line: scripts/mutate-resolve-evidence.mjs anchors on that one)
  if (source == null) return '';
  const dev = p.devices[source];
  const replayed = dev?.contentStaleSinceMs != null;
  if (!replayed && !fallingEdgeFrozenByEvidence(p)) return '';
  if (!replayed && deviceEvidencePositive(dev, p.nowMs)) {
    // The panel answers, so the gate holds this alert on one reading alone. An energy-source error: on its slot, which
    // reads a fault while the alert stands (nothing to note) or is not read. Any other: on the pool percent, and the time
    // of the panel's answer is not the time of a percent.
    const slot = srcErrSlotReading(p.id, dev);
    if (slot != null) return slot === 'unread' ? ' (its slot is not read now)' : '';
    return ' (pool percent not readable now)';
  }
  const at = (dev?.bodyOlder ? dev.shownBodySinceMs : undefined) ?? dev?.contentStaleSinceMs ?? dev?.lastTelemetryAtMs ?? dev?.lastUpdated; // v1.225.0 — an older answer on show: when that one came
  return typeof at === 'number' && Number.isFinite(at) && at > 0 ? ` (last read ${p.when(at)})` : ' (no reading on hand)';
}

/**
 * v1.220.2 — WHAT THE PANEL'S NEWEST BODY SAYS OF ONE SLOT'S ERROR CODE, for `shp2-src-err-<slot>` (a secondary panel's id
 * ends with its serial). Any other id: null.
 *   'fault'  the slot reports a code now. The alert is standing, or inside its debounce: not an end.
 *   'clear'  the slot is listed as connected and its code reads 0: the one reading that shows the fault ended.
 *   'unread' anything else: the slot is not listed as connected, or its code is not in the body. The alert is not computed, and the same body renews the panel's
 *            `lastUpdated`, so the freshness test passed: a Core that dropped out of its slot with a protection fault was
 *            answered with "Resolved: Energy source error".
 * PURE.
 */
const SRC_ERR_ID = /^shp2-src-err-(\d+)(?:-.+)?$/;
export type SrcErrSlotReading = 'fault' | 'clear' | 'unread';
export function srcErrSlotReading(id: string, dev: { projection?: unknown } | undefined): SrcErrSlotReading | null {
  const m = SRC_ERR_ID.exec(id);
  const p = dev?.projection as { kind?: string; sources?: ReadonlyArray<{ slot: number; isConnected?: boolean; errorCodeNum?: number | null }> } | undefined;
  // Not this family, or no slot table to read (no panel projection yet): the device's own evidence decides, as before.
  if (m == null || p?.kind !== 'shp2' || !Array.isArray(p.sources)) return null;
  const s = p.sources.find((x) => x.slot === Number(m[1]));
  if (s == null) return 'unread';
  if ((s.errorCodeNum ?? 0) !== 0) return 'fault';
  return s.isConnected === true && s.errorCodeNum === 0 ? 'clear' : 'unread';
}

/** v1.220.2 — `shp2-src-hw-<slot>` (a secondary panel's id ends with its serial): the panel's newest body does not LIST the
 *  slot (neither connected nor reported disconnected), so it says nothing of the link. Any other id, or no slot table:
 *  false. Asked by the boot sweep alone: in a running process computeAlerts holds the verdict itself (alerts.ts
 *  srcHwLinkIssue), and that memory does not survive a restart. PURE. */
const SRC_HW_ID = /^shp2-src-hw-(\d+)(?:-.+)?$/;
export function srcHwSlotUnlisted(id: string, dev: { projection?: unknown } | undefined): boolean {
  const m = SRC_HW_ID.exec(id);
  const p = dev?.projection as { kind?: string; sources?: ReadonlyArray<{ slot: number; isConnected?: boolean; disconnectReported?: boolean }> } | undefined;
  if (m == null || p?.kind !== 'shp2' || !Array.isArray(p.sources)) return false;
  const s = p.sources.find((x) => x.slot === Number(m[1]));
  return s == null || (s.isConnected !== true && s.disconnectReported !== true);
}

/** v1.220.2 — how long a panel that ANSWERS may leave an energy-source error's slot unread before the alert ends with a
 *  notice that says so (srcErrUnreadNotice). Longer than the pool-out alarm's longest dwell (15 minutes), so where the
 *  panel's pool capacity fell with the Core, that alarm stands before this one ends. The figure is a choice, not a
 *  measurement. Never used to resolve. */
export const SRC_ERR_UNREAD_END_MS = ERR_CODE_UNREAD_END_MS; // v1.225.0 — and so long the alarm stays on the list (alerts.ts standingErrCode)

/** v1.220.2 — the panel answers (fresh, not flagged offline) and says nothing of this alert's slot. A dark panel is not
 *  this: its silence is the evidence gate's, and has no end. PURE. */
export function srcErrUnread(
  id: string, sourceSn: string | undefined,
  devices: Record<string, { lastUpdated?: number; online?: boolean; bodyOlder?: boolean; projection?: unknown }>, nowMs: number,
): boolean {
  const dev = sourceSn == null ? undefined : devices[sourceSn];
  return deviceEvidencePositive(dev, nowMs) && srcErrSlotReading(id, dev) === 'unread';
}

/** v1.220.2 — the end of an energy-source error whose slot went unread: the word in place of "Resolved", title and body.
 *  It says the reading was lost. It does not say the fault cleared. PURE. */
export function srcErrUnreadNotice(
  alert: Pick<Alert, 'id' | 'detail'>, unreadSinceMs: number, clock: (ms: number) => string, sinceRestart = false,
): { prefix: string; title: string; body: string } {
  const slot = SRC_ERR_ID.exec(alert.id)?.[1] ?? '?';
  return {
    prefix: 'Ended',
    title: 'Energy source error no longer read',
    body: `${sinceRestart ? '' : 'Last reading: '}${alert.detail}\n\n${sinceRestart
      ? `Since the add-on restarted at ${clock(unreadSinceMs)} this alarm has not been raised again, and the panel now answers without an error code for slot ${slot}, or does not list the slot as connected.`
      : `Since ${clock(unreadSinceMs)} the panel has answered without an error code for slot ${slot}, or has not listed the slot as connected.`} This alarm ended on that, not on a reading that shows the fault cleared: whether it has cleared is not known here.`,
  };
}

/** v1.220.3 — the notice that closes an OWED energy-source error (its end was read, its "Resolved" was still to be sent)
 *  whose slot read a fault again and has been unread since `unreadSinceMs`. Same word and title as srcErrUnreadNotice. The
 *  body says what was read (the clear, then a fault) and what was not; it does not say the fault cleared. PURE. */
export function srcErrOwedUnreadNotice(
  alert: Pick<Alert, 'id' | 'detail'>, unreadSinceMs: number, clock: (ms: number) => string,
): { prefix: string; title: string; body: string } {
  const slot = SRC_ERR_ID.exec(alert.id)?.[1] ?? '?';
  return {
    prefix: 'Ended',
    title: 'Energy source error no longer read',
    body: `${alert.detail}\n\nThis alarm was read as cleared, and its "Resolved" was still to be sent when slot ${slot} reported an error code again. Since ${clock(unreadSinceMs)} the panel has answered without an error code for slot ${slot}, or has not listed the slot as connected. This alarm is closed on that, not on a reading that shows the fault cleared: whether it has cleared is not known here.`,
  };
}

/** v1.220.3 — the body of the notice that ends a source-link issue whose slot the answering panel has not listed through the
 *  whole hold after a restart (the boot sweep's deadline). It says the link was not read, never that it is restored.
 *  `restartClock`: the restart, as printed. Null for any other id. PURE. */
export function srcHwUnlistedEnd(id: string, restartClock: string): string | null {
  const slot = SRC_HW_ID.exec(id)?.[1];
  if (slot == null) return null;
  return `Since the add-on restarted at ${restartClock} this alert has not been raised again, and the panel now answers without listing slot ${slot} (neither as connected nor as disconnected), so the link of that slot is not read. This alert ended on that, not on a reading that shows the link restored: whether it is restored is not known here.`;
}

/** v1.220.3 — what the boot sweep's "Resolved" says of an orphan it HELD at an earlier pass and could judge only later (its
 *  source offline, its input unread, a feed cold): the condition is gone now, and when it cleared is not known. It was
 *  said to have cleared "while the add-on was restarting", whatever the length of the hold. `restartClock`: the restart, as
 *  printed. PURE. */
export function lateOrphanWords(restartClock: string): string {
  return `condition cleared at some time since the add-on restarted at ${restartClock}, or while it was down; it could not be judged until now`;
}

/** v1.220.3 — THE SOURCE DEVICE OF A RECORD THAT NAMES NONE. `sourceSn` is on the notify record since v1.140.0; a record
 *  written before that, and kept alive since by its standing alert, has none. For the house panel's own ids, which carry no
 *  serial (a secondary panel's end with theirs, and the id scan finds it), nothing then named a device: the evidence gate
 *  and the slot gates were skipped, and the boot sweep resolved the record with its panel offline, or on a body that says
 *  nothing of its slot. Returns the house panel for such a record, undefined for any other. PURE. */
const HOUSE_PANEL_BARE_ID = /^(?:shp2-src-(?:err|hw)-\d+|shp2-(?:below|near)-reserve|backup-soc-\d+)$/;
export function legacyRecordSourceSn(id: string, rec: Pick<NotifyRecord, 'sourceSn'>, houseSn: string | undefined): string | undefined {
  return rec.sourceSn == null && HOUSE_PANEL_BARE_ID.test(id) ? houseSn : undefined;
}

/** v1.220.1 — the ids whose condition is read off a panel's pool percent. When the panel answers and that percent is
 *  unreadable (its pool figures missing or in disagreement past the grace hold), these alerts are not computed at all, and
 *  the same answer renews `lastUpdated`: the freshness test passed, and "Resolved: Backup at reserve" was owed with nobody
 *  knowing the pool. `reserve-alarm-blind` says so, but only 15 minutes later. */
const POOL_PERCENT_ID = /^(?:shp2-(?:below|near)-reserve|backup-soc-\d+|forecast-runtime)(?:-|$)/;
function poolPercentUnread(dev: { projection?: unknown } | undefined): boolean {
  const p = dev?.projection as { kind?: string; backupBatPercent?: number | null } | undefined;
  return p?.kind === 'shp2' && p.backupBatPercent == null;
}

/**
 * v1.78.0 — OWNERSHIP HANDOFF detection for the falling-edge resolve push.
 *
 * The v0.44.0 band↔pair dedup makes `backup-soc-<pct>` vanish the moment
 * `soc < reserve+10` — i.e. on a WORSENING transition — because the
 * shp2-near/below-reserve pair takes over as the single on-screen producer. To
 * the falling-edge loop that vanish is indistinguishable from a recovery, so on
 * 2026-08-16 19:22:06 the operator's phone read "Resolved: Backup pool low —
 * 20%" while the pool was actively draining to the 10% floor — and that false
 * all-clear was the last pool push before the critical 10% crossing. (2026-08-05
 * queue item "false all-clear during active drawdown", mechanism finally pinned.)
 *
 * When the vanished id's coverage successor is ACTIVE in the same tick, the
 * story has transferred, not ended: retire the tracked entry normally but send
 * no resolve push. A genuine recovery (soc back above the band with the pair
 * gone) still resolves — the successor is absent then, so this returns null.
 */
/* v1.220.1 — THE OTHER IDS THAT LEAVE THE SET BY GETTING WORSE. Each names one level of a condition, and its producer
 * raises exactly one level at a time, so the step to the next one read as an end: "Resolved: Backup approaching reserve" as
 * the pool reached its reserve, "Resolved: … running hot" as the cells passed the critical line, with the alarm for the
 * worse level only after its own debounce. [the id, the ids that take over, the worst first]; whatever follows the level in
 * the id (device, pack, panel) must be the same. A step DOWN is not here: that alert did end. */
const WORSENED_AS: ReadonlyArray<readonly [RegExp, readonly string[]]> = [
  [/^shp2-near-reserve(-.+)?$/, ['shp2-below-reserve$1']],
  [/^host-(temp|pressure)-warn$/, ['host-$1-crit']],
  [/^(temp-(?:cell|mos|board)|mppt-(?:hv|lv)-temp)-(.+)-warning$/, ['$1-$2-critical']],
  [/^(vdiff|soh)-warn-(.+)$/, ['$1-crit-$2']],
  // Withdrawn when the spread reaches the line it was projected to reach (analytics.ts: only below 50 mV).
  [/^forecast-imbalance-(.+)$/, ['vdiff-crit-$1', 'vdiff-warn-$1']],
  // A device that barely reported and then dropped off the cloud leaves the rate alert's set (index.ts).
  [/^msg-rate-floor-(.+)$/, ['offline-$1', 'offline-spare-$1']],
];
/* v1.158.0 — `forecast-runtime-<SN>` belongs here too. Its producer stops at the floor by
 * construction: analytics.ts gates the projection on `cur > reserve`, while alerts.ts raises
 * shp2-below-reserve on `backupBatPercent <= reserve` — complements on the same field, so the
 * successor is present the instant this id vanishes. Observed 2026-09-13: "Backup at reserve"
 * pushed 21:42:40 and the pool stayed at the floor until 07:55, yet 21:47:43 pushed
 * "Resolved: Projected runtime ~0h 12m to reserve" — a false all-clear at the worst moment. */
export function resolveHandoffOwner(id: string, currentIds: ReadonlySet<string>): string | null {
  // v1.186.0 — a DEGRADED audible channel that goes fully dead yields to the unreachable
  // alert (broadcastDegradedAlert returns null once reachable === false): the condition got
  // worse, so no "Resolved: Audible alarm channel degraded". A genuine recovery (every
  // speaker back, no unreachable alert) still resolves. The ids are broadcastHealth.ts's
  // AUDIBLE_DEGRADED_ALERT_ID / AUDIBLE_UNREACHABLE_ALERT_ID (pinned equal by test/edges.test.ts).
  if (id === 'system-audible-degraded') {
    return currentIds.has('system-audible-unreachable') ? 'system-audible-unreachable' : null;
  }
  // v1.220.1 — a weather product raised to a more dangerous one for the same hazard. The ids carry the product's name, so
  // the watch left the set as the warning entered it, and "Resolved: Freeze Watch" was pushed on 2026-12-22 at 05:00 with
  // the Freeze Warning in force. Which product is a worsening of which: stormHandoff.ts.
  if (id.startsWith(STORM_ID_PREFIX)) return stormSuccessor(id, currentIds);
  for (const [worse, successors] of WORSENED_AS) {
    if (worse.test(id)) return successors.map((s) => id.replace(worse, s)).find((s) => s !== id && currentIds.has(s)) ?? null;
  }
  if (!id.startsWith('backup-soc-') && !id.startsWith('forecast-runtime-')) return null;
  // v1.185.0 — a SECONDARY panel's band (`backup-soc-<pct>-<serial>`) hands off to that panel's
  // own pair (`shp2-below-reserve-<serial>`), never to the house panel's.
  const m = /^backup-soc-\d+(-[A-Za-z0-9]+)$/.exec(id);
  const sfx = m ? m[1] : '';
  if (currentIds.has(`shp2-below-reserve${sfx}`)) return `shp2-below-reserve${sfx}`;
  if (currentIds.has(`shp2-near-reserve${sfx}`)) return `shp2-near-reserve${sfx}`;
  // v1.220.1 — a lower level of the same panel. Only one level is raised at a time, so with two pushed levels above the
  // reserve pair (BATTERY_SOC_LADDER) the step from 60 % to 40 % read "Resolved: Backup pool low — 60%".
  const level = (x: string) => { const l = /^backup-soc-(\d+)(-.+)?$/.exec(x); return l && (l[2] ?? '') === sfx ? Number(l[1]) : null; };
  const from = level(id);
  if (from == null) return null;
  return [...currentIds].filter((x) => (level(x) ?? Infinity) < from).sort((a, b) => level(a)! - level(b)!)[0] ?? null;
}

/** v1.185.0 — two or more panels, and the union roster cannot yet be trusted (see the disarm in
 *  the snapshot loop). */
export function multiPanelRosterUnsound(devices: Record<string, DeviceSnapshot>): boolean {
  const census = shp2Panels(devices).sns;
  if (census.length <= 1) return false;
  return census.some((sn) => {
    const d = devices[sn];
    if (d?.projection?.kind !== 'shp2') return true;
    return !(d.projection.sources ?? []).some((x) => x.isConnected && !!x.sn);
  });
}

/**
 * v1.173.0 — PURE. The live ids whose PHYSICAL pack changed since the last tick (the v1.102.0
 * residency check, extracted so the renumber scenario is unit-testable). A missing serial on
 * either side is never evidence: no change is reported.
 */
export function detectPackResidencyChanges(
  alerts: ReadonlyArray<Pick<Alert, 'id' | 'sourcePackSn'>>,
  tracked: ReadonlyMap<string, { alert: Pick<Alert, 'sourcePackSn'> }>,
): Array<{ id: string; from: string; to: string }> {
  const out: Array<{ id: string; from: string; to: string }> = [];
  for (const a of alerts) {
    const before = tracked.get(a.id)?.alert.sourcePackSn;
    const after = a.sourcePackSn;
    if (before != null && after != null && before !== after) out.push({ id: a.id, from: before, to: after });
  }
  return out;
}

/** v0.76.0 — has this alert ESCALATED above the severity it was last ACTED ON
 *  (dispatched OR queued for the digest)? Pure + exported so the escalation-while-
 *  queued path — a held warning that becomes critical during quiet hours, which the
 *  restart-drop fix's deferred `notified` would otherwise hide — is unit-testable.
 *  An alert never acted on (notifiedSeverity undefined) cannot escalate. */
export function isAlertEscalation(
  prev: { notified: boolean; queued?: boolean; notifiedSeverity?: Severity },
  severity: Severity,
): boolean {
  return (
    (prev.notified || prev.queued === true) &&
    prev.notifiedSeverity != null &&
    sevRank[severity] < sevRank[prev.notifiedSeverity]
  );
}

/** v1.220.2 — PURE. Whether the morning digest may go out at this instant: in its own hour (as always, whatever the quiet
 *  hours), or later on the same site day while the quiet hours are off (the catch-up for an hour that was missed). Never
 *  before its hour, so never on the day after. */
export function digestMayGoOut(nowMs: number, digestHour: number, quiet: [number, number] | null): boolean {
  const h = siteHour(nowMs);
  if (h === digestHour) return true;
  return h > digestHour && !(quiet != null && inQuietWindow(new Date(nowMs), quiet));
}

/** v1.223.0 — PURE. The last evaluation before the quiet hours: the next one (an evaluation and a half on at most) is in them.
 *  Nothing that is not sent in those hours waits at it. The wait of a failed send runs to ten minutes, so one that ran past 23:00
 *  left a push or a "Resolved" for the morning, and the digest of the day for the next one, with the channel back at 22:51. */
export function lastPassBeforeQuiet(nowMs: number, quiet: [number, number] | null): boolean {
  return quiet != null && !inQuietWindow(new Date(nowMs), quiet) && inQuietWindow(new Date(nowMs + 3 * PUSH_RETRY_EARLY_MS), quiet);
}

/** Parse "22-06" into [22, 6]; "" / invalid → null (feature off). Exported for tests. */
export function parseQuietHours(s: string): [number, number] | null {
  const m = s.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || start > 23 || end < 0 || end > 23) return null;
  return [start, end];
}

/** Exported for tests. v1.191.0 (T15) — the hour is the SITE hour (siteTime.ts), not the host's
 *  `getHours()`: broadcast.ts judges its audible quiet hours through this same function. */
export function inQuietWindow(now: Date, window: [number, number]): boolean {
  const h = siteHour(now.getTime());
  const [start, end] = window;
  if (start === end) return false;
  if (start < end) return h >= start && h < end;
  // wrap past midnight
  return h >= start || h < end;
}

/** Cluster alerts by (Core, Pack) or by Category-on-Core thermal cascade. Exported for tests. */
export function buildIncidents(alerts: Alert[]): Incident[] {
  const byPack = new Map<string, Alert[]>();   // "core{N}.pack{M}"
  const byCore = new Map<number, Alert[]>();
  const orphans: Alert[] = [];

  for (const a of alerts) {
    if (a.coreNum != null && a.packNum != null) {
      const k = `core${a.coreNum}.pack${a.packNum}`;
      const arr = byPack.get(k) ?? [];
      arr.push(a); byPack.set(k, arr);
    } else if (a.coreNum != null) {
      const arr = byCore.get(a.coreNum) ?? [];
      arr.push(a); byCore.set(a.coreNum, arr);
    } else {
      orphans.push(a);
    }
  }

  const incidents: Incident[] = [];
  // Pack-scoped incident: 2+ alerts on the same pack
  for (const [key, arr] of byPack) {
    if (arr.length < 2) {
      // single-alert "incident" still represents but with scope=pack
      const a = arr[0];
      incidents.push({
        id: `inc-${key}`, severity: a.severity, scope: 'pack',
        coreNum: a.coreNum ?? null, packNum: a.packNum ?? null,
        category: a.category, title: a.title, device: a.device,
        alertCount: 1, alertIds: [a.id], topAlertTitle: a.title, detail: a.detail,
      });
      continue;
    }
    arr.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
    const top = arr[0];
    const cats = new Set(arr.map((a) => a.category));
    incidents.push({
      id: `inc-${key}`, severity: top.severity, scope: 'pack',
      coreNum: top.coreNum ?? null, packNum: top.packNum ?? null,
      category: cats.size === 1 ? top.category : 'Mixed',
      title: `${arr.length} concurrent alerts on Core ${top.coreNum} · Pack ${top.packNum}`,
      device: top.device,
      alertCount: arr.length, alertIds: arr.map((a) => a.id),
      topAlertTitle: top.title,
      detail: `Lead alert: ${top.title}. ${arr.length - 1} other simultaneous condition${arr.length - 1 === 1 ? '' : 's'} on the same pack — ${arr.slice(1).map((a) => a.title).join('; ')}.`,
    });
  }
  // Core-scoped incident: 2+ alerts on the same Core w/ no pack (e.g. MPPT + AC-out)
  for (const [coreNum, arr] of byCore) {
    if (arr.length < 2) {
      const a = arr[0];
      incidents.push({
        id: `inc-core${coreNum}-${a.id}`, severity: a.severity, scope: 'core',
        coreNum, packNum: null,
        category: a.category, title: a.title, device: a.device,
        alertCount: 1, alertIds: [a.id], topAlertTitle: a.title, detail: a.detail,
      });
      continue;
    }
    arr.sort((a, b) => sevRank[a.severity] - sevRank[b.severity]);
    const top = arr[0];
    const cats = new Set(arr.map((a) => a.category));
    const cascadeLabel = cats.size === 1 && top.category === 'Thermal'
      ? `Thermal cascade on Core ${coreNum}`
      : `${arr.length} concurrent alerts on Core ${coreNum}`;
    incidents.push({
      id: `inc-core${coreNum}`, severity: top.severity, scope: 'core',
      coreNum, packNum: null,
      category: cats.size === 1 ? top.category : 'Mixed',
      title: cascadeLabel, device: top.device,
      alertCount: arr.length, alertIds: arr.map((a) => a.id),
      topAlertTitle: top.title,
      detail: `Lead alert: ${top.title}. ${arr.length - 1} other simultaneous condition${arr.length - 1 === 1 ? '' : 's'} on the same Core — ${arr.slice(1).map((a) => a.title).join('; ')}.`,
    });
  }
  // System-scoped: orphans (no core/pack), pass through as 1-alert incidents
  for (const a of orphans) {
    incidents.push({
      id: `inc-system-${a.id}`, severity: a.severity, scope: 'system',
      coreNum: null, packNum: null,
      category: a.category, title: a.title, device: a.device,
      alertCount: 1, alertIds: [a.id], topAlertTitle: a.title, detail: a.detail,
    });
  }
  // Sort: severity, then alert count desc
  incidents.sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || b.alertCount - a.alertCount);
  return incidents;
}

export interface AlertMonitor {
  stop: () => void;
  getConfig: () => NotifyConfig;
  sendTest: () => Promise<void>;
  stats: () => {
    tracked: number;
    sentSinceStart: number;
    quietQueued: number;
    /** v1.186.0 — completed evaluate passes since start. */
    evalPasses: number;
    /** v1.186.0 — each worker/NWS alert feed: warm, value age, carrying its last good value. */
    alertFeeds: Array<{ name: string; warm: boolean; ageMs: number | null; carrying: boolean; lastError: string | null; carryEpisodes: number }>;
  };
  /** v1.90.0 (B5) — the CURRENT live alert ids, read-only. The reconnect audit
   *  measures "offline alert resolved" against the real tracked set. */
  activeAlertIds: () => string[];
  /** v1.187.3 (review) — since when every pass has published a set a green can be trusted from
   *  (alertSetTrusted), stamped at the publish; null while the latest pass's set is not one. The
   *  broadcast measures a post-restart recovery's dwell from it (broadcast.isRestartRecovery). */
  alertSetSettledSince: () => number | null;
  history: () => ClearedAlert[];
  incidents: () => Incident[];
  telemetry: () => AlertActionStats[];
  /** v1.221.0 — where "Reserve alarm blind" reads what a pool's SoC ladder was last fed (socLadders.ts feedOf; index.ts
   *  binds it once the ladders exist, which is after the monitor). Until it is set the alarm words the ladder by the
   *  snapshot alone. */
  setLadderFeedSource: (feedOf: ((panelSn: string) => LadderFeed | null) | null) => void;
}

/* ─── v0.15.21 — notified-state persistence across restarts ──────────────
 * The startup-seed (`notified: firstRun`) only protects alerts visible on the
 * FIRST tick. Learned/analytics alerts take ~1–2 min to warm after a boot, so
 * an alert that was active-and-notified before a restart looked like a fresh
 * rise once analytics warmed — observed Jun 12: the same "[Medium] Projected
 * battery dip below reserve" push re-sent 100 s after a restart. Persist the
 * notified set so a restart never re-pushes a still-active alert. */

/** Entries older than this are dropped at load (the event is long over). */
export const NOTIFY_STATE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
/** v0.80.0 — a record for a STILL-ACTIVE notified alert is timestamp-refreshed
 *  once it is older than this, so a long-lived alert (a >25 h cloud wedge — a
 *  documented real event for this fleet) never TTL-drops its proof-of-delivery
 *  across one of this host's ~daily reboots, which would strand its "Resolved:"
 *  card. Half the TTL: at most one extra sidecar write every 12 h per alert,
 *  while records for alerts that genuinely vanished still expire at 24 h. */
export const NOTIFY_STATE_REFRESH_MS = NOTIFY_STATE_MAX_AGE_MS / 2;
/** Learned alerts absent during this post-boot window are warm-up, not
 *  recovery — hold their falling edge so a restart can't emit a premature
 *  "Resolved" (observed 25 s after a boot, before analytics had warmed). */
export const LEARNED_RESOLVE_GRACE_MS = 10 * 60 * 1000;
/** v1.220.1 — the morning digest waits for an alert not evaluated since a restart only while this much of its hour is left:
 *  one that misses its hour is a day late. */
const DIGEST_LATEST_WAIT_MS = 5 * 60 * 1000;

/** v0.80.0 — persisted notify-state record. Legacy files stored a bare
 *  epoch-ms number; the record now also carries whether the push was actually
 *  DELIVERED (`sent` — false for a policy-suppressed dispatch, which must not
 *  rehydrate into a "Resolved:"-owing pushSent) and the severity it was
 *  notified at (`sev` — so the owed-resolve rule survives a restart even when
 *  the alert has downgraded below minSeverity by clear time). A legacy number
 *  loads as {ts, sent: true}: pre-v0.80 records cannot distinguish suppressed,
 *  and treating them as delivered matches the pre-upgrade resolve behavior. */
export interface NotifyRecord {
  ts: number;
  sent: boolean;
  sev?: Severity;
  /** v1.3.0 — the alert's human title, so a boot-time orphan resolve (see
   *  `orphanedNotifiedIds`) can name what cleared instead of emitting an anonymous
   *  "Resolved:". Absent on pre-v1.3.0 records; the HA channel ignores the title on a
   *  dismiss anyway, so a legacy record still retires its card correctly. */
  title?: string;
  /**
   * v1.140.0 — the alert's source device SN, persisted so the boot orphan sweep
   * can ask whether that device is evaluable. `fallingEdgeFrozenByEvidence`
   * falls back to scanning the id, which returns null for `shp2-src-err-<slot>`,
   * `shp2-src-hw-<slot>`, `shp2-below-reserve`, `shp2-near-reserve` and
   * `backup-soc-<pct>` — the alarm data source's OWN alerts, and the same
   * SN-less hole v1.78.0 closed once for the live path. Absent on older records.
   */
  sourceSn?: string;
  /**
   * v1.220.1 — it was pushed, a worse alert took over (resolveHandoffOwner), and its "Resolved:" is owed once that one has
   * ended too. Written with `sent: false`: v1.220.0 does not know this field, and on `sent: true` its boot sweep would send
   * the "Resolved:" while the worse alert stands. Read through `recordDelivered`.
   */
  owed?: boolean;
  /** v1.223.0 — the morning digest listed it as a critical, and `sev` is lower (TrackedAlert.listedCritical). */
  listedCritical?: true;
}

/** v1.220.1 — PURE. The alert of this record reached the phone: its card may be up, and its end is owed. */
export const recordDelivered = (r: NotifyRecord | undefined): boolean => r != null && (r.sent || r.owed === true);

export function loadNotifiedState(path: string, nowMs = Date.now()): Map<string, NotifyRecord> {
  const out = new Map<string, NotifyRecord>();
  try {
    if (!existsSync(path)) return out;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    const cutoff = nowMs - NOTIFY_STATE_MAX_AGE_MS;
    for (const [id, v] of Object.entries(raw)) {
      if (typeof v === 'number' && v > cutoff) {
        out.set(id, { ts: v, sent: true }); // legacy shape (pre-v0.80)
      } else if (v !== null && typeof v === 'object') {
        const r = v as { ts?: unknown; sent?: unknown; sev?: unknown; title?: unknown; sourceSn?: unknown; owed?: unknown; listedCritical?: unknown };
        if (typeof r.ts === 'number' && r.ts > cutoff) {
          out.set(id, {
            ts: r.ts,
            sent: r.sent === true,
            sev: r.sev === 'critical' || r.sev === 'warning' || r.sev === 'info' ? r.sev : undefined,
            ...(typeof r.title === 'string' ? { title: r.title } : {}),
            ...(typeof r.sourceSn === 'string' ? { sourceSn: r.sourceSn } : {}),
            ...(r.owed === true ? { owed: true } : {}),
            ...(r.listedCritical === true ? { listedCritical: true as const } : {}),
          });
        }
      }
    }
  } catch {
    /* corrupt → start fresh */
  }
  return out;
}

export function saveNotifiedState(path: string, state: Map<string, NotifyRecord>): void {
  try {
    atomicWriteFileSync(path, JSON.stringify(Object.fromEntries(state)));
  } catch {
    /* best effort — losing this just risks one duplicate push after a crash */
  }
}

/** v0.85.0 — cleared-alert history persistence (exported + pure I/O for tests,
 *  mirroring loadNotifiedState/saveNotifiedState). A bounded, newest-first array
 *  in a JSON sidecar; survives restarts so the operator can reconstruct what
 *  fired and cleared even across the daily Pi power cut. `load` validates each
 *  record (drops garbage / non-arrays / a corrupt file; v1.187.1: a row whose
 *  alert id or severity is not a string) and caps to `max`;
 *  `save` is atomic and best-effort (history is observability, never gates a
 *  live alarm). */
export function loadClearedLog(path: string, max: number): ClearedAlert[] {
  const out: ClearedAlert[] = [];
  try {
    if (!existsSync(path)) return out;
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!Array.isArray(raw)) return out;
    for (const c of raw) {
      const rec = c as Partial<ClearedAlert>;
      // v1.187.1 (log review) — the alert's id and severity must be strings: the ledger's eviction
      // and warranty-evidence tiers read them on every clear at the cap, and a row without them (a
      // hand-edited or corrupt file; the monitor never writes one) threw there, every tick.
      if (
        rec && typeof rec === 'object' &&
        rec.alert && typeof rec.alert === 'object' &&
        typeof rec.alert.id === 'string' && typeof rec.alert.severity === 'string' &&
        Number.isFinite(rec.raisedAt) && Number.isFinite(rec.clearedAt)
      ) {
        out.push(rec as ClearedAlert);
        if (out.length >= max) break;
      }
    }
  } catch {
    /* corrupt / missing → start fresh */
  }
  return out;
}

export function saveClearedLog(path: string, logArr: ClearedAlert[], max: number): void {
  try {
    atomicWriteFileSync(path, JSON.stringify(logArr.slice(0, max)));
  } catch {
    /* best effort — history is non-critical */
  }
}

/**
 * v1.66.0 — `warn` exists so a genuine notify-DELIVERY failure lands at level >= 40
 * instead of info. Every line in this module used to log at info via the single `log`
 * sink, so the standard triage ritual (scan the add-on log for level >= 40) returned a
 * clean bill of health even when the alarm's only non-audible escape path was failing.
 * Same defect, same fix, same shape as startMqtt (ecoflow/mqtt.ts, v1.3.1).
 *
 * Deliberately NOT promoted: the per-tick analytics catches (forecast / storm-prep /
 * curtailment / alert-signals / telemetry-replay). Those fire on transient upstream
 * hiccups while the fleet is perfectly healthy, and flooding level 40 with them would
 * destroy the very signal this change exists to create.
 */
/** v1.69.0 — process start, for the telemetry-blind boot grace. */
const PROCESS_BOOT_MS = Date.now();

/**
 * v1.186.0 — the monitor's external inputs that tests replace. Production passes none of these
 * but `maintenance`: the analytics singleton, the NWS storm-prep fetch and the real feature capture.
 */
export interface AlertMonitorDeps {
  analytics?: Pick<AnalyticsClient, 'report'>;
  stormPrep?: (devices: Record<string, DeviceSnapshot>) => Promise<Alert[]>;
  captureLrFeatures?: typeof captureLrFeatures;
  /** A delivery channel standing in for the HA one; supplying it counts as configured. */
  send?: typeof sendNotification;
  /** v1.186.0 — overrides BOOT_HYDRATION_MAX_MS. */
  bootHydrationMaxMs?: number;
  /**
   * v1.197.0 — the maintenance windows (maintenanceWindow.ts; index.ts passes its controller). Each
   * tick stamps every alert a window holds (applyMaintenanceMute, after the roster mute, on both
   * publishes), then hands the final set to `observe`, which steps the windows and ends what is due.
   * `heldUnpushed` keeps a held alert out of the boot seed (bootSeedNotified). Absent: nothing is shelved.
   */
  maintenance?: Pick<MaintenanceController, 'windows' | 'observe' | 'heldUnpushed'>;
}

export function startAlertMonitor(
  store: SnapshotStore,
  recorder: Recorder,
  log: (m: string) => void,
  warn: (m: string) => void = log,
  deps: AlertMonitorDeps = {},
): AlertMonitor {
  // v1.187.1 — a defective-pack record retired by computeAlerts is logged through the warn sink: a
  // timestamped line at level 40 in the structured log (defectivePackLatch.retireWarn).
  setDefectivePackRetireLog(warn);
  // v1.187.10 (log review 10-03) — the NWS storm-alert client logs its transitions (first answer,
  // event-set change, outage, carry limit at warn, recovery) through the monitor's sinks; every
  // caller used to pass no logger, so no storm-alert fetch ever reached the journal.
  setNwsLog(log, warn);
  // v1.208.0 — the pool-out tracker (the store folds each panel body) reads this pool's own grid verdict at that
  // body: the same resolver the reserve alarms read, on the store's live map.
  store.setPoolOutGridSource((sn) => poolOutGridVerdict(livePoolGridBackstop(store.get().devices, sn)));
  let cfg = loadNotifyConfig();
  // v1.221.0 — the ladders' own account of what each reads, for the alert that says it (ConnectivityContext.ladderFeedOf).
  // Set by setLadderFeedSource: the ladders start after the monitor.
  let ladderFeedOf: ((panelSn: string) => LadderFeed | null) | null = null;
  const send = deps.send ?? sendNotification;
  const channelConfigured = (): boolean => deps.send != null || isConfigured(cfg);
  const tracked = new Map<string, TrackedAlert>();
  const clearedLog: ClearedAlert[] = [];
  const telemetry = new Map<string, AlertActionStats>();
  const quietQueue: Alert[] = [];
  /** v1.130.0 — ids restored from digest-queue.json, whose in-memory `queued` flag
   *  this process never set. They are still held. */
  const rehydratedHolds = new Set<string>();
  // v1.75.0 — alerts that were HELD for the digest and then self-resolved
  // before it fired. The 08-06 5h15m tri-Core starvation queued at 23:56, cleared
  // at 05:11, and the 06:00 digest said "nothing to send" — a five-hour event the
  // operator never saw. Visibility must survive self-resolution; dedup must not
  // (these entries are informational and stamp NO notified-record, preserving the
  // v0.97.0 re-fire-suppression fix this section coexists with).
  // v1.220.1 — the ended episodes, apart from the queue, which holds only alerts that stand. One slot carried both, and a
  // critical that ended at 01:30 was overwritten by a warning of the same id at 03:00. One per id: the most severe, and of
  // equals the latest (noteOvernightEnd).
  const overnightResolved = new Map<string, OvernightEnd>();
  /** v1.220.1 — pushed alerts that were handed off to a worse one (resolveHandoffOwner). Their "Resolved:" was withheld, not
   *  waived: it is the only thing that dismisses the card, so it goes out once the worse one has ended too. Each keeps its
   *  notify-state record meanwhile, which is how the debt survives a restart (the boot sweep puts it back here).
   *  v1.220.2 — the same debt for an end that waits for the quiet hours to pass, and for a "Resolved:" whose send failed
   *  (at the alert's end, at the boot sweep, or at a retry here: the record is dropped only once a send has not failed).
   *  A new episode of the same id does not touch it until it has been announced: then its card has replaced the old one, and
   *  its own end closes both (`takeOverCard`). Until then the two are kept apart. An entry that carried the debt from its
   *  rise had the old episode's severity, and in the night an end that waited for 05:00. */
  const owedAfterHandoff = new Map<string, Alert>();
  /** v1.220.2 — the owed energy-source errors whose slot has read a FAULT again since the debt began. By the debt's own
   *  object, so a new debt of the same id starts clean. */
  const owedFaultSeen = new WeakSet<Alert>();
  /** v1.220.3 — of those, the ones whose slot the answering panel has left unread since that fault: since when, without a
   *  break (a dark panel, a fault or a clear reading ends the count). After SRC_ERR_UNREAD_END_MS the debt is closed with
   *  "Ended" (srcErrOwedUnreadNotice), as a standing alarm is: it used to keep the card up until a clear reading or a restart. */
  const owedUnreadSince = new WeakMap<Alert, number>();
  /** v1.220.3 — AN END WHOSE SEND FAILED WAITS BEFORE ITS NEXT TRY, as a push does (pushRetryDelayMs: 20 s, doubling to 10
   *  minutes). An owed "Resolved" was tried at every evaluation with a WARN line each time (180 an hour, in a log ring of
   *  about 4,000 lines that is the evidence for incidents), and twice in the evaluation of its end. By the alert's own
   *  object, as owedFaultSeen: the entry of a tracked alert becomes the debt's, and a new debt of the id starts its waits again. */
  const endRetry = new WeakMap<Alert, { failed: number; atMs: number }>();
  // No wait holds at the last evaluation before the quiet hours (lastPassBeforeQuiet): no end is sent in them, so a wait that
  // ran past 23:00 left the "Resolved" for 05:00 though the channel was back, and the card of an alert that had ended stood
  // all night. v1.220.2 tried at every evaluation, and delivered it.
  // The evaluation that tried an end and failed still waits (endTriedAtMs): its owed loop does not send it a second time.
  const endTriedAtMs = new WeakMap<Alert, number>();
  const endWaits = (a: Alert, nowMs: number): boolean => {
    if (!(nowMs < (endRetry.get(a)?.atMs ?? 0))) return false;
    if (endTriedAtMs.get(a) === nowMs) return true;
    return !lastPassBeforeQuiet(nowMs, QUIET_WINDOW);
  };
  const noteEndTry = (a: Alert, failed: boolean, nowMs: number): void => {
    if (!failed) { endRetry.delete(a); return; }
    const tries = (endRetry.get(a)?.failed ?? 0) + 1;
    endRetry.set(a, { failed: tries, atMs: nowMs + pushRetryDelayMs(tries) });
    endRetry.get(a)!.atMs -= END_RETRY_EARLY_MS; // due at the evaluation its wait names, as a push's next try is
    endTriedAtMs.set(a, nowMs);
  };
  /** v1.220.2 — an inverter error code id whose Core reports a code that is not raised yet (inside its debounce, so not in
   *  `tracked`): no "Resolved … (condition cleared)" is said of a Core that reads a fault now. */
  const dpuErrCodeUnraised = (id: string): boolean => id.startsWith('dpu-err-') && store.dpuErrOnset(id.slice('dpu-err-'.length)) != null;
  const owedFromRecord = (id: string, rec: NotifyRecord): Alert => ({
    id, severity: rec.sev ?? 'warning', category: 'Connectivity', device: '', title: rec.title ?? id, detail: rec.title ?? id, sourceSn: rec.sourceSn,
  });
  const takeOverCard = (t: { pushSent?: boolean }, id: string): void => { if (owedAfterHandoff.delete(id)) t.pushSent = true; };
  let currentIncidents: Incident[] = [];
  let sentSinceStart = 0;
  let firstRun = true;
  /** v1.3.0 — boot-time orphan reconcile (see orphanedNotifiedIds); runs once, after warm-up. */
  const bootMs = Date.now();
  let orphanSweepDone = false;
  /** v1.140.0 — quiet-hours hold is now reachable every tick; log it once per window. */
  let quietHoldLogged = false;
  /** v1.220.3 — the records the boot sweep has READ as ended while its "Resolved:" waits for the quiet hours to pass (the
   *  record is unchanged on file meanwhile). An alert of one of them that stands again before the sweep has run is a new
   *  episode, not the one that was pushed (the rising edge). In memory only: after a restart the sweep reads again. */
  const sweepReadEnded = new Set<string>();
  /** v1.140.0 — orphan ids already announced as held, so each logs once. */
  const heldOrphanLogged = new Set<string>();
  /** v1.220.2 — the held orphans whose hold-deadline notice failed to send: kept on file and tried again (said once). */
  const deadlineNoticeFailed = new Set<string>();
  /** v1.220.3 — and the wait before the next try of each (pushRetryDelayMs): how many sends failed, and the earliest next try. */
  const deadlineNoticeRetry = new Map<string, { failed: number; atMs: number }>();
  /** v1.143.0 — the boot reconcile outcome is logged once, run or no-op. */
  let orphanReconcileLogged = false;
  /** heldByChargeWrite — whether the money detectors last measured past a held write (logged on change). */
  let moneyHeldLogged = false;
  /** v1.220.2 — the site day whose digest is settled (sent, or nothing to send): on file with the queue, so a restart
   *  neither sends it again nor waits for tomorrow. The waits between tries after its hour are pushRetryDelayMs. */
  let lastDigestDay: string | null = null;
  let digestFailedSends = 0;
  let digestRetryAtMs = 0;
  let digestWaitLogged = false; // v1.220.1
  /** v1.95.0 — consecutive ticks a DPU has been absent from a non-empty SHP2 roster. */
  const offPanelStreak = new Map<string, number>();
  /** v1.187.1 (review) — a non-empty panel roster has been read in this process (rosterMuteUnsettledSns). */
  let panelRosterSeen = false;
  const monitorStartMs = Date.now();

  // v0.15.21 — notified-state persistence (see loadNotifiedState above).
  const notifyStatePath =
    process.env.NOTIFY_STATE_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'notify-state.json');
  const persistedNotified = loadNotifiedState(notifyStatePath);
  if (persistedNotified.size > 0) {
    log(`notify: rehydrated ${persistedNotified.size} already-notified alert(s) from ${notifyStatePath}`);
  }
  const persistNotified = () => saveNotifiedState(notifyStatePath, persistedNotified);
  /** v1.220.2 — a "Resolved:" whose send FAILED at the falling edge is a debt like one withheld at a hand-off: the owed loop
   *  tries it again at each evaluation, and the record goes back on file in the owed form, so a restart during the outage
   *  of the push channel still closes the card (the next start's boot sweep), and no new episode is silenced by it. */
  const oweFailedResolve = (id: string, t: TrackedAlert, nowMs: number): void => {
    noteEndTry(t.alert, true, nowMs); // v1.220.3 — the owed loop of this same evaluation does not try it a second time
    owedAfterHandoff.set(id, t.alert);
    persistedNotified.set(id, { ts: nowMs, sent: false, owed: true, sev: t.notifiedSeverity ?? t.alert.severity, title: t.alert.title, sourceSn: t.alert.sourceSn, listedCritical: t.listedCritical });
    persistNotified();
  };
  // v1.220.2 — what the process before this one left on file about each alert's push (bootUnannounced). Beside the
  // notify-state file, with no override of its own (no new environment read: test/processEnvRatchet.test.ts).
  const pushPendingPath = notifyStatePath.replace(/(\.json)?$/, '-pending.json');
  const priorPush = loadPushPending(pushPendingPath);
  const priorPushFromOne = loadPushPendingFromOne(pushPendingPath); // v1.220.3 — which of its 1s v1.220.2 would not have put back as a failed hold
  let pushPendingOnDisk: string | null = null;
  // v1.187.0 (log review) — the on-peak idle-pool notice's once-per-day promise survives a restart:
  // the day it last fired is restored here and written on each change (peakGridDraw.ts).
  const idlePoolStatePath =
    process.env.IDLE_POOL_STATE_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'idle-pool-state.json');
  restoreIdlePoolFiredDay(loadIdlePoolFiredDay(idlePoolStatePath));
  let idlePoolFiredDayOnDisk = idlePoolFiredDay();
  // v1.187.1 — the end-of-charge knee sessions survive a restart: each pack's clocks are restored
  // here, before the first computeAlerts, by the in-process gap rule (alerts.ts
  // restoreVdiffKneeSessions), and written on each change after it. Main thread, like the knee map.
  const vdiffKneeStatePath =
    process.env.VDIFF_KNEE_STATE_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'vdiff-knee-state.json');
  let vdiffKneeOnDisk = restoreVdiffKneeSessions(vdiffKneeStatePath, Date.now(), log);
  // v1.187.20 (review) — the host-pressure warning's episode (onset, audible latch) survives a
  // restart: read here, before the first computeAlerts, and carried to the first vitals assessment
  // (alerts.ts restoreHostPressureEpisode); written after each evaluation. Main thread, like the holder.
  const hostPressureStatePath =
    process.env.HOST_PRESSURE_STATE_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'host-pressure-state.json');
  let hostPressureOnDisk = restoreHostPressureEpisode(hostPressureStatePath, Date.now(), log);
  // v1.219.0 — the panel-slot battery temperature episodes and their transition records survive a restart: read here,
  // before the first computeAlerts (panelSlotTemp.ts restorePanelSlotTemp), written after each evaluation that changed
  // them. A restored episode holds until a counted reading confirms or clears it. Main thread, like the holder. The
  // path follows the DB with no override of its own (no new environment read: test/processEnvRatchet.test.ts).
  const panelSlotTempStatePath = resolve(process.cwd(), config.dbPath, '..', 'panel-slot-temp.json');
  restorePanelSlotTemp(panelSlotTempStatePath, Date.now(), log);
  // v1.86.0 — the digest's MATERIAL survives restarts. On 2026-08-17 the
  // 04:30/04:52 deploys destroyed the in-memory quietQueue + overnightResolved,
  // three overnight fires left zero trace, and the empty-queue digest returned
  // silently. Persist both (atomic sidecar) on every mutation; rehydrate at
  // boot. bootSeedNotified stays untouched (removing its firstRun seeding
  // risks restart re-push storms); rehydration makes the seeding irrelevant
  // for held alerts because their queue entries return with it.
  const digestStatePath =
    process.env.DIGEST_STATE_PATH ?? resolvePath(process.cwd(), config.dbPath, '..', 'digest-queue.json');
  const persistDigestState = () => {
    try {
      atomicWriteFileSync(digestStatePath, JSON.stringify({
        queue: quietQueue,
        resolved: [...overnightResolved.entries()],
        digestDay: lastDigestDay,
      }));
    } catch { /* best-effort; a failed persist degrades to pre-v1.86 behavior */ }
  };
  const rehydrateDigestState = () => {
    try {
      if (!existsSync(digestStatePath)) return;
      const raw = JSON.parse(readFileSync(digestStatePath, 'utf8'));
      if (typeof raw?.digestDay === 'string') lastDigestDay = raw.digestDay; // v1.220.2
      if (Array.isArray(raw?.queue)) {
        for (const a of raw.queue as Alert[]) {
          if (a && typeof a.id === 'string' && !quietQueue.some((q) => q.id === a.id)) {
            quietQueue.push(a);
            rehydratedHolds.add(a.id);   // v1.130.0 — see the `pending` filter
          }
        }
      }
      if (Array.isArray(raw?.resolved)) {
        for (const [id, rec] of raw.resolved as Array<[string, OvernightEnd]>) {
          if (typeof id !== 'string' || !rec || typeof rec.clearedAt !== 'number') continue;
          // v1.220.1 — a file written before then keeps the ended alert in its queue: it moves to its record.
          const heldAt = rec.alert == null ? quietQueue.findIndex((q) => q.id === id) : -1;
          const alert = rec.alert ?? quietQueue[heldAt];
          if (alert == null) continue;
          if (heldAt >= 0) { quietQueue.splice(heldAt, 1); rehydratedHolds.delete(id); }
          overnightResolved.set(id, { ...rec, alert });
        }
      }
      if (quietQueue.length || overnightResolved.size) {
        log(`notify: rehydrated digest state — ${quietQueue.length} held alert(s), ${overnightResolved.size} resolved-overnight record(s)`);
      }
    } catch { /* corrupt sidecar = start empty, exactly pre-v1.86 behavior */ }
  };
  rehydrateDigestState();
  /** v1.220.1 — put the episode standing now in the digest's queue: one entry per id.
   *  v1.223.0 — the most severe one, as the digest's line says of itself (asItStands): a critical whose push failed at 22:45 and that was
   *  tried again at 22:47 as the warning it had eased to was listed as "[High]", and nothing said a critical had been missed. */
  const holdForDigest = (a: Alert): void => {
    const queuedAt = quietQueue.findIndex((q) => q.id === a.id);
    if (queuedAt < 0) quietQueue.push(a);
    else if (sevRank[a.severity] <= sevRank[quietQueue[queuedAt]!.severity]) quietQueue[queuedAt] = a;
  };
  /** v1.220.1 — a held episode ended: out of the queue, onto the record the digest reports it from. */
  const noteOvernightEnd = (id: string, live: Alert, end: Omit<OvernightEnd, 'alert'>): void => {
    const heldAt = quietQueue.findIndex((q) => q.id === id);
    const alert = heldAt >= 0 ? quietQueue.splice(heldAt, 1)[0] : live;
    // v1.223.0 — one record per id, and one more for an episode whose own push FAILED: the evening's critical that never arrived was replaced
    // here by the same alert's next episode of the night, held and over as usual, and the digest said nothing of it.
    const key = end.pushFailed === true ? `${id} (push failed)` : id;
    const earlier = overnightResolved.get(key);
    if (earlier == null || sevRank[alert.severity] <= sevRank[earlier.alert.severity]) overnightResolved.set(key, { alert, ...end });
    rehydratedHolds.delete(id);
    persistDigestState(); // v1.86.0
  };
  /** v1.208.0 — an alert whose push has been settled (sent, or kept on screen by policy) after it was held: its retry
   *  clock is cleared and it leaves the digest's queue, in memory and on file. Left in the queue file, a restart before
   *  the digest restored it as a hold, and the 07:00 digest listed it as "held overnight" though it had been delivered.
   *  v1.220.1 — for every alert that was sent, not only one pushed at any hour: a hold restored after a night restart was
   *  pushed after 05:00 and listed as held at 06:00. */
  const dropDeliveredHold = (t: TrackedAlert, id: string): void => {
    t.failedSends = undefined;
    t.pushMissed = undefined;
    t.retryAtMs = undefined;
    if (t.earlierHold === true && t.alert.pushInQuietHours !== true) return; // the hold is not this episode's: the digest owes it
    t.queuedRehydrated = undefined;
    const heldAt = quietQueue.findIndex((q) => q.id === id);
    if (heldAt >= 0) quietQueue.splice(heldAt, 1);
    if (rehydratedHolds.delete(id) || heldAt >= 0) persistDigestState();
  };

  // v0.85.0 — cleared-alert history persistence. The in-memory clearedLog was
  // wiped on every restart, so on a host that power-cycles daily the operator
  // lost the record of what fired and cleared — the exact thing they need to see
  // "what happened" when the audible channel was down. Persist it to a bounded
  // JSON sidecar (newest-first), seed it on boot, rewrite on each qualifying
  // clear. Best-effort throughout: alert HISTORY is observability, never gates a
  // live alarm.
  // v1.12.0 (review F19) — 500 spanned only 5.7 days: learned-noise families
  // (peer-temp etc.) churn ~90 clears/day and a plain FIFO evicted EVERY genuinely
  // significant event — the log held 0 criticals despite 114 critical-family rises
  // in 30 days. Raised the cap AND made eviction severity-aware (below): the
  // operator's only persisted "what fired and cleared" record must not be amputated
  // by the same noise the auto-silencer merely mutes from push.
  // v1.14.0 — envNum is NaN-safe: `Math.max(50, Number('1,500'))` was NaN, which
  // disabled trimming AND made saveClearedLog's slice(0, NaN) persist an empty
  // array — one malformed env var atomically wiped the forensic sidecar.
  const CLEARED_LOG_MAX = envNum(process.env.CLEARED_LOG_MAX, 1500, 50);
  // v1.14.0 — eviction consults the auto-tune family flags: a warning-severity
  // record from a family the tuner has already judged chronic noise evicts before
  // a genuine warning, and criticals only ever evict when the log is ALL criticals.
  const evictOldestCleared = () =>
    pruneOldestNonSignificant(clearedLog, (e) => {
      const t = telemetry.get(familyOf(e.alert?.id ?? ''));
      return t != null && (t.warningDemotedToInfo || t.downgradedSilenced || t.chronicNoiseSilenced);
    });
  const clearedLogPath =
    process.env.CLEARED_LOG_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'cleared-alerts.json');
  for (const c of loadClearedLog(clearedLogPath, CLEARED_LOG_MAX)) clearedLog.push(c);
  if (clearedLog.length > 0) {
    // v1.144.0 — SAY HOW FAR BACK IT REACHES. The ledger rehydrated at exactly
    // 1500 on all ten boots of a 52.5 h window, which is CLEARED_LOG_MAX — i.e.
    // it is saturated and silently dropping its oldest rows. At the measured
    // ~90 clears/day that is roughly 17 days of forensic reach, not the 30 the
    // surrounding code talks in, and "exactly the cap" is only recognisable as
    // saturation if you happen to know the cap. The oldest retained record's age
    // makes it observable instead of inferred.
    const oldest = clearedLog.reduce<number | null>(
      (acc, c) => (Number.isFinite(c.clearedAt) ? (acc == null || c.clearedAt < acc ? c.clearedAt : acc) : acc),
      null,
    );
    const reach = oldest != null ? ` — oldest retained ${(Date.now() - oldest) / 86_400_000 < 1 ? '<1' : Math.round((Date.now() - oldest) / 86_400_000)}d old` : '';
    // v1.187.10 — and say what a new clear evicts (clearedLedgerCapNote), not only that rows go.
    const saturated = clearedLog.length >= CLEARED_LOG_MAX ? clearedLedgerCapNote(clearedLog, CLEARED_LOG_MAX, Date.now()) : '';
    log(`alerts: rehydrated ${clearedLog.length} cleared-alert record(s) from ${clearedLogPath}${reach}${saturated}`);
  }
  const persistClearedLog = () => saveClearedLog(clearedLogPath, clearedLog, CLEARED_LOG_MAX);

  // v1.191.0 (S3a) — the three read through their config.ts rows, each with the rule it had here:
  // NOTIFY_QUIET_HOURS parsed as HH-HH ('22-06' when absent, a malformed value is no window),
  // CRITICAL_BREAKS_QUIET_HOURS true for 'true' or '1', NOTIFY_DIGEST_HOUR a bare Number() (7 when absent).
  const QUIET_WINDOW = option<[number, number] | null>('NOTIFY_QUIET_HOURS');
  // v0.23.0 — opt-in: when true, critical alerts break through quiet hours and
  // push immediately (today's behaviour). Default false ⇒ critical is ALSO held
  // for the morning digest during quiet hours, so the night stays truly quiet.
  const CRITICAL_BREAKS_QUIET = option<boolean>('CRITICAL_BREAKS_QUIET_HOURS');
  const DIGEST_HOUR = option<number>('NOTIFY_DIGEST_HOUR');
  // Auto-silencing thresholds + the four rules now live at module scope as the
  // pure, exported applySilencingRules() so the boot-time replay pass and the
  // live-event path share one tested implementation (a panel restart must not
  // reset silencing the persisted log says should still hold). v0.30.0.
  const evaluateSilencingRules = applySilencingRules;

  /**
   * Fetch or seed the family-keyed rollup for an alert.
   *
   * v0.9.59 — rollup keys switched from full alertId to familyOf(alertId).
   * The exemplar `alertId`, `title`, `severity`, `category` fields track the
   * most recent member of the family — they're descriptive metadata, not
   * primary keys.
   */
  const getOrSeedRollup = (alert: Alert): AlertActionStats => {
    const familyKey = familyOf(alert.id);
    let t = telemetry.get(familyKey);
    if (!t) {
      t = {
        familyKey,
        alertId: alert.id, title: alert.title, severity: alert.severity, category: alert.category,
        riseCount: 0, medianDurationMs: 0, longestDurationMs: 0, shortClearsCount: 0,
        downgradedSilenced: false, warningDemotedToInfo: false, chronicNoiseSilenced: false,
        neverClearedCount: 0, lastSeenAt: null,
      };
      telemetry.set(familyKey, t);
    } else {
      // Always carry forward the freshest exemplar — useful for the UI's
      // "what was the last instance of this family" affordance.
      t.alertId = alert.id;
      t.title = alert.title;
      t.severity = alert.severity;
      t.category = alert.category;
    }
    // v0.31.0 — persist this family's real metadata so a post-restart replay
    // seeds the rollup with a true title/severity/category instead of the
    // familyKey/'info'/'Battery' placeholder. Change-detected ⇒ a no-op write
    // on the steady-state hot path.
    upsertFamilyMeta(familyKey, familyMetaFor(alert));
    return t;
  };

  /**
   * Record a "rise" event for an alert. v0.9.59 — split out from the
   * combined-counter pattern that lived in updateTelemetry so we can
   * persist the EVENT as it happens (writes one JSONL line) rather than
   * persisting it lazily at clear time (which loses partial state when
   * we restart mid-alert).
   */
  const recordRise = (alert: Alert, ts: number) => {
    const t = getOrSeedRollup(alert);
    t.riseCount++;
    t.lastSeenAt = ts;
    evaluateSilencingRules(t);
    // v1.186.0 — only annunciating alerts reach here (autoTuneCounts); the line says so.
    appendTelemetryEvent({ familyKey: t.familyKey, alertId: alert.id, event: 'rise', ts, scope: TELEMETRY_SCOPE_ANNUNCIATING });
  };

  /**
   * Record a duration-bearing event (shortClear or longActive) at the
   * moment the alert clears. We always trigger one of the two depending
   * on how long the alert was alive.
   *
   *   - duration ≤ SHORT_CLEAR_MS  → 'shortClear' (transient / auto-resolve)
   *   - duration ≥ CHRONIC_NOISE_LONG_MS → 'longActive' (user never acted)
   *
   * A duration in between gets no event — it was a "real" alert that the
   * system cleared on its own time but not quickly enough to count as
   * noise and not slowly enough to count as chronic. The rollup still
   * tracks medianDurationMs / longestDurationMs from the rise count.
   */
  const recordClear = (alert: Alert, duration: number, ts: number) => {
    // v1.23.0 (engine-review F31) — clamp against clock-skew negatives. The Pi
    // loses power daily and its RTC-less clock jumps backward on NTP resync, so
    // a raisedAt stamped before a resync minus a `ts` after it yields a negative
    // duration (live: 4 such events in 30 days). Left unclamped a negative would
    // drag the medianDurationMs EWMA below zero and be persisted as a negative
    // durationMs in the telemetry log. (It does NOT change the short/long
    // classification — a near-instant clear is legitimately a shortClear either
    // way; the clamp only keeps the recorded magnitude physical.)
    duration = Math.max(0, duration);
    const t = getOrSeedRollup(alert);
    // Online median via incremental approximation; for the simple use-case the
    // running EWMA on duration is enough to drive a downgrade decision.
    t.medianDurationMs = t.medianDurationMs === 0 ? duration : Math.round((t.medianDurationMs + duration) / 2);
    if (duration > t.longestDurationMs) t.longestDurationMs = duration;
    // v0.13.2 — single source of truth for the short/long classification.
    const { shortClear, longActive } = classifyClearDuration(duration);
    if (shortClear) {
      t.shortClearsCount++;
      appendTelemetryEvent({ familyKey: t.familyKey, alertId: alert.id, event: 'shortClear', ts, durationMs: duration, scope: TELEMETRY_SCOPE_ANNUNCIATING });
    }
    if (longActive) {
      t.neverClearedCount++;
      appendTelemetryEvent({ familyKey: t.familyKey, alertId: alert.id, event: 'longActive', ts, durationMs: duration, scope: TELEMETRY_SCOPE_ANNUNCIATING });
    }
    t.lastSeenAt = ts;
    evaluateSilencingRules(t);
  };

  /**
   * v0.9.59 — Hydrate the in-memory rollup from the persisted JSONL on
   * boot. Counters re-derive from event replay (cheap given the 30-day
   * window cap); silencing rules are re-evaluated as the rollup grows.
   *
   * One known soft-spot: when replaying we don't have the live Alert
   * object (with severity/category/title) for events whose alert no
   * longer exists. We seed a placeholder rollup from the first event's
   * familyKey/alertId and let it get overwritten with real metadata the
   * first time the alert fires post-boot. Until then the rollup carries
   * counts but `severity` defaults to 'info' so silencing rules behave
   * conservatively (least aggressive silencing).
   *
   * v1.131.0 — the exemplar alertId now comes from the sidecar too, so it
   * describes the SAME alert as the title beside it. Only a sidecar written
   * before v1.131.0 (no `alertId` field) still needs a fallback, and that
   * fallback advances to the LAST replayed event rather than freezing on the
   * first: the exemplar is documented as "the most recent member of the
   * family", and the family's newest event is the closest thing the JSONL has
   * to that.
   */
  const replayPersistedTelemetry = () => {
    const events = readRecentTelemetry();
    if (events.length === 0) return;
    const familyMeta = loadFamilyMeta(); // v0.31.0 — real title/severity/category, if the sidecar knows this family
    // v1.186.0 — the counting moved to the pure replayTelemetryEvents (unchanged), which
    // also declines the pre-scope lines; see its comment for why this is a reset.
    const r = replayTelemetryEvents(events, familyMeta);
    for (const [k, t] of r.rollups) telemetry.set(k, t);
    log(`alert-telemetry: replayed ${r.replayed} events across ${telemetry.size} families`);
    // Say what the resets changed, so it can be verified from the log alone.
    const everything = r.legacySkipped > 0 || r.rebasedSkipped > 0
      ? replayTelemetryEvents(events, familyMeta, { includeLegacy: true }).rollups
      : null;
    const liftedIn = (fams: ReadonlySet<string>): string[] => everything == null ? [] : liftedAutoTuneVerdicts(
      new Map([...everything].filter(([k]) => fams.has(k))),
      new Map([...r.rollups].filter(([k]) => fams.has(k))),
    );
    if (r.legacySkipped > 0) {
      const lifted = liftedIn(r.legacyFamilies);
      log(
        `alert-telemetry: ${r.legacySkipped} pre-v1.186.0 event(s) across ${r.legacyFamilies.size} famil${r.legacyFamilies.size === 1 ? 'y' : 'ies'} not replayed — ` +
        'they pooled non-annunciating alerts (bench spares, off-panel Cores, muted packs) with the ones that push and cannot be told apart; ' +
        'auto-tune verdicts are re-earned from annunciating evidence only' +
        (lifted.length > 0 ? `. Lifted: ${lifted.join('; ')}` : ''),
      );
    }
    if (r.rebasedSkipped > 0) {
      // v1.187.0 — the MPPT self-baseline rule change (TELEMETRY_FAMILY_BASIS); v1.187.3 — and the
      // peer cell-spread low side, each named by what its earlier rule counted (rebasedReplayLine).
      log(rebasedReplayLine(r, liftedIn(r.rebasedFamilies)));
    }
  };

  /** v0.80.0 — dispatch outcome. 'sent' = the push was actually delivered;
   *  'suppressed' = a POLICY gate (no channel / auto-tune silencing / priority
   *  toggle) intentionally skipped it — counts as handled, never retried;
   *  'failed' = the send itself errored (HA Core restarting, network) — the
   *  caller must NOT mark the alert notified, so the next evaluate tick
   *  retries. The 68.9h log review found the old void dispatch let one real
   *  HTTP 400 (HA mid-restart) permanently eat a push: `notified` was already
   *  durably persisted before the send, and the failure logged at info with no
   *  identity. At-least-once now: a crash between send and persist duplicates
   *  one push after restart — the right direction for the sole alarm channel. */
  /** v1.186.0 — the no-channel suppression is logged once per process, not per alert. */
  let noChannelLogged = false;
  /** v1.220.1 — what policy says of a push: the auto-tune verdict, then the operator's priority switch, with the log line
   *  of a push that is not made. One function for both places a push is decided: where it is sent (dispatch), and where
   *  quiet hours hold it for the morning digest. The digest asked neither, so an alert these rules keep on screen by day
   *  was pushed at 06:00 if it rose at night: the four data-gap warnings of dark Cores, after each night restart. */
  const pushPolicy = (alert: Alert, kind: 'new' | 'resolved'): { suppressed: boolean; verdict: AutoTuneVerdict; t: AlertActionStats | undefined } => {
    // v0.9.59 — silencing is now family-keyed so a single noisy condition
    // spread across multiple packs aggregates correctly. The decision
    // still operates per-alert (we silence THIS alert's notification),
    // but the threshold for the decision comes from the family rollup.
    const t = telemetry.get(familyOf(alert.id));
    // v0.7.5 silencing or v0.9.3 chronic-noise silencing — skip notify entirely.
    // v1.8.0 (review F2) — severity-aware: a CRITICAL alert is NEVER suppressed
    // by a family auto-tune latch. The rules never trip ON a critical exemplar,
    // but a mixed-severity family whose latch was set from info/warning noise
    // used to eat a later critical member right here, unconditionally.
    // v1.186.0 — judged at THIS alert's severity (autoTuneDispatchVerdict), so an info
    // latch no longer eats a warning member, and the suppression is LOGGED with the rule
    // and the counts behind it. It used to return with no line at all, which made a
    // warning dropped on 2026-09-23 indistinguishable from one that was never evaluated.
    const verdict = autoTuneDispatchVerdict(t, alert, kind);
    const subject = (() => { const l = notifyLocator(alert); return l ? `${alert.title} — ${l}` : alert.title; })();
    if (verdict.action === 'suppress') {
      log(`notify: ${kind === 'resolved' ? 'resolve ' : ''}suppressed "${subject}" (${alert.severity}) — auto-tune ${verdict.rule} on family "${t?.familyKey}" rated at ${verdict.ratedAt}: ${verdict.basis}; on-screen only, not pushed`);
      return { suppressed: true, verdict, t };
    }
    // v0.11.0 — ISA priority annunciation gate. When the operator has turned
    // off this alarm's priority on the Alert Settings page, suppress the push
    // notification (the alert still stays in snapshot.alerts and renders in the
    // UI — we silence the annunciation, never hide an active alarm).
    if (!isPriorityEnabled(priorityOf(alert))) {
      log(`notify: ${kind === 'resolved' ? 'resolve ' : ''}suppressed "${subject}" (${alert.severity}) — its priority (${priorityMeta(priorityOf(alert)).label}) is turned off in Alert Settings; on-screen only, not pushed`);
      return { suppressed: true, verdict, t };
    }
    return { suppressed: false, verdict, t };
  };
  const dispatch = async (alert: Alert, kind: 'new' | 'resolved', notice?: { title: string; body: string; prefix?: string }): Promise<'sent' | 'suppressed' | 'failed'> => {
    if (!channelConfigured()) {
      if (!noChannelLogged) {
        noChannelLogged = true;
        log(`notify: no push channel is configured (NOTIFY_CHANNEL=${cfg.channel}) — every dispatch is suppressed; alerts stay on-screen`);
      }
      return 'suppressed';
    }
    const { suppressed, verdict, t } = pushPolicy(alert, kind);
    if (suppressed) return 'suppressed';
    // v0.9.3 warning→info demotion — alert still notifies but at info priority
    // (no [CRITICAL] prefix, no DND-bypass payload). The decision applies only
    // to new alerts, not resolved-cleared notifications.
    const effectiveSeverity: Severity = verdict.action === 'demote' ? 'info' : alert.severity;
    // v0.11.0 — human-facing title carries the ISA priority LABEL in brackets
    // for ALL priorities (e.g. "[Critical] …", "[High] …", "[Medium] …",
    // "[Low] …"), replacing the old critical-only "[CRITICAL] " prefix. This is
    // purely presentational — the NotifyMessage.severity passed onward below
    // stays critical/warning/info so the notify severity mapping is
    // unchanged. Priority is derived from the EFFECTIVE severity (so a
    // warning→info auto-demotion shows "[Low]").
    // v0.74.0 — append a device locator so the same condition on different
    // subjects is distinguishable in the notification list ("Pack nearly empty
    // — RIVER 3 Plus pack 1" vs "… Delta 3 Plus pack 1"). Empty for system-wide
    // alerts, so their titles are unchanged.
    const loc = notifyLocator(alert);
    // v1.208.0 — the return notice of "Core out of the backup pool" (poolOutResolveText): its own title and body.
    // v1.219.0 — and a panel-slot battery temperature id's transition notice (panelSlotTempNotice): the word in place of
    // "Resolved" (a change of level is "Replaced", an end that says nothing of the temperature "Ended"), title and body.
    // v1.220.2 — an MPPT error code or a circuit overload: what the reading says now (endNotices.ts).
    const readEnd = kind !== 'resolved' ? null : readingEndNotice(alert, store.get().devices);
    const returned: { title: string; body: string; prefix?: string } | null = kind !== 'resolved' ? null
      : notice ? notice // v1.220.2 — an end that is not a clear (srcErrUnreadNotice)
      : isPanelSlotTempId(alert.id) ? panelSlotTempNotice(alert.id, Date.now())
        : readEnd != null ? readEnd
        : poolOutResolveText(alert, (sn) => store.poolOutEndNotice(sn, Date.now()));
    const shownTitle = returned ? returned.title : alert.title;
    const titleBody = loc ? `${shownTitle} — ${loc}` : shownTitle;
    // v0.94.0 (re-audit #1) — the HA notify title bracket must honour the alert's
    // EXPLICIT priority (see notifyBracketPriority): passing only { severity, source }
    // dropped alert.priority and mislabelled explicit-priority='medium' warnings (the
    // rate-floor collapse, backup-SoC reserve bands, audible-unreachable, telemetry-gap)
    // as "[High]". It preserves the warning→info auto-tune demotion "[Low]" display.
    const title =
      kind === 'resolved'
        ? `${returned?.prefix ?? 'Resolved'}: ${titleBody}`
        : `[${priorityMeta(notifyBracketPriority(alert, effectiveSeverity)).label}] ${titleBody}`;
    try {
      await send(cfg, {
        title: `Power · ${title}`,
        body: returned ? returned.body : kind === 'resolved' ? `${alert.detail}\n\n(condition cleared)` : alert.detail,
        severity: kind === 'resolved' ? 'resolved' : effectiveSeverity,
        // v0.74.0 — per-subject card identity (same id for fire + its resolve)
        // so distinct subjects no longer overwrite one shared severity-keyed card
        // and a "Resolved:" updates the card it fired on. See notifyDedupId.
        dedupId: notifyDedupId(alert),
      });
      sentSinceStart++;
      // v1.186.0 — a demoted push names the rule and the counts that demoted it.
      log(`notify: sent "${title}" via ${cfg.channel}${effectiveSeverity !== alert.severity ? ` (severity ${alert.severity}→${effectiveSeverity} via auto-tune — ${verdict.rule} on family "${t?.familyKey}": ${verdict.basis})` : ''}`);
      return 'sent';
    } catch (e: any) {
      // v0.80.0 — identity + retry intent in the failure line (the old
      // identity-free info line hid which push a real HTTP 400 ate).
      // v1.208.0 — what follows a failure, said as it is. A resolve is tried again at the next evaluation.
      // v1.220.2 — and so is every new alert, after a wait (pushRetryDelayMs): until then only the alert that is pushed at
      // any hour was, and any other was held for the next digest.
      // v1.220.3 — an end waits as well (endRetry): "will retry next evaluate tick" was the line of every evaluation.
      const next = kind === 'resolved' ? `it is kept and tried again: after ${PUSH_RETRY_FIRST_MS / 1000} s, then at doubling waits up to ${PUSH_RETRY_MAX_MS / 60_000} min (not in the quiet hours)`
        : `it is tried again while it stands: after ${PUSH_RETRY_FIRST_MS / 1000} s, then at doubling waits up to ${(alert.severity === 'critical' ? PUSH_RETRY_CRITICAL_MAX_MS : PUSH_RETRY_MAX_MS) / 60_000} min (in the quiet hours, only if it is one that is pushed in them)`;
      warn(`notify: WARNING — send failed for "${title}" — ${e?.message ?? e}; ${next}`);
      return 'failed';
    }
  };

  /** v0.80.0 — returns whether the digest is SETTLED for this hour (sent,
   *  nothing to send, or deliberately dropped). A send FAILURE returns false so
   *  the caller does NOT latch lastDigestHour — the held overnight alerts retry
   *  on every tick within the digest hour instead of silently waiting 24 h
   *  (the one delivery path the at-least-once rework had left fire-and-forget). */
  const dispatchDigest = async (): Promise<boolean> => {
    const heldTotal = quietQueue.length + overnightResolved.size; // v1.220.1 — the ended are kept apart, and reported too
    if (heldTotal === 0) {
      // v1.86.0 — this return was SILENT, and on 2026-08-17 it made "the digest
      // never fired" indistinguishable from "the digest ran on an empty queue".
      log(`notify: morning digest — queue empty, nothing held overnight; no digest sent`);
      return true;
    }
    // v0.15.18 — the digest used to vanish without a trace when no channel was
    // configured: 58 queued warnings (incl. 17× cell-imbalance) dropped over
    // 50 h with nothing in the log. Now it says so, loudly, once per digest.
    if (!channelConfigured()) {
      warn(
        `notify: WARNING — morning digest has ${heldTotal} queued alert(s) but no notify ` +
          `channel is configured (NOTIFY_CHANNEL=${cfg.channel}). Set NOTIFY_CHANNEL to ` +
          `"ha" and add at least one HA notify target (e.g. notify.mobile_app_iphone) to receive them. Dropping queue.`,
      );
      quietQueue.length = 0;
      // v1.130.0 — CLEAR BEFORE PERSIST. Every exit branch persisted the digest
      // state and THEN cleared overnightResolved in memory, so the cleared map was
      // never written: all 17 boots in the 2026-09-04 corpus logged the identical
      // "rehydrated digest state — 0 held alert(s), 16 resolved-overnight
      // record(s)", including the five boots AFTER a digest had been sent. A stale
      // id queued again on a later night while STILL ACTIVE would then appear in
      // the digest twice — once as held, once as "fired overnight and
      // self-resolved" — stamped with clock times from a previous night.
      overnightResolved.clear();
      rehydratedHolds.clear(); // v1.220.1 — or a later night's episode of one of these ids passes for held
      persistDigestState(); // v1.86.0
      return true;
    }
    // v0.97.0 (re-audit #3) — only digest alerts that are STILL legitimately held.
    // quietQueue was never pruned when an alert self-resolved (v1.220.1: noteOvernightEnd now takes the ended out; an
    // entry restored after a restart and not seen since can still be here), and the persist
    // loop below stamps `persistedNotified` for EVERY queued id — so a warning that
    // rose at 22:15 and cleared by 22:40 would get a fresh "notified" record at 07:00,
    // silently suppressing a genuine NEW rise of the same single-severity id later that
    // day (alreadyNotified=true, no escalation → dispatched as 'none', never pushed).
    // Filter to entries whose tracked state is still queued+active; drop the rest.
    // v1.130.0 — A REHYDRATED HOLD IS STILL A HOLD.
    //
    // `queued` is an in-memory flag. v1.86.0 persists quietQueue + overnightResolved
    // to digest-queue.json and its comment asserts "rehydration makes the seeding
    // irrelevant for held alerts because their queue entries return with it" — but
    // this filter keys on `tracked.get(id).queued`, which rehydration does NOT
    // restore, and bootSeedNotified's firstRun seed then marks the re-tracked entry
    // notified. So a held alert came back in the queue and could never re-enter
    // `pending`: silently dropped from the digest and never pushed.
    //
    // With CRITICAL_BREAKS_QUIET_HOURS off — the owner's accepted posture — the
    // 06:00 digest is the ONLY delivery for anything firing between 23:00 and 05:00,
    // CRITICALS INCLUDED. This host took 15 restarts in one evening; a restart
    // inside the quiet window silently voided the night's alarms.
    //
    // An entry that is still in the queue AND still active is still held, whether or
    // not this process is the one that queued it.
    const pending = quietQueue.filter((a) => {
      const t = tracked.get(a.id);
      if (!t) return false;                    // no longer active — the resolved list owns it
      return t.queued === true || t.queuedRehydrated === true;
    });
    // v1.75.0 — the self-resolved are REPORTED, not dropped (see overnightResolved).
    // v1.220.1 — not beside a standing hold of the same id, unless the episode that ended was the more severe.
    // v1.223.0 — one whose own push failed is always listed: the hold is another episode, and says nothing of it.
    const endedList = [...overnightResolved.values()].filter((r) => {
      const held = pending.find((a) => a.id === r.alert.id);
      return held == null || r.pushFailed === true || sevRank[r.alert.severity] < sevRank[held.severity];
    });
    const missedList = endedList.filter((r) => r.pushFailed === true);
    const resolvedList = endedList.filter((r) => r.pushFailed !== true);
    // v1.220.1 — held before a restart and never seen again after it: on neither list above, so it was reported nowhere.
    const unseenList = quietQueue.filter((a) => !tracked.has(a.id));
    // Just after a start an alert can be missing because nobody has computed it yet: the digest waits for that, while the
    // start is recent and enough of the hour is left to send it in.
    if (unseenList.some((a) => coldFeedOwns(a.id) || heldForHydration(a.id))
      && Date.now() - bootMs < LEARNED_RESOLVE_GRACE_MS && digestMayGoOut(Date.now() + DIGEST_LATEST_WAIT_MS, DIGEST_HOUR, QUIET_WINDOW)) {
      if (!digestWaitLogged) log('notify: morning digest waits — an alert held before the restart has not been evaluated since');
      digestWaitLogged = true;
      return false;
    }
    digestWaitLogged = false;
    if (pending.length === 0 && endedList.length === 0 && unseenList.length === 0) {
      log(`notify: morning digest — ${heldTotal} queued alert(s), none pending or resolved-trackable; nothing to send`);
      quietQueue.length = 0;
      // v1.130.0 — CLEAR BEFORE PERSIST. Every exit branch persisted the digest
      // state and THEN cleared overnightResolved in memory, so the cleared map was
      // never written: all 17 boots in the 2026-09-04 corpus logged the identical
      // "rehydrated digest state — 0 held alert(s), 16 resolved-overnight
      // record(s)", including the five boots AFTER a digest had been sent. A stale
      // id queued again on a later night while STILL ACTIVE would then appear in
      // the digest twice — once as held, once as "fired overnight and
      // self-resolved" — stamped with clock times from a previous night.
      overnightResolved.clear();
      rehydratedHolds.clear(); // v1.220.1 — or a later night's episode of one of these ids passes for held
      persistDigestState(); // v1.86.0
      return true;
    }
    // v1.3.0 (audit rank 6) — order the digest by SEVERITY, most severe first. `pending`
    // preserves overnight ARRIVAL order, so with the operator's live config (every tier,
    // including critical, held until 08:00) a genuine critical queued at 02:00 rendered
    // buried among routine warnings. Every other alert-ordering surface in this codebase
    // sorts by SEVERITY_ORDER first; the digest was the lone exception. Sort is stable, so
    // equal-severity items keep their arrival order.
    // v1.220.1 — at the tier the alert's own push would carry by day: one the auto-tune demotes reads "[Low]" there.
    const shownTier = (a: Alert): Severity =>
      autoTuneDispatchVerdict(telemetry.get(familyOf(a.id)), a, 'new').action === 'demote' ? 'info' : a.severity;
    const bySeverity = (a: Alert, b: Alert) => sevRank[shownTier(a)] - sevRank[shownTier(b)];
    const labelled = (a: Alert) => {
      const loc = notifyLocator(a);
      return `• [${priorityMeta(notifyBracketPriority(a, shownTier(a))).label}] ${a.title}${loc ? ` (${loc})` : ''}`;
    };
    const ordered = [...pending].sort(bySeverity);
    const fmtClock = (ms: number) =>
      new Date(ms).toLocaleTimeString('en-US', { timeZone: siteTimeZone(), hour: '2-digit', minute: '2-digit', hour12: false });
    // v1.220.2 — a held alert is listed as it stands when the digest is sent, not as it was when it was held: the queue's
    // copy is made at the hold (or at an escalation), and "Projected runtime ≈ 6h 0m to reserve" held at 23:30 was printed
    // at 06:00 with ten minutes left. At the tier it was held at only: one that has eased since keeps the line of its most
    // severe hold. And one whose source cannot be read now says when it last was (digestLastReadNote).
    const asItStands = (a: Alert): Alert => {
      const live = tracked.get(a.id)?.alert;
      return live != null && live.severity === a.severity ? live : a;
    };
    const devicesAtDigest = store.get().devices;
    const rosterAtDigest = Object.keys(devicesAtDigest);
    const lastReadWhen = (ms: number) => (Date.now() - ms < 24 * 3_600_000 ? fmtClock(ms) : `${siteYmd(ms).slice(5)} ${fmtClock(ms)}`);
    // v1.220.2 — a hold that is a push that FAILED is listed here too (the digest may be the first word of it). Its line
    // says what is known of it, that its own push failed, and no more: such a hold may also have stood in the night
    // (restored after a restart, or held and risen after the quiet hours). Its own push is left owed (below).
    const pushFailedNote = (a: Alert): string => ((tracked.get(a.id)?.failedSends ?? 0) > 0 ? ' (its own push failed)' : '');
    const heldLine = (a: Alert): string => {
      const shown = asItStands(a);
      return `${labelled(shown)}${digestLastReadNote({ id: shown.id, sourceSn: shown.sourceSn, deviceSns: rosterAtDigest, devices: devicesAtDigest, nowMs: Date.now(), when: lastReadWhen })}${pushFailedNote(a)}`;
    };
    // v0.15.18 — include device identity so a digest line is actionable on its own
    // ("Cell imbalance" alone can't say WHICH of 15 packs).
    // v1.3.0 (audit rank 9) — use the shared notifyLocator: the old coreNum-only branch
    // rendered NO locator at all for a non-Core-scoped subject (an SHP2 circuit baseline
    // anomaly), which is exactly where the identity is needed most.
    // v1.3.0 (audit rank 45) — label each line with the ISA priority shown everywhere else
    // in the UI and in single-alert pushes, not the raw internal severity literal.
    const lines = ordered.map(heldLine);
    // v1.220.3 — a hold that is a push that FAILED is listed under a heading of its own. "Held during overnight quiet hours"
    // stood above the line of a push that failed at 05:10, and above an alert that is never held for those hours.
    const pushFailedAt = ordered.map((a) => pushFailedNote(a) !== '');
    const quietLines = lines.filter((_, i) => !pushFailedAt[i]);
    const pushFailedLines = lines.filter((_, i) => pushFailedAt[i]);
    // v1.75.0 — the informational resolved-overnight section (fmtClock: above, v1.220.2).
    const fmtDur = (ms: number) => {
      const m = Math.round(ms / 60_000);
      return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m` : `${m}m`;
    };
    // v1.219.0 — a panel-slot battery temperature id left the set on a transition its producer recorded: a change of
    // level (the id carries the level) or an end that says nothing of a cooling is not "self-resolved". Those are listed
    // apart, each with the transition's own word and title (panelSlotTempNotice).
    const slotNotice = (a: Alert) => (isPanelSlotTempId(a.id) ? panelSlotTempNotice(a.id, Date.now()) : null);
    // v1.220.1 — nor is one that ended by getting worse (`replacedBy`), or one that is active again: "self-resolved" on
    // either is a false all-clear. What each is said to have done instead; null for a plain end. An alert that is back at
    // another level is named as it stands: "active again" of a critical that is now an advisory would be a false alarm.
    const changedHow = (r: OvernightEnd): string | null => {
      const at = fmtClock(r.clearedAt);
      const n = slotNotice(r.alert);
      const then0 = n != null ? `then at ${at} ${n.prefix}: ${n.title}` : r.replacedBy != null ? `then at ${at} Replaced: ${r.replacedBy}` : null;
      const then = then0 ?? (r.endedAs != null ? `then at ${at} ${r.endedAs}` : null); // v1.220.2 — an end notice (endedAs)
      const again = tracked.get(r.alert.id);
      if (again == null) {
        // v1.220.2 — it ended, and the worse alert of its family stands now: that one rose after this one had left the set
        // (a hand-off in one evaluation is `replacedBy`, above). Not "self-resolved" either.
        const worseId = then == null ? resolveHandoffOwner(r.alert.id, new Set(tracked.keys())) : null;
        const worse = worseId != null ? tracked.get(worseId) : undefined;
        return worse != null && worseId != null ? `ended ${at}, since ${fmtClock(getAlertOnset(worseId) ?? worse.firstSeen)} Replaced: ${worse.alert.title}` : then;
      }
      const as = again.alert.title === r.alert.title && again.alert.severity === r.alert.severity ? '' : ` as ${labelled(again.alert).slice(2)}`;
      return `${then ?? `ended ${at}`}, and active again since ${fmtClock(getAlertOnset(r.alert.id) ?? again.firstSeen)}${as}`;
    };
    // v1.223.0 — and that its own push failed, as the line of one that still stands says (pushFailedNote): a critical that came and
    // went inside an outage of the push service was listed as "self-resolved (informational)", with no word that the phone never had it.
    const digestLine = (r: OvernightEnd, how: string) =>
      `${labelled(r.alert)} — fired ${fmtClock(r.raisedAt)}, ${how} (${fmtDur(r.clearedAt - r.raisedAt)})${r.pushFailed === true ? ' (its own push failed)' : ''}`;
    const endedBySeverity = (a: OvernightEnd, b: OvernightEnd) => bySeverity(a.alert, b.alert);
    const plainEnds = resolvedList.filter((r) => changedHow(r) == null).sort(endedBySeverity);
    const selfResolved = (r: OvernightEnd): string => `self-resolved ${fmtClock(r.clearedAt)}`;
    // Under a heading of their own, however they ended, and counted apart in the title: "informational" and "resolved overnight" are not the
    // words for a critical the phone was owed and never had.
    const missedEnds = missedList.sort(endedBySeverity).map((r) => digestLine(r, changedHow(r) ?? selfResolved(r)));
    const missedCount = missedEnds.length ? ` + ${missedEnds.length} whose push failed` : '';
    const resolvedLines = plainEnds.map((r) => digestLine(r, selfResolved(r)));
    // One held before a restart and not seen since may have been replaced while the add-on was down: say by what.
    const standing = new Set(tracked.keys());
    const unseen = [...unseenList].sort(bySeverity).map((a) => ({ a, owner: resolveHandoffOwner(a.id, standing) }));
    const changedLines = [
      ...resolvedList.filter((r) => changedHow(r) != null).sort(endedBySeverity).map((r) => digestLine(r, changedHow(r)!)),
      ...unseen.filter((u) => u.owner != null).map((u) => `${labelled(u.a)} — held before the add-on restarted, since then Replaced: ${tracked.get(u.owner!)!.alert.title}`),
    ];
    // The rest are under no heading that says "ended": the device may be offline, or the reading missing.
    const unseenLines = unseen.filter((u) => u.owner == null).map((u) => labelled(u.a));
    const changedCount = `${changedLines.length ? ` + ${changedLines.length} changed or ended overnight` : ''}${unseenLines.length ? ` + ${unseenLines.length} not seen since a restart` : ''}`;
    try {
      // v1.90.0 (B7) — yesterday's vendor-ledger line, when a record exists.
      // v1.191.0 (T14) — the site day, the same key the vendor ledger job stores its days under.
      const digestTodayYmd = siteYmd(Date.now());
      const digestLedgerLine = (() => {
        // v1.100.0 — fall back to the newest stored day. The ledger job runs
        // AFTER the digest by design, so keying strictly on prevYmd(today) meant
        // the line never rendered even once.
        try {
          const st = loadVendorEnergyState();
          const rec = st.days[prevYmd(digestTodayYmd)] ?? latestVendorDay(st);
          return vendorDigestLine(rec, digestTodayYmd);
        }
        catch { return null; }
      })();
      await send(cfg, {
        title: `Power · Morning digest (${pending.length} alert${pending.length === 1 ? '' : 's'}${plainEnds.length ? ` + ${plainEnds.length} resolved overnight` : ''}${missedCount}${changedCount})`,
        body: `Held during overnight quiet hours:\n\n${quietLines.length ? quietLines.join('\n') : '(none)'}\n${
          pushFailedLines.length ? `\nAlerts whose own push failed:\n\n${pushFailedLines.join('\n')}\n` : ''
        }${
          missedEnds.length ? `\nEnded before their own push could be sent:\n\n${missedEnds.join('\n')}\n` : ''
        }${
          digestLedgerLine ? `\n${digestLedgerLine}\n` : ''
        }${
          resolvedLines.length
            ? `\nFired overnight and self-resolved (informational):\n\n${resolvedLines.join('\n')}\n`
            : ''
        }${
          changedLines.length
            ? `\nFired overnight and then replaced or ended (informational):\n\n${changedLines.join('\n')}\n`
            : ''
        }${
          unseenLines.length
            ? `\nHeld before the add-on restarted and not seen since, so whether they ended is not on record:\n\n${unseenLines.join('\n')}\n`
            : ''
        }\n${
          CRITICAL_BREAKS_QUIET
            ? '(Critical alerts are pushed at any hour; in quiet hours the others wait for this digest, except a Core out of the backup pool.)'
            : '(Every tier, critical included, waits for this digest in quiet hours, except a Core out of the backup pool. Set CRITICAL_BREAKS_QUIET_HOURS=true to be woken for critical emergencies.)'
        }`,
        severity: 'info',
        // v1.3.0 (audit rank 7) — without a dedupId the digest keyed on the legacy
        // per-severity id `ecoflow_panel_info`, which the manual "Send Test" push also
        // used: whichever landed second silently REPLACED the other's HA card. Give each
        // its own stable card identity.
        dedupId: 'digest',
      });
      sentSinceStart++;
      // v1.78.0 — the line now mirrors the delivered title: a digest that was
      // wholly resolved-overnight items logged "(0 alerts)" and read like a
      // lost queue in three separate audits.
      log(`notify: morning digest sent (${pending.length} alerts${plainEnds.length ? ` + ${plainEnds.length} resolved overnight` : ''}${missedCount}${changedCount}) via ${cfg.channel}`);
      // v0.76.0 — the held alerts have now ACTUALLY been delivered, so mark them
      // notified + persisted (deferred from queue-time so a pre-digest restart
      // couldn't silently drop them). Keyed by id; the tracked entry may already
      // have cleared, in which case the persisted record alone prevents a re-push.
      const digestSentMs = Date.now();
      for (const qa of pending) {
        const qt = tracked.get(qa.id);
        // v1.220.2 — a failed push that is no longer owed (the rise that failed has eased back to what was announced): this
        // line is its report, and its mark goes. Left, the alert's end by day was filed for the next digest as an overnight one.
        // v1.220.3 — asked first, so of an alert that is pushed at any hour too: the branch below came before it and kept that mark.
        if (qt != null && (qt.failedSends ?? 0) > 0 && qt.notified && !isAlertEscalation(qt, qt.alert.severity)) {
          qt.queuedRehydrated = undefined; // v1.220.3 — nor the mark of a hold restored after a restart (a failed rise is restored as one)
          qt.queued = false; qt.failedSends = undefined; qt.retryAtMs = undefined; qt.failedSeverity = undefined; qt.pushMissed = undefined;
          continue;
        }
        // v1.208.0 — an alert that is pushed at any hour is in this queue only because its own push failed. The digest
        // line is a title; the push it is owed carries the detail, so the digest does not mark it notified: it stays
        // owed, and since this send just worked it is tried at the next evaluation, not after the rest of its wait.
        if (qa.pushInQuietHours === true) {
          if (qt) qt.retryAtMs = 0;
          continue;
        }
        // v1.220.2 — nor any hold that is a push that FAILED (failedSends): it is no quiet-hours hold. Settled here, a
        // critical whose push failed in or just before the digest hour arrived only as a line of an info-priority digest.
        // It stays owed its own push, tried at the next evaluation as above.
        if (qt != null && (qt.failedSends ?? 0) > 0) { qt.retryAtMs = 0; continue; }
        // v0.80.0 — RATCHET, never regress: a queued warning that escalated and
        // was dispatched directly (critical break-through, or the post-quiet
        // pre-digest window) already holds the higher severity; re-marking it
        // from this stale queue entry would re-arm isAlertEscalation and emit a
        // duplicate critical push. See moreSevere().
        // v1.223.0 — A CRITICAL THAT HAS EASED BY NOW IS NOT SETTLED AS A CRITICAL (heldCountsAs): the level that was announced before the
        // night (`prior`, not notifiedSeverity: the hold wrote that one), and at least a warning. One still critical is settled as one, as
        // before. That it was LISTED as one is kept beside it: its end is owed for that (`listedCritical`, shouldSendResolve).
        const prior = persistedNotified.get(qa.id);
        const settled: Severity = heldCountsAs({ heldAt: qa.severity, standsAt: qt?.alert.severity ?? qa.severity, before: prior });
        const listedCritical = qa.severity === 'critical' && settled !== 'critical' ? true as const : undefined;
        if (qt) {
          qt.notified = true;
          qt.notifiedSeverity = settled;
          qt.listedCritical = listedCritical;
          qt.pushMissed = undefined;
          qt.queued = false;
          qt.queuedRehydrated = undefined; // v1.220.1 — delivered: its end is not another night's
          qt.pushSent = true; // the digest line IS the delivered fire; its resolve is owed
          takeOverCard(qt, qa.id);
        }
        // v1.220.1 — with its source device, as a push records it: without one the boot sweep could not tell "the panel is
        // dark" from "the alert ended", and sent "Resolved: Energy source error" for a panel that was offline.
        persistedNotified.set(qa.id, { ts: digestSentMs, sent: true, sev: settled, title: qa.title, sourceSn: qa.sourceSn ?? prior?.sourceSn, listedCritical });
      }
      persistNotified();
      quietQueue.length = 0;
      // v1.130.0 — CLEAR BEFORE PERSIST. Every exit branch persisted the digest
      // state and THEN cleared overnightResolved in memory, so the cleared map was
      // never written: all 17 boots in the 2026-09-04 corpus logged the identical
      // "rehydrated digest state — 0 held alert(s), 16 resolved-overnight
      // record(s)", including the five boots AFTER a digest had been sent. A stale
      // id queued again on a later night while STILL ACTIVE would then appear in
      // the digest twice — once as held, once as "fired overnight and
      // self-resolved" — stamped with clock times from a previous night.
      overnightResolved.clear();
      rehydratedHolds.clear(); // v1.220.1 — or a later night's episode of one of these ids passes for held
      persistDigestState(); // v1.86.0
      return true;
    } catch (e: any) {
      // v0.80.0 — the queue is retained (cleared only in the success path) and
      // the caller retries next tick within the digest hour.
      warn(`notify: WARNING — morning digest failed — ${e?.message ?? e}; its queue is kept and it is tried again (at each evaluation in the digest hour, after a growing wait outside it)`);
      return false;
    }
  };

  // v0.80.0 — evaluate() re-entrancy guard. The at-least-once rework marks
  // `notified` AFTER the awaited send, so without this latch an overlapping
  // setInterval tick (a tick outlives EVAL_INTERVAL_MS whenever sends hang
  // against a restarting HA Core — exactly the retry window) would see
  // notified=false mid-send and double-dispatch the same fire, and a clear
  // during the overlap would recordClear() twice, corrupting the auto-tune
  // telemetry fractions. Skipping a tick while one is in flight is safe: the
  // next interval re-evaluates from the live snapshot.
  // v1.186.0 — a tick is now bounded by ALERT_FEED_BUDGET_MS on the worker side (plus its
  // own pushes), so a stalled worker no longer stretches the 20 s cadence and drops ticks.
  let evaluating = false;

  // v1.186.0 — the worker/NWS-served alert inputs, each carrying its last good value
  // across a slow or failed read (createLastGoodFeed). Resolved lazily: the analytics
  // singleton is initialised by index.ts before the first tick.
  const analyticsClient = (): Pick<AnalyticsClient, 'report'> => deps.analytics ?? getAnalytics();
  // v1.186.3 — a feed's first delivery (and its warmth) counts only for a value computed on a
  // hydrated store; see createLastGoodFeed.
  // A worker-served feed also needs the worker to hold the hydrated map (analyticsClient
  // snapshotHydrated). storm-prep has no hydration gate: it reads only NWS
  // (DEVICE_MAP_ALERT_FEEDS), so its first answer is its first delivery, as before v1.186.3.
  const feedHydrated = (): boolean => store.firstPollSettledAt > 0;
  const workerHydrated = (): boolean => {
    if (!feedHydrated()) return false;
    try {
      const c = analyticsClient() as Partial<AnalyticsClient>;
      return typeof c.snapshotHydrated === 'function' ? c.snapshotHydrated() : true;
    } catch { return false; } // no client yet: its report fails anyway
  };
  const feedForecast = createLastGoodFeed<DayForecast>('forecast', log, undefined, workerHydrated, warn);
  const feedStormPrep = createLastGoodFeed<Alert[]>('storm-prep', log);
  const feedCurtailment = createLastGoodFeed<Alert[]>('curtailmentAlerts', log, undefined, workerHydrated, warn);
  const feedBaseline = createLastGoodFeed<Alert[]>('baselineAlerts', log, undefined, workerHydrated, warn);
  const feedForecastAlerts = createLastGoodFeed<Alert[]>('forecastAlerts', log, undefined, workerHydrated, warn);
  /** v1.186.3 — every alert id seen since boot (bootRetrackDecision's first appearance). */
  const seenSinceBoot = new Set<string>();
  /** v1.220.2 — the verdicts computeAlerts holds while their input cannot be read (alerts.ts HeldVerdicts): this monitor's,
   *  for its lifetime, so a hold lasts exactly as long as the tracking it protects. */
  const heldVerdicts = newHeldVerdicts();
  const alertFeeds: ReadonlyArray<LastGoodFeed<unknown>> = [feedForecast, feedStormPrep, feedCurtailment, feedBaseline, feedForecastAlerts];
  /** v1.186.0 — has every feed delivered since boot? Until then some alerts are UNKNOWN. */
  const alertFeedsWarm = (): boolean => alertFeeds.every((f) => f.warm());
  /** v1.186.0 — is `id` owned by a feed that has not delivered since boot (so unknown, not absent)? */
  const coldFeedOwns = (id: string): boolean => {
    const owner = alertFeedOwning(id);
    return owner != null && alertFeeds.some((f) => f.name === owner && !f.warm());
  };
  /** v1.186.0 — may the onset of an absent `id` be pruned now (within the warm-up window)? */
  const onsetPrunable = (id: string): boolean =>
    alertFeedOwning(id) != null ? !coldFeedOwns(id) : storeHydrated();
  /**
   * v1.186.3 — a live-snapshot orphan is held while the store is unhydrated. Its absence from
   * an empty device list is not evidence: offline-* is exempt from the source-evidence gate
   * (fallingEdgeFrozenByEvidence), so a boot into a cloud outage longer than the warm-up window
   * pushed "Resolved: … offline" while the add-on could see nothing. Once the store hydrates the
   * orphan is judged on evidence; ORPHAN_HOLD_MAX_MS bounds the hold, and the drop is logged.
   * Only a DEVICE-derived id (isDeviceDerivedAlertId): an ended storm or a recovered host
   * self-alert is absent on evidence and resolves as before.
   */
  const heldForHydration = (id: string): boolean =>
    alertFeedOwning(id) == null && isDeviceDerivedAlertId(id) && !storeHydrated();
  /** v1.186.0 — the orphan sweep's wait for a cold feed is logged once. */
  let orphanFeedHoldLogged = false;
  const captureLr = deps.captureLrFeatures ?? captureLrFeatures;
  let evalPasses = 0;

  /**
   * v1.186.0 — the feature snapshot for a NEW alert, off the dispatch path.
   *
   * captureLrFeatures awaits four worker reports (degradation, thermalEvents,
   * internalResistance, chargeCurve). It sat inside the rising-edge loop as an `await`,
   * so every later alert in the tick — and every push dispatch, which runs in that loop —
   * waited on it: 47-73 s after six of seven 09-23 boots, 58.5 s at 12:58 for a
   * degradation report that timed out twice and was then discarded. Its catch said "never
   * block alert dispatch on snapshot"; that covered exceptions, not latency. It now runs
   * detached, after the tick's dispatches have been decided; the snapshot is the tick's,
   * so the vector is the one the alert fired on. Never throws.
   */
  const captureFeaturesDetached = async (a: Alert, snapAt: FleetSnapshot, ts: number): Promise<void> => {
    try {
      // v0.9.25 — snapshot the feature vector at first fire so future
      // online-learning code can replay the model inputs that produced
      // this alert. Failure is silent: missing snapshots only mean the
      // outcome record won't carry features.
      //
      // v0.9.59 — also capture the REAL normalized LR feature vector
      // for pack-level alerts (was being reconstructed from generic
      // features at training time, which proxied rTrend off pack
      // temperature — meaning Phoenix summer would train every pack
      // as "high risk" from ambient heat). Now stored alongside the
      // generic features so onlineLR can read them back directly.
      const features = extractFeatures(a, snapAt);
      if (!features) return;
      // captureLrFeatures returns null for non-pack alerts (SHP2,
      // EVSE, system) — those skip the SGD update anyway, so the
      // null is correct and not lossy.
      const lrFeatures = await captureLr(a, snapAt, recorder);
      captureSnapshot({
        alertId: a.id,
        ts,
        features,
        category: a.category,
        severity: a.severity,
        title: a.title,
        lrFeatures,
      }, log);
    } catch { /* a missing snapshot only means the outcome record carries no features */ }
  };

  // v1.186.0 — THE BOOT GATE. No evaluation (so no publish, no firstRun seeding, no boot
  // re-track, no onset prune) until the store is hydrated, or until the bound passes. See
  // BOOT_HYDRATION_MAX_MS. Opened once. v1.186.3 — what the first poll brings in after a
  // bound-opened gate re-tracks on its first appearance (bootRetrackDecision), on whichever
  // pass that is.
  const hydrationMaxMs = deps.bootHydrationMaxMs ?? BOOT_HYDRATION_MAX_MS;
  let bootGateOpen = false;
  let hydrationBoundReached = hydrationMaxMs <= 0;
  const storeHydrated = (): boolean => store.firstPollSettledAt > 0;
  const openBootGate = (): boolean => {
    if (bootGateOpen) return true;
    if (storeHydrated()) {
      bootGateOpen = true;
      log(`alert-monitor: first evaluation on a hydrated store (first poll settled ${Math.max(0, store.firstPollSettledAt - monitorStartMs)} ms after start)`);
      return true;
    }
    if (hydrationBoundReached || Date.now() - monitorStartMs >= hydrationMaxMs) {
      bootGateOpen = true;
      warn(`alert-monitor: WARNING — no complete poll within ${Math.round(hydrationMaxMs / 1000)} s of start; evaluating on the data that exists (offline and telemetry-blind alarms still fire)`);
      return true;
    }
    return false;
  };
  /** v1.186.0 — the alarm-count readiness latch (FleetSnapshot.alertsComplete). */
  let alertsCompleteMarked = false;
  /** v1.187.3 (review) — AlertMonitor.alertSetSettledSince: stamped at the first publish of a run
   *  of trusted sets (alertSetTrusted), cleared by any pass whose set is not one. */
  let alertSetSettledSinceMs: number | null = null;
  /** v1.187.3 (review) — the first settled set since boot is logged once. */
  let alertSetSettledLogged = false;

  const evaluate = async () => {
    if (evaluating) return;
    if (!openBootGate()) return;
    evaluating = true;
    try {
      await evaluateInner();
    } finally {
      evaluating = false;
    }
  };

  const evaluateInner = async () => {
    const snap = store.get();
    // v1.186.0 — ask every worker/NWS feed NOW, concurrently, and do not wait on them
    // until the live alarms below are published. Each read settles within
    // ALERT_FEED_BUDGET_MS and never rejects: a feed that misses its budget or fails
    // hands back its LAST GOOD value (see createLastGoodFeed).
    //   - forecast:          the day-ahead forecast (forecastDayAlerts, below).
    //   - storm-prep:        the NWS fetch — no timeout of its own, so a wedged socket
    //                        used to hold every alarm for the undici default.
    //   - curtailmentAlerts: v0.9.77 SoC-saturation curtailment (0 or 1 info entries).
    //   - baselineAlerts / forecastAlerts: v0.10.0 recorder-backed signals, from the
    //                        worker so this 20 s eval never scans SQLite on the main thread.
    const feedReads = Promise.all([
      // v1.220.0 — the forecast as the runway counts it. One still waiting for the worker's first panel basis is a FAILED read, as
      // the 'forecastAlerts' report's is: the last good value stands, and with none these alerts are unknown, not absent.
      feedForecast.read(async () => {
        const f: DayForecast = await analyticsClient().report('alarmForecast');
        if (alarmSolarPending(f)) throw new Error(PANEL_BASIS_PENDING_MESSAGE);
        return f;
      }, ALERT_FEED_BUDGET_MS),
      feedStormPrep.read(() => (deps.stormPrep ?? stormPrepAlerts)(snap.devices), ALERT_FEED_BUDGET_MS),
      feedCurtailment.read(() => analyticsClient().report('curtailmentAlerts'), ALERT_FEED_BUDGET_MS),
      feedBaseline.read(() => analyticsClient().report('baselineAlerts'), ALERT_FEED_BUDGET_MS),
      feedForecastAlerts.read(() => analyticsClient().report('forecastAlerts'), ALERT_FEED_BUDGET_MS),
    ]);
    // v0.23.0 — keep the HA state cache warm for the grid-backstop context when a grid-presence
    // entity is configured (TTL-gated + coalesced, so this is cheap). When no entity is configured
    // the verdict resolves from GRID_AVAILABLE + live import only.
    // v1.197.1 — BEFORE the connectivity context, never between it and computeAlerts. store.get() is
    // the store's live map: a quota landing during this await (a real HA fetch on about every other
    // tick) projects a panel in place. A context built before the await described that panel as dark
    // (no pool onset for it) while computeAlerts read it projected, so its reserve-alarm-blind (the
    // house's, or a secondary panel's) read blind since that quota and was missing for one tick:
    // a "Resolved" push, and the alarm again on the next tick. From the context to computeAlerts the
    // pass is synchronous, so both read one state of the store.
    if (gridPresenceEntityId()) {
      try {
        await haStateCache.refreshIfStale();
      } catch {
        /* best effort — a stale/empty cache resolves to NOT present (safe) */
      }
    }
    // v0.7.7 — build the connectivity context the alerts engine uses to
    // enrich offline/stale alerts with last-data timestamps + source.
    // v1.187.10 — keep the persisted cloud-offline stamps first (stamped on the first offline
    // listing, cleared only by an ONLINE listing), so the offline hint can say how long before
    // this process the device was already listed offline (repairIssues.ts).
    syncCloudOfflineFirstSeen(snap.devices);
    const perDevice: ConnectivityContext['perDevice'] = new Map();
    for (const d of Object.values(snap.devices)) {
      perDevice.set(d.sn, {
        lastMqttAt: store.lastMqttAtBySn.get(d.sn),
        lastSource: store.lastSourceBySn.get(d.sn),
        mqttCount: store.mqttMsgCountBySn.get(d.sn) ?? 0,
        // v1.187.1 — a device with no data this session is described from its first listing.
        firstListedAtMs: store.firstListedAt(d.sn),
        // v1.187.10 — and, when that predates this process, from its persisted offline stamp.
        offlineSinceMs: cloudOfflineFirstSeenAt(d.sn),
      });
    }
    // v1.8.0 (review F3) — the SHP2's pool-unknown onset (post-grace-hold), for
    // the reserve-alarm-blind compensating alert. One SHP2 per home; find it in
    // the snapshot and read the store's tracked onset for that SN.
    // v1.185.0 — and every other panel's, keyed by serial, for its own reserve-blind alert.
    const shp2Sn = findShp2(snap.devices)?.sn;
    const backupPoolUnknownSinceBySn = new Map<string, number | null>();
    for (const p of allShp2s(snap.devices)) backupPoolUnknownSinceBySn.set(p.sn, store.backupPoolUnknownSince(p.sn));
    // v1.11.0 (review F8) — per-DPU inverter-error onset for the dpu-err debounce.
    const dpuErrOnsetBySn = new Map<string, { code: number; sinceMs: number }>();
    for (const d of Object.values(snap.devices)) {
      if (d.projection?.kind !== 'dpu') continue;
      const o = store.dpuErrOnset(d.sn);
      if (o) dpuErrOnsetBySn.set(d.sn, o);
    }
    const connectivity = {
      lastDeviceListAttemptAt: store.lastDeviceListAttemptAt,
      lastDeviceListSuccessAt: store.lastDeviceListSuccessAt,
      perDevice,
      backupPoolUnknownSinceMs: shp2Sn ? store.backupPoolUnknownSince(shp2Sn) : null,
      backupPoolUnknownSinceBySn,
      // v1.187.4 — a panel's onset of before the restart not consumed yet (debouncedOnsetsPending).
      poolUnknownCarryPending: store.poolUnknownCarryPending(),
      poolUnknownCarriedSinceBySn: store.poolUnknownCarried(),
      panelFirstListedBySn: new Map(shp2Panels(snap.devices).sns.map((sn) => [sn, store.firstListedAt(sn)] as const)),
      dpuErrOnsetBySn,
      // v1.14.0 — per-slot SHP2 source-error onsets for the shp2-src-err debounce.
      shp2SrcErrOnsetBySlot: store.shp2SrcErrOnsets(),
      // v1.174.0 — per-string MPPT error onsets for the dpu-pvh-err / dpu-pvl-err debounce.
      mpptErrOnsetByKey: store.mpptErrOnsets(),
      // v1.187.20 (review) — a host-pressure episode carried across the restart, not resumed yet.
      hostPressureCarriedHeldAtMs: hostPressureCarryPendingHeldAt(),
      // v1.208.0 — each panel's standing "Core out of the backup pool" alarm, from the store's tracker.
      poolOutBySn: store.poolOutAlerts(Date.now()),
      // v1.221.0 — what each pool's SoC ladder was last fed, as the ladders report it, and the grid verdict its card takes
      // from it where it reads the pool's Cores.
      ...(ladderFeedOf ? { ladderFeedOf, ladderGridOf: (sn: string) => ladderCardGrid(snap.devices, sn, coresPctOf(ladderFeedOf?.(sn))) } : {}),
      // v1.220.2 — the last verdict of an alert whose input cannot be read on this pass.
      held: heldVerdicts,
    };

    // v0.23.0 — grid-backstop context for the reserve/floor alerts: resolved from the live snapshot
    // and the HA state cache, warmed above.
    const grid = liveGridBackstop(snap.devices);

    // v1.70.0 — on-peak grid-to-battery. On 2026-08-04 the plant spent an on-peak
    // afternoon importing ~16 kW into the packs at 44.4c/kWh with the house drawing
    // 2.6 kW, and nothing noticed. Stays silent at/near the reserve, where buying
    // on-peak is correct outage protection rather than waste.
    const peakFlow = aggregateFleetFlow(snap.devices);
    const peakShp2 = findShp2(snap.devices);
    const fcSlots = peakShp2?.projection.sources?.length
      ? peakShp2.projection.sources
          .filter((src: any) => typeof src.forceCharge === 'string')
          .map((src: any) => ({
            slot: src.slot as number,
            label: ((src.sn && (snap.devices as any)[src.sn]?.deviceName) || `AC${src.slot}`) as string,
            on: src.forceCharge === 'FORCE_CHARGE_ON',
          }))
      : null;
    // heldByChargeWrite — a night-charge restore that did not take leaves the night's target as
    // the panel's reserve; past its restore both money detectors measure against the prior floor.
    const chargeHold = getChargeWriteHold();
    const peakReserve = moneyDetectorReservePct(peakShp2?.projection.strategy?.backupReserveSoc ?? null, chargeHold, Date.now());
    if (peakReserve.heldByChargeWrite !== moneyHeldLogged) {
      moneyHeldLogged = peakReserve.heldByChargeWrite;
      if (moneyHeldLogged) {
        warn(`alert-monitor: heldByChargeWrite — the panel still reads the night charge's ${peakShp2?.projection.strategy?.backupReserveSoc ?? chargeHold?.targetPct ?? '?'}% reserve past its restore; the on-peak money detectors measure against the ${peakReserve.reservePct ?? '?'}% floor until it is restored.`);
      } else {
        log('alert-monitor: heldByChargeWrite cleared — the on-peak money detectors measure against the panel\'s reserve again.');
      }
    }
    const peakCores = peakDrawFlows(snap.devices, Date.now()); // v1.231.0 — a silent Core is read at its panel slot
    const peakDraw = evaluatePeakDraw({
      nowMs: Date.now(),
      slotIntakeW: peakCores.slotIntakeW,
      unreadCores: peakCores.unreadCores,
      gridImportW: peakCores.acInW,
      panelLoadW: peakFlow.panelLoad,
      pvW: peakCores.pvW,
      socPct: peakShp2?.projection.backupBatPercent ?? null,
      reserveSocPct: peakReserve.reservePct,
      heldByChargeWrite: peakReserve.heldByChargeWrite,
      panelReserveSocPct: peakShp2?.projection.strategy?.backupReserveSoc ?? null,
      gridPresent: grid.present,
      // v1.71.0 — Charge Now is a PER-DPU setting, so name the Cores actually
      // drawing. Same acInWatts field the total sums, so parts == total.
      // v1.231.0 — exactly those (peakDrawFlows): every Core with a projection was listed, so an offline one could be named on a held figure.
      coreDraws: peakCores.coreDraws,
      // v1.80.0 — ch{n}ForceCharge from the SHP2 quota: name each slot by its
      // Core (via the slot's SN) so the alert can say WHICH unit has Charge Now
      // on, instead of inferring the setting from power flow. (v1.84.0: built
      // as fcSlots above the call so the responder gets channel numbers too.)
      forceCharge: fcSlots?.map(({ label, on }) => ({ label, on })) ?? null,
    }, tariffModelFromEnv());
    // v1.84.0 — publish the observation (verdict + slot numbers) for the
    // Charge Now responder's tick in index.ts. Same set/get pattern as
    // messageRateFloorAlert.
    setLastPeakDrawObservation({ verdict: peakDraw, forceChargeSlots: fcSlots, slotsReadAtMs: peakShp2 ? store.settingsReadAtMs(peakShp2.sn) : null, atMs: Date.now() });

    // v1.187.0 — on-peak grid while the house pool sits IDLE above its reserve (the panel's
    // re-entry band after a hold; 2026-09-28: 4.27 kWh at 44.2¢ with the pool at 26% over a
    // 16% reserve). The house panel's own readings, and only while they are live: a frozen
    // projection reads its last channel watts forever. Advisory: warning/low, never audible.
    const idleNowMs = Date.now();
    // v1.187.23 — the kWh above the reserve on the pool's measured capacity: the forecast feed's
    // last good value carries it (DayForecast.poolFullWh, with its poolCapacityBasis — the pair
    // from one forecast); read once here and again, unchanged, by the publish-first set below (no
    // await between them).
    const forecastNow = feedForecast.peek();
    const idlePool = evaluateIdlePool(idlePoolInputsFrom(snap.devices, grid.present, idleNowMs, forecastNow, chargeHold), tariffModelFromEnv());
    idlePoolFiredDayOnDisk = persistIdlePoolFiredDay(idlePoolStatePath, idlePoolFiredDayOnDisk);

    // v1.186.0 — the LIVE-SNAPSHOT alarms: everything computed from the snapshot and
    // main-thread state, none of it from the worker. These publish before any wait. Split
    // in two only so the assembled list keeps its pre-v1.186.0 order (worker-served alerts
    // sat between them), which a stable sort then preserves among equal-rank alerts.
    // v1.187.21 — no peer-spread stamp here any more: v1.187.0's quietPeerSpreadUnderHeldCritical
    // kept a pack's peer cell-spread outlier off the speakers while its vdiff-crit was held by a
    // bounded mute, and that outlier is now never audible at warning (analytics.computeLearnedAlerts).
    // v1.187.3 (review) — when the live alarms were computed, and which in-memory onset clocks are
    // withholding a fault at that moment (alertSetTrusted). A pass whose first publish (below: these
    // live alarms and each feed's last value) is not a trusted set clears the settled stamp BEFORE
    // it publishes, so the broadcast never reads a stale stamp beside a set with a withheld fault.
    const liveAtMs = Date.now();
    // v1.195.0 — with the device map computeAlerts reads: a dark panel whose carried reserve-blind
    // alarm is in the set already is not pending (darkPanelBlindRaised).
    const pendingOnsets = debouncedOnsetsPending(connectivity, liveAtMs, snap.devices);
    if (!alertSetTrusted({ firstPollSettledAt: store.firstPollSettledAt, feedsInSet: alertFeeds.map((f) => f.warm()), liveAtMs, pendingOnsets })) {
      alertSetSettledSinceMs = null;
    }
    const liveHead: Alert[] = [
      // v1.185.0 — each pool's own verdict, on a multi-panel plant only (one panel: `grid`, unchanged).
      ...computeAlerts(snap.devices, connectivity, grid,
        shp2Panels(snap.devices).sns.length > 1 ? (sn: string) => livePoolGridBackstop(snap.devices, sn) : undefined),
      ...computeLearnedAlerts(snap.devices),
      ...peakGridDrawAlerts(peakDraw, Date.now()),
      ...peakIdlePoolAlerts(idlePool, idleNowMs), // v1.187.0
    ];
    // v1.187.1 — the knee sessions computeAlerts just advanced, written only when one changed.
    vdiffKneeOnDisk = persistVdiffKneeSessions(vdiffKneeStatePath, vdiffKneeOnDisk);
    // v1.187.20 (review) — and the host-pressure episode computeAlerts just advanced.
    hostPressureOnDisk = persistHostPressureEpisode(hostPressureStatePath, hostPressureOnDisk);
    // v1.219.0 — and the panel-slot battery temperature episodes it just advanced.
    persistPanelSlotTemp(panelSlotTempStatePath, Date.now());
    // v1.216.7 — the Cores a panel lists in a connected slot: a per-device gap's text names what under-counts for them.
    const gapPanelSns = shp2ConnectedDpuSns(snap.devices);
    const liveTail: Alert[] = [
      // v0.83.0 — recorded telemetry blackouts (host power loss / add-on stop /
      // MQTT stall) surfaced as operator push alerts. Reads the recorder's durable
      // gaps sidecar, so a gap detected AT BOOT (spanning the very restart that
      // caused it) still fires after the process comes back.
      // v1.155.0 — the device map names a per-device gap's SN ("Core 2").
      ...outageAlerts(recorder.telemetryGaps(), Date.now(), OUTAGE_ALERT_OPTS, (sn) => snap.devices[sn]?.deviceName, (sn) => gapPanelSns.has(sn), coreFeedIsAdvisory(snap.devices)),
    ];
    // v1.187.22 — the audible-channel alerts are read when each set is ASSEMBLED, not once with
    // the live alarms: the second assembly follows the worker wait (up to ALERT_FEED_BUDGET_MS),
    // and a probe that restored the channel inside that wait left the stale "unreachable" in the
    // set the tick then dispatched (2026-10-12: restored 22:06:08, pushed 22:06:09, its
    // "Resolved" at 22:06:29). Same position in the set as before, so the order is unchanged.
    const liveAudible = (): Alert[] => [
      // v0.84.0 — audible-delivery self-alert. When audible broadcasting is
      // enabled but the broadcast monitor has CONFIRMED no reachable speaker
      // (Music Assistant down → its media_players go unavailable), surface it as
      // a WARNING push. This is the ONLY component that can report a dead audible
      // channel — the audible path itself can't announce its own outage. It rides
      // this push path (working) with full dedup/quiet-hours; conditionFromAlerts
      // excludes its id so it never tries to chime. Null health (unprobed/boot/
      // transient) yields no alert — see broadcastHealthAlert.
      ...(() => { const a = broadcastHealthAlert(getBroadcastHealth(), Date.now()); return a ? [a] : []; })(),
      // v1.186.0 — and the PARTIAL channel: some, not all, configured speakers usable, named.
      // Same push path, same exclusion from the audible condition (the system-audible prefix);
      // it yields to the unreachable alert above once no speaker is usable.
      ...(() => { const a = broadcastDegradedAlert(getBroadcastHealth(), Date.now()); return a ? [a] : []; })(),
    ];
    const liveTailRest: Alert[] = [
      // v0.93.0 (audit #1 phase-2) — devices whose incoming message RATE has
      // collapsed below their learned baseline while `lastUpdated` stays fresh
      // (the SHP2 ~13 h crawl that defeated the staleness + gap detectors). The
      // 60 s rate-floor tick in index.ts publishes the collapsing set; this turns
      // each into a WARNING push, riding the SAME notify path as offline/stale.
      ...rateFloorAlerts(getRateFloorCollapses()),
      // v1.69.0 — "the add-on can see nothing" is itself an alarm condition, and the
      // only one where silence is the dangerous outcome rather than the safe one.
      ...(() => {
        const blindNowMs = Date.now();
        const blindDevices = store.get().devices;
        const verdict = assessBlind({
          nowMs: blindNowMs,
          bootMs: PROCESS_BOOT_MS,
          projectedDeviceCount: Object.values(blindDevices)
            .filter((d: any) => d?.projection?.kind === 'dpu' || d?.projection?.kind === 'shp2').length,
          ...pollState(),
          lastHealAtMs: null, // heal is driven in index.ts; the alert only reports
        });
        // v1.154.0 — which panel the failure names and who is still reporting, so a
        // stale panel is not announced as "the alarm system is blind".
        const blindAlerts = telemetryBlindAlerts(verdict, blindNowMs, blindAlertContext(blindDevices, verdict.failure, blindNowMs, { isOutsideHomePool: (sn) => isOutsideHomePool(sn, blindDevices) }));
        // v1.221.0 — and what each pool's SoC ladder reads meanwhile, where it reads the pool's Cores (ladderOnCores).
        for (const sn of shp2Panels(blindDevices).sns) {
          const reads = ladderOnCores(blindDevices[sn], ladderFeedOf?.(sn), sn === poolOutHouseSn(blindDevices), blindNowMs);
          if (reads != null) for (const a of blindAlerts) {
            // With every poll failing the alarm says that no other one can fire. A ladder that hears its Cores' own streams can.
            const still = reads.reading && a.detail.includes('they cannot fire while this is true');
            const lead = a.detail.includes(' One alarm can still fire: ') ? 'And one more' : 'One alarm can still fire';
            a.detail += still ? ` ${lead}: ${reads.says.replace(/^The /, 'the ')}` : ` ${reads.says}`;
            (a.facts ??= []).push({ label: 'Alarm ladder reads', value: reads.fact });
          }
        }
        // v1.166.0 — REMEDIATE FIRST, ALARM ONLY IF IT FAILS (blindRemediation.ts). In
        // THIS tick, so the hold can never lag the alert: a first tick that escaped the
        // hold would speak. Held = non-annunciating (no voice, no push), still on-screen.
        const remediation = blindRemediationStep(
          blindNowMs, blindAlerts.some((a) => a.id === TELEMETRY_BLIND_ALERT_ID), log,
        );
        if (remediation.hold) for (const a of blindAlerts) a.annunciate = false;
        // v1.187.0 review — the hold names itself like every other mute (diagnostic only; the
        // silent-critical line skips this id — the hold logs its own phases).
        if (remediation.hold) for (const a of blindAlerts) a.muteReason = MUTE_REASON_REMEDIATION;
        return blindAlerts;
      })(),
    ];
    // v1.186.0 — the WORKER/NWS-served alerts, from each feed's value — fresh, or carried
    // from its last good read. A feed with no value yet contributes nothing: its alerts
    // are unknown, and the paths that would read that as recovery wait (see below).
    // The main-thread transforms (grid, starved feed) re-apply to a carried value every
    // tick, so they always judge it against the live state.
    const workerDerived = (v: {
      forecast: DayForecast | null;
      stormPrep: Alert[] | null;
      curtailment: Alert[] | null;
      baselineAlerts: Alert[] | null;
      forecastAlerts: Alert[] | null;
    }): Alert[] => {
      const baselineAlerts = v.baselineAlerts ?? [];
      const forecastAlerts = v.forecastAlerts ?? [];
      let forecastDay: Alert[] = [];
      if (v.forecast != null) {
        try {
          // v0.59.0 — pass grid presence so a projected dip below reserve reads as
          // informational ("if islanded") when the grid is backstopping the load.
          forecastDay = forecastDayAlerts(v.forecast, grid);
        } catch (e: any) {
          log(`forecast: day-ahead failed — ${e?.message ?? e}`);
        }
      }
      return [
        // v1.184.0 — the starved-feed rule, with the MAIN thread's rate-floor state (idle-held exempt).
        ...applyStarvedFeedFilter(baselineAlerts, getRateFloorCollapses().map((c) => c.sn), rateFloorIdleHeldSns()),
        // v1.181.0 — the runtime alert's grid rule, with the MAIN thread's live resolver.
        ...applyRuntimeGrid(forecastAlerts, grid.backstopping === true),
        ...forecastDay,
        ...(v.stormPrep ?? []),
        ...(v.curtailment ?? []),
      ];
    };
    // v0.26.0 — central spare gate. A bench spare (in SPARE_DPU_SNS, not wired
    // into the SHP2) is online for diagnostics but must NEVER chime/push. v0.16.4
    // only gated the offline/stale branches; the learned/forecast/baseline emitters
    // had no membership filter, so a spare's peer-*/forecast-imbalance/baseline
    // alerts went out live. Stamp annunciate:false on every alert whose id carries
    // an expected-offline-spare SN (idempotent with the per-emitter threshold gate
    // in alerts.ts). Keeps the alert visible in the UI; auto-re-arms the instant the
    // spare is wired into an SHP2 (shp2ConnectedDpuSns then includes it).
    // v1.186.0 — the mute list is computed ONCE per tick (advanceOffPanelStreaks advances
    // its streaks) and stamped on both publishes below.
    // v1.187.0 — the spares are kept apart too, so the stamp can say WHICH policy muted it.
    let mutedSpareSns: string[] = [];
    let rosterUnsettledSns: string[] = []; // v1.187.1 (review) — see rosterMuteUnsettledSns
    const muted: string[] = (() => {
      const connectedSns = shp2ConnectedDpuSns(snap.devices);
      const mutedSpares = benchSpareSns().filter((sn) => isExpectedOfflineSpare(sn, connectedSns));
      // v1.95.0 — OFF-PANEL demotion. The static allowlist only ever described
      // the bench at the moment it was written. After the 2026-08-20 physical
      // reconfiguration it was inverted: a benched Core that is NOT in the
      // literal annunciated at full volume (19 of 19 pushes in one audit window
      // and 48 of 67 seconds of audio were hardware that cannot deliver a watt
      // to the house), while a live home Core sat in the literal.
      //
      // A DPU absent from a NON-EMPTY SHP2 roster is off-panel. HYSTERESIS is
      // mandatory: a single flickering `isConnect` must never silence a real
      // home Core, so demotion requires OFF_PANEL_DEMOTE_TICKS consecutive
      // absences while re-arming happens on the FIRST sighting — fast to arm,
      // slow to disarm.
      //
      // CARVE-OUT: a critical Thermal alert is NEVER demoted. A bench pack that
      // is overheating is exactly the case where the operator must be paged
      // regardless of where the hardware is wired.
      const offPanel = advanceOffPanelStreaks(snap.devices, connectedSns, offPanelStreak);
      if (connectedSns.size > 0) panelRosterSeen = true;
      rosterUnsettledSns = rosterMuteUnsettledSns(snap.devices, offPanelStreak, panelRosterSeen);
      // v1.129.0 — MULTI-PANEL DISARM. Both mute lists are derived from the
      // membership model, and with a second panel present that model is known
      // unsound: a Core wired to panel #2 is absent from the roster for a WIRING
      // reason, not because it is bench hardware. Demoting on that basis is
      // exactly the silent-unmonitoring failure the guard alert is raised to
      // announce, so while it stands the app does not get to mute anything.
      // Streaks still advance (so the moment the census returns to one panel the
      // hysteresis is already warm), and the guard alert itself is exempt via
      // isNeverMutedAlert regardless.
      // v1.185.0 — narrowed to the window in which the union roster is actually unsound: some
      // panel on the account has no projection yet, or lists no connected source (a reply that
      // omitted its sources subtree). Both hide that panel's Cores from the union, which is the
      // WIRING-reason absence above. Once every panel reports its roster, a Core on neither is
      // genuinely off-panel, and the second panel's Cores re-arm on first sighting. One panel:
      // never disarmed, as before.
      const multiPanel = multiPanelRosterUnsound(snap.devices);
      mutedSpareSns = multiPanel ? [] : mutedSpares;
      return multiPanel ? [] : [...new Set([...mutedSpares, ...offPanel])];
    })();
    lastRosterMute = { muted, spares: mutedSpareSns }; // v1.187.10 — rosterMuteReasonForSn
    // v1.197.0 — the maintenance windows, read once per tick and stamped on both publishes: only those
    // on a Core in the live map (windowsOnCores). The stamp checks each window's end and limit itself
    // (maintenanceWindow.windowInForce).
    const maintNow = Date.now();
    const maintWindows = windowsOnCores(deps.maintenance?.windows() ?? [], snap.devices);
    const assemble = (workerAlerts: Alert[]): Alert[] => {
      const all = [...liveHead, ...workerAlerts, ...liveTail, ...liveAudible(), ...liveTailRest]
        .sort((a, b) => sevRank[a.severity] - sevRank[b.severity] || a.category.localeCompare(b.category));
      // v1.187.0 — the roster mute, with its reason (diagnostic only) taking precedence over a
      // condition gate's (applyRosterMute).
      // v1.197.0 — then a shelved Core's own alerts (applyMaintenanceMute): the push gate below and
      // the broadcast (store.get().alerts) both read the stamp, so push and voice are held together.
      for (const a of all) {
        applyRosterMute(a, muted, mutedSpareSns);
        applyMaintenanceMute(a, maintWindows, maintNow);
      }
      return all;
    };
    const publish = (set: Alert[]): void => {
      store.setAlerts(set);
      currentIncidents = buildIncidents(set);
    };
    // v1.186.0 — PUBLISH FIRST: the live alarms, plus each feed's last good value, before
    // any wait on the worker. The screen and the broadcast (store.get().alerts) see an
    // offline, blind, reserve or thermal alarm on the tick it is computed.
    publish(assemble(workerDerived({
      forecast: forecastNow,
      stormPrep: feedStormPrep.peek(),
      curtailment: feedCurtailment.peek(),
      baselineAlerts: feedBaseline.peek(),
      forecastAlerts: feedForecastAlerts.peek(),
    })));
    // Then the worker gets its budget (already running since the top of the tick), and the
    // tick continues on whatever landed — or on the carried values.
    const [rForecast, rStormPrep, rCurtailment, rBaseline, rForecastAlerts] = await feedReads;
    const alerts = assemble(workerDerived({
      forecast: rForecast.value,
      stormPrep: rStormPrep.value,
      curtailment: rCurtailment.value,
      baselineAlerts: rBaseline.value,
      forecastAlerts: rForecastAlerts.value,
    }));
    // v1.186.3 — a NON-device id re-tracks on the first run or on its feed's first delivery only
    // (storm-prep; bootRetrackDecision), as before v1.186.3: an NWS warning issued an hour into
    // a cloud outage is a new storm, not one that stood across the restart.
    const nonDeviceFirstDeliveryIds = new Set<string>(
      firstRun || !rStormPrep.firstDelivery ? [] : (rStormPrep.value ?? []).map((a) => a.id),
    );
    // v1.166.0 — a CRITICAL held silent by policy must say so, or it reads as broken.
    // v1.187.0 — naming the device, the pack and the stamped reason (silentCriticalLine).
    for (const a of silentCriticalEdges(silentCriticalLogged, alerts)) log(silentCriticalLine(a));
    publish(alerts);
    // v1.197.0 — step the maintenance windows on the set just published: what each held, whether its
    // Core is back to normal, and its end (pushed and logged by the controller). An end takes effect
    // on the next tick. The device map counts only once hydrated: an empty boot map removes nothing.
    if (deps.maintenance) {
      try {
        deps.maintenance.observe(alerts, storeHydrated() ? snap.devices : null, maintNow);
      } catch (e: any) {
        warn(`maintenance: step failed (${e?.message ?? e})`);
      }
    }
    // v1.187.3 (review) — the settled stamp, judged on the set just published: its live part (above)
    // and each feed's value as this pass read it. Stamped at the first such publish and kept while
    // every pass's set is one; a pass whose set is not cleared it before its first publish (above).
    // ★ It vouches for PROVENANCE, not freshness: a warm feed whose newer delivery lands after this
    // pass's read does NOT clear it — that delivery joins at the next publish (≤ one pass, the same
    // latency as any all-clear). Clearing on such landings could leave a recovery unannounced.
    const feedsInSet = [rForecast, rStormPrep, rCurtailment, rBaseline, rForecastAlerts].map((r) => r.warm);
    if (alertSetTrusted({ firstPollSettledAt: store.firstPollSettledAt, feedsInSet, liveAtMs, pendingOnsets })) {
      if (alertSetSettledSinceMs == null) alertSetSettledSinceMs = Date.now();
      if (!alertSetSettledLogged) {
        alertSetSettledLogged = true;
        log(`alert-monitor: the alert set is settled ${Math.round((liveAtMs - store.firstPollSettledAt) / 1000)} s after the first poll — every feed delivered on a hydrated store, the boot onset debounces have run, and no onset clock is withholding a fault`);
      }
    }
    // v1.186.0 — the counts publish once this set is COMPLETE: a hydrated store with every feed
    // delivered, or the bound (publishReadiness 'alerts'). A latch: a later cold read carries.
    // v1.220.0 — while a cold feed's last read was refused as waiting for the panel solar basis (a wait bounded at
    // PANEL_BASIS_WAIT_MAX_MS), the bound waits out that wait as well: counts published sooner would drop those alerts, then
    // raise them again.
    const basisHeld = alertFeeds.some((f) => !f.warm() && (f.status().lastError ?? '').includes(PANEL_BASIS_PENDING_MESSAGE));
    const countsBoundMs = basisHeld ? Math.max(ALERT_COUNTS_READY_MAX_MS, PANEL_BASIS_WAIT_MAX_MS + 60_000) : ALERT_COUNTS_READY_MAX_MS;
    if (!alertsCompleteMarked && ((storeHydrated() && alertFeedsWarm()) || Date.now() - monitorStartMs >= countsBoundMs)) {
      alertsCompleteMarked = true;
      store.markAlertsComplete();
    }

    const now = Date.now();
    const nowDate = new Date(now);
    /**
     * Close out a tracked alert: cleared-log record (debounce-gated), digest
     * visibility, telemetry, and removal from `tracked`.
     *
     * v1.102.0 — extracted so the pack-residency check below can retire an
     * alert through the EXACT same path a natural clear uses. Sharing the path
     * is the point: a residency change must produce an honest closed record,
     * not a silently-dropped entry.
     */
    const retireTrackedAlert = (id: string, t: TrackedAlert, nowMs: number, replacedBy?: string, ended?: { prefix: string; title: string; body: string }, replacedSinceMs?: number): void => {
      // v1.130.0 — the TRUE onset, not the in-memory one.
      //
      // `t.firstSeen` is re-stamped by the firstRun re-track on every boot, so any
      // episode spanning a restart was recorded from the restart. Measured
      // 2026-09-04: a backup-soc-40 episode continuously true from 17:55:07 was
      // filed as raisedAt 19:45:14 / durationMs 127883 — **128 seconds for a
      // 1 h 52 m condition, a 52x truncation**, because a restart landed 12 s
      // before the clear.
      //
      // Two harms. Forensically the RMA evidence trail understates how long a
      // fault stood. Worse for the tuner: `neverClearedCount` (longActive) is the
      // only numerator holding a family below Rule 4's 0.2 threshold, so
      // truncation makes a genuinely multi-hour episode count as a shortClear and
      // pushes the family toward auto-silence.
      //
      // alertOnset.ts exists precisely for this — it persists true onset across
      // restarts — and retireTrackedAlert simply predates it.
      const trueFirstSeen = getAlertOnset(id) ?? t.firstSeen;
      const duration = nowMs - trueFirstSeen;
      if (duration >= DEBOUNCE_MS) {
        // v1.14.0 — persist the alert at its PEAK severity over its life, so a
        // dual-severity alert that de-escalated before clearing keeps its
        // critical-history record (and eviction protection).
        const peak = t.peakSeverity != null ? moreSevere(t.peakSeverity, t.alert.severity) : t.alert.severity;
        // v1.123.0 — the record's body is the OPENING one (it belongs to
        // `raisedAt`), carried at the episode's PEAK severity (v1.14.0). The
        // closing body is preserved separately rather than overwriting it.
        // `openingAlert` is optional so records rehydrated from a pre-v1.123.0
        // persisted log still retire correctly, falling back to the old behaviour.
        const opening = t.openingAlert ?? t.alert;
        // v1.227.0 — the ISA priority goes with the level it belongs to. The opening one won over the peak on the page (priorityOf reads it
        // first): an episode that opened Medium beside a backstopping grid and turned critical was listed as Medium, out of "Critical + High".
        const recordedAlert = peak !== opening.severity || t.worst != null ? { ...opening, severity: peak, priority: t.worst?.alert.priority } : opening;
        const changed =
          opening.title !== t.alert.title
          || opening.detail !== t.alert.detail
          || opening.severity !== t.alert.severity;
        // v1.220.2 — an end that is not a clear (srcErrUnreadNotice) is filed in its own words. v1.225.0 — a Core's error code likewise.
        const filed = ended ?? coreErrEndNotice(t.alert, snap.devices);
        clearedLog.unshift({
          alert: recordedAlert,
          ...(filed
            ? { closedAs: { title: `${filed.prefix}: ${filed.title}`, detail: filed.body, severity: t.alert.severity } }
            : changed
              ? { closedAs: { title: t.alert.title, detail: t.alert.detail, severity: t.alert.severity } }
              : {}),
          ...(t.worst != null ? { peakAs: { title: t.worst.alert.title, detail: t.worst.alert.detail, atMs: t.worst.atMs } } : {}), // v1.227.0
          raisedAt: trueFirstSeen,
          clearedAt: nowMs,
          durationMs: duration,
          // v1.187.1 — pushed, and on screen only by the roster: what a full ledger drops first.
          ...clearedRetention(t, muted),
        });
        if (clearedLog.length > CLEARED_LOG_MAX) evictOldestCleared(); // v1.12.0 (F19) — noise-first eviction
        persistClearedLog(); // v0.85.0 — survive restarts (the daily Pi power cut)
      }
      // v0.9.59 — records shortClear / longActive events into the family rollup
      // and appends them to the persisted telemetry log.
      // v1.75.0 — a digest-held alert that self-resolves must stay VISIBLE in the
      // morning digest (with its true duration), not silently vanish.
      // v1.220.1 — a hold restored after a restart too (queuedRehydrated): it was neither pending nor on this list, so an
      // alert held at 02:00, carried over a restart and cleared at 04:00 was reported nowhere.
      if (t.queued || t.queuedRehydrated) {
        // v1.220.2 — dated when it left the set (absentSince), never later: `nowMs` is when its "Resolved" could be sent. A
        // hand-off is dated when this one was gone AND the worse one stood, the later of the two: the worse alert can rise
        // inside this one's resolve wait, and the hand-off itself is seen only once that wait is over.
        const worseSince = replacedBy == null ? null : (replacedSinceMs ?? nowMs); // since when the worse alert has stood
        const endedAt = Math.min(nowMs, Math.max(t.absentSince ?? nowMs, worseSince ?? 0));
        // v1.220.2 — "self-resolved" in the digest of a circuit that read 0 W, of a string that went dark, or of an
        // energy-source error whose slot went unread, is the same false all-clear as on the phone: the end notice's own
        // words (`ended`, passed in; else what the reading says now, endNotices.ts).
        const readEnd = ended != null || replacedBy != null ? null : readingEndNotice(t.alert, snap.devices);
        const endedAs = ended != null ? `${ended.prefix}: ${ended.title}` : readEnd?.prefix != null && readEnd.read != null ? `${readEnd.prefix}: ${readEnd.read}` : undefined;
        noteOvernightEnd(id, t.alert, { raisedAt: trueFirstSeen, clearedAt: endedAt, ...((t.failedSends ?? 0) > 0 || t.pushMissed === true ? { pushFailed: true as const } : {}), ...(endedAs != null ? { endedAs } : {}), ...(replacedBy != null ? { replacedBy } : {}) });
      }
      // v1.186.0 — only an episode that is in the rollup lands its clear there.
      if (autoTuneClearCounts(t)) recordClear(t.alert, duration, nowMs);
      tracked.delete(id);
    };

    const packResidencyChanges: Array<{ id: string; from: string; to: string }> = [];
    const currentIds = new Set(alerts.map((a) => a.id));

    // v1.102.0 — PACK-RESIDENCY CHECK. Alert ids are keyed (chassis, slot), so
    // when a pack is physically moved the same id silently continues onto
    // different hardware: on 2026-08-20 `vdiff-crit-<sn>-1` carried straight
    // through a swap with no resolve and no re-raise, its detail changing from
    // "Deviant cell #31 (-105 mV)" to "cell #32 (-84 mV)" mid-episode. One
    // cleared-alert record then described two different batteries — which is
    // exactly the evidence trail an RMA depends on.
    //
    // The BMS reports packSn on every read, so a change under a live id means
    // the subject was replaced. Retire the tracked entry through the SAME path a
    // real clear uses (so the old episode closes with an honest duration and
    // lands in the cleared log) and let the rising-edge loop below open a fresh
    // one for the new hardware.
    // v1.173.0 — the retired episode's notify record and onset belong to the OLD pack. Left in
    // place, the rising edge below re-tracked the new pack's alert as "already notified" (its
    // first push was swallowed — critical-to-critical included, no escalation) and inherited the
    // old onset (its cleared record spanned two batteries). A card the old episode put on the
    // operator's screen is still owed a dismissal, so the delivered-push flag carries over.
    packResidencyChanges.push(...detectPackResidencyChanges(alerts, tracked));
    const packReplaced = new Map<string, { pushSent: boolean }>();
    for (const c of packResidencyChanges) {
      const t = tracked.get(c.id)!;
      packReplaced.set(c.id, { pushSent: t.pushSent === true });
      retireTrackedAlert(c.id, t, now); // reads the OLD onset — must precede the restamp
      if (!owedAfterHandoff.has(c.id) && persistedNotified.delete(c.id)) persistNotified(); // v1.220.1 — an owed record is an older card's
      restampAlertOnset(c.id, now);
    }
    // v1.x (r25) — the restart-persistent onset sidecar is synced AFTER the
    // falling-edge/dwell loop below (see the syncAlertOnsets call there) so it
    // keys on the POST-dwell surviving roster (`tracked`), not the raw per-tick
    // `currentIds`: an alert held through a resolve-dwell (briefly absent, then
    // back) keeps its true onset instead of being pruned and re-stamped.

    if (packResidencyChanges.length > 0) {
      for (const c of packResidencyChanges) {
        log(`alerts: ${c.id} — pack replaced (${c.from} -> ${c.to}); closing that episode and opening a new one so one record never describes two batteries`);
      }
    }

    // v1.208.0 — "CORE OUT OF THE BACKUP POOL" RAISED AGAIN AFTER THE ALARM ON RECORD ENDED. A "Resolved" waits for
    // the notify quiet hours to end, and with it the tracked entry (still marked notified) and the notify record: an
    // alarm that rose again in that time continued the old entry, or was taken as already notified after a restart,
    // and was never pushed. A second loss in one night left nothing on the phone but the first one's card (slot 1 out
    // at 23:10 and back at 23:23, slot 2 out at 01:00: one push, naming slot 1). The tracker's own end record says
    // which it is (poolOutEndedEpisodeAt): an end at or after the push on record means that push's alarm is over and
    // the one standing is NEW. The old episode is closed at that end, through the path a clear uses, and the
    // rising-edge loop below opens a fresh entry, pushed at the next evaluation under the same card. The card the old
    // episode put on the screen is still owed its dismissal, so the delivered-push flag carries over.
    // v1.219.0 — the same for a panel-slot battery temperature id. Its tracked entry was marked when the id left the set
    // (endedOnRecordMs, the falling edge below), so the one standing now is a new alarm, whatever the times say. With no
    // entry (the first evaluation after a restart) only the times are left: panelSlotTempEndedEpisodeAt.
    for (const a of alerts) {
      const rec = persistedNotified.get(a.id);
      const t = tracked.get(a.id);
      const endedAt = poolOutEndedEpisodeAt(a, rec, (sn, pushedAtMs) => store.poolOutEndedSince(sn, pushedAtMs))
        ?? (t ? t.endedOnRecordMs : panelSlotTempEndedEpisodeAt(a, rec));
      if (endedAt == null) continue;
      packReplaced.set(a.id, { pushSent: rec?.sent === true || t?.pushSent === true });
      if (t) retireTrackedAlert(a.id, t, endedAt); // reads the OLD onset — must precede the restamp
      persistedNotified.delete(a.id);
      persistNotified();
      restampAlertOnset(a.id, now);
      log(`notify: "${a.title}" is a new alarm — the one on record ended at ${new Date(endedAt).toISOString()} (its notice was still waiting); this one is pushed`);
    }

    // v1.186.0 — new alerts whose feature snapshot is taken after this tick's dispatches.
    const featureCaptures: Alert[] = [];
    // Rising edges + debounce
    for (const a of alerts) {
      const existing = tracked.get(a.id);
      if (!existing) {
        // v1.186.0 — the feature snapshot (v0.9.25/v0.9.59) no longer runs here: it
        // awaited the worker in the middle of dispatch. See captureFeaturesDetached.
        featureCaptures.push(a);
        // v0.9.59 — record the rise in the family rollup and persist it.
        // Previously rise counts were only incremented at clear time,
        // which made the chronic-noise rule blind to permanently-active
        // alerts (they never cleared, so never got counted).
        // v1.130.0 — but NOT for an alert that was already standing before this
        // process started: that is a re-track, not a rising edge. See isBootRetrack.
        // v1.186.0 — a worker feed's first delivery is that feed's first run
        // (bootRetrackDecision), and only an ANNUNCIATING alert feeds the auto-tune
        // rollups (autoTuneCounts): a bench spare's churn must not demote a home Core's push.
        // v1.186.3 — a device-derived id on its first appearance since boot, whichever pass
        // that is; any other id on its feed's first delivery.
        const boot = bootRetrackDecision({
          firstRun,
          firstAppearance: isDeviceDerivedAlertId(a.id) ? !seenSinceBoot.has(a.id) : nonDeviceFirstDeliveryIds.has(a.id),
          priorOnsetMs: getAlertOnset(a.id), bootMs,
        });
        seenSinceBoot.add(a.id);
        const counts = autoTuneCounts(a);
        let rollupScope: RollupScope | undefined;
        if (boot.retrack) {
          log(`alerts: "${a.id}" re-tracked across a restart — not counting a rise (condition predates this process)`);
          if (counts) rollupScope = 'retrack';
        } else if (counts) {
          recordRise(a, now);
          rollupScope = 'rise';
        }
        // v0.15.21 — an alert already pushed (recorded in notify-state.json) must
        // not re-push when it "rises" again here: analytics warm-up re-deriving
        // it post-boot, OR its tracked entry having been dropped and recreated
        // while the persisted record still stands. The suppression is correct in
        // all those cases.
        // v0.74.0 — corrected the log wording only. It previously asserted "was
        // already notified before restart", which misled restart-triage: the gate
        // keys purely on the persisted record, so it also fires in steady state
        // far from any restart. The suppression ACTION is unchanged.
        // v1.220.3 — nor on a record the boot sweep has read as ended in this process (sweepReadEnded: after a restart in the
        // quiet hours the alert was not in the set, on the sweep's own evidence, and its "Resolved:" was waiting for them
        // to end). That episode is over, and its record takes the owed form, exactly as an end read in the quiet hours
        // without a restart leaves it: the alert that stands now is judged as a new one (held for the digest, or pushed
        // where it breaks the quiet hours), and the card is closed once: by the end of this one once it is announced, or
        // when the quiet hours are over if it is gone by then.
        const pushedBefore = persistedNotified.get(a.id);
        if (sweepReadEnded.delete(a.id) && pushedBefore != null && pushedBefore.sent && pushedBefore.owed !== true) {
          persistedNotified.set(a.id, { ...pushedBefore, sent: false, owed: true });
          persistNotified();
          log(`notify: "${a.title}" is active again — the one on record was read as ended after the restart (its "Resolved:" was waiting for the quiet hours to end); this one is judged as a new alert`);
        }
        const rec = persistedNotified.get(a.id);
        // v1.220.1 — but never on an OWED record: that episode is over (a worse alert took it over), and only its "Resolved:"
        // is outstanding. Whatever rises now is pushed, as it always was: a second Freeze Watch under tonight's warning, or
        // a new critical warning at 00:30 while the ends of two earlier ones wait for the quiet hours. A step back down is
        // pushed too. It cannot be told from a new episode, and a message too many is the safe side.
        const alreadyNotified = rec != null && rec.owed !== true;
        if (rec?.owed === true && !owedAfterHandoff.has(a.id)) owedAfterHandoff.set(a.id, owedFromRecord(a.id, rec)); // after a restart, before the boot sweep
        if (alreadyNotified && !boot.seedAsBoot) {
          log(`notify: "${a.title}" already has a notification on record (notify-state) — suppressing duplicate push`);
        }
        // v0.83.0 — outage EVENTs are NOT firstRun-seeded (see bootSeedNotified),
        // so a restart-spanning outage recorded before the monitor starts still
        // fires its push on the boot that follows it, instead of being swallowed.
        // v1.197.0 (review) — nor an alert a maintenance window held: it was never pushed.
        // v1.220.1 — what was announced before the restart (pushed, or held for the digest) and has left the set since.
        const announced = boot.seedAsBoot ? [...[...persistedNotified].filter(([, r]) => recordDelivered(r)).map(([id]) => id), ...rehydratedHolds] : [];
        // v1.220.3 — the process before this one left it on file as muted and never announced (3). Read before its entry is dropped.
        const mutedBefore = boot.seedAsBoot && !rehydratedHolds.has(a.id) && priorPush?.get(a.id) === 3;
        // v1.220.2 — nor one the process before this one never announced. Not one that is itself a restored hold (the digest
        // has it) unless that hold was a push that failed (state 1), and judged once: its entry is dropped from what that
        // process left, so only its first appearance asks.
        const unannounced = boot.seedAsBoot && (!rehydratedHolds.has(a.id) || priorPush?.get(a.id) === 1)
          && bootUnannounced({ prior: priorPush, id: a.id, priorOnsetMs: getAlertOnset(a.id), qualifiesNow: qualifies(a.severity, cfg.minSeverity) });
        priorPush?.delete(a.id);
        if (unannounced && !alreadyNotified) log(`notify: "${a.title}" stood at the start but was never announced before it (it rose inside its push dwell, to the push tier, or while the add-on was down) — judged as a new alert`);
        const seeded = bootSeedNotified({
          alert: a, firstRun: boot.seedAsBoot, alreadyNotified, unannounced,
          heldByMaintenance: boot.seedAsBoot && deps.maintenance?.heldUnpushed(a) === true,
          // Not one that is itself a restored hold: the digest has it, at the most severe it was held at.
          // An owed record counts too: the episode it announced is over (above), so this one has not been announced.
          tookOver: !rehydratedHolds.has(a.id)
            && (rec?.owed === true || announced.some((id) => !currentIds.has(id) && resolveHandoffOwner(id, new Set([a.id])) != null)),
        });
        tracked.set(a.id, {
          alert: a,
          openingAlert: { ...a },   // v1.123.0 — frozen at raisedAt
          rollupScope,              // v1.186.0 — whether this episode's clear feeds the auto-tune
          // v1.130.0 — carry the restored hold onto the tracked entry, so the 06:00
          // digest's `pending` filter can see that this alert is still held even
          // though THIS process never queued it. Without it a quiet-hours hold
          // spanning a restart was silently dropped.
          queuedRehydrated: rehydratedHolds.has(a.id) || undefined,
          earlierHold: (!boot.seedAsBoot && rehydratedHolds.has(a.id)) || undefined,
          // v1.220.2 — a restored hold that was a push that FAILED is put back as it stood: owed its own push, whatever a
          // digest does meanwhile. Restored as a plain hold, a digest still due at the start settled it with no push.
          ...(unannounced && rehydratedHolds.has(a.id) ? { queued: true, failedSends: 1, retryAtMs: 0 } : {}),
          // v1.220.3 — and marked when v1.220.2 would not have put it back (the record's `fromOne` list): only then is the
          // first failed try of this process the hold's first (noteFailedTry).
          restoredFromOne: (unannounced && rehydratedHolds.has(a.id) && priorPushFromOne.has(a.id)) || undefined,
          firstSeen: now,
          peakSeverity: a.severity,
          notified: seeded,
          // v0.80.0 — rehydrate the severity we actually notified at (the record
          // carries it), so the owed-resolve rule survives a restart even when
          // the alert has since downgraded below minSeverity; fall back to the
          // current severity for legacy/absent records. A not-seeded alert hasn't
          // been notified yet → undefined (so its next tick dispatches normally).
          notifiedSeverity: alreadyNotified ? (rec.sev ?? a.severity) : seeded ? a.severity : undefined,
          listedCritical: alreadyNotified ? rec.listedCritical : undefined, // v1.223.0
          // v0.80.0 — pushSent only when the record says the push was DELIVERED
          // (`sent`; a policy-suppressed dispatch also persists a record for
          // dedupe, but its rehydration must not owe a "Resolved:"). A
          // firstRun-only seed suppresses the fire push but must not enable an
          // all-clear for a push that never went out.
          // v1.173.0 — a pack-replaced id owes the OLD card its dismissal even if the new
          // pack's episode never pushes (shouldSendResolve gates on pushSent, not notified).
          pushSent: rec?.sent === true || packReplaced.get(a.id)?.pushSent === true,
        });
        // v1.220.3 — NOR ONE THAT WAS MUTED WHEN THE ADD-ON STOPPED AND HAD NEVER BEEN ANNOUNCED. Seeded, it was never pushed
        // when its mute ended; in one process it is (its entry is not marked notified while its mute holds it). Only where
        // the seed applied on the start alone (`seeded`, with no delivery record): a critical, an alert a maintenance window
        // held and the other families that are seeded only on a record are judged as they were. Nothing is pushed here:
        // the rising edge decides at the next evaluation on which it stands without a mute (the roster guard there).
        if (mutedBefore && seeded && !alreadyNotified) {
          const t = tracked.get(a.id)!;
          t.notified = false; t.notifiedSeverity = undefined; t.mutedBefore = true;
        }
        continue;
      }
      // v1.14.0 — track the lifetime peak BEFORE overwriting the alert object,
      // so a dual-severity alert (info↔critical under one id) clears with its
      // most severe face on record.
      existing.peakSeverity = moreSevere(existing.peakSeverity ?? existing.alert.severity, a.severity);
      if (worseReading(a, existing.worst?.alert ?? existing.openingAlert ?? existing.alert)) existing.worst = { alert: { ...a }, atMs: now }; // v1.227.0
      existing.alert = a;
      // v0.38.0 — the alert is present again this tick, so cancel any pending
      // resolve-dwell countdown (a sustained load-anomaly that briefly dipped
      // back to baseline and recovered must not resolve).
      existing.clearedSince = undefined;
      existing.absentSince = undefined; // v1.220.2
      existing.unreadSince = undefined; // v1.220.2
      existing.unreadBroken = undefined; // v1.225.0
      // v0.80.0 — keep the notify-state record ALIVE while its alert stays
      // active: the record is stamped once at dispatch and NOTIFY_STATE_MAX_AGE
      // (24 h) drops it at load, so an alert outliving 24 h (a >25 h cloud wedge
      // is documented for this fleet) that spans one of this host's ~daily
      // reboots would rehydrate with pushSent=false and lose its owed
      // "Resolved:". Refresh at most every NOTIFY_STATE_REFRESH_MS (12 h), so
      // records for alerts that genuinely vanished still expire on schedule.
      if (existing.notified) {
        const liveRec = persistedNotified.get(a.id);
        if (liveRec && now - liveRec.ts > NOTIFY_STATE_REFRESH_MS) {
          persistedNotified.set(a.id, { ...liveRec, ts: now });
          persistNotified();
        }
      }
      // v0.16.4 — non-annunciating alerts (annunciate === false, e.g. an
      // expected-offline bench spare) stay tracked + visible in snapshot.alerts
      // but must never push or queue a notification. Gate HERE, above the
      // quiet-hours split, so the morning digest queue can't leak them either.
      // The falling-edge "Resolved" path is gated separately below (a boot can
      // seed `notified:true` for an already-present alert, so the rising-edge
      // gate alone isn't sufficient there). v1.187.0 review — that gate is pushSent: a
      // resolve is owed for a push that went out, whether or not the alert is muted since.
      // v1.187.0 — as the pure risingEdgePushes (annunciate only; `audible` is not a push gate).
      if (!risingEdgePushes(a)) continue;
      // v1.220.3 — an alert that was muted and unannounced before the restart (mutedBefore) stands without a mute here. Not
      // judged while its Core's roster mute has not settled (rosterGuardHolds); from the first evaluation on which it is,
      // it is an alert like any other: pushed after its dwell, or held for the digest in the quiet hours.
      if (existing.mutedBefore === true) {
        if (rosterGuardHolds({ id: a.id, severity: a.severity, unsettledSns: rosterUnsettledSns, sinceMs: now - existing.firstSeen })) continue;
        existing.mutedBefore = undefined;
        log(`notify: "${a.title}" is on file as muted and never announced before this start — it stands without a mute now, and is judged as a new alert`);
      }
      // v0.9.58 — critical alerts bypass debounce on the notify path. A brief
      // critical condition that fires and clears in <60s would otherwise be
      // silently swallowed. Warning/info still debounce to avoid noisy
      // flapping (a short blip isn't worth interrupting for); a brief critical
      // is exactly the kind of thing the user wants to know about.
      // v0.38.0 — the sustained load-anomaly family ("<Circuit> load unusual
      // for the hour") gets a much longer fire debounce so a normal AC
      // compressor cycle (a few minutes) clears inside the window and never
      // pushes; only an anomaly that PERSISTS past BASELINE_LOAD_SUSTAIN_MS
      // surfaces. Critical still bypasses (these are never critical, but the
      // ordering keeps that invariant explicit).
      // v1.208.0 — nor does an alert that is pushed at any hour (Alert.pushInQuietHours: shp2-pool-out) wait out the
      // push debounce: its producer has already held it through a dwell of ten to fifteen minutes of readings (or, for
      // a raise by its flap rule, through three dips inside an hour), so the debounce could only delay it.
      const debounceMs = a.severity === 'critical' || a.pushInQuietHours === true ? 0 : notifyDebounceMsFor(a);
      // v0.23.0 — re-notify when a PERSISTENT alert ESCALATES above the severity
      // it was last dispatched at. The motivating case: shp2-below-reserve flips
      // info→critical when the grid drops out at the reserve floor; without this
      // the `notified` flag swallows the upgrade and the push channel stays
      // silent on a genuine emergency. Escalation bypasses debounce (like a fresh
      // critical) so the upgrade is immediate.
      // v0.76.0 — a QUEUED alert (left notified=false by the restart-drop fix) must
      // ALSO be re-evaluated when it escalates, or a warning that becomes critical
      // while held in quiet hours would be stuck at its original tier — and, under
      // CRITICAL_BREAKS_QUIET_HOURS=true, a genuine overnight critical would never
      // break through. notifiedSeverity is recorded at BOTH dispatch and queue time,
      // so isAlertEscalation() (pure, tested) sees the queued severity too.
      // v1.223.0 — AND FALLS WITH A HELD CRITICAL THAT EASES (heldCountsAs). Written at the hold and left there, it made the critical that
      // came back after the quiet hours and before the digest no rise: the digest told it, up to an hour later and at info priority. (For
      // one held because its push FAILED nothing changes: `notifiedSeverity` is still what was announced before it. A critical put back
      // after a restart is queued again at its first evaluation: bootSeedNotified never seeds one.)
      if (existing.queued === true && existing.notifiedSeverity != null) {
        existing.notifiedSeverity = heldCountsAs({ heldAt: existing.notifiedSeverity, standsAt: a.severity, before: persistedNotified.get(a.id) });
      }
      const escalated = isAlertEscalation(existing, a.severity);
      const escDebounceMs = escalated && a.severity === 'critical' ? 0 : pushDebounceMsFor(a.id, debounceMs); // v1.88.0 settle-family hold-down
      // v1.158.0 — a rate collapse held on an idle, non-alarm-path device does not run its
      // push dwell (the card still stands); the dwell is re-earned when the device is active.
      const idleHeldPush = a.id.startsWith('msg-rate-floor-') && rateFloorIdleHeldIds().has(a.id);
      existing.dwellFrom = pushDwellStart(existing, idleHeldPush, now);
      // Quiet hours: warning/info is always queued for the morning digest.
      // v0.23.0 — critical breaks through ONLY when CRITICAL_BREAKS_QUIET_HOURS
      // is opted in; default OFF ⇒ critical is also queued (surfaces at the
      // digest, still visible on-screen meanwhile) so nights stay quiet.
      const quiet = QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW);
      // v1.208.0 — or the alert itself is one that is pushed at any hour (Alert.pushInQuietHours: shp2-pool-out,
      // by poolOut.ts poolOutDelivery). A push, not speech: the broadcast's quiet hours are untouched.
      const breaksThrough = (a.severity === 'critical' && CRITICAL_BREAKS_QUIET) || a.pushInQuietHours === true;
      // v1.208.0 — an alert that is pushed at any hour, inside the wait after a send of it that failed
      // (pushRetryDelayMs): not tried at this pass, whether the failed send was its first push or an escalation's.
      // v1.220.2 — every alert's: a hold that is a push that FAILED (failedSends) is not a hold for the quiet hours, and
      // is tried again after the same waits. A rise above the level of the failed send does not wait.
      const failedHold = existing.queued === true && (existing.failedSends ?? 0) > 0;
      const retried = a.pushInQuietHours === true || failedHold;
      const roseSinceFailure = failedHold && existing.failedSeverity != null && sevRank[a.severity] < sevRank[existing.failedSeverity];
      const restoredHold = failedHold && existing.failedSeverity == null; // v1.220.3 — put back at the start, no try of this process has failed yet (noteFailedTry)
      const restoredFromOne = restoredHold && existing.restoredFromOne === true; // a hold that v1.220.2 put back too keeps its count there
      // v1.223.0 — nor at the last evaluation before the quiet hours, unless it is tried in them too: from the next one on it is a hold
      // for the digest (below), and a warning whose try of 22:56 failed was first read in the morning with the channel back at 22:57.
      if (failedHold && !breaksThrough && lastPassBeforeQuiet(now, QUIET_WINDOW)) existing.retryAtMs = 0;
      const waitingToRetry = retried && !roseSinceFailure && now < (existing.retryAtMs ?? 0);
      // v0.76.0 — decision extracted to the pure decideAlertDispatch() (tested).
      const action = decideAlertDispatch({
        qualifies: qualifies(a.severity, cfg.minSeverity),
        alreadyNotified: existing.notified,
        // v1.208.0 — `queued` also marks an alert whose push FAILED and was held for the digest (v1.171.1, below), and
        // a queued alert is not eligible again: one failed send left it for the morning digest, which prints a title
        // and nothing else. An alert that is pushed at any hour is never queued for quiet hours, so for it the flag
        // can only mean that failure, and it stays eligible: tried again once its wait is over (pushRetryDelayMs),
        // until a send succeeds (the success clears the flag and takes it out of the digest's queue).
        alreadyQueued: existing.queued === true && (!retried || waitingToRetry),
        escalated: escalated && !waitingToRetry,
        debounceElapsed: now - existing.dwellFrom >= escDebounceMs,
        inQuiet: quiet,
        breaksThrough,
      });
      if (action === 'queue') {
        // v0.76.0 — hold for the morning digest. Set ONLY the in-memory `queued`
        // flag (prevents re-queueing every tick); deliberately do NOT mark
        // notified or persist, so a restart before the digest re-evaluates and
        // re-queues this alert rather than silently dropping it (the in-memory
        // quietQueue does NOT survive a restart, but persistedNotified does — so
        // marking notified at queue-time, as the pre-v0.76 code did, let the daily
        // clock-jump restart permanently swallow a held overnight alert). The
        // digest marks it notified + persisted when it actually sends.
        // v1.220.1 — but only what the day path would push. Judged here, when the alert rises or escalates, as by day; one
        // the policy keeps on screen is recorded as handled, not pushed, exactly as dispatch's 'suppressed' outcome is
        // below, so neither the digest nor a restart pushes it later. A critical is never kept back by auto-tune.
        existing.failedSends = undefined; existing.retryAtMs = undefined; // v1.220.2 — from here it is held for the quiet hours: no more tries
        if (pushPolicy(a, 'new').suppressed) {
          existing.notified = true;
          takeOverCard(existing, a.id);
          existing.notifiedSeverity = a.severity;
          persistedNotified.set(a.id, { ts: now, sent: existing.pushSent === true, sev: a.severity, title: a.title, sourceSn: a.sourceSn });
          persistNotified();
          continue;
        }
        existing.queued = true;
        // v0.76.0 — record the severity we queued AT (but NOT `notified`, and NOT
        // persisted) so a later escalation of a held alert is detected (the escalated
        // check above reads notifiedSeverity). notified stays false so a restart still
        // re-queues; persistedNotified stays absent so the restart-drop fix holds.
        existing.notifiedSeverity = a.severity;
        // v1.3.0 (audit rank 8) — an alert that ESCALATES while already queued re-enters
        // this branch (decideAlertDispatch: `eligible = (!notified && !queued) || escalated`)
        // and used to be pushed a SECOND time, so the morning digest listed it twice — once
        // at the old severity, once at the new. Replace the held entry in place: one line
        // per subject, carrying the escalated severity.
        holdForDigest(a);
        persistDigestState(); // v1.86.0 — held alerts survive restarts
        log(`notify: queued for morning digest — "${a.title}" (severity ${a.severity})`);
      } else if (action === 'dispatch') {
        // v0.80.0 — at-LEAST-once delivery: attempt the send FIRST; mark +
        // durably persist only when it was sent (or policy-suppressed = handled).
        // The old order (persist, then send) let one real HTTP 400 during an HA
        // Core restart permanently eat a push — notify-state said "already
        // notified", so it was never retried and never re-pushed. On 'failed'
        // NOTHING advances and the next evaluate tick naturally retries:
        //   • first dispatch (notified=false, queued=false) — eligible again;
        //   • ESCALATED re-dispatch of an already-notified alert — eligible again
        //     only because notifiedSeverity still holds the OLD severity. Do NOT
        //     set notifiedSeverity pre-send: advancing it on a failed escalation
        //     would make the next tick read critical<critical = not-escalated and
        //     silently swallow the retry of a CRITICAL break-through push.
        // v1.208.0 — a retry of a push that failed: only an alert pushed at any hour is retried while held (above),
        // and its hold for the digest is said once, not at every failed retry.
        const heldBefore = existing.queued === true && retried;
        const wasQueued = existing.queued;
        existing.queued = false;
        const outcome = await dispatch(a, 'new');
        if (outcome === 'failed') {
          // v1.171.1 — the next tick retries only while the alert is STILL ACTIVE. A
          // short-lived alert whose one attempt failed reached the owner on no channel at
          // all (2026-09-19 15:00: "[High] Telemetry stale" lost to an HA Headers Timeout,
          // never retried, never digested). Hold it for the morning digest as well, so
          // delivery no longer depends on the condition outliving the failure. A later
          // successful dispatch clears `queued` above, so it is never reported twice.
          existing.queued = true;
          const heldAt = quietQueue.findIndex((q) => q.id === a.id);
          // v1.208.0 — written when the hold is new or its digest line changed, not at every failed retry (nor where the queue keeps a more
          // severe line than the one tried, holdForDigest).
          const sameHold = heldBefore && heldAt >= 0 && (sevRank[a.severity] > sevRank[quietQueue[heldAt].severity]
            || (quietQueue[heldAt].title === a.title && quietQueue[heldAt].severity === a.severity));
          holdForDigest(a);
          if (!sameHold) persistDigestState();
          if (!heldBefore) log(`notify: held "${a.title}" for the morning digest — its push failed and the condition may clear before a retry`);
          existing.failedSends = roseSinceFailure ? 1 : (existing.failedSends ?? 0) + 1; existing.retryAtMs = now + pushRetryDelayMs(existing.failedSends);
          if (a.severity === 'critical' && (existing.retryAtMs ?? 0) > now + PUSH_RETRY_CRITICAL_MAX_MS) existing.retryAtMs = now + PUSH_RETRY_CRITICAL_MAX_MS;
          existing.failedSeverity = a.severity;
          existing.pushMissed = true;
          noteFailedTry(existing, restoredFromOne, now);
        }
        if (outcome !== 'failed') {
          existing.notified = true;
          takeOverCard(existing, a.id);
          existing.notifiedSeverity = a.severity;
          if (outcome === 'sent') {
            existing.pushSent = true;
            // v1.187.3 — the auto-tuned tier is no longer recorded: it gated only the resolve, and
            // a pushed card is owed its dismissal at whatever tier it was shown (shouldSendResolve).
          }
          // v0.15.21 — record the push durably so a restart can't repeat it.
          // v0.80.0 — the record carries delivered-vs-suppressed + the severity,
          // so a restart rehydrates pushSent/notifiedSeverity faithfully.
          // v1.220.1 — `sent` stays true of an alert whose first push went out and whose escalation is kept on screen.
          persistedNotified.set(a.id, { ts: now, sent: existing.pushSent === true, sev: a.severity, title: a.title, sourceSn: a.sourceSn });
          persistNotified();
          // v1.208.0 — delivered (or handled) after a send that failed: no longer owed to the digest.
          // v1.220.1 — every alert that was sent, however its hold came about (a failed send, or one restored after a
          // restart). One the policy keeps on screen now was held when it did not: the digest still owes that line.
          if (outcome === 'sent' || a.pushInQuietHours === true) dropDeliveredHold(existing, a.id);
          else existing.queued = wasQueued;
        }
      }
    }

    // v1.186.0 — the tick's dispatches are decided; the new alerts' feature snapshots run
    // detached from here (captureFeaturesDetached) and nothing below waits on them.
    for (const a of featureCaptures) void captureFeaturesDetached(a, snap, now);

    // v1.187.1 — whether each episode ever annunciated, for its cleared row (clearedRetention). One
    // pass over this tick's set, new and standing alerts alike, after the roster mute is applied.
    // (review) Not on a tick on which its Core's roster mute has not settled (rosterMuteUnsettledSns).
    for (const a of alerts) {
      const t = tracked.get(a.id);
      if (t != null && a.annunciate !== false && !rosterUnsettledSns.some((sn) => a.id.includes(sn))) t.annunciated = true;
    }

    // Morning digest — fires once when the local (site) hour rolls over to DIGEST_HOUR
    if (Number.isInteger(DIGEST_HOUR) && DIGEST_HOUR >= 0 && DIGEST_HOUR <= 23) {
      // v1.220.2 — once a site day: in its hour, or at the first pass after it outside the quiet hours. An hour in which
      // the add-on was down, or every send failed, left everything held for the next day's.
      const today = siteYmd(now);
      const inDigestHour = siteHour(now) === DIGEST_HOUR;
      // v1.223.0 — and no wait of it holds at the last evaluation before them: the day is over then, and what it holds waited for the next.
      if (lastDigestDay !== today && digestMayGoOut(now, DIGEST_HOUR, QUIET_WINDOW) && (inDigestHour || now >= digestRetryAtMs || lastPassBeforeQuiet(now, QUIET_WINDOW))) {
        // v0.80.0 — latch only when the digest SETTLED; a failed send retries each tick within the hour, and after it
        // at the waits of a push that failed (a wait for an alert not yet evaluated is not a failure).
        // After its hour with nothing held there is nothing to catch up: the day is settled, with no line in the log.
        const settled = !inDigestHour && quietQueue.length + overnightResolved.size === 0 ? true : await dispatchDigest();
        if (settled) {
          lastDigestDay = today;
          digestFailedSends = 0;
          digestRetryAtMs = 0;
          persistDigestState();
        } else if (!inDigestHour && !digestWaitLogged) {
          digestFailedSends += 1;
          digestRetryAtMs = now + pushRetryDelayMs(digestFailedSends);
        }
      }
    }

    // Falling edges — condition cleared
    const deviceSnRoster = Object.keys(snap.devices);
    for (const [id, t] of [...tracked.entries()]) {
      if (currentIds.has(id)) continue;
      const lastRead = withoutCodeUnread(t.alert.detail); // v1.225.0 — its notice and its ledger row quote the reading alone
      if (lastRead !== t.alert.detail) t.alert = { ...t.alert, detail: lastRead };
      // v1.75.0 — EVIDENCE gate: an alert vanishing because its source device
      // went absent/stale is UNEVALUABLE, not recovered. See the pure
      // fallingEdgeFrozenByEvidence + helpers above for the 08-08 flap-storm
      // rationale. Freezing also resets any resolve-dwell already accrued —
      // blindness must not count toward a clear.
      // v1.219.0 — a panel-slot battery temperature id is judged by its producer alone (panelSlotTemp.ts): it leaves the
      // set only on a transition the producer recorded (a counted reading, the battery's own telemetry, or its unlisting),
      // and one that vanished with no record (its producer failed, its state was lost) is frozen, never resolved. Its
      // source device is the dark battery itself, so the evidence gate below would freeze every end it records.
      if (isPanelSlotTempId(id)) {
        if (!panelSlotTempLeftOnRecord(id)) {
          t.clearedSince = undefined;
          t.absentSince = undefined;
          continue;
        }
        t.endedOnRecordMs ??= now;
      } else if (fallingEdgeFrozenByEvidence({ id, deviceSns: deviceSnRoster, devices: snap.devices, nowMs: now, sourceSn: t.alert.sourceSn, forecastUnread: forecastDipUnevaluable(rForecast.value) })) {
        // v1.220.2 — an energy-source error whose slot the answering panel has left unread is neither resolved nor kept
        // for good: after SRC_ERR_UNREAD_END_MS without a break it ends, with a notice that says the reading was lost.
        // v1.225.0 — THE ALARM HAS STOOD ON THE LIST THROUGH THAT TIME (alerts.ts standingErrCode), so it is counted from the first
        // body without the code, as the list counts it. Counted from here it would be a second half hour. A panel that went
        // dark meanwhile did not answer without a break: from here, as before.
        const unread = srcErrUnread(id, t.alert.sourceSn, snap.devices, now);
        const standsFrom = t.unreadBroken ? undefined : connectivity.shp2SrcErrOnsetBySlot?.get(errCodeKey(t.alert) ?? '')?.unreadSinceMs;
        t.unreadSince = unread ? t.unreadSince ?? standsFrom ?? now : undefined;
        t.unreadBroken = !unread;
        if (t.unreadSince == null || now - t.unreadSince < SRC_ERR_UNREAD_END_MS) {
          t.clearedSince = undefined;
          t.absentSince = undefined;
          continue;
        }
      } else t.unreadSince = undefined; // it ended on a reading
      // v1.184.0 — a baseline anomaly the starved-feed filter removed this tick is UNEVALUABLE, not
      // recovered: without this freeze a Core's feed collapsing pushed "Resolved:" for an anomaly
      // whose state is simply unknown (and re-raised it when the feed returned).
      if (id.startsWith('baseline-') && t.alert.sourceSn != null
        && starvedFeedSns(getRateFloorCollapses().map((c) => c.sn), rateFloorIdleHeldSns()).has(t.alert.sourceSn)) {
        t.clearedSince = undefined;
        t.absentSince = undefined;
        continue;
      }
      // v1.220.2 — the idle-pool episode stands (peakGridDraw.ts stepIdlePool) while its inputs are unread: the notice is not
      // shown with unread figures (peakIdlePoolAlerts), and it has not ended.
      if (id === PEAK_IDLE_POOL_ALERT_ID && idlePool.active) {
        t.clearedSince = undefined;
        t.absentSince = undefined;
        continue;
      }
      t.absentSince ??= now; // v1.220.2 — missing, on evidence: the end the digest reports
      // v0.15.21 — learned/analytics alerts take ~1–2 min to warm after a
      // boot; absence in the early ticks is warm-up, not recovery. Hold the
      // falling edge through the grace window (the entry stays tracked and
      // re-evaluates next tick) so a restart can't fire a premature
      // "Resolved" — a genuine clear still resolves once the window passes.
      if (t.alert.source === 'learned' && now - monitorStartMs < LEARNED_RESOLVE_GRACE_MS) continue;
      // v0.38.0 — resolve-dwell for the sustained load-anomaly family. A
      // genuinely-sustained anomaly can momentarily dip back under the floor
      // (compressor cycling within a fault, sample jitter); without a dwell
      // that single absent tick would emit a "Resolved:" and the next present
      // tick would re-fire — recreating the flap on the clear side. Hold the
      // entry until it has been continuously absent for the dwell. If it
      // reappears first, the rising-edge path clears `clearedSince` and the
      // countdown restarts. (An alert that never reached the sustained-fire
      // threshold has `notified === false`, so the resolve dispatch below is a
      // no-op for it regardless — no "Resolved:" without a matching fire.)
      if (isSustainGatedLoadAnomaly(t.alert)) {
        if (t.clearedSince == null) {
          t.clearedSince = now;
          continue; // start the dwell; re-evaluate next tick
        }
        if (now - t.clearedSince < BASELINE_LOAD_RESOLVE_DWELL_MS) continue; // still dwelling
      }
      // v0.74.0 — resolve dwell for the per-pack low-SoC family. A pack whose
      // SoC sits on the "nearly empty" threshold crosses it every poll; without
      // a dwell each absent tick emits a premature "Resolved:" (good-news spam)
      // and the next present tick re-fires. Hold the entry until the SoC has been
      // continuously back above threshold for SOC_RESOLVE_DWELL_MS. If it dips
      // back under first, the rising-edge path clears `clearedSince` and no
      // resolve is sent. Resolve-only — never delays a fire or the audible alarm.
      if (isSocResolveDwellFamily(t.alert)) {
        if (t.clearedSince == null) {
          t.clearedSince = now;
          continue; // start the dwell; re-evaluate next tick
        }
        if (now - t.clearedSince < SOC_RESOLVE_DWELL_MS) continue; // still dwelling
      }
      // v0.77.0 — same resolve-side dwell for the per-pack cell-imbalance (vdiff)
      // family: a pack whose cell spread sits on the warning/critical threshold was
      // flapping "Resolved:"/re-fire every poll (Core 3 pack 4: ~4 pushes in 11 min,
      // live v0.76 log), diluting the operator's sole live push channel. Resolve-only.
      if (isCellImbalanceResolveDwellFamily(t.alert)) {
        if (t.clearedSince == null) {
          t.clearedSince = now;
          continue;
        }
        if (now - t.clearedSince < VDIFF_RESOLVE_DWELL_MS) continue;
      }
      // v1.17.0 (engine-review F13) — resolve-side dwell for forecast-soc-dip.
      // The dip condition genuinely persists all night, but its PRESENCE flickers
      // with the forecast pipeline: a regenerated forecast momentarily reading
      // non-dipping (or a post-restart cold-cache null) clears the alert for one
      // ~30-min forecast-cache cycle and the next regeneration re-rises it —
      // 185 rises in 40 days (up to 11/day) for what is at most a once-nightly
      // condition. The dwell must therefore outlast a full forecast-cache cycle,
      // unlike the 3-min sensor-boundary dwells above. Resolve-only, and the
      // family is info-severity while grid-backstopped — holding its good-news
      // push can never delay a fire or the audible alarm.
      if (isForecastDipResolveDwellFamily(t.alert)) {
        if (t.clearedSince == null) {
          t.clearedSince = now;
          continue;
        }
        if (now - t.clearedSince < FORECAST_DIP_RESOLVE_DWELL_MS) continue;
      }
      const duration = now - t.firstSeen;
      // v0.16.4 — defense-in-depth: a non-annunciating alert (annunciate:false,
      // e.g. an expected-offline bench spare) must not emit a "Resolved" push
      // either, even if a boot seeded its `notified` flag true. The current
      // spare is info-severity (so qualifies() already returns false), but this
      // keeps the mute correct for any future warning/critical annunciate:false.
      // v1.187.0 review — that case is now covered by pushSent alone (a boot seed never sets
      // it), so shouldSendResolve no longer reads `annunciate`: an alert muted AFTER its push
      // still owes the card its dismissal (see shouldSendResolve).
      // v0.80.0 — delivery-integrity: the gate is the pure shouldSendResolve()
      // (pushSent + notified-at severity; see its doc).
      // v0.80.0 — the notified-state record of the push is forgotten BEFORE the resolve send: the event is over, and a
      // record that outlived a failed resolve into a restart would pass a GENUINE re-rise within the 24 h TTL (one
      // arriving straight at critical included) off as "already notified".
      // v1.220.2 — and a FAILED resolve send is a debt (oweFailedResolve): the entry is retired at its true end and the
      // record goes back on file in the owed form (`sent:false, owed:true`), which silences no new episode and which the
      // next start reads as a "Resolved:" still to send. Until then the entry stayed tracked for the retry, in memory
      // only: a restart during a Home Assistant outage left the card on the phone for good.
      // v1.78.0 — ownership handoff (see resolveHandoffOwner): the condition
      // continues under its coverage successor, so retire the entry with NO
      // resolve push — "Resolved" mid-drawdown is a false all-clear.
      const handoffOwner = resolveHandoffOwner(id, currentIds);
      // v1.220.2 — an energy-source error that ends unread: one notice for the push, the cleared ledger and the digest.
      const unreadEnd = t.unreadSince != null ? srcErrUnreadNotice(t.alert, t.unreadSince, fmtSiteClock) : undefined;
      // v1.78.0 — resolves are good news; good news does not wake the operator.
      // Inside notify quiet hours, HOLD the entry (retry next tick) so the
      // resolve — and the HA-card dismissal it carries — lands after the window
      // opens. The 08-05 "quiet-hours inversion" queue item: resolve pushes
      // consulted no quiet window and landed at 00:02/00:53 on 08-16.
      const heldForQuiet =
        handoffOwner == null &&
        holdResolveForQuietHours(
          shouldSendResolve(t, cfg.notifyResolved, cfg.minSeverity),
          QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW)
            // v1.220.1 — an end of 22:58 whose three-minute wait ran into the quiet hours is said at 23:01. Held until 05:00,
            // the entry passed the next episode of that night off as its own: neither pushed nor in the digest.
            // v1.220.2 — and only just after that wait (SOC_RESOLVE_QUIET_LATE_MS): tried at 23:01 with Home Assistant down, or
            // first evaluated hours later on a stalled host, it was pushed in the middle of the night.
            && !(isSocResolveDwellFamily(t.alert) && t.clearedSince != null && !inQuietWindow(new Date(t.clearedSince), QUIET_WINDOW)
              && now - t.clearedSince <= SOC_RESOLVE_DWELL_MS + SOC_RESOLVE_QUIET_LATE_MS),
        );
      // v1.220.2 — AN END THAT WAITS FOR THE QUIET HOURS TO PASS IS A DEBT, NOT A HELD ENTRY. The entry used to stay tracked
      // until 05:00, still marked as announced, so the same alert rising again that night continued it: not pushed, not in the
      // digest, and its times (the ledger, the digest, the onset) ran from the first rise to 05:00. The episode is closed
      // when it ends and its "Resolved:" is owed (owedAfterHandoff), exactly as at a hand-off: sent at 05:00 if the alert is
      // not standing then, and a new episode of the id is judged as a new alert (pushed, or held for the digest) and takes
      // the card over once announced. Three families keep the held entry, because their end is judged on their producer's
      // own record of it: a rate collapse (never resolved from a record), "Core out of the backup pool" and a panel-slot
      // battery temperature (poolOutEndedEpisodeAt / endedOnRecordMs make their next alarm a new one already).
      if (heldForQuiet && quietEndKeepsEntry(id)) continue;
      // v1.220.2 — the end notice of an unread energy-source error waits for the morning with its alarm still tracked: a
      // slot that reads again in the night decides it (a fault continues this alarm, a clear ends it as "Resolved").
      if (heldForQuiet && unreadEnd != null) continue;
      // v1.220.1 — a withheld resolve is owed until the alert that took over has ended (owedAfterHandoff), and the record
      // stays with it. Not for a rate collapse: a device back from offline has shown nothing about its rate, and the boot
      // sweep never resolves that family either.
      // v1.220.2 — the record of an end NOTICE (an unread energy-source error) stays on file until that notice has not
      // failed: taken off first, it was gone for the length of every failing send, and a restart inside one left the
      // critical card up with nothing on file to close it.
      const unreadNoticeDue = unreadEnd != null && handoffOwner == null && !heldForQuiet && shouldSendResolve(t, cfg.notifyResolved, cfg.minSeverity);
      if ((handoffOwner != null || heldForQuiet) && shouldSendResolve(t, cfg.notifyResolved, cfg.minSeverity) && !id.startsWith('msg-rate-floor-')) {
        owedAfterHandoff.set(id, t.alert);
        persistedNotified.set(id, { ts: now, sent: false, owed: true, sev: t.notifiedSeverity ?? t.alert.severity, title: t.alert.title, sourceSn: t.alert.sourceSn, listedCritical: t.listedCritical });
        persistNotified();
      } else if (unreadNoticeDue) {
        // on file until the notice below has not failed
      } else if (!owedAfterHandoff.has(id) && persistedNotified.delete(id)) persistNotified(); // an owed record is the older card's
      if (handoffOwner != null) {
        log(`alerts: resolve push withheld — "${id}" handed off to active "${handoffOwner}" (condition continues, not recovered)`);
      } else if (heldForQuiet) {
        log(`alerts: "${id}" ended in the quiet hours — its "Resolved:" is sent when they end, unless it is active again by then`);
      } else if (shouldSendResolve(t, cfg.notifyResolved, cfg.minSeverity)) {
        // v1.220.2 — a failed "Resolved:" is owed (oweFailedResolve). A failed end NOTICE of an unread energy-source error
        // is not: the alarm stays tracked with its record back on file, and the notice is tried again at each evaluation
        // while the slot stays unread. A slot that reads again decides it then: a fault continues this alarm, a clear ends it.
        // v1.220.3 — after a wait, as a push that failed is (endRetry): not at every evaluation, with a WARN line each time.
        if (unreadEnd != null && endWaits(t.alert, now)) continue;
        const settled = await dispatch(t.alert, 'resolved', unreadEnd);
        if (settled === 'failed' && unreadEnd != null) {
          noteEndTry(t.alert, true, now);
          const kept = persistedNotified.get(id); // it never left the file; kept fresh as a standing alert's record is
          if (kept == null || now - kept.ts > NOTIFY_STATE_REFRESH_MS) {
            persistedNotified.set(id, { ts: now, sent: true, sev: t.notifiedSeverity ?? t.alert.severity, title: t.alert.title, sourceSn: t.alert.sourceSn, listedCritical: t.listedCritical });
            persistNotified();
          }
          continue;
        }
        if (settled === 'failed') oweFailedResolve(id, t, now); // retired below; the end is owed
        else if (unreadEnd != null && !owedAfterHandoff.has(id) && persistedNotified.delete(id)) persistNotified();
      }
      // v0.13.2 — account EVERY cleared rise in telemetry, not just clears that
      // outlived the debounce window. The old code only called recordClear when
      // `duration >= DEBOUNCE_MS`, so a sub-60s flap bumped riseCount (at first
      // fire) but NEVER incremented shortClearsCount — structurally capping the
      // short-clear fraction below DEMOTE_WARN_SHORT_FRAC and making auto-demote
      // unreachable for the very families that flap fastest. A <60s clear is the
      // MOST transient outcome and is exactly what shortClear should capture.
      // The visible-history push stays gated by duration (a 5s blip isn't worth
      // surfacing in the cleared-alert UI), but telemetry counts the clear.
      retireTrackedAlert(id, t, now, handoffOwner != null ? alerts.find((a) => a.id === handoffOwner)?.title ?? handoffOwner : undefined, unreadEnd,
        handoffOwner != null ? getAlertOnset(handoffOwner) ?? tracked.get(handoffOwner)?.firstSeen : undefined);
      // (v0.15.21's notified-state forget moved ABOVE the resolve attempt in
      // v0.80.0 — see the comment there.)
    }

    // v1.220.1 — the resolves withheld at a hand-off, once nothing that took over is tracked any more. `tracked`, not this
    // tick's set: an alert in its resolve dwell, or whose source cannot be read, has not ended.
    const standingIds = new Set(tracked.keys());
    for (const [id, a] of [...owedAfterHandoff]) {
      // Kept alive as a standing alert's record is (above): a worse alert can stand for days, and a record of 24 h is not
      // loaded at the next start.
      const rec = persistedNotified.get(id);
      if (rec && now - rec.ts > NOTIFY_STATE_REFRESH_MS) { persistedNotified.set(id, { ...rec, ts: now }); persistNotified(); }
      // v1.220.2 — an owed energy-source error ended on a READING of its slot; only its delivery is left. A slot that has
      // gone unread since (the Core unplugged, a body without the slot) does not hold the card for good, as long as a
      // clear is still the slot's last reading: a fault read since keeps the gate as it is, until the slot reads clear again.
      const owedSlot = a.sourceSn != null ? srcErrSlotReading(id, snap.devices[a.sourceSn]) : null;
      if (owedSlot === 'fault') owedFaultSeen.add(a);
      else if (owedSlot === 'clear') owedFaultSeen.delete(a);
      // v1.220.3 — the slot read a fault after the end and the answering panel has left it unread since: the count of a
      // standing alarm's unread end (unreadSince), kept for the debt.
      const faultThenUnread = owedFaultSeen.has(a) && srcErrUnread(id, a.sourceSn, snap.devices, now);
      if (!faultThenUnread) owedUnreadSince.delete(a);
      else if (!owedUnreadSince.has(a)) owedUnreadSince.set(a, now);
      if (standingIds.has(id) || resolveHandoffOwner(id, standingIds) != null) continue; // it stands again, or the worse one does
      // v1.220.3 — A DEBT WHOSE SLOT READ A FAULT AGAIN AND THEN WENT UNREAD IS CLOSED, NOT KEPT FOR GOOD. The gate below
      // holds it while the slot's last reading is a fault, and with the Core out of its slot no reading follows: the card
      // of the earlier alarm stood until a clear reading or a restart. After the bound of a standing alarm
      // (SRC_ERR_UNREAD_END_MS) it is closed with "Ended", in words that say what was read and what was not. Never
      // "Resolved", never in the quiet hours, and at the waits of any end whose send failed.
      const owedUnreadSinceMs = faultThenUnread ? owedUnreadSince.get(a) : undefined;
      if (owedUnreadSinceMs != null && now - owedUnreadSinceMs >= SRC_ERR_UNREAD_END_MS) {
        if ((QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW)) || endWaits(a, now)) continue;
        const closed = await dispatch(a, 'resolved', srcErrOwedUnreadNotice(a, owedUnreadSinceMs, fmtSiteClock));
        noteEndTry(a, closed === 'failed', now);
        if (closed !== 'failed') { owedAfterHandoff.delete(id); if (persistedNotified.delete(id)) persistNotified(); }
        continue;
      }
      const endReadSlotUnreadSince = !owedFaultSeen.has(a) && srcErrUnread(id, a.sourceSn, snap.devices, now);
      // v1.220.2 — not a panel-slot battery temperature id: its end is its producer's record, which the falling edge and the
      // boot sweep ask in place of this gate, and its source device is the dark battery itself. Gated here, a notice whose
      // first send failed waited for as long as the Core stayed offline.
      if (!isPanelSlotTempId(id) && fallingEdgeFrozenByEvidence({ id, deviceSns: deviceSnRoster, devices: snap.devices, nowMs: now, sourceSn: a.sourceSn, forecastUnread: forecastDipUnevaluable(rForecast.value) }) && !endReadSlotUnreadSince) continue;
      if (dpuErrCodeUnraised(id)) continue;
      if (holdResolveForQuietHours(true, QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW))) continue;
      // v1.220.2 — the record goes only once the send has not failed (or no message is due). Deleted first, the retry lived
      // in memory alone: a restart during an outage of the push channel forgot the debt, and the card stood for good. An
      // owed record silences no new episode, so keeping it costs nothing; the next start's boot sweep sends it.
      // v1.220.3 — and inside the wait after a send of it that failed (endRetry) it is not tried at this pass.
      if (endWaits(a, now)) continue;
      if ((await dispatch(a, 'resolved')) !== 'failed') owedAfterHandoff.delete(id);
      if (!owedAfterHandoff.has(id) && persistedNotified.delete(id)) persistNotified();
      noteEndTry(a, owedAfterHandoff.has(id), now);
    }

    // v1.x (r25) — record each alarm's onset from the POST-dwell surviving roster.
    // `tracked` still holds any alert in a resolve-dwell (briefly absent then back),
    // so its true first-seen survives a flap instead of being pruned + re-stamped
    // with a later time. The sidecar persists these across a restart so the ALM
    // screen can show the real onset instead of the per-refresh generatedAt stamp.
    // v1.186.0 — no pruning while a feed is cold: its alerts are unknown, not cleared, and
    // pruning would erase the pre-restart onset their first delivery re-tracks against.
    // Bounded by the same warm-up window as the learned grace: a feed that has not
    // delivered by then is broken, and onsets left unpruned for good would stretch every
    // later episode of those ids (and read as long-active to the auto-tune).
    // v1.186.0 — scoped per id: a worker-served id waits for ITS feed; a live-snapshot id is
    // pruned once the store is hydrated (its absence is then evidence).
    // v1.186.3 — the warm-up bound runs from HYDRATION, not from boot: a boot into a cloud
    // outage longer than the window used to prune every feed-owned onset at minute 10 while no
    // feed had computed on a single device, and the pre-restart alarms then rose as new.
    // Only for a DEVICE-derived id (isDeviceDerivedAlertId); any other id is not waiting on the
    // device list, so its bound still runs from boot.
    const hydratedAtMs = storeHydrated() ? Math.max(bootMs, store.firstPollSettledAt) : null;
    syncAlertOnsets(new Set(tracked.keys()), now, {
      prune: (id) => onsetPrunable(id) || (isDeviceDerivedAlertId(id)
        ? hydratedAtMs != null && now - hydratedAtMs >= LEARNED_RESOLVE_GRACE_MS
        : now - bootMs >= LEARNED_RESOLVE_GRACE_MS),
    });
    // v1.220.2 — the push-pending sidecar: every tracked alert, and where its push stands (pushPendingState). An
    // entry of the process before this one is carried while its alert has not been evaluated since the start: for as long
    // as the onset sync above keeps its onset, so the two files forget an id together, and a second restart before a cold
    // feed answers does not lose it. Written when it changed.
    {
      const state = new Map<string, PushPendingState>();
      for (const [id, t] of tracked) state.set(id, pushPendingState(t, cfg.minSeverity));
      if (priorPush) for (const [id, v] of [...priorPush]) { if (state.has(id) || getAlertOnset(id) == null) priorPush.delete(id); else state.set(id, v); }
      const body = pushPendingBody(state);
      // v1.220.3 — beside it, `fromOne`: which of the 1s v1.220.2 would not have put back as a failed hold (pushPendingFromOne).
      const fromOne = JSON.stringify(pushPendingFromOne(state, tracked, cfg.minSeverity, priorPushFromOne));
      if (body + fromOne !== pushPendingOnDisk) {
        try { atomicWriteFileSync(pushPendingPath, `{"v":1,"at":${now},"tracked":${body},"fromOne":${fromOne}}`); pushPendingOnDisk = body + fromOne; } catch { /* best effort: the next start seeds as before */ }
      }
    }

    // v1.3.0 (audit rank 2) — retire notified-records orphaned by a restart. Runs ONCE per
    // boot, and only after the engine is warm, so a cold analytics worker can never look
    // like "the alert recovered". See orphanedNotifiedIds for the full rationale.
    if (!orphanSweepDone && now - bootMs >= LEARNED_RESOLVE_GRACE_MS) {
      // v1.129.0 — the one resolve path that bypassed the v1.78.0 quiet-hours rule.
      // Hold the whole sweep (do NOT latch orphanSweepDone) so it re-runs after the
      // window opens; latching here would DROP the resolves instead of deferring
      // them, and the drop leg below would take the records with it.
      //
      // Structured as an else-branch rather than an early return ON PURPOSE: the
      // only statement after this block is `firstRun = false`, and returning past
      // it would leave firstRun true, so the NEXT tick would re-run boot seeding
      // and suppress genuine pushes. Deferring must not skip it.
      if (QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW)) {
        // v1.140.0 — the sweep no longer latches unconditionally (held orphans
        // keep it open), so this branch can now be reached on EVERY tick. Log it
        // once per window or it emits ~1080 lines per quiet period into the same
        // log ring that is the evidence source for questions like this one.
        if (!quietHoldLogged) {
          quietHoldLogged = true;
          log('notify: orphan resolve sweep held — quiet hours (it reads the records now; its messages wait until they end)');
        }
      } else quietHoldLogged = false;
      { // v1.220.3 — the sweep's READING is taken in the quiet hours too; what it does about it waits (below)
      // v1.186.0 — "warm" is now EVIDENCE, not only a 10-minute guess. The tick no longer
      // waits for the worker, so until every alert feed has delivered once, an id it owns
      // is absent because nobody has computed it, and the sweep would resolve it
      // ("Resolved: … cleared while the add-on was restarting") on no evidence. Such
      // orphans are HELD through the same unevaluable leg as an offline source: resolved
      // once the feeds deliver, dropped silently at the hold deadline, never resolved blind.
      const feedsCold = !alertFeedsWarm();
      if (feedsCold && !orphanFeedHoldLogged) {
        orphanFeedHoldLogged = true;
        const cold = alertFeeds.filter((f) => !f.warm()).map((f) => f.name).join(', ');
        log(`notify: orphan resolves held — alert feed(s) ${cold} have not delivered since boot; an alert they own is unknown, not cleared`);
      }
      const hostUnread = (id: string): boolean => hostSelfAlertUnread(id, liveHostTemp(now) != null, liveHostPower(now));
      // v1.220.2 — a source-link issue whose panel answers without listing its slot: the body says nothing of the link.
      const srcHwUnlisted = (id: string): boolean => { const sn = persistedNotified.get(id)?.sourceSn; return sn != null && srcHwSlotUnlisted(id, snap.devices[sn]); };
      // v1.231.0 — charging at the on-peak rate, pushed before the restart: it goes on and has not stood its ten minutes since the start, or a Core
      // is not read. "Resolved" went out of it, and a minute later it was pushed as a new one.
      const peakChargeOpen = peakDraw.onPeak && (peakCores.unreadCores.length > 0 || (peakDraw.suppressed == null && peakDraw.gridToBatteryW > 0));
      // v1.220.3 — a record that names no source device (written before v1.140.0) is judged on the house panel, where its id
      // is the house panel's own (legacyRecordSourceSn). Named on the record itself, so every reader below has it: the
      // evidence gate, the slot gates, the hold's log line and the notices.
      const houseSn = poolOutHouseSn(snap.devices);
      for (const [id, rec] of persistedNotified) { const sn = legacyRecordSourceSn(id, rec, houseSn); if (sn != null) rec.sourceSn = sn; }
      // v1.220.3 — the blind alarm's record while its panel's body is one it had already sent (reserveBlindOrphanReplayed).
      const blindReplayed = (id: string, rec: NotifyRecord): boolean => reserveBlindOrphanReplayed(id, rec, rec.sourceSn != null ? snap.devices[rec.sourceSn] : undefined);
      const { resolve, drop, hold, handedOff } = orphanedNotifiedIds({
        persisted: persistedNotified,
        currentIds,
        // v1.220.1 — and those whose resolve is owed (owedAfterHandoff): the loop above sends it, with the alert's own text.
        trackedIds: new Set([...tracked.keys(), ...owedAfterHandoff.keys()]),
        notifyResolved: cfg.notifyResolved,
        minSeverity: cfg.minSeverity,
        nowMs: now,
        holdUntilMs: bootMs + LEARNED_RESOLVE_GRACE_MS + ORPHAN_HOLD_MAX_MS,
        // v1.140.0 — S2: the same evidence gate the steady-state falling edge
        // uses. An id whose source device is absent or stale did not "clear" —
        // it became unobservable.
        // v1.219.0 — a panel-slot battery temperature id: held unless its producer holds a transition of it at or after
        // the push (panelSlotTempOrphanHeld); its source device is the dark battery, so the evidence leg would hold it
        // even then.
        unevaluable: (id, rec) => coldFeedOwns(id) || (isPanelSlotTempId(id) ? panelSlotTempOrphanHeld(id, rec.ts) : (fallingEdgeFrozenByEvidence({
          id, deviceSns: deviceSnRoster, devices: snap.devices, nowMs: now, sourceSn: rec.sourceSn, forecastUnread: forecastDipUnevaluable(rForecast.value),
        }) || heldForHydration(id) || poolOutOrphanHeld(id, rec.sourceSn, (sn) => store.poolOutOrphanReleased(sn, rec.ts)))),
        // v1.220.2 — a host temperature or under-voltage alert while its own input cannot be read; a source-link issue
        // whose slot the panel's body does not list; an inverter error code while its Core reports a code not raised yet.
        // v1.225.0 — and "Alarm system is blind" while its panel has said nothing new (telemetryBlindOrphanUnread).
        unread: (id) => hostUnread(id) || srcHwUnlisted(id) || dpuErrCodeUnraised(id) || telemetryBlindOrphanUnread(id, snap.devices)
          || (id === PEAK_GRID_DRAW_ALERT_ID && peakChargeOpen), // v1.231.0
        // v1.220.3 — "Reserve alarm blind" while its panel has answered only with a body it had already sent: not a reading.
        replayed: blindReplayed,
      });
      // v1.220.3 — IN THE QUIET HOURS THE SWEEP READS AND DOES NOT ACT. Until now it did neither, so a record whose alert
      // had ended while the add-on was down stayed on file as a standing alert's until the morning, and the same alert rising
      // again that night continued it: not pushed, not in the digest (where critical alerts break the quiet hours, a
      // critical that came back was not pushed in the night). What this pass would resolve by day is noted as read as
      // ended: on the same evidence, by the same call, and nothing else. No message, and no change to the record: one
      // that stays away is resolved when the window opens, in the sweep's words, as before. One that is back before
      // then is judged as a new alert (the rising edge). Held and dropped records are not noted: nothing was read of them.
      // v1.223.0 — one that a worse alert of its family has taken over from is: it left the set as the others did. Not noted, a band
      // announced at 22:00 whose worse alert stood from a restart at 00:10 until 01:30, and that was back from 01:30 to the morning,
      // continued its evening card: neither pushed nor in the digest. Without the restart it was in the digest.
      if (QUIET_WINDOW != null && inQuietWindow(nowDate, QUIET_WINDOW)) {
        for (const id of [...resolve, ...handedOff.keys()]) {
          const pushed = persistedNotified.get(id);
          if (pushed == null || !pushed.sent || sweepReadEnded.has(id)) continue; // an owed record's end was read before the restart
          sweepReadEnded.add(id);
          log(`notify: "${pushed.title ?? id}" is on record as pushed and is not in the alert set after the restart — read as ended; ${handedOff.has(id) ? `"${handedOff.get(id)}" stands in its place` : 'its "Resolved:" is held for the quiet hours'}`);
        }
      } else {
      // Re-run while anything is held; latching here would strand those records
      // and the fix would be invisible after the first tick.
      orphanSweepDone = hold.length === 0;
      for (const id of hold) {
        // One line per NEWLY held id. Without it the fix cannot be live-verified
        // — the v0.33 dead-`M`-key lesson.
        if (heldOrphanLogged.has(id)) continue;
        heldOrphanLogged.add(id);
        const r = persistedNotified.get(id);
        // v1.220.3 — held because its panel answers with no pool percent: the line says that, and not "replaying".
        if (r != null && blindReplayed(id, r) && poolPercentUnread(snap.devices[r.sourceSn ?? '']) && deviceEvidencePositive(snap.devices[r.sourceSn ?? ''], now)) {
          log(`notify: orphan resolve HELD — "${r.title ?? id}" (${r.sourceSn} answers without a pool percent: the pool cannot be read now; not a recovery)`);
          continue;
        }
        // v1.220.3 — the replayed-body hold of the blind alarm says so when it alone holds the record (the panel answers).
        if (r != null && blindReplayed(id, r) && deviceEvidencePositive(snap.devices[r.sourceSn ?? ''], now)) {
          log(`notify: orphan resolve HELD — "${r.title ?? id}" (${r.sourceSn} ${snap.devices[r.sourceSn ?? '']?.contentStaleSinceMs != null ? 'answers with a reading the cloud is replaying: its replay latch is set' : snap.devices[r.sourceSn ?? '']?.contentNewAtMs == null ? 'has answered since the restart only with the reading it had sent before it' : 'has answered since the restart with no pool figure of its own that could be taken'}; not a recovery)`);
          continue;
        }
        log(`notify: orphan resolve HELD — "${r?.title ?? id}" (${id === PEAK_GRID_DRAW_ALERT_ID ? 'the charging goes on, or cannot be read now' : hostUnread(id) ? 'the alarm host cannot read its temperature or power sensor now' : coldFeedOwns(id) ? 'alert feeds not yet delivered' : isPanelSlotTempId(id) ? 'the panel-slot temperature alarm holds no end or change of level of this alarm on file since its push' : heldForHydration(id) ? 'no complete poll yet — the device list is empty' : poolOutOrphanHeld(id, r?.sourceSn, (sn) => store.poolOutOrphanReleased(sn, r?.ts)) ? 'the pool-out tracker has neither raised nor seen a full dwell of healthy capacity across every slot since the restart, and holds no end of this alarm on file' : isForecastDipResolveDwellFamily({ id }) && forecastDipUnevaluable(rForecast.value) ? 'the forecast has no pool basis' : srcErrUnread(id, r?.sourceSn, snap.devices, now) ? `${r?.sourceSn ?? 'its panel'} answers without a reading of its slot that shows the fault ended` : srcHwUnlisted(id) && deviceEvidencePositive(snap.devices[r?.sourceSn ?? ''], now) ? `${r?.sourceSn ?? 'its panel'} answers without listing its slot` : dpuErrCodeUnraised(id) && deviceEvidencePositive(snap.devices[r?.sourceSn ?? ''], now) ? 'its Core reports an error code that is not raised yet' : telemetryBlindOrphanUnread(id, snap.devices) ? 'the panel has answered since the restart only with readings it had sent before it' : snap.devices[r?.sourceSn ?? '']?.bodyOlder ? `${r?.sourceSn} has answered since the restart only with readings that were old when they came` : `${r?.sourceSn ?? 'source'} offline/stale`}; not a recovery)`);
      }
      // v1.220.3 — the ones this sweep HELD at an earlier pass and can judge only now: when they cleared is not known.
      const heldThenResolved = new Set(resolve.filter((id) => heldOrphanLogged.has(id)));
      for (const id of resolve) heldOrphanLogged.delete(id);
      for (const [id, owner] of handedOff) {
        heldOrphanLogged.delete(id); // its hold ended on evidence, not at the deadline
        const rec = persistedNotified.get(id)!;
        owedAfterHandoff.set(id, owedFromRecord(id, rec));
        persistedNotified.set(id, { ...rec, sent: false, owed: true });
        log(`alerts: resolve push withheld — "${id}" handed off to active "${owner}" across a restart (condition continues, not recovered)`);
      }
      // v1.220.2 — AN ORPHAN THAT COULD NOT BE READ THROUGH THE WHOLE HOLD: its card is closed with a notice that says the
      // reading was lost. Not "Resolved", and not left standing for good. Three kinds end so: an energy-source error whose
      // slot the answering panel has left unread, the projected dip while no forecast has a projected low, and a host
      // temperature or under-voltage alert whose own sensor cannot be read. Any other held orphan is dropped as before.
      // One of these whose notice fails to send is kept on file and tried again (below).
      const deadlineNotice = (id: string, rec: NotifyRecord): { title: string; body: string; why: string } | null => {
        const title = rec.title ?? id;
        if (srcErrUnread(id, rec.sourceSn, snap.devices, now)) {
          const n = srcErrUnreadNotice({ id, detail: title }, bootMs, fmtSiteClock, true);
          return { title: `${n.prefix}: ${n.title}`, body: n.body, why: 'its slot has not been read since the restart' };
        }
        if (isForecastDipResolveDwellFamily({ id }) && forecastDipUnevaluable(rForecast.value)) {
          return {
            title: `Ended: ${title}`,
            body: 'No forecast with a projected low has been computed since the add-on restarted (the backup pool percentage is unread, or no forecast was delivered), so the dip is unknown. Not a recovery: it was not read as gone. It is reported again if a forecast shows it.',
            why: 'the forecast could not be computed (no pool basis)',
          };
        }
        // v1.220.3 — and a fourth: a source-link issue whose slot the answering panel still does not list. It was dropped,
        // and its card stood for good. A panel that says nothing at this pass (offline, stale) is still a drop.
        const linkBody = srcHwUnlisted(id) && deviceEvidencePositive(snap.devices[rec.sourceSn ?? ''], now) ? srcHwUnlistedEnd(id, fmtSiteClock(bootMs)) : null;
        if (linkBody != null) return { title: `Ended: ${title}`, body: linkBody, why: 'its panel answers without listing its slot' };
        const hostBody = hostUnread(id) ? hostSelfAlertUnreadEnd(id, fmtSiteClock(bootMs)) : null;
        return hostBody == null ? null : { title: `Ended: ${title}`, body: hostBody, why: 'the alarm host has not read that sensor since the restart' };
      };
      for (const id of drop) {
        if (!heldOrphanLogged.delete(id)) continue;
        const rec = persistedNotified.get(id);
        const n = rec == null ? null : deadlineNotice(id, rec);
        // v1.220.3 — inside the wait after a send of this notice that failed (pushRetryDelayMs): not tried at this pass.
        // v1.223.0 — but at the last one before the quiet hours, as any end (endWaits): the card stood all night with the channel back.
        if (n != null && now < (deadlineNoticeRetry.get(id)?.atMs ?? 0) && !lastPassBeforeQuiet(now, QUIET_WINDOW)) { heldOrphanLogged.add(id); orphanSweepDone = false; continue; }
        if (n != null) {
          try {
            await send(cfg, { title: `Power · ${n.title}`, body: n.body, severity: 'resolved', dedupId: id });
            log(`notify: retired orphaned "${rec?.title ?? id}" at the hold deadline — ${n.title} (${n.why})`);
            deadlineNoticeRetry.delete(id);
            continue;
          } catch (e: any) {
            // v1.220.2 — not dropped on a failed send: this notice is the only thing that closes the card. The record
            // stays, the sweep stays open, and the notice is tried again at the next evaluation (a reading of the slot,
            // the forecast or the sensor by then decides it instead).
            // v1.220.3 — tried again after a wait, as a push that failed is, and each failed try has its line: the first says
            // the waits, a later one how long the next wait is. It was tried at every evaluation, with one line in all.
            const tries = (deadlineNoticeRetry.get(id)?.failed ?? 0) + 1;
            deadlineNoticeRetry.set(id, { failed: tries, atMs: now + pushRetryDelayMs(tries) });
            deadlineNoticeRetry.get(id)!.atMs -= END_RETRY_EARLY_MS; // due at the evaluation its wait names (as endRetry)
            if (!deadlineNoticeFailed.has(id)) warn(`notify: WARNING — the end notice of orphaned "${rec?.title ?? id}" failed — ${e?.message ?? e}; it is tried again while its record is held: after ${PUSH_RETRY_FIRST_MS / 1000} s, then at doubling waits up to ${PUSH_RETRY_MAX_MS / 60_000} min (not in the quiet hours)`);
            else warn(`notify: WARNING — the end notice of orphaned "${rec?.title ?? id}" failed again (${tries} sends so far) — ${e?.message ?? e}; it is not tried again for ${pushRetryDelayMs(tries) / 1000} s`);
            deadlineNoticeFailed.add(id);
            heldOrphanLogged.add(id);
            orphanSweepDone = false;
            continue;
          }
        }
        // v1.220.2 — its notice is owed (a send of it failed) and its source says nothing at this pass (the panel is offline
        // or its body is stale): it waits for a pass the source answers. Dropped here, one dark poll ended the retry.
        if (n == null && deadlineNoticeFailed.has(id)) { heldOrphanLogged.add(id); orphanSweepDone = false; continue; }
        // v1.186.3 — a held orphan reaching the hold deadline is dropped, never resolved; say so.
        warn(`notify: WARNING — orphan resolve DROPPED at the hold deadline — "${rec?.title ?? id}" was never observable; no "Resolved:" sent, its card stands`);
      }
      for (const id of resolve) {
        const rec = persistedNotified.get(id)!;
        // v1.187.0 — no auto-tune or annunciate read here, and none on the falling edge either now
        // (autoTuneDispatchVerdict passes every resolve; shouldSendResolve gates on pushSent). The
        // falling edge alone still honours an operator-disabled priority (see autoTuneDispatchVerdict).
        // Forget the record FIRST, mirroring the v0.80.0 ordering: a failed resolve must
        // not leave a record behind that would eat a genuine re-fire within the 24 h TTL
        // (v1.220.2: it leaves the owed form, which does not; see the catch below).
        persistedNotified.delete(id);
        const title = rec.title ?? id;
        // v1.208.0 — "Core out of the backup pool" that ENDED on the tracker's evidence before the restart (its
        // resolve was waiting for the quiet hours to end): the end record is on file, and the return notice is sent
        // in place of "cleared while the add-on was restarting". Only an end at or after the push this resolves.
        // v1.219.0 — a panel-slot battery temperature id resolves only on its producer's record (its orphan hold above),
        // with that record's notice.
        const readEnd = readingEndNotice({ id, title, sourceSn: rec.sourceSn }, snap.devices); // v1.220.2 — what the reading says now (endNotices.ts)
        const returned: { title: string; body: string; prefix?: string } | null = isPanelSlotTempId(id)
          ? panelSlotTempNotice(id, Date.now())
          : readEnd != null ? readEnd
          : poolOutResolveText({ id, sourceSn: rec.sourceSn }, (sn) => store.poolOutEndNotice(sn, Date.now(), rec.ts));
        try {
          await send(cfg, {
            title: `Power · ${returned?.prefix ?? 'Resolved'}: ${returned ? returned.title : title}`,
            // An owed record's end was read by the process before this one (a quiet-hours end, a failed send): not "while restarting".
            // v1.220.3 — one that was held first (heldThenResolved) is not said to have cleared "while the add-on was restarting".
            body: returned ? returned.body : `${title}\n\n(${rec.owed !== true && heldThenResolved.has(id) ? lateOrphanWords(fmtSiteClock(bootMs)) : rec.owed === true ? 'condition cleared' : 'condition cleared while the add-on was restarting'})`,
            severity: 'resolved',
            dedupId: id, // === notifyDedupId(alert), so this dismisses the exact card it fired on
          });
          // v1.219.0 — a panel-slot temperature id's record may be a change of level or an end that is not a cooling.
          log(isPanelSlotTempId(id) && returned
            ? `notify: retired orphaned "${title}" — ${returned.prefix ?? 'Resolved'}: ${returned.title} (recorded across a restart)`
            : `notify: retired orphaned "${title}" (cleared across a restart)`);
        } catch (e: any) {
          // v1.220.2 — a failed send is not the end of it: this "Resolved:" is the only thing that dismisses the card. It is
          // owed (owedAfterHandoff: the loop above tries it again at each evaluation, under the quiet hours and behind a
          // worse alert like any other), and it goes back on file in the owed form, which silences no new episode and
          // which the next start's sweep reads as a resolve still to send.
          const debt: NotifyRecord = { ...rec, owed: true, sent: false };
          owedAfterHandoff.set(id, owedFromRecord(id, debt));
          persistedNotified.set(id, debt);
          warn(`notify: WARNING — orphan resolve failed for "${title}" — ${e?.message ?? e}; it is kept and tried again at the next evaluation, then at doubling waits up to ${PUSH_RETRY_MAX_MS / 60_000} min (not in the quiet hours)`);
        }
      }
      for (const id of [...drop]) { if (heldOrphanLogged.has(id)) drop.splice(drop.indexOf(id), 1); else { deadlineNoticeFailed.delete(id); persistedNotified.delete(id); } } // one whose notice failed stays: no change, nothing to write
      if (resolve.length || drop.length || handedOff.size) persistNotified();
      // v1.143.0 — log the outcome UNCONDITIONALLY, once. Previously this line
      // was guarded on there being something to retire, so a clean sweep and a
      // sweep that never ran were byte-identical in the log: zero occurrences of
      // "boot reconcile" across ten boots, which told an auditor nothing about
      // whether v1.140.0's evidence gate was reaching production at all. A guard
      // whose correct operation is indistinguishable from its absence cannot be
      // verified, and this codebase has shipped that mistake before.
      if (!orphanReconcileLogged) {
        orphanReconcileLogged = true;
        log(`notify: boot reconcile — ${persistedNotified.size} persisted record(s): resolved ${resolve.length}, dropped ${drop.length}, held ${hold.length}`);
      }
      } // v1.220.3 — not in the quiet hours
      }
    }

    firstRun = false;
    evalPasses++; // v1.186.0
  };

  // v0.9.59 — hydrate the in-memory telemetry rollup from the persisted
  // JSONL log BEFORE the first evaluate(). Otherwise the first eval cycle
  // could miss silencing decisions that prior runs had already established
  // (e.g. a chronic-noise alert that fired before restart would re-notify).
  try {
    replayPersistedTelemetry();
  } catch (e: any) {
    log(`alert-telemetry: replay failed — ${e?.message ?? e}`);
  }

  evaluate().catch((e) => warn(`alert-monitor: ${e?.message ?? e}`));
  const timer = setInterval(() => {
    evaluate().catch((e) => warn(`alert-monitor: ${e?.message ?? e}`));
  }, EVAL_INTERVAL_MS);
  timer.unref();
  // v1.186.0 — the first evaluation runs the moment the store hydrates, or at the bound.
  const onHydrated = (): void => { evaluate().catch((e) => warn(`alert-monitor: ${e?.message ?? e}`)); };
  store.once('hydrated', onHydrated);
  const hydrationTimer = setTimeout(() => { hydrationBoundReached = true; onHydrated(); }, Math.max(0, hydrationMaxMs));
  hydrationTimer.unref();

  return {
    stop: () => { clearInterval(timer); clearTimeout(hydrationTimer); store.off('hydrated', onHydrated); },
    setLadderFeedSource: (feedOf) => { ladderFeedOf = feedOf; },
    getConfig: () => cfg,
    sendTest: async () => {
      cfg = loadNotifyConfig();
      await send(cfg, {
        title: 'Power · Test notification',
        body: 'Notifications are working. This is a test from Power.',
        severity: 'info',
        // v1.3.0 (audit rank 7) — distinct card identity; this used to collide with the
        // morning digest on the legacy `ecoflow_panel_info` id and overwrite it.
        dedupId: 'test',
      });
      sentSinceStart++;
    },
    stats: () => ({
      tracked: tracked.size,
      sentSinceStart,
      quietQueued: quietQueue.length,
      evalPasses,
      alertFeeds: alertFeeds.map((f) => f.status()),
    }),
    activeAlertIds: () => [...tracked.keys()],
    alertSetSettledSince: () => alertSetSettledSinceMs,
    history: () => [...clearedLog],
    incidents: () => [...currentIncidents],
    telemetry: () => [...telemetry.values()],
  };
}
