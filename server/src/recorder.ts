import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, writeFileSync, readFileSync, unlinkSync, renameSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from './config.js';
import { siteCoordinates, pvStrings, pvStringsFor, pvStringsNameplateW } from './site.js';
import { SnapshotStore, FleetSnapshot, type DeviceSnapshot } from './snapshot.js';
import type { DpuProjection, Shp2Projection, GenericProjection } from './ecoflow/project.js';
import { integrateWh } from './aggregator.js';
import { benchSpareSns, isBenchSpareSn, shp2ConnectedDpuSns, findShp2, connectedSlotMap, allShp2s, shp2ReadbackFresh, connectedSourceListings, shp2Panels } from './shp2Membership.js';
import { loadMembershipHistory, saveMembershipHistory, recordMembership } from './membershipHistory.js';
// v1.38.0 (WS2) — site calendar-date resolution for the night-charge ledger read cutoff: the same
// site-local YYYY-MM-DD key the ledger stores plan_date as (v1.191.0, T7: siteTime.ts, was a literal).
import { siteYmd } from './siteTime.js';
import { resolveRetentionDays } from './retention.js';
import { limits } from './limits.js';
import { DPU_PACK_NOMINAL_V, DPU_PACK_GUARD_WH } from './hwSpec.js';
// v1.187.20 — the backup window (checkpoints held still while a Home Assistant backup copies /data).
import { RECORDER_WAL_AUTOCHECKPOINT, walControlFor, type WalControl } from './backupWindow.js';
// v1.188.1 — held readings: the write gate, the held-span log and the exclusion of held rows.
import {
  createHeldSamples, projectionRecordable, heldSinceMs, HELD_SCAN_EVERY_MS, RECORD_FRESH_MS, HELD_RETURN_GAP_MS,
  createHeldGapLog, HELD_ENERGY_BRIDGE_MAX_MS, HELD_GATE_PERSIST_EVERY_MS,
  type HeldSpan, type HeldScanSummary,
} from './heldSamples.js';
export { projectionRecordable, RECORD_FRESH_MS } from './heldSamples.js';
export type { HeldSpan, HeldScanSummary } from './heldSamples.js';
// v1.188.1 — battery and solar energy metered at the panel's source slots while a home Core is dark.
import {
  createEnergyBridge, ownEnergyUntil, handsBack, coreReports, slotPvWatts, bridgeSite,
  projectedPackKeys, projectionPacksComplete,
  // v1.216.0 — Battery Energy from Grid / from Solar (batterySources.ts): the slot meter, the day/night test, the slot's label.
  slotAcEnergy, sunUp, bridgeSlotLabel,
  // v1.190.2 — the bridge's windows, recorded for the Today card (bridge_ledger).
  bridgeLedgerRows, bridgeLedgerRowOf, BRIDGE_LEDGER_SELECT_SQL, BRIDGE_CHARGE_KEY,
  type BridgedFleetFlow, type BridgeRollupResult, type EnergyBridgeDebug, type OnlineFlow,
  type BridgeLedger, type BridgeLedgerRow, type BridgeLedgerSqlRow, type BridgeCoreRatio,
} from './energyBridge.js';
// v1.216.0 — the battery's charge split by source: Battery Energy from Grid and Battery Energy from Solar.
import {
  BATTERY_FROM_GRID_KEY, BATTERY_FROM_SOLAR_KEY, BATTERY_SOURCES_REPORTING_KEY, SOURCES_CUT_LOG_WH, SOURCES_EPS_WH,
  darkWindowSources, pvIntoPackWh, outletsUncovered, reportingCoreSolar, capPanelGrid, createSourcesEpisodes, sourcesPanelLabel, sourcesKwh,
  addSpan, spansOutside, type SourcesGridEntry, type BatterySourcesDebug, type SourcesEpisodeRow,
} from './batterySources.js';
// v1.207.0 — the energy bridge's capacity input: per-Core capacity ratios from a tracker of this thread's own.
import { PoolEnergyBasisTracker, defaultPoolEnergyBasisPath, type CoreRatio } from './poolEnergyBasis.js';
import { poolRecordMetrics } from './poolOutRecord.js';

interface MetricSample {
  sn: string;
  metric: string;
  value: number;
}

const MIN_INTERVAL_MS = 10_000;   // never record same metric more than once / 10s
const MAX_INTERVAL_MS = 300_000;  // heartbeat: record at least every 5 min even if unchanged
// v1.12.0 (review F9) — the lifetime rollup integrates each window [watermark → now]
// but its query was `ts >= watermark`, so integrateWh() never received a sample from
// BEFORE the watermark and its boundary-hold (which value-holds the last pre-window
// reading forward to `sinceMs`) could not engage — the head segment of EVERY window
// was silently dropped, under-counting every total_increasing lifetime counter 13-18%
// (worst on steady-telemetry days). Widen the fetch lower bound by integrateWh's own
// maxGap so the pre-window boundary sample is returned; the integration WINDOW stays
// [watermark, now] (integrateWh clips), so this only recovers the lost head — no
// double-count (adjacent windows share the boundary instant, not an interval).
const LIFETIME_ROLLUP_LOOKBACK_MS = 10 * 60 * 1000; // == integrateWh default maxGapMs
const VALUE_EPSILON = 0.5;        // ignore wiggle smaller than this (watts/percent)

// v0.76.0 — gate the routine per-minute sample-count heartbeat to debug. Set
// LOG_LEVEL=debug (or trace) to restore the line; errors/gaps/anomalies are
// unaffected (they log at their own levels regardless).
const RECORDER_DEBUG = /^(debug|trace)$/i.test(config.logLevel);

/**
 * v0.30.0 — a persisted record of a telemetry blackout: a stretch where the
 * recorder wrote NO home-device samples for far longer than the heartbeat,
 * meaning upstream telemetry stalled (an MQTT session drop / broker reconnect,
 * or the process being down). All fields are ms epochs.
 */
export interface TelemetryGap {
  startMs: number;     // last home-device sample before the silence
  endMs: number;       // first home-device sample after the silence
  durationMs: number;  // endMs − startMs
  detectedAt: number;  // == endMs (when the gap was recognised)
  /** v0.80.0 — present (true) only when the gap was detected AT STARTUP by
   * comparing the newest persisted sample against the boot clock: the silence
   * spans a process restart (host power loss / add-on stop), so `endMs` is the
   * boot-time detection instant, not a resumed write. Optional + additive so
   * every existing reader of the sidecar / /api/telemetry-gaps is unaffected. */
  restartSpanning?: boolean;
  /** v1.14.0 — present (true) only on a restart-spanning gap whose pre-boot
   * anchor matches a clean-shutdown marker: the stop was DELIBERATE (add-on
   * update/restart/deploy), not a power loss. Optional + additive. */
  graceful?: boolean;
  /** v1.150.0 — the SN that went silent, when the gap is PER-DEVICE rather than
   *  fleet-wide. Absent on a fleet gap, which is the original v0.30.0 shape.
   *
   *  Why this exists: the fleet detector sets `sawHomeInsert` on ANY non-bench
   *  home SN (see `record()`), so ONE surviving core resets the clock for the
   *  whole fleet and a single-core blackout is invisible to it BY CONSTRUCTION.
   *  Core 2 (Y711XXX00XXX0002) recorded ZERO samples of EVERY metric from
   *  2026-08-11 to 2026-08-19 — nine days, a third of the wired fleet — and the
   *  detector produced no record and no alert, because Cores 1 and 3 kept
   *  writing. The silence was found six weeks later, by reading a forecast
   *  table, only because it had corrupted the night-charge basis gate. */
  sn?: string;
  /** v1.188.1 (dry run) — on a per-device record whose start was moved EARLIER, the start it was
   *  first filed with. Its alert id (alerts.ts deviceGapAlertId) stays keyed on this one, so the
   *  push and digest dedupe hold for the same blackout; `startMs` is then the start of the device's
   *  held span, its newest row kept in samples (v1.188.1 review 3: its last fresh reading, or a
   *  restated row left there). Absent while the start never moved. See recordTelemetryGap. */
  alertStartMs?: number;
  /** v1.188.1 (dry run) — on an in-process FLEET gap: the home devices the freshness gate held
   *  while the recorder kept evaluating the fleet and found no recordable home reading (`shadow`:
   *  the panel's cloud-shadow latch; otherwise content older than RECORD_FRESH_MS). Present only
   *  when the gate explains the silence — evaluations ran through it, none more than
   *  RECORD_FRESH_MS apart (v1.188.1 review 2) — so the alert does not blame a broker stall.
   *  v1.188.1 (review 6) — `replayed` (present only when true): not held by the gate, but written
   *  restating a reading the held-sample scan had moved (record()'s heldReplayFrom). */
  held?: Array<{ sn: string; shadow: boolean; replayed?: boolean }>;
  /** v1.188.1 (review 3) — with `held`: the home devices those evaluations found with FRESH
   *  content and nothing measurable (no row to write), never held in the silence. Present only when
   *  there are some, so the alert does not say that every home device it read was held. */
  unmeasured?: string[];
}

/**
 * Pure gap predicate. A gap counts only when there was a prior insert
 * (`lastInsertMs > 0`, so the very first boot write never trips it) and the
 * silence exceeds the threshold. Separate + exported so it's unit-testable.
 */
export function detectTelemetryGap(lastInsertMs: number, nowMs: number, thresholdMs: number): boolean {
  return lastInsertMs > 0 && nowMs - lastInsertMs > thresholdMs;
}

/**
 * v1.154.0 — how long a SEEDED device has been dark, NOT counting time the add-on
 * itself was down. PURE.
 *
 * A seeded clock is the device's newest persisted sample. Measured as now − seed,
 * any add-on outage longer than the 6 h per-device threshold files EVERY device as
 * a blackout on the first sweep after boot. The fleet was dark, not the device, and
 * the restart-spanning FLEET gap already records that.
 *
 * So a device that has not written since boot is charged only with dark time the
 * add-on could have observed:
 *  - before the outage: how far its last sample trails the fleet's newest home
 *    sample (`fleetAnchorMs`, the restart probe's MAX(ts)). A Core already dark for
 *    nine days carries its nine days straight through;
 *  - after it: time since this process's first home-device write, on the MONOTONIC
 *    clock, so an NTP step on an RTC-less Pi cannot manufacture it.
 * The outage between those two instants belongs to no single device.
 *
 * v1.154.0 review — and so does EVERY fleet-dark window between the seed and the
 * anchor, not only the last one. The anchor is the newest home sample from ANY
 * device, so a short intervening boot in which the others wrote moves it past an
 * earlier outage the silent device had no part in. `fleetDarkWindows` are the gap
 * ledger's FLEET records (restart-spanning and in-process — never a per-device
 * record, which is the device's own darkness); their union is subtracted.
 */
export function seededDeviceDarkMs(
  seedMs: number,
  fleetAnchorMs: number | null,
  sinceFirstHomeInsertMs: number,
  fleetDarkWindows: ReadonlyArray<{ startMs: number; endMs: number }> = [],
): number {
  const span = fleetAnchorMs == null ? 0 : Math.max(0, fleetAnchorMs - seedMs);
  const beforeOutage = fleetAnchorMs == null ? 0 : Math.max(0, span - fleetDarkOverlapMs(fleetDarkWindows, seedMs, fleetAnchorMs));
  return beforeOutage + Math.max(0, sinceFirstHomeInsertMs);
}

/**
 * v1.188.1 (review) — how long a device that HAS written in this process has been dark: the time
 * since its last sample less every fleet-dark window in it. PURE.
 *
 * The same rule as seededDeviceDarkMs: a device is charged only with time in which another home
 * device could report. Before the freshness gate the in-process branch never needed it: the
 * first fresh write after a fleet-wide silence came with every device that had a projection
 * (each restated because its heartbeat was due), so every clock was reset before the sweep ran.
 * With the gate a device is in the batch only once its OWN content lands, and quota and MQTT
 * deltas arrive device by device. Measured as now − last, a 7 h internet outage filed every
 * device but the first to answer as dark for 7 h, the moment the first one answered.
 * `fleetDarkWindows` are the gap ledger's fleet records plus the silence the current batch is
 * ending (record() files that one only after the sweep).
 */
export function inProcessDeviceDarkMs(
  lastMs: number,
  nowMs: number,
  fleetDarkWindows: ReadonlyArray<{ startMs: number; endMs: number }> = [],
): number {
  return Math.max(0, nowMs - lastMs - fleetDarkOverlapMs(fleetDarkWindows, lastMs, nowMs));
}

/** v1.154.0 review — length of the UNION of `windows`, clipped to [fromMs, toMs]. PURE. */
export function fleetDarkOverlapMs(windows: ReadonlyArray<{ startMs: number; endMs: number }>, fromMs: number, toMs: number): number {
  const clipped = windows
    .map((w) => [Math.max(fromMs, w.startMs), Math.min(toMs, w.endMs)] as [number, number])
    .filter(([s, e]) => Number.isFinite(s) && Number.isFinite(e) && e > s)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let curStart = 0;
  let curEnd = -Infinity;
  for (const [s, e] of clipped) {
    if (s > curEnd) {
      if (curEnd > -Infinity) total += curEnd - curStart;
      curStart = s;
      curEnd = e;
    } else if (e > curEnd) {
      curEnd = e;
    }
  }
  if (curEnd > -Infinity) total += curEnd - curStart;
  return total;
}

/**
 * v1.154.0 review — the per-device seed's statements, exported so that their query
 * PLANS can be asserted (each one an index SEARCH), not merely their text. A text pin
 * on `INDEXED BY` was satisfied by a constant that no statement had to use.
 */
export const SEED_SQL = {
  firstSn: 'SELECT MIN(sn) AS v FROM samples INDEXED BY idx_samples_sn_metric_ts',
  nextSn: 'SELECT MIN(sn) AS v FROM samples INDEXED BY idx_samples_sn_metric_ts WHERE sn > ?',
  firstMetric: 'SELECT MIN(metric) AS v FROM samples INDEXED BY idx_samples_sn_metric_ts WHERE sn = ?',
  nextMetric: 'SELECT MIN(metric) AS v FROM samples INDEXED BY idx_samples_sn_metric_ts WHERE sn = ? AND metric > ?',
  maxTsOf: 'SELECT MAX(ts) AS v FROM samples INDEXED BY idx_samples_sn_metric_ts WHERE sn = ? AND metric = ?',
} as const;

/**
 * v1.13.0 (review F10 + F22) — decide what the BOOT-time restart-gap check should
 * do, as a pure function so the (subtle) clock-skew branch is unit-testable.
 *
 * A restart-spanning gap is the time between the newest persisted home sample
 * (`maxTs`) and the boot clock (`bootMs`). Unlike an in-process stall it spans a
 * process DEATH, so there is no heartbeat-jitter confound — the gap IS the dark
 * time — which is why it warrants a TIGHTER floor (`restartFloorMs`, one heartbeat
 * interval) than the 15-min in-process threshold that structurally hid sub-15-min
 * blackouts (an 11-min deploy outage, a restart-erased 16-min stall).
 *
 * Three outcomes:
 *  - `record`: the boot clock is ≥ floor past the last sample → trustworthy, real
 *    downtime; ledger it now.
 *  - `defer`:  the boot clock is BEHIND the last sample (RTC-less Pi before NTP
 *    steps forward → negative delta). We cannot measure the gap at this instant,
 *    and the pre-fix code SILENTLY DROPPED it. Instead, defer to the first
 *    in-process insert after the clock corrects (see the record() path).
 *  - `none`:   0 ≤ delta < floor → a quick clean restart with negligible dark
 *    time (routine deploy), or no prior sample at all.
 */
export type RestartGapDecision =
  | { kind: 'record'; startMs: number; endMs: number }
  | { kind: 'defer'; anchorMs: number }
  | { kind: 'none' };

export function classifyRestartGap(
  maxTs: number | null,
  bootMs: number,
  restartFloorMs: number,
): RestartGapDecision {
  // v1.14.0 (review) — `maxTs <= 0` restores the old detectTelemetryGap
  // `lastInsertMs > 0` guard this classifier replaced: a corrupt/hand-imported
  // ts=0 row must not ledger a multi-decade "restart-spanning" gap.
  if (maxTs == null || !Number.isFinite(maxTs) || maxTs <= 0) return { kind: 'none' };
  const deltaMs = bootMs - maxTs;
  if (deltaMs >= restartFloorMs) return { kind: 'record', startMs: maxTs, endMs: bootMs };
  if (deltaMs < 0) return { kind: 'defer', anchorMs: maxTs };
  return { kind: 'none' };
}

/**
 * v1.14.0 (review of F10's defer path) — resolve a DEFERRED restart-gap check,
 * pure so the clock-skew branches are unit-testable.
 *
 * The v1.13.0 defer resolved on the first insert whose wall clock crossed the
 * anchor — but an RTC-less Pi's skewed clock DRIFTS past the anchor within
 * seconds (the anchor is only clock-file-save-lag ahead of the boot clock), so
 * if any insert landed before NTP stepped, the gap was measured as ~seconds and
 * silently discarded: the exact 5-15-min blackout class F10/F22 shipped to fix.
 *
 * The robust signal is MONOTONIC elapsed time, which no NTP step can touch:
 *   estBootWallMs = nowWallMs − monoElapsedMs
 * is the process-boot instant expressed in the CURRENT wall clock. Before NTP
 * steps it equals the (skewed) boot clock and darkMs stays ~0 — so we HOLD.
 * After NTP steps it is the true boot instant no matter when the step happened
 * — darkMs becomes the true pre-boot dark time, and we RECORD if it clears the
 * floor. If nothing has cleared the floor by `settleMs` of process uptime, the
 * clock was never meaningfully skewed and there is no material dark time: DISARM.
 */
export type DeferredRestartGapResolution =
  | { action: 'record'; startMs: number; endMs: number }
  | { action: 'disarm' }
  | { action: 'hold' };

export function resolveDeferredRestartGap(inputs: {
  anchorMs: number;       // pre-boot MAX(ts) — where the dark window starts
  nowWallMs: number;      // wall clock at this insert
  monoElapsedMs: number;  // monotonic ms since recorder construction (NTP-immune)
  floorMs: number;        // RESTART_GAP_FLOOR_MS
  settleMs: number;       // uptime budget to wait for the NTP step
}): DeferredRestartGapResolution {
  const estBootWallMs = inputs.nowWallMs - inputs.monoElapsedMs;
  const darkMs = estBootWallMs - inputs.anchorMs;
  if (darkMs >= inputs.floorMs) {
    return { action: 'record', startMs: inputs.anchorMs, endMs: inputs.anchorMs + darkMs };
  }
  if (inputs.monoElapsedMs >= inputs.settleMs) return { action: 'disarm' };
  return { action: 'hold' };
}

/**
 * v1.188.1 — was the stop before this boot deliberate? PURE. `markerTs` is the clean-shutdown
 * marker close() wrote (null when the last exit was not clean); `maxTs` the restart gap's start: the
 * newest persisted home sample, or the last evaluation that held the home devices when that is
 * later (the held-evaluation marker, createRecorder).
 *
 * v1.14.0 required the marker within one heartbeat of that sample, on EITHER side, which assumed
 * the newest sample was always within a heartbeat of the stop. That held only because the
 * recorder restated a held device's last reading every 5 minutes: with the freshness gate, a
 * deploy made while every home device was offline in the cloud (or the internet was down) finds
 * its newest sample hours before the stop, and the deliberate stop would be ledgered as a power
 * loss ("System outage — the Pi lost power", the power-outage count). A marker written AFTER the
 * last fresh sample means the process stopped deliberately while it was up and seeing nothing.
 * A marker older than that sample, by more than a heartbeat, predates it and proves nothing.
 */
export function cleanShutdownWasGraceful(markerTs: number | null, maxTs: number | null): boolean {
  return markerTs != null && maxTs != null && markerTs >= maxTs - MAX_INTERVAL_MS;
}

// v0.13.1 — pseudo-device + metric names for the persisted weather-irradiance
// series (the durable GHI backfill, see recordWeatherGhi). Stored under SN
// "weather" so it shares the samples table + query() path with real devices
// but never collides with a hardware SN.
const WEATHER_SN = 'weather';
// v1.31.0 — day-ahead forecast archive series (see recordForecastArchive).
const FORECAST_SN = 'forecast';
// v1.38.0 (WS2) — synthetic SN reserved for the night-charge feature's OPTIONAL
// disposable 30-day chart-overlay samples (design §0.1/§3.1). The DURABLE ledger
// lives in its own never-pruned tables (night_charge_ledger/_calibration), NOT
// here — this SN is only the excluded anchor for restart-gap detection.
const NIGHT_CHARGE_SN = 'night_charge';
const FORECAST_PV_NEXT24_METRIC = 'pv_next24_wh';
const WEATHER_GHI_METRIC = 'ghi_wm2';     // global horizontal irradiance, W/m²
const WEATHER_CLOUD_METRIC = 'cloud_pct'; // cloud cover, %
/** v1.156.0 — REALIZED irradiance, captured beside the first-write `ghi_wm2` (see
 *  recordWeatherGhi). v1.173.0 (GHI stage 2): read ONLY via analytics.queryRealizedGhi by the
 *  model/display consumers; the PV band calibrator still scores against `ghi_wm2` (tests pin both). */
const WEATHER_GHI_REALIZED_METRIC = 'ghi_wm2_realized';

/* ─── Lifetime-energy persistence (v0.7.6) ─────────────────────────────────
 * HA's Energy Dashboard expects monotonically-increasing kWh counters
 * (`state_class: total_increasing`). The samples table only retains 30
 * days, so a naive "integrate everything in samples" would DECREASE as old
 * samples prune — HA would see that as a reset and double-count.
 *
 * Fix: keep a separate `lifetime_totals` table that accumulates integrated
 * Wh under a per-metric watermark. On every rollup we integrate the window
 * (watermark, now], add to the accumulator, advance the watermark. Survives
 * pruning, server restarts, and DB downsizing.
 *
 * The watt-based metrics we track (PV / panel-load / AC-in) are integrated
 * from the samples table. Battery in/out has authoritative lifetime mAh
 * counters from the BMS — those go straight in without integration. */

export interface LifetimeTotals {
  /** Persisted accumulator (Wh). Increments forever. v1.193.0 — includes `shiftWh`. */
  persistedWh: number;
  /** Integral of the current window past the watermark (also Wh) — added to the live total. */
  pendingWh: number;
  /** Watermark — last ts up to which we've already accumulated. */
  watermarkMs: number;
  /** v1.193.0 — the basis shift (Wh, already inside persistedWh): what the published counter has
   *  been carried by across a change of what its row measures (a battery-pool change, the floor-gap
   *  re-seed, an unexplained drop), so the published value continues from the last one. 0 until
   *  one happens. Absent on the read-only worker's totals before the table exists. */
  shiftWh?: number;
  /** v1.193.0 — how far the published total stands above what was measured at this read (Wh,
   *  already inside pendingWh): a drop of up to LIFETIME_HOLD_DIP_WH the publish guard holds. */
  heldWh?: number;
}

/** v1.193.0 — the largest drop between reads a published lifetime counter holds at its last value
 *  (every key; v1.188.1 gave it to two). A larger drop continues from the last value instead. */
export const LIFETIME_HOLD_DIP_WH = 5_000;

/** v1.193.0 — a rise counts as an unexplained drop coming back when it is at least this share of
 *  the drop still owed (and over LIFETIME_HOLD_DIP_WH): a counter that fell by X for no known reason
 *  and returns climbs by about X in one read, which real energy between two reads does not. */
export const LIFETIME_RETURN_SHARE = 0.5;

/** v1.193.0 — how long an unexplained drop stays owed after the last one on its key. The
 *  2026-06-08 hour came back within the hour; a drop still owed after this is kept in the basis
 *  shift for good (a replaced database never comes back), so a leftover never raises the bar for a
 *  later drop. */
export const LIFETIME_OWED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** v1.193.0 — what guardLifetimeEmit did with one reading. */
export type LifetimeEmitVerdict = 'first' | 'rise' | 'held' | 'rebased' | 'returned';

/**
 * v1.193.0 — the published-counter guard (pure, testable core; was clampLifetimeDip, v0.15.14).
 *
 * Every lifetime counter is published as a Home Assistant `total_increasing` sensor. HA reads a
 * reading below 0.9 × the previous one as a meter reset and books the WHOLE new reading again
 * (homeassistant/components/sensor/recorder.py: reset_detected, then the sum restarts from the new
 * state); a smaller drop is logged as "not strictly increasing" and books a negative hour. So the
 * emitted value never falls below the last one emitted:
 *   - a drop of up to `holdWh` is HELD at the last value (the reading re-estimated between rollups,
 *     pending energy the read path no longer sees): never counted twice (energy taken back for a
 *     while is published late, energy dropped for good costs that much of what follows);
 *   - a larger drop is REBASED: the last value is emitted and the caller carries the counter by
 *     `rebaseWh` (its basis shift), so the next readings continue from it. The caller also keeps
 *     the amount as OWED (`owedWh`), until the reading climbs back;
 *   - a rise of at least LIFETIME_RETURN_SHARE of the amount owed (and over `holdWh`) is that drop
 *     RETURNING (verdict 'returned'): up to the amount owed is taken back off the shift
 *     (`rebaseWh` < 0) and only the rest is emitted as new. Without it a drop that comes back (the
 *     2026-06-08 hour every counter read 0, then its old value) is published as its old value
 *     plus the shift, and HA books the whole counter a second time. A rise taken back by mistake
 *     costs at most the amount owed, never more than the drop added. A drop that comes back in
 *     steps each under that share is published as it comes back (a counter reads its row or 0, so
 *     a drop holds one offset until it ends), and so is a drop still owed when the add-on stops
 *     whose return the first read after the restart sees together with the energy counted while
 *     it was down (only the share test tells them apart);
 *   - once no more than `holdWh` is owed (what a return left over: a dip the guard held before the
 *     drop, coming back after it), every rise is taken back until nothing is: a leftover of up to
 *     5 kWh is never booked twice, at the cost of up to that much real energy if it never returns.
 * The caller expires what is owed LIFETIME_OWED_WINDOW_MS after the last drop on the key.
 * A non-finite reading is held; with no last value either the result is non-finite and the caller
 * leaves the key out (its field publishes null, never a fabricated 0).
 */
export function guardLifetimeEmit(
  lastEmittedWh: number | undefined,
  totalWh: number,
  holdWh = LIFETIME_HOLD_DIP_WH,
  owedWh = 0,
): { emitWh: number; rebaseWh: number; verdict: LifetimeEmitVerdict } {
  const hw = lastEmittedWh != null && Number.isFinite(lastEmittedWh) ? lastEmittedWh : undefined;
  if (hw == null) return { emitWh: totalWh, rebaseWh: 0, verdict: 'first' };
  if (!Number.isFinite(totalWh)) return { emitWh: hw, rebaseWh: 0, verdict: 'held' };
  if (totalWh >= hw) {
    const owed = Number.isFinite(owedWh) && owedWh > 0 ? owedWh : 0;
    const rise = totalWh - hw;
    if (owed > 0 && rise > 0 && (owed <= holdWh || (rise > holdWh && rise >= owed * LIFETIME_RETURN_SHARE))) {
      const back = Math.min(owed, rise);
      return { emitWh: totalWh - back, rebaseWh: -back, verdict: 'returned' };
    }
    return { emitWh: totalWh, rebaseWh: 0, verdict: 'rise' };
  }
  const dip = hw - totalWh;
  return dip <= holdWh ? { emitWh: hw, rebaseWh: 0, verdict: 'held' } : { emitWh: hw, rebaseWh: dip, verdict: 'rebased' };
}

// v0.13.0 — per-pack lifetime baseline (absolute factory-register snapshot
// captured the first time a (sn, packNum) pair is seen). Home totals use
// the DELTA from this baseline, not the absolute register. See
// computeBmsBatteryTotals / packDeltaWh.
export interface PackBaseline {
  /** accuChgMah at first sight of this pack. */
  chgMah: number;
  /** accuDsgMah at first sight of this pack. */
  dsgMah: number;
}

/**
 * v0.13.0 — pure baseline-subtraction math (exported for unit testing).
 *
 * Convert one pack's BMS lifetime registers into the home-relative Wh that
 * have flowed since `base` was captured. Returns 0 for a missing register
 * (BMS readback dropout) or a missing baseline (caller hasn't captured one
 * yet). Deltas are floored at 0 so a register that reads BELOW its baseline
 * — only possible from a corrupt/rolled-back BMS read — can't decrement the
 * home counter. Because both registers are re-zeroed at the same instant,
 * `dsgWh ≤ chgWh` holds whenever the underlying deltas do, so the RTE clamp
 * downstream stops firing on healthy data.
 */
/**
 * v0.79.0 — fail-safe probe for the one-time reset marker files. Reads the
 * marker (no existsSync→write TOCTOU pair), but ONLY a confirmed-absent file
 * (ENOENT) reads as "not yet claimed". Any other failure — EIO from a
 * corrupted inode after an unclean power-off (this host's dominant reboot
 * cause), EISDIR, EACCES — means something occupies the marker path, so the
 * destructive one-time counter reset must be SKIPPED, never re-run: the `wx`
 * marker re-write would EEXIST silently and the reset would repeat every boot,
 * feeding HA's total_increasing Energy sensors a meter reset per boot.
 * Exported for tests.
 */
export function markerPresentProbe(flagPath: string): boolean {
  try {
    readFileSync(flagPath);
    return true;
  } catch (e: any) {
    return e?.code !== 'ENOENT';
  }
}

export function packDeltaWh(
  pk: { accuChgMah: number | null; accuDsgMah: number | null },
  base: PackBaseline | undefined,
  mahToWh: number,
): { chgWh: number; dsgWh: number } {
  if (!base) return { chgWh: 0, dsgWh: 0 };
  const chgDelta = pk.accuChgMah != null ? pk.accuChgMah - base.chgMah : 0;
  const dsgDelta = pk.accuDsgMah != null ? pk.accuDsgMah - base.dsgMah : 0;
  return {
    chgWh: Math.max(0, chgDelta) * mahToWh,
    dsgWh: Math.max(0, dsgDelta) * mahToWh,
  };
}

/** v1.187.10 — what one recordWeatherGhi call wrote. */
export interface WeatherGhiWriteResult {
  /** New forecast GHI / cloud rows. */
  written: number;
  /** Realized-GHI hours captured for the first time / revised. */
  realizedInserted: number;
  realizedRevised: number;
}

export interface Recorder {
  insertSnapshot: (snap: FleetSnapshot) => void;
  query: (sn: string, metric: string, sinceMs: number, untilMs: number, bucketSec?: number) => Array<{ ts: number; value: number }>;
  /** v1.19.0 (engine-review F17 perf) — boundary-point fetch: the first and
   * last raw sample inside [sinceMs, untilMs] (0, 1, or 2 points; 1 when a
   * single sample is both). Two LIMIT-1 index seeks on (sn, metric, ts)
   * instead of materializing the whole window — delta-of-counters consumers
   * (coulombic efficiency) only read the window edges, and the raw 30-day
   * counter window is ~28k rows (~150 ms of Pi event-loop stall per pack).
   * OPTIONAL so lightweight test stubs keep compiling; callers must fall
   * back to query() when absent. */
  queryFirstLast?: (sn: string, metric: string, sinceMs: number, untilMs: number) => Array<{ ts: number; value: number }>;
  /** v1.230.1 — when the run of `value` that reaches up to the newest sample of a series began: its first sample after the
   * newest one with another value, looking back to `sinceMs` at most. Null when the newest sample has another value, or
   * there is none. For a series of states (an error code): it reads every sample of the run, so it is asked rarely.
   * OPTIONAL as above; absent reads as null. */
  runSince?: (sn: string, metric: string, value: number, sinceMs: number) => number | null;
  /** v0.9.29 — batched read: one SQL call returns rows for many (sn, metric)
   * pairs, keyed by metric. Cuts per-query overhead (statement-bind +
   * page-cache lookups) by ~6× when the caller has many metrics to pull
   * for a single device, e.g. equipment-health pulling pv_high + pv_high_v
   * + pv_high_a together. Result is a Map<metric, Array<{ts, value}>>; a
   * metric with no rows appears as an empty array, never missing. */
  queryMulti: (
    sn: string,
    metrics: string[],
    sinceMs: number,
    untilMs: number,
    bucketSec?: number,
  ) => Map<string, Array<{ ts: number; value: number }>>;
  listMetrics: (sn: string) => string[];
  /** v0.30.0 — durable record of detected telemetry blackouts (home-feed
   * silences longer than the heartbeat). Bounded ring, persisted across
   * restarts; surfaced at /api/telemetry-gaps. */
  telemetryGaps: () => TelemetryGap[];
  /** v0.13.1 — persist hourly weather irradiance (GHI) + cloud cover under
   * the pseudo-device SN "weather" so the historical series survives beyond
   * the 2h in-memory weather cache / 7-day fetch window. Change-detected and
   * idempotent: re-writing an already-stored hour is a no-op. Consumers read it back via
   * query("weather", "ghi_wm2"|"cloud_pct"|"ghi_wm2_realized", since, until).
   * v1.173.0 (GHI stage 2): solar-model training, the soiling decomposition, the
   * display forecast-skill report and the alarm-model backtest read `ghi_wm2_realized`
   * first (through analytics.queryRealizedGhi) and fall back to `ghi_wm2` hour by hour;
   * the PV band calibrator's forecast-skill hindcast reads `ghi_wm2` only. */
  recordWeatherGhi: (
    hours: Array<{ epochMs: number; radiationWm2: number | null; cloudCoverPct: number | null; radiationMissing?: boolean }>,
    /** v1.156.0 — when the fetch time is known, every hour that ENDED by then is also
     *  captured as realized irradiance (`ghi_wm2_realized`, the latest value wins). */
    opts?: { fetchedAtMs?: number },
    /** v1.187.10 — what was written (the read-only worker and test stubs write nothing). */
  ) => WeatherGhiWriteResult | void;
  /** v1.31.0 — archive the issued next-24h PV forecast (Wh) for out-of-sample scoring. */
  recordForecastArchive: (pvNext24Wh: number, issuedAtMs: number) => void;
  /** v1.38.0 (WS2, night-charge learning ledger — design §3.1). Upsert the
   *  frozen PLAN row for a local `plan_date` (YYYY-MM-DD, America/Phoenix). Only
   *  the provided fields are written; re-issuing the same date overwrites the
   *  plan columns. Durable + NEVER pruned. */
  recordNightPlan: (row: Partial<NightLedgerRow> & { plan_date: string }) => void;
  /** v1.38.0 (WS2) — merge OUTCOME/SCORE fields onto an existing plan row via
   *  INSERT..ON CONFLICT(plan_date) DO UPDATE; only the provided columns are
   *  overwritten, so the frozen plan columns survive an outcome/score update. */
  recordNightOutcome: (planDate: string, fields: Partial<NightLedgerRow>) => void;
  /** v1.38.0 (WS2) — ledger rows whose `plan_date` is within the last
   *  `sinceDays` Phoenix calendar days, ascending by date. */
  readNightLedger: (sinceDays: number) => NightLedgerRow[];
  /** v1.38.0 (WS2) — the singleton calibration state, or null before first fit. */
  readNightCalibration: () => NightCalibration | null;
  /** v1.38.0 (WS2) — upsert the singleton calibration row (id forced to 1). */
  upsertNightCalibration: (c: NightCalibration) => void;
  /** v1.188.1 — the held spans (heldSamples.ts) overlapping [sinceMs, untilMs] that are not
   *  restored, oldest first: holds of an hour or more the gate did not record, and stretches of
   *  held rows moved out of `samples`. Main thread only; OPTIONAL so test stubs and the
   *  read-only worker keep compiling — a caller treats an absent method as "none". */
  heldSpans?: (sinceMs: number, untilMs: number) => HeldSpan[];
  /** v1.188.1 (review 3) — whether `held_samples` holds a row of (sn, metric) with sinceMs ≤ ts ≤
   *  untilMs: a held reading a capture of that window had integrated. Main thread only; OPTIONAL
   *  like heldSpans (absent ⇒ unknown). */
  heldRowsWithin?: (sn: string, metric: string, sinceMs: number, untilMs: number) => boolean;
  /** v1.188.1 (review 5) — the RESTORED frozen spans overlapping [sinceMs, untilMs]: rows moved
   *  back to `samples` (the night ledger re-captures a row refused for one). OPTIONAL like
   *  heldSpans (absent ⇒ none). */
  restoredHeldSpans?: (sinceMs: number, untilMs: number) => HeldSpan[];
  /** v1.188.1 — false until the first scan for held rows has finished (or failed), in a
   *  process that scans; the night-charge capture waits for it. Absent ⇒ ready. */
  heldSamplesReady?: () => boolean;
  /** v1.188.1 — run one scan for held rows to completion, synchronously (tests). */
  scanHeldSamples?: (nowMs?: number) => HeldScanSummary;
  /** v1.188.1 — move one excluded span's rows back to `samples`, unchanged; returns the rows
   *  restored. The span is marked restored and never excluded again. */
  restoreHeldSamples?: (sn: string, startMs: number) => number;
  /** v1.188.1 (review) — the samples generation (heldSamples.ts SAMPLES_GENERATION_SQL): it moves
   *  whenever rows leave `samples` or come back, so a reader's memo of a closed day is stale.
   *  Both recorders implement it; OPTIONAL so test stubs keep compiling (absent ⇒ never moves). */
  samplesGeneration?: () => number;
  close: () => void;
  /** Force a lifetime-rollup tick (used by tests / on shutdown). */
  rollupLifetime: () => void;
  /** Snapshot of every lifetime counter (fleet + per-circuit). Keys are the metric_key strings. */
  getLifetimeTotals: () => Record<string, LifetimeTotals>;
  /** v0.40.3 — every persisted lifetime metric_key from the `lifetime_totals` table,
   *  independent of the current snapshot. Unlike getLifetimeTotals (whose key set is
   *  snapshot-gated via allLifetimeKeys → no per-circuit keys until an SHP2 projection is
   *  fetched), this returns the persisted keys directly, so the MQTT state payload can emit
   *  per-circuit lifetime keys at startup — before the first poll populates the snapshot —
   *  matching the retained HA per-circuit sensors from the prior run. */
  listLifetimeKeys: () => string[];
  /** v0.45.0 — READ-ONLY observability for the lifetime battery counters. Returns the
   *  unclamped charge/discharge floors, the emitted totals (persisted + pending split),
   *  the informational deficit (what the removed clamp would have shaved), the per-pack
   *  breakdown (filter membership + held-from-offline carry), and which SHP2 members are
   *  being carried while their packs are absent from the current snapshot. Performs ZERO
   *  writes and ZERO mutation of the emitted counters. Surfaced at /api/debug/battery-lifetime. */
  batteryLifetimeDebug: () => BatteryLifetimeDebug;
  /** v1.188.1 — Fleet PV and Battery Net with every DARK home slot metered at the panel
   *  (energyBridge.bridgeFleetFlow): `online` is aggregateFleetFlow's sums over the online Cores.
   *  Both publishers read the two power sensors from it; a dark slot that cannot be bridged
   *  right now makes both null (publishReadiness `flowBridged`). */
  bridgedFleetFlow: (
    online: OnlineFlow,
    devices: Record<string, DeviceSnapshot>,
    nowMs: number,
  ) => BridgedFleetFlow;
  /** v1.190.2 — the energy bridge's windows overlapping (sinceMs, untilMs), oldest first (the
   *  bridge_ledger table: one row per bridged Core per rollup, what that rollup booked for it), and
   *  the bridge's watermark (its last rollup instant). Both recorders read it; the Today card's
   *  totals (aggregator.computeTotals with `bridged`) add the booked energy in place of the dark
   *  Cores' absent samples. */
  bridgeLedger: (sinceMs: number, untilMs: number) => BridgeLedger;
}

/** v0.45.0 — per-pack lifetime in/out detail, shared by batteryLifetimeDebug()
 *  and the internal computeBmsBatteryDetail() return shape. */
interface PackLifetimeDetail {
  sn: string;
  num: number;
  present: boolean;
  passesFilter: boolean;
  baselineChgMah: number | null;
  baselineDsgMah: number | null;
  accuChgMah: number | null;
  accuDsgMah: number | null;
  chgWh: number;
  dsgWh: number;
  heldFromLastKnown: boolean;
  /** v0.48.0 — true when this pack's held value was reconstructed from recorder
   *  register history this rollup (offline-at-deploy backfill), not a live sighting. */
  backfilledFromHistory: boolean;
}

/** v0.45.0 — shape of recorder.batteryLifetimeDebug() (read-only diagnostics). */
export interface BatteryLifetimeDebug {
  rawChargeFloorWh: number;
  rawDischargeFloorWh: number;
  emittedChargeWh: number;
  emittedDischargeWh: number;
  /** v1.193.0 — `shiftWh`: the counter's basis shift, already inside `persistedWh` (LifetimeTotals). */
  charge: { persistedWh: number; pendingWh: number; shiftWh?: number };
  discharge: { persistedWh: number; pendingWh: number; shiftWh?: number };
  /** max(0, rawDischargeFloor − rawChargeFloor): what the removed clamp would have shaved. */
  deficitWh: number;
  packs: PackLifetimeDetail[];
  /** sourceSns members whose packs are absent this snapshot but carried via held last-known. */
  offlineHeldMembers: string[];
  /** v1.188.1 — the energy bridge (energyBridge.ts): the bridged totals the emitted figures above
   *  include, the packs whose jump will be absorbed on return, the trusted PV fields, per-Core
   *  bridged energy, each dark slot's power basis, and the last rollup window. */
  bridge: EnergyBridgeDebug;
  /** v1.216.0 — Battery Energy from Grid / from Solar: the last rollup's split (batterySources.ts). Absent before the first
   *  rollup of this process. */
  batterySources?: BatterySourcesDebug;
}

/**
 * v1.38.0 (WS2) — one durable row of the night-charge learning ledger
 * (design §3.1). One row per `plan_date` (YYYY-MM-DD, America/Phoenix), upserted.
 *
 *  - PLAN columns are frozen the evening before (immutable once written; a
 *    re-issue for the same date overwrites only the plan columns). `algo_version`
 *    is a PLAN column so a physics/re-learn fix is attributable and prior-version
 *    rows are EXCLUDABLE by the readiness gate (design §5.2, I13).
 *  - OUTCOME columns are NULL until ~21:30 the next evening, once the charge
 *    window AND the 4–7pm peak have both closed.
 *  - SCORE columns are the derived accuracy terms (NULL until scored).
 *
 * ★ This lives in a DEDICATED, NEVER-PRUNED table (created alongside
 *   `lifetime_totals`, never referenced by the samples prune) — the multi-month
 *   verification record the write-readiness gate reduces over MUST survive the
 *   30-day `samples` retention (design §0.1 binding decision).
 * ★ Booleans are stored as INTEGER 0/1 — node:sqlite rejects a JS boolean bind
 *   (the recorder coerces defensively). JSON blobs (`tariff_snapshot`) are TEXT.
 *   OUTCOME + SCORE columns are nullable; PLAN columns are frozen but typed
 *   non-null (a Partial is accepted on write so a thin plan can omit fields).
 */
export interface NightLedgerRow {
  // ── Primary key ──
  plan_date: string; // YYYY-MM-DD, America/Phoenix

  // ── PLAN (frozen the evening before, immutable) ──
  issued_at_ms: number;
  algo_version: string; // excludes prior-version rows on a physics/re-learn fix
  posture: string; // 'advisory'
  objective: string; // 'resilience_cushion' | 'energy_arb' | 'peak_avoidance' | 'none'
  rationale: string;
  confidence_tier: string; // 'forecast' | 'mixed' | 'climatology'
  horizon_hours: number;
  soc_now_pct: number;
  // v1.39.0: written from plan.projSocAtWindowStartPct (was declared but never
  // written — NULL on every pre-v1.39.0 row, so the type is honestly nullable).
  soc_at_window_start_pct: number | null;
  target_soc_pct: number;
  buy_kwh: number;
  required_extra_kwh: number;
  reserve_floor_pct: number;
  cushion_pct: number;
  cushion_kwh: number;
  binding_cap: string | null; // enum-ish; null when no cap bound the buy
  pv_p10_kwh: number;
  pv_p50_kwh: number;
  pv_p90_kwh: number;
  load_p10_kwh: number;
  load_p50_kwh: number;
  load_p90_kwh: number;
  /** v1.123.0 — NULL means "no EVSE prediction was available", which is not
   *  the same claim as a confident zero. See the note at the index.ts call site. */
  ev_p90_session_kwh: number | null;
  ev_session_count: number | null; // tail-sufficiency for the EV p90
  min_proj_soc_pct: number; // from the SIMULATED plan trajectory (design §3.3)
  min_proj_soc_ts_ms: number;
  pool_full_kwh: number;
  band_sigma_cal: number | null;
  cal_scored_days: number;
  forecast_basis: string;
  weather_covered: number; // 0/1
  tariff_snapshot: string; // JSON: plan/season/periodId/centsByTier/ratesConfirmed/…
  // v1.39.0: the plan's ACTUAL resolved charge window (resolveCheapWindow) —
  // weekend plans resolve windows disjoint from the canonical 23:00–05:00
  // night, and the scorer/completion gate must pair actuals to the REAL
  // window. NULL on pre-v1.39.0 rows (those capture as scored=0, unpaired).
  window_start_ms: number | null;
  window_end_ms: number | null;
  // v1.50.0: plan-time cushionShortfall disclosure (0/1). A night whose plan
  // honestly disclosed it could not hold floor+cushion is EXEMPT from the §5.1
  // engine-fault strike (physics, not fault). NULL on pre-v1.50.0 rows —
  // treated as NOT disclosed (fail-closed: still strike-eligible).
  cushion_shortfall: number | null;
  /** v1.186.0 — the trough the plan's CUSHION TEST was judged on and the line it was
   *  tested against, % of pool (NightChargePlan.cushionTroughSocPct /
   *  cushionLineSocPct). plan_traj_floor_breached is graded on these. NULL on a null
   *  plan and on every row written before v1.186.0, whose verdict was graded on
   *  min_proj_soc_pct — since v1.125.0 the whole-house DISCLOSURE trough, not the
   *  trough the plan was sized against (the readiness gate sets those verdicts aside;
   *  see nightChargeGate.ts). */
  cushion_trough_soc_pct: number | null;
  cushion_line_soc_pct: number | null;
  /** v1.199.0 — the house pool's measured capacity scale the line was converted on
   *  (NightChargePlan.cushionPoolScale; nightChargeAdvisor.cushionLineKwh) and its basis
   *  ('measured' | 'held' | 'min-known' | 'nameplate', or 'implausible' where the scale passed was
   *  ignored). With it the row is self-describing: cushion_line_soc_pct = reserve_floor_pct + 100 ×
   *  cushion_kwh ÷ (pool_full_kwh × cushion_pool_scale), to the line's rounding. NULL where no scale
   *  applied (a legacy-pct or disabled cushion, a null plan) and on rows written before v1.199.0,
   *  whose line is on the nameplate pool. v1.202.0 — or the scale the plan's pool was counted on
   *  (plan_pool_kwh = pool_full_kwh × it), on every cushion basis where it moved the pool. */
  cushion_pool_scale: number | null;
  cushion_pool_scale_basis: string | null;
  /** v1.201.0 — the Cores' standby the islanded-outage cushion counted (NightChargePlan.cushionStandby;
   *  nightChargeAdvisor.cushionStandbyKwh): the figure (W, the runway's pool overhead for the connected Cores),
   *  its basis ('runway-overhead', or 'implausible' — 0 W — where the figure passed was no reading) and its
   *  energy over the cushion's hours (kWh, inside cushion_kwh). With them the row explains its own line step:
   *  cushion_kwh − cushion_standby_kwh is the cushion without the standby, to its rounding. NULL where none
   *  applied (a legacy-pct or disabled cushion, a null plan) and on rows written before v1.201.0, whose cushion
   *  has no standby. */
  cushion_standby_w: number | null;
  cushion_standby_basis: string | null;
  cushion_standby_kwh: number | null;
  /** v1.202.0 — the pool the plan's walks counted, kWh per 100% (NightChargePlan.planPool; nightChargeAdvisor
   *  plannerPoolKwh: pool_full_kwh × the measured scale, cushion_pool_scale), and the Cores' standby they drained beside the
   *  load, W (planPoolLedgerColumns). WHICH ROWS CARRY WHICH POOL: pool_full_kwh is always the panel's own figure
   *  (backupFullCapWh). A SIZED row (a charge or a hold) is on plan_pool_kwh — its target, troughs and line are percents of
   *  it, and on the legacy-pct basis its cushion_kwh is cushion_pct of it; plan_pool_kwh equals pool_full_kwh (and
   *  plan_walk_standby_w is 0) where no scale moved the pool and no standby was drained. A REFUSED row (no plan sized: an
   *  incomplete basis, no window) counted no pool: NULL in both, and its cushion_kwh fallback is cushion_pct of
   *  pool_full_kwh. NULL in both on rows written before v1.202.0, whose walks are on pool_full_kwh with no standby. */
  plan_pool_kwh: number | null;
  plan_walk_standby_w: number | null;
  /** ★★★ v1.203.0 — a CUSHION-ONLY plan (NightChargePlan.cushionOnly): the solar basis gate's words as it refused, the plan then
   *  sized on the outage cushion at the window close with no solar credited. The scorer leaves such a row unscored in every outcome
   *  (nightLedgerScoring cushionOnlyNote); its realized cushion verdict still stands. Written unconditionally: NULL on every other
   *  plan (a full plan, a refusal), and on every row written before v1.203.0. */
  cushion_only_refused_by: string | null;
  /** ★★★ v1.204.0 — THE SOLAR BASIS the plan was selected on (panelPvSelection.ts; index.ts NightPlanExtras.pvSelection), written
   *  unconditionally at plan time (NULL on every row written before v1.204.0):
   *  - pv_basis: 'cores' (the Cores' own band, covering every connected slot), 'panel' / 'mixed' (the panel's own per-slot readings,
   *    judged by the 7-day energy balance), NULL (no solar basis: v1.203.0's plan, cushion-only or its long-gap fill, or no plan);
   *  - pv_basis_slots: each connected slot's source as of the plan's evening ('1:P,2:P,3:C'; slot numbers only), NULL where no
   *    verdict was read;
   *  - pv_basis_refused_by: why the panel's readings were not used ('code: words'), 'transient' on the transient class, NULL when
   *    they were used and where none was judged;
   *  - pv_upper_ratio: the 7-day energy balance of the window ending on the newest field day as of that evening (the ratio the
   *    night was planned beside, the one the check decided on: from v1.211.0 with the %-scale guard), NULL with none.
   *  ★★★ v1.211.0 — beside pv_upper_ratio, NULL where it is (and on every row written before v1.211.0):
   *  - pv_upper_daylight_ratio: that window's daylight-only ratio (without the scale guard: comparable with earlier rows);
   *  - pv_upper_night_kwh: its night residual, kWh a night (< 0: the plant drew more at night than the night terms explain);
   *  - pv_night_basis: each field slot's night terms ('1:N,2:N,3:C': N refitted on the panel's own nights, C the Cores' fit);
   *  - pv_upper_unguarded_ratio: the window's ratio without the %-scale guard;
   *  - pv_upper_scale: each field slot's nights' scale ŝ ('1:1.0269,2:1.0450,3:-': '-' where the guard is off).
   *  ★★★ v1.212.0 — beside pv_upper_ratio, NULL where it is (and on every row written before v1.212.0):
   *  - pv_upper_line: the line the newest week's balance was refused above (max(1.05, 1 + allowance ÷ estimate); above 1.05 in a
   *    low-solar week);
   *  - pv_upper_estimate_kwh: that week's estimate, kWh. With pv_upper_ratio R: the week's excess is (R − 1) × estimate and what
   *    the line allowed is (line − 1) × estimate.
   *  READINESS: a row on 'panel' or 'mixed' (or captured on a panel actual, actual_pv_basis) is kept apart from the actuated pool,
   *  the under-buy rate, the sizing bias and the PV statistics (nightChargeGate panelApart); its strikes still count. */
  pv_basis: string | null;
  pv_basis_slots: string | null;
  pv_basis_refused_by: string | null;
  pv_upper_ratio: number | null;
  pv_upper_daylight_ratio: number | null;
  pv_upper_night_kwh: number | null;
  pv_night_basis: string | null;
  pv_upper_unguarded_ratio: number | null;
  pv_upper_scale: string | null;
  pv_upper_line: number | null;
  pv_upper_estimate_kwh: number | null;
  /** v1.212.1 — the hours the plan's islanded walks stood in for, because its horizon began after the hour in progress
   *  (nightChargeAdvisor.ts islandedLeadHours, leadStandInLedgerColumns): lead_stand_in_h their weights summed (0.5 for a plan
   *  made at half past), lead_stand_in_kwh the pack-side energy the no-buy walks drained for them. 0 and 0 on a sized plan whose
   *  horizon held the hour; NULL on a plan that sized nothing, on a plan recovered from a snapshot an earlier version wrote, and
   *  on every row before v1.212.1 (those were sized with no drain for that part-hour). */
  lead_stand_in_h: number | null;
  lead_stand_in_kwh: number | null;
  /** ★★★ v1.204.0 — the per-slot sources actual_pv_kwh was integrated from on a 'panel' / 'mixed' row ('1:P,2:P,3:C': P the panel's
   *  own reading src{n}_pv_w, C the slot's Core's pv_total), written at capture; NULL on every other row (the Cores' sum). */
  actual_pv_basis: string | null;
  /** v1.200.0 — the outage line above the 50% reserve the plan CARRIES with the night force-charge to the
   *  window close: its ask, ⌈line⌉ (NightChargePlan.forceChargeLine.askPct; lineForceChargeLedgerColumns).
   *  NULL where the plan carries none, on a null plan, and on every row written before v1.200.0. A strike on
   *  such a row is legible beside force_charge_mode / force_charge_off_reason: never started, ran to the
   *  close and still closed under, or turned off early (nightChargeGate lineForceChargeStrikes). */
  cushion_line_force_charge_pct: number | null;
  /** v1.200.0 — the plan DISCLOSED that its line is above the 50% the panel accepts as a reserve and no
   *  force-charge carries it (NightChargePlan.cushionShortfallCause present): 1/0, NULL on a null plan and
   *  on rows written before v1.200.0. cushion_shortfall is then 1 on the row: true when the sized trough is
   *  under the line OR this envelope applies (cushion_trough_soc_pct stays the sized trough). */
  cushion_envelope_shortfall: number | null;

  // ── OUTCOME (NULL until ~21:30 next evening) ──
  outcome_captured_at_ms: number | null;
  actual_pv_kwh: number | null;
  actual_load_kwh: number | null;
  actual_window_import_kwh: number | null; // grid_home_w 23:00–05:00
  actual_grid_to_battery_kwh: number | null; // exact night-charge attribution
  // v1.187.0 — grid_home_w over the on-peak period the plan GOVERNS (the first on-peak
  // run after its window closes, before the next window opens; nightLedgerScoring.ts).
  // Rows captured earlier measured the plan day's own 16:00–19:00 with no weekday gate
  // (onpeak_basis NULL marks them).
  actual_onpeak_import_kwh: number | null;
  onpeak_import_occurred: number | null; // 0/1
  /** v1.187.0 — the span actual_onpeak_import_kwh measured (NULL when none was governed). */
  onpeak_start_ms: number | null;
  onpeak_end_ms: number | null;
  /** v1.187.0 — 'governed' | 'none' | 'superseded' (OnPeakBasis); NULL = not measured on
   *  the governed basis: captured before v1.187.0 (plan-day 16:00–19:00 anchor), or a
   *  pre-v1.39.0 row with no recorded window. A plan with no window by design is 'none'. */
  onpeak_basis: string | null;
  actual_min_soc_pct: number | null;
  actual_min_soc_ts_ms: number | null;
  plan_traj_floor_breached: number | null; // 0/1 — scored on the SIMULATED trajectory (§3.3)
  cushion_breached: number | null; // 0/1
  // v1.50.0 — supervised-write actuation record. `actuated` is set the moment
  // the bounded reserve write succeeds (NOT at scoring); `delivered_kwh` is
  // filled by the scorer. v1.187.3 — it is the energy into the home Cores over
  // the hold (the charging part of the house panel's source channels,
  // nightLedgerScoring.deliveredIntoCores), recorded with `delivered_basis`.
  // Rows captured earlier hold window grid import minus the concurrent house
  // load, which under-counts any night the house ran from the pack.
  actuated: number | null; // 0/1
  actuation_applied_at_ms: number | null;
  /** v1.187.0 — when the reserve restore was accepted (the actuator's revert), so the
   *  delivered-energy span ends where the hold did (nightLedgerScoring.deliveredHoldSpan).
   *  NULL before v1.187.0, and on a night whose restore never landed. */
  actuation_reverted_at_ms: number | null;
  delivered_kwh: number | null;
  /** v1.187.3 — how `delivered_kwh` was measured: DELIVERED_BASIS ('source-charge'),
   *  written exactly when `delivered_kwh` is. NULL beside a number = captured before
   *  v1.187.3 (the import − house-load estimate), kept as recorded; the buy de-bias
   *  learner admits only the current basis (calibratedBuyDebiasFactor). */
  delivered_basis: string | null;
  grid_home_coverage_frac: number | null;
  outage_during_day: number | null; // 0/1
  scored: number | null; // 0/1 (0 when coverage<0.9 or excluded)
  score_notes: string | null;
  /** v1.132.0 — why this night's ARM never became an actuation. `actuated`
   *  alone is over-loaded: null means "no actuation row", which covers at least
   *  five different dispositions (superseded by a later plan, held below the
   *  minimum buy, no window resolved, advisory mode, apply guards refused). The
   *  2026-08-29 row sat at actuated=null with buy_kwh=36 and was indistinguishable
   *  from a failure. Null on rows written before v1.132.0. */
  arm_disposition: string | null;
  /** v1.132.0 — 'pv-headroom' | 'max-soc' | null. Cost mode floors at the
   *  resilience answer and only raises under a strict inequality, so a row
   *  labelled objective='cost_arbitrage' can still have had ZERO cost-mode
   *  contribution. This is the field that discriminates, and it was computed but
   *  never persisted, leaving cost mode unauditable from the ledger. */
  cost_ceiling_basis: string | null;
  /** v1.174.0 — 'p50' | 'p90' | 'none': which morning surplus the cost ceiling left room
   *  for ('none' = set aside by the long-gap rule, or unknown). NULL in resilience mode
   *  and on rows written before v1.174.0. v1.186.0 — 'p10': a long-gap night that kept the
   *  pessimistic pre-peak surplus as headroom. */
  cost_surplus_basis: string | null;
  /** v1.174.0 — 0/1: the long-gap (Thursday) rule set the ceiling to the SoC cap. NULL
   *  in resilience mode and before v1.174.0. */
  cost_long_gap: number | null;
  /** v1.174.0 — the economic ceiling itself, % of pool (the force-charge target). */
  cost_ceiling_soc_pct: number | null;
  /** v1.174.0 — age of the panel reading the plan was sized on, seconds. */
  panel_sample_age_s: number | null;
  /** v1.187.1 — the morning surplus the cost ceiling left room for (plan
   *  costCeilingSurplusKwh), and the one the forecast load alone gave
   *  (costCeilingSurplusRawKwh). Equal when the load de-bias did not widen the headroom.
   *  NULL in resilience mode and on rows written before v1.187.1. */
  cost_surplus_kwh: number | null;
  cost_surplus_raw_kwh: number | null;
  /** v1.187.1 — the ledger load factor the de-biased surplus was computed on, and the
   *  ledger nights behind it. NULL when none was supplied (resilience mode, a long-gap
   *  night, a ledger that de-biases neither term — each factor 1: under five nights, a load
   *  at/above its forecast, a sun at/under its own) and before v1.187.1. v1.196.0 — 1, with its
   *  nights (under five, possibly), when only the PV term was de-biased
   *  (cost_surplus_pv_factor above 1). */
  cost_surplus_load_factor: number | null;
  cost_surplus_load_samples: number | null;
  /** v1.196.0 — the PV factor the de-biased surplus's P50 PV was counted at (plan
   *  costSurplusPvFactor; 1 = as forecast, as when only the load term was de-biased), and the
   *  ledger nights behind it. NULL when no de-biased surplus was supplied, in resilience mode
   *  and on rows written before v1.196.0. */
  cost_surplus_pv_factor: number | null;
  cost_surplus_pv_samples: number | null;
  /** v1.196.0 — OUTCOME: the highest pool SoC measured over the forecast span [issue, +24 h]
   *  (backup_pct, 3-sample median), and whether it reached the charge taper
   *  (saturationThresholdPct of the home Cores' mean chgMaxSoc): 1 = the pool sat where the Cores
   *  shed PV, so the row's actual PV measures the curtailment, not the sun, and the cost
   *  ceiling's PV factor leaves it out (costSurplusPvFactor). NULL with no reading over the span
   *  and on rows captured before v1.196.0. */
  actual_max_soc_pct: number | null;
  pv_saturated: number | null;
  /** v1.187.22 — the EXPECTED meter-side buy (plan expectedBuyKwh: what the armed write would
   *  draw from the expected window-open SoC, the drain to a just-in-time force-charge included)
   *  and that expected window-open SoC (plan expectedStartSocPct), beside buy_kwh — the worst
   *  case, unchanged. NULL with no P50 basis and on rows written before v1.187.22. */
  expected_buy_kwh: number | null;
  expected_start_soc_pct: number | null;
  /** v1.187.22 — OUTCOME: the pool SoC measured just before the window opened (backup_pct over
   *  the WINDOW_OPEN_SOC_LEAD_MS lead-in, median; nightLedgerScoring.measuredWindowOpenSocPct) —
   *  what expected_start_soc_pct and soc_at_window_start_pct (the islanded sizing start) are
   *  graded against. NULL when no reading covers the lead-in, and on rows captured earlier. */
  window_open_soc_pct: number | null;
  /** v1.196.0 — OUTCOME: the pool SoC measured as the window closed (backup_pct over the last
   *  WINDOW_CLOSE_SOC_LEAD_MS of the window, median; nightLedgerScoring.measuredWindowCloseSocPct).
   *  Where the plan's cushion claim is the pack at the close (the islanded-outage and disabled
   *  bases), `cushion_breached` is this reading against cushion_line_soc_pct
   *  (nightChargeGate.realizedCushionBreach). NULL when no reading covers the lead-in, and on rows
   *  captured before v1.196.0. */
  window_close_soc_pct: number | null;

  // ── v1.189.0 — THE CHARGE CYCLE (chargeCycle.ts). The row stays keyed by plan_date and its
  // plan columns hold the cost leg; a mid-day cycle's overnight backup leg has its own
  // backup_* columns. NULL on rows written before v1.189.0, and wherever a column's leg or
  // step did not happen. ──
  /** The cost leg's tariff window: 'overnight' | 'super_off_peak'. NULL = before v1.189.0
   *  (every such row is overnight). */
  window_kind: string | null;
  /** The planner's horizon end: the next window a cycle can charge in after this one. */
  next_recharge_ms: number | null;
  /** The backup leg: its window, the reserve it sets, its expected draw, why it did or did not
   *  arm or write, its write stamps, what it delivered, and the trough and line its sizing walk
   *  graded. */
  backup_window_start_ms: number | null;
  backup_window_end_ms: number | null;
  backup_setpoint_pct: number | null;
  backup_expected_buy_kwh: number | null;
  backup_arm_disposition: string | null;
  backup_actuated: number | null; // 0/1
  backup_applied_at_ms: number | null;
  backup_reverted_at_ms: number | null;
  backup_delivered_kwh: number | null;
  backup_cushion_trough_soc_pct: number | null;
  backup_cushion_line_soc_pct: number | null;
  /** The morning refresh of a mid-day leg: when, what it re-planned (the plan columns stay frozen
   *  at the evening's), what it decided, and how old its weather was. */
  refreshed_at_ms: number | null;
  refreshed_buy_kwh: number | null;
  refreshed_level_pct: number | null;
  refreshed_reserve_pct: number | null;
  refresh_disposition: string | null;
  refresh_weather_age_s: number | null;
  /** The cost leg's force-charge: ON, the first OFF and why, and the OFF read back. */
  force_charge_on_at_ms: number | null;
  force_charge_off_at_ms: number | null;
  force_charge_off_reason: string | null;
  force_charge_off_verified_at_ms: number | null;
  /** v1.200.0 — the mode the cost leg's force-charge was switched ON in (nightForceCharge forceChargeModeOf
   *  at the ON): 'cost' or 'line'. NULL when it never switched ON, and on rows written before v1.200.0. */
  force_charge_mode: string | null;
  /** v1.209.0 — THE ON'S FATE: whether the cost leg's force-charge ON took, as the night's record knew it. Six raw
   *  stamps of the record's own fields, never a stored verdict: nightForceCharge.forceChargeOnFateColumns is the one
   *  derivation every stamp uses, and forceChargeOnFateOf reads a row's verdict from them (verified wins over
   *  failed: a late apply after a failure verdict is a verified ON, and the row keeps both times). Written at the
   *  ON, again as the record changes (the verify, a re-issue, the failure verdict) and whole at the first OFF,
   *  which repairs a stamp a restart lost. Never written by the plan row: a re-issued plan must not touch them.
   *  Slot text is slot numbers only, ascending and comma-joined ('1,2,3'), never an empty string: the status
   *  route serves ledger rows without authentication. NULL in all six = no ON, or a row from before v1.209.0.
   *   - force_charge_on_failed_at_ms: when the ON was judged not applied (the record's forceChargeOnFailedAtMs);
   *     NULL = no such verdict.
   *   - force_charge_on_failed_slots: the slots the failure names ('2,3'); NULL with none. A slot excused at the
   *     panel's ceiling is not in it, and neither is one named out of the pool since the ON while another slot IN
   *     the pool read ON, so fewer slots than force_charge_on_slots does not show the rest charged. With no slot
   *     in the pool reading ON the slots named out are in it too: the list then equals force_charge_on_slots,
   *     unless a slot in the pool was excused at the panel's ceiling (that slot stays out of the list).
   *   - force_charge_on_left_out: the connected slots the ON was NOT sent to because the pool alarm named their
   *     Core out of the panel's backup pool ('1'); NULL = none.
   *   - force_charge_on_retries: the re-issues at the 15-min check (at most one; the early re-issue is in the columns
   *     below, and the total is forceChargeOnReissuesMade). 0 is written at the ON, so NULL means "not recorded" (no ON,
   *     or a row older than this release), never "not confirmed".
   *   - force_charge_on_slots: the slots the ON was sent to ('1,2,3').
   *   - force_charge_on_verified_at_ms: when a readback showed the ON applied (forceChargeOnVerifiedAtMs: every
   *     slot it was sent to reading ON or excused, at least one slot in the pool reading ON); NULL = never. */
  force_charge_on_failed_at_ms: number | null;
  force_charge_on_failed_slots: string | null;
  force_charge_on_left_out: string | null;
  force_charge_on_retries: number | null;
  force_charge_on_slots: string | null;
  force_charge_on_verified_at_ms: number | null;
  /** v1.214.0 — WHICH SLOTS NEEDED A RE-ISSUE of the cost leg's force-charge ON: three raw stamps of the night's record,
   *  written by the same stamps as the fate columns above (nightForceCharge.forceChargeOnReissueColumns). Slot text as
   *  theirs ('1,2,3', never an empty string). NULL in all three = no re-issue, or a row from before v1.214.0
   *  (an ON judged under an older release and switched OFF under this one: retries 1, retry_slots NULL).
   *   - force_charge_on_early_retry_at_ms: when the early re-issue's writes finished (about 6 min after the ON's);
   *     NULL = none sent (every slot read ON by then, its gates held it past its window, or it was rate-limited on every
   *     slot and handed back).
   *   - force_charge_on_early_retry_slots: the slots it went to ('3').
   *   - force_charge_on_retry_slots: the slots the re-issue at the 15-min check went to ('3'); NULL = none sent. The
   *     re-issues made in all are force_charge_on_retries plus one where force_charge_on_early_retry_at_ms is set. */
  force_charge_on_early_retry_at_ms: number | null;
  force_charge_on_early_retry_slots: string | null;
  force_charge_on_retry_slots: string | null;
  /** When an unconfirmed restore of the cost leg first paged (nightChargeActuator
   *  decideRevertDeadline). */
  revert_deadline_paged_at_ms: number | null;
  /** A mid-day leg's sizing inputs: the Cores' charge ceiling and the packs' acceptance. */
  chg_max_soc_pct: number | null;
  pack_accept_kw: number | null;

  // ── v1.189.0 (R4) — THE MID-DAY CYCLE IN SHADOW (middayShadow.ts). Until the mid-day switch the
  // winter mid-day cycle is computed beside the live overnight plan and nothing of it is written,
  // armed or announced; these columns keep what it would have done, so the shadow can be judged
  // against the days that followed. NULL on every row the shadow did not run for, and the live
  // columns above never hold a shadow figure. ──
  /** Why the chooser picked the cycle it did (chargeWindows.ChargeCycleWhy); 'midday' when the
   *  shadow sized both legs. */
  shadow_cycle_why: string | null;
  shadow_computed_at_ms: number | null;
  /** The backup leg: its window, whether it would arm (0/1), the reserve it would write, its worst
   *  case and expected draw, and the trough and line its walk graded. */
  shadow_backup_window_start_ms: number | null;
  shadow_backup_window_end_ms: number | null;
  shadow_backup_arms: number | null;
  shadow_backup_setpoint_pct: number | null;
  shadow_backup_buy_kwh: number | null;
  shadow_backup_expected_buy_kwh: number | null;
  shadow_backup_cushion_trough_soc_pct: number | null;
  shadow_backup_cushion_line_soc_pct: number | null;
  /** The mid-day cost leg: its window, whether it would arm, T_mid and which term set it, the level
   *  it would drive the pool to, C_mid, its worst case and expected draw, the expected pool at the
   *  window open; why a leg would not arm. */
  shadow_cost_window_start_ms: number | null;
  shadow_cost_window_end_ms: number | null;
  shadow_cost_arms: number | null;
  shadow_cost_reserve_pct: number | null;
  shadow_cost_reserve_basis: string | null;
  shadow_cost_level_pct: number | null;
  shadow_cost_ceiling_soc_pct: number | null;
  shadow_cost_buy_kwh: number | null;
  shadow_cost_expected_buy_kwh: number | null;
  shadow_cost_expected_start_soc_pct: number | null;
  shadow_arm_disposition: string | null;
  /** The planned (P50) PV and load over the mid-day window, kWh, and what was measured there
   *  (captured with the row): the forecast skill the shadow is judged on. */
  shadow_window_pv_p50_kwh: number | null;
  shadow_window_load_p50_kwh: number | null;
  shadow_window_pv_kwh: number | null;
  shadow_window_load_kwh: number | null;
  /** v1.192.0 — the house energy each leg's hold sends to the grid (median load and PV, kWh) and what
   *  it adds to the bill against buying it back in the mid-day window ($, negative: it saves); and the
   *  backup sized on option B (its walk to the mid-day open) beside option A, never armed: its
   *  reserve, expected draw and held import. The backup-horizon decision is made on these. */
  shadow_backup_held_import_kwh: number | null;
  shadow_backup_held_net_usd: number | null;
  shadow_cost_held_import_kwh: number | null;
  shadow_cost_held_net_usd: number | null;
  shadow_backup_b_setpoint_pct: number | null;
  shadow_backup_b_expected_buy_kwh: number | null;
  shadow_backup_b_held_import_kwh: number | null;
  shadow_backup_b_held_net_usd: number | null;
  /** The shadow morning refresh (a computation only): when, its disposition, and what it re-planned. */
  shadow_refreshed_at_ms: number | null;
  shadow_refresh_disposition: string | null;
  shadow_refreshed_level_pct: number | null;
  shadow_refreshed_reserve_pct: number | null;
  shadow_refreshed_buy_kwh: number | null;
  shadow_refreshed_expected_buy_kwh: number | null;
  /** R5 — how old the weather the shadow refresh was sized on was, seconds (the shadow asks the
   *  worker for no particular age; a live refresh asks for at most 45 minutes). */
  shadow_refresh_weather_age_s: number | null;

  // ── SCORE (NULL until scored) ──
  pv_err_frac: number | null;
  pv_in_band: number | null; // 0/1
  load_err_frac: number | null;
  load_in_band: number | null; // 0/1
  buy_err_kwh: number | null; // signed, + over-bought
  soc_min_err_pct: number | null;
  // v1.187.0 — WRITTEN: metered grid_home_w import × the tariff's rate for each
  // interval, over [window open, window close + 16 h) — the night's scored span. NULL
  // on unconfirmed rates, a period with no rate, < 90% coverage, or a row superseded for
  // its window; score_notes' "Cost:" clause says which. Rows do not tile time (weekday
  // 21:00–23:00 and Sat 16:00 → Mon 00:00 fall in none), so a sum is not a bill.
  realized_cost_cents: number | null; // measured
  // Still never written (docs/reference/15-3-night-charge-ledger-and-scoring.md “6. The learning ledger”):
  // each needs the no-buy trajectory, which the panel's
  // re-entry hysteresis makes unmeasurable from the recorded one.
  counterfactual_cost_cents: number | null; // flagged ESTIMATE
  realized_savings_cents: number | null; // flagged UNVALIDATED pre-write
  demand_charge_savings_cents: number | null; // nullable
  would_have_peak_imported: number | null; // 0/1
  /** v1.187.0 — the Cores (sorted SNs, comma-joined) the plan's PV forecast fitted its
   *  solar model on (ProbabilisticForecast.solarModelSns). NULL before v1.187.0. */
  pv_model_sns: string | null;
  /** v1.187.0 — why this row's PV verdict is not forecast-skill evidence (a band built
   *  for other Cores than the actuals); the readiness gate leaves such rows out of its
   *  PV statistics and counts them. NULL = the verdict stands. */
  pv_verdict_set_aside: string | null;
}

/**
 * v1.38.0 (WS2) — singleton calibration state (design §3.4). Seasonally-
 * stratified cushion learner + buy de-bias + EV-tail inflation, plus the MNAR
 * exclusion bookkeeping the readiness gate reads (§3.5). Singleton (id=1 CHECK);
 * upserted. Full history is reconstructable from the ledger, so this holds only
 * CURRENT state. Fail-safe: any NaN / insufficient-data path resolves to the
 * conservative side UPSTREAM (bigger cushion, advisory posture); this table only
 * persists the learned numbers — it never modifies the independent floor/runway
 * safety spine. `state_json` is an extensibility escape hatch for additional
 * learner state without a schema migration.
 */
export interface NightCalibration {
  id: number; // always 1 (singleton, CHECK enforced)
  updated_at_ms: number;
  cushion_pct_summer: number | null;
  cushion_pct_winter: number | null;
  cushion_pct_monsoon: number | null;
  cushion_floor_pct: number | null; // long-horizon / EVT season-worst floor (non-shrinking)
  buy_bias_kwh: number | null; // median signed buy_err — CENTRAL-forecast de-bias only
  ev_p90_inflation: number | null; // conservative inflation until the EV tail is sufficient
  scored_days: number | null;
  exclusion_frac: number | null; // MNAR exclusion fraction (readiness cap input)
  algo_version: string | null; // version the learned state was fit under
  state_json: string | null; // additional learner state as JSON (extensibility)
}

// v1.38.0 (WS2) — canonical, ordered column whitelists. The upsert builder
// interpolates column NAMES into SQL, so every name MUST come from these frozen
// sets (never from caller-supplied keys) — that is what makes the dynamic
// INSERT..ON CONFLICT injection-safe. Keep in lockstep with the CREATE TABLE
// statements and the interfaces above.
/** v1.189.0 — the charge cycle's columns (NightLedgerRow.window_kind onward) with their SQL types.
 *  ONE list feeds both the column allowlist and the ALTER pass below, so a column can be in
 *  neither or both — never written to a table that lacks it, never added and then dropped from
 *  every write. */
export const CHARGE_CYCLE_LEDGER_SCHEMA: ReadonlyArray<readonly [keyof NightLedgerRow, 'INTEGER' | 'REAL' | 'TEXT']> = [
  ['window_kind', 'TEXT'], ['next_recharge_ms', 'INTEGER'],
  ['backup_window_start_ms', 'INTEGER'], ['backup_window_end_ms', 'INTEGER'], ['backup_setpoint_pct', 'REAL'],
  ['backup_expected_buy_kwh', 'REAL'], ['backup_arm_disposition', 'TEXT'], ['backup_actuated', 'INTEGER'],
  ['backup_applied_at_ms', 'INTEGER'], ['backup_reverted_at_ms', 'INTEGER'], ['backup_delivered_kwh', 'REAL'],
  ['backup_cushion_trough_soc_pct', 'REAL'], ['backup_cushion_line_soc_pct', 'REAL'],
  ['refreshed_at_ms', 'INTEGER'], ['refreshed_buy_kwh', 'REAL'], ['refreshed_level_pct', 'REAL'],
  ['refreshed_reserve_pct', 'REAL'], ['refresh_disposition', 'TEXT'], ['refresh_weather_age_s', 'REAL'],
  ['force_charge_on_at_ms', 'INTEGER'], ['force_charge_off_at_ms', 'INTEGER'], ['force_charge_off_reason', 'TEXT'],
  ['force_charge_off_verified_at_ms', 'INTEGER'], ['revert_deadline_paged_at_ms', 'INTEGER'],
  // v1.200.0 — see NightLedgerRow.force_charge_mode.
  ['force_charge_mode', 'TEXT'],
  // v1.209.0 — the ON's fate, six raw stamps of the night's record: see NightLedgerRow.force_charge_on_retries.
  ['force_charge_on_failed_at_ms', 'INTEGER'], ['force_charge_on_failed_slots', 'TEXT'], ['force_charge_on_left_out', 'TEXT'],
  ['force_charge_on_retries', 'INTEGER'], ['force_charge_on_slots', 'TEXT'], ['force_charge_on_verified_at_ms', 'INTEGER'],
  ['chg_max_soc_pct', 'REAL'], ['pack_accept_kw', 'REAL'],
  // v1.214.0 — which slots needed a re-issue of the ON: see NightLedgerRow.force_charge_on_early_retry_at_ms.
  ['force_charge_on_early_retry_at_ms', 'INTEGER'], ['force_charge_on_early_retry_slots', 'TEXT'], ['force_charge_on_retry_slots', 'TEXT'],
];
/** v1.189.0 (R4) — the mid-day cycle in shadow (NightLedgerRow.shadow_cycle_why onward), in the same
 *  form: one list for the allowlist and the ALTER pass. */
export const MIDDAY_SHADOW_LEDGER_SCHEMA: ReadonlyArray<readonly [keyof NightLedgerRow, 'INTEGER' | 'REAL' | 'TEXT']> = [
  ['shadow_cycle_why', 'TEXT'], ['shadow_computed_at_ms', 'INTEGER'],
  ['shadow_backup_window_start_ms', 'INTEGER'], ['shadow_backup_window_end_ms', 'INTEGER'], ['shadow_backup_arms', 'INTEGER'],
  ['shadow_backup_setpoint_pct', 'REAL'], ['shadow_backup_buy_kwh', 'REAL'], ['shadow_backup_expected_buy_kwh', 'REAL'],
  ['shadow_backup_cushion_trough_soc_pct', 'REAL'], ['shadow_backup_cushion_line_soc_pct', 'REAL'],
  ['shadow_cost_window_start_ms', 'INTEGER'], ['shadow_cost_window_end_ms', 'INTEGER'], ['shadow_cost_arms', 'INTEGER'],
  ['shadow_cost_reserve_pct', 'REAL'], ['shadow_cost_reserve_basis', 'TEXT'], ['shadow_cost_level_pct', 'REAL'],
  ['shadow_cost_ceiling_soc_pct', 'REAL'], ['shadow_cost_buy_kwh', 'REAL'], ['shadow_cost_expected_buy_kwh', 'REAL'],
  ['shadow_cost_expected_start_soc_pct', 'REAL'], ['shadow_arm_disposition', 'TEXT'],
  ['shadow_window_pv_p50_kwh', 'REAL'], ['shadow_window_load_p50_kwh', 'REAL'],
  ['shadow_window_pv_kwh', 'REAL'], ['shadow_window_load_kwh', 'REAL'],
  ['shadow_refreshed_at_ms', 'INTEGER'], ['shadow_refresh_disposition', 'TEXT'], ['shadow_refreshed_level_pct', 'REAL'],
  ['shadow_refreshed_reserve_pct', 'REAL'], ['shadow_refreshed_buy_kwh', 'REAL'], ['shadow_refreshed_expected_buy_kwh', 'REAL'],
  // R5 — the weather age the shadow refresh was sized on.
  ['shadow_refresh_weather_age_s', 'REAL'],
  // v1.192.0 — the held import of each hold, and option B beside A.
  ['shadow_backup_held_import_kwh', 'REAL'], ['shadow_backup_held_net_usd', 'REAL'],
  ['shadow_cost_held_import_kwh', 'REAL'], ['shadow_cost_held_net_usd', 'REAL'],
  ['shadow_backup_b_setpoint_pct', 'REAL'], ['shadow_backup_b_expected_buy_kwh', 'REAL'],
  ['shadow_backup_b_held_import_kwh', 'REAL'], ['shadow_backup_b_held_net_usd', 'REAL'],
];
const CHARGE_CYCLE_LEDGER_COLUMNS: readonly (keyof NightLedgerRow)[] = [
  ...CHARGE_CYCLE_LEDGER_SCHEMA.map(([c]) => c),
  ...MIDDAY_SHADOW_LEDGER_SCHEMA.map(([c]) => c),
];

const NIGHT_LEDGER_COLUMNS: readonly (keyof NightLedgerRow)[] = [
  'plan_date',
  'issued_at_ms', 'algo_version', 'posture', 'objective', 'rationale',
  'confidence_tier', 'horizon_hours', 'soc_now_pct', 'soc_at_window_start_pct',
  'target_soc_pct', 'buy_kwh', 'required_extra_kwh', 'reserve_floor_pct',
  'cushion_pct', 'cushion_kwh', 'binding_cap', 'pv_p10_kwh', 'pv_p50_kwh',
  'pv_p90_kwh', 'load_p10_kwh', 'load_p50_kwh', 'load_p90_kwh',
  'ev_p90_session_kwh', 'ev_session_count', 'min_proj_soc_pct',
  'min_proj_soc_ts_ms', 'pool_full_kwh', 'band_sigma_cal', 'cal_scored_days',
  'forecast_basis', 'weather_covered', 'tariff_snapshot',
  'window_start_ms', 'window_end_ms', 'cushion_shortfall',
  'outcome_captured_at_ms', 'actual_pv_kwh', 'actual_load_kwh',
  'actual_window_import_kwh', 'actual_grid_to_battery_kwh',
  'actual_onpeak_import_kwh', 'onpeak_import_occurred', 'actual_min_soc_pct',
  'actual_min_soc_ts_ms', 'plan_traj_floor_breached', 'cushion_breached',
  'actuated', 'actuation_applied_at_ms', 'delivered_kwh',
  'grid_home_coverage_frac', 'outage_during_day', 'scored', 'score_notes',
  'pv_err_frac', 'pv_in_band', 'load_err_frac', 'load_in_band', 'buy_err_kwh',
  'soc_min_err_pct', 'realized_cost_cents', 'counterfactual_cost_cents',
  'realized_savings_cents', 'demand_charge_savings_cents',
  'would_have_peak_imported',
  // v1.174.0 — the cost ceiling's provenance, and the panel's age at plan time.
  'cost_surplus_basis', 'cost_long_gap', 'cost_ceiling_soc_pct', 'panel_sample_age_s',
  // v1.186.0 — the trough and line the plan-trajectory verdict is graded on.
  'cushion_trough_soc_pct', 'cushion_line_soc_pct',
  'arm_disposition', 'cost_ceiling_basis',
  // v1.187.0 — the on-peak span actually measured, and the PV verdict's fleet check.
  'onpeak_start_ms', 'onpeak_end_ms', 'onpeak_basis', 'pv_model_sns', 'pv_verdict_set_aside',
  // v1.187.1 — the cost ceiling's surplus, raw and used, and the load de-bias between them.
  'cost_surplus_kwh', 'cost_surplus_raw_kwh', 'cost_surplus_load_factor', 'cost_surplus_load_samples',
  // v1.187.0 — when the reserve restore landed: the end of the delivered-energy span.
  'actuation_reverted_at_ms',
  // v1.187.3 — the method behind delivered_kwh.
  'delivered_basis',
  // v1.187.22 — the expected buy and start beside the worst case, and the measured window-open SoC.
  'expected_buy_kwh', 'expected_start_soc_pct', 'window_open_soc_pct',
  // v1.196.0 — the cost ceiling's PV de-bias, and the saturation that censors a row's PV.
  'cost_surplus_pv_factor', 'cost_surplus_pv_samples', 'actual_max_soc_pct', 'pv_saturated',
  // v1.196.0 — the pool at the window close: the realized cushion verdict on the claim the plan made.
  'window_close_soc_pct',
  // v1.199.0 — the measured capacity scale the cushion line was converted on.
  'cushion_pool_scale', 'cushion_pool_scale_basis',
  // v1.201.0 — the Cores' standby the islanded-outage cushion counted.
  'cushion_standby_w', 'cushion_standby_basis', 'cushion_standby_kwh',
  // v1.202.0 — the pool and the standby the plan's walks counted.
  'plan_pool_kwh', 'plan_walk_standby_w',
  // v1.203.0 — a cushion-only plan's solar refusal.
  'cushion_only_refused_by',
  // v1.204.0 — the solar basis the plan was selected on, and the sources of a panel row's PV actual.
  'pv_basis', 'pv_basis_slots', 'pv_basis_refused_by', 'pv_upper_ratio', 'actual_pv_basis',
  // v1.211.0 — the balance's figures beside pv_upper_ratio.
  'pv_upper_daylight_ratio', 'pv_upper_night_kwh', 'pv_night_basis', 'pv_upper_unguarded_ratio', 'pv_upper_scale',
  // v1.212.0 — the line of the week's balance and the week's estimate.
  'pv_upper_line', 'pv_upper_estimate_kwh',
  // v1.212.1 — the hours the islanded walks stood in for, and what they drained for them.
  'lead_stand_in_h', 'lead_stand_in_kwh',
  // v1.200.0 — the outage line above the reserve envelope: carried (its ask) or disclosed.
  'cushion_line_force_charge_pct', 'cushion_envelope_shortfall',
  // v1.189.0 — the charge cycle (NightLedgerRow.window_kind).
  ...CHARGE_CYCLE_LEDGER_COLUMNS,
];
const NIGHT_LEDGER_COLUMN_SET = new Set<string>(NIGHT_LEDGER_COLUMNS as readonly string[]);

const NIGHT_CALIBRATION_COLUMNS: readonly (keyof NightCalibration)[] = [
  'id', 'updated_at_ms', 'cushion_pct_summer', 'cushion_pct_winter',
  'cushion_pct_monsoon', 'cushion_floor_pct', 'buy_bias_kwh',
  'ev_p90_inflation', 'scored_days', 'exclusion_frac', 'algo_version',
  'state_json',
];
const NIGHT_CALIBRATION_COLUMN_SET = new Set<string>(NIGHT_CALIBRATION_COLUMNS as readonly string[]);

// v1.187.10 — resolveRetentionDays moved to retention.ts (pure, no imports) so the analytics
// worker can derive the degradation window from it without loading the recorder's module graph.
export { resolveRetentionDays };

/**
 * v1.143.0 — `log` is the INFO logger, so `RECORDER_DEBUG` decided only WHETHER
 * to emit, never at what LEVEL. All 3,103 heartbeats in a 52 h window carried
 * `"level":30` — the same level as `battery-soc-alarm: crossed 20% (low)` — so
 * pino's own filter could never separate them, and the demotion v0.76.0
 * documents never actually happened on this fleet, where `LOG_LEVEL=debug` is
 * the standing configured value. `ha apps logs` returns 100 lines; 76 of them
 * were heartbeats, cutting the operator's default incident window from ~5 hours
 * to ~75 minutes with a real SoC alarm sitting in the noise.
 *
 * `debug` defaults to `log` so an existing caller keeps its current behaviour.
 */
export function createRecorder(
  store: SnapshotStore,
  log: (m: string) => void,
  debug: (m: string) => void = log,
): Recorder & { walControl: WalControl } {
  const dbPath = resolve(process.cwd(), config.dbPath);
  mkdirSync(dirname(dbPath), { recursive: true });
  log(`recorder: opening ${dbPath}`);
  // v1.152.0 — INSTRUMENT THE BOOT WINDOW.
  //
  // A log audit measured 9.3-30.2 s between "opening" and "samples retention" on
  // ALL ELEVEN boots in a 48 h ring (max 30.151 s). Nothing is logged inside it,
  // and `createRecorder` is a non-async function with no await, so the event loop
  // cannot yield: for that whole window there is no HTTP listener, no MQTT ingest,
  // no poll and no alarm evaluation. It is 92.5-97.8% of the time from "serving
  // built UI" to "API listening".
  //
  // The leading suspect is the ANALYZE below, whose own justifying comment is
  // stale on both counts it rests on ("a single index" — `samples` now carries
  // two; "single-digit ms even at millions of rows" — the database is ~1.72 GB
  // under a 1825-day retention). But that is a HYPOTHESIS, and the honest first
  // move on a life-safety system is to measure rather than to delete a query
  // whose purpose is keeping the planner on a table this size. These timings make
  // the next decision evidence-based; they cost one line per boot.
  //
  // v1.154.0 — on the monotonic clock (an NTP step mid-boot must not appear as a
  // phase), with the seed and restart probe as phases of their own, and the line
  // emitted at the END of createRecorder. See the note there.
  const bootT0 = performance.now();
  let phaseT = bootT0;
  const phase = (name: string) => { const t = performance.now(); const d = Math.round(t - phaseT); phaseT = t; return `${name} ${d}ms`; };
  const db = new DatabaseSync(dbPath);
  const tOpen = phase('open');
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    -- v1.187.20 — SQLite's default (1000 pages), set explicitly: the backup window sets it to 0
    -- for the length of a Home Assistant backup and restores THIS value (backupWindow.ts).
    PRAGMA wal_autocheckpoint = ${RECORDER_WAL_AUTOCHECKPOINT};
    -- v0.9.14 — 32 MB page cache (negative N = KiB). Default is 2 MB, which
    -- is too small once the samples table grows past ~50 MB on disk: cold
    -- queries hit disk for index + data pages. 32 MB easily holds the
    -- working set (recent few days) for our typical fleet (~13 devices,
    -- ~30 metrics each). Trivial cost on a HA host.
    PRAGMA cache_size = -32768;
    -- mmap_size: let SQLite memory-map up to 256 MB of the db file for
    -- read paths. Reads from mmap'd pages skip the syscall overhead of
    -- pread/pwrite. Has no effect if the db is smaller; bounded so we
    -- don't surprise resource-constrained hosts.
    PRAGMA mmap_size = 268435456;
    -- temp_store: in-memory for temp B-trees used by GROUP BY (our new
    -- SQL-side bucketing query relies on these). The default (0) maps
    -- to "file" on some platforms - explicit MEMORY is faster + safer.
    PRAGMA temp_store = MEMORY;
    CREATE TABLE IF NOT EXISTS samples (
      ts INTEGER NOT NULL,
      sn TEXT NOT NULL,
      metric TEXT NOT NULL,
      value REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_samples_sn_metric_ts ON samples (sn, metric, ts);
    -- v_t_retidx — dedicated single-column index on ts so the hourly retention
    -- DELETE (WHERE ts < ?, see prune below) can seek instead of full-scanning
    -- the whole samples table. The composite (sn, metric, ts) index above is
    -- unusable for that predicate: it has no equality/bound on the leading
    -- (sn) column, so the planner can't range-scan on ts through it. Without
    -- this, every hourly prune scans the entire table while holding SQLite's
    -- write lock, serializing against the near-continuous insert() writes from
    -- live telemetry recording. Additive: does not change/replace the existing
    -- composite index used by query()/queryMulti(). Planner statistics for both:
    -- see the PRAGMA optimize block below.
    CREATE INDEX IF NOT EXISTS idx_samples_ts ON samples (ts);
    CREATE TABLE IF NOT EXISTS lifetime_totals (
      metric_key TEXT PRIMARY KEY,
      wh REAL NOT NULL DEFAULT 0,
      last_integrated_ts INTEGER NOT NULL DEFAULT 0
    );
    -- v1.193.0 — the basis shift of each published lifetime counter (guardLifetimeEmit): the Wh
    -- the published value is carried by across a change of what its lifetime_totals row measures,
    -- so Home Assistant never sees the step. A table of its own, not lifetime_totals rows:
    -- listLifetimeKeys feeds the MQTT discovery and the pack-row regexes. The battery rows are
    -- written in one transaction with the floors they shift (rollupLifetime).
    -- owed_wh: the part of shift_wh an unexplained drop added and the counter has not climbed back
    -- by yet (guardLifetimeEmit takes it back off the shift when it does); owed_ts: the last such
    -- drop, from which it expires (LIFETIME_OWED_WINDOW_MS).
    CREATE TABLE IF NOT EXISTS lifetime_basis (
      metric_key TEXT PRIMARY KEY,
      shift_wh REAL NOT NULL,
      updated_ts INTEGER NOT NULL,
      reason TEXT NOT NULL,
      owed_wh REAL NOT NULL DEFAULT 0,
      owed_ts INTEGER NOT NULL DEFAULT 0
    );
    -- v1.193.0 — the accepted SHP2 source roster the battery floors are seeded against (one row),
    -- committed in the same transaction as the floors and their basis shifts. bms-membership.json
    -- is still written after each commit (a release before v1.193.0 reads it) and is read only
    -- while this row is absent (the first boot after an upgrade).
    CREATE TABLE IF NOT EXISTS bms_membership (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      fp TEXT NOT NULL,
      updated_ts INTEGER NOT NULL
    );
    -- v1.38.0 (WS2) — night-charge learning ledger (design §3.1). One row per
    -- plan_date (YYYY-MM-DD America/Phoenix), upserted. DEDICATED + NEVER PRUNED:
    -- created HERE alongside lifetime_totals and never referenced by the samples
    -- prune (DELETE FROM samples … below), so the multi-month verification record
    -- the write-readiness gate reduces over survives the 30-day samples retention.
    -- PLAN cols are frozen (immutable once written); OUTCOME + SCORE cols are
    -- nullable (filled/derived the next evening). Booleans are INTEGER 0/1.
    CREATE TABLE IF NOT EXISTS night_charge_ledger (
      plan_date TEXT PRIMARY KEY,
      -- PLAN (frozen)
      issued_at_ms INTEGER,
      algo_version TEXT,
      posture TEXT,
      objective TEXT,
      rationale TEXT,
      confidence_tier TEXT,
      horizon_hours REAL,
      soc_now_pct REAL,
      soc_at_window_start_pct REAL,
      target_soc_pct REAL,
      buy_kwh REAL,
      required_extra_kwh REAL,
      reserve_floor_pct REAL,
      cushion_pct REAL,
      cushion_kwh REAL,
      binding_cap TEXT,
      pv_p10_kwh REAL,
      pv_p50_kwh REAL,
      pv_p90_kwh REAL,
      load_p10_kwh REAL,
      load_p50_kwh REAL,
      load_p90_kwh REAL,
      ev_p90_session_kwh REAL,
      ev_session_count INTEGER,
      min_proj_soc_pct REAL,
      min_proj_soc_ts_ms INTEGER,
      pool_full_kwh REAL,
      band_sigma_cal REAL,
      cal_scored_days INTEGER,
      forecast_basis TEXT,
      weather_covered INTEGER,
      tariff_snapshot TEXT,
      window_start_ms INTEGER,
      window_end_ms INTEGER,
      cushion_shortfall INTEGER,
      -- OUTCOME (nullable until captured)
      outcome_captured_at_ms INTEGER,
      actual_pv_kwh REAL,
      actual_load_kwh REAL,
      actual_window_import_kwh REAL,
      actual_grid_to_battery_kwh REAL,
      actual_onpeak_import_kwh REAL,
      onpeak_import_occurred INTEGER,
      actual_min_soc_pct REAL,
      actual_min_soc_ts_ms INTEGER,
      plan_traj_floor_breached INTEGER,
      cushion_breached INTEGER,
      actuated INTEGER,
      actuation_applied_at_ms INTEGER,
      delivered_kwh REAL,
      grid_home_coverage_frac REAL,
      outage_during_day INTEGER,
      scored INTEGER,
      score_notes TEXT,
      -- SCORE (nullable until scored)
      pv_err_frac REAL,
      pv_in_band INTEGER,
      load_err_frac REAL,
      load_in_band INTEGER,
      buy_err_kwh REAL,
      soc_min_err_pct REAL,
      realized_cost_cents REAL,
      counterfactual_cost_cents REAL,
      realized_savings_cents REAL,
      demand_charge_savings_cents REAL,
      would_have_peak_imported INTEGER
    );
    -- v1.38.0 (WS2) — singleton calibration state (design §3.4/§3.5). id=1 CHECK
    -- enforces the singleton; history is reconstructable from the ledger.
    CREATE TABLE IF NOT EXISTS night_charge_calibration (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      updated_at_ms INTEGER,
      cushion_pct_summer REAL,
      cushion_pct_winter REAL,
      cushion_pct_monsoon REAL,
      cushion_floor_pct REAL,
      buy_bias_kwh REAL,
      ev_p90_inflation REAL,
      scored_days INTEGER,
      exclusion_frac REAL,
      algo_version TEXT,
      state_json TEXT
    );
    -- v1.190.2 — the energy bridge's windows (energyBridge.ts bridgeLedgerRows): one row per dark
    -- home Core the bridge metered at its panel slot, per rollup window [since_ts, until_ts], with
    -- what that rollup booked for it (the PV, AC input and battery in / out it added to the lifetime
    -- counters) and the slot's AC output. The Today card reads it for a dark day's figures. Pruned
    -- with the samples retention.
    CREATE TABLE IF NOT EXISTS bridge_ledger (
      sn TEXT NOT NULL,
      until_ts INTEGER NOT NULL,
      since_ts INTEGER NOT NULL,
      panel_sn TEXT NOT NULL,
      slot INTEGER NOT NULL,
      basis TEXT NOT NULL,
      pv_wh REAL NOT NULL,
      ac_out_wh REAL NOT NULL,
      ac_in_wh REAL NOT NULL,
      charge_wh REAL NOT NULL,
      discharge_wh REAL NOT NULL,
      covered_ms INTEGER NOT NULL,
      PRIMARY KEY (sn, until_ts)
    );
    CREATE INDEX IF NOT EXISTS idx_bridge_ledger_until ON bridge_ledger (until_ts);
    -- v1.216.0 — Battery Energy from Grid's two records of what lies after the reporting grid's watermark
    -- (bookBatterySources), rewritten in the transaction that writes the two counters and read back at start:
    -- the spans the energy bridge metered each slot over (own-meter windows included), and the grid each dark
    -- slot's window booked at a rollup that held the reporting grid. Rows that end at or before the watermark
    -- are dropped as they are written.
    CREATE TABLE IF NOT EXISTS battery_sources_spans (
      panel_sn TEXT NOT NULL,
      slot INTEGER NOT NULL,
      since_ts INTEGER NOT NULL,
      until_ts INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS battery_sources_booked (
      panel_sn TEXT NOT NULL,
      since_ts INTEGER NOT NULL,
      until_ts INTEGER NOT NULL,
      wh REAL NOT NULL
    );
    -- v1.216.2 (review rv4-cap-1) — each panel's cap is the import Grid Import (Home) booked for it. Its running
    -- per-panel total (battery_sources_main_cum), written in the transaction that writes Grid Import (Home); the
    -- total as it stood when grid was last booked (battery_sources_main, one row per panel and a row with panel_sn ''
    -- carrying the reporting watermark it was written at, mark_ts); and the dark slots' grid held while Grid Import
    -- (Home) held (battery_sources_pending), booked when it advances. The last two are rewritten with the two counters.
    -- battery_sources_booked (v1.216.0–v1.216.1) is read at start for one release's return and no longer written.
    CREATE TABLE IF NOT EXISTS battery_sources_main_cum (
      panel_sn TEXT NOT NULL PRIMARY KEY,
      wh REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS battery_sources_main (
      panel_sn TEXT NOT NULL PRIMARY KEY,
      mark_ts INTEGER NOT NULL,
      wh REAL NOT NULL
    );
    CREATE TABLE IF NOT EXISTS battery_sources_pending (
      panel_sn TEXT NOT NULL,
      slot INTEGER NOT NULL,
      mark_ts INTEGER NOT NULL,
      since_ts INTEGER NOT NULL,
      until_ts INTEGER NOT NULL,
      wh REAL NOT NULL,
      pv_out_wh REAL NOT NULL
    );
    -- v1.216.2 (review rv4-long-episodes-restart) — the open log episodes of Battery Energy from Grid / from Solar
    -- (createSourcesEpisodes), rewritten under a savepoint of their own in the transaction that writes the two counters
    -- (v1.216.3, review rv5-ep-3), and read back at start while written_ts is still from Grid's ts and (v1.216.3, review
    -- rv5-ep-1) gh_ts still Grid Import (Home)'s: a release that ran in between moved one of them (one without the two
    -- counters, v1.215.0 or earlier, moves only Grid Import (Home)'s), and a row v1.216.2 wrote has gh_ts 0. A condition
    -- under way across a restart keeps one open line, its start, and an end line that counts every rollup. The kind, a
    -- panel serial ('' for the fleet) and a slot (0 for a panel or the fleet); never a label nor a Core's serial. gh_ts
    -- has a default, so v1.216.2's INSERT (it names its eight columns) still runs on the table after a downgrade.
    CREATE TABLE IF NOT EXISTS battery_sources_episodes (
      kind TEXT NOT NULL,
      panel_sn TEXT NOT NULL,
      slot INTEGER NOT NULL,
      since_ts INTEGER NOT NULL,
      rollups INTEGER NOT NULL,
      wh REAL NOT NULL,
      logged INTEGER NOT NULL,
      written_ts INTEGER NOT NULL,
      gh_ts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (kind, panel_sn, slot)
    );
  `);

  // v1.216.3 (review rv5-ep-1) — battery_sources_episodes as v1.216.2 created it has no gh_ts: added here, before any
  // statement that names it is prepared, and only when it is missing (a second start adds nothing). Its default, 0, is
  // never a Grid Import (Home) ts the read-back matches: the rows v1.216.2 wrote are not read back.
  if (!(db.prepare('PRAGMA table_info(battery_sources_episodes)').all() as Array<{ name: string }>).some((c) => c.name === 'gh_ts')) {
    db.exec('ALTER TABLE battery_sources_episodes ADD COLUMN gh_ts INTEGER NOT NULL DEFAULT 0');
  }

  // v1.39.0 migration — CREATE TABLE IF NOT EXISTS does not evolve columns on
  // an existing DB, so add the plan's ACTUAL resolved charge window columns
  // idempotently (ALTER fails harmlessly when the column already exists).
  // v1.50.0 appends the supervised-write actuation columns the same way.
  for (const col of [
    'window_start_ms INTEGER', 'window_end_ms INTEGER',
    'cushion_shortfall INTEGER', 'actuated INTEGER',
    'actuation_applied_at_ms INTEGER', 'delivered_kwh REAL',
    // v1.132.0 — the two fields that make a null `actuated` and a
    // `cost_arbitrage` label legible after the fact.
    'arm_disposition TEXT', 'cost_ceiling_basis TEXT',
    // v1.174.0 — see NightLedgerRow.
    'cost_surplus_basis TEXT', 'cost_long_gap INTEGER', 'cost_ceiling_soc_pct REAL', 'panel_sample_age_s REAL',
    // v1.186.0 — see NightLedgerRow.cushion_trough_soc_pct.
    'cushion_trough_soc_pct REAL', 'cushion_line_soc_pct REAL',
    // v1.187.0 — see NightLedgerRow.onpeak_basis / pv_verdict_set_aside.
    'onpeak_start_ms INTEGER', 'onpeak_end_ms INTEGER', 'onpeak_basis TEXT',
    'pv_model_sns TEXT', 'pv_verdict_set_aside TEXT',
    // v1.187.0 — see NightLedgerRow.actuation_reverted_at_ms.
    'actuation_reverted_at_ms INTEGER',
    // v1.187.1 — see NightLedgerRow.cost_surplus_kwh.
    'cost_surplus_kwh REAL', 'cost_surplus_raw_kwh REAL', 'cost_surplus_load_factor REAL',
    'cost_surplus_load_samples INTEGER',
    // v1.187.3 — see NightLedgerRow.delivered_basis.
    'delivered_basis TEXT',
    // v1.187.22 — see NightLedgerRow.expected_buy_kwh / window_open_soc_pct.
    'expected_buy_kwh REAL', 'expected_start_soc_pct REAL', 'window_open_soc_pct REAL',
    // v1.196.0 — see NightLedgerRow.cost_surplus_pv_factor / pv_saturated.
    'cost_surplus_pv_factor REAL', 'cost_surplus_pv_samples INTEGER', 'actual_max_soc_pct REAL', 'pv_saturated INTEGER',
    // v1.196.0 — see NightLedgerRow.window_close_soc_pct.
    'window_close_soc_pct REAL',
    // v1.199.0 — see NightLedgerRow.cushion_pool_scale.
    'cushion_pool_scale REAL', 'cushion_pool_scale_basis TEXT',
    // v1.201.0 — see NightLedgerRow.cushion_standby_w.
    'cushion_standby_w REAL', 'cushion_standby_basis TEXT', 'cushion_standby_kwh REAL',
    // v1.202.0 — see NightLedgerRow.plan_pool_kwh.
    'plan_pool_kwh REAL', 'plan_walk_standby_w REAL',
    // v1.203.0 — see NightLedgerRow.cushion_only_refused_by.
    'cushion_only_refused_by TEXT',
    // v1.204.0 — see NightLedgerRow.pv_basis / actual_pv_basis.
    'pv_basis TEXT', 'pv_basis_slots TEXT', 'pv_basis_refused_by TEXT', 'pv_upper_ratio REAL', 'actual_pv_basis TEXT',
    // v1.211.0 — see NightLedgerRow.pv_upper_ratio.
    'pv_upper_daylight_ratio REAL', 'pv_upper_night_kwh REAL', 'pv_night_basis TEXT', 'pv_upper_unguarded_ratio REAL', 'pv_upper_scale TEXT',
    // v1.212.0 — see NightLedgerRow.pv_upper_line.
    'pv_upper_line REAL', 'pv_upper_estimate_kwh REAL',
    // v1.212.1 — see NightLedgerRow.lead_stand_in_h.
    'lead_stand_in_h REAL', 'lead_stand_in_kwh REAL',
    // v1.200.0 — see NightLedgerRow.cushion_line_force_charge_pct.
    'cushion_line_force_charge_pct REAL', 'cushion_envelope_shortfall INTEGER',
    // v1.189.0 — the charge cycle, from the list the allowlist reads (CHARGE_CYCLE_LEDGER_SCHEMA).
    ...CHARGE_CYCLE_LEDGER_SCHEMA.map(([c, t]) => `${c} ${t}`),
    // v1.189.0 (R4) — the mid-day cycle in shadow (MIDDAY_SHADOW_LEDGER_SCHEMA).
    ...MIDDAY_SHADOW_LEDGER_SCHEMA.map(([c, t]) => `${c} ${t}`),
  ]) {
    try {
      db.exec(`ALTER TABLE night_charge_ledger ADD COLUMN ${col}`);
    } catch { /* column already exists */ }
  }

  // v0.9.29 — refresh query-planner statistics. Without this, after a fresh
  // install (samples table empty when ANALYZE last ran), SQLite assumes the
  // composite index is uniform and may pick a less-efficient plan once
  // samples skew (e.g. one metric having 50× the rows of another).
  //
  // v1.153.0 — BOUNDED. The original comment claimed this was "cheap on a single
  // index — single-digit ms even at millions of rows". v1.152.0's instrumentation
  // measured it on the live Pi:
  //
  //     recorder: boot phases — open 0ms, schema+migrations 1ms, analyze 9725ms
  //
  // v1.154.0 CORRECTION. v1.153.0 called that "99.99% of the boot". It was 99.99% of
  // the window that line measured, and the line was emitted BEFORE v1.152.0's
  // per-device seed, which blocked a further 5,807 ms unmeasured. ANALYZE was 9,725 of
  // ~15,533 ms, or 62.6%: still the largest phase, and the whole add-on is blocked for
  // all of it (no HTTP listener, no MQTT ingest, no poll, no alarm evaluation —
  // createRecorder is non-async and cannot yield). The original comment was wrong on
  // both counts it rested on: `samples` carries TWO indexes now, and the database is
  // ~1.72 GB under an 1825-day retention.
  //
  // v1.163.0 CORRECTION — THE BOUND NEVER BOUNDED THE BOOT. v1.153.0 set
  // `PRAGMA analysis_limit=400` before `ANALYZE samples` and cited "3,415 ms on the
  // next boot" as proof. That boot was a restart 13 min after another. The next boot
  // after an image pull (v1.154.0) measured `analyze 10785ms` with the bound in place —
  // more than the unbounded 9,725 ms. The pragma was applied (the add-on's node links
  // Alpine's SQLite 3.48.0, which has it); it bounds the wrong cost:
  //   - ANALYZE first takes an EXACT entry count of each index (OP_Count with P3=0 —
  //     analyze.c passes OptimizationDisabled(db, SQLITE_Stat4), false by default), and
  //     an exact count visits every page of the b-tree. analysis_limit bounds only the
  //     entry scan that follows. Counted by the pager on a synthetic 4 M-row database
  //     with this schema and the live shape (8 SNs, ~5 rows per ts): the bounded
  //     ANALYZE of the composite index missed 46,411 pages (the index has 46,396); both
  //     indexes bounded 61,182, unbounded 122,328. VM steps fell from 75.2 M to 13.6 k.
  //     The CPU went; the page reads only halved.
  //   - The bound also made the stats WRONG. Sampling ~400 entries recorded 401 rows per
  //     SN there (truly 500,000), so every boot since v1.153.0 wrote truncated
  //     composite-index stats.
  // The page-count mechanism above is the evidence. CHANGELOG 1.163.0 also records a
  // pair of Pi boot timings, but they are cold-vs-warm and prove less than they look.
  //
  // What the stats change here: no plan. Every statement that reads `samples` has
  // equality on (sn, metric), a range on ts alone or an INDEXED BY, and plans the same
  // with no stats, full stats or truncated ones (bootPlannerStats.test.ts pins each).
  //
  // So stats are refreshed only where an index has NONE — a fresh install, or an index
  // a migration just created (whose CREATE INDEX already cost more than this ANALYZE).
  // That is `PRAGMA optimize` with mask 0x02 and WITHOUT 0x10000, run at open: it skips
  // a table whose indexes all have sqlite_stat1 rows, however stale. 0x10000 would add
  // SQLite's 10x size check; this table grows ~360 k rows a day, so that would fire
  // near 160 M rows as a full ANALYZE of roughly ten times today's index on the boot
  // path, for plans the stats do not change. Debug bit 0x01 makes SQLite LIST the
  // statements instead of running them: the recorder runs exactly those, sets no
  // bound, and logs what completed. Listing is not always read-only — pragma.c opens
  // a write transaction once two tables qualify — so a failure names the step it
  // failed in, and is never reported as "planned no ANALYZE".
  //
  // Deliberately NOT done: moving ANALYZE to a worker. It is one statement that opens a
  // write transaction for its whole run (analyze.c sqlite3BeginWriteOperation), so the
  // main thread's inserts would wait on it instead.
  const tSchema = phase('schema+migrations');
  const sqliteVersion = String((db.prepare(`SELECT sqlite_version() AS v`).get() as { v: unknown }).v);
  const statsPlanned: string[] = [];
  const statsRan: string[] = [];
  let statsStep = 'planning';
  let statsFailure = '';
  try {
    for (const row of db.prepare(`PRAGMA optimize=0x03`).all() as Array<Record<string, unknown>>) {
      statsPlanned.push(String(Object.values(row)[0]));
    }
    statsStep = 'running';
    for (const sql of statsPlanned) {
      db.exec(sql);
      statsRan.push(sql);
    }
  } catch (e: any) {
    statsFailure = `refresh FAILED while ${statsStep} (${e?.message ?? e}), `;
  }
  const tAnalyze = phase('analyze');
  log(`recorder: planner stats — SQLite ${sqliteVersion}, ${statsFailure}${statsFailure === '' && statsPlanned.length === 0 ? 'PRAGMA optimize planned no ANALYZE' : `ran ${statsRan.length}/${statsPlanned.length}`}${statsRan.length > 0 ? `: ${statsRan.join('; ')}` : ''}`);
  // (v1.154.0 — the boot-phases line is emitted at the END of createRecorder.)

  const insert = db.prepare(`INSERT INTO samples (ts, sn, metric, value) VALUES (?, ?, ?, ?)`);

  // v1.188.1 — held readings (heldSamples.ts): the held-span log, and `held_samples`, where rows
  // written while a device's readings were held are moved — kept, never deleted — so no consumer
  // of `samples` reads them as measurements. The callbacks run only after createRecorder returns.
  // Created AFTER the planner-statistics refresh, like every other prepared statement here: a
  // statement on `samples` prepared before PRAGMA optimize marks the table as used, and optimize
  // then re-analyzes it whenever its statistics are 10x off — the full-index ANALYZE on the boot
  // path that v1.163.0 removed.
  const retainMsForHeld = config.retentionDays * 24 * 60 * 60 * 1000;
  const heldSnFirst = db.prepare(SEED_SQL.firstSn);
  const heldSnNext = db.prepare(SEED_SQL.nextSn);
  const heldMetricFirst = db.prepare(SEED_SQL.firstMetric);
  const heldMetricNext = db.prepare(SEED_SQL.nextMetric);
  const heldNewestOf = db.prepare(SEED_SQL.maxTsOf);
  type HeldOne = { v: string | null } | undefined;
  // v1.188.1 — the panels' evaluations, held or fresh, for the lifetime counters (energyPoints).
  const heldGaps = createHeldGapLog();
  const heldStore = createHeldSamples(db, {
    log,
    retainMs: retainMsForHeld,
    isExcludedSn: (sn) => SYNTHETIC_SNS.has(sn) || isBenchSpareSn(sn),
    listSns: () => {
      const out: string[] = [];
      for (let sn = (heldSnFirst.get() as HeldOne)?.v ?? null; sn != null; sn = (heldSnNext.get(sn) as HeldOne)?.v ?? null) out.push(sn);
      return out;
    },
    listMetrics: (sn) => {
      const out: string[] = [];
      for (let m = (heldMetricFirst.get(sn) as HeldOne)?.v ?? null; m != null; m = (heldMetricNext.get(sn, m) as HeldOne)?.v ?? null) out.push(m);
      return out;
    },
    // A device still on its SEEDED gap clock whose newest persisted sample was a held row now
    // moved: its clock goes back to the span's start, the newest row of the device kept in samples,
    // so the per-device sweep measures the silence from where it really began.
    //
    // v1.188.1 (review 3) — and so does a clock this process wrote, the device's last written
    // row, when that row is one of those moved: held rows that passed the gate are what the hourly
    // scan exists to catch. (The content-clock gate holds a Core whose cached body is replayed
    // unchanged once its content clock is more than five minutes old, projectionRecordable, so in
    // this process such a replay writes its first minutes at most: the held rows the scan finds are
    // those written before v1.188.1, the upgrade boot's, and any that reach samples anyway, while a
    // marker the gate reads moves with the recorded readings repeating.) Left on the moved row, the
    // sweep filed the record 6 h after it, a hold late, and from
    // it: a start at the last held row and a duration short by the whole hold, pushed so, with no
    // later move to re-date it (redateDeviceGap only edits a record already filed).
    //
    // v1.188.1 (dry run) — and a per-device gap record already filed from that held row (by this
    // boot's sweep before the scan, or by an earlier version: the record was filed from the
    // pre-move seed) is re-dated to the same last fresh sample, keeping its alert id
    // (redateDeviceGap). Before, this comment said a later boot's seed "extends the same record":
    // it did not. That seed reads the kept last fresh row, earlier than the record's start, and
    // recordTelemetryGap matched a device record only on its exact start, so the next restart
    // filed a SECOND record with a new id for every Core still dark: four more warnings pushed at
    // once and Device Telemetry Gaps 24h doubled. recordTelemetryGap now also extends an
    // overlapping record that starts later (for a record this process never re-dated).
    //
    // v1.188.1 (review 4) — the clock goes back also when its row is a restatement the scan read
    // but has not moved yet (in (endMs, heldThroughMs]), and the device is then HELD from the span's
    // start (heldReplayFrom): while its writes only restate the same readings, they leave the clock
    // there and the sweep's record open (record()). A device whose held body is still being written
    // writes a fresh-stamped row every 5 min, so its clock was always newer than any moved range
    // (the scan never moves a row younger than 15 min), and each write reset the clock and re-armed
    // the sweep: no "Device telemetry gap" while the replay lasted, none at all when it ended with
    // a fresh reading, and one a whole replay late when it ended in silence.
    //
    // v1.188.1 (review 5) — and when the clock is a row the scan never read, written after its plan
    // (the reading phase runs minutes on the Pi before the first move) that only restated the held
    // values (restatedSince). Held only up to the last restated row the scan read, a heartbeat in
    // that window left the Core unheld, and its record came at the next hourly scan, or never when
    // it read fresh before it.
    //
    // v1.188.1 (review 6) — restatedSince only for a clock this process wrote. A SEEDED clock is a
    // persisted row, and the scan (planned after the boot) read it: past the stretch's last restated
    // row it is not one of its restatements, it is a fresh reading or a later hold's start. The check
    // reads only this process's writes, so for a seeded device it passed whenever the seed lay within
    // an hour of the stretch's end: a Core back for 15 min after a 40 h hold, dark again 25 min at
    // the restart, was held from the hold's start and pushed as dark for 41 h.
    onMoved: (sn, startMs, endMs, heldThroughMs, heldValues) => {
      const clock = lastInsertBySn.get(sn);
      const through = Math.max(endMs, heldThroughMs);
      if (clock != null && clock > startMs && (clock <= through || (!seededNotYetWritten.has(sn) && restatedSince(sn, through, heldValues)))) {
        lastInsertBySn.set(sn, startMs);
        clockBeforeMove.set(sn, clock);
        heldReplayFrom.set(sn, { startMs, values: heldValues, throughMs: through });
        returnedDuringScan.delete(sn); // held again: the sweep files it from the span's start
        pullFleetClockBack();
      } else {
        // v1.188.1 (review 6) — a device whose first write came while the sweep waited for the
        // first scan (returnedDuringScan), from a clock that was one of the rows just moved: its
        // darkness began at the span's start.
        const back = returnedDuringScan.get(sn);
        if (back != null && back.clockMs > startMs && back.clockMs <= through) back.clockMs = startMs;
      }
      redateDeviceGap(sn, startMs, endMs);
    },
    // v1.188.1 (review 2) — a restored span's rows are back in samples, so what the move re-dated
    // goes back too: the gap clock to the row it read (when nothing was written since), and the
    // device's gap record to the start it was filed with (undateDeviceGap). Left re-dated, the
    // next boot's seed — that row again — matched neither the record's start nor its overlap (the
    // record now starts earlier), and a second record with the same alert id was filed: two
    // alerts with one id and system_device_gap_count_24h doubled.
    //
    // v1.188.1 (review 3) — the remembered clock is this span's only when it lies in it. Forgotten
    // on the restore of ANY span, restoring an older span of the device first lost the clock the
    // move of its current span had set back: the restore of that span then left the clock at the
    // span's start, and the next sweep re-dated the restored record to it again.
    //
    // v1.188.1 (review 4) — a device held from this span's start (heldReplayFrom) is not held any
    // more: the restore gave its readings back, and the scan leaves the rest of the hold in samples.
    // Its remembered clock is then its last restated write, which may lie past the restored end.
    onRestored: (sn, startMs, endMs) => restoredSpanBack(sn, startMs, endMs),
  });
  // The scan runs on its own timer in the add-on (one step per tick) and only on request
  // elsewhere, so a test process never has its seeded rows moved behind its back.
  // RECORDER_HELD_SCAN=off stops it; =on schedules it outside the add-on.
  const heldScanScheduled = process.env.RECORDER_HELD_SCAN !== 'off'
    && (process.env.SUPERVISOR_TOKEN != null || process.env.RECORDER_HELD_SCAN === 'on');

  // Last-recorded state per (sn,metric) for dedupe
  type Last = { ts: number; value: number };
  const last: Map<string, Last> = new Map();

  function shouldRecord(sn: string, metric: string, value: number, now: number): boolean {
    const k = `${sn}|${metric}`;
    const prev = last.get(k);
    if (!prev) return true;
    const dt = now - prev.ts;
    if (dt < MIN_INTERVAL_MS) return false;
    if (dt >= MAX_INTERVAL_MS) return true;
    return Math.abs(value - prev.value) >= VALUE_EPSILON;
  }

  // v0.30.0 — telemetry-gap detection. record() runs ONLY in response to a
  // store 'change' event; nothing fires when upstream telemetry STOPS. So a
  // silent blackout (one 132-min MQTT stall in the 7-day log) wrote zero rows
  // and left zero trace — only discoverable by scanning /api/history. Track the
  // last HOME-device insert (spares are excluded so a bench unit can't mask a
  // home-feed stall) and, when writes resume after a long silence, persist a
  // durable marker (NOT synthetic samples — those would corrupt the
  // byte-identical history + energy integration). Surfaced at /api/telemetry-gaps.
  const GAP_THRESHOLD_MS = 3 * MAX_INTERVAL_MS;   // 15 min — comfortably above the 5-min heartbeat
  /** v1.150.0 — per-device silence threshold. Deliberately MUCH longer than the
   *  fleet's 15 min: a single core drops its cloud session and returns routinely
   *  (the documented WiFi-loss/MQTT-wedge behaviour), and a 15-min per-core bar
   *  would be pure noise. 6 h is far below the nine-day blackout this exists to
   *  catch and far above a routine reconnect. */
  const PER_DEVICE_GAP_THRESHOLD_MS = 6 * 60 * 60 * 1000;
  /** Last insert per SN, for the per-device sweep.
   *
   *  v1.152.0 — SEEDED FROM THE DATABASE AT BOOT. In v1.150.0 this Map was created
   *  empty on every start and written only by an in-process insert from that SN,
   *  which made the sweep blind to the exact case it was built for: a device that
   *  is ALREADY DARK when the process starts never writes, so it never entered the
   *  Map, so the sweep never considered it.
   *
   *  That is not a corner case here. The nine-day Core 2 blackout that motivated
   *  the sweep spans restarts by definition, and this add-on booted ELEVEN times
   *  in the 48 h window that audit examined. Without seeding, the detector covered
   *  only a blackout that both begins mid-run AND persists 6 h inside that same
   *  process — the narrower, less dangerous case.
   *
   *  Seeding also repairs the second half: a recorded gap could never be EXTENDED
   *  across a restart (the SN could not re-enter the Map, so the dedupe/extend path
   *  never advanced `endMs`), which would have ledgered a nine-day blackout as a
   *  ~6 h one.
   *
   *  The pattern is the repo's own: the restart-spanning FLEET probe below already
   *  reads `MAX(ts)` from `samples`, and v1.131.0 fixed the sibling msg-rate-floor
   *  detector the same way. This is the per-SN form of that query.
   *
   *  v1.154.0 — the seed is an index skip-scan, includes bench spares (filtered at
   *  SWEEP time against the live roster), and a seeded device is never charged with
   *  the add-on's own downtime. See the seed block and seededDeviceDarkMs. */
  const lastInsertBySn = new Map<string, number>();
  /** SNs whose gap is already recorded — cleared when the SN writes again, so
   *  one blackout yields ONE record rather than one per batch for its duration. */
  const perDeviceGapOpen = new Set<string>();
  /** v1.154.0 — SNs whose clock is still the SEEDED one (no write since boot). */
  const seededNotYetWritten = new Set<string>();
  /** v1.188.1 (review 6) — each device's seeded clock as the boot read it (restoredSpanBack). */
  const bootSeedBySn = new Map<string, number>();
  /** v1.188.1 (review 2) — a gap clock the held-sample move set back (onMoved): the row it had
   *  read, so a restore of that span can set it forward again (onRestored). v1.188.1 (review 3) —
   *  any clock in the moved rows, seeded or written in this process. */
  const clockBeforeMove = new Map<string, number>();
  /** v1.188.1 (review 4) — a device the held-sample move found restating its readings up to its
   *  newest row (onMoved): the span's start, where its gap clock stays while each write only
   *  restates the same readings (record()). Cleared by a write in which a metric changed, by a write
   *  after a silence of more than HELD_RETURN_GAP_MS (a return, which the scan keeps as a reading
   *  until it has been restated for an hour), and by a restore of that span — (review 5) one made
   *  by SQL too, which the sweep finds before it files a record from the span's start.
   *
   *  v1.188.1 (review 5) — with the stretch's held values and its last restated row (`throughMs`):
   *  a metric with no write in this process (the dedupe map `last` is empty after a restart, and the
   *  boot scan holds a Core from its seeded clock) restates the hold when it carries the held value
   *  within a hole of that row. Compared with nothing, the Core's first write after the boot scan
   *  ended the hold: its record came at the next hourly scan, or never. */
  const heldReplayFrom = new Map<string, { startMs: number; values: ReadonlyMap<string, number>; throughMs: number }>();
  /** v1.188.1 (review 5) — each device's last write in which a metric differed from its previous
   *  write in this process (onMoved's restatedSince). */
  const lastChangeBySn = new Map<string, number>();
  /** v1.188.1 (review 6) — a SEEDED home device's first write in this process while the per-device
   *  sweep waited for the first held-sample scan (record()): the clock it ended (`clockMs`, set back
   *  to a span's start by onMoved when it was one of the rows moved), when (`atMs`, wall; `mono`,
   *  monotonic). The sweep judges it once the scan has finished, as it would have at that write:
   *  waiting, it saw the device only after the write had moved its clock on, and a Core back
   *  during the first scan after a 40 h hold got no record and no warning. */
  const returnedDuringScan = new Map<string, { clockMs: number; atMs: number; mono: number }>();
  /** v1.154.0 — the restart probe's MAX(ts) over home SNs; seededDeviceDarkMs's reference. */
  let bootFleetAnchorMs: number | null = null;
  /** v1.154.0 — monotonic instant of this process's first home-device write; -1 until then. */
  let firstHomeInsertMono = -1;
  /** v1.188.1 (review 6) — the same instant on the wall clock; 0 until then. */
  let firstHomeInsertWallMs = 0;
  /** v1.154.0 — SNs written by the recorder's own ticks, never by a device feed. */
  const SYNTHETIC_SNS: ReadonlySet<string> = new Set([WEATHER_SN, FORECAST_SN, NIGHT_CHARGE_SN]);
  // v1.13.0 (review F10 + F22) — the RESTART path uses a tighter floor: a restart
  // that lost even one full heartbeat interval of coverage is real, operator-
  // relevant dark time the 15-min in-process threshold hid. In-process stalls keep
  // GAP_THRESHOLD_MS so a benign cloud/MQTT blip never trips a false outage.
  const RESTART_GAP_FLOOR_MS = MAX_INTERVAL_MS;   // 5 min — one heartbeat interval
  const GAPS_MAX = 50;                            // bounded persisted ring
  const gapsPath = resolve(dirname(dbPath), 'telemetry-gaps.json');
  let lastHomeInsertTs = 0;
  // v1.13.0 (review F10b) — set when the boot-time gap check could NOT run because
  // the boot clock was BEHIND the newest persisted sample (RTC-less Pi before NTP
  // steps forward). We can't measure the gap then, so we DEFER to the in-process
  // insert path, which resolves via resolveDeferredRestartGap (v1.14.0: monotonic
  // uptime, immune to the skewed clock drifting past the anchor). Cleared once resolved.
  let pendingRestartGap = false;
  let restartGapAnchorMs = 0;
  // v1.14.0 — monotonic zero-point for the deferred resolution: performance.now()
  // is unaffected by NTP steps, so (wall now − monotonic elapsed) is the process
  // boot instant expressed in the CURRENT wall clock.
  const bootMonoMs = performance.now();
  const RESTART_GAP_SETTLE_MS = 10 * 60 * 1000; // NTP-step wait budget (uptime)
  // v1.14.0 (review of F10b) — graceful-shutdown marker. close() (reached via the
  // index.ts SIGTERM/SIGINT handler on every add-on stop/update) stamps this
  // sidecar; the next boot reads+deletes it, and a restart gap whose pre-boot
  // anchor matches the marker is a DELIBERATE stop (deploy/update/restart), not a
  // power loss — so the operator alert says so instead of recommending a UPS, and
  // the power-outage trend counter isn't poisoned by routine deploys.
  const cleanShutdownPath = resolve(dirname(dbPath), '.clean-shutdown');
  function readCleanShutdownMarker(): number | null {
    try {
      const ts = Number(readFileSync(cleanShutdownPath, 'utf8').trim());
      try { unlinkSync(cleanShutdownPath); } catch { /* best-effort */ }
      return Number.isFinite(ts) && ts > 0 ? ts : null;
    } catch { return null; }
  }
  let pendingRestartGraceful = false;
  // v1.188.1 (integration) — the last evaluation in which the gate held a home device's reading with
  // no recordable home reading beside it (recordSnapshot), kept across a stop for the restart probe.
  // Before the gate a held reading was restated every heartbeat, so the newest home row was within
  // minutes of any stop. Behind it a hold writes nothing: a crash 19 min into a panel quota stall,
  // every Core dark, was filed from the panel's last fresh row ("System outage — alarm was dark
  // 20 min", a power outage in the count) for a 70 s stop the recorder had evaluated up to. Written at
  // most once a minute while such a silence lasts. Never deleted: it proves the process was up at that
  // instant, and the probe takes it only when it is later than the newest home row.
  const heldEvalPath = resolve(dirname(dbPath), '.held-evaluation');
  let heldEvalWrittenAtMs = 0;
  function readHeldEvalMarker(): number | null {
    try {
      const ts = Number(readFileSync(heldEvalPath, 'utf8').trim());
      return Number.isFinite(ts) && ts > 0 ? ts : null;
    } catch { return null; }
  }
  const telemetryGapsLog: TelemetryGap[] = (() => {
    try {
      const arr = JSON.parse(readFileSync(gapsPath, 'utf8'));
      return Array.isArray(arr) ? (arr as TelemetryGap[]).slice(-GAPS_MAX) : [];
    } catch { return []; }
  })();

  const persistTelemetryGaps = () => {
    if (telemetryGapsLog.length > GAPS_MAX) telemetryGapsLog.splice(0, telemetryGapsLog.length - GAPS_MAX);
    try {
      writeFileSync(gapsPath, JSON.stringify(telemetryGapsLog), { mode: 0o644 });
    } catch (e: any) {
      log(`recorder: failed to persist telemetry gap (${e?.message ?? e})`);
    }
  };

  /**
   * v1.188.1 (dry run) — move a per-device record's start EARLIER, to the start of the device's
   * held span (the newest row of the device kept in samples), keeping its alert id. Moved, not
   * left: every row after that one, from which the record had been filed, was a held restatement
   * (now in held_samples, or never written behind the gate). v1.188.1 (review 3) — that row is the
   * device's last fresh reading, or a restated row left in samples because what it ended did not
   * continue a hold (heldSamples.ts createFrozenScanner): the newest row in samples either way, so
   * the next boot's seed reads it and matches the record. A record left at the
   * later start understates the blackout by the whole hold, and its alert would push "no data for
   * N min (<the last held row> → …)", a start nothing measured. The id stays on the start the
   * record was first filed with (`alertStartMs`): the id is the push and digest dedupe key, so a
   * re-keyed id would push the same blackout again. Per-device records are always in the ≥ 6 h
   * duration tier (the sweep's own threshold), so the longer duration keeps the tier too.
   */
  function moveDeviceGapStart(g: TelemetryGap, toStartMs: number): void {
    if (!(toStartMs < g.startMs)) return;
    g.alertStartMs ??= g.startMs;
    g.startMs = toStartMs;
    g.durationMs = g.endMs - toStartMs;
  }

  /** v1.188.1 (dry run) — onMoved: the per-device record of `sn` whose start was one of the rows
   *  just moved (in (spanStartMs, movedToMs]) starts at the span's start instead. v1.188.1 (review
   *  3) — logged as the newest row kept in samples: it is not always the last fresh reading.
   *
   *  v1.188.1 (review 5) — and any OTHER record of the device that starts in [spanStartMs,
   *  movedToMs] is the same darkness (every row of the device after the span's start, up to the
   *  moved end, was a held restatement), inside this one's window, so it is merged into this one
   *  (dropped). The case is a record filed at the last fresh reading during a first silence, then a
   *  replay of that reading, then a second silence filed from the last replayed row, with no scan in
   *  between (scans off or failing, or an upgrade over such a pair): the scan joins the replay to
   *  the hold, and re-dated alone the second record took the first one's start, two alerts for one
   *  darkness and Device Telemetry Gaps 24h at 2. The record kept is the one re-dated, filed last
   *  (the moves run in time order, so an earlier one of the hold is re-dated first), and its id is
   *  kept (alertStartMs), so nothing is pushed again. */
  function redateDeviceGap(sn: string, spanStartMs: number, movedToMs: number): void {
    const g = telemetryGapsLog.find((x) => x.sn === sn && x.startMs > spanStartMs && x.startMs <= movedToMs);
    if (!g) return;
    const from = g.startMs;
    moveDeviceGapStart(g, spanStartMs);
    let merged = 0;
    for (let i = telemetryGapsLog.length - 1; i >= 0; i--) {
      const x = telemetryGapsLog[i];
      if (x !== g && x.sn === sn && x.startMs >= spanStartMs && x.startMs <= movedToMs) {
        telemetryGapsLog.splice(i, 1);
        merged++;
      }
    }
    persistTelemetryGaps();
    log(`recorder: device telemetry gap of ${sn} re-dated from ${new Date(from).toISOString()} to ${new Date(spanStartMs).toISOString()}, its newest row left in samples (the rows after it were held restatements, moved to held_samples) — ${Math.round(g.durationMs / 60_000)} min, the same record${merged > 0 ? `; ${merged} other record(s) of the device from that darkness merged into it` : ''}`);
  }

  /** v1.188.1 (review 5) — onMoved: has every write of `sn` this process made after `throughMs`
   *  (the last restated row the scan read) restated the held values, the last within a hole of it?
   *  `lastChangeBySn` catches a value that changed and changed back; the last write of each metric
   *  catches a first write in this process that did not carry its held value. */
  function restatedSince(sn: string, throughMs: number, values: ReadonlyMap<string, number>): boolean {
    if ((lastChangeBySn.get(sn) ?? Number.NEGATIVE_INFINITY) > throughMs) return false;
    if ((lastInsertBySn.get(sn) ?? Number.POSITIVE_INFINITY) - throughMs > HELD_RETURN_GAP_MS) return false;
    const prefix = `${sn}|`;
    for (const [k, w] of last) {
      if (w.ts > throughMs && k.startsWith(prefix) && values.get(k.slice(prefix.length)) !== w.value) return false;
    }
    return true;
  }

  /** v1.188.1 (review 2/4) — onRestored, and (review 5) the sweep when it finds a span restored by
   *  SQL: the rows of `sn` in (startMs, endMs] are back in samples, so the gap clock the move set
   *  back goes forward again, the device is no longer held from the span's start, and a gap record
   *  re-dated to it returns to the start it was filed with. */
  function restoredSpanBack(sn: string, startMs: number, endMs: number): void {
    const before = clockBeforeMove.get(sn);
    const replayed = heldReplayFrom.get(sn)?.startMs === startMs;
    if (before != null && before > startMs && (before <= endMs || replayed)) {
      if (lastInsertBySn.get(sn) === startMs) lastInsertBySn.set(sn, before);
      clockBeforeMove.delete(sn);
    } else if (lastInsertBySn.get(sn) === startMs && bootSeedBySn.get(sn) === startMs) {
      // v1.188.1 (review 6) — a clock no move of this process set back: the span was moved before a
      // restart, so the boot seeded the span's start (the newest row then left in samples), and the
      // device has not written since. The newest row now (what the next boot would seed) is the last
      // row moved back. Left at the span's start, the sweep filed the record from there once it was
      // 6 h old: "no data for 372 min (09:00 → 15:12)" for a Core whose restored rows ran to 12:00.
      const newest = newestRowOf(sn);
      if (newest > startMs) lastInsertBySn.set(sn, newest);
    }
    // v1.188.1 (review 6) — and the fleet clock, when this device's restored rows are newer than
    // the last fresh home write (pullFleetClockBack set it back while every home device was held).
    const clock = lastInsertBySn.get(sn) ?? 0;
    if (lastHomeInsertTs > 0 && clock > lastHomeInsertTs && !isBenchSpareSn(sn)) lastHomeInsertTs = clock;
    if (replayed) heldReplayFrom.delete(sn);
    undateDeviceGap(sn, startMs, endMs);
  }

  /** v1.188.1 (review 6) — the newest row of `sn` in samples, 0 when it has none: the boot seed's
   *  MAX(ts) per (sn, metric), one index SEARCH per series. */
  function newestRowOf(sn: string): number {
    let newest = 0;
    for (let m = (heldMetricFirst.get(sn) as HeldOne)?.v ?? null; m != null; m = (heldMetricNext.get(sn, m) as HeldOne)?.v ?? null) {
      const ts = Number((heldNewestOf.get(sn, m) as { v: number | bigint | null } | undefined)?.v ?? 0);
      if (ts > newest) newest = ts;
    }
    return newest;
  }

  /**
   * v1.188.1 (review 6) — onMoved held a device from a span's start: the fleet clock
   * (`lastHomeInsertTs`) goes back to the newest gap clock of any home device, not before this
   * process's first home write, when that is earlier. Every home write after it restated a reading
   * the scan has now found held (record() no longer counts such a write as a home insert). Held
   * rows that passed the gate (onMoved: a Core's replay the content-clock gate holds after its first
   * minutes, so as a rule rows written before v1.188.1) are such writes: with the panel
   * held behind its shadow latch, those writes kept the fleet clock current, no fleet silence was
   * ever seen, and at 6 h each device got a per-device warning saying that "other home devices
   * kept reporting" while none had a fresh reading. The fleet gap is then filed when a fresh home
   * reading comes, from that clock (the time no device could report is charged to none of them).
   */
  function pullFleetClockBack(): void {
    if (lastHomeInsertTs <= 0) return;
    let fleetClock = 0;
    for (const [x, ms] of lastInsertBySn) if (!SYNTHETIC_SNS.has(x) && !isBenchSpareSn(x) && ms > fleetClock) fleetClock = ms;
    if (fleetClock < lastHomeInsertTs) lastHomeInsertTs = Math.max(fleetClock, firstHomeInsertWallMs);
  }

  /** v1.188.1 (review 2) — onRestored: the per-device record of `sn` re-dated to the span's start
   *  goes back to the start it was filed with, a row in (spanStartMs, restoredToMs] that is back in
   *  samples. Its id never changed (alertStartMs keyed it), so nothing is pushed again. */
  function undateDeviceGap(sn: string, spanStartMs: number, restoredToMs: number): void {
    const g = telemetryGapsLog.find((x) => x.sn === sn && x.startMs === spanStartMs && x.alertStartMs != null && x.alertStartMs > spanStartMs && x.alertStartMs <= restoredToMs);
    if (!g) return;
    g.startMs = g.alertStartMs!;
    delete g.alertStartMs;
    g.durationMs = g.endMs - g.startMs;
    persistTelemetryGaps();
    log(`recorder: device telemetry gap of ${sn} returned to ${new Date(g.startMs).toISOString()}, the start it was filed with (its held span was restored to samples) — ${Math.round(g.durationMs / 60_000)} min, the same record`);
  }

  /** v1.188.1 (review 6) — the end of the restored span of `sn` that starts at `startMs`, or −∞. */
  const restoredEndFrom = (sn: string, startMs: number): number => heldStore.restoredSpanFrom(sn, startMs)?.endMs ?? Number.NEGATIVE_INFINITY;

  function recordTelemetryGap(startMs: number, endMs: number, opts?: { restartSpanning?: boolean; graceful?: boolean; sn?: string; held?: TelemetryGap['held']; unmeasured?: TelemetryGap['unmeasured'] }) {
    // v0.80.0 — an ONGOING blackout re-detects at EVERY boot with the same
    // startMs (no home sample landed in between), e.g. consecutive restarts
    // inside one multi-hour power outage. Extend the existing record in place
    // instead of appending an overlapping duplicate, so the sidecar counts one
    // outage exactly once (with its true, growing duration). In-process gaps
    // can't collide this way (lastHomeInsertTs advances past each one).
    const prior = opts?.sn
      // v1.150.0 — a per-device gap dedupes on (sn, startMs). Without this it
      // would share the fleet record's identity and a device blackout could
      // silently extend an unrelated restart-spanning gap.
      ? telemetryGapsLog.find((g) => g.sn === opts.sn && g.startMs === startMs)
        // v1.188.1 (dry run) — or on an OVERLAPPING record of that device that starts later: the
        // same blackout, filed from a later instant. Its start was a held row that has since been
        // moved, and this boot's seed reads the kept last fresh row, earlier. Matched only on the
        // exact start, the next restart filed a second record (a new id: one more pushed warning
        // per Core still dark, and system_device_gap_count_24h doubled). The record is extended
        // and its start moved to this one (moveDeviceGapStart), its id kept. A device that wrote
        // since that record starts its next gap after the record's end, so it never matches.
        ?? telemetryGapsLog.find((g) => g.sn === opts.sn && startMs < g.startMs && g.startMs <= endMs)
        // v1.188.1 (review 4) — or on a record of that device whose window holds this start: rows
        // after the record's start are in samples again (a restore), so the seed reads one of them,
        // and the device wrote nothing after the record's end (its next gap would start past it).
        //  - a re-dated record whose start it was FILED with is that row (review 2: a restore by SQL,
        //    which onRestored never sees): the record returns to it, its id unchanged (below);
        //  - a record filed at a moved span's start — no alertStartMs, nothing re-dated — keeps the
        //    start it was filed with (the warning's original time) and is extended. Matched only on
        //    the start a re-dated record was filed with (review 2's rule), the next boot after a
        //    restore of its span filed a second record with a new id: a second pushed warning for
        //    the same darkness, and system_device_gap_count_24h doubled.
        // v1.188.1 (review 6) — the window reaches to the end of a restored span that starts where
        // the record does (restoredEndFrom): the record of a replayed Core is filed 6 h into the
        // replay, while the replay is still being written, and the hourly scans move the replay on
        // past the record's end (its detection time). Restored, the replay's last row is the next
        // boot's seed, past that end, and the boot filed a second record with a new id.
        ?? telemetryGapsLog.find((g) => g.sn === opts.sn && g.startMs < startMs && (startMs <= g.endMs || startMs <= restoredEndFrom(opts.sn!, g.startMs)))
      : opts?.restartSpanning
        ? telemetryGapsLog.find((g) => g.restartSpanning === true && g.startMs === startMs)
        : undefined;
    const gap: TelemetryGap = prior ?? { startMs, endMs, durationMs: endMs - startMs, detectedAt: endMs };
    let movedFrom: number | null = null;
    let returnedFrom: number | null = null;
    /** v1.188.1 (review 4) — matched on a start inside the record's window: it keeps its own start. */
    let keptFrom: number | null = null;
    if (prior) {
      if (startMs < prior.startMs) movedFrom = prior.startMs;
      if (opts?.sn && startMs > prior.startMs && prior.alertStartMs !== startMs) keptFrom = startMs;
      if (prior.alertStartMs === startMs && startMs > prior.startMs) {
        returnedFrom = prior.startMs;
        prior.startMs = startMs;
        delete prior.alertStartMs;
      }
      prior.endMs = endMs;
      prior.durationMs = endMs - prior.startMs;
      prior.detectedAt = endMs;
      moveDeviceGapStart(prior, startMs);
    } else {
      if (opts?.restartSpanning) gap.restartSpanning = true;
      if (opts?.graceful) gap.graceful = true;
      if (opts?.sn) gap.sn = opts.sn;
      if (opts?.held && opts.held.length > 0) {
        gap.held = opts.held;
        if (opts.unmeasured && opts.unmeasured.length > 0) gap.unmeasured = opts.unmeasured;
      }
      telemetryGapsLog.push(gap);
    }
    persistTelemetryGaps();
    const mins = Math.round(gap.durationMs / 60_000);
    // v1.188.1 (review 4) — the record's own window (the seed's start can lie inside it).
    const range = `${new Date(gap.startMs).toISOString()} → ${new Date(gap.endMs).toISOString()}`;
    // Both variants share the "TELEMETRY GAP — no home-device samples for N min"
    // stem so log scanners bucket them together; only the tail distinguishes a
    // restart-spanning blackout (v0.80.0) from an in-process stall (v0.30.0).
    if (opts?.sn) {
      // v1.150.0 — a SINGLE device went dark while the rest of the fleet kept
      // writing. Named separately because the fleet stem would be a lie: home
      // samples were arriving the whole time, just not from this SN.
      const redated = movedFrom != null
        ? ` (the same record, re-dated from ${new Date(movedFrom).toISOString()} to its newest row left in samples)`
        : returnedFrom != null ? ` (the same record, returned from ${new Date(returnedFrom).toISOString()} to the start it was filed with: its held rows are back in samples)`
          : keptFrom != null ? ` (the same record: its newest row, ${new Date(keptFrom).toISOString()}, is a held row moved back to samples, and the record keeps the start it was filed with)` : '';
      log(`recorder: ⚠ DEVICE TELEMETRY GAP — ${opts.sn} wrote no samples for ${mins} min (${range}) while other home devices kept reporting${redated}; anything summed over the fleet in that window UNDER-COUNTS`);
    } else if (opts?.restartSpanning) {
      const cause = opts?.graceful ? 'a deliberate add-on stop/update' : 'host down or add-on stopped';
      log(`recorder: ⚠ TELEMETRY GAP — no home-device samples for ${mins} min (${range}) spanning a restart (${cause}); history in that window is unrecoverable`);
    } else {
      // v1.188.1 (dry run) — when the gate held every home device it read, say so; (review 3) and
      // name a device read fresh with nothing measurable.
      const why = gap.held == null ? '' : ` — the recorder kept evaluating the fleet but held ${gap.held.map((h) => `${h.sn} (${h.shadow ? 'cloud shadow' : h.replayed ? 'restating readings the held-sample scan moved' : 'no fresh content'})`).join(', ')}${gap.unmeasured == null ? '' : `, and ${gap.unmeasured.join(', ')} reported nothing measurable`}`;
      log(`recorder: ⚠ TELEMETRY GAP — no home-device samples for ${mins} min (${range})${why}; writes resumed`);
    }
  }

  // v0.80.0 — restart-spanning telemetry-gap detection (startup, OBSERVABILITY
  // ONLY). detectTelemetryGap only compares consecutive IN-PROCESS inserts, so a
  // blackout that spans a process restart is invisible by construction: the
  // process boots, lastHomeInsertTs re-seeds to 0, and the outage is never
  // accounted (a 68.9h log review found 3 host power losses, 88–193 min each —
  // ~6.4h / ~9.3% of history silently missing with ZERO "TELEMETRY GAP" lines).
  // At startup, compare the newest persisted sample against the boot clock and
  // record through the SAME recordTelemetryGap path (same sidecar, same log-line
  // stem) marked restartSpanning. Exclusions mirror the in-process detector's
  // semantics: the "weather" pseudo-SN is stamped with forecast-hour epochs (not
  // wall clock — a future-stamped row would mask a real outage) and spares are
  // excluded for the v0.30.0 reason (a bench unit must not mask a home-feed stall).
  // Fail-open: this is a diagnostic; it must never block startup.
  //
  // v1.154.0 — SEED THE PER-DEVICE CLOCKS, rewritten. v1.152.0's version had three
  // defects, all visible in its own boot output:
  //
  //  1. COST. `SELECT sn, MAX(ts) … GROUP BY sn` visits every entry of the composite
  //     index: 5,807 and 5,834 ms of blocked boot on the live Pi, emitted after the
  //     boot-phases line so the instrumentation never saw it. This is an exact
  //     skip-scan instead — step through distinct SNs, then each SN's distinct
  //     metrics, taking MAX(ts) per pair. Every statement is one index SEARCH, so the
  //     cost follows the number of (sn, metric) series, not the number of rows.
  //  2. MEMBERSHIP. It excluded benchSpareSns(), evaluated before index.ts had
  //     published the roster, so the stale SPARE_DPU_SNS literal decided — and it
  //     excluded Core 5, a wired home Core. Only SYNTHETIC SNs are skipped now; bench
  //     spares are seeded and filtered at sweep time by isBenchSpareSn, which by then
  //     reads the live roster.
  //  3. OUTAGES. A seeded clock is the device's last sample, so after any add-on
  //     outage over 6 h every device looked dark. See seededDeviceDarkMs.
  const tSetup = phase('setup');
  try {
    type One = { v: string | number | bigint | null } | undefined;
    const firstSn = db.prepare(SEED_SQL.firstSn);
    const nextSn = db.prepare(SEED_SQL.nextSn);
    const firstMetric = db.prepare(SEED_SQL.firstMetric);
    const nextMetric = db.prepare(SEED_SQL.nextMetric);
    const maxTsOf = db.prepare(SEED_SQL.maxTsOf);
    // A runaway guard only: far above any real device set, so a corrupt index
    // cannot turn the seed back into an unbounded boot stall.
    const SEED_MAX_SERIES = 50_000;
    let seeded = 0;
    let series = 0;
    for (let sn = (firstSn.get() as One)?.v as string | null; sn != null; sn = (nextSn.get(sn) as One)?.v as string | null) {
      if (SYNTHETIC_SNS.has(sn)) continue;            // off-cadence by design; never swept
      let lastTs = 0;
      for (let metric = (firstMetric.get(sn) as One)?.v as string | null; metric != null; metric = (nextMetric.get(sn, metric) as One)?.v as string | null) {
        if (++series > SEED_MAX_SERIES) throw new Error(`more than ${SEED_MAX_SERIES} (sn, metric) series`);
        const ts = Number((maxTsOf.get(sn, metric) as One)?.v ?? 0);
        if (ts > lastTs) lastTs = ts;
      }
      if (lastTs <= 0) continue;                      // a corrupt ts=0 row must not seed a decades-long gap
      lastInsertBySn.set(sn, lastTs);
      bootSeedBySn.set(sn, lastTs);
      seededNotYetWritten.add(sn);
      seeded++;
    }
    log(`recorder: seeded per-device gap clocks for ${seeded} SN(s) from persisted samples (${series} series)`);
  } catch (e: any) {
    // Never let seeding break boot — an unseeded sweep is the v1.150.0 behaviour,
    // which is degraded but not broken. Say so rather than failing silently.
    log(`recorder: per-device gap clock seeding FAILED (${e?.message ?? e}) — a blackout spanning this restart will not be detected`);
  }
  const tSeed = phase('seed');

  // v1.13.0 (review F10 + F22) — two fixes to the decision, both in classifyRestartGap:
  //  (1) use RESTART_GAP_FLOOR_MS (5 min), not GAP_THRESHOLD_MS (15 min) — an
  //      11-min deploy blackout and a restart-erased 16-min stall previously fell
  //      below 15 min and were NEVER ledgered, so every outage tile read zero.
  //  (2) clock skew (boot clock BEHIND the last sample, RTC-less Pi pre-NTP) used
  //      to yield a negative delta that was SILENTLY DROPPED. Now it DEFERS: seed
  //      lastHomeInsertTs to the pre-boot anchor so the first in-process insert
  //      (post-NTP) records it. In the `record` case lastHomeInsertTs stays 0, so
  //      the first insert starts fresh and cannot double-log the same gap.
  try {
    // v1.31.0 — FORECAST_SN joins the exclusion: the forecast-archive tick
    // writes wall-clock-stamped rows even while the device feeds are wedged
    // (the forecast is computable from the cached model + weather), so its
    // rows would pull MAX(ts) past the last real home sample and mask the
    // pre-crash stall this detector exists to ledger. Same invariant as
    // WEATHER_SN/spares: only HOME-FEED writers may anchor the gap.
    // v1.38.0 (WS2) — 'night_charge' joins the exclusion: the optional disposable
    // 30-day chart-overlay samples the night-charge feature may write ride a
    // synthetic SN and are wall-clock-stamped off-cadence, so (like WEATHER/
    // FORECAST) they must not pull MAX(ts) past the last real home sample and
    // mask a pre-crash telemetry stall this detector exists to ledger.
    // v1.121.0 — roster-aware bench set (the static literal is stale since 08-20).
    const restartGapExcludedSns = [WEATHER_SN, FORECAST_SN, NIGHT_CHARGE_SN, ...benchSpareSns()];
    const row = db.prepare(
      `SELECT MAX(ts) AS maxTs FROM samples WHERE sn NOT IN (${restartGapExcludedSns.map(() => '?').join(',')})`,
    ).get(...restartGapExcludedSns) as { maxTs: number | bigint | null } | undefined;
    const maxTs = row?.maxTs == null ? null : Number(row.maxTs);
    bootFleetAnchorMs = maxTs;
    // v1.188.1 (integration) — the dark window starts at the last evaluation that held the home
    // devices when that is later than the newest home row (heldEvalPath): up to it the recorder was
    // evaluating them, as v1.188.0's restated rows showed.
    const heldEvalTs = readHeldEvalMarker();
    const anchorTs = maxTs != null && heldEvalTs != null && heldEvalTs > maxTs ? heldEvalTs : maxTs;
    // v1.14.0 — a clean-shutdown marker means the preceding stop was deliberate
    // (deploy/update), not a power loss. v1.188.1 — one-sided: see cleanShutdownWasGraceful.
    const markerTs = readCleanShutdownMarker();
    const graceful = cleanShutdownWasGraceful(markerTs, anchorTs);
    const decision = classifyRestartGap(anchorTs, Date.now(), RESTART_GAP_FLOOR_MS);
    if (decision.kind === 'record') {
      recordTelemetryGap(decision.startMs, decision.endMs, { restartSpanning: true, graceful });
    } else if (decision.kind === 'defer') {
      restartGapAnchorMs = decision.anchorMs;
      pendingRestartGraceful = graceful;
      pendingRestartGap = true;
    }
  } catch (e: any) {
    // Diagnostic-only: swallow and continue startup (debug-gated breadcrumb).
    debug(`recorder: restart-spanning gap check skipped (${e?.message ?? e})`);
  }
  const tProbe = phase('restart-probe');

  // v0.50.0 — persist the per-key emit high-water across restarts. The micro-dip
  // clamp (v1.193.0: the publish guard, guardLifetimeEmit) keys on lifetimeEmitHighWater, an in-memory Map that
  // previously reset every process restart. With no baseline after a restart the
  // FIRST emit re-derives the live trapezoid a few Wh below what HA last recorded
  // pre-restart, so HA's total_increasing sensors logged "state is not strictly
  // increasing" (e.g. circuit_8_energy 269.538 → 269.53). This sidecar is the
  // emit high-water analogue of the persisted battery floor: it restores the
  // clamp's baseline so per-circuit (and all watt-integrated) lifetime sensors
  // never emit below HA's last value. It is ADVISORY — a missing/corrupt file
  // yields an empty map (exactly the pre-v0.50.0 behavior), so it can only help,
  // never regress, and must never block startup. It stores ONLY a flat
  // { [key]: Wh } of high-water values; no battery / floor / value semantics
  // change (the battery counters clamp off bmsChargeFloor/bmsDischargeFloor, NOT
  // this map). Mirrors the dirname(dbPath) sidecar pattern of the flag/gaps files.
  // v1.193.0 — the guard now also REBASES a drop over LIFETIME_HOLD_DIP_WH against this map, so an
  // empty map after a restart would let such a drop through: the file is written whole to a .tmp
  // and renamed over the old one, so a crash mid-write leaves the previous map, never a torn file.
  const emitHighWaterPath = resolve(dirname(dbPath), '.emit-highwater.json');
  const loadEmitHighWater = (): Map<string, number> => {
    try {
      const obj = JSON.parse(readFileSync(emitHighWaterPath, 'utf8'));
      const m = new Map<string, number>();
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        for (const [k, v] of Object.entries(obj)) {
          if (typeof v === 'number' && Number.isFinite(v)) m.set(k, v);
        }
      }
      return m;
    } catch {
      return new Map<string, number>(); // missing/corrupt → empty (pre-v0.50.0 behavior)
    }
  };
  /** v1.193.0 — what the file last held, per key. */
  let persistedHighWater: Map<string, number> | null = null;
  const persistEmitHighWater = () => {
    try {
      // v1.193.0 — a key whose basis shift is not committed yet (basisDirty: a failed write, a
      // battery shift waiting for the floors' transaction) keeps the value the file already holds.
      // Written ahead of it, a crash paired the new last value with the old shift: the next
      // process published a leftover the take-back had already counted.
      const next = new Map(lifetimeEmitHighWater);
      persistedHighWater ??= loadEmitHighWater();
      for (const key of basisDirty.keys()) {
        const prev = persistedHighWater.get(key);
        if (prev === undefined) next.delete(key);
        else next.set(key, prev);
      }
      const tmpPath = `${emitHighWaterPath}.tmp`;
      writeFileSync(tmpPath, JSON.stringify(Object.fromEntries(next)), { mode: 0o644 });
      renameSync(tmpPath, emitHighWaterPath);
      persistedHighWater = next;
    } catch (e: any) {
      log(`recorder: failed to persist emit high-water (${e?.message ?? e})`);
    }
  };

  /**
   * v1.188.1 (dry run) — what explains a fleet silence. Before the gate a held projection was
   * restated every 5 min, so a fleet gap meant no change event reached the recorder at all; the
   * in-process alert named that an MQTT/broker stall. With the gate, a silence in which the
   * recorder kept evaluating the fleet and found every home device held (the panel shadowed or
   * stale while no Core has a projection, say) files the same 15-min gap, and the alert says what
   * was measured instead (alerts.ts outageAlerts).
   *
   * v1.188.1 (review 2) — `silenceHeld` is the home devices the gate held in the evaluations since
   * the last one with a RECORDABLE home reading (written, or skipped by the dedupe, which happens
   * only within one 5-min heartbeat of the last home write), `shadow` once any of them was the
   * panel's cloud shadow. `silenceEvalAtMs` is the last evaluation and `silenceEvalGapMs` the
   * longest interval between two since then. It explains a gap only when the evaluations went on
   * through it, none more than SILENCE_EVAL_MAX_GAP_MS apart and the last that close to its end
   * (silenceHeldList). Filled from every evaluation that WROTE no home row, a panel reading the
   * dedupe skipped added every held Core, and a true stall minutes later, with no evaluation at
   * all, was then filed as "held readings".
   *
   * v1.188.1 (review 3) — `silenceUnmeasured` is the home devices those evaluations read with fresh
   * content and nothing measurable (an SHP2 body with no channel and no grid reading: the v1.175.0
   * "panel that reported nothing"). They were read and not held, so the alert names them instead
   * of saying that every home device it read was held (silenceUnmeasuredList). A device held at
   * any point of the silence is named as held only.
   */
  const SILENCE_EVAL_MAX_GAP_MS = RECORD_FRESH_MS;
  const silenceHeld = new Map<string, boolean>();
  const silenceUnmeasured = new Set<string>();
  /** v1.188.1 (review 6) — the home devices those evaluations read and found held from a moved
   *  span's start (heldReplayFrom): written, restating what the scan had moved. */
  const silenceReplayed = new Set<string>();
  let silenceEvalAtMs = Date.now();
  let silenceEvalGapMs = 0;
  const resetSilence = (atMs: number) => {
    silenceHeld.clear();
    silenceUnmeasured.clear();
    silenceReplayed.clear();
    silenceEvalAtMs = atMs;
    silenceEvalGapMs = 0;
  };
  const bySn = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  /** What the gate held through a silence that ends now, or undefined when that does not explain it.
   *  v1.188.1 (review 6) — with the devices held from a moved span's start (`replayed`), named so only
   *  when the gate never held them in the silence. */
  const silenceHeldList = (nowMs: number): TelemetryGap['held'] => {
    if (silenceHeld.size + silenceReplayed.size === 0 || Math.max(silenceEvalGapMs, nowMs - silenceEvalAtMs) > SILENCE_EVAL_MAX_GAP_MS) return undefined;
    const out: NonNullable<TelemetryGap['held']> = [...silenceHeld].map(([sn, shadow]) => ({ sn, shadow }));
    for (const sn of silenceReplayed) if (!silenceHeld.has(sn)) out.push({ sn, shadow: false, replayed: true });
    return out.sort((a, b) => bySn(a.sn, b.sn));
  };
  /** v1.188.1 (review 3) — the home devices read fresh with nothing measurable and never held in
   *  the silence (recorded only beside silenceHeldList). */
  const silenceUnmeasuredList = (): string[] => [...silenceUnmeasured].filter((sn) => !silenceHeld.has(sn) && !silenceReplayed.has(sn)).sort(bySn);

  function record(samples: MetricSample[]): void {
    if (samples.length === 0) return;
    const now = Date.now();
    const tx = db.prepare('BEGIN');
    tx.run();
    let written = 0;
    let sawHomeInsert = false;
    try {
      for (const s of samples) {
        if (typeof s.value !== 'number' || !Number.isFinite(s.value)) continue;
        if (!shouldRecord(s.sn, s.metric, s.value, now)) continue;
        insert.run(now, s.sn, s.metric, s.value);
        const prevWrite = last.get(`${s.sn}|${s.metric}`);
        last.set(`${s.sn}|${s.metric}`, { ts: now, value: s.value });
        written++;
        // v1.188.1 (review 6) — a seeded device's first write while the sweep waits for the first
        // scan (below): judged once the scan has finished, from the clock this write ends.
        if (seededNotYetWritten.has(s.sn) && heldScanScheduled && !heldStore.isReady() && !isBenchSpareSn(s.sn)) {
          const clockMs = lastInsertBySn.get(s.sn);
          if (clockMs != null) returnedDuringScan.set(s.sn, { clockMs, atMs: now, mono: performance.now() });
        }
        seededNotYetWritten.delete(s.sn); // v1.154.0 — its clock is in-process now, not seeded
        // v1.188.1 (review 4) — a device held from a moved span's start (heldReplayFrom) whose write
        // restates its metric's previous value within a hole of it is the same hold: its clock stays
        // at that start and its record open. (Exactly the scanner's rule: a row equal to its metric's
        // previous row is a restatement, and a gap of up to HELD_RETURN_GAP_MS inside a hold is a hole.)
        // v1.188.1 (review 5) — a metric not written yet in this process is compared with its held
        // value and the stretch's last restated row (heldReplayFrom).
        const hold = heldReplayFrom.get(s.sn);
        const prevRow = prevWrite ?? (hold == null ? undefined : { ts: hold.throughMs, value: hold.values.get(s.metric) });
        if (hold != null && prevRow != null && prevRow.value === s.value && now - prevRow.ts <= HELD_RETURN_GAP_MS) {
          clockBeforeMove.set(s.sn, now);
          continue;
        }
        // v1.188.1 (review 6) — only a write that is not a held restatement is a home insert for
        // the fleet clock and the sweeps below (pullFleetClockBack).
        if (!isBenchSpareSn(s.sn)) sawHomeInsert = true;
        heldReplayFrom.delete(s.sn);
        if (prevWrite != null && prevWrite.value !== s.value) lastChangeBySn.set(s.sn, now);
        // v1.150.0 — per-SN clock for the staleness sweep above. Stamped for
        // every SN including synthetics; the sweep filters what it reports.
        lastInsertBySn.set(s.sn, now);
        perDeviceGapOpen.delete(s.sn);   // it is writing again — re-arm
      }
      db.prepare('COMMIT').run();
    } catch (e) {
      db.prepare('ROLLBACK').run();
      throw e;
    }
    // v1.150.0 — PER-DEVICE staleness sweep, before the fleet heartbeat below.
    //
    // The fleet detector cannot see a single-core blackout: it resets on any
    // surviving home write. So sweep every home SN we have ever seen and record
    // a per-device gap for any that has been silent past the threshold, whether
    // or not IT wrote in this batch. A dark core writes nothing, so an
    // insert-triggered check on its OWN inserts would never fire — the sweep has
    // to be driven by SOMEONE ELSE'S write, which is exactly what makes the
    // fleet clock useless here and this loop necessary.
    if (sawHomeInsert) {
      if (firstHomeInsertMono < 0) firstHomeInsertMono = performance.now();
      if (firstHomeInsertWallMs === 0) firstHomeInsertWallMs = now;
      // v1.154.0 review — the windows in which NO home device could report.
      const fleetDark: Array<{ startMs: number; endMs: number }> = telemetryGapsLog.filter((g) => g.sn == null);
      // v1.188.1 (review) — and the fleet silence THIS batch ends: the block below files it only
      // after the sweep, and every device not yet back in this poll would be charged with it.
      // (While a deferred restart gap is armed the in-process detector is suspended, as below.)
      if (!pendingRestartGap && detectTelemetryGap(lastHomeInsertTs, now, GAP_THRESHOLD_MS)) {
        fleetDark.push({ startMs: lastHomeInsertTs, endMs: now });
      }
      // v1.188.1 (review 6) — the seeded devices that wrote while this sweep waited for the first
      // scan, judged now as at their first write (seededDeviceDarkMs at that instant), once each. A
      // record filed here ends at that write: the device is back, so the sweep does not hold it open.
      if (returnedDuringScan.size > 0 && (!heldScanScheduled || heldStore.isReady())) {
        for (const [sn, back] of returnedDuringScan) {
          if (perDeviceGapOpen.has(sn) || heldReplayFrom.has(sn)) continue; // filed, or held again: the sweep below has it
          const darkMs = seededDeviceDarkMs(back.clockMs, bootFleetAnchorMs, back.mono - firstHomeInsertMono, fleetDark);
          if (darkMs > PER_DEVICE_GAP_THRESHOLD_MS) recordTelemetryGap(back.clockMs, Math.max(back.atMs, back.clockMs + darkMs), { sn });
        }
        returnedDuringScan.clear();
      }
      for (const [sn, lastMs] of lastInsertBySn) {
        if (isBenchSpareSn(sn)) continue;            // a bench spare is dark BY DESIGN
        if (perDeviceGapOpen.has(sn)) continue;      // already recorded; do not re-report every batch
        // v1.154.0 — a device still on its SEEDED clock is not charged with the
        // add-on's own downtime. v1.188.1 (review) — one that has written since boot is not
        // charged with a fleet-wide silence either (inProcessDeviceDarkMs).
        const darkMs = seededNotYetWritten.has(sn)
          ? seededDeviceDarkMs(lastMs, bootFleetAnchorMs, performance.now() - firstHomeInsertMono, fleetDark)
          : inProcessDeviceDarkMs(lastMs, now, fleetDark);
        if (darkMs > PER_DEVICE_GAP_THRESHOLD_MS) {
          // v1.188.1 (review 5) — not from a SEEDED clock before the first held-sample scan has
          // finished: the seed is the device's newest row, a held row on the upgrade boot, and the
          // scan sets it back to the span's start (onMoved). Filed or extended before it, the
          // warning was dispatched a minute after the boot with that row's start and a duration short
          // by the whole hold, and the re-date kept the alert id, so the corrected figures were
          // never pushed (nor the digest's queued title).
          if (seededNotYetWritten.has(sn) && heldScanScheduled && !heldStore.isReady()) continue;
          // v1.188.1 (review 5) — a device held from a moved span's start whose span has since been
          // restored by SQL (architecture 4.4) while this process ran: onRestored never ran, so it
          // was still held, and a Core that went on restating the restored readings, every row in
          // samples, was filed 6 h after the span's start and pushed as dark.
          // v1.188.1 (review 6) — any clock at a restored span's start, whichever process moved the
          // span: a boot after the move seeds that start (the newest row then left in samples), with
          // no hold and no clock to give back, and the SQL never reaches onRestored. restoredSpanBack
          // moves the clock to the newest row back in samples, and the device is judged again from
          // there; a clock it cannot move (nothing back in samples) is filed from where it is.
          const restored = heldStore.restoredSpanFrom(sn, lastMs);
          if (restored != null) {
            restoredSpanBack(sn, restored.startMs, restored.endMs);
            if ((lastInsertBySn.get(sn) ?? lastMs) > lastMs) continue;
          }
          // endMs is clamped so a boot clock still BEHIND the seed (RTC-less Pi before
          // NTP — the restart probe's `defer` case) cannot write a gap ending before it starts.
          recordTelemetryGap(lastMs, Math.max(now, lastMs + darkMs), { sn });
          perDeviceGapOpen.add(sn);
        }
      }
    }

    // v0.30.0 — fleet telemetry-gap heartbeat. A home-device write just landed;
    // if the previous home write was long ago, telemetry was silent in between.
    if (sawHomeInsert) {
      // v1.154.0 re-review — the POST-BOOT silence. `lastHomeInsertTs` starts at 0 and
      // detectTelemetryGap ignores a zero anchor, so a boot that waited hours for its
      // first home write (DNS or cloud down after a power cut) ledgered nothing — and
      // the NEXT boot's outage guard charged that window to any device still on its
      // seeded clock. Measured on the monotonic clock and anchored to now, so an NTP
      // step during the wait can neither lengthen it nor misplace its end.
      //
      // Decided BEFORE either branch writes lastHomeInsertTs, and applied on BOTH. On the
      // defer (clock-behind) path, past 15 min of uptime the deferred restart gap can no
      // longer be held (its settle budget is 10 min), and the record it writes ends at
      // (now − uptime) — exactly where this window begins.
      const sinceBootMs = performance.now() - bootMonoMs;
      const postBootSilence = lastHomeInsertTs === 0 && sinceBootMs > GAP_THRESHOLD_MS;
      if (pendingRestartGap) {
        // v1.14.0 (review of F10b's defer) — the v1.13.0 resolution fired on the
        // first insert whose wall clock crossed the anchor, but a skewed clock
        // DRIFTS past the anchor within seconds (long before NTP steps), so the
        // gap measured ~0 and the blackout was silently discarded. Resolve via
        // monotonic uptime instead (resolveDeferredRestartGap): (wall − monotonic
        // elapsed) is the boot instant in the CURRENT clock, so the true pre-boot
        // dark time appears exactly when NTP steps, whenever that is. While armed
        // the ≥15-min in-process detector is suspended — an NTP step mid-stream
        // would otherwise read as a false "MQTT stall" even though samples were
        // flowing on the skewed clock; the defer resolution accounts the dark.
        const res = resolveDeferredRestartGap({
          anchorMs: restartGapAnchorMs,
          nowWallMs: now,
          monoElapsedMs: performance.now() - bootMonoMs,
          floorMs: RESTART_GAP_FLOOR_MS,
          settleMs: RESTART_GAP_SETTLE_MS,
        });
        if (res.action === 'record') {
          recordTelemetryGap(res.startMs, res.endMs, { restartSpanning: true, graceful: pendingRestartGraceful });
          pendingRestartGap = false;
        } else if (res.action === 'disarm') {
          pendingRestartGap = false; // clock never stepped materially — no material dark time
        }
        lastHomeInsertTs = now;
      } else {
        if (detectTelemetryGap(lastHomeInsertTs, now, GAP_THRESHOLD_MS)) {
          recordTelemetryGap(lastHomeInsertTs, now, { held: silenceHeldList(now), unmeasured: silenceUnmeasuredList() });
        }
        lastHomeInsertTs = now;
      }
      if (postBootSilence) recordTelemetryGap(now - Math.round(sinceBootMs), now, { held: silenceHeldList(now), unmeasured: silenceUnmeasuredList() });
    }
    // v0.9.74 — silence per-tick chatter. The previous "wrote N samples"
    // line fired every 10 s under normal load (~44 lines/min, ~88 % of
    // log volume). Aggregate to a once-per-minute heartbeat that
    // surfaces total + peak burst, and only when there's activity.
    recordedSamplesSinceTick += written;
    recordedSamplesPeak = Math.max(recordedSamplesPeak, written);
    const tickNowMs = Date.now();
    if (tickNowMs - lastSampleLogAt >= 60_000) {
      // v0.76.0 — this once-per-minute heartbeat carries no signal in steady
      // state. v1.143.0 demoted it to the DEBUG channel to cut volume.
      //
      // v1.150.0 — THE DEMOTION BOUGHT NOTHING, MEASURED. `LOG_LEVEL=debug` is
      // standing on this deployment and pino writes every level to stdout, which
      // the ring captures: 1,274 of these lines sit in the live ring at
      // `"level":20` right now. The line was 3,084 of 5,965 ring lines (51.8%)
      // and 426 KB of 938 KB (45.7%) — and with v1.148.0's poll-summary fix live,
      // it became 67.0% of what remains, the single largest source on the box.
      //
      // The cost is the incident window itself: the default 100-line log view
      // spans a median of 46.3 minutes with this line, and 81.0 minutes without.
      // It was consuming roughly half the operator's visible history.
      //
      // Level is not emission. The fix is the shape v1.148.0 already proved on
      // the poll line: accumulate, and emit ONE distribution per N windows.
      recordedSamplesWindows++;
      recordedSamplesTotal += recordedSamplesSinceTick;
      recordedSamplesWindowPeak = Math.max(recordedSamplesWindowPeak, recordedSamplesPeak);
      if (recordedSamplesSinceTick > 0) recordedSamplesActiveWindows++;
      if (recordedSamplesWindows >= SAMPLE_SUMMARY_EVERY) {
        const mins = recordedSamplesWindows;
        debug(
          `recorder: ${recordedSamplesTotal} samples over ${mins} min`
          + ` (mean ${Math.round(recordedSamplesTotal / mins)}/min, peak burst ${recordedSamplesWindowPeak},`
          + ` ${recordedSamplesActiveWindows}/${mins} min with activity)`,
        );
        recordedSamplesWindows = 0;
        recordedSamplesTotal = 0;
        recordedSamplesWindowPeak = 0;
        recordedSamplesActiveWindows = 0;
      }
      recordedSamplesSinceTick = 0;
      recordedSamplesPeak = 0;
      lastSampleLogAt = tickNowMs;
    }
  }
  /** v1.150.0 — one summary per 30 one-minute windows: ~2/h instead of ~59.4/h,
   *  a 30x cut on the largest single log source. 30 min is well inside the ring's
   *  ~52 h reach, so the distribution is still fine-grained enough to locate a
   *  recording stall, while an ACTUAL stall keeps its own separate line (the
   *  `activeWindows` term below reports quiet minutes explicitly, so a total of 0
   *  is distinguishable from the summary not having been emitted). */
  const SAMPLE_SUMMARY_EVERY = 30;
  let recordedSamplesWindows = 0;
  let recordedSamplesTotal = 0;
  let recordedSamplesWindowPeak = 0;
  let recordedSamplesActiveWindows = 0;
  // v0.9.74 — sample-write log throttling state. See recordSamples() above.
  let recordedSamplesSinceTick = 0;
  let recordedSamplesPeak = 0;
  let lastSampleLogAt = Date.now();

  /** v1.208.0 — the pool-out series failed to form once already (extract says it once). */
  let poolSeriesFailureSaid = false;
  function extract(
    snap: FleetSnapshot,
    nowMs: number = Date.now(),
    held?: Map<string, { sinceMs: number | null; shadow: boolean }>,
  ): MetricSample[] {
    const out: MetricSample[] = [];
    for (const d of Object.values(snap.devices)) {
      const p = d.projection;
      if (!p) continue;
      // v1.188.1 — THE FRESHNESS GATE. setDeviceList carries a device's projection across every
      // /device/list poll (the alarms read it), and quota is fetched only for a device listed
      // online, so a Core the cloud lists offline keeps its last reading in memory. Every later
      // change event reached this loop and the 5-min heartbeat re-wrote that reading at `now`:
      // after the 2026-10-14 outage, ~1,300 rows per Core per hour with nothing changing. A
      // projection is written only while its content is fresh (projectionRecordable); a held
      // device leaves a gap, which every consumer of samples already handles.
      if (!projectionRecordable(d, nowMs)) {
        held?.set(d.sn, { sinceMs: heldSinceMs(d), shadow: d.contentStaleSinceMs != null });
        continue;
      }
      const push = (metric: string, v: number | null | undefined) => {
        if (v == null || !Number.isFinite(v)) return;
        out.push({ sn: d.sn, metric, value: v });
      };
      if (p.kind === 'dpu') {
        const dpu = p as DpuProjection;
        push('soc', dpu.soc);
        push('pv_total', dpu.pvTotalWatts);
        push('pv_high', dpu.pvHighWatts);
        push('pv_low', dpu.pvLowWatts);
        push('pv_high_v', dpu.pvHighVolts);
        push('pv_high_a', dpu.pvHighAmps);
        push('pv_low_v', dpu.pvLowVolts);
        push('pv_low_a', dpu.pvLowAmps);
        push('ac_in', dpu.acInWatts);
        push('ac_out', dpu.acOutWatts);
        push('total_in', dpu.totalInWatts);
        push('total_out', dpu.totalOutWatts);
        push('bat_vol', dpu.batVol);
        push('bat_amp', dpu.batAmp);
        // v1.187.3 — EcoFlow's EMS parallel band, beside the bat_vol it is compared with (the
        // ems-volt notice). It had no series on any release, so an episode could only be rebuilt
        // from the ledger's detail text at its edges, never checked against batVol in between.
        // In mV as projected (the pack-cell idiom), so a band move is recorded when it happens
        // rather than at the 5-minute heartbeat. Both come from the ~5-minute backend block:
        // about one row per Core per report.
        push('ems_para_vol_min_mv', dpu.emsParaVolMinMv);
        push('ems_para_vol_max_mv', dpu.emsParaVolMaxMv);
        push('mppt_hv_temp', dpu.mpptHvTemp);
        push('mppt_lv_temp', dpu.mpptLvTemp);
        // v0.9.78 — record the configured charge ceiling so the
        // curtailment engine can judge each historical hour against the
        // ceiling that was actually in effect (Storm Guard raises it to
        // 100; normal mode sits lower). Slow-changing setting, but the
        // recorder's change-detection only writes when it moves, so this
        // costs ~nothing in steady state.
        push('chg_max_soc', dpu.chgMaxSoc);
        for (const pk of dpu.packs) {
          push(`pack${pk.num}_soc`, pk.soc);
          push(`pack${pk.num}_temp`, pk.temp);
          push(`pack${pk.num}_in`, pk.inputWatts);
          push(`pack${pk.num}_out`, pk.outputWatts);
          push(`pack${pk.num}_cell_max`, pk.maxCellTemp);
          push(`pack${pk.num}_cell_min`, pk.minCellTemp);
          push(`pack${pk.num}_mos_max`, pk.maxMosTemp);
          push(`pack${pk.num}_board`, pk.hwBoardTemp);
          push(`pack${pk.num}_vol_diff_mv`, pk.maxVolDiffMv);
          push(`pack${pk.num}_vol_max_mv`, pk.maxCellVoltageMv);
          push(`pack${pk.num}_vol_min_mv`, pk.minCellVoltageMv);
          push(`pack${pk.num}_balancing`, pk.balanceState != null && pk.balanceState !== 0 ? 1 : 0);
          // Battery health — slow-changing, but worth long-term trending
          push(`pack${pk.num}_soh`, pk.actSoh ?? pk.soh);
          push(`pack${pk.num}_cycles`, pk.cycles);
          push(`pack${pk.num}_full_cap_mah`, pk.fullCapMah);
          push(`pack${pk.num}_remain_cap_mah`, pk.remainCapMah);
          push(`pack${pk.num}_lifetime_chg_mah`, pk.accuChgMah);
          push(`pack${pk.num}_lifetime_dsg_mah`, pk.accuDsgMah);
        }
      } else if (p.kind === 'shp2') {
        const shp = p as Shp2Projection;
        push('backup_pct', shp.backupBatPercent);
        // v1.117.0 — the reserve SETPOINT had no time series at all, despite
        // being the one value the owner sets (10 -> 20 on 08-28) and the engine
        // rewrites twice nightly (owner floor -> 50 -> owner floor). A bad
        // revert or an external change could only ever be confirmed from log
        // lines, never from history — the 08-30 audit could not verify from
        // data that the floor held at 20 overnight. One row per rollup.
        push('backup_reserve', shp.backupReserveSoc);
        push('backup_remain_min', shp.backupDischargeTimeMin);
        push('backup_charge_min', shp.backupChargeTimeMin);
        // v1.175.0 — NULL when no channel reported, so no row is written. The
        // projection always carries twelve channel entries with `watts: null` for any the
        // payload omitted; starting this sum at 0 turned a panel that reported nothing
        // into a recorded "house drew 0 W" sample. That row is indistinguishable from a
        // real zero to every consumer of the series: the Today tiles' PANEL LOAD
        // integral, the night-charge load model and its band calibration, and the grid
        // KPI coverage gate that compares grid_home_w coverage against panel_load's.
        let panelLoad: number | null = null;
        for (const c of shp.circuits) {
          if (c.watts == null) continue;
          panelLoad = (panelLoad ?? 0) + c.watts;
          push(`ch${c.ch}_w`, c.watts);
        }
        push('panel_load', panelLoad);
        // v0.34.0 — total grid power into the home at the SHP2 main. Distinct from
        // DPU ac_in (grid charging the DPUs): this captures grid that serves home
        // loads DIRECTLY through the panel, the term the self-consumption/carbon
        // energy balance was missing.
        push('grid_home_w', shp.gridWatt);
        // Paired (split-phase 240V) load totals — the canonical wattage for each "circuit"
        for (const pc of shp.pairedCircuits) {
          if (pc.watts != null) push(`pair${pc.primaryCh}_w`, pc.watts);
        }
        for (const s of shp.sources) {
          push(`src${s.slot}_pct`, s.batteryPercentage);
          push(`src${s.slot}_temp`, s.emsBatTemp);
          // v1.188.1 — the panel's per-source PV and input fields, for the energy bridge
          // (energyBridge.ts) and for checking them against the Cores' own pv_total once those
          // report: `_pv_w` is the figure the bridge integrates (slotPvWatts), the rest raw.
          push(`src${s.slot}_pv_w`, slotPvWatts(s));
          push(`src${s.slot}_pv_hv_w`, s.pvHighWatts);
          push(`src${s.slot}_pv_lv_w`, s.pvLowWatts);
          push(`src${s.slot}_in_w`, s.inputWatts);
        }
        for (let i = 0; i < shp.sourceWatts.length; i++) {
          push(`src${i + 1}_w`, shp.sourceWatts[i]);
        }
        // v1.208.0 — the pool's capacity, each slot's capacity, flags, error code and control state, the panel's error
        // lists and flags, and the pool-out tracker's verdicts (poolOutRecord.ts poolRecordMetrics lists them). None was
        // recorded on 2026-11-14, when a Core left the pool: the capacity step and every flag of that hour are lost. Read
        // from the store's side map (the reader's view of the newest REST body), under the same gate, cadence and
        // retention as every row here: nothing during a stale shadow.
        // A stand-in store with no side map (this module's own unit tests build one from an EventEmitter) has no pool series.
        const pool = typeof store.poolRecord === 'function' ? store.poolRecord(d.sn) : null;
        // CONTAINED: a failure to form these series must not cost this evaluation's rows for the whole fleet.
        try {
          if (pool) for (const [metric, value] of poolRecordMetrics({ servedFullWh: shp.backupFullCapWh, ...pool })) push(metric, value);
        } catch (e: any) {
          if (!poolSeriesFailureSaid) {
            poolSeriesFailureSaid = true;
            log(`recorder: the pool-out series could not be formed (${e?.message ?? e}) — every other series is written as usual; said once`);
          }
        }
      } else {
        const g = p as GenericProjection;
        push('soc', g.soc);
        push('in_watts', g.inWatts);
        push('out_watts', g.outWatts);
        push('pv_watts', g.pvWatts);
        push('ac_in', g.acInWatts);
        push('ac_out', g.acOutWatts);
        push('temp', g.temp);
      }
    }
    return out;
  }

  /** v1.188.1 — one evaluation of the fleet: write what is fresh, log what is held. */
  function recordSnapshot(snap: FleetSnapshot): void {
    const nowMs = Date.now();
    const held = new Map<string, { sinceMs: number | null; shadow: boolean }>();
    const samples = extract(snap, nowMs, held);
    // v1.188.1 — each panel this evaluation read, held or fresh, for the lifetime counters' bridge
    // across a held panel's row gap (heldGaps, energyPoints).
    for (const d of Object.values(snap.devices)) {
      if (d.projection?.kind === 'shp2') heldGaps.note(d.sn, held.has(d.sn), nowMs);
    }
    record(samples);
    // v1.188.1 (dry run; review 2) — what explains a silence, if one is under way (silenceHeld). A
    // recordable home reading, written or not, means the gate held nothing that explains one yet.
    // v1.188.1 (review 6) — nor does the reading of a device held from a moved span's start
    // (heldReplayFrom, as record() left it): it restated what the scan found held.
    if (samples.some((x) => !isBenchSpareSn(x.sn) && !heldReplayFrom.has(x.sn))) {
      resetSilence(nowMs);
    } else {
      silenceEvalGapMs = Math.max(silenceEvalGapMs, nowMs - silenceEvalAtMs);
      silenceEvalAtMs = nowMs;
      let heldHome = false;
      for (const [sn, h] of held) {
        if (SYNTHETIC_SNS.has(sn) || isBenchSpareSn(sn)) continue;
        silenceHeld.set(sn, (silenceHeld.get(sn) ?? false) || h.shadow);
        heldHome = true;
      }
      // v1.188.1 (integration) — for the restart probe (heldEvalPath).
      if (heldHome && nowMs - heldEvalWrittenAtMs >= HELD_GATE_PERSIST_EVERY_MS) {
        try {
          writeFileSync(heldEvalPath, String(nowMs), { mode: 0o644 });
          heldEvalWrittenAtMs = nowMs;
        } catch { /* advisory: the probe falls back to the newest home row */ }
      }
      // v1.188.1 (review 6) — every home sample here restated a hold (the test above).
      for (const x of samples) if (!isBenchSpareSn(x.sn)) silenceReplayed.add(x.sn);
      // v1.188.1 (review 3) — read and not held, with nothing to write: fresh content, nothing
      // measurable (no home sample came from this evaluation at all; review 6: or only a held
      // restatement, and silenceUnmeasuredList names such a device as held only).
      for (const d of Object.values(snap.devices)) {
        if (!d.projection || held.has(d.sn) || SYNTHETIC_SNS.has(d.sn) || isBenchSpareSn(d.sn)) continue;
        silenceUnmeasured.add(d.sn);
      }
    }
    try {
      heldStore.noteGate(held, nowMs);
    } catch (e: any) {
      log(`recorder: held-span log failed (${e?.message ?? e})`);
    }
  }

  // Subscribe to store changes, but coalesce: bursts of MQTT messages → one extract per tick.
  let pending = false;
  store.on('change', () => {
    if (pending) return;
    pending = true;
    setImmediate(() => {
      pending = false;
      try {
        recordSnapshot(store.get());
      } catch (e: any) {
        log(`recorder: record failed ${e?.message ?? e}`);
      }
    });
  });

  // v1.188.1 — the scan for held rows already written: first a minute after boot (the device
  // roster is published by then, so bench spares are recognised), then hourly. One step per timer
  // tick (heldSamples.ts scanInSteps), so the alarm loop is never held for long.
  const heldScanFirst = heldScanScheduled ? setTimeout(() => heldStore.scanInSteps(), 60_000) : null;
  heldScanFirst?.unref();
  const heldScanTimer = heldScanScheduled ? setInterval(() => heldStore.scanInSteps(), HELD_SCAN_EVERY_MS) : null;
  heldScanTimer?.unref();

  // Retention sweep every hour: drop samples older than the configured
  // retention (v1.51.0 — RECORDER_RETENTION_DAYS, default 30). The durable
  // night-charge ledger/calibration and lifetime tables are never touched by
  // this prune regardless of the setting.
  const prune = db.prepare(`DELETE FROM samples WHERE ts < ?`);
  const bridgeLedgerPruneStmt = db.prepare(`DELETE FROM bridge_ledger WHERE until_ts < ?`); // v1.190.2
  const retentionDays = config.retentionDays;
  log(`recorder: samples retention ${retentionDays} days`);
  const RETAIN_MS = retentionDays * 24 * 60 * 60 * 1000;
  setInterval(() => {
    try {
      const cutoff = Date.now() - RETAIN_MS;
      const res = prune.run(cutoff);
      if (res.changes && Number(res.changes) > 0) log(`recorder: pruned ${res.changes} old samples`);
      // v1.188.1 — held rows age off with the samples they were part of.
      const h = heldStore.prune(Date.now());
      if (h.rows > 0) log(`recorder: pruned ${h.rows} old held samples`);
      // v1.190.2 — and the energy bridge's windows with the samples they were integrated from.
      bridgeLedgerPruneStmt.run(cutoff);
    } catch (e: any) {
      log(`recorder: prune failed ${e?.message ?? e}`);
    }
  }, 60 * 60 * 1000).unref();

  const queryStmt = db.prepare(
    `SELECT ts, value FROM samples WHERE sn = ? AND metric = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC`,
  );
  /**
   * v1.188.1 — one series as the LIFETIME ENERGY counters read it: the rows of `samples` in
   * [fromMs, toMs], with a held panel's reading restated every 5 min across each row gap of at most
   * HELD_ENERGY_BRIDGE_MAX_MS that the gate explains (heldSamples.ts createHeldGapLog): the rows
   * v1.188.0 wrote at its heartbeat, which the freshness gate no longer writes. Never written to
   * samples: every other consumer still sees the gap. Read by the watt counters (rollupLifetime,
   * getLifetimeTotals) and the energy bridge. A series with no held evaluation near the range reads
   * exactly the rows.
   */
  const energyPoints = (sn: string, metric: string, fromMs: number, toMs: number): Array<{ ts: number; value: number }> => {
    if (!heldGaps.heldWithin(sn, fromMs - HELD_ENERGY_BRIDGE_MAX_MS, toMs)) {
      return queryStmt.all(sn, metric, fromMs, toMs) as Array<{ ts: number; value: number }>;
    }
    const rows = queryStmt.all(sn, metric, fromMs - HELD_ENERGY_BRIDGE_MAX_MS, toMs) as Array<{ ts: number; value: number }>;
    return heldGaps.restate(sn, rows).filter((p) => p.ts >= fromMs);
  };
  // v1.19.0 (F17 perf) — window-edge seeks; both ride the (sn, metric, ts)
  // composite index, O(log n) each vs the full-window scan.
  const queryFirstStmt = db.prepare(
    `SELECT ts, value FROM samples WHERE sn = ? AND metric = ? AND ts >= ? AND ts <= ? ORDER BY ts ASC LIMIT 1`,
  );
  const queryLastStmt = db.prepare(
    `SELECT ts, value FROM samples WHERE sn = ? AND metric = ? AND ts >= ? AND ts <= ? ORDER BY ts DESC LIMIT 1`,
  );
  // v1.230.1 — the newest sample that is NOT `value`: the end of whatever stood before the run that stands now (runSince).
  const queryLastOtherStmt = db.prepare(
    `SELECT ts FROM samples WHERE sn = ? AND metric = ? AND ts >= ? AND value <> ? ORDER BY ts DESC LIMIT 1`,
  );
  // v0.9.14 — SQL-side bucketing. Before this, query() read every raw sample
  // (potentially tens of thousands over a 7-day window) and the caller bucketed
  // in JS. Now the GROUP BY happens in SQLite, returning ~one row per bucket
  // and slashing both wire-bytes and JS work for chart queries. The bucket key
  // is `floor(ts / bucketMs) * bucketMs` (the canonical bucket-start timestamp)
  // so output matches the legacy JS implementation byte-for-byte.
  const queryBucketedStmt = db.prepare(
    `SELECT CAST((ts / ?) AS INTEGER) * ? AS bucket_ts, AVG(value) AS value
       FROM samples
      WHERE sn = ? AND metric = ? AND ts >= ? AND ts <= ?
      GROUP BY bucket_ts
      ORDER BY bucket_ts ASC`,
  );
  const metricsStmt = db.prepare(`SELECT DISTINCT metric FROM samples WHERE sn = ? ORDER BY metric ASC`);

  // v0.9.29 — multi-metric batched fetch. Single statement, IN-list bound at
  // call time. The query planner uses the composite (sn, metric, ts) index
  // and walks each metric's segment in turn; the result set comes back
  // already grouped by metric (within metric, by ts ASC). The hot callers
  // (equipment-health, self-consumption) used to do one db.prepare().all()
  // per metric — 6 round-trips per device — and now do one. We cache the
  // prepared statement per (metricCount, bucketed) tuple because `node:sqlite`
  // re-prepares on every new SQL string, and ratioSeries always uses the
  // same shape (3 metrics, unbucketed or 5-min-bucketed).
  const queryMultiStmtCache = new Map<string, ReturnType<typeof db.prepare>>();
  const getQueryMultiStmt = (metricCount: number, bucketed: boolean) => {
    const key = `${metricCount}|${bucketed ? 'b' : 'r'}`;
    let stmt = queryMultiStmtCache.get(key);
    if (stmt) return stmt;
    const placeholders = new Array(metricCount).fill('?').join(',');
    const sql = bucketed
      ? `SELECT metric, CAST((ts / ?) AS INTEGER) * ? AS bucket_ts, AVG(value) AS value
           FROM samples
          WHERE sn = ? AND metric IN (${placeholders}) AND ts >= ? AND ts <= ?
          GROUP BY metric, bucket_ts
          ORDER BY metric ASC, bucket_ts ASC`
      : `SELECT metric, ts, value
           FROM samples
          WHERE sn = ? AND metric IN (${placeholders}) AND ts >= ? AND ts <= ?
          ORDER BY metric ASC, ts ASC`;
    stmt = db.prepare(sql);
    queryMultiStmtCache.set(key, stmt);
    return stmt;
  };

  // ─── Lifetime energy accumulator ────────────────────────────────────────
  const lifetimeReadStmt = db.prepare(
    `SELECT wh, last_integrated_ts FROM lifetime_totals WHERE metric_key = ?`,
  );
  const lifetimeUpsertStmt = db.prepare(
    `INSERT INTO lifetime_totals (metric_key, wh, last_integrated_ts) VALUES (?, ?, ?)
     ON CONFLICT(metric_key) DO UPDATE SET wh = excluded.wh, last_integrated_ts = excluded.last_integrated_ts`,
  );
  // v0.40.3 — persisted lifetime keys, snapshot-independent (see Recorder.listLifetimeKeys).
  const lifetimeKeysStmt = db.prepare(`SELECT metric_key FROM lifetime_totals`);
  const listLifetimeKeys = (): string[] =>
    (lifetimeKeysStmt.all() as Array<{ metric_key: string }>).map((r) => r.metric_key);
  // Watt-integrated metrics: we sum these across all (sn,metric) pairs in
  // the current snapshot. Battery in/out comes from BMS counters directly
  // so it's NOT in this list (handled by computeBmsBatteryTotals).
  const LIFETIME_KEYS = [
    'fleet_pv_wh',
    'fleet_load_wh',
    'fleet_grid_import_wh',
    // v0.34.0 — total whole-home grid import metered at the SHP2 main
    // (grid_home_w = wattInfo.gridWatt). The existing fleet_grid_import_wh
    // (DPU ac_in) only counts grid charging the DPUs; this is the authoritative
    // total that makes the home-load energy balance close. Kept additive so the
    // existing HA Energy Dashboard grid counter is undisturbed.
    'fleet_grid_home_wh',
    'fleet_battery_charge_wh',
    'fleet_battery_discharge_wh',
  ] as const;
  // v0.8.0 — per-circuit watt-integrated lifetime counters. Dynamic key
  // shape `circuit_<chNum>_wh` populated from buildContributors using
  // each SHP2 circuit's `ch${ch}_w` watt metric. Pruning of raw samples
  // can't decrement these; same watermark guarantees as the fleet keys.

  const readLifetime = (key: string): { wh: number; ts: number } => {
    const r = lifetimeReadStmt.get(key) as { wh: number; last_integrated_ts: number } | undefined;
    return r ? { wh: r.wh, ts: r.last_integrated_ts } : { wh: 0, ts: 0 };
  };
  const writeLifetime = (key: string, wh: number, ts: number) => {
    lifetimeUpsertStmt.run(key, wh, ts);
  };
  // v1.193.0 — the basis shift of each published counter (the lifetime_basis table, see the schema),
  // loaded here, before any read can emit: a shift missing at a restart would publish the row
  // alone, a step Home Assistant reads as a meter reset (down) or as energy (up).
  const basisUpsertStmt = db.prepare(
    `INSERT INTO lifetime_basis (metric_key, shift_wh, updated_ts, reason, owed_wh, owed_ts) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(metric_key) DO UPDATE SET shift_wh = excluded.shift_wh, updated_ts = excluded.updated_ts, reason = excluded.reason, owed_wh = excluded.owed_wh, owed_ts = excluded.owed_ts`,
  );
  /** The part of each shift an unexplained drop added and the counter has not climbed back by yet
   *  (guardLifetimeEmit's `owedWh`), and when the last such drop was. Loaded with the shifts: a drop
   *  before a restart that returns after it is still taken back. */
  const basisOwed = new Map<string, { wh: number; ts: number }>();
  const basisShift: Map<string, number> = (() => {
    const m = new Map<string, number>();
    try {
      for (const r of db.prepare(`SELECT metric_key, shift_wh, owed_wh, owed_ts FROM lifetime_basis`).all() as Array<{ metric_key: string; shift_wh: number; owed_wh: number; owed_ts: number }>) {
        if (Number.isFinite(r.shift_wh)) m.set(r.metric_key, r.shift_wh);
        if (Number.isFinite(r.owed_wh) && r.owed_wh > 0) basisOwed.set(r.metric_key, { wh: r.owed_wh, ts: Number.isFinite(r.owed_ts) ? r.owed_ts : 0 });
      }
    } catch (e: any) {
      log(`recorder: could not read the lifetime basis shifts (${e?.message ?? e}) — the guard rebases a drop; a rise is published`);
    }
    return m;
  })();
  const upsertBasis = (key: string, d: { ts: number; reason: string }): void => {
    const owed = basisOwed.get(key);
    basisUpsertStmt.run(key, basisShift.get(key) ?? 0, d.ts, d.reason, owed?.wh ?? 0, owed?.ts ?? 0);
  };
  /** Shifts changed in memory and not yet written: the ABSOLUTE value is written, so a retry after a
   *  failed write is idempotent. */
  const basisDirty = new Map<string, { ts: number; reason: string }>();
  /** Carry a published counter by `deltaWh` more (in memory; written by writeBasisDirty or, for the
   *  battery keys, with the floors in rollupLifetime's transaction). */
  const addBasisShift = (key: string, deltaWh: number, ts: number, reason: string, owedDeltaWh = 0): number => {
    const next = (basisShift.get(key) ?? 0) + (Number.isFinite(deltaWh) ? deltaWh : 0);
    basisShift.set(key, next);
    if (owedDeltaWh !== 0 && Number.isFinite(owedDeltaWh)) {
      const prev = basisOwed.get(key);
      const owed = Math.max(0, (prev?.wh ?? 0) + owedDeltaWh);
      // A new drop restarts the window; a take-back keeps the drop's time.
      if (owed > 0) basisOwed.set(key, { wh: owed, ts: owedDeltaWh > 0 ? ts : prev?.ts ?? ts });
      else basisOwed.delete(key);
    }
    basisDirty.set(key, { ts, reason });
    return next;
  };
  let lastBasisWriteError: string | null = null;
  /** v1.193.0 — the counters whose basis shift is written only in the transaction with the floors it
   *  shifts (writeBatteryFloors), never on its own. */
  const FLOOR_SHIFT_KEYS: ReadonlySet<string> = new Set(['fleet_battery_charge_wh', 'fleet_battery_discharge_wh']);
  /** Write the dirty shifts on their own (the read path's rebase). Never throws: getLifetimeTotals
   *  runs inside the MQTT state build that carries the alarm sensors. A failed write keeps them
   *  dirty for the next rollup's transaction; the in-memory shift stays authoritative meanwhile.
   *  A battery shift stays dirty for the floors' transaction: after a failed floor commit its
   *  shift holds the re-seed too, and written here it paired the old floor row with the new
   *  shift, a step at the next process (after a leave the Core's share again, booked as energy;
   *  after a rejoin its history off, a rebase). A crash before that commit costs only a rebase's
   *  shift, which the next process re-derives from the high-water sidecar. */
  const writeBasisDirty = (): void => {
    try {
      for (const [key, d] of basisDirty) {
        if (FLOOR_SHIFT_KEYS.has(key)) continue;
        upsertBasis(key, d);
        basisDirty.delete(key);
      }
      lastBasisWriteError = null;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg !== lastBasisWriteError) log(`recorder: lifetime basis shift write failed (${msg}) — retried at the next rollup`);
      lastBasisWriteError = msg;
    }
  };
  // v1.4.4 — see migrateLifetimeKey below: deletes a legacy row once its value
  // has been copied forward under the new stable key, so it can never be
  // rediscovered later as a second, stale contributor (double-count risk).
  const lifetimeDeleteStmt = db.prepare(`DELETE FROM lifetime_totals WHERE metric_key = ?`);
  // v1.190.2 — the energy bridge's windows (bridge_ledger, see the schema).
  const bridgeLedgerInsertStmt = db.prepare(
    `INSERT OR REPLACE INTO bridge_ledger (sn, until_ts, since_ts, panel_sn, slot, basis, pv_wh, ac_out_wh, ac_in_wh, charge_wh, discharge_wh, covered_ms)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const bridgeLedgerSelectStmt = db.prepare(BRIDGE_LEDGER_SELECT_SQL);
  const bridgeLedger = (sinceMs: number, untilMs: number): BridgeLedger => ({
    rows: (bridgeLedgerSelectStmt.all(sinceMs, untilMs) as unknown as BridgeLedgerSqlRow[]).map(bridgeLedgerRowOf),
    watermarkMs: readLifetime(BRIDGE_CHARGE_KEY).ts,
  });
  /** One rollup's windows (one row per bridged Core). */
  const recordBridgeLedger = (rows: BridgeLedgerRow[]): void => {
    for (const r of rows) {
      bridgeLedgerInsertStmt.run(r.sn, r.untilMs, r.sinceMs, r.panelSn, r.slot, r.basis, r.pvWh, r.acOutWh, r.acInWh, r.chargeWh, r.dischargeWh, Math.round(r.coveredMs));
    }
  };
  /**
   * v1.4.4 — one-time migration for a lifetime_totals row moving from a legacy
   * key shape to a new one (used to re-key per-pack BMS lifetime state off the
   * positional BMS-bus slot number onto the pack's stable hardware serial —
   * see packBaseKey/packLastWhKey). Copies the legacy row's (wh, ts) forward
   * VERBATIM — never resets to 0 — because these feed HA `total_increasing`
   * sensors and a reset reads as a meter rollback. Deletes the legacy row in
   * the SAME transaction so it's never rediscovered as a stale second
   * contributor. No-op if there's nothing to migrate or the new key already
   * has data (idempotent — safe to call on every read).
   */
  const migrateLifetimeKey = (oldKey: string, newKey: string): void => {
    const old = readLifetime(oldKey);
    if (old.ts === 0) return;
    if (readLifetime(newKey).ts !== 0) return;
    const tx = db.prepare('BEGIN');
    tx.run();
    try {
      writeLifetime(newKey, old.wh, old.ts);
      lifetimeDeleteStmt.run(oldKey);
      db.prepare('COMMIT').run();
    } catch (e) {
      db.prepare('ROLLBACK').run();
      throw e;
    }
  };

  /**
   * Build per-snapshot lists of (sn, metric) pairs that contribute to each
   * fleet-level lifetime metric. Filters by topology (grid-tied DPUs only
   * for AC-in; SHP2-only for panel_load).
   */
  // v0.52.0 — the SHP2 `sources` SN set (home-fleet membership), used by both
  // buildContributors (lifetime-key contributor wiring) and
  // computeBmsBatteryDetail (per-pack home-member filter).
  //
  // v1.0.0 — now delegates to the canonical `shp2ConnectedDpuSns`, which additionally
  // requires `isConnected`. The former inline copy took EVERY slot that merely reported an
  // SN, so a slot the SHP2 itself no longer counts as connected (a Core dropped off the
  // home bus while still listed) kept feeding the HA Energy LIFETIME counters
  // (fleet_pv_wh / fleet_load_wh / fleet_grid_*_wh) and the per-pack BMS detail. Those are
  // total_increasing counters, so a stale contributor silently inflates them forever. Using
  // one membership definition everywhere also means the recorder can no longer disagree
  // with aggregateFleetFlow / the live sensors about which Cores are "the home fleet".
  // (Live today: all 3 slots report isConnected=true, so this is a no-op hardening.)
  const sourceSnsOf = (snap: FleetSnapshot): Set<string> => shp2ConnectedDpuSns(snap.devices);
  /** v1.188.1 (review) — the BMS sum's members: the live source set, plus the accepted set's Cores
   *  while a change to it is pending (MEMBERSHIP_SUSTAINED_ROLLUPS). v1.193.0: the accepted set alone
   *  (below); the live set only before any set was accepted (a first run).
   *
   *  v1.188.1 (integration) — and the accepted set alone while the panel reads NO source set (a boot
   *  with the cloud unreachable or the panel's quota failing: no projection until its first quota
   *  lands). The empty set is the fallback for a plant with no panel, under which every persisted held
   *  pack row is a member, the rows a former member left for packs moved to a bench spare included,
   *  and the orphan guard skips one only while its pack is projected elsewhere: on the live data
   *  +938.8 kWh Battery Energy In on the first publish after such a boot, stepped back down by the
   *  v1.98.0 re-seed once the panel returned. The rollup already reads an empty set as no change.
   *
   *  v1.193.0 — the ACCEPTED set alone, in both directions, until a change is sustained and
   *  re-seeded. The live set joined the sum at every read before the first rollup saw a change (no
   *  change pending yet) and at every one while it was pending: a Core joining the pool entered with
   *  its packs' whole history since their baselines, bench cycling included (+6,144 Wh in one read
   *  on the test plant, under the v0.81.0 one-pack guard), which Home Assistant books as energy. A
   *  Core that left stays in the sum (held carry); one that joined counts from the re-seed, whose
   *  basis shift absorbs its history (rollupLifetime). */
  const bmsMembersOf = (snap: FleetSnapshot): Set<string> => {
    const live = sourceSnsOf(snap);
    if (!bmsMembershipFp) return live;
    const accepted = bmsMembershipFp.split(',').filter((sn) => sn !== '');
    return new Set(accepted);
  };

  /** One integrated series of a lifetime key. `untilMs` (v1.188.1): it counts only up to that
   *  instant; null: not at all (a home Core handed to the energy bridge, ownEnergyUntil). */
  type Contributor = { sn: string; metric: string; untilMs?: number | null };
  const buildContributors = (snap: FleetSnapshot, phase: 'read' | 'rollup', nowMs: number): Record<string, Contributor[]> => {
    const out: Record<string, Contributor[]> = {
      fleet_pv_wh: [],
      fleet_load_wh: [],
      fleet_grid_import_wh: [],
      fleet_grid_home_wh: [], // v0.34.0 — SHP2-metered total home grid import
    };
    const devices = Object.values(snap.devices);
    const sourceSns = sourceSnsOf(snap);
    // v1.188.1 — a DARK home Core (its panel slot connected, the Core with no reading of its own:
    // cloud-offline, or listed online on a frozen meter or with no reading yet; energyBridge.ts
    // coreReports) is handed to the energy bridge, metered at its panel slot, at the instant its own
    // reading stopped: its own pv_total / ac_in count up to that instant and no further (rows past
    // it are held values, not readings, and the bridge counts that span). A read cuts at once, so a
    // dark flip between rollups keeps what it already showed; a rollup inside the dwell still counts
    // the Core itself (ownEnergyUntil). The instant is persisted (energyBridge.offlineHomeCores),
    // so after a restart, a crash included, the cut falls where it fell before it.
    const offline = energyBridge.offlineHomeCores(snap.devices, nowMs);
    for (const d of devices) {
      const p = d.projection;
      if (!p) {
        // v1.188.1 — a dark home Core with no projection (a restart while it is dark: no quota is
        // fetched for a device listed offline; an online flip before its first quota) keeps its
        // recorded series up to the same cut, so a crash restart neither drops what the reads
        // showed nor leaves a span to nobody.
        const o = offline.get(d.sn);
        if (o) {
          const untilMs = ownEnergyUntil(o, phase);
          out.fleet_pv_wh.push({ sn: d.sn, metric: 'pv_total', untilMs });
          out.fleet_grid_import_wh.push({ sn: d.sn, metric: 'ac_in', untilMs });
        }
        continue;
      }
      if (p.kind === 'dpu') {
        // v0.9.74 — fleet_pv_wh is the HA Energy Dashboard "lifetime PV
        // production" counter. Only SHP2-connected DPUs deliver power
        // to the home, so only their PV contributes. A spare core
        // charging from an outdoor solar string is still genuine PV
        // production but it isn't "the home's PV" until it's wired in.
        // (Same gating logic as fleet_grid_import_wh below — the
        // sourceSns.size === 0 fallback keeps DPU-only setups working.)
        if (sourceSns.size === 0 || sourceSns.has(d.sn)) {
          const untilMs = ownEnergyUntil(offline.get(d.sn), phase);
          out.fleet_pv_wh.push({ sn: d.sn, metric: 'pv_total', untilMs });
          out.fleet_grid_import_wh.push({ sn: d.sn, metric: 'ac_in', untilMs });
        }
      } else if (p.kind === 'shp2') {
        out.fleet_load_wh.push({ sn: d.sn, metric: 'panel_load' });
        // v0.34.0 — total home grid import metered at the SHP2 main (the term the
        // self-consumption / carbon balance was missing). Integrated like the
        // other watt metrics; gridWatt ≥ 0 so the accumulator is monotone.
        out.fleet_grid_home_wh.push({ sn: d.sn, metric: 'grid_home_w' });
        // v0.8.0 — one lifetime key per circuit so each appears as an HA
        // Energy Dashboard "Individual device".
        for (const c of (p as Shp2Projection).circuits ?? []) {
          const key = `circuit_${c.ch}_wh`;
          out[key] = [{ sn: d.sn, metric: `ch${c.ch}_w` }];
        }
      }
    }
    return out;
  };

  /** Resolve the active list of lifetime keys (fixed fleet keys + dynamic per-circuit). */
  const allLifetimeKeys = (snap: FleetSnapshot): string[] => {
    const keys: string[] = [...LIFETIME_KEYS];
    // v1.216.0 — the battery's charge by source, once its rows exist (bookBatterySources creates both at 0 in one write):
    // before that the two fields publish null, which Home Assistant reads as unknown, not as 0 kWh.
    if (readLifetime(BATTERY_FROM_GRID_KEY).ts > 0 || readLifetime(BATTERY_FROM_SOLAR_KEY).ts > 0) keys.push(BATTERY_FROM_GRID_KEY, BATTERY_FROM_SOLAR_KEY);
    const shp2 = findShp2(snap.devices); // v1.185.0 — the house panel
    if (shp2 && shp2.projection?.kind === 'shp2') {
      for (const c of (shp2.projection as Shp2Projection).circuits ?? []) {
        keys.push(`circuit_${c.ch}_wh`);
      }
    }
    return keys;
  };

  /**
   * Battery in/out from BMS: sum `accuChgMah` and `accuDsgMah` across all
   * packs on all DPUs, convert mAh → Wh using the same conversion used by
   * analytics. The BMS counters are themselves monotone so we just store
   * the latest snapshot value (with a "monotone-or-stay" floor so a brief
   * BMS readback hiccup doesn't drop the count).
   */
  // Each pack is 32S1P (~104 V nominal; 32 series cells whose mV sum to packVoltageMv).
  // fullCap is single-string mAh; Wh = mAh × (32 × 3.2 V) / 1000 = mAh × 0.1024.
  const PACK_MAH_TO_WH = DPU_PACK_NOMINAL_V / 1_000;   // = 0.1024 Wh/mAh: hwSpec's 32 × 3.2 V (was (51.2 * 2)/1_000, same value)

  // v1.188.1 — the energy bridge (energyBridge.ts). It keeps its state in this lifetime table
  // under `bridge_*` keys, which no ^pack_* / ^circuit_* discovery and no surfaced key set
  // matches.
  // v1.207.0 — THE BRIDGE'S CAPACITY INPUT is the pool tracker's persisted per-Core ratio (the basis the panel's per-source
  // percent is a fraction of), not the recorded pack{N}_full_cap_mah rows. Those were read at most 45 days back, and past
  // that the bridge counted the slot on its nameplate without a word. The recorder keeps a tracker of its own for it: this
  // thread, its own file, seeded read-only from the worker's file while its own holds no Core (the seeded ratios are written
  // to its own file at first load: persistSeed), and asked for every panel's connected Cores at each rollup. No age limit on a
  // held ratio here (Number.POSITIVE_INFINITY): the pool figures swap a held ratio older than 30 days for the lowest known
  // one, the runway's safe side, which for the bridge would lower one slot's bound rather than describe its Core. The rows are
  // still written; other readers use them.
  const bridgeCapacityTracker = new PoolEnergyBasisTracker({ seedPath: defaultPoolEnergyBasisPath('pool-energy-basis'), path: defaultPoolEnergyBasisPath('pool-energy-basis-bridge'), persistSeed: true });
  /** v1.207.0 (review) — THE CORES THE BRIDGE'S TRACKER MAY MEASURE NOW: those that are not dark to the bridge, by the
   *  bridge's own rule (energyBridge.ts offlineState): a marked Core once it has handed back, any other while it delivers a
   *  reading of its own. Every other Core is left out of the map the tracker reads, so it is answered from its held ratio.
   *  Listed online with a complete pack list is not enough: a replayed body and a restart's first body carry pack figures
   *  and are not readings, and a ratio taken from one would move a dark slot's figure in the middle of its span. The bridge
   *  restates the day's percent change on a new figure in one window, so a rise of a few percent finds an honest trusted
   *  field short at once (the pack rows this tracker replaces were written for readings only, so they never did that). A
   *  returning Core's ratio is recorded at the first rollup it has handed back at, when its slot is no longer a dark slot. */
  const bridgeMeasurableCores = (devices: Record<string, DeviceSnapshot>, nowMs: number): Record<string, DeviceSnapshot> => {
    const out: Record<string, DeviceSnapshot> = {};
    for (const [sn, d] of Object.entries(devices)) {
      if (energyBridge.markersOf(sn).length > 0 ? handsBack(d, nowMs) : coreReports(d, nowMs)) out[sn] = d;
    }
    return out;
  };
  /** Each connected Core's ratio for one panel now; null when the panel is not projected or the tracker threw (the bridge
   *  then keeps the figure it last resolved: energyBridge.ts slotCapacity). */
  const bridgeCoreRatios = (devices: Record<string, DeviceSnapshot>, panelSn: string, nowMs: number): ReadonlyMap<string, CoreRatio> | null => {
    try {
      const panel = allShp2s(devices).find((p) => p.sn === panelSn);
      return panel ? bridgeCapacityTracker.coreRatios(bridgeMeasurableCores(devices, nowMs), panel, nowMs, Number.POSITIVE_INFINITY) : null;
    } catch {
      return null;
    }
  };
  const energyBridge = createEnergyBridge({
    readLifetime,
    writeLifetime,
    deleteLifetime: (key) => { lifetimeDeleteStmt.run(key); },
    listLifetimeKeys,
    // v1.188.1 — the series as the lifetime counters read them: a held panel's gap that the gate
    // explains carries its held reading, up to HELD_ENERGY_BRIDGE_MAX_MS (energyPoints), and a gap
    // still open within that bound holds the bridge's window as it holds the panel counters.
    query: energyPoints,
    heldOpen: (sn, fromMs, nowMs) => heldGaps.open(sn, fromMs, nowMs),
    coreRatio: (panelSn, sn, devices, nowMs) => {
      const r: BridgeCoreRatio | null = bridgeCoreRatios(devices, panelSn, nowMs)?.get(sn) ?? null; // tsc fails here if the tracker's basis gains a member
      return r;
    },
    // The install site for the day/night test, read at each use (FORECAST_LAT / FORECAST_LON, or the
    // saved Home Assistant home with SITE_LOCATION_FROM_HA: site.ts siteCoordinates).
    site: () => bridgeSite(siteCoordinates()),
    // v1.213.3 — the slot's Core's strings (PV_STRINGS: an override for the Core's name, else for the slot, else the global
    // layout; today's layout when unset), read at each daylight window: the inferred envelope's rise ceiling.
    pvStringsW: (_panelSn, slot, sn, devices) => pvStringsNameplateW(pvStringsFor(pvStrings(), { name: devices[sn]?.deviceName, slot })),
    log,
  });
  /** One line per distinct bridge failure: the rollup's other counters must keep advancing. */
  let lastBridgeError: string | null = null;
  /** v1.190.2 — one line per distinct bridge_ledger write failure. */
  let lastLedgerError: string | null = null;

  // v0.13.0 — per-pack baseline capture. The accu* registers are FACTORY-
  // lifetime counters: packs ship with accuDsgMah > accuChgMah from bench
  // cycling, so summing the ABSOLUTE values gave a permanent discharge-
  // favoring offset (~44→121 kWh in the audit window). That made lifetime
  // discharge always exceed charge, tripping the clamp below 926× and
  // flat-lining HA's discharge tile. Fix: subtract a per-(sn,packNum)
  // baseline captured once at install so DELTAS — the energy that's
  // actually flowed since we started watching — drive the home totals.
  // Both counters zero at install, so discharge ≤ charge holds naturally.
  // v1.4.4 — ANTI-FOOTGUN FIX: the positional BMS-bus slot (`num`, aka
  // hs_yj751_bms_slave_addr.N — see project.ts DpuPack) is NOT a stable pack
  // identity; it can renumber on a BMS rescan or a pack reseat. Keying
  // persisted lifetime state on (sn, num) alone let a renumbered/reseated pack
  // silently inherit — and corrupt — whatever OTHER pack previously occupied
  // that slot's baseline/held row (double-count or lost history). Mirrors the
  // v1.2.0 restTracker.packRestKey precedent: prefer the pack's own hardware
  // serial (`packSn`), which survives renumbering; fall back to the legacy
  // slot-numbered shape ONLY when packSn hasn't been reported yet (unchanged
  // format — no migration needed for that case).
  const packIdentity = (sn: string, pk: { packSn?: string | null; num: number }): string | null =>
    pk.packSn ? `${sn}:${pk.packSn}` : null;
  const packCacheKey = (sn: string, pk: { packSn?: string | null; num: number }): string =>
    packIdentity(sn, pk) ?? `${sn}|${pk.num}`;
  const legacyPackBaseKey = (sn: string, num: number, kind: 'chg' | 'dsg') => `pack_base_${sn}_${num}_${kind}`;
  const packBaseKey = (sn: string, pk: { packSn?: string | null; num: number }, kind: 'chg' | 'dsg'): string => {
    const id = packIdentity(sn, pk);
    return id ? `pack_baseid_${id}_${kind}` : legacyPackBaseKey(sn, pk.num, kind);
  };
  const bmsBaselines: Map<string, PackBaseline> = new Map();
  const loadPackBaseline = (sn: string, pk: { packSn?: string | null; num: number }, mutate: boolean): PackBaseline | undefined => {
    const cacheKey = packCacheKey(sn, pk);
    const cached = bmsBaselines.get(cacheKey);
    if (cached) return cached;
    let chg = readLifetime(packBaseKey(sn, pk, 'chg'));
    let dsg = readLifetime(packBaseKey(sn, pk, 'dsg'));
    if (chg.ts === 0 && dsg.ts === 0 && pk.packSn) {
      // v1.4.4 migration source: this pack's serial is now known but nothing is
      // persisted yet under its stable key — it may still have a baseline under
      // the pre-packSn slot key. Read it (works read-only too); only WRITE the
      // migration (copy-forward + delete legacy row) on the mutating path.
      const legacyChg = readLifetime(legacyPackBaseKey(sn, pk.num, 'chg'));
      const legacyDsg = readLifetime(legacyPackBaseKey(sn, pk.num, 'dsg'));
      if (legacyChg.ts !== 0 || legacyDsg.ts !== 0) {
        chg = legacyChg; dsg = legacyDsg;
        if (mutate) {
          migrateLifetimeKey(legacyPackBaseKey(sn, pk.num, 'chg'), packBaseKey(sn, pk, 'chg'));
          migrateLifetimeKey(legacyPackBaseKey(sn, pk.num, 'dsg'), packBaseKey(sn, pk, 'dsg'));
          log(`recorder: v1.4.4 migrated pack baseline to packSn key sn=${sn} packSn=${pk.packSn} (was slot ${pk.num})`);
        }
      }
    }
    // ts === 0 on both means no baseline has been persisted yet.
    if (chg.ts === 0 && dsg.ts === 0) return undefined;
    const base: PackBaseline = { chgMah: chg.wh, dsgMah: dsg.wh };
    bmsBaselines.set(cacheKey, base);
    return base;
  };
  const savePackBaseline = (sn: string, pk: { packSn?: string | null; num: number }, base: PackBaseline) => {
    const now = Date.now();
    writeLifetime(packBaseKey(sn, pk, 'chg'), base.chgMah, now);
    writeLifetime(packBaseKey(sn, pk, 'dsg'), base.dsgMah, now);
    bmsBaselines.set(packCacheKey(sn, pk), base);
    log(`recorder: v0.13.0 captured BMS baseline sn=${sn} pack=${pk.num}${pk.packSn ? ` packSn=${pk.packSn}` : ''} baseChg=${base.chgMah.toFixed(0)}mAh baseDsg=${base.dsgMah.toFixed(0)}mAh`);
  };

  // v0.45.0 — per-pack last-known home-relative Wh (charge/discharge deltas),
  // held across an SHP2-connected pack's cloud-offline gap. When a core goes
  // offline its packs leave the snapshot sum; without this the fleet BMS sum
  // dropped below the monotone floor and BOTH counters froze (HA "Battery
  // in/out today = 0 kWh"). We carry each connected pack's last good delta so
  // one offline core can't drag the fleet sum down. Keyed `${sn}|${num}`.
  //
  // PERSISTED (pack_lastwh_<sn>_<num>_chg/_dsg, mirroring savePackBaseline) so
  // a restart-while-offline — the operator's CURRENT condition (Core 1 offline)
  // plus routine add-on restarts — does NOT re-freeze the counters. These keys
  // are INTERNAL (like pack_base_*) and are excluded from the surfaced lifetime
  // key sets (allLifetimeKeys / getLifetimeTotals).
  const legacyPackLastWhKey = (sn: string, num: number, kind: 'chg' | 'dsg') => `pack_lastwh_${sn}_${num}_${kind}`;
  const packLastWhKey = (sn: string, pk: { packSn?: string | null; num: number }, kind: 'chg' | 'dsg'): string => {
    const id = packIdentity(sn, pk);
    return id ? `pack_lastwhid_${id}_${kind}` : legacyPackLastWhKey(sn, pk.num, kind);
  };
  const bmsLastPackWh: Map<string, { chgWh: number; dsgWh: number }> = new Map();
  const loadPackLastWh = (sn: string, pk: { packSn?: string | null; num: number }, mutate: boolean): { chgWh: number; dsgWh: number } | undefined => {
    const cacheKey = packCacheKey(sn, pk);
    const cached = bmsLastPackWh.get(cacheKey);
    if (cached) return cached;
    let chg = readLifetime(packLastWhKey(sn, pk, 'chg'));
    let dsg = readLifetime(packLastWhKey(sn, pk, 'dsg'));
    if (chg.ts === 0 && dsg.ts === 0 && pk.packSn) {
      // v1.4.4 migration source — see loadPackBaseline for the full rationale.
      const legacyChg = readLifetime(legacyPackLastWhKey(sn, pk.num, 'chg'));
      const legacyDsg = readLifetime(legacyPackLastWhKey(sn, pk.num, 'dsg'));
      if (legacyChg.ts !== 0 || legacyDsg.ts !== 0) {
        chg = legacyChg; dsg = legacyDsg;
        if (mutate) {
          migrateLifetimeKey(legacyPackLastWhKey(sn, pk.num, 'chg'), packLastWhKey(sn, pk, 'chg'));
          migrateLifetimeKey(legacyPackLastWhKey(sn, pk.num, 'dsg'), packLastWhKey(sn, pk, 'dsg'));
          log(`recorder: v1.4.4 migrated pack held-Wh to packSn key sn=${sn} packSn=${pk.packSn} (was slot ${pk.num})`);
        }
      }
    }
    // ts === 0 on both means nothing persisted yet for this pack.
    if (chg.ts === 0 && dsg.ts === 0) return undefined;
    const held = { chgWh: chg.wh, dsgWh: dsg.wh };
    bmsLastPackWh.set(cacheKey, held);
    return held;
  };
  const savePackLastWh = (sn: string, pk: { packSn?: string | null; num: number }, held: { chgWh: number; dsgWh: number }) => {
    const now = Date.now();
    writeLifetime(packLastWhKey(sn, pk, 'chg'), held.chgWh, now);
    writeLifetime(packLastWhKey(sn, pk, 'dsg'), held.dsgWh, now);
    bmsLastPackWh.set(packCacheKey(sn, pk), held);
  };
  // v0.45.0 — corrupt-read guard: a single rollup may never advance a pack's
  // contribution by more than one full pack's capacity worth of Wh (a
  // physically-impossible jump only a garbage BMS read could produce). Removing
  // the old discharge≤charge invariant also removed its incidental protection
  // against such a read permanently inflating the floor, so this caps it. Once-
  // per-pack warn throttle keyed `${sn}|${num}` so a stuck read doesn't spew.
  const FALLBACK_FULL_PACK_WH = DPU_PACK_GUARD_WH; // 6200 Wh, ~one DPU pack when fullCap is unavailable (hwSpec; DECISION 11 keeps it beside the 6144 nameplate)
  const bmsCorruptWarned: Set<string> = new Set();
  // v0.81.0 — the v0.45.0 corrupt-read guard (above) can't tell a one-poll garbage
  // spike from a GENUINE multi-day reconnect: both look like fresh jumping > one
  // pack capacity above held. For a transient the next poll returns to normal; for
  // a reconnect the gap is permanent, so `suspect` latches true FOREVER, held stays
  // frozen, and every post-reconnect kWh is silently dropped from HA Energy (the
  // live operator condition: Cores 1+2 offline for days, then back). We disambiguate
  // by PERSISTENCE: count consecutive suspect rollups per pack; once a pack has been
  // suspect for REBASELINE_SUSPECT_ROLLUPS in a row it's a real reconnect, so we
  // re-baseline the pack (base := register − held) making fresh == held again — the
  // unobservable offline throughput is dropped (never injected as an HA
  // total_increasing spike) and live counting resumes from `held`. In-memory only:
  // a restart re-detects the same still-frozen pack and re-heals within N rollups.
  const bmsSuspectStreak: Map<string, number> = new Map();
  const REBASELINE_SUSPECT_ROLLUPS = Math.max(1, Number(process.env.BMS_REBASELINE_SUSPECT_ROLLUPS ?? 3));

  /**
   * v0.45.0 — per-pack detail for one snapshot (the single source of truth for
   * both the fleet sum and batteryLifetimeDebug). For EVERY pack on EVERY DPU we
   * report whether it PASSES THE EXACT live-sum filter (`kind==='dpu'` AND
   * sourceSns membership AND a captured baseline), its fresh baseline-subtracted
   * delta (when it passes), and whether the contribution this snapshot came from
   * a HELD last-known value (offline carry). A pack that fails the sourceSns
   * filter (a spare core, the v0.9.74 exclusion) is NEVER carried and NEVER
   * summed — `passesFilter:false`, contributes 0. `mutate:false` makes this safe
   * for the read-only debug endpoint (no baseline capture, no held-value write).
   */
  const computeBmsBatteryDetail = (
    snap: FleetSnapshot,
    // mutate: persist baselines / held (rollup AND the hot getLifetimeTotals read
    // path both mutate — the offline-freeze fix advances held on reads too).
    // rollup: TRUE only from rollupLifetime's periodic cadence — it gates the
    // v0.81.0 reconnect re-baseline so its per-pack suspect STREAK counts real
    // rollups, NOT reads (getLifetimeTotals calls this twice per read; counting
    // those would trip the re-baseline in a few milliseconds on a single bad poll).
    opts: { mutate: boolean; rollup?: boolean },
  ): {
    chargeWh: number;
    dischargeWh: number;
    packs: PackLifetimeDetail[];
    offlineHeldMembers: string[];
  } => {
    // v0.9.74 — only SHP2-connected packs count toward the home's lifetime
    // battery in/out totals. A spare core's BMS counts up every time it's
    // charged on the bench but that energy never reaches the home. Without this
    // filter the HA Energy Dashboard "battery charged / discharged" tile was
    // ~67% overstated for setups with spare cores.
    const devices = Object.values(snap.devices);
    // v1.188.1 (review) — while a changed source set is not yet sustained (bmsMembersOf), the Cores
    // of the accepted set stay members, so a one-poll isConnect flicker does not drop a Core's held
    // packs from the live sum.
    const sourceSns = bmsMembersOf(snap);
    // v0.45.0 — "is this pack a home-fleet member?" uses the EXACT same predicate
    // as the live sum: a DPU passing the sourceSns filter. The empty-set fallback
    // (DPU-only setups / SHP2 not yet seen) matches the live sum's behavior. A
    // pack that fails this is a spare — never held, never resurrected.
    const isHomeMember = (sn: string) => sourceSns.size === 0 || sourceSns.has(sn);

    const packs: PackLifetimeDetail[] = [];
    // Keys passing the filter THIS snapshot (fresh delta path) — used to avoid
    // double-counting them via the held-offline carry below.
    const passedThisSnapshot = new Set<string>();
    /** v1.188.1 — per Core: packs handed over from the energy bridge on this pass. */
    const handedOver = new Map<string, { packs: number; chgWh: number; dsgWh: number }>();
    let chargeWh = 0;
    let dischargeWh = 0;

    for (const d of devices) {
      if (d.projection?.kind !== 'dpu') continue;
      const member = isHomeMember(d.sn);
      for (const pk of (d.projection as DpuProjection).packs) {
        const cacheKey = packCacheKey(d.sn, pk);
        // v0.13.0 — a newly-seen pack (install, pack-swap, hot-add) captures its
        // own baseline lazily so its absolute factory offset never leaks into
        // the home totals. Only members capture a baseline (mirrors the live
        // sum's filter; a spare must never seed home-fleet state).
        let base = loadPackBaseline(d.sn, pk, opts.mutate);
        if (!base && member && (pk.accuChgMah != null || pk.accuDsgMah != null)) {
          base = { chgMah: pk.accuChgMah ?? 0, dsgMah: pk.accuDsgMah ?? 0 };
          // Persist the baseline only on the mutating (rollup/live) path; the
          // read-only debug path uses the just-derived value without writing.
          if (opts.mutate) savePackBaseline(d.sn, pk, base);
        }
        // The live-sum filter, applied identically here: DPU kind (already true)
        // AND sourceSns membership AND non-null register AND a captured baseline.
        const hasRegister = pk.accuChgMah != null || pk.accuDsgMah != null;
        const passesFilter = member && hasRegister && !!base;
        let fresh = passesFilter ? packDeltaWh(pk, base, PACK_MAH_TO_WH) : { chgWh: 0, dsgWh: 0 };

        if (passesFilter) {
          passedThisSnapshot.add(cacheKey);
          // v0.45.0 corrupt-read guard: a single rollup may not advance a pack's
          // contribution past its held value by more than one full pack capacity.
          const held = bmsLastPackWh.get(cacheKey) ?? loadPackLastWh(d.sn, pk, opts.mutate);
          // v1.188.1 — ENERGY-BRIDGE HAND-OVER. While this pack's Core was dark the panel bridge
          // metered its energy at the slot (energyBridge.ts) and left a marker on the pack. The
          // registers the Core brings back include that same energy, so the jump is ABSORBED,
          // whatever its size: re-baseline base := register − held, so this pass reports exactly
          // `held` and counting resumes from it. Any register movement of a marked pack is
          // absorbed as it is seen; the marker is spent (the hand-over) only once the Core has
          // REPORTED since its return (reportsSinceReturn: content changed at or after its online
          // flip). Before that the movement is dark-span energy the bridge counts — MQTT data still
          // arriving while the cloud lists the Core offline, a frozen projection at an online flip
          // that lands before the first fresh reading — so it is absorbed with the marker kept:
          // the held value never trails the projection, and re-baselining on a stale register
          // cannot spend the marker and let the real jump through later. The marker is spent on the
          // bridge's own test (handsBack: reported since the return AND a reading of its own now,
          // coreReports), so the bridge meters the slot until the instant the hand-over absorbs.
          // A marked pack reports `held` until then. A read-only (debug) pass reports `held` and
          // writes nothing. The v0.45.0 guard and v0.81.0 re-baseline below still cover a gap no
          // bridge counted (no marker).
          if (held && energyBridge.hasMarker(cacheKey)) {
            const moved = fresh.chgWh > held.chgWh || fresh.dsgWh > held.dsgWh;
            if (opts.mutate && moved && pk.accuChgMah != null && pk.accuDsgMah != null) {
              const rebased: PackBaseline = {
                chgMah: pk.accuChgMah - held.chgWh / PACK_MAH_TO_WH,
                dsgMah: pk.accuDsgMah - held.dsgWh / PACK_MAH_TO_WH,
              };
              savePackBaseline(d.sn, pk, rebased);
              base = rebased;
              bmsSuspectStreak.delete(cacheKey);
              bmsCorruptWarned.delete(cacheKey);
              const chgWh = Math.max(0, fresh.chgWh - held.chgWh);
              const dsgWh = Math.max(0, fresh.dsgWh - held.dsgWh);
              if (handsBack(d, Date.now())) {
                const before = energyBridge.clearMarker(cacheKey);
                const h = handedOver.get(d.sn) ?? { packs: 0, chgWh: 0, dsgWh: 0 };
                h.packs += 1;
                h.chgWh += before.chgWh + chgWh;
                h.dsgWh += before.dsgWh + dsgWh;
                handedOver.set(d.sn, h);
              } else {
                energyBridge.absorb(cacheKey, chgWh, dsgWh);
              }
            }
            fresh = { chgWh: held.chgWh, dsgWh: held.dsgWh };
          }
          const capWh = (pk.fullCapMah != null ? pk.fullCapMah * PACK_MAH_TO_WH : FALLBACK_FULL_PACK_WH);
          let useChg = fresh.chgWh;
          let useDsg = fresh.dsgWh;
          let suspect = false;
          if (held) {
            if (fresh.chgWh - held.chgWh > capWh || fresh.dsgWh - held.dsgWh > capWh) {
              suspect = true;
              useChg = held.chgWh;
              useDsg = held.dsgWh;
            }
          }
          // v0.81.0 — persistence-based reconnect escape. A one-poll garbage read
          // clears on the next rollup (streak never reaches the threshold); a
          // genuine multi-day reconnect stays suspect EVERY rollup, which is how the
          // v0.45.0 guard used to freeze the counters forever. Once a pack has been
          // suspect for REBASELINE_SUSPECT_ROLLUPS consecutive ROLLUPS (and both
          // registers are present), we re-baseline base := register − held so
          // packDeltaWh(pk, base) == held from now on: this rollup still reports the
          // frozen `held` (NO total_increasing spike into HA), the unobservable
          // offline throughput is dropped, and the NEXT rollup's fresh grows from
          // `held` → live counting resumes. Gated on opts.rollup (NOT opts.mutate):
          // getLifetimeTotals mutates on every read and would otherwise pump the
          // streak to threshold in milliseconds on a single bad poll. Streak is
          // in-memory (a restart re-detects the still-frozen pack and re-heals within
          // N rollups). Debug/read paths never re-baseline nor advance the streak.
          if (suspect && opts.rollup && held) {
            const streak = (bmsSuspectStreak.get(cacheKey) ?? 0) + 1;
            bmsSuspectStreak.set(cacheKey, streak);
            if (streak >= REBASELINE_SUSPECT_ROLLUPS && base && pk.accuChgMah != null && pk.accuDsgMah != null) {
              const rebased: PackBaseline = {
                chgMah: pk.accuChgMah - held.chgWh / PACK_MAH_TO_WH,
                dsgMah: pk.accuDsgMah - held.dsgWh / PACK_MAH_TO_WH,
              };
              savePackBaseline(d.sn, pk, rebased);
              base = rebased;                 // reported baseline reflects the reset
              useChg = held.chgWh;            // this rollup: exactly held, no spike
              useDsg = held.dsgWh;
              suspect = false;                // resolved — counting resumes next tick
              bmsSuspectStreak.delete(cacheKey);
              bmsCorruptWarned.delete(cacheKey);
              log(`recorder: v0.81.0 re-baselined reconnected pack sn=${d.sn} pack=${pk.num} after ${streak} suspect rollups — dropped unobserved offline gap, resume from held (heldChg=${held.chgWh.toFixed(0)} heldDsg=${held.dsgWh.toFixed(0)} Wh; newBaseChg=${rebased.chgMah.toFixed(0)} newBaseDsg=${rebased.dsgMah.toFixed(0)} mAh)`);
            }
          } else if (!suspect && opts.rollup) {
            bmsSuspectStreak.delete(cacheKey);
          }
          if (suspect && opts.mutate && !bmsCorruptWarned.has(cacheKey)) {
            bmsCorruptWarned.add(cacheKey);
            log(`recorder: v0.45.0 WARN suspect BMS read sn=${d.sn} pack=${pk.num} — single-rollup jump exceeds one pack capacity (${capWh.toFixed(0)} Wh); holding previous (freshChg=${fresh.chgWh.toFixed(0)} heldChg=${held!.chgWh.toFixed(0)} freshDsg=${fresh.dsgWh.toFixed(0)} heldDsg=${held!.dsgWh.toFixed(0)} Wh)`);
          } else if (!suspect) {
            bmsCorruptWarned.delete(cacheKey);
          }
          // MONOTONE-HOLD: a lower reconnect register read never de-syncs the
          // floor — store the max of held vs the (guard-applied) fresh value.
          const newHeld = {
            chgWh: Math.max(held?.chgWh ?? 0, useChg),
            dsgWh: Math.max(held?.dsgWh ?? 0, useDsg),
          };
          // Mutating path persists + caches the advanced hold; read-only debug
          // path leaves bmsLastPackWh untouched so it can never influence the
          // next rollup's monotone-hold (strictly read-only). Finding #29 — only
          // hit SQLite when the held value actually advanced; getLifetimeTotals
          // runs this mutating pass on every read (each poll), and re-writing an
          // unchanged hold was pure write amplification. bmsLastPackWh is already
          // correct either way (loadPackLastWh/savePackLastWh both keep it in
          // sync), so skipping the write changes nothing observable.
          const heldAdvanced = !held || newHeld.chgWh !== held.chgWh || newHeld.dsgWh !== held.dsgWh;
          if (opts.mutate && heldAdvanced) savePackLastWh(d.sn, pk, newHeld);
          chargeWh += newHeld.chgWh;
          dischargeWh += newHeld.dsgWh;
          packs.push({
            sn: d.sn,
            num: pk.num,
            present: true,
            passesFilter: true,
            baselineChgMah: base ? base.chgMah : null,
            baselineDsgMah: base ? base.dsgMah : null,
            accuChgMah: pk.accuChgMah,
            accuDsgMah: pk.accuDsgMah,
            chgWh: newHeld.chgWh,
            dsgWh: newHeld.dsgWh,
            heldFromLastKnown: false,
            backfilledFromHistory: false,
          });
        } else {
          // Present in the snapshot but fails the filter (spare, or no baseline/
          // register yet). Contributes nothing; reported for observability.
          packs.push({
            sn: d.sn,
            num: pk.num,
            present: true,
            passesFilter: false,
            baselineChgMah: base ? base.chgMah : null,
            baselineDsgMah: base ? base.dsgMah : null,
            accuChgMah: pk.accuChgMah,
            accuDsgMah: pk.accuDsgMah,
            chgWh: 0,
            dsgWh: 0,
            heldFromLastKnown: false,
            backfilledFromHistory: false,
          });
        }
      }
      // v1.188.1 (review) — a marker of a pack the Core no longer reports is spent when the Core
      // hands back with its whole pack list (the pack count met): no register of it can move, so
      // the hand-over above never spends it, and one marker left kept the Core "marked" for good
      // (bridged at once on any later dark moment, with no dwell). A row a pack left when it moved
      // or was replaced, or a slot the store hides, is the case: the bridge marks only the packs the
      // projection carries (heldPackKeysOf), but a Core dark since a restart has no projection.
      if (opts.mutate && energyBridge.markersOf(d.sn).length > 0 && handsBack(d, Date.now()) && projectionPacksComplete(d)) {
        const present = projectedPackKeys(d) ?? new Set<string>();
        const gone = energyBridge.markersOf(d.sn).filter((k) => !present.has(k));
        for (const k of gone) energyBridge.clearMarker(k);
        if (gone.length > 0) {
          log(`recorder: v1.188.1 energy-bridge hand-over sn=${d.sn}: ${gone.length} marker(s) spent for pack(s) the Core no longer reports (${gone.join(', ')}) — no register of them can move`);
        }
      }
    }

    // v0.48.0 — offline-at-deploy backfill (MUTATE PATH ONLY). When v0.45.0
    // deployed with a member core ALREADY cloud-offline, that core's packs were
    // absent from every snapshot AND never got a pack_lastwh_* row (the held
    // hold is only written on a live sighting). It DID, however, get a v0.13.0
    // pack_base_* baseline (captured pre-deploy) plus recorded
    // pack{N}_lifetime_chg_mah/_dsg_mah register history. Without a held value
    // the offline-carry loop below skips it, so the live 2-core sum stays below
    // the boot-seeded floor and BOTH counters freeze. We reconstruct each such
    // pack's held delta ONCE from its LAST recorded register, persist it via
    // savePackLastWh, and let the EXISTING carry loop do the summing (we do NOT
    // add it to chargeWh/dischargeWh here — that would double-count). Guards:
    //   • mutate path only (read-only debug must never backfill or write);
    //   • current sourceSns member only (never a spare — isHomeMember);
    //   • pack ABSENT from this snapshot (not in passedThisSnapshot — a present
    //     pack already owns the fresh path / its own hold);
    //   • NO existing held value (not in bmsLastPackWh, no persisted
    //     pack_lastwh_* row) — so it runs at most once per pack; afterwards the
    //     pack_lastwh_* row exists and the carry loop / monotone hold own it.
    const backfilledThisCall = new Set<string>();
    if (opts.mutate) {
      const BACKFILL_WINDOW_MS = 40 * 24 * 60 * 60 * 1000; // ~40 days of register history
      const nowMs = Date.now();
      for (const baseKey of listLifetimeKeys()) {
        // Discover pack baselines via their _chg key; the _dsg key is the same pack.
        const m = baseKey.match(/^pack_base_(.+)_(\d+)_chg$/);
        if (!m) continue;
        const sn = m[1];
        const num = Number(m[2]);
        const cacheKey = `${sn}|${num}`;
        // Member-only (never a spare), absent this snapshot, and not already held.
        if (!isHomeMember(sn)) continue;
        if (passedThisSnapshot.has(cacheKey)) continue;
        if (bmsLastPackWh.has(cacheKey)) continue;
        // v1.4.4 — this discovery loop only ever finds LEGACY (slot-numbered)
        // baseline rows (the regex above requires a numeric slot); pass
        // packSn: null explicitly so it reads/writes that same legacy shape, as
        // it always has. A pack whose baseline now lives under the new packSn
        // key was, by construction, seen live in this same mutating call and
        // already got a held row written alongside it — it can never reach
        // this backfill path.
        if (loadPackLastWh(sn, { packSn: null, num }, true)) continue; // also populates bmsLastPackWh; harmless
        const base = loadPackBaseline(sn, { packSn: null, num }, true);
        if (!base) continue; // no baseline → nothing to subtract from
        // Last recorded register values before this pack went offline.
        const chgPts = queryStmt.all(sn, `pack${num}_lifetime_chg_mah`, nowMs - BACKFILL_WINDOW_MS, nowMs) as Array<{ ts: number; value: number }>;
        const dsgPts = queryStmt.all(sn, `pack${num}_lifetime_dsg_mah`, nowMs - BACKFILL_WINDOW_MS, nowMs) as Array<{ ts: number; value: number }>;
        if (chgPts.length === 0 && dsgPts.length === 0) continue; // no history → skip
        const lastChgMah = chgPts.length ? chgPts[chgPts.length - 1].value : null;
        const lastDsgMah = dsgPts.length ? dsgPts[dsgPts.length - 1].value : null;
        if (lastChgMah == null && lastDsgMah == null) continue; // registers null → skip
        const held = {
          chgWh: lastChgMah != null ? Math.max(0, lastChgMah - base.chgMah) * PACK_MAH_TO_WH : 0,
          dsgWh: lastDsgMah != null ? Math.max(0, lastDsgMah - base.dsgMah) * PACK_MAH_TO_WH : 0,
        };
        // PERSIST the held value only — the carry loop below sums it this same
        // rollup (cacheKey is now in bmsLastPackWh + has a pack_lastwh_* row).
        savePackLastWh(sn, { packSn: null, num }, held);
        backfilledThisCall.add(cacheKey);
        log(`recorder: v0.48.0 backfilled offline-at-deploy hold sn=${sn} pack=${num} from history (lastChg=${lastChgMah ?? 'null'}mAh lastDsg=${lastDsgMah ?? 'null'}mAh base=${base.chgMah.toFixed(0)}/${base.dsgMah.toFixed(0)} → held=${held.chgWh.toFixed(0)}/${held.dsgWh.toFixed(0)} Wh)`);
      }
    }

    // v0.45.0 — held-offline carry. Any pack we've previously held (in memory or
    // persisted) whose pack is NOT passing the filter THIS snapshot contributes
    // its HELD delta exactly once. This covers a member core going cloud-offline
    // (its packs vanish from the snapshot). A pack failing the sourceSns filter
    // this snapshot — e.g. a spare — must NEVER be carried; we only carry keys
    // that aren't currently spare-excluded. Since a spare never enters
    // bmsLastPackWh (only members are ever stored), the held set is members-only,
    // so this is safe. We still re-confirm membership defensively.
    const offlineHeldMembers: string[] = [];
    const heldKeys = new Set<string>(bmsLastPackWh.keys());
    // Also surface persisted-but-not-yet-loaded held keys (restart-while-offline):
    // a member that was offline at boot has no snapshot row, so loadPackBaseline
    // never ran for it — but its persisted pack_lastwh_* row must still carry.
    // v1.4.4 — two persisted shapes to discover: the legacy slot-numbered key
    // (cache key `<sn>|<num>`) and the new packSn-stable key (cache key
    // `<sn>:<packSn>`, see packIdentity/packCacheKey). migrateLifetimeKey
    // deletes the legacy row in the same transaction it writes the new one, so
    // a pack is never discoverable under BOTH shapes at once (no double-count).
    // Device/pack serials never contain ':' or '|', so the two shapes never
    // collide with each other.
    // v1.96.0 — which chassis physically holds each packSn RIGHT NOW.
    const packChassisThisSnapshot = new Map<string, string>();
    for (const d of Object.values(snap.devices)) {
      if (d.projection?.kind !== 'dpu') continue;
      for (const pk of (d.projection as DpuProjection).packs) {
        if (pk.packSn) packChassisThisSnapshot.set(pk.packSn, d.sn);
      }
    }
    const orphanedPackRows: string[] = [];
    for (const key of listLifetimeKeys()) {
      const legacy = key.match(/^pack_lastwh_(.+)_(\d+)_chg$/);
      if (legacy) { heldKeys.add(`${legacy[1]}|${Number(legacy[2])}`); continue; }
      const stable = key.match(/^pack_lastwhid_(.+)_chg$/);
      if (stable) heldKeys.add(stable[1]); // "<sn>:<packSn>"
    }
    for (const cacheKey of heldKeys) {
      if (passedThisSnapshot.has(cacheKey)) continue; // already summed via fresh path
      const stableSep = cacheKey.lastIndexOf(':');
      const legacySep = cacheKey.lastIndexOf('|');
      const isStable = stableSep !== -1 && stableSep > legacySep;
      const sn = isStable ? cacheKey.slice(0, stableSep) : cacheKey.slice(0, legacySep);
      const packSn = isStable ? cacheKey.slice(stableSep + 1) : null;
      const num = isStable ? NaN : Number(cacheKey.slice(legacySep + 1));
      // Never resurrect a spare: if the SHP2 currently excludes this SN, skip it.
      if (!isHomeMember(sn)) continue;
      // v1.96.0 — ORPHAN GUARD. The held-row key is (chassisSn, packSn) but this
      // gate only ever checked the CHASSIS. When packs are physically moved
      // between chassis the old chassis keeps rows for packs it no longer holds:
      // on 2026-08-20 five such rows (~937 kWh) were left under Core 3 after its
      // whole set moved to Core 4. They are dormant only while that chassis is
      // off-panel — re-wiring it would re-add all five in ONE 5-minute rollup
      // (~520x the fleet's physical charge ceiling) and ratchet the emitted
      // total_increasing floor with no rate guard. A packSn seen in a DIFFERENT
      // chassis this snapshot PROVES the row is stale, so never carry it.
      if (packSn != null) {
        const nowIn = packChassisThisSnapshot.get(packSn);
        if (nowIn != null && nowIn !== sn) {
          orphanedPackRows.push(`${cacheKey} (now in ${nowIn})`);
          continue;
        }
      }
      const held = bmsLastPackWh.get(cacheKey) ?? loadPackLastWh(sn, { packSn, num }, opts.mutate);
      if (!held) continue;
      chargeWh += held.chgWh;
      dischargeWh += held.dsgWh;
      offlineHeldMembers.push(cacheKey);
      packs.push({
        sn,
        num,
        present: false,
        passesFilter: false,
        baselineChgMah: bmsBaselines.get(cacheKey)?.chgMah ?? null,
        baselineDsgMah: bmsBaselines.get(cacheKey)?.dsgMah ?? null,
        accuChgMah: null,
        accuDsgMah: null,
        chgWh: held.chgWh,
        dsgWh: held.dsgWh,
        heldFromLastKnown: true,
        backfilledFromHistory: backfilledThisCall.has(cacheKey),
      });
    }

    if (orphanedPackRows.length > 0 && opts.mutate) {

      const sig = orphanedPackRows.join(',');

      if (sig !== lastOrphanSignature) {

        lastOrphanSignature = sig;

        log(`recorder: v1.96.0 skipped ${orphanedPackRows.length} ORPHANED held pack row(s) — the pack now lives in another chassis, so carrying them would double-count: ${orphanedPackRows.join('; ')}`);

      }

    }


    // v1.188.1 — one line per Core handed over on this pass: what its BMS counted while dark
    // (absorbed) against what the panel bridge counted for it (published: AC basis at the slot, or the
    // Core's own pack meters for a window its slot could not be read, v1.188.1 review). The bridge's
    // own rollup clears the per-Core rows once every marker of the Core is handed over, after its
    // "no longer bridged" line has read them (a read usually runs this pass first).
    for (const [sn, h] of handedOver) {
      const b = energyBridge.coreBridged(sn);
      // A pack whose registers have not moved since the return keeps its marker until they do:
      // the line says so, and its own line follows with that pack's figures.
      const left = energyBridge.markersOf(sn).length;
      log(
        `recorder: v1.188.1 energy-bridge hand-over sn=${sn}: ${h.packs} pack(s) re-baselined on return${left > 0 ? ` (${left} still marked)` : ''} — ` +
        `the BMS counted ${(h.chgWh / 1000).toFixed(2)} kWh in / ${(h.dsgWh / 1000).toFixed(2)} kWh out while dark (absorbed, not published); ` +
        `the panel bridge counted ${(b.chargeWh / 1000).toFixed(2)} kWh in / ${(b.dischargeWh / 1000).toFixed(2)} kWh out (AC basis at the slot, or the Core's own pack meters where the slot could not be read; already published)`,
      );
    }

    return { chargeWh, dischargeWh, packs, offlineHeldMembers };
  };

  const computeBmsBatteryTotals = (
    snap: FleetSnapshot,
    opts: { rollup?: boolean } = {},
  ): { chargeWh: number; dischargeWh: number } => {
    const { chargeWh, dischargeWh } = computeBmsBatteryDetail(snap, { mutate: true, rollup: opts.rollup });
    return { chargeWh, dischargeWh };
  };

  // v0.9.74 — one-time reset for the SHP2-membership filter rollover.
  //
  // The previous code summed BMS counters across every DPU on the
  // EcoFlow account, including spare cores. Now we filter to SHP2-
  // connected only, which means the live `bms.chargeWh` value drops
  // ~67% (in the operator's 3-of-5-connected setup). Without a reset, the
  // persisted floor (from the 5-DPU sum) stays pinned and the HA
  // Energy Dashboard battery counters never advance again.
  //
  // We also reset the watt-integrated PV and grid-import counters for
  // the same reason — their persisted base is overstated by the
  // spare cores' historical contributions. The marker file at
  // `${DATA_DIR}/.shp2-filter-v1.flag` ensures this resets exactly
  // once per install. HA's state_class: total_increasing treats the
  // resulting one-time drop as a meter reset; the next day's delta
  // (and every day thereafter) is correct.
  // v1.193.0 — not harmless: HA books the whole post-reset reading again (it is small only right
  // after a re-zero). Should this ever run where a value was published (the marker lost while the
  // emit high-water sidecar survives), the publish guard continues from the last published value
  // instead (guardLifetimeEmit, a basis shift).
  // dbPath = /data/ecoflow.db, dirname → /data (the persistent volume).
  //
  // TOCTOU hardening (CodeQL js/file-system-race): probe the one-time markers
  // by READING them instead of existsSync — an exists→write pair on the same
  // path is the flagged check/use race. ONLY a confirmed-absent marker (ENOENT)
  // means "not yet claimed"; any OTHER read failure (EIO from a corrupted inode
  // after an unclean power-off, EISDIR, …) means SOMETHING occupies the marker
  // path and must be treated as CLAIMED — otherwise a present-but-unreadable
  // marker would re-run the destructive lifetime-counter reset on EVERY boot
  // (the `wx` re-write below EEXISTs silently, so it would never self-repair).
  // This matches the old existsSync gate's fail-safe direction. Pinned by
  // recorder oneTimeMarkerPresent tests.
  const oneTimeMarkerPresent = markerPresentProbe;
  const SHP2_FILTER_FLAG = resolve(dirname(dbPath), '.shp2-filter-v1.flag');
  if (!oneTimeMarkerPresent(SHP2_FILTER_FLAG)) {
    log('recorder: v0.9.74 first run — resetting fleet lifetime counters for SHP2-membership filter');
    for (const key of ['fleet_battery_charge_wh', 'fleet_battery_discharge_wh', 'fleet_pv_wh', 'fleet_grid_import_wh']) {
      writeLifetime(key, 0, Date.now());
    }
    try {
      mkdirSync(dirname(SHP2_FILTER_FLAG), { recursive: true });
      // `wx` — exclusive create. If a concurrent starter raced us to the
      // marker, the reset already ran and EEXIST is success (matches the old
      // silent overwrite); anything else keeps the noisy-but-non-fatal log.
      writeFileSync(SHP2_FILTER_FLAG, `reset at ${new Date().toISOString()}\n`, { mode: 0o644, flag: 'wx' });
    } catch (e: any) {
      if (e?.code !== 'EEXIST') {
        log(`recorder: could not write reset marker ${SHP2_FILTER_FLAG}: ${e?.message ?? e} (next boot will reset again — non-fatal but noisy)`);
      }
    }
  }

  // v0.13.0 — one-time re-zero to per-pack baselines.
  //
  // Before this, computeBmsBatteryTotals summed the ABSOLUTE accu* factory
  // registers. DPU packs ship with accuDsgMah > accuChgMah (bench cycling),
  // so the home discharge total permanently exceeded charge — the RTE clamp
  // below fired on every rollup (926× in the 7-day audit) and pinned HA's
  // discharge tile. Re-zeroing math now lives in packDeltaWh; this block
  // performs the install-time capture exactly once, gated by a marker file
  // like the v0.9.74 one above so it never re-runs.
  //
  // We (a) capture each currently-visible pack's baseline from the live
  // snapshot and (b) reset the surfaced fleet battery counters to 0 so the
  // freshly-zeroed deltas drive them from here on. HA treats the one-time
  // drop as a meter reset (state_class: total_increasing); every subsequent
  // day's delta is correct. Packs not visible right now capture their
  // baseline lazily on first sight (see computeBmsBatteryTotals).
  // v1.193.0 — as for the v0.9.74 reset above: where a value was already published, the publish
  // guard continues from it (guardLifetimeEmit) rather than letting HA book a reset.
  const BMS_BASELINE_FLAG = resolve(dirname(dbPath), '.bms-baseline-v1.flag');
  if (!oneTimeMarkerPresent(BMS_BASELINE_FLAG)) {
    log('recorder: v0.13.0 first run — capturing per-pack BMS baselines and re-zeroing fleet battery counters');
    try {
      const snap = store.get();
      for (const d of Object.values(snap.devices)) {
        if (d.projection?.kind !== 'dpu') continue;
        for (const pk of (d.projection as DpuProjection).packs) {
          if (pk.accuChgMah == null && pk.accuDsgMah == null) continue;
          if (loadPackBaseline(d.sn, pk, true)) continue; // already captured
          savePackBaseline(d.sn, pk, { chgMah: pk.accuChgMah ?? 0, dsgMah: pk.accuDsgMah ?? 0 });
        }
      }
    } catch (e: any) {
      log(`recorder: v0.13.0 baseline capture deferred (snapshot not ready: ${e?.message ?? e}) — packs baseline lazily on first sight`);
    }
    for (const key of ['fleet_battery_charge_wh', 'fleet_battery_discharge_wh']) {
      writeLifetime(key, 0, Date.now());
    }
    try {
      mkdirSync(dirname(BMS_BASELINE_FLAG), { recursive: true });
      // `wx` — see the SHP2 filter marker above; EEXIST = a racing starter
      // already claimed it, which is success.
      writeFileSync(BMS_BASELINE_FLAG, `baselined at ${new Date().toISOString()}\n`, { mode: 0o644, flag: 'wx' });
    } catch (e: any) {
      if (e?.code !== 'EEXIST') {
        log(`recorder: could not write baseline marker ${BMS_BASELINE_FLAG}: ${e?.message ?? e} (next boot will re-capture — non-fatal but noisy)`);
      }
    }
  }

  // Track the highest BMS lifetime ever observed across this process so a
  // momentary readback dropout (BMS returns 0 / null mid-poll) doesn't
  // appear as a "battery emptied" event to HA's Energy Dashboard.
  let bmsChargeFloor = 0;
  let bmsDischargeFloor = 0;
  // v0.45.0 — deficit-transition latch (formerly the clamp latch). The clamp is
  // gone; this now only rate-limits the INFORMATIONAL "discharge exceeds charge"
  // log in rollupLifetime to one line per transition into the (expected) deficit
  // state. Starts false so the first deficit, if any, logs once.
  let bmsClampActive = false;
  /** v1.96.0 — dedupe the orphaned-held-row notice to one line per change. */
  let lastOrphanSignature: string | null = null;

  /** v1.96.0 — persisted fingerprint of the SHP2 source set the lifetime battery
   *  floors were last seeded against. A change means the floors describe a
   *  different set of batteries and must be re-seeded, or the emitted counters
   *  freeze until the new live sum climbs back over the old high-water mark. */
  /** v1.97.0 — a floor-vs-live gap this large cannot be a transient offline dip
   *  (the held-carry machinery smooths those); it means the floor was seeded
   *  against a different set of batteries. 50 kWh is ~1.6x a single pack.
   *  v1.191.0 (Z4) — the BMS_RESEED_MIN_GAP_WH option (limits.ts; 50 000 while unset — about one
   *  Core's capacity; deriving it from the pool would change this install, so it is not). */
  const RESEED_MIN_GAP_WH = limits.bmsReseedMinGapWh;
  /** v1.98.0 — consecutive rollups the gap must persist before repairing. At the
   *  5-min rollup cadence this is ~10 min, long enough that no single rollup's
   *  timing can trigger it and short enough to repair within one boot. */
  const RESEED_SUSTAINED_ROLLUPS = limits.bmsReseedSustainedRollups;
  let sustainedFloorGapRollups = 0;
  /** Repair at most once per process — a latch, not a loop. */
  let floorGapRepaired = false;
  const BMS_MEMBERSHIP_PATH = resolve(dirname(dbPath), 'bms-membership.json');
  /** v1.103.0 — timestamped membership record (see membershipHistory.ts). */
  const MEMBERSHIP_HISTORY_PATH = resolve(dirname(dbPath), 'membership-history.json');
  const membershipHistory = loadMembershipHistory(MEMBERSHIP_HISTORY_PATH);
  const membershipFileAtBoot: string | null = (() => {
    try {
      const raw = JSON.parse(readFileSync(BMS_MEMBERSHIP_PATH, 'utf8'));
      return typeof raw?.fp === 'string' ? raw.fp : null;
    } catch { return null; }
  })();
  // v1.193.0 — the accepted roster is the bms_membership row, committed with the floors and their
  // basis shifts (writeBatteryFloors). From the file alone, written after the commit, a crash or a
  // failed write in between left a stale roster: the next process summed the Core that left again
  // over the committed floors and shifted it a second time (+7,168 Wh in one read on the test
  // plant, a Core's held packs on the live one). The file stands in only while there is no row (an
  // upgrade).
  const membershipRowUpsertStmt = db.prepare(
    `INSERT INTO bms_membership (id, fp, updated_ts) VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET fp = excluded.fp, updated_ts = excluded.updated_ts`,
  );
  const membershipRowAtBoot: string | null = (() => {
    try {
      const r = db.prepare(`SELECT fp FROM bms_membership WHERE id = 1`).get() as { fp: unknown } | undefined;
      return typeof r?.fp === 'string' ? r.fp : null;
    } catch (e: any) {
      log(`recorder: could not read the accepted SHP2 roster (${e?.message ?? e}) — bms-membership.json stands in`);
      return null;
    }
  })();
  let bmsMembershipFp: string | null = membershipRowAtBoot ?? membershipFileAtBoot;
  if (membershipRowAtBoot !== null && membershipFileAtBoot !== membershipRowAtBoot) {
    log(
      `recorder: v1.193.0 bms-membership.json reads ${membershipFileAtBoot ?? '(none)'}, the committed roster ${membershipRowAtBoot} ` +
      `(the file's write after the last commit was lost) — the committed roster stands; the file is rewritten after the next commit`,
    );
  }
  /**
   * v1.188.1 (review) — a changed source set must persist this many consecutive rollups before the
   * battery floors are re-seeded (the v1.98.0 gap check's RESEED_SUSTAINED_ROLLUPS idea). The source
   * set is the panel's per-slot isConnect flag, read straight from each quota, and a home Core's
   * flag can read 0 for one poll (a Core power-cycled while it is reconnected; the off-panel alert
   * demotion is debounced for the same reason). One rollup with a slot disconnected re-seeded the
   * floors without that Core's held packs (~1/3 of each published battery counter: Home Assistant's
   * meter reset), and the next re-seeded them back up. Until the change is sustained, the accepted
   * set's Cores stay members of the BMS sum (bmsMembersOf), so the v1.98.0 gap check sees no gap.
   */
  const MEMBERSHIP_SUSTAINED_ROLLUPS = Number(process.env.BMS_MEMBERSHIP_SUSTAINED_ROLLUPS ?? 3);
  let pendingMembership: { fp: string; rollups: number } | null = null;
  // Seed the floors from whatever was last persisted (a fresh process must
  // not regress the persisted Wh number; HA reads that with state_class:
  // total_increasing and would treat a step-down as a reset).
  {
    const seedC = readLifetime('fleet_battery_charge_wh');
    const seedD = readLifetime('fleet_battery_discharge_wh');
    bmsChargeFloor = seedC.wh;
    bmsDischargeFloor = seedD.wh;
  }
  /** v1.193.0 — the roster to write to bms-membership.json once the floors it goes with commit (the
   *  committed one at boot when the file disagrees with it); kept until a write lands. */
  let membershipFileFp: string | null = membershipRowAtBoot !== null && membershipFileAtBoot !== membershipRowAtBoot ? membershipRowAtBoot : null;
  /** v1.193.0 — carry Battery Energy In / Out across a re-seed of their floors (in memory; written
   *  by writeBatteryFloors). Returns the log's account of it. */
  const shiftBattery = (chargeWh: number, dischargeWh: number, ts: number, reason: string): string => {
    const c = addBasisShift('fleet_battery_charge_wh', chargeWh, ts, reason);
    const d = addBasisShift('fleet_battery_discharge_wh', dischargeWh, ts, reason);
    const signed = (wh: number) => `${wh >= 0 ? '+' : ''}${wh.toFixed(0)}`;
    return `(basis shift ${signed(chargeWh)} / ${signed(dischargeWh)} Wh, now ${c.toFixed(0)} / ${d.toFixed(0)} Wh)`;
  };
  let lastFloorWriteError: string | null = null;
  /** v1.193.0 — the two battery floors, the accepted roster they are seeded against and every dirty
   *  basis shift, in one transaction (the migrateLifetimeKey pattern). Never throws; false when
   *  nothing was committed. */
  const writeBatteryFloors = (ts: number): boolean => {
    try {
      db.prepare('BEGIN').run();
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg !== lastFloorWriteError) log(`recorder: lifetime battery floor write failed (${msg}) — retried at the next rollup`);
      lastFloorWriteError = msg;
      return false;
    }
    try {
      writeLifetime('fleet_battery_charge_wh', bmsChargeFloor, ts);
      writeLifetime('fleet_battery_discharge_wh', bmsDischargeFloor, ts);
      if (bmsMembershipFp !== null) membershipRowUpsertStmt.run(bmsMembershipFp, ts);
      for (const [key, d] of basisDirty) upsertBasis(key, d);
      db.prepare('COMMIT').run();
    } catch (e: any) {
      try { db.prepare('ROLLBACK').run(); } catch { /* the transaction is already gone */ }
      const msg = String(e?.message ?? e);
      if (msg !== lastFloorWriteError) log(`recorder: lifetime battery floor write failed (${msg}) — nothing written; the floors and basis shifts are retried at the next rollup`);
      lastFloorWriteError = msg;
      return false;
    }
    basisDirty.clear();
    lastFloorWriteError = null;
    return true;
  };

  // ─── v1.216.0 — Battery Energy from Grid / from Solar (batterySources.ts) ─────────────────────────────────────────────
  // Two lifetime rows, booked at each rollup from the windows the other counters just booked: the energy bridge's dark-slot
  // windows (darkWindowSources) and PV Production's contributor windows (a reporting Core's solar, from its own meters).
  // A reporting Core's grid (its panel slot's AC intake) has a window of its own (BATTERY_SOURCES_REPORTING_KEY's ts) that
  // advances only at a rollup where both Grid Import (Home) and the bridge advanced: a panel gap or a held or failed bridge
  // window holds it, and the merged window is booked once. Over that window each slot is booked on the parts the bridge's
  // windows for it leave (bridgedSpans), so each instant of a slot's intake is booked once, by the bridge or by the
  // reporting path, whatever either watermark does.
  const sourcesEpisodes = createSourcesEpisodes(log);
  // v1.216.2 (review rv4-long-episodes-restart) — the episodes the last committed write kept, read back without a line:
  // only while from Grid's row and (v1.216.3, review rv5-ep-1) Grid Import (Home)'s are still the ones that write left. A
  // release that ran in between moved one: v1.216.0–v1.216.1 both, logging their own lines; one without the two counters
  // (v1.215.0 or earlier) Grid Import (Home)'s only, while the conditions went on unlogged. A condition still under way is
  // then logged again, from this start.
  try {
    const at = readLifetime(BATTERY_FROM_GRID_KEY).ts;
    const ghAt = readLifetime('fleet_grid_home_wh').ts;
    const kept = db.prepare('SELECT kind, panel_sn, slot, since_ts, rollups, wh, logged FROM battery_sources_episodes WHERE written_ts = ? AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0').all(at, ghAt) as Array<{ kind: string; panel_sn: string; slot: number; since_ts: number; rollups: number; wh: number; logged: number }>;
    sourcesEpisodes.restore(kept.map((r): SourcesEpisodeRow => ({ kind: String(r.kind), panelSn: String(r.panel_sn), slot: Number(r.slot), sinceMs: Number(r.since_ts), rollups: Number(r.rollups), wh: Number(r.wh), logged: Number(r.logged) === 1 })));
  } catch (e: any) {
    log(`battery sources: the log episodes under way at the last stop could not be read (${String(e?.message ?? e)}) — a condition still under way is logged again, from this start`);
  }
  const episodesInsertStmt = db.prepare('INSERT INTO battery_sources_episodes (kind, panel_sn, slot, since_ts, rollups, wh, logged, written_ts, gh_ts) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
  let lastSourcesError: string | null = null;
  /** v1.216.3 (review rv5-ep-3) — the last failure of the episodes' own write (logged once per message). */
  let lastEpisodesError: string | null = null;
  /** v1.216.3 (review rv5-ep-2) — the counters' write committed in this rollup (its episode lines are logged then). */
  let sourcesCommitted = false;
  let lastSourcesDebug: BatterySourcesDebug | null = null;
  /** Since this process started, over the rollups whose write succeeded (the debug endpoint's sinceBootWh). */
  const sourcesSinceBoot: BatterySourcesDebug['sinceBootWh'] = { grid: 0, solar: 0, notSplit: { inferredBesideIntake: 0, cut: 0, ownGrid: 0, noOutlet: 0 }, capSkippedRollups: 0 };
  const emptySourcesDebug = (atMs: number): BatterySourcesDebug => ({
    atMs, state: 'not-created', gridWh: 0, solarWh: 0, dark: null, reporting: { gridWh: null, gridSinceMs: null, solarWh: null, outletsWh: null, noOutletWh: null }, panels: [], heldGridWh: 0, droppedGridWh: 0, episodes: [],
    sinceBootWh: sourcesSinceBoot, lastError: lastSourcesError,
  });
  /** Per slot (`panel#slot`), the spans the energy bridge metered it over: each of its windows, booked or not, own-meter
   *  windows included (each such span is the bridge's), merged and in order (addSpan). A reporting slot's grid is booked
   *  over exactly the parts of its window these leave (spansOutside), so where a bridge window starts (the bridge's
   *  watermark, or a Core's dark instant) and how far the reporting watermark lags decide nothing. Added to by every bridge
   *  rollup that advanced; a span is dropped once the reporting watermark is at or after its end. Those after the watermark
   *  are rewritten to battery_sources_spans with each write of the counters and read back at start, so a restart knows
   *  every span the last committed write knew, its own-meter windows included. */
  const bridgedSpans = new Map<string, Array<[number, number]>>();
  const noteBridgedSpan = (k: string, startMs: number, endMs: number): void => {
    bridgedSpans.set(k, addSpan(bridgedSpans.get(k) ?? [], startMs, endMs));
  };
  /** v1.216.0–v1.216.1 — a dark slot's window and the grid booked for it after the panel cap (battery_sources_booked). */
  type BookedWindow = { sinceMs: number; untilMs: number; wh: number };
  /** v1.216.1's dark windows booked at rollups that held the reporting grid, per panel, read at start: used only by the
   *  first booking after a return from that release (the cap's base not yet written, `capBaseValid`), then dropped. */
  let legacyBooked = new Map<string, BookedWindow[]>();
  /** v1.216.2 (review rv4-cap-1) — Grid Import (Home)'s running total per panel, Wh: what it booked for each panel's
   *  main, added as it advances, in its own transaction (rollupLifetime). Only differences of it are used. */
  const ghCum = new Map<string, number>();
  /** The running total as it stood when grid was last booked (`wh`, per panel), and the reporting watermark that write
   *  left (`markTs`): each panel's cap is what Grid Import (Home) booked since, cum − base. Valid only while the reporting
   *  watermark is still `markTs` (an older release that ran in between moved it). */
  let capBase: { markTs: number; wh: Map<string, number> } | null = null;
  /** A dark slot's grid held while Grid Import (Home) held (the cap needs its import over the same span), uncapped, to be
   *  booked with the rollup that books the reporting grid. `markTs`: the reporting watermark it was written at (dropped
   *  when that is not the watermark any more). */
  type PendingGrid = { panelSn: string; slot: number; markTs: number; sinceMs: number; untilMs: number; wh: number; pvOutWh: number };
  let pendingGrid: PendingGrid[] = [];
  const spansInsertStmt = db.prepare('INSERT INTO battery_sources_spans (panel_sn, slot, since_ts, until_ts) VALUES (?, ?, ?, ?)');
  const mainInsertStmt = db.prepare('INSERT INTO battery_sources_main (panel_sn, mark_ts, wh) VALUES (?, ?, ?)');
  const pendingInsertStmt = db.prepare('INSERT INTO battery_sources_pending (panel_sn, slot, mark_ts, since_ts, until_ts, wh, pv_out_wh) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const cumUpsertStmt = db.prepare('INSERT INTO battery_sources_main_cum (panel_sn, wh) VALUES (?, ?) ON CONFLICT(panel_sn) DO UPDATE SET wh = excluded.wh');
  try {
    for (const r of db.prepare('SELECT panel_sn, slot, since_ts, until_ts FROM battery_sources_spans').all() as Array<{ panel_sn: string; slot: number; since_ts: number; until_ts: number }>) {
      noteBridgedSpan(`${r.panel_sn}#${r.slot}`, Number(r.since_ts), Number(r.until_ts));
    }
    for (const r of db.prepare('SELECT panel_sn, since_ts, until_ts, wh FROM battery_sources_booked ORDER BY since_ts').all() as Array<{ panel_sn: string; since_ts: number; until_ts: number; wh: number }>) {
      legacyBooked.set(r.panel_sn, [...(legacyBooked.get(r.panel_sn) ?? []), { sinceMs: Number(r.since_ts), untilMs: Number(r.until_ts), wh: Number(r.wh) }]);
    }
    for (const r of db.prepare('SELECT panel_sn, wh FROM battery_sources_main_cum').all() as Array<{ panel_sn: string; wh: number }>) ghCum.set(r.panel_sn, Number(r.wh));
    const base = db.prepare('SELECT panel_sn, mark_ts, wh FROM battery_sources_main').all() as Array<{ panel_sn: string; mark_ts: number; wh: number }>;
    const mark = base.find((r) => r.panel_sn === '');
    if (mark) capBase = { markTs: Number(mark.mark_ts), wh: new Map(base.filter((r) => r.panel_sn !== '' && Number(r.mark_ts) === Number(mark.mark_ts)).map((r) => [r.panel_sn, Number(r.wh)])) };
    pendingGrid = (db.prepare('SELECT panel_sn, slot, mark_ts, since_ts, until_ts, wh, pv_out_wh FROM battery_sources_pending ORDER BY since_ts').all() as Array<{ panel_sn: string; slot: number; mark_ts: number; since_ts: number; until_ts: number; wh: number; pv_out_wh: number }>)
      .map((r) => ({ panelSn: r.panel_sn, slot: Number(r.slot), markTs: Number(r.mark_ts), sinceMs: Number(r.since_ts), untilMs: Number(r.until_ts), wh: Number(r.wh), pvOutWh: Number(r.pv_out_wh) }));
  } catch (e: any) {
    log(`battery sources: the records after the reporting watermark could not be read (${String(e?.message ?? e)}) — until the reporting grid next books, a reporting slot's grid leaves out only the energy bridge's windows from this start on, each panel's cap is the import Grid Import (Home) counted at that update, and the dark slots' grid held for Grid Import (Home) before this start is not booked`);
  }
  /** ROLLBACK TO and RELEASE savepoint `name`; false when the transaction it was in is gone: an error that ends the whole
   *  transaction (SQLITE_FULL, IOERR or NOMEM may; a trigger's RAISE(ROLLBACK) does) takes its savepoints with it. */
  const undoSavepoint = (name: string): boolean => {
    try {
      db.prepare(`ROLLBACK TO ${name}`).run();
      db.prepare(`RELEASE ${name}`).run();
      return true;
    } catch {
      return false;
    }
  };
  /** rollupLifetime — Grid Import (Home)'s increment for each panel's main, added to the running totals in the transaction
   *  that writes Grid Import (Home) (`write` runs its own statements). A failure confined to the totals' write leaves them
   *  as they were (a total that lags only lowers a cap) and is logged once per message, and Grid Import (Home) is written.
   *  One that ends the transaction (v1.216.3, review rv5-cap-2) writes neither: its own error goes up and fails the rollup
   *  (logged by the caller), and the next rollup writes both, its window merged. */
  let lastCumError: string | null = null;
  const writeGridHomeWithCum = (write: () => void, perPanelWh: ReadonlyMap<string, number>): void => {
    db.prepare('BEGIN').run();
    try {
      write();
      const next = new Map<string, number>();
      db.prepare('SAVEPOINT battery_sources_cum').run();
      try {
        for (const [sn, wh] of perPanelWh) {
          const v = (ghCum.get(sn) ?? 0) + Math.max(0, Number.isFinite(wh) ? wh : 0);
          cumUpsertStmt.run(sn, v);
          next.set(sn, v);
        }
        db.prepare('RELEASE battery_sources_cum').run();
        lastCumError = null;
      } catch (e: any) {
        next.clear();
        if (!undoSavepoint('battery_sources_cum')) throw e;
        const msg = String(e?.message ?? e);
        if (msg !== lastCumError) log(`battery sources: Grid Import (Home)'s per-panel total could not be written (${msg}) — this window's import is left out of each panel's cap on Battery Energy from Grid (a lower cap, never a higher one)`);
        lastCumError = msg;
      }
      db.prepare('COMMIT').run();
      for (const [sn, v] of next) ghCum.set(sn, v);
    } catch (e) {
      try { db.prepare('ROLLBACK').run(); } catch { /* the transaction is already gone */ }
      throw e;
    }
  };
  type SourcesRollup = {
    snap: FleetSnapshot;
    now: number;
    br: BridgeRollupResult | null;
    ownInstead: ReadonlySet<string>;
    /** PV Production's contributor windows this rollup (empty when it did not advance). */
    pvWindows: ReadonlyArray<{ sn: string; sinceMs: number; untilMs: number }>;
    /** PV Production's and Grid Import (Home)'s rows before this rollup. */
    pvBefore: { wh: number; ts: number };
    ghBefore: { wh: number; ts: number };
    /** v1.216.2 — Grid Import (Home)'s per-panel running totals before this rollup's increment (ghCum then). */
    ghCumBefore: ReadonlyMap<string, number>;
  };
  const bookBatterySources = (x: SourcesRollup): void => {
    const { snap, now, br } = x;
    const devices = snap.devices;
    // The bridge's windows this rollup, booked or not, own-meter windows included: those spans of those slots are the
    // bridge's. Recorded first, so neither a failure below nor rows not yet created let a reporting window cover one.
    if (br != null && br.held !== true) {
      for (const w of br.slots) {
        if (!(w.sinceMs < br.untilMs)) continue;
        noteBridgedSpan(`${w.panelSn}#${w.slot}`, w.sinceMs, br.untilMs);
      }
    }
    // v1.216.2 — a rollup at the instant the last write committed (only a test clock gives one): every window it would book
    // starts at that instant, and its empty windows see no slot, so it evaluates nothing (no episode is closed on what it
    // did not see, review rv4-long-episodes-restart). Not one behind it (v1.216.4, review rv6-ep4-guard-window; v1.216.3
    // skipped those too): with the clock behind the last write (a host whose clock runs from a saved time until it
    // syncs), the energy bridge's window can still be one to book (it held at the last write, so its watermark is
    // earlier), and Battery Energy In books it. Such a rollup is evaluated: its empty windows can end a condition still
    // under way, which the next rollup that sees it logs again (the log only), and from Grid's row steps back to it (the
    // next rollup can then find the rows behind Grid Import (Home), and holds its windows to the import counted then).
    if (readLifetime(BATTERY_FROM_GRID_KEY).ts === now) return;
    const pvAfter = readLifetime('fleet_pv_wh');
    const pvAdvanced = x.pvBefore.ts < now && pvAfter.ts === now;
    const ghAdvanced = x.ghBefore.ts < now && readLifetime('fleet_grid_home_wh').ts === now;
    const gridRow = readLifetime(BATTERY_FROM_GRID_KEY);
    const solarRow = readLifetime(BATTERY_FROM_SOLAR_KEY);
    const reportingRow = readLifetime(BATTERY_SOURCES_REPORTING_KEY);
    const debug = emptySourcesDebug(now);
    lastSourcesDebug = debug;
    /** The slot a Core is listed at this rollup (set once the listings are read): where its episodes are kept. */
    let coreSlot = (_sn: string): { panelSn: string; slot: number } | null => null;
    /** The rows in one transaction: a failure advances none, and is logged once per message. `reporting` null: the
     *  reporting grid held, and its row (its watermark) is left as it is; a held rollup after the rows fell behind moves it
     *  on with its wh unchanged (skipTo). With them, what lies after the watermark they leave: the bridge's spans
     *  (bridgedSpans), and (v1.216.2) the cap's base and the dark grid held for Grid Import (Home) (`cap`, which replace
     *  capBase and pendingGrid once the write commits; `cap.booked`: grid was booked, so v1.216.1's records are done). */
    const write = (gridWh: number, solarWh: number, reporting: { wh: number; ts: number } | null,
      cap: { base: { markTs: number; wh: ReadonlyMap<string, number> } | null; pending: PendingGrid[]; booked: boolean }): boolean => {
      const fail = (e: any): false => {
        const msg = String(e?.message ?? e);
        if (msg !== lastSourcesError) log(`battery sources: the write failed (${msg}) — neither Battery Energy from Grid nor from Solar advanced; this window is not booked`);
        lastSourcesError = msg;
        debug.state = 'failed';
        debug.lastError = msg;
        return false;
      };
      const mark = reporting ? reporting.ts : reportingRow.ts;
      try {
        db.prepare('BEGIN').run();
      } catch (e: any) {
        return fail(e);
      }
      try {
        writeLifetime(BATTERY_FROM_GRID_KEY, gridWh, now);
        writeLifetime(BATTERY_FROM_SOLAR_KEY, solarWh, now);
        if (reporting) writeLifetime(BATTERY_SOURCES_REPORTING_KEY, reporting.wh, reporting.ts);
        db.prepare('DELETE FROM battery_sources_spans').run();
        for (const [k, spans] of bridgedSpans) {
          const at = k.lastIndexOf('#');
          for (const [a, b] of spans) if (b > mark) spansInsertStmt.run(k.slice(0, at), Number(k.slice(at + 1)), a, b);
        }
        if (cap.base) {
          db.prepare('DELETE FROM battery_sources_main').run();
          mainInsertStmt.run('', cap.base.markTs, 0);
          for (const [sn, wh] of cap.base.wh) mainInsertStmt.run(sn, cap.base.markTs, wh);
        }
        db.prepare('DELETE FROM battery_sources_pending').run();
        for (const h of cap.pending) pendingInsertStmt.run(h.panelSn, h.slot, h.markTs, h.sinceMs, h.untilMs, h.wh, h.pvOutWh);
        if (cap.booked) db.prepare('DELETE FROM battery_sources_booked').run();
        // v1.216.3 (review rv5-ep-3) — the episodes, a record for the log only, under a savepoint of their own: a fault
        // confined to them leaves the table as the last good write left it (its written_ts then matches no later row, so
        // a restart logs the conditions under way again) and the counters are written; one that ends the transaction
        // fails the write with its own error. Kept with Grid Import (Home)'s ts (review rv5-ep-1), and only for a place
        // still listed (review rv5-ep-5).
        db.prepare('SAVEPOINT battery_sources_episodes').run();
        try {
          db.prepare('DELETE FROM battery_sources_episodes').run();
          const ghTs = readLifetime('fleet_grid_home_wh').ts;
          const listed = {
            panels: new Set(allShp2s(devices).map((d) => d.sn)),
            coreSlots: new Set(connectedSourceListings(devices, now).map((l) => `${l.panel.sn}#${l.src.slot}`)),
          };
          for (const r of sourcesEpisodes.rows(coreSlot, listed)) episodesInsertStmt.run(r.kind, r.panelSn, r.slot, r.sinceMs, r.rollups, r.wh, r.logged ? 1 : 0, now, ghTs);
          db.prepare('RELEASE battery_sources_episodes').run();
          lastEpisodesError = null;
        } catch (e: any) {
          if (!undoSavepoint('battery_sources_episodes')) throw e;
          const msg = String(e?.message ?? e);
          if (msg !== lastEpisodesError) log(`battery sources: the log episodes could not be written (${msg}) — the two counters are written; a condition under way at a restart is logged again, from that start`);
          lastEpisodesError = msg;
        }
        db.prepare('COMMIT').run();
      } catch (e: any) {
        try { db.prepare('ROLLBACK').run(); } catch { /* the transaction is already gone */ }
        return fail(e);
      }
      sourcesCommitted = true;
      if (cap.base) capBase = { markTs: cap.base.markTs, wh: new Map(cap.base.wh) };
      pendingGrid = cap.pending.map((h) => ({ ...h }));
      if (cap.booked) legacyBooked = new Map();
      lastSourcesError = null;
      debug.lastError = null;
      return true;
    };
    /** v1.216.2 — the cap's base and the held dark grid are what they say only while the reporting watermark is the one
     *  they were written at (an older release that ran in between moved it, and wrote neither). */
    const capValid = capBase != null && capBase.markTs === reportingRow.ts;
    const heldBefore = pendingGrid.filter((h) => h.markTs === reportingRow.ts);
    /** The rows behind Grid Import (Home): an older release ran, a write failed or the split stopped, or the clock stepped
     *  back (the guard above), since. */
    const rowsBehind = gridRow.ts < x.ghBefore.ts;

    // FIRST RUN: the rows at 0, booking nothing, at the first rollup that has a panel and at which the windows these ride
    // all advanced (the bridge's not held or failed, PV Production's and Grid Import (Home)'s booked). Every later window
    // then starts at or after this instant, so nothing from before it is booked (a held bridge window would otherwise
    // return merged, from before the rows existed).
    if (gridRow.ts === 0 && solarRow.ts === 0) {
      if (shp2Panels(devices).sns.length === 0 || br == null || br.held === true || !pvAdvanced || !ghAdvanced) return;
      if (write(0, 0, { wh: 0, ts: now }, { base: { markTs: now, wh: ghCum }, pending: [], booked: true })) {
        debug.state = 'created';
        log(`battery sources: Battery Energy from Grid and Battery Energy from Solar count from ${new Date(now).toISOString()}, at 0 kWh each — no energy before this instant is booked`);
      }
      return;
    }

    const panels = allShp2s(devices);
    // Episodes read back at start carry no label: derived here, from their keys, as the lines that open them derive theirs.
    sourcesEpisodes.relabel((kind, key) => {
      if (kind === 'dark-split') return 'dark slots';
      if (kind === 'solar-over-pv') return 'solar';
      if (kind === 'not-listed') return 'Core(s)';
      const at = key.lastIndexOf('#');
      return at > 0 ? bridgeSlotLabel(devices, key.slice(0, at), Number(key.slice(at + 1))) : sourcesPanelLabel(panels, key);
    });
    const site = bridgeSite(siteCoordinates());
    const gridEntries: SourcesGridEntry[] = [];
    // The Cores whose packs Battery Energy In counts: a Core outside the set books neither grid nor solar.
    const members = bmsMembersOf(snap);

    // DARK SLOTS: the bridge's windows, split (darkWindowSources). Nothing when it held its window or failed: a held window
    // comes back merged, and a failed one books nothing anywhere.
    const dark = br != null && br.held !== true ? darkWindowSources(br) : null;
    if (dark && br) {
      gridEntries.push(...dark.grid);
      // What the bridge did with each dark slot this rollup; a slot with no window is not one it meters as dark now. An
      // episode of these kinds closes only on one of these, with a line saying which.
      type SlotNow = { panelSn: string; slot: number; what: 'booked' | 'own' | 'unbooked'; reason?: string; inWh: number; unattributedWh: number };
      const slotsNow = new Map<string, SlotNow>();
      for (const e of dark.grid) slotsNow.set(`${e.panelSn}#${e.slot}`, { panelSn: e.panelSn, slot: e.slot, what: 'booked', inWh: 0, unattributedWh: 0 });
      for (const u of dark.unattributed) {
        const st = slotsNow.get(`${u.panelSn}#${u.slot}`);
        if (st) st.unattributedWh += u.wh;
      }
      for (const o of dark.own) slotsNow.set(`${o.panelSn}#${o.slot}`, { panelSn: o.panelSn, slot: o.slot, what: 'own', inWh: o.inWh, unattributedWh: 0 });
      for (const u of dark.unmetered) slotsNow.set(`${u.panelSn}#${u.slot}`, { panelSn: u.panelSn, slot: u.slot, what: 'unbooked', reason: u.reason, inWh: 0, unattributedWh: 0 });
      for (const [k, st] of slotsNow) {
        const label = bridgeSlotLabel(devices, st.panelSn, st.slot);
        if (st.what === 'unbooked') {
          sourcesEpisodes.note('unmetered', k, now, label,
            `battery sources: ${label} — the energy bridge booked nothing for its window (${st.reason}): Battery Energy from Grid and from Solar book nothing for the slot while that lasts`);
        } else {
          sourcesEpisodes.close('unmetered', k, (e) => `battery sources: ${label} — ${st.what === 'booked' ? 'the energy bridge books the slot again' : 'its Core\'s own meters count for the slot now'}; ${e.rollups} rollup(s) booked nothing for it`);
        }
        if (st.what === 'own') {
          sourcesEpisodes.note('own-grid', k, now, label,
            `battery sources: ${label} — no slot reading, its Core's own meters count: its solar is booked from them, its AC intake is not metered, so no grid is booked for it while that lasts`,
            st.inWh);
        } else {
          sourcesEpisodes.close('own-grid', k, (e) => `battery sources: ${label} — ${st.what === 'booked' ? 'the slot is metered again' : 'its Core\'s own meters no longer count for the slot (the energy bridge booked nothing for its window)'}; ${e.rollups} rollup(s) booked no grid for it (${sourcesKwh(e.wh)} kWh of Battery Energy In over them)`);
        }
        // Only a booked window says whether solar was inferred beside intake.
        if (st.what === 'booked' && st.unattributedWh > 0) {
          sourcesEpisodes.note('inferred-intake', k, now, label,
            `battery sources: ${label} — solar inferred beside AC intake: the window's solar share (${sourcesKwh(st.unattributedWh)} kWh) may carry grid energy, so it is booked as neither grid nor solar while that lasts`,
            st.unattributedWh);
        } else if (st.what === 'booked') {
          sourcesEpisodes.close('inferred-intake', k, (e) => `battery sources: ${label} — no solar inferred beside AC intake in the slot's window now; ${sourcesKwh(e.wh)} kWh left unsplit over ${e.rollups} rollup(s)`);
        }
      }
      for (const k of sourcesEpisodes.keys('unmetered')) {
        if (!slotsNow.has(k)) sourcesEpisodes.close('unmetered', k, (e) => `battery sources: ${e.label} — the energy bridge does not meter the slot as dark now; ${e.rollups} rollup(s) booked nothing for it`);
      }
      for (const k of sourcesEpisodes.keys('own-grid')) {
        if (!slotsNow.has(k)) sourcesEpisodes.close('own-grid', k, (e) => `battery sources: ${e.label} — the energy bridge does not meter the slot as dark now; ${e.rollups} rollup(s) booked no grid for it (${sourcesKwh(e.wh)} kWh of Battery Energy In over them)`);
      }
      for (const k of sourcesEpisodes.keys('inferred-intake')) {
        if (!slotsNow.has(k)) sourcesEpisodes.close('inferred-intake', k, (e) => `battery sources: ${e.label} — the energy bridge does not meter the slot as dark now; ${sourcesKwh(e.wh)} kWh left unsplit over ${e.rollups} rollup(s)`);
      }
      // Bug detector: the dark windows split exactly the bridge's Battery Energy In (less the Cores' own pack meters).
      const ownInWh = dark.own.reduce((a, o) => a + o.inWh, 0);
      if (Math.abs(dark.inWh - (br.chargeWh - ownInWh)) > 1) {
        sourcesEpisodes.note('dark-split', '', now, 'dark slots',
          `battery sources: BUG — the dark slots' split (${sourcesKwh(dark.inWh)} kWh) differs from the energy bridge's Battery Energy In (${sourcesKwh(br.chargeWh - ownInWh)} kWh)`);
      } else {
        sourcesEpisodes.close('dark-split', '', (e) => `battery sources: the dark slots' split matches the energy bridge again after ${e.rollups} rollup(s)`);
      }
      debug.dark = {
        inWh: dark.inWh,
        gridWh: dark.grid.reduce((a, g) => a + g.gridWh, 0),
        solarWh: dark.solarWh,
        unattributedWh: dark.unattributed.reduce((a, u) => a + u.wh, 0),
      };
    }

    const offline = energyBridge.offlineHomeCores(devices, now);
    const listings = connectedSourceListings(devices, now);
    const listingOf = new Map(listings.map((l) => [l.src.sn as string, l]));
    coreSlot = (sn) => {
      const l = listingOf.get(sn);
      return l ? { panelSn: l.panel.sn, slot: l.src.slot } : null;
    };

    // REPORTING CORES, GRID: each listed slot's gross AC intake over the reporting grid's own window, less the spans the
    // bridge metered the slot over. It books only at a rollup where both windows it must not cross advanced: Grid Import
    // (Home)'s (in a panel gap the slots have no row, and its merged window is booked once) and the bridge's (a held or failed
    // bridge window comes back merged from the bridge's watermark, and any slot's dark instant inside it starts a bridge
    // window there), so the reporting watermark never passes the bridge's and no later bridge window reaches back into a
    // span booked here. Within the window, each slot is booked over exactly the parts its bridge windows leave
    // (spansOutside): a Core that went dark inside it up to the bridge's window, a Core inside the dwell to the bridge's
    // watermark, a Core back from dark from the bridge's last window on. One listing per Core (connectedSourceListings), as
    // the bridge meters it.
    const reportingBooks = ghAdvanced && dark != null;
    let reportingBookedWh = 0;
    let outletsWh = 0;
    let noOutletWh = 0;
    if (reportingBooks) {
      // The watermark is the reporting row's ts, unless Grid Import (Home) advanced past these rows' last write (an older
      // release ran, or a write failed): that span is not booked, as for every part of the two counters.
      const since = reportingRow.ts > 0 && gridRow.ts >= x.ghBefore.ts ? reportingRow.ts : x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts;
      debug.reporting.gridSinceMs = since;
      // The bridge's spans that end at or before the reporting watermark are past: no reporting window starts before it.
      // After a failed write `since` starts at Grid Import (Home)'s watermark, past the reporting watermark, which moves
      // there only when a write commits (this rollup's, or a held one's: skipTo below), so a span is kept until it does.
      const past = Math.min(since, reportingRow.ts);
      for (const [k, spans] of bridgedSpans) {
        const kept = spans.filter(([, e]) => e > past);
        if (kept.length > 0) bridgedSpans.set(k, kept);
        else bridgedSpans.delete(k);
      }
      let reportingGridWh = 0;
      /** The slots with a reporting window this rollup: every listing was evaluated, so a slot not among them has none. */
      const reportingNow = new Set<string>();
      for (const { panel, src } of listings) {
        const sn = src.sn as string;
        if (devices[sn] == null) continue;
        if (members.size > 0 && !members.has(sn)) continue;
        const k = `${panel.sn}#${src.slot}`;
        // The window's parts the bridge did not meter the slot over: with the bridge's windows they partition the window. An
        // own-meter window is among the bridge's (its slot has no reading there, and no grid is booked for it: 'own-grid').
        const parts = spansOutside(bridgedSpans.get(k) ?? [], since, now);
        if (parts.length === 0) continue;
        reportingNow.add(k);
        const pts = energyPoints(panel.sn, `src${src.slot}_w`, parts[0][0] - LIFETIME_ROLLUP_LOOKBACK_MS, now);
        // v1.216.2 (review rv4-docs-2) — the Core's own meters over the same parts, one device and one clock: its own outlets'
        // load its PV did not cover, up to its own AC input at each step (v1.216.3, review rv5-outlets-1: load its battery
        // fed is not intake), passed through from the intake and never entered the packs (outletsUncovered). The two clocks
        // meet only as window energies, part by part: grid = max(0, intake − the intake over spans where the Core reports
        // with no total_out reading (its outlets not known there: no grid, an understatement, never the gross intake) − that
        // load, up to the intake over the spans with a reading). A span with no reading of its own at all is one where the
        // Core is dark (it came back inside this window; the bridge's windows end at the rollup before): its gross AC intake
        // is booked as grid there, as before v1.216.2, its outlets not seen (review rv5-outlets-3). The part's intake is
        // integrated whole (sub-spans are not additive across a row gap): the sub-spans only size what is taken off it.
        const ownFrom = parts[0][0] - LIFETIME_ROLLUP_LOOKBACK_MS;
        const own = { pv: energyPoints(sn, 'pv_total', ownFrom, now), acOut: energyPoints(sn, 'ac_out', ownFrom, now), totalOut: energyPoints(sn, 'total_out', ownFrom, now), acIn: energyPoints(sn, 'ac_in', ownFrom, now) };
        const inOver = (spans: ReadonlyArray<[number, number]>): number => spans.reduce((a, [x, y]) => a + slotAcEnergy(pts, x, y).acInWh, 0);
        const ac = { gridWh: 0, coverageMs: 0, outletsWh: 0, missingMs: 0, missingInWh: 0 };
        for (const [a, b] of parts) {
          const part = slotAcEnergy(pts, a, b);
          ac.coverageMs += part.coverageMs;
          const o = outletsUncovered(own.pv, own.acOut, own.totalOut, own.acIn, a, b);
          const known = o.known.length === 1 && o.known[0][0] === a && o.known[0][1] === b ? part.acInWh : o.wh > 0 ? inOver(o.known) : 0;
          const missingIn = inOver(o.missing);
          const outlets = Math.min(o.wh, known);
          ac.gridWh += Math.max(0, part.acInWh - missingIn - outlets);
          ac.outletsWh += outlets;
          ac.missingInWh += missingIn;
          ac.missingMs += o.missing.reduce((x, [m, n]) => x + n - m, 0);
        }
        const slotGridWh = ac.gridWh;
        gridEntries.push({ panelSn: panel.sn, slot: src.slot, gridWh: slotGridWh, sinceMs: parts[0][0], reporting: true });
        reportingGridWh += slotGridWh;
        outletsWh += ac.outletsWh;
        noOutletWh += ac.missingInWh;
        const label = bridgeSlotLabel(devices, panel.sn, src.slot);
        if (ac.coverageMs <= 0) {
          sourcesEpisodes.note('reporting-unmetered', k, now, label,
            `battery sources: ${label} — no slot reading over the window while its Core reports: no grid is booked for it while that lasts`);
        } else {
          sourcesEpisodes.close('reporting-unmetered', k, (e) => `battery sources: ${label} — the slot is metered again; ${e.rollups} rollup(s) booked no grid for it`);
        }
        // Only a span with intake shows what the missing reading cost; a window with no such span ends the episode.
        if (ac.missingMs > 0 && ac.missingInWh > SOURCES_EPS_WH) {
          sourcesEpisodes.note('reporting-no-outlet', k, now, label,
            `battery sources: ${label} — no total output reading of its Core's own for ${Math.round(ac.missingMs / 60_000)} min while it reports: the slot's AC intake then (${sourcesKwh(ac.missingInWh)} kWh) is not booked as grid while that lasts (what its own outlets took of it is not known)`,
            ac.missingInWh);
        } else if (ac.missingMs <= 0) {
          sourcesEpisodes.close('reporting-no-outlet', k, (e) => `battery sources: ${label} — its Core's total output reads again; ${e.rollups} rollup(s) booked no grid for the slot's intake without it (${sourcesKwh(e.wh)} kWh)`);
        }
      }
      for (const k of sourcesEpisodes.keys('reporting-unmetered')) {
        if (!reportingNow.has(k)) sourcesEpisodes.close('reporting-unmetered', k, (e) => `battery sources: ${e.label} — no reporting Core's window at the slot now; ${e.rollups} rollup(s) booked no grid for it`);
      }
      for (const k of sourcesEpisodes.keys('reporting-no-outlet')) {
        if (!reportingNow.has(k)) sourcesEpisodes.close('reporting-no-outlet', k, (e) => `battery sources: ${e.label} — no reporting Core's window at the slot now; ${e.rollups} rollup(s) booked no grid for the slot's intake without its Core's total output (${sourcesKwh(e.wh)} kWh)`);
      }
      debug.reporting.gridWh = reportingGridWh;
      debug.reporting.outletsWh = outletsWh;
      debug.reporting.noOutletWh = noOutletWh;
    }

    // REPORTING CORES, SOLAR: over PV Production's own window for each Core whose PV it counted, a Core in Battery Energy
    // In's set (its packs counted), listed at a slot or not. A Core inside the dwell (no reading of its own, not yet
    // metered by the bridge) is cut at its last reading: PV Production still counts its held value, this does not.
    let solarWh = dark?.solarWh ?? 0;
    if (pvAdvanced) {
      let reportingSolar = 0;
      let counted = 0;
      let notListed = 0;
      for (const w of x.pvWindows) {
        if (members.size > 0 && !members.has(w.sn)) continue;
        const o = offline.get(w.sn);
        const until = o != null && !o.bridged && !x.ownInstead.has(w.sn)
          ? Math.min(w.untilMs, Math.max(w.sinceMs, o.offlineSinceMs ?? w.sinceMs))
          : w.untilMs;
        const l = listingOf.get(w.sn);
        counted += 1;
        if (l == null) notListed += 1;
        if (until <= w.sinceMs) continue;
        const from = w.sinceMs - LIFETIME_ROLLUP_LOOKBACK_MS;
        const pv = energyPoints(w.sn, 'pv_total', from, now);
        const into = pvIntoPackWh(pv, energyPoints(w.sn, 'ac_out', from, now), energyPoints(w.sn, 'total_out', from, now), w.sinceMs, until);
        reportingSolar += reportingCoreSolar({
          pvBookedWh: integrateWh(pv, w.sinceMs, until).wh,
          pvIntoPackWh: into.wh,
          sunDown: !sunUp(w.sinceMs, site) && !sunUp(until, site),
        });
        const label = l ? bridgeSlotLabel(devices, l.panel.sn, l.src.slot) : 'a Core not listed at a panel slot';
        // A Core's episode read back at start is under its slot: it is this Core's once the Core is listed there.
        if (l) sourcesEpisodes.rekey('no-out', `${l.panel.sn}#${l.src.slot}`, w.sn);
        if (into.noOutMs > 0) {
          sourcesEpisodes.note('no-out', w.sn, now, label,
            `battery sources: ${label} — PV with no output reading of its Core's own for ${Math.round(into.noOutMs / 60_000)} min: that PV is not booked as solar while that lasts`);
        } else if (into.coveredMs > 0) {
          // Only a window with PV shows whether the output readings are there.
          sourcesEpisodes.close('no-out', w.sn, (e) => `battery sources: ${label} — its Core's output readings are back; ${e.rollups} rollup(s) had PV with none`);
        }
      }
      if (notListed > 0) {
        sourcesEpisodes.note('not-listed', '', now, `${notListed} Core(s)`,
          `battery sources: ${notListed} Core(s) whose PV is counted are not listed at a panel slot: their solar is booked from their own meters, and no grid is booked for them while that lasts`);
      } else if (counted > 0) {
        sourcesEpisodes.close('not-listed', '', (e) => `battery sources: every Core whose PV is counted is listed at a panel slot again; ${e.rollups} rollup(s) booked no grid for the unlisted`);
      }
      debug.reporting.solarWh = reportingSolar;
      solarWh += reportingSolar;
    }

    // THE CAP, per panel (v1.216.4, review rv6): where the main reads over the span, the slots' grid together never
    // exceeds an import Grid Import (Home) counted for the panel's main, a difference of its running total (`ghCum`, a
    // missing one 0) from a base. The base is the total the last booking left (or a skipTo, below) while the rows are
    // level with Grid Import (Home) and the watermark is the one it was written at: the cap is what Grid Import (Home)
    // counted since. Otherwise (the rows behind, or no valid base) it is the total before this rollup: the cap is what
    // Grid Import (Home) counted this rollup, a rollup that books drops a dark window held from before its watermark
    // (booked by neither path, logged once with its grid when the write commits: the import counted for it is not known;
    // only windows held under the current reporting watermark are seen, so older ones are lost without that line),
    // and the rest is held to this rollup's import, which can cut a dark slot's own grid. Either way, where the main reads
    // over the span, the bookings never exceed what Grid Import (Home) counted since the last booking. That is not a bound
    // on the main's import over the windows booked (review rv7): a failed write at a rollup where Grid Import (Home)
    // paused leaves the rows level and the base valid, so grid held from before it can be booked under a count that takes
    // in the failed window's import. Where the main reads over the entries' own span, its import there only lowers the
    // cap; with no reading of the main over the span, the slots' grid is booked without the check. Grid is booked only
    // where Grid Import (Home) advanced: while it holds, the dark slots' grid is held, uncapped (`held`), for the rollup
    // that books the reporting grid, which caps it with its own entries or drops it (above). Intake above the cap is cut,
    // totalled, and never booked as solar. Where it came from is not known (v1.216.6): energy from another Core or PV crossing
    // the panel's bus, a step in the charge that the slot readings and the main's reading place at different moments (the
    // likely cause of the 2026-12-15 02:51 cut of 0.074 kWh: one panel, every Core charging, at night, as the force-charge
    // switched on), or, after a failed write, a dark slot's own grid (above).
    // It is not booked back: where the slot readings over-state the step, that would over-count grid. A panel with no
    // slot window this rollup was not evaluated: its episodes stay as they are. After a return from v1.216.0–v1.216.1,
    // the cap is also less what that release booked over the span at rollups that held the reporting grid
    // (battery_sources_booked, read at start and dropped at the next booking).
    const byPanel = new Map<string, SourcesGridEntry[]>();
    const heldNow: PendingGrid[] = [];
    for (const e of gridEntries) {
      if (!ghAdvanced) {
        if (e.reporting !== true && e.gridWh > 0) heldNow.push({ panelSn: e.panelSn, slot: e.slot, markTs: reportingRow.ts, sinceMs: e.sinceMs, untilMs: now, wh: e.gridWh, pvOutWh: e.pvOutWh ?? 0 });
        continue;
      }
      const list = byPanel.get(e.panelSn) ?? [];
      list.push(e);
      byPanel.set(e.panelSn, list);
    }
    debug.heldGridWh = heldNow.reduce((a, h) => a + h.wh, 0);
    const fromBase = capValid && !rowsBehind;
    const capFrom = fromBase ? capBase!.wh : x.ghCumBefore;
    const heldBooked = new Map<string, number>();
    let droppedWh = 0;
    if (reportingBooks) {
      for (const h of heldBefore) {
        if (!fromBase && h.sinceMs < x.ghBefore.ts) {
          droppedWh += h.wh;
          continue;
        }
        const list = byPanel.get(h.panelSn) ?? [];
        list.push({ panelSn: h.panelSn, slot: h.slot, gridWh: h.wh, sinceMs: h.sinceMs, pvOutWh: h.pvOutWh });
        byPanel.set(h.panelSn, list);
        heldBooked.set(h.panelSn, (heldBooked.get(h.panelSn) ?? 0) + h.wh);
      }
    }
    debug.droppedGridWh = droppedWh;
    let gridWh = 0;
    let cutWh = 0;
    let capSkipped = 0;
    for (const [sn, es] of byPanel) {
      const label = sourcesPanelLabel(panels, sn);
      // The slots' grid before the check (review rv5-docs-5): a reporting slot's intake less its Core's outlets' share and
      // less the intake over spans with no total_out reading, a dark slot's split grid, and the held dark windows.
      const gridBeforeCapWh = es.reduce((a, e) => a + e.gridWh, 0);
      const cutClose = (e: { wh: number; rollups: number }): string =>
        `battery sources: ${label} — no intake above the panel's grid import this rollup; ${sourcesKwh(e.wh)} kWh cut over ${e.rollups} rollup(s)`;
      if (!(gridBeforeCapWh > 0)) {
        // No AC intake at the slots: nothing exceeds the panel's import, whether or not its main reads.
        sourcesEpisodes.close('cut', sn, cutClose);
        continue;
      }
      const spanStart = Math.min(...es.map((e) => e.sinceMs));
      const main = integrateWh(energyPoints(sn, 'grid_home_w', spanStart - LIFETIME_ROLLUP_LOOKBACK_MS, now), spanStart, now);
      const panelGridWh = main.samples > 0 ? Math.max(0, main.wh) : null;
      const importWh = Math.max(0, (ghCum.get(sn) ?? 0) - (capFrom.get(sn) ?? 0));
      // After a return from v1.216.0–v1.216.1: the grid it booked at rollups that held the reporting grid, over the part
      // of the span its windows cover (pro rata), used part of that import, and is taken off, as that release did.
      const legacyWh = (legacyBooked.get(sn) ?? []).reduce((a, h) => {
        const overMs = Math.min(h.untilMs, now) - Math.max(h.sinceMs, spanStart);
        return a + (overMs > 0 && h.untilMs > h.sinceMs ? (h.wh * overMs) / (h.untilMs - h.sinceMs) : 0);
      }, 0);
      const capWh = panelGridWh == null ? null : Math.max(0, Math.min(panelGridWh, importWh) - legacyWh);
      const cap = capPanelGrid(es.map((e) => e.gridWh), capWh);
      gridWh += cap.booked.reduce((a, b) => a + b, 0);
      reportingBookedWh += cap.booked.reduce((a, b, i) => a + (es[i].reporting === true ? b : 0), 0);
      debug.panels.push({ label, gridBeforeCapWh, panelGridWh, importWh, heldWh: heldBooked.get(sn) ?? 0, cutWh: cap.cutWh, skipped: cap.skipped });
      cutWh += cap.cutWh;
      if (cap.skipped) {
        // Without a reading of the main nothing is cut, and whether intake exceeded it is not known: the cut episode stays.
        capSkipped += 1;
        sourcesEpisodes.note('cap-skipped', sn, now, label,
          `battery sources: ${label} — no reading of the panel's grid import over the window: the slots' grid before the check (${sourcesKwh(gridBeforeCapWh)} kWh) is booked without it while that lasts`);
        continue;
      }
      sourcesEpisodes.close('cap-skipped', sn, (e) => `battery sources: ${label} — the panel's grid import reads again; ${e.rollups} rollup(s) booked the slots' intake unchecked`);
      if (cap.cutWh > 0) {
        const pvOutWh = es.reduce((a, e) => a + (e.pvOutWh ?? 0), 0);
        sourcesEpisodes.note('cut', sn, now, label,
          (e) => `battery sources: ${label} — the slots' grid before the check (${sourcesKwh(gridBeforeCapWh)} kWh) exceeds the panel's grid import (${sourcesKwh(capWh ?? 0)} kWh) this rollup: ${sourcesKwh(cap.cutWh)} kWh is cut from Battery Energy from Grid and not booked as solar (the readings do not say from where: energy from another Core or solar crossing the panel, a step in the charge that the slots and the main read at different moments, or, after a failed write, a dark slot's own grid; the dark slots' output solar served: ${sourcesKwh(pvOutWh)} kWh); ${sourcesKwh(e.wh)} kWh cut over ${e.rollups} rollup(s) since ${new Date(e.sinceMs).toISOString()}`,
          cap.cutWh, SOURCES_CUT_LOG_WH);
      } else {
        sourcesEpisodes.close('cut', sn, cutClose);
      }
    }

    // Bug detector: solar never exceeds what PV Production booked in the same rollup.
    const pvIncWh = pvAfter.wh - x.pvBefore.wh;
    if (solarWh > pvIncWh + 1) {
      sourcesEpisodes.note('solar-over-pv', '', now, 'solar',
        `battery sources: BUG — Battery Energy from Solar would add ${sourcesKwh(solarWh)} kWh where PV Production added ${sourcesKwh(pvIncWh)} kWh`);
    } else {
      sourcesEpisodes.close('solar-over-pv', '', (e) => `battery sources: Battery Energy from Solar is within PV Production again after ${e.rollups} rollup(s)`);
    }

    gridWh = Math.max(0, gridWh);
    solarWh = Math.max(0, solarWh);
    // v1.216.1 (review rv4 P1) — the rows fell behind Grid Import (Home) (an older release ran, or a write or the split
    // failed) and this rollup holds the reporting grid: its write sets the rows' ts to now, which erases that evidence
    // (`since` above), so the same write moves the reporting watermark to where the next window would have started, Grid
    // Import (Home)'s watermark before this rollup. The span it passes is booked by neither path, as for every part of the
    // two counters.
    const skipTo = !reportingBooks && reportingRow.ts > 0 && gridRow.ts < x.ghBefore.ts && reportingRow.ts < x.ghBefore.ts ? x.ghBefore.ts : null;
    const reportingNext = reportingBooks ? { wh: reportingRow.wh + Math.max(0, reportingBookedWh), ts: now } : skipTo != null ? { wh: reportingRow.wh, ts: skipTo } : null;
    // v1.216.2 — what the cap's records become. Grid booked (the reporting grid books, with the held windows not dropped):
    // the base is Grid Import (Home)'s total now, and nothing is held. The watermark moved on (skipTo): the base is the
    // total as it stood at the new watermark (v1.216.3, review rv5-docs-1: never the older base, whose span covers the
    // failed write's window), and the held grid is kept under the new watermark: when it is booked, a window of it from
    // before then is held, with the rest, to the import since the new watermark (v1.216.4: never more than that import).
    // Otherwise both stay, with this rollup's held grid added.
    const capNext = reportingBooks
      ? { base: { markTs: now, wh: ghCum }, pending: [] as PendingGrid[], booked: true }
      : skipTo != null
        ? { base: { markTs: skipTo, wh: x.ghCumBefore }, pending: [...heldBefore, ...heldNow].map((h) => ({ ...h, markTs: skipTo })), booked: false }
        : { base: null, pending: [...heldBefore, ...heldNow], booked: false };
    if (write(gridRow.wh + gridWh, solarRow.wh + solarWh, reportingNext, capNext)) {
      debug.state = 'booked';
      debug.gridWh = gridWh;
      debug.solarWh = solarWh;
      if (droppedWh > 0) log(`battery sources: the dark slots' grid held from before Grid Import (Home)'s last update (${sourcesKwh(droppedWh)} kWh) is not booked: the import Grid Import (Home) counted for it is not known (since it was held, the rows fell behind Grid Import (Home): a write failed, the split stopped, an older release ran or the clock stepped back; or the cap's base was not valid)`);
      sourcesSinceBoot.grid += gridWh;
      sourcesSinceBoot.solar += solarWh;
      sourcesSinceBoot.notSplit.inferredBesideIntake += dark?.unattributed.reduce((a, u) => a + u.wh, 0) ?? 0;
      sourcesSinceBoot.notSplit.cut += cutWh;
      sourcesSinceBoot.notSplit.ownGrid += dark?.own.reduce((a, o) => a + o.inWh, 0) ?? 0;
      sourcesSinceBoot.notSplit.noOutlet += noOutletWh;
      sourcesSinceBoot.capSkippedRollups += capSkipped;
    }
  };

  /**
   * Roll up watt-based lifetime metrics from the samples table. Each metric
   * accumulates integrate(samples, watermark, now); battery counters come
   * from the BMS. Designed to be cheap enough to run every minute, but the
   * default cadence is 5 min.
   */
  const rollupLifetime = () => {
    const now = Date.now();
    const snap = store.get();
    const contributors = buildContributors(snap, 'rollup', now);

    // v1.188.1 — the energy bridge's window first (energyBridge.ts): its PV joins fleet_pv_wh and
    // its slot AC input joins fleet_grid_import_wh below (the dark Cores' own contributors count
    // only up to the instant each went offline, buildContributors), its battery energy accumulates
    // in its own rows, and it marks the dark Cores' held packs before the BMS pass further down
    // reads the markers. Isolated: a bridge failure is logged and every other counter still advances.
    let br: BridgeRollupResult | null = null;
    // v1.207.0 — the bridge's capacity tracker is asked for every panel's connected Cores at each rollup, dark slot or not,
    // and measures those that are listed online and deliver a reading (bridgeMeasurableCores): the next dark span starts
    // from the ratio measured at the last such rollup. It logs nothing and resolves no slot's capacity.
    for (const p of allShp2s(snap.devices)) bridgeCoreRatios(snap.devices, p.sn, now);
    try {
      br = energyBridge.rollup(snap, now);
      lastBridgeError = null;
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg !== lastBridgeError) log(`recorder: energy bridge rollup failed (${msg}) — the other lifetime counters advance without it; Battery Energy from Grid / from Solar book nothing for dark slots meanwhile, and from Grid books no reporting Core's intake until a bridge rollup succeeds, then that span once`);
      lastBridgeError = msg;
    }
    // v1.190.2 — the windows the bridge just booked, per Core, for the Today card (bridge_ledger).
    // Isolated: a failed write costs the card those windows, never a counter.
    if (br) {
      try {
        recordBridgeLedger(bridgeLedgerRows(br));
        lastLedgerError = null;
      } catch (e: any) {
        const msg = String(e?.message ?? e);
        if (msg !== lastLedgerError) log(`recorder: energy bridge ledger write failed (${msg}) — the Today card misses this window's bridged energy; the lifetime counters are unaffected`);
        lastLedgerError = msg;
      }
    }
    // v1.188.1 (review) — a dark Core whose own readings arrive again before it hands back (a marked
    // Core the cloud still lists offline, its MQTT data back) is cut at its dark instant so the
    // bridge's slot figure stands for it. Where the bridge could book nothing for its slot this
    // window (no slot row: the panel reading not fresh), its own measured pv_total / ac_in rows count
    // instead (the bridge books its own pack meters: BridgeSlotWindow.own): the gate wrote them as
    // readings, and nothing else counts the window.
    const ownInstead = new Set<string>();
    for (const w of br?.slots ?? []) {
      if (w.own === true) ownInstead.add(w.sn);
    }
    /** v1.188.1 (review) — the bridge held its window (a dark slot's rows are in a gap the next
     *  window can bridge): the two counters it adds to hold with it, so the next rollup integrates
     *  the Cores' own rows and the bridge's slots over the same span. */
    const bridgeHeld = br?.held === true;

    // v1.216.0 — what Battery Energy from Grid / from Solar ride on (bookBatterySources): PV Production's and Grid Import
    // (Home)'s rows before this rollup, and PV Production's contributor windows as the loop below books them.
    const pvBefore = readLifetime('fleet_pv_wh');
    const ghBefore = readLifetime('fleet_grid_home_wh');
    const ghCumBefore = new Map(ghCum);
    const pvWindows: Array<{ sn: string; sinceMs: number; untilMs: number }> = [];

    // Watt-integrated metrics — fleet + per-circuit keys.
    const wattKeys = Object.keys(contributors); // fleet_pv/load/grid + circuit_<N>
    for (const key of wattKeys) {
      const prev = readLifetime(key);
      // On first run (ts === 0) start the watermark 60 s back so we don't try
      // to integrate the whole history (which would be huge and rotational).
      const since = prev.ts === 0 ? Math.max(now - 60_000, 0) : prev.ts;
      if (since >= now) continue;
      const bridgeShare = key === 'fleet_pv_wh' || key === 'fleet_grid_import_wh';
      if (bridgeHeld && bridgeShare) continue;
      let addedWh = 0;
      let holdWindow = false;
      /** v1.216.2 — Grid Import (Home)'s increment for each panel's main (its running totals, bookBatterySources' cap). */
      const perPanelWh = new Map<string, number>();
      for (const c of contributors[key] ?? []) {
        // v1.188.1 — a Core handed to the energy bridge counts only up to the hand-off instant
        // (unless the bridge booked nothing for it this window and its own readings arrive).
        const until = c.untilMs === undefined || ownInstead.has(c.sn) ? now : c.untilMs === null ? since : Math.min(now, c.untilMs);
        if (until <= since) continue;
        if (key === 'fleet_pv_wh') pvWindows.push({ sn: c.sn, sinceMs: since, untilMs: until });
        // v1.12.0 (review F9) — fetch from `since - lookback` so integrateWh gets the
        // pre-window boundary sample; it still integrates only [since, until].
        // v1.188.1 — with a held panel's reading restated across a gap the gate explains (energyPoints).
        const pts = energyPoints(c.sn, c.metric, since - LIFETIME_ROLLUP_LOOKBACK_MS, now);
        const r = integrateWh(pts, since, until);
        addedWh += r.wh;
        if (key === 'fleet_grid_home_wh') perPanelWh.set(c.sn, (perPanelWh.get(c.sn) ?? 0) + r.wh);
        // v1.188.1 (review) — a panel counter (Panel Load, Grid Import (Home), each circuit) whose
        // series has NO row in this window HOLDS its watermark while the gap can still be bridged:
        // the recorder writes no row while the panel's reading is held (a cloud shadow, a quota
        // stall: heldSamples.projectionRecordable), and integrateWh gives a window with no row 0 Wh,
        // so every 5-min window inside such a gap was lost for good from a total_increasing counter
        // (an 8 kW night charge: ~0.67 kWh of grid import per window). Held, the next window
        // integrates across the gap: a gap of up to 10 min from the rows on both sides (integrateWh's
        // rule), and one the gate explains — the panel watched through it and held, not absent — of
        // up to HELD_ENERGY_BRIDGE_MAX_MS with the held reading restated (energyPoints), as v1.188.0
        // booked it. A longer gap is not bridged: the next window books 0 for it. Judged per
        // contributor (each panel), so a live second panel's rows do not release a held one's window.
        if (!bridgeShare && r.samples === 0) {
          let lastBefore = -Infinity;
          for (const p of pts) if (p.ts < since && p.ts > lastBefore) lastBefore = p.ts;
          if (lastBefore > -Infinity && (now - lastBefore < LIFETIME_ROLLUP_LOOKBACK_MS || heldGaps.open(c.sn, lastBefore, now))) holdWindow = true;
        }
      }
      if (holdWindow) continue;
      // v1.188.1 — the bridged dark Cores' share, metered at the panel (never negative).
      if (br && key === 'fleet_pv_wh') addedWh += br.pvWh;
      if (br && key === 'fleet_grid_import_wh') addedWh += br.gridImportWh;
      // Negative values are physically impossible for the metrics we track
      // (PV / load / grid-in / circuits); clamp to zero so a transient sign
      // flip from a bad sample can't decrement the lifetime counter.
      if (addedWh < 0) addedWh = 0;
      if (key === 'fleet_grid_home_wh') writeGridHomeWithCum(() => writeLifetime(key, prev.wh + addedWh, now), perPanelWh);
      else writeLifetime(key, prev.wh + addedWh, now);
    }

    // v1.216.0 — Battery Energy from Grid / from Solar, from the windows just booked. Isolated: a failure is logged once
    // per message and books nothing (neither row advances); every counter above has advanced without it. v1.216.3 (review
    // rv5-ep-2): the episodes move on only with a write that commits; otherwise they stay as the last one left them, and
    // the rollup's episode lines are not logged.
    sourcesCommitted = false;
    sourcesEpisodes.hold();
    try {
      bookBatterySources({ snap, now, br, ownInstead, pvWindows, pvBefore, ghBefore, ghCumBefore });
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      if (msg !== lastSourcesError) log(`battery sources: the split failed (${msg}) — Battery Energy from Grid and from Solar book nothing for this window`);
      lastSourcesError = msg;
      lastSourcesDebug = { ...(lastSourcesDebug ?? emptySourcesDebug(now)), atMs: now, state: 'failed', gridWh: 0, solarWh: 0, lastError: msg };
    } finally {
      sourcesEpisodes.release(sourcesCommitted);
    }

    // BMS-sourced battery counters — store max(BMS, persistedFloor). rollup:true so
    // the v0.81.0 reconnect re-baseline advances its suspect streak on THIS periodic
    // cadence only (getLifetimeTotals mutates on reads but must NOT drive the streak).
    // v1.96.0 — MEMBERSHIP ROLLOVER RE-SEED (below). v1.188.1 (review) — the change is judged before
    // the BMS pass, so a change not yet sustained keeps the accepted set's Cores in it (bmsMembersOf).
    const membershipFp = [...sourceSnsOf(snap)].sort().join(',');
    const membershipChanged = membershipFp !== '' && bmsMembershipFp !== null && membershipFp !== bmsMembershipFp;
    pendingMembership = membershipChanged
      ? { fp: membershipFp, rollups: pendingMembership?.fp === membershipFp ? pendingMembership.rollups + 1 : 1 }
      : null;
    let bms = computeBmsBatteryTotals(snap, { rollup: true });
    // v1.96.0 — MEMBERSHIP ROLLOVER RE-SEED.
    //
    // The emitted counters are a monotone high-water floor, which is right while
    // the pool is stable but wrong the moment its membership changes: when Core 3
    // left the SHP2 source list on 2026-08-20 its five packs dropped out of the
    // live sum, leaving the live value ~904 kWh BELOW the pinned floor. The
    // emitted `fleet_battery_charge_wh` / `_discharge_wh` then read flat for an
    // estimated ~35 days with no log line and no alert while the live sum slowly
    // caught back up. v0.9.74 already established the fix shape for the ONE-TIME
    // SHP2-filter rollover; membership can change again, so this keys on a
    // fingerprint of the source set rather than a one-shot marker file.
    //
    // HA's `state_class: total_increasing` treats the resulting step DOWN as a
    // meter reset, which is the honest reading: the series is now measuring a
    // different set of batteries.
    // v1.193.0 — it was not: HA books the WHOLE post-step reading again at a step below 90 % of
    // the last one (about 12,043 kWh of Battery Energy In by 2026-09-07), and a step up (a Core
    // joining with its packs' history) as energy. The floors still re-seed against the new set; the
    // published counters continue from their last values, the difference carried as a basis shift
    // (lifetime_basis) written with the floors in one transaction below.
    // v1.103.0 — append to the timestamped history on EVERY rollup, not only on
    // a detected change. `recordMembership` is idempotent (it no-ops when the
    // fingerprint matches the newest entry), and recording the STATE rather than
    // the EVENT is what makes the first entry appear on a stable plant at all —
    // the same trap that made v1.96.0/v1.97.0's floor repair unreachable.
    // v1.196.0 — with the panel's slot table, which tells a like-for-like swap from an addition
    // (the forecast-skill hindcast scores a day before a swap on that day's Cores), and confirmed
    // only by a fresh reading of every panel (shp2ReadbackFresh): a cloud-offline panel keeps its
    // last projection verbatim, so its fingerprint says who WAS in the pool, not who is.
    const panelsFresh = allShp2s(snap.devices).every((panel) => shp2ReadbackFresh(panel, now));
    if (recordMembership(membershipHistory, membershipFp, now, connectedSlotMap(snap.devices), panelsFresh)) {
      saveMembershipHistory(MEMBERSHIP_HISTORY_PATH, membershipHistory);
    }
    const sustained = pendingMembership != null && pendingMembership.rollups >= MEMBERSHIP_SUSTAINED_ROLLUPS;
    if (membershipChanged && !sustained && pendingMembership?.rollups === 1) {
      log(
        `recorder: v1.188.1 SHP2 pool membership reads ${membershipFp} (was ${bmsMembershipFp}) — the lifetime battery floors ` +
        `are re-seeded only once the change holds for ${MEMBERSHIP_SUSTAINED_ROLLUPS} rollups; until then the battery sum keeps ` +
        `the accepted set (a Core that left stays in it; a Core that joined counts from the re-seed)`,
      );
    }
    if (membershipFp !== '' && membershipFp !== bmsMembershipFp && (bmsMembershipFp === null || sustained)) {
      if (bmsMembershipFp !== null) {
        // The change is sustained: the live sum over the NEW set (the pass above still carried the
        // Cores that left, and left out the Cores that joined).
        // v1.193.0 — what was published continues: c0/d0 are the old pool's floors as this rollup
        // would have ratcheted them (the pass above), the basis the published value stands on; the
        // shift is that basis less the new pool's sum, negative when a joiner's history raises it.
        // The accepted set moves BEFORE the recompute: bmsMembersOf sums the accepted set alone.
        const fp0 = bmsMembershipFp;
        const c0 = Math.max(bmsChargeFloor, bms.chargeWh), d0 = Math.max(bmsDischargeFloor, bms.dischargeWh);
        bmsMembershipFp = membershipFp;
        pendingMembership = null;
        bms = computeBmsBatteryTotals(snap);
        bmsChargeFloor = bms.chargeWh;
        bmsDischargeFloor = bms.dischargeWh;
        const shifted = shiftBattery(c0 - bmsChargeFloor, d0 - bmsDischargeFloor, now, 'membership change');
        log(
          `recorder: v1.96.0 SHP2 pool membership changed (${fp0 || '(none)'} -> ${membershipFp}) — ` +
          `re-seeding lifetime battery floors from the new live sum ` +
          `(charge ${c0.toFixed(0)} -> ${bms.chargeWh.toFixed(0)} Wh, ` +
          `discharge ${d0.toFixed(0)} -> ${bms.dischargeWh.toFixed(0)} Wh). ` +
          `v1.193.0 — the published Battery Energy In / Out continue from their last values ${shifted}.`,
        );
      }
      bmsMembershipFp = membershipFp;
      // v1.193.0 — committed with the floors and shifts it goes with (writeBatteryFloors, below): a
      // crash before the commit leaves the old roster, floors and shifts, so the next process
      // re-seeds the same change again. The file follows the commit.
      membershipFileFp = membershipFp;
    }
    // v1.98.0 — FLOOR/LIVE GAP INVARIANT, independent of the fingerprint.
    //
    // v1.96.0 keyed the re-seed solely on a CHANGE of the source-set fingerprint,
    // and recorded that fingerprint on its first observation without repairing.
    // Once written, `membershipFp === bmsMembershipFp` forever after, so the whole
    // branch — including v1.97.0's first-run repair bolted inside it — became
    // unreachable and the existing ~902 MWh freeze survived BOTH releases. Live
    // verification caught it twice.
    //
    // The property that actually matters is not "did membership change" but "does
    // the emitted floor still describe the batteries we are measuring". A floor
    // sitting far above the live sum for SUSTAINED rollups cannot be the transient
    // offline dip held-carry exists to smooth — held-carry keeps the live sum up
    // precisely so that gap never opens. So check the gap directly, require it to
    // persist, and repair at most once per process.
    const gapWh = Math.max(bmsChargeFloor - bms.chargeWh, bmsDischargeFloor - bms.dischargeWh);
    if (gapWh > RESEED_MIN_GAP_WH) sustainedFloorGapRollups += 1;
    else sustainedFloorGapRollups = 0;
    if (!floorGapRepaired && sustainedFloorGapRollups >= RESEED_SUSTAINED_ROLLUPS) {
      floorGapRepaired = true;
      // v1.193.0 — the floors re-seed; the published counters continue (a basis shift, never < 0
      // here: c0/d0 are at least the live sum).
      const c0 = Math.max(bmsChargeFloor, bms.chargeWh), d0 = Math.max(bmsDischargeFloor, bms.dischargeWh);
      bmsChargeFloor = bms.chargeWh;
      bmsDischargeFloor = bms.dischargeWh;
      const shifted = shiftBattery(c0 - bmsChargeFloor, d0 - bmsDischargeFloor, now, 'floor gap');
      log(
        `recorder: v1.98.0 lifetime battery floor sat ${(gapWh / 1000).toFixed(0)} kWh above the live sum for ` +
        `${sustainedFloorGapRollups} consecutive rollups — the floor describes a pool that no longer exists. ` +
        `Re-seeding (charge ${c0.toFixed(0)} -> ${bms.chargeWh.toFixed(0)} Wh, ` +
        `discharge ${d0.toFixed(0)} -> ${bms.dischargeWh.toFixed(0)} Wh). ` +
        `v1.193.0 — the published Battery Energy In / Out continue from their last values ${shifted}.`,
      );
    }
    if (bms.chargeWh > bmsChargeFloor) bmsChargeFloor = bms.chargeWh;
    if (bms.dischargeWh > bmsDischargeFloor) bmsDischargeFloor = bms.dischargeWh;
    // v0.45.0 — REMOVED the discharge≤charge clamp. accuChgMah/accuDsgMah are
    // COULOMB counters; over an OPEN window (v0.13.0 baseline → now) that ends
    // at a LOWER SoC than baseline (the pool sits at ~30% now), cumulative
    // discharge LEGITIMATELY exceeds cumulative charge. HA never requires in≥out
    // — it ingests fleet_battery_charge_wh and fleet_battery_discharge_wh as two
    // INDEPENDENT total_increasing sensors. The clamp protected no RTE sensor
    // (RTE = analytics.computeRoundTripEfficiency, windowed, with its own ≤100%
    // clamp). The old clamp pinned discharge to charge, freezing the true (~+45
    // kWh higher) battery-out total. We now emit both monotone floors UNCLAMPED.
    // The discharge floor steps up to its true value on the first post-deploy
    // rollup — a one-time, intended, honest correction to HA's battery-out tile.
    //
    // Informational (NOT a clamp): if discharge exceeds charge by a wide margin
    // log it ONCE per transition into the deficit state, worded as the EXPECTED
    // open-window deficit. bmsClampActive is reused purely as the transition
    // latch to keep this to one line, not a per-rollup spew.
    const deficitWh = bmsDischargeFloor - bmsChargeFloor;
    const inDeficit = deficitWh > 1000;
    if (inDeficit && !bmsClampActive) {
      log(`recorder: v0.45.0 lifetime battery discharge exceeds charge by ${deficitWh.toFixed(0)} Wh — EXPECTED for an open accumulation window ending below the baseline SoC (NOT a fault, NOT clamped; the two HA total_increasing sensors are independent)`);
    } else if (!inDeficit && bmsClampActive) {
      log(`recorder: v0.45.0 lifetime battery discharge no longer exceeds charge by >1000 Wh (charge=${bmsChargeFloor.toFixed(0)} discharge=${bmsDischargeFloor.toFixed(0)} Wh)`);
    }
    bmsClampActive = inDeficit;
    // v1.193.0 — the floors, the accepted roster and every changed basis shift in ONE transaction: a
    // floor re-seeded without its shift (or its roster) would publish a step at the next process.
    // The shifts are written as absolute values, so a failed commit is retried whole by the next
    // rollup (the in-memory floors and shifts stay consistent meanwhile). The roster file follows a
    // successful commit only, for a release before v1.193.0 (this one reads the row); a failed
    // write of it is retried after the next commit.
    if (writeBatteryFloors(now) && membershipFileFp !== null) {
      try {
        writeFileSync(BMS_MEMBERSHIP_PATH, JSON.stringify({ fp: membershipFileFp, at: new Date(now).toISOString() }), { mode: 0o644 });
        membershipFileFp = null;
      } catch { /* retried after the next commit; the committed row is the roster this release reads */ }
    }
    // v0.50.0 — piggyback the emit high-water persist on the 5-min rollup cadence
    // (NOT on the hot getLifetimeTotals path). Advisory: a failed write is logged
    // and ignored — the in-memory map stays authoritative for this process.
    persistEmitHighWater();
  };

  // Roll up every 5 min — fast enough that HA sees fresh totals each poll,
  // cheap enough that the integration query is bounded to one 5-min window.
  const LIFETIME_ROLLUP_INTERVAL_MS = 5 * 60 * 1000;
  const lifetimeTimer = setInterval(() => {
    try { rollupLifetime(); }
    catch (e: any) { log(`recorder: lifetime rollup failed ${e?.message ?? e}`); }
  }, LIFETIME_ROLLUP_INTERVAL_MS);
  lifetimeTimer.unref();
  // First rollup ~30 s after boot so the snapshot store has populated.
  setTimeout(() => {
    try { rollupLifetime(); }
    catch (e: any) { log(`recorder: lifetime initial rollup failed ${e?.message ?? e}`); }
  }, 30_000).unref();

  // v0.15.14 — last emitted total per key, for the jitter clamp below.
  // v0.50.0 — seeded from the persisted sidecar so the clamp keeps its baseline
  // across restarts (load is try/catch → empty on missing/corrupt). Seeded HERE,
  // before any getLifetimeTotals call can emit, so the very first post-restart
  // emit clamps against HA's last-recorded value rather than starting blind.
  const lifetimeEmitHighWater = loadEmitHighWater();

  /** Snapshot of every counter (fleet + per-circuit), including live integral past the watermark. */
  const getLifetimeTotals = (): Record<string, LifetimeTotals> => {
    const now = Date.now();
    const snap = store.get();
    const contributors = buildContributors(snap, 'read', now);
    const out: Record<string, LifetimeTotals> = {};
    const allKeys = allLifetimeKeys(snap);
    // Finding #29 — memoized across the loop below so the mutating BMS pack
    // pass (computeBmsBatteryTotals → computeBmsBatteryDetail) runs at most
    // ONCE per getLifetimeTotals() call instead of once per battery key.
    let bmsBatteryTotals: { chargeWh: number; dischargeWh: number } | undefined;
    // v1.188.1 — the energy bridge's battery rows ride on top of the BMS floors (see below).
    const bridgeTotals = energyBridge.totals();
    for (const key of allKeys) {
      const prev = readLifetime(key);
      const watermark = prev.ts === 0 ? now : prev.ts;
      let pendingWh = 0;
      // v1.188.1 — what the emitted total starts from: the persisted row, plus (battery keys) the
      // energy the panel bridge metered while a Core was dark. The bridge is NOT in the floors
      // or the fleet_battery_* rows: the v1.98.0 floor-gap check would read a bridged total over
      // 50 kWh as a floor for a pool that no longer exists, and step Home Assistant down.
      // v1.193.0 — a battery key starts from the in-memory floor, which is its row except after a
      // failed write (writeBatteryFloors): the floor and its basis shift then stay a matched pair
      // for this process, where the row would pair the old floor with the new shift.
      let persistedWh = prev.wh;
      if (key === 'fleet_battery_charge_wh') persistedWh = bmsChargeFloor + bridgeTotals.chargeWh;
      if (key === 'fleet_battery_discharge_wh') persistedWh = bmsDischargeFloor + bridgeTotals.dischargeWh;
      if (key === 'fleet_battery_charge_wh' || key === 'fleet_battery_discharge_wh') {
        // v0.45.0 — each battery counter emits persistedWh + max(0, liveBmsWh −
        // persisted), UNCLAMPED. The persisted value reflects the most-recent
        // rollup; the current snapshot (with offline-held carry) may read a hair
        // higher, so we add the live remainder. out > in is PHYSICAL for a
        // net-discharged window (coulomb counters over an open window ending
        // below baseline SoC) — the discharge counter is NOT pinned to charge.
        // Finding #29 — computeBmsBatteryTotals runs the mutating per-pack BMS
        // pass; both battery keys land in this branch on the SAME allKeys loop,
        // so memoize it lazily here rather than re-running the full pass (and
        // its unconditional-write side effects) a second time for the second key.
        if (!bmsBatteryTotals) bmsBatteryTotals = computeBmsBatteryTotals(snap);
        const liveBmsWh = key === 'fleet_battery_charge_wh' ? bmsBatteryTotals.chargeWh : bmsBatteryTotals.dischargeWh;
        const persisted = key === 'fleet_battery_charge_wh' ? bmsChargeFloor : bmsDischargeFloor;
        pendingWh = Math.max(0, liveBmsWh - persisted);
      } else if (watermark < now) {
        for (const c of contributors[key] ?? []) {
          // v1.188.1 — the same hand-off cut as rollupLifetime, applied at once (ownEnergyUntil).
          const until = c.untilMs === undefined ? now : c.untilMs === null ? watermark : Math.min(now, c.untilMs);
          if (until <= watermark) continue;
          // v1.12.0 (review F9) — same head-segment fix as rollupLifetime: fetch the
          // pre-watermark boundary sample so integrateWh's value-hold engages.
          // v1.188.1 — and the same series (energyPoints), so a read never shows what the rollup drops.
          const pts = energyPoints(c.sn, c.metric, watermark - LIFETIME_ROLLUP_LOOKBACK_MS, now);
          // v1.193.0 — up to the newest reading only. integrateWh holds the last reading forward to
          // `until`, and the next reading revises that span (down, after a load drop): 100 Wh at
          // 9 -> 1 kW across a 90 s row gap, 3.2 kWh across a 10-min silence at 19.2 kW. Up to the
          // newest reading the segments are the ones the next rollup integrates, and the rollup only
          // adds after them, so a read never shows more than the rollup keeps. The published value
          // lags the newest reading by at most one sample interval (`pts` is ascending).
          const newest = pts.length > 0 ? pts[pts.length - 1].ts : -Infinity;
          const readUntil = Math.min(until, newest);
          if (readUntil > watermark) pendingWh += integrateWh(pts, watermark, readUntil).wh;
        }
        if (pendingWh < 0) pendingWh = 0;
      }
      // v1.193.0 — the basis shift (lifetime_basis): what this counter has been carried by across a
      // change of what its row measures (a pool change, the floor-gap re-seed, an unexplained drop).
      // The battery pending above stays row-based, so the shift never enters it.
      const shiftWh = basisShift.get(key) ?? 0;
      persistedWh += shiftWh;
      // v0.15.14 — micro-dip clamp. v1.193.0 — the publish guard (guardLifetimeEmit): the emitted
      // value never falls below the last one emitted. A drop up to LIFETIME_HOLD_DIP_WH (every key;
      // v1.188.1 gave it to PV Production and Grid to Battery Charge) is held: the reading
      // re-estimated between rollups, pending energy the read path no longer sees (the backstop
      // behind the hand-off cut in buildContributors; a held panel's restated reading gone after a
      // restart). A larger drop has no known cause (the known ones are shifted where they happen): it
      // continues from the last value, the difference added to the shift and logged. HA read the
      // "genuine reset" this used to pass through as a meter reset and booked the whole reading again.
      const hw = lifetimeEmitHighWater.get(key);
      const readWh = persistedWh + pendingWh;
      // What is owed expires LIFETIME_OWED_WINDOW_MS after the last drop: it stays in the shift for
      // good, and a leftover that never comes back cannot hide a later drop's return.
      const owedNow = basisOwed.get(key);
      if (owedNow && now - owedNow.ts > LIFETIME_OWED_WINDOW_MS) {
        basisOwed.delete(key);
        basisDirty.set(key, { ts: now, reason: 'unexplained drop kept' });
        writeBasisDirty();
        log(
          `recorder: v1.193.0 lifetime counter ${key}: ${(owedNow.wh / 1000).toFixed(3)} kWh of an unexplained drop did not come back ` +
          `within ${LIFETIME_OWED_WINDOW_MS / 3_600_000} h — kept in its basis shift for good`,
        );
      }
      const g = guardLifetimeEmit(hw, readWh, LIFETIME_HOLD_DIP_WH, basisOwed.get(key)?.wh ?? 0);
      // No last value and no finite reading: the key is left out and its field publishes null.
      if (!Number.isFinite(g.emitWh)) continue;
      // A non-finite reading with a last value: that value again, nothing new.
      if (!Number.isFinite(readWh)) {
        out[key] = { persistedWh: g.emitWh, pendingWh: 0, watermarkMs: watermark, shiftWh, heldWh: 0 };
        continue;
      }
      let shift = shiftWh;
      if (g.verdict === 'returned') {
        // The unexplained drop came back: its shift is taken back, so the return is not booked as
        // energy on top of the value the drop was continued from.
        persistedWh += g.rebaseWh;
        shift = addBasisShift(key, g.rebaseWh, now, 'unexplained drop returned', g.rebaseWh);
        writeBasisDirty();
        // A leftover of up to the hold is taken back a reading at a time: logged once it is gone.
        if (-g.rebaseWh > LIFETIME_HOLD_DIP_WH || !basisOwed.has(key)) {
          log(
            `recorder: v1.193.0 lifetime counter ${key} climbed back ${(-g.rebaseWh / 1000).toFixed(3)} kWh of an unexplained drop — ` +
            `taken back off its basis shift, not published as energy; basis shift ${(shift / 1000).toFixed(3)} kWh`,
          );
        }
      }
      if (g.verdict === 'rebased') {
        persistedWh += g.rebaseWh;
        shift = addBasisShift(key, g.rebaseWh, now, 'unexplained drop', g.rebaseWh);
        writeBasisDirty();
        log(
          `recorder: v1.193.0 WARN lifetime counter ${key} read ${(readWh / 1000).toFixed(3)} kWh, ` +
          `${(g.rebaseWh / 1000).toFixed(3)} kWh below the ${(g.emitWh / 1000).toFixed(3)} kWh last published — ` +
          `continued from the last published value (Home Assistant reads a drop of 10 % or more as a meter reset); ` +
          `basis shift ${(shift / 1000).toFixed(3)} kWh`,
        );
        persistEmitHighWater();
      }
      const heldWh = g.emitWh - (persistedWh + pendingWh);
      pendingWh = g.emitWh - persistedWh;
      lifetimeEmitHighWater.set(key, g.emitWh);
      out[key] = { persistedWh, pendingWh, watermarkMs: watermark, shiftWh: shift, heldWh };
    }
    // v0.45.0 — REMOVED the emit-path discharge≤charge clamp. The two battery
    // counters are surfaced independently (each = persistedWh + max(0, liveBmsWh
    // − persisted)); out > in is physical for a net-discharged window and HA
    // ingests them as two independent total_increasing sensors. The per-key
    // publish guard (guardLifetimeEmit) and per-key lifetimeEmitHighWater above
    // are correct and retained — they protect each counter's own monotonicity
    // without coupling discharge to charge.
    return out;
  };

  /**
   * v0.45.0 — read-only diagnostics for the lifetime battery counters. Mirrors
   * the math getLifetimeTotals uses for the two battery keys but writes NOTHING:
   * computeBmsBatteryDetail({ mutate:false }) skips savePackBaseline /
   * savePackLastWh and the corrupt-read warn, and we read the floors (v1.193.0: the
   * in-memory ones, as getLifetimeTotals does) without ever calling writeLifetime. The lifetime_totals
   * table is byte/row-identical before and after this call.
   */
  const batteryLifetimeDebug = (): BatteryLifetimeDebug => {
    const snap = store.get();
    const detail = computeBmsBatteryDetail(snap, { mutate: false });
    // v1.193.0 — the in-memory floors, as getLifetimeTotals reads them (the rows except after a
    // failed write).
    const chargeRow = bmsChargeFloor;
    const dischargeRow = bmsDischargeFloor;
    // v1.188.1 — the emitted totals include the energy bridge's rows, as getLifetimeTotals does.
    // v1.193.0 — and each counter's basis shift (lifetime_basis).
    const bridge = energyBridge.debug(snap.devices, Date.now());
    const chargeShift = basisShift.get('fleet_battery_charge_wh') ?? 0;
    const dischargeShift = basisShift.get('fleet_battery_discharge_wh') ?? 0;
    const chargePersisted = chargeRow + bridge.chargeWh + chargeShift;
    const dischargePersisted = dischargeRow + bridge.dischargeWh + dischargeShift;
    // Emitted = persisted + max(0, liveBms − row), matching getLifetimeTotals (before its publish
    // guard, which holds a dip at the last value published).
    const chargePending = Math.max(0, detail.chargeWh - chargeRow);
    const dischargePending = Math.max(0, detail.dischargeWh - dischargeRow);
    // Raw unclamped floors: the in-memory floors advanced by rollups, lifted to
    // the live reading if the snapshot currently reads higher (never persisted here).
    const rawChargeFloorWh = Math.max(bmsChargeFloor, detail.chargeWh);
    const rawDischargeFloorWh = Math.max(bmsDischargeFloor, detail.dischargeWh);
    return {
      rawChargeFloorWh,
      rawDischargeFloorWh,
      emittedChargeWh: chargePersisted + chargePending,
      emittedDischargeWh: dischargePersisted + dischargePending,
      charge: { persistedWh: chargePersisted, pendingWh: chargePending, shiftWh: chargeShift },
      discharge: { persistedWh: dischargePersisted, pendingWh: dischargePending, shiftWh: dischargeShift },
      deficitWh: Math.max(0, rawDischargeFloorWh - rawChargeFloorWh),
      packs: detail.packs,
      offlineHeldMembers: detail.offlineHeldMembers,
      bridge,
      ...(lastSourcesDebug ? { batterySources: { ...lastSourcesDebug, episodes: sourcesEpisodes.list(), sinceBootWh: { ...sourcesSinceBoot, notSplit: { ...sourcesSinceBoot.notSplit } } } } : {}),
    };
  };

  // ─── Weather irradiance persistence (v0.13.1) ───────────────────────────
  // Durable backfill of hourly GHI + cloud cover under SN "weather". Unlike
  // the device samples (which are stamped with Date.now() and deduped by a
  // wall-clock interval), each weather row is stamped with the FORECAST
  // HOUR's own epoch so the series lines up with the device history it's
  // correlated against. Idempotency + change-detection are therefore keyed
  // on (sn, metric, ts): we skip a write when a row already exists at that
  // hour, and skip an unchanged value relative to the previous stored hour
  // (so a flat-irradiance night collapses to ~1 row, ~24 rows/day overall).
  const weatherExistsStmt = db.prepare(
    `SELECT 1 FROM samples WHERE sn = ? AND metric = ? AND ts = ? LIMIT 1`,
  );
  const weatherPrevStmt = db.prepare(
    `SELECT value FROM samples WHERE sn = ? AND metric = ? AND ts < ? ORDER BY ts DESC LIMIT 1`,
  );
  // v1.156.0 — REALIZED capture, stage 1 of correcting the irradiance basis.
  //
  // `ghi_wm2` is NOT realized irradiance. The idempotency skip below keeps the FIRST
  // value ever written for an hour, and the first fetch that contains an hour sees it
  // as a forecast ~3-4 days out (forecast_days=4), so the later past_days value — the
  // provider's own estimate once the hour is over — never replaces it. On 2026-09-11
  // the stored hours 8-15 summed 3,180 W/m² against 5,296 in the past-hour values, a
  // ratio consistent with the −40% forecast-skill "miss" being the weather forecast's.
  //
  // Correcting `ghi_wm2` in place would re-score the 30-day band calibration within
  // the hour. That moves the night-charge basis gate and the P10 band that sizes a
  // supervised reserve write, with no review point. So stage 1 WRITES a separate
  // series and leaves `ghi_wm2` exactly as it was. v1.173.0 (GHI stage 2): the
  // model/display consumers now read it through analytics.queryRealizedGhi, while the
  // band calibrator stays on `ghi_wm2` (realizedGhiCapture.test.ts pins the exact set of
  // readers). It lives under the synthetic SN "weather" on purpose: a new SN would be
  // seeded into the per-device gap clocks at boot and raise a false "device telemetry
  // gap" six hours later.
  //
  // Unlike `ghi_wm2`, the realized value WINS (a later fetch revises it in place,
  // because past_days values can still move), and every hour is stored explicitly —
  // no same-as-previous collapse, so a missing hour never silently reads as the hour
  // before or as clear sky. An hour counts as realized only once its whole interval
  // had ended at fetch time, which holds whichever way the provider labels its
  // hourly means.
  //
  // A value the provider did not send (flagged radiationMissing at parse time, where it
  // becomes a stand-in 0 for the existing consumers) is never captured and never used to
  // revise a captured hour: one gappy response must not zero out a week of readings.
  // "Realized" means Open-Meteo's past-hour estimate, not a measurement.
  const weatherRealizedGetStmt = db.prepare(
    `SELECT rowid AS id, value FROM samples WHERE sn = ? AND metric = ? AND ts = ? LIMIT 1`,
  );
  const weatherRealizedUpdateStmt = db.prepare(`UPDATE samples SET value = ? WHERE rowid = ?`);
  const recordWeatherGhi = (
    hours: Array<{ epochMs: number; radiationWm2: number | null; cloudCoverPct: number | null; radiationMissing?: boolean }>,
    opts?: { fetchedAtMs?: number },
  ): WeatherGhiWriteResult => {
    if (!hours || hours.length === 0) return { written: 0, realizedInserted: 0, realizedRevised: 0 };
    const fetchedAtMs = opts?.fetchedAtMs != null && Number.isFinite(opts.fetchedAtMs) ? opts.fetchedAtMs : null;
    let realizedInserted = 0;
    let realizedRevised = 0;
    // Write chronologically so the "previous stored value" change-detection
    // sees the just-written earlier hour within the same batch.
    const sorted = [...hours].sort((a, b) => a.epochMs - b.epochMs);
    const tx = db.prepare('BEGIN');
    tx.run();
    let written = 0;
    try {
      for (const h of sorted) {
        if (!Number.isFinite(h.epochMs)) continue;
        // Snap to the top of the hour so re-fetches that report the same hour
        // with a different sub-hour offset still dedupe to one row.
        const ts = Math.floor(h.epochMs / 3_600_000) * 3_600_000;
        const pairs: Array<[string, number | null]> = [
          [WEATHER_GHI_METRIC, h.radiationWm2],
          [WEATHER_CLOUD_METRIC, h.cloudCoverPct],
        ];
        for (const [metric, value] of pairs) {
          if (value == null || !Number.isFinite(value)) continue;
          // Idempotent: a row already at this exact hour is a no-op.
          if (weatherExistsStmt.get(WEATHER_SN, metric, ts)) continue;
          // Change-detection: skip if the most-recent earlier hour already
          // holds this value (within epsilon) — flat stretches collapse.
          const prev = weatherPrevStmt.get(WEATHER_SN, metric, ts) as { value: number } | undefined;
          if (prev && Math.abs(value - prev.value) < VALUE_EPSILON) continue;
          insert.run(ts, WEATHER_SN, metric, value);
          written++;
        }
        if (fetchedAtMs != null && ts + 3_600_000 <= fetchedAtMs) {
          const realizedGhi = h.radiationWm2;
          if (realizedGhi != null && Number.isFinite(realizedGhi) && h.radiationMissing !== true) {
            const row = weatherRealizedGetStmt.get(WEATHER_SN, WEATHER_GHI_REALIZED_METRIC, ts) as
              | { id: number | bigint; value: number }
              | undefined;
            if (row == null) {
              insert.run(ts, WEATHER_SN, WEATHER_GHI_REALIZED_METRIC, realizedGhi);
              realizedInserted++;
            } else if (Math.abs(row.value - realizedGhi) >= VALUE_EPSILON) {
              weatherRealizedUpdateStmt.run(realizedGhi, row.id);
              realizedRevised++;
            }
          }
        }
      }
      db.prepare('COMMIT').run();
    } catch (e) {
      db.prepare('ROLLBACK').run();
      throw e;
    }
    if (written > 0) log(`recorder: v0.13.1 persisted ${written} weather GHI/cloud rows`);
    if (realizedInserted > 0 || realizedRevised > 0) {
      debug(`recorder: realized GHI captured — ${realizedInserted} new, ${realizedRevised} revised hour(s)`);
    }
    return { written, realizedInserted, realizedRevised };
  };

  // ─── Day-ahead forecast archive (v1.31.0) ────────────────────────────────
  // Durable record of the ISSUED next-24h PV forecast (the bias-corrected
  // alarm-facing total, forecastPvWhNext24) under pseudo-SN "forecast". The
  // band calibrator currently scores CURRENT-MODEL HINDCASTS against realized
  // GHI — a basis that (a) is rewritten whenever the model re-learns and
  // (b) omits the weather-forecast component of true day-ahead error. This
  // series is the raw material for genuinely out-of-sample scoring: once ~14+
  // days exist, the calibrator can compare each day's actual PV against the
  // value that was PUBLISHED at the time (the row nearest that day's local
  // midnight). Scoring switch is data-gated — this release only writes.
  // Same conventions as recordWeatherGhi: hour-snapped ts (≤24 rows/day),
  // idempotent per hour, change-detected (relative 0.5%) so stable forecasts
  // collapse to a few rows/day.
  const recordForecastArchive = (pvNext24Wh: number, issuedAtMs: number) => {
    if (!Number.isFinite(pvNext24Wh) || pvNext24Wh < 0 || !Number.isFinite(issuedAtMs)) return;
    const ts = Math.floor(issuedAtMs / 3_600_000) * 3_600_000;
    if (weatherExistsStmt.get(FORECAST_SN, FORECAST_PV_NEXT24_METRIC, ts)) return;
    const prev = weatherPrevStmt.get(FORECAST_SN, FORECAST_PV_NEXT24_METRIC, ts) as
      | { value: number }
      | undefined;
    if (prev && Math.abs(pvNext24Wh - prev.value) < Math.max(VALUE_EPSILON, 0.005 * Math.abs(prev.value))) return;
    insert.run(ts, FORECAST_SN, FORECAST_PV_NEXT24_METRIC, pvNext24Wh);
  };

  // ─── Night-charge learning ledger (v1.38.0, WS2) ─────────────────────────
  // Durable, never-pruned upsert path for the night-charge advisor's plan +
  // outcome + score record (design §3.1). The plan is written once the evening
  // before; the outcome/score fields are merged onto the SAME plan_date row the
  // next evening via INSERT..ON CONFLICT(pk) DO UPDATE, overwriting ONLY the
  // columns provided this call so the frozen plan columns survive a partial
  // outcome update. Prepared statements are cached per column-shape (like
  // getQueryMultiStmt) — one prepared statement per distinct set of columns.
  type NightStmtCache = Map<string, ReturnType<typeof db.prepare>>;
  /**
   * Dynamic, injection-safe upsert. Column NAMES come ONLY from `columnSet`
   * (the frozen whitelist) — never from caller keys — so the interpolation is
   * safe. Only the columns actually present (and not `undefined`) are written,
   * which is what makes a partial outcome update preserve every omitted plan
   * column. Booleans are coerced to INTEGER 0/1 (node:sqlite rejects a JS
   * boolean bind); `null` passes through, `undefined` is skipped.
   */
  function nightUpsert(
    table: string,
    columnSet: Set<string>,
    pkCol: string,
    cache: NightStmtCache,
    fields: Record<string, unknown>,
  ): void {
    const cols = Object.keys(fields).filter((k) => columnSet.has(k) && fields[k] !== undefined);
    if (!cols.includes(pkCol)) {
      throw new Error(`nightUpsert(${table}): missing primary key '${pkCol}'`);
    }
    cols.sort(); // stable order → stable cache key → one prepared stmt per shape
    const cacheKey = cols.join(',');
    let stmt = cache.get(cacheKey);
    if (!stmt) {
      const placeholders = cols.map(() => '?').join(', ');
      const setCols = cols.filter((c) => c !== pkCol);
      // Overwrite only the PROVIDED non-PK columns; when nothing but the PK is
      // provided, a self-assign keeps the statement valid (a pure touch/no-op).
      const setClause = setCols.length
        ? setCols.map((c) => `${c} = excluded.${c}`).join(', ')
        : `${pkCol} = excluded.${pkCol}`;
      const sql =
        `INSERT INTO ${table} (${cols.join(', ')}) VALUES (${placeholders}) ` +
        `ON CONFLICT(${pkCol}) DO UPDATE SET ${setClause}`;
      stmt = db.prepare(sql);
      cache.set(cacheKey, stmt);
    }
    const binds = cols.map((c) => {
      const v = fields[c];
      return typeof v === 'boolean' ? (v ? 1 : 0) : (v as any);
    });
    stmt.run(...binds);
  }

  const nightLedgerStmtCache: NightStmtCache = new Map();
  const nightCalStmtCache: NightStmtCache = new Map();

  const recordNightPlan = (row: Partial<NightLedgerRow> & { plan_date: string }): void => {
    nightUpsert(
      'night_charge_ledger',
      NIGHT_LEDGER_COLUMN_SET,
      'plan_date',
      nightLedgerStmtCache,
      row as Record<string, unknown>,
    );
  };

  const recordNightOutcome = (planDate: string, fields: Partial<NightLedgerRow>): void => {
    // planDate wins over any plan_date in `fields` (defensive), so an outcome
    // update always targets the intended row.
    nightUpsert(
      'night_charge_ledger',
      NIGHT_LEDGER_COLUMN_SET,
      'plan_date',
      nightLedgerStmtCache,
      { ...fields, plan_date: planDate } as Record<string, unknown>,
    );
  };

  const nightLedgerReadStmt = db.prepare(
    `SELECT * FROM night_charge_ledger WHERE plan_date >= ? ORDER BY plan_date ASC`,
  );
  const readNightLedger = (sinceDays: number): NightLedgerRow[] => {
    // Lower-bound plan_date by the site calendar date `sinceDays` ago. ISO
    // YYYY-MM-DD sorts lexicographically, so a string compare is a date compare.
    const cutoffMs = Date.now() - Math.max(0, sinceDays) * 86_400_000;
    const cutoff = siteYmd(cutoffMs);
    return nightLedgerReadStmt.all(cutoff) as unknown as NightLedgerRow[];
  };

  const nightCalReadStmt = db.prepare(`SELECT * FROM night_charge_calibration WHERE id = 1`);
  const readNightCalibration = (): NightCalibration | null => {
    return (nightCalReadStmt.get() as NightCalibration | undefined) ?? null;
  };

  const upsertNightCalibration = (c: NightCalibration): void => {
    // Force the singleton id so a caller can never split the row.
    nightUpsert(
      'night_charge_calibration',
      NIGHT_CALIBRATION_COLUMN_SET,
      'id',
      nightCalStmtCache,
      { ...c, id: 1 } as Record<string, unknown>,
    );
  };

  // v1.152.0 / v1.154.0 — ONE line per boot, emitted HERE so every statement
  // createRecorder runs is inside it. v1.152.0 emitted it straight after ANALYZE,
  // before a 5.8 s seed, and v1.153.0's "99.99%" was then a claim about a window that
  // left out the second-largest phase. `rest` is whatever no named phase covers — if
  // it grows, name what grew. index.ts also times the call from outside.
  const tRest = phase('rest');
  log(`recorder: boot phases — ${tOpen}, ${tSchema}, ${tAnalyze}, ${tSetup}, ${tSeed}, ${tProbe}, ${tRest} (total ${Math.round(performance.now() - bootT0)}ms, db ${dbPath})`);

  return {
    insertSnapshot: (snap) => recordSnapshot(snap),
    query: (sn, metric, sinceMs, untilMs, bucketSec) => {
      if (!bucketSec || bucketSec <= 0) {
        return queryStmt.all(sn, metric, sinceMs, untilMs) as Array<{ ts: number; value: number }>;
      }
      // v0.9.14 — bucketing happens in SQLite now (see queryBucketedStmt).
      // The returned `bucket_ts` is already the canonical bucket-start ts; we
      // just rename it to `ts` to match the legacy interface.
      const bucketMs = bucketSec * 1000;
      const rows = queryBucketedStmt.all(bucketMs, bucketMs, sn, metric, sinceMs, untilMs) as Array<{ bucket_ts: number; value: number }>;
      return rows.map((r) => ({ ts: r.bucket_ts, value: r.value }));
    },
    queryFirstLast: (sn, metric, sinceMs, untilMs) => {
      const first = queryFirstStmt.get(sn, metric, sinceMs, untilMs) as { ts: number; value: number } | undefined;
      if (!first) return [];
      const last = queryLastStmt.get(sn, metric, sinceMs, untilMs) as { ts: number; value: number } | undefined;
      return last && last.ts !== first.ts ? [first, last] : [first];
    },
    runSince: (sn, metric, value, sinceMs) => {
      const other = queryLastOtherStmt.get(sn, metric, sinceMs, value) as { ts: number } | undefined;
      const first = queryFirstStmt.get(sn, metric, other == null ? sinceMs : other.ts + 1, Number.MAX_SAFE_INTEGER) as { ts: number } | undefined;
      return first?.ts ?? null; // none after it: the newest sample is the other value
    },
    queryMulti: (sn, metrics, sinceMs, untilMs, bucketSec) => {
      const out = new Map<string, Array<{ ts: number; value: number }>>();
      if (metrics.length === 0) return out;
      // Pre-seed empty arrays so callers can rely on `out.get(metric)` never
      // returning undefined for a known metric.
      for (const m of metrics) out.set(m, []);
      const bucketed = !!bucketSec && bucketSec > 0;
      const stmt = getQueryMultiStmt(metrics.length, bucketed);
      const rows = bucketed
        ? (stmt.all(bucketSec! * 1000, bucketSec! * 1000, sn, ...metrics, sinceMs, untilMs) as Array<{ metric: string; bucket_ts: number; value: number }>)
        : (stmt.all(sn, ...metrics, sinceMs, untilMs) as Array<{ metric: string; ts: number; value: number }>);
      for (const r of rows) {
        const arr = out.get(r.metric);
        if (!arr) continue; // metric not in requested list (shouldn't happen — defensive)
        arr.push({ ts: bucketed ? (r as any).bucket_ts : (r as any).ts, value: r.value });
      }
      return out;
    },
    listMetrics: (sn) => (metricsStmt.all(sn) as Array<{ metric: string }>).map((r) => r.metric),
    telemetryGaps: () => telemetryGapsLog.slice(),
    recordWeatherGhi,
    recordForecastArchive,
    recordNightPlan,
    recordNightOutcome,
    readNightLedger,
    readNightCalibration,
    upsertNightCalibration,
    heldSpans: (sinceMs, untilMs) => heldStore.spans(sinceMs, untilMs),
    heldRowsWithin: (sn, metric, sinceMs, untilMs) => heldStore.heldRowsWithin(sn, metric, sinceMs, untilMs),
    restoredHeldSpans: (sinceMs, untilMs) => heldStore.restoredSpans(sinceMs, untilMs),
    heldSamplesReady: () => !heldScanScheduled || heldStore.isReady(),
    scanHeldSamples: (nowMs) => heldStore.scanNow(nowMs),
    restoreHeldSamples: (sn, startMs) => heldStore.restore(sn, startMs),
    samplesGeneration: () => heldStore.samplesGeneration(),
    close: () => {
      clearInterval(lifetimeTimer);
      if (heldScanFirst) clearTimeout(heldScanFirst);
      if (heldScanTimer) clearInterval(heldScanTimer);
      heldStore.stop();
      // Final rollup so we don't lose the trailing minute of energy on shutdown.
      // rollupLifetime persists the emit high-water itself; if it throws before
      // reaching that, persist once more directly so the sidecar reflects the
      // last emitted values on a graceful restart.
      try { rollupLifetime(); } catch { /* ignore on shutdown */ }
      try { persistEmitHighWater(); } catch { /* ignore on shutdown */ }
      // v1.14.0 — stamp the clean-shutdown marker (reached via index.ts's
      // SIGTERM/SIGINT handler on every add-on stop/update) so the next boot can
      // classify the restart gap as deliberate rather than a power loss.
      try { writeFileSync(cleanShutdownPath, String(Date.now()), { mode: 0o644 }); } catch { /* best-effort */ }
      db.close();
    },
    rollupLifetime,
    getLifetimeTotals,
    listLifetimeKeys,
    batteryLifetimeDebug,
    bridgedFleetFlow: (online, devices, nowMs) => energyBridge.flow(online, devices, nowMs),
    bridgeLedger,
    // v1.187.20 — this connection is the only one that commits, so it is the one whose
    // checkpoints the backup window holds still (backupWindow.ts).
    walControl: walControlFor(db, dbPath),
  };
}
