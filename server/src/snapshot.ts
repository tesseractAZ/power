import { EventEmitter } from 'node:events';
import { readFileSync, writeFileSync, renameSync, unlinkSync, accessSync, readdirSync, mkdirSync, constants as fsConstants } from 'node:fs';
import { resolve, dirname, basename } from 'node:path';
import { sanitizeDisplayName } from './logSanitize.js';
import { ecoflow, DeviceListItem } from './ecoflow/rest.js';
import { projectByProduct, Projection, backupPoolWithGraceHold, advancePoolRun, poolFallBorneOut, POOL_FALL_BODIES, holdFromFile, runFromFile, samePool, DPU_UNIT_SOC_KEY, type BackupPoolHold, type DpuProjection, type PoolBodyWorth, type PoolReading, type PoolRun, type Shp2Projection } from './ecoflow/project.js';
import { shp2Panels, resolveHousePanel, poolOutHouseSn, RESERVE_BLIND_AFTER_MS } from './shp2Membership.js';
import { streamAfterBody, streamAfterMessage, type DeviceStream } from './coreStream.js';
import { prunePhantomPacks, freshPackSlotHistory, parsePackGhosts, packFrozenPhrase, type PackSlotHistory, type PackGhost } from './packPresence.js';
import { mpptProducing } from './mppt.js';
import { shp2ContentWitness, shp2BodyKey, shp2UploadMark, markStandsStill, gridWordAfter, gridWordFromFile, reserveWordFromFile, advanceContentFreshness, isContentStale, advanceShadowLatch, advanceBodySeen, advanceBodies, newestBodyNumber, bodiesToFile, bodiesFromFile, placeOnFile, SHP2_SHADOW_CLEAR_DISTINCT, SHP2_SHADOW_MIN_MS, type BodyArrivals, type GridWord, type ReserveWord, panelSilentSinceMs } from './shp2Shadow.js';
import type { Alert } from './alerts.js';
import { notePollOk, notePollFailed, notePollHealth } from './telemetryBlind.js';
import { config } from './config.js';
import { deviceAliases as loadedDeviceAliases, disambiguateFallbackNames, slotOfDpu, isDpuProduct, isShp2Product } from './topology.js';
import { atomicWriteFileSync } from './atomicWrite.js';
import { siteTimeZone } from './siteTime.js';
import { poolDiagFromRaw, type PoolDiag } from './ecoflow/poolDiag.js';
import type { CriticalView } from './criticalAck.js';
import {
  advancePoolOut, emptyPoolOutState, parsePoolOutFile, serializePoolOutFile, poolOutAlertParts, poolOutLatestEnd, poolOutEndText,
  poolOutSensorState, poolOutOrphanHoldReleased, poolOutTitle, poolOutFault, poolOutSeverity, poolVerdictsText, poolOutAlertId, POOL_OUT_ALERT_ID,
  poolRoster, poolReferenceLeavesOut, poolOutRead,
  type PoolOutState, type PoolSignals, type PoolSkipReason, type PoolOutAlertParts, type PoolObservation, type PoolOutRead,
} from './poolOut.js';
import {
  poolDiagChanges, parsePoolDiagSigs, withPoolDiagSigs, parsePoolOutCards, withPoolOutCards, poolEventCapture, poolEventFileName, poolOutDebugView,
  poolEventsToDrop, POOL_EVENT_FILE, type PoolDiagSig, type PoolEventKind, type PoolOutCard,
} from './poolOutRecord.js';

/**
 * Local SN→name overrides. v1.191.0 (S8, 3.11) — topology.ts merges three layers: the DEVICE_ALIASES
 * option over `<dataRoot>/device-aliases.json` over the image's device-aliases.json (the only layer
 * before). Read once, when this module loads, as before.
 */
const deviceAliases = loadedDeviceAliases().aliases;

export interface DeviceSnapshot {
  sn: string;
  deviceName: string;
  /**
   * v1.191.0 (S8, CA4) — set (true) on a DPU whose display name is the product-name or serial
   * fallback: the owner never named it and no alias does. Its name then carries no Core number, so
   * topology.ts coreNumber() numbers it by its panel slot instead. Absent on every named device.
   */
  nameFallback?: boolean;
  productName: string;
  online: boolean;
  lastUpdated: number; // ms epoch — last SUCCESSFUL data (fresh telemetry). The
  // 'Telemetry stale' alarm keys on this, so a FAILED poll must NOT bump it.
  lastError?: string;
  lastErrorAt?: number; // v0.97.0 — ms epoch of the last poll FAILURE (distinct
  // from lastUpdated so a REST error can't reset the staleness clock).
  /**
   * v1.142.0 — ms epoch of the last actual QUOTA WRITE. Distinct from
   * `lastUpdated`, which `setDeviceOnline` also bumps on a bare /status flip
   * carrying no telemetry at all. v0.97.0 made exactly this separation for
   * `setDeviceError` and said why; `setDeviceOnline` was never given the same
   * treatment, so a CONTROL READBACK gated on `lastUpdated` could be satisfied
   * by an OFFLINE→ONLINE flip against a projection nobody had refreshed.
   * `lastUpdated` keeps its meaning (the 'Telemetry stale' alarm keys on it and
   * a 6 s flip must not raise a self-clearing stale alert); readbacks use this.
   */
  lastQuotaAtMs?: number;
  /**
   * v1.176.0 — when TELEMETRY CONTENT last landed for this device: a REST quota
   * (setDeviceQuota) or an MQTT delta (mergeDeviceQuota), and nothing else. The
   * dashboard's header age and LIVE pill read it. Neither existing clock fits:
   * `lastUpdated` is also bumped by a /status online-flag flip (deliberately — see
   * setDeviceOnline), so a device going OFFLINE read "0 s old"; `lastQuotaAtMs` is
   * REST-only, so a Core streaming MQTT every second read up to a poll-interval old.
   * A REST 200 that replays a stale body still bumps this — the SHP2's cloud shadow
   * is flagged separately by `contentStaleSinceMs`, which the dashboard also reads.
   */
  lastTelemetryAtMs?: number;
  /**
   * v1.181.0 — when a Core's (DPU) telemetry CONTENT last changed (dpuContentWitness), not
   * merely arrived. A REST 200 replaying a cached Core body still bumps lastTelemetryAtMs; the
   * grid resolver's Core-import freshness gate reads this instead, so a replayed acIn stops
   * counting as grid flow. Only the SHP2 has a latch for the same problem (shp2Shadow.ts).
   */
  contentChangedAtMs?: number;
  /**
   * v1.143.0 — when this device's `online` flag last CHANGED, and which input
   * observed it. Two independent paths write `online` — the cloud
   * `/device/list` poll and the MQTT `/status` topic — and they can disagree by
   * tens of seconds. On 2026-09-09 Core 5's /status saw OFFLINE 24 s before the
   * cloud list did, so its dispatch dwell started 24 s earlier and it paged;
   * Core 1, offline for 59 s against a 60 s debounce, did not. The dwell was
   * working correctly, but nothing recorded WHY one paged and the other did not.
   */
  onlineChangedAtMs?: number;
  onlineChangedVia?: 'device-list' | 'status';
  /**
   * v1.178.0 — the SHP2's last grid reading that actually CARRIED gridSta
   * (projection.gridConnected non-null), written only by setDeviceQuota. The declared-grid
   * veto falls back to it when the current projection has none: a non-empty REST reply that
   * omits the pd303_mc subtree (a known reply shape) re-projects gridConnected as null, and
   * the veto must not lift on a reply that said nothing about the grid. v1.180.0 — a NOT-OK
   * reading is persisted (grid-reading.json) and
   * rehydrated here when setDeviceList first sees the panel after a restart; a Grid OK
   * reading is never persisted and never rehydrated.
   */
  lastGridReading?: { connected: boolean; sta: number | null; atMs: number };
  /**
   * v1.184.0 — the operator cleared a stuck "no grid" (POST /api/grid-veto/clear): the
   * declared-grid veto ignores any reading taken at or before this time. The panel's NEXT reading
   * counts again — if the grid is still out, the veto returns on it.
   */
  gridVetoClearedAtMs?: number;
  /**
   * v1.185.0 — this panel is the HOUSE panel (resolveHousePanel; findShp2 returns it). Set by
   * the store on exactly one panel after every /device/list, never carried: it is recomputed
   * from the persisted pin each time the literal below is rebuilt.
   */
  housePanel?: boolean;
  /**
   * v1.185.0 — set on EVERY panel while the pinned house panel is MISSING from the account (absent
   * from PANEL_ABSENT_LISTS consecutive device lists, or never listed since a restart): the pinned
   * serial. findShp2 then returns nothing — no panel is retargeted — until the house panel returns
   * or an operator pins another (POST /api/house-panel).
   */
  housePanelMissing?: string;
  /**
   * v1.185.0 — this panel's last known connected-source roster (Core serials), persisted with the
   * pin (house-panel.json) and restored on first sight, so a panel dark since a restart (no
   * projection, no sources[]) still names its own Cores: its pool's fallback SoC and its grid
   * verdict are read from them, never from the other panel's.
   */
  lastRoster?: string[];
  /**
   * v1.142.0 — when this device's payload STOPPED MOVING, or null/absent if it
   * is moving. Set only for the SHP2, from the twelve-channel watt witness. See
   * shp2Shadow.ts: a 200 OK carrying a replayed body is invisible to every
   * fetch-keyed gate.
   */
  contentStaleSinceMs?: number | null;
  /**
   * v1.188.1 — SHP2 only: when this panel's REST body last brought NEW content, stamped with the
   * same instant as lastTelemetryAtMs. Unlatched, every body whose witness differs from the one
   * before is new; while the cloud-shadow latch is set, only a body whose witness has not been
   * seen since the content froze (neither the frozen one nor one already seen). v1.225.0 — and never one the cloud has served
   * before, or that was old when it came (shp2Shadow.ts advanceBodies). The recorder's
   * freshness gate (heldSamples.projectionRecordable) writes a latched panel's reading while its
   * newest body is new: the latch releases only after SHP2_SHADOW_CLEAR_DISTINCT distinct new
   * bodies (its hysteresis), and the first of them is a reading. Read by the recorder's gate and, since
   * v1.223.0, by the reserve-blind alarm (alerts.ts standingPoolRead); the latch itself is unchanged.
   */
  contentNewAtMs?: number;
  /** v1.225.0 — SHP2 only: when the panel last SAID something: its last REST body that was neither one the cloud had served before nor late
   *  (shp2Shadow.ts advanceBodies). Unlike contentNewAtMs whatever it said: at a plant where nothing changes each upload has the figures of the
   *  one before it. A body without an upload mark cannot be told from an older one and counts as it comes. Read for how long a silent
   *  panel has been silent (panelSilentSinceMs). */
  spokeAtMs?: number;
  /**
   * v1.221.0 — SHP2 only: THE POOL PERCENT'S OWN CLOCK. The percent this panel's projection showed, and when, at its
   * last REST body that was not a repeat (new content; or no witness to judge it by, which is believed, as
   * shp2Shadow.ts believes it) AND whose own pool figure the store took (backupPoolWithGraceHold 'live'): not a body
   * whose figure the store replaced with the one it holds. contentNewAtMs cannot say this. At the end of a long
   * replay the first true body is new content while the store still shows its held percent for up to ten minutes;
   * and under the replay latch one new body can be followed by the frozen one again. Read by the SoC ladders
   * (ladderFeed.ts panelPoolFigureAtMs) and, since v1.223.0, by the reserve-blind alarm (alerts.ts: what ends it, and what
   * it calls the figure; alertMonitor.ts reserveBlindOrphanReplayed): the percent shown is a reading of this clock only
   * while it is the percent stamped here. Where the store first shows a body's own percent on a REPEAT of that body (it held its last-good
   * figure over the body when it arrived, and the hold ran out ten minutes later), the clock is set to the body's
   * ARRIVAL, not to the repeat: the figure is as old as the body, by its FIRST arrival, also where the cloud served another
   * body in between (poolBodies). In memory: unset
   * after a restart until such a body arrives; since v1.225.0 the bodies of before the restart are known (the witness file),
   * and none of them, served again, is one.
   * `borneOut` (v1.225.0): the percent is one that at least three different bodies have given since the pool was last read, and
   * that was more than ten minutes before the first of them (project.ts poolFallBorneOut). A far fall to it is believed at
   * once, by the store and by the SoC ladder.
   */
  poolRead?: { pct: number; atMs: number; borneOut?: true };
  /** v1.221.0 — the panel's REST body now held is one the cloud has served before, and a newer one has arrived since
   *  (shp2Shadow.ts advanceBodies): what is on show of the grid is what the panel saw THEN. Read for what is KNOWN of the grid
   *  (gridState.ts oldWord), by nothing else. Unset for a body that cannot be judged, and for the first of each after a start.
   *  v1.225.0 — and only while it is ON SHOW: nothing of an older body is, where a newer one is there to be shown (setDeviceQuota), and
   *  what stands then is the panel's last word, however old (shownBodySinceMs). Set as well for one that was late: uploaded more than
   *  five minutes before it came. */
  bodyOlder?: true;
  /** v1.225.0 — SHP2 only, while the cloud goes BACK to bodies it had served before (from the first older one to the next new one):
   *  when the body on show first arrived. What is on show is as old as that, however many answers have come since, and after five
   *  minutes it is no reading of now (shp2Membership.ts shp2ReadbackFresh): a grid import on show counted as live for as long as
   *  two old bodies came in turn. The replay latch does not see that: it compares each answer with the one before. Set, too, from a body
   *  that was late, which is as old as its upload, to the next new one. */
  shownBodySinceMs?: number;
  /** v1.226.0 — SHP2 only: when the panel sent the message that carries its grid word, told by the upload mark in it (shp2Shadow.ts gridWordAfter):
   *  the word's own age. An answer is put together from several messages, and one whose pool and watts move is a fresh one with a grid word of hours
   *  ago in it, should that message stand still. Unset where no answer with a mark bears the word on show out: then nothing tells how old it is.
   *  v1.228.0 — of the last word (lastGridReading) where the answer on show leaves it out. Read by gridState.ts okUndisputed and goneNow. */
  gridWordAtMs?: number;
  /** v1.225.0 — the percent of the pool in that older body. It is not shown, and read for one thing alone: what the SoC ladder's pass over the criticals still owed goes by (ladderFeed.ts olderPct). */
  olderBodyPct?: number;
  /**
   * v1.221.0 — THE DEVICE'S OWN STREAM as this process has heard it (MQTT, every message; the fields: coreStream.ts
   * DeviceStream). A REST body begins no run and keeps none alive; it can only bear out a Core's percent that a message
   * carried. A Core's stream messages arrive as the device sends them, while the cloud's REST
   * body can be the body of before, or an older one; and most stream messages carry no percent (pack power, PV). So
   * "this Core's readings are changing" (contentChangedAtMs) does not say its PERCENT was read: one pack-power
   * message after an hour of silence made an hour-old 9 % count as a reading of a pool that stood at 30 %. Read by
   * the SoC ladders' stand-in (ladderFeed.ts coreStreamPercent). In memory.
   */
  stream?: DeviceStream;
  projection?: Projection;
  raw?: Record<string, unknown>; // included only if SNAPSHOT_INCLUDE_RAW=1
  // v0.37.0 — the SHP2 device carries its own grid backstop + off_grid flag for
  // device-scoped clients (Shp2Card). Attached immutably by snapshotForClient();
  // inline-imported to avoid a snapshot.ts ↔ gridState.ts top-level cycle.
  grid?: import('./gridState.js').GridBackstop;
  off_grid?: boolean;
  /** v1.188.1 — set on every panel by snapshotForClient (shp2Membership.ts panelForClient): the
   *  server's verdict on that panel's reading (shp2ReadbackFresh). The card keys on it. */
  readbackFresh?: boolean;
  /** v1.190.1 — set on every panel by panelForClient: which of the panel's two backup timers
   *  applies (backupTimerGate), the gate /api/ha-state publishes backup_charge_minutes and
   *  backup_discharge_minutes through, so the card and the sensors agree. */
  backupTimers?: { charge: boolean; discharge: boolean };
}

export interface FleetSnapshot {
  generatedAt: number;
  devices: Record<string, DeviceSnapshot>;
  alerts?: Alert[]; // computed fleet-wide alerts (set by the alert monitor)
  /** v1.186.0 — the alert set is COMPLETE enough to count: the monitor has evaluated a hydrated
   *  store with every worker/NWS feed delivered, or its bound passed (publishReadiness 'alerts').
   *  Never set in the analytics worker. */
  alertsComplete?: boolean;
  // v0.36.0 — the live grid backstop the dashboard/TUI consume. Inline-imported
  // so no top-level import is added (avoids a snapshot.ts ↔ gridState.ts cycle,
  // since gridState.ts already imports DeviceSnapshot from here).
  grid?: import('./gridState.js').GridBackstop;
  off_grid?: boolean;
  /** v1.185.0 — the house panel and whether one must be pinned (the /api/snapshot enrichment). */
  housePanel?: { sn: string | null; state: 'pinned' | 'missing' | 'ambiguous' | 'none'; ambiguous: boolean; missing: string | null; panels: Array<{ sn: string; name: string }> };
  /** v1.230.0 — the critical alarms that stand, and whether anybody has acknowledged them (the /api/snapshot enrichment; criticalAck.ts). */
  criticals?: CriticalView[];
  /** v1.197.0 — the Cores a maintenance window holds now (the /api/snapshot enrichment; maintenanceWindow.ts). */
  maintenance?: Array<{
    sn: string; label: string; coreNum: number | null; startedAtMs: number; untilMs: number; remainingMs: number;
    heldCount: number; heldCritical: number; source: 'web' | 'api' | 'ha'; note: string | null;
  }>;
}

const INCLUDE_RAW = process.env.SNAPSHOT_INCLUDE_RAW === '1';

/**
 * v1.186.2 — a Core's pack flow fields, and how long an MQTT-delivered value of one outranks the
 * REST poll's for DISPLAY. Measured 2026-09-27 01:34–01:40 at a handover to the grid: the cloud's
 * /quota/all (every 60 s, :22) returned each pack's last NON-ZERO in/out — hundreds of watts per
 * pack from before the handover — while the MQTT stream (per-change deltas plus a full pack burst
 * every ~60 s) carried the zeros. Battery net therefore swung 2671 → 21 → 1436 → 11 W between the
 * :22 and :52 publishes while the grid carried the whole house. While the stream is alive the REST
 * value can only be older than the stream's (the cloud caches what the device published), so the
 * stream's value is shown; once the stream has been silent for the window the REST value shows
 * again. 150 s spans two missed full bursts.
 */
const PACK_FLOW_KEY_RE = /^hs_yj751_bms_slave_addr\.\d+\.(inputWatts|outputWatts)$/;
export const STREAM_FLOW_WINDOW_MS = 150_000;
/** v1.185.0 — consecutive device lists a panel must be absent from before it is off the account. */
export const PANEL_ABSENT_LISTS = 3;
/** v1.208.0 — the pool-out state file's last-reading stamp is refreshed at most this often (and only while a streak or an alarm stands). */
export const POOL_OUT_PERSIST_EVERY_MS = 60_000;
/** v1.185.0 — consecutive device lists a lone panel must stand alone before the FIRST pin. */
export const FIRST_PIN_LISTS = 2;
/** v1.187.1 (log review) — how often a pack-ghosts.json save that is pending only from an earlier
 *  FAILURE is retried. The store projects on every MQTT delta (~1 Hz per Core), and a full or
 *  read-only /data made every projection a synchronous temp-file write and rename on the event loop
 *  that also evaluates the alarms — exactly while the host was already in trouble. */
export const PACK_GHOSTS_RETRY_MS = 60_000;
/** v1.220.3 — how long a slot's error clock is kept through panel bodies that say nothing of the slot's code, counted from
 *  the first such body (trackShp2SrcErrOnsets). The alert monitor holds the standing alarm of an unread slot for
 *  SRC_ERR_UNREAD_END_MS (alertMonitor.ts, 30 min) and then ends it; while it holds the alarm the store holds the clock,
 *  and an error read after that is a new run with its own three minutes. test/debounceClocksSmall.test.ts holds this
 *  figure at or above the monitor's. */
export const SRC_ERR_ONSET_UNREAD_KEEP_MS = 30 * 60_000;
/** v1.220.3 — the same, for a clock that had NOT stood longer than the alarm's three minutes when its slot went unread: no
 *  alarm was raised on it, so the monitor holds none, and there is nothing for a kept clock to agree with. It is kept
 *  through this long of unread bodies (an error whose every other body omits the slot is still alarmed) and no longer:
 *  two readings in error as a Core left its slot and two readings of a reconnect code as it came back eight minutes later
 *  added up to a critical push, with its "Resolved" a minute after, where neither run had stood three minutes. The
 *  figure is the alarm's debounce window (alerts.ts DPU_ERR_DEBOUNCE_MS; test/debounceClocksSmall.test.ts holds the two
 *  equal). */
export const SRC_ERR_ONSET_UNRAISED_KEEP_MS = 3 * 60_000;

/**
 * v1.187.4 — THE BACKUP POOL'S UNKNOWN ONSET SURVIVES A RESTART (pool-unknown.json).
 *
 * reserve-alarm-blind keys on how long the published pool % has read unknown
 * (backupPoolUnknownSince): a warning after 15 minutes, a CRITICAL after 60 off-grid. The onset
 * lived only in this process, so a restart during a cloud wedge started the clock again at the
 * first projection: the alarm the house had heard was ABSENT for 15 minutes and came back as a
 * WARNING until boot + 60 even when it had been critical — through a deploy, on the one alarm whose
 * subject is that every reserve alarm is dark. The onset and the last time this process saw the
 * pool unknown are now written beside the DB and carried by a panel whose first projection after
 * the restart reads unknown again, when the add-on was down at most POOL_UNKNOWN_CARRY_MAX_GAP_MS.
 * Carrying counts the outage as blind time, the fail-LOUD direction: nothing watched the pool then
 * either. A first projection that reads the pool retires the entry.
 *
 * v1.224.0 — AND THE ONSET OF AN OUTAGE IN WHICH THE POOL NEVER *READS* UNKNOWN: a panel listed offline keeps its last
 * percent, so nothing of it was on file and a restart began its clock again. 57 minutes into such an outage off-grid, the
 * critical "Reserve alarm blind — off-grid" was pushed 58 minutes late; one already pushed was off the list for 15 minutes
 * and a warning for the next 45. And an onset leaves the file when the pool is READ (DeviceSnapshot.poolRead), not at the
 * panel's next body: that one may carry no pool figure, or be the body of before the outage, served again.
 */
export interface PoolUnknownOnset { sinceMs: number; lastSeenMs: number }
/** v1.187.4 — the longest outage a pool-unknown onset is carried across. A cloud wedge lasts hours
 *  (the two in the 30-day engine review: 25.8 h, 42.2 h); an outage longer than the critical
 *  escalation window itself is a new observation. The knee sessions' bound (VDIFF_KNEE_GAP_CARRY_MS). */
export const POOL_UNKNOWN_CARRY_MAX_GAP_MS = 60 * 60_000;
/** v1.187.4 — how often the file's last-seen time is refreshed while a pool stays unknown (and a
 *  failed save retried): a restart is judged against it, so it is at most this stale. Refreshed by
 *  the panel's projections and by every device-list attempt of the poll loop, so a panel gone dark
 *  keeps its onset across a restart as it does in the process. */
export const POOL_UNKNOWN_PERSIST_EVERY_MS = 60_000;
/** v1.224.0 — a panel that is listed online but has brought no body for longer than this is on file as dark (its quota
 *  fails): as long as the store believes a pool percent without a new one (project.ts BACKUP_POOL_GRACE_HOLD_MS). */
export const POOL_NO_BODY_DARK_MS = 3 * 60_000;
/** v1.225.0 — how often the log says that the cloud serves an older body of a panel, while it does. */
const OLDER_BODY_LOG_EVERY_MS = 30 * 60_000;
/** v1.225.0 — a panel's body as the store takes it in, before anything of it is replaced (takePanelBody). */
interface PanelBody {
  /** Its own pool percent. */
  pct: number | null;
  /** Its witness is another than the poll's before, and has not been seen since the content froze (advanceBodySeen). */
  isNew: boolean;
  /** Its place among the panel's last bodies (advanceBodies); null where nothing tells it from them (shp2BodyKey). */
  served: ReturnType<typeof advanceBodies> | null;
  /** Since when its pool and its watts have been served: its own first arrival, or that of a body before it where nothing but something
   *  beside them (a slot's temperature) has moved since. Undefined without a witness. */
  sinceMs: number | undefined;
  /** What its pool figures are worth to the store's hold. */
  worth: PoolBodyWorth;
}
/** v1.187.4 — the longest unknown episode the file is believed for.
 *  v1.195.0 — not a cloud wedge's length (the longest seen, 42.2 h, set the old 7 days): a panel
 *  gone dark keeps its onset for as long as it stays dark (the poll loop refreshes it), in the
 *  process and so across a restart. At 7 days, a panel dark for longer lost its onset at every
 *  restart: its reserve-blind alarm was absent 15 min, then a warning until boot + 60, though it had
 *  been critical. An entry claiming more than a year was stamped by a clock that was not set (the
 *  host has no RTC) or edited by hand, and would raise a critical "unreadable for decades". */
export const POOL_UNKNOWN_MAX_EPISODE_MS = 366 * 24 * 60 * 60_000;

/** v1.187.4 — the file's entries: an object of serial → { sinceMs, lastSeenMs }, both finite,
 *  sinceMs ≤ lastSeenMs, at most POOL_UNKNOWN_MAX_EPISODE_MS apart. Anything else (absent, corrupt,
 *  a malformed entry) is skipped. */
export function parsePoolUnknownOnsets(raw: unknown): Map<string, PoolUnknownOnset> {
  const out = new Map<string, PoolUnknownOnset>();
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [sn, v] of Object.entries(raw as Record<string, unknown>)) {
    if (v == null || typeof v !== 'object') continue;
    const { sinceMs, lastSeenMs } = v as Record<string, unknown>;
    if (typeof sinceMs !== 'number' || !Number.isFinite(sinceMs)) continue;
    if (typeof lastSeenMs !== 'number' || !Number.isFinite(lastSeenMs)) continue;
    if (sinceMs > lastSeenMs) continue;
    if (lastSeenMs - sinceMs > POOL_UNKNOWN_MAX_EPISODE_MS) continue;
    out.set(sn, { sinceMs, lastSeenMs });
  }
  return out;
}

/** v1.195.0 — can this process keep the pool-unknown file current? Retiring an onset needs a write
 *  or an unlink in the file's directory; on a read-only /data neither is possible (access(2) answers
 *  EROFS), so a file found there may hold an onset that cleared after its last save, and the next
 *  process cannot tell. `access` is injectable for tests. */
export function poolUnknownDirWritable(path: string, access: (p: string, mode: number) => void = accessSync): boolean {
  try {
    access(dirname(path), fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** v1.187.4 — the onset a panel whose first projection after a restart reads the pool unknown
 *  carries: the file's, when the pool was last seen unknown at most `maxGapMs` before now (never
 *  later than now: a clock stepped back does not move it into the future); else null — the clock
 *  starts now. Pure. */
export function carriedPoolUnknownSince(
  entry: PoolUnknownOnset | undefined,
  nowMs: number,
  maxGapMs = POOL_UNKNOWN_CARRY_MAX_GAP_MS,
): number | null {
  if (entry == null) return null;
  if (nowMs - entry.lastSeenMs > maxGapMs) return null;
  return Math.min(entry.sinceMs, nowMs);
}

/**
 * v1.181.0 — a Core's content fingerprint: the fields that move with every real reading (power
 * flows, pack flows and SoC, battery volts/amps). Identical across polls = the same body again.
 * Null for anything that is not a projected Core.
 */
export function dpuContentWitness(p: Projection | undefined): string | null {
  if (!p || p.kind !== 'dpu') return null;
  const d = p as DpuProjection;
  const packs = (d.packs ?? []).map((k) => `${k.soc ?? ''}/${k.inputWatts ?? ''}/${k.outputWatts ?? ''}`).join(',');
  return [d.acInWatts, d.acOutWatts, d.pvTotalWatts, d.soc, d.batVol, d.batAmp, packs].map((v) => v ?? '').join('|');
}

/** v1.208.0 — one panel's standing pool-out alarm as the store hands it to the alert set: the tracker's parts, and the
 *  id and panel name LATCHED at the raise (null only for an alarm restored from a file that held none, for a panel
 *  this process has not listed yet). */
export type PoolOutStanding = PoolOutAlertParts & { card: PoolOutCard | null };

/** v1.208.0 — what a caller may say about where the store keeps the pool-out tracker's files. Production passes
 *  nothing (the add-on's data folder); a test names its own, so no two stores share a file. */
export interface SnapshotStoreOptions {
  /** The pool-out state file. Omitted: `pool-out.json` beside the database inside the add-on, nowhere elsewhere. null: none. */
  poolOutPath?: string | null;
  /** The folder of pool-out event captures. Omitted: `pool-events` beside the database inside the add-on, nowhere elsewhere. null: none. */
  poolEventsDir?: string | null;
}

export class SnapshotStore extends EventEmitter {
  constructor(opts: SnapshotStoreOptions = {}) {
    super();
    // v1.180.0 — at construction, not first sight: a restart with the cloud unreachable never
    // reaches setDeviceList (refreshAll throws at listDevices), and that is the outage case.
    this.loadGridReadings();
    // v1.187.4 — and the pool-unknown onsets: a panel whose pool is not read yet still has its entry pending
    // (poolUnknownCarryPending).
    this.loadPoolUnknown();
    // v1.208.0 — and the pool-out tracker: a standing "Core out of the backup pool" is in the alert set at the first
    // pass after a restart, not re-detected ten minutes later.
    this.loadPoolOut(opts);
  }

  private snap: FleetSnapshot = { generatedAt: 0, devices: {} };
  // REST quota cache (hs_yj751_* / pd303_mc.* schema). Populated by REST polling.
  private rawBySn: Map<string, Record<string, unknown>> = new Map();
  /** v1.172.0 — per-Core pack-slot change history (see packPresence.ts). */
  private packHist: Map<string, PackSlotHistory> = new Map();
  /** v1.172.0 — slots already reported hidden, so the log line fires once per removal. */
  private packHiddenLogged: Set<string> = new Set();
  /**
   * v1.187.1 — the ghost slots (packPresence.ts) persisted across restarts, so a removed pack's
   * frozen slot is hidden on the first projection after a restart instead of ~10 minutes later.
   * Next to the DB in production (pack-ghosts.json), nowhere elsewhere; PACK_GHOSTS_PATH overrides
   * ('' disables). Loaded at the first projection; written atomically only when a ghost changes.
   */
  private packGhostsPath: string | null = null;
  /** v1.187.1 — the file's ghosts per Core, until that Core's history is built from them. */
  private packGhostsOnDisk = new Map<string, Map<number, PackGhost>>();
  private packGhostsDirty = false;
  private packGhostsWriteWarned = false;
  /** v1.187.1 (log review) — the last save attempt (PACK_GHOSTS_RETRY_MS). */
  private packGhostsLastAttemptMs = -Infinity;
  // MQTT message cache. Different schema from REST (cmdId-routed, bpInfo[].* etc.)
  // Keyed by sn, then by cmdId, value is the flattened param. Plus a "last" alias
  // mapping recent cmdId data into a flat lookup.
  private mqttByCmd: Map<string, Map<number, Record<string, unknown>>> = new Map();
  private mqttFlatBySn: Map<string, Record<string, unknown>> = new Map();
  /** v1.186.2 — per Core, each pack flow field as the MQTT stream last delivered it. */
  private streamPackFlow: Map<string, Map<string, { v: number; atMs: number }>> = new Map();
  public lastSourceBySn: Map<string, 'rest' | 'mqtt'> = new Map();
  public lastMqttAtBySn: Map<string, number> = new Map();
  public mqttMsgCountBySn: Map<string, number> = new Map();
  // v0.7.7 — REST device-list health: timestamps of last attempt + last success.
  // Used to distinguish "EcoFlow Cloud session stale" from "device genuinely
  // offline per EcoFlow Cloud". An attempt without a recent success means we
  // can't trust whatever `online` flag is currently being shown.
  public lastDeviceListAttemptAt = 0;
  public lastDeviceListSuccessAt = 0;
  /**
   * v1.186.0 — when the FIRST poll cycle settled: the device list landed and every device it
   * listed online was asked for its quota (answered or failed). 0 until then. The store is
   * HYDRATED from that moment; before it, a device map may hold a list with no projections,
   * or nothing at all. The alert monitor's first evaluation waits on it (bounded).
   */
  public firstPollSettledAt = 0;
  // Optional: a logger the store can use to record per-SN state transitions.
  // Wired by `startPollLoop` so tests / call sites that build a store directly
  // get silent no-op behavior by default. (The MQTT entry point also wires it.)
  private logger: (msg: string) => void = () => {};
  /** v1.187.10 — the level-40 sink for a state transition that is itself a failure (the stale-shadow
   *  latch setting: grid presence goes UNKNOWN). Unset, it is the info logger. */
  private warnLogger: ((msg: string) => void) | null = null;

  // v0.56.0 — last-coherent backup-pool trio per SHP2 SN, for the grace-hold that smooths the
  // ~10-15/day reconnect blips that would otherwise flap the gauge to "unknown".
  private backupPoolHoldBySn: Map<string, BackupPoolHold | null> = new Map();
  /** v1.221.0 — where each panel's pool figure came from at its last projection (backupPoolWithGraceHold): the body's
   *  own ('live'), the store's held one ('held'), or none. Read where the body is stamped (DeviceSnapshot.poolRead). */
  private poolTrioSource: Map<string, 'live' | 'held' | 'none'> = new Map();
  /** v1.221.0 — each panel's last BODIES (v1.225.0 — by shp2BodyKey) and when each first arrived (DeviceSnapshot.poolRead,
   *  bodyOlder). */
  private poolBodies: Map<string, BodyArrivals> = new Map();
  /** v1.226.0 — the grid word of the newest marked body, and its age (shp2Shadow.ts gridWordAfter). On file with the bodies. */
  private gridWords: Map<string, GridWord> = new Map();
  /** v1.231.0 — the reserve of the newest body (reserveWord). On file with the bodies. */
  private reserveWords: Map<string, ReserveWord> = new Map();
  /** v1.225.0 — the number of the last body of before this process, per panel (loadContentFreshness): a body with that number
   *  or a lower one, served now, is no reading of this process. */
  private poolBodiesBefore: Map<string, number> = new Map();
  /** v1.225.0 — each panel's last reading of its pool (DeviceSnapshot.poolRead), the one of before a restart too (the witness
   *  file): what a run of agreeing bodies is measured from. */
  private poolLastRead: Map<string, PoolReading> = new Map();
  /** v1.225.0 — the run of each panel's bodies that agree on its pool (project.ts PoolRun); on file, as what is held is. */
  private poolRuns: Map<string, PoolRun> = new Map();
  /** v1.225.0 — each panel's last body as it was SHOWN, and when that body first arrived: what stays on show while the cloud serves
   *  an older one (setDeviceQuota). */
  private bodyShown: Map<string, { projection: Shp2Projection; raw: Record<string, unknown>; sinceMs: number; setAtMs: number; n?: number; late: boolean }> = new Map();
  /** v1.225.0 — since when the cloud has gone back to bodies it had served before, or answered with one that was late: the first such
   *  answer, until a new body comes. */
  private wentBackAtMs: Map<string, number> = new Map();
  /** v1.225.0 — the panels the log has said this of: their answers carry no upload mark, or one that stands still (takePanelBody). */
  private saidUnmarked = new Set<string>();
  /** v1.225.0 — when the log last said that a panel's older body is served (OLDER_BODY_LOG_EVERY_MS). */
  private olderBodySaidMs: Map<string, number> = new Map();
  /** v1.225.0 — each panel's last witness, also after a body that has none: what the witness file is written from
   *  (saveContentFreshness). Written from the freshness clocks, which such a body resets, the file lost all it knew of a panel whose
   *  last answer before a restart carried no circuits. */
  private lastWitness: Map<string, string> = new Map();
  /** v1.225.0 — the panels whose pool has gone unread for as long as "Reserve alarm blind" takes to be raised, in this process or
   *  with the onset it carries (refreshPoolUnknown), until the pool is read (poolReadAgain). */
  private poolBlindStood = new Set<string>();
  // v1.11.0 (review F8) — per-DPU inverter-error onset: {code, sinceMs} for the
  // currently-standing nonzero sysErrCode, or null when clear. A cloud reconnect
  // blips sysErrCode nonzero for 20-160s then clears (07-02: two transient CRITICAL
  // "Inverter error code" alerts drove the HA critical_alerts sensor to 2); a real
  // inverter fault persists. Reset when the code clears OR changes value, so the
  // debounce clock only runs while the SAME error is continuously present.
  // v1.225.0 — `unreadSinceMs`: since the first body that did not carry the code (absent while it is read).
  private dpuErrOnsetBySn: Map<string, { code: number; sinceMs: number; unreadSinceMs?: number }> = new Map();
  /** v1.14.0 — per-SHP2-slot source-error onset (key `<sn>:<slot>`), mirroring
   *  dpuErrOnsetBySn for the shp2-src-err CRITICAL debounce. */
  private shp2SrcErrOnsetBySlot: Map<string, { count: number; sinceMs: number }> = new Map();
  /** v1.220.3 — per slot with an onset above: when the panel's bodies began to say nothing of the slot's code (the first
   *  such body since the last reading in error). Absent while the slot is read. See trackShp2SrcErrOnsets. */
  private shp2SrcErrUnreadSinceBySlot: Map<string, number> = new Map();
  /** v1.174.0 — per-DPU MPPT string error onset, keyed `<sn>:hv` / `<sn>:lv`. The clock
   *  runs ONLY while the code is non-zero AND the string is producing — the exact
   *  condition alerts.ts fires on — so a benign standby code that stands all night at
   *  0 W never banks debounce time, and the sunrise ramp that carries it into real watts
   *  starts the clock from zero. Reset on a code change (a different code is a different
   *  fault), on clear, and when the string stops producing. */
  private mpptErrOnsetByKey: Map<string, { code: number; sinceMs: number }> = new Map();
  // v1.8.0 (review F3) — ms epoch when the PUBLISHED pool % went null (i.e. after
  // the grace hold already absorbed reconnect blips). Feeds the reserve-blind
  // compensating alert so it keys off a SUSTAINED blind window, not a flicker.
  private backupPoolUnknownSinceBySn: Map<string, number> = new Map();
  /** v1.187.4 — pool-unknown.json (POOL_UNKNOWN_PATH overrides; '' disables): next to the DB in
   *  production, nowhere elsewhere. Resolved and read at construction. */
  private poolUnknownPath: string | null = null;
  /** v1.187.4 — the file's onsets per panel, v1.224.0 — until that panel's pool reads unknown in this process (which
   *  carries its entry on) or is READ (which retires it). */
  private poolUnknownOnDisk = new Map<string, PoolUnknownOnset>();
  private poolUnknownLastAttemptMs = -Infinity;
  private poolUnknownDirty = false;
  private poolUnknownWriteWarned = false;
  /** v1.195.0 — the file was found in a directory this process cannot write (poolUnknownDirWritable):
   *  its onsets are not carried, and never written back. Set once, at construction. */
  private poolUnknownUntrusted = false;
  /** v1.197.1 — panels whose dark onset (darkListedOnsets) this process has written; v1.224.0 — with that onset, and
   *  with the one of a pool that read unknown and shows a percent again, until the pool is READ (poolReadAgain). */
  private poolUnknownDarkOnFile = new Map<string, number>();
  /** v1.195.0 — the line that says so: the constructor runs before the logger is wired, so
   *  setLogger logs it once. */
  private poolUnknownLoadNote: string | null = null;
  // Injectable clock — prod uses Date.now; tests call setClock() for deterministic grace-hold timing.
  private now: () => number = Date.now;
  /** test-only — drive the grace-hold window deterministically. */
  setClock(fn: () => number) { this.now = fn; }

  /**
   * v0.20.0 — monotonic per-emit sequence, bumped on every 'change' emit. Lets
   * the WS layer serialize the snapshot frame ONCE per emit and reuse the same
   * bytes across all connected clients (a 50-150 KB JSON.stringify otherwise
   * runs once per client per change). Keyed on a counter, NOT generatedAt,
   * because `snap` is mutated in place (stable reference) and two emits can
   * share a millisecond under sub-second MQTT bursts — a counter can't collide.
   */
  frameSeq = 0;

  override emit(event: string | symbol, ...args: any[]): boolean {
    if (event === 'change') this.frameSeq++;
    return super.emit(event, ...args);
  }

  /**
   * v1.172.0 — hide a ghost pack slot. The cached raw quota never forgets a slot, so when
   * Core 4's defective pack 1 was pulled (2026-09-20) and the Core renumbered the rest as
   * 1-4, slot 5 kept the old readings of the pack now at slot 4. The Core's own pack count,
   * a repeated packSn, and "its readings stopped changing" identify it.
   */
  private hidePhantomPacks(sn: string, cur: any): void {
    const proj = cur?.projection;
    if (!proj || proj.kind !== 'dpu' || !Array.isArray(proj.packs)) return;
    if (this.packGhostsPath == null) this.loadPackGhosts();
    let hist = this.packHist.get(sn);
    // v1.187.1 — built from the ghosts an earlier process hid on this Core, so an unchanged one is
    // hidden on this very projection (packPresence.ts).
    if (!hist) { hist = freshPackSlotHistory(this.packGhostsOnDisk.get(sn)); this.packHist.set(sn, hist); }
    const r = prunePhantomPacks(proj.packs, proj.packCount ?? null, hist, this.now());
    // v1.187.1 (log review) — a genuine ghost change saves at once; a save pending only from an
    // earlier failure is retried at most once per PACK_GHOSTS_RETRY_MS (and at once after a clock
    // step backward, which would otherwise hold it off until the clock caught up).
    const sinceAttemptMs = this.now() - this.packGhostsLastAttemptMs;
    if (r.ghostsChanged || (this.packGhostsDirty && (sinceAttemptMs >= PACK_GHOSTS_RETRY_MS || sinceAttemptMs < 0))) this.writePackGhosts();
    const hiddenNow = new Set(r.dropped.map((d) => `${sn}:${d.num}`));
    for (const d of r.dropped) {
      const k = `${sn}:${d.num}`;
      if (this.packHiddenLogged.has(k)) continue;
      this.packHiddenLogged.add(k);
      // v1.187.1 — the time is said as what it is: a first sighting is only a lower bound (v1.172.0
      // printed the boot instant as "frozen since" for a pack pulled ten days earlier).
      this.logger(`packs: ${cur.deviceName ?? sn} reports ${proj.packCount ?? '?'} pack(s); slot ${d.num} has ${packFrozenPhrase(d)} (a removed or renumbered pack's old slot) — hiding it`);
    }
    for (const k of [...this.packHiddenLogged]) {
      if (k.startsWith(`${sn}:`) && !hiddenNow.has(k)) {
        this.packHiddenLogged.delete(k);
        this.logger(`packs: ${cur.deviceName ?? sn} slot ${k.split(':')[1]} is reporting again — shown`);
      }
    }
    proj.packs = r.packs;
  }

  setLogger(log: (msg: string) => void) {
    this.logger = log;
    // v1.195.0 — what the constructor found and could not log (loadPoolUnknown): said once.
    if (this.poolUnknownLoadNote != null) {
      log(this.poolUnknownLoadNote);
      this.poolUnknownLoadNote = null;
    }
    // v1.208.0 — and what the pool-out tracker restored (loadPoolOut). What it could NOT restore waits for the warn
    // sink (wired next, by setWarnLogger), or is said here when that one is wired already.
    this.sayPoolOutLoadNotes();
  }

  /** v1.187.10 — wired by `startPollLoop` to its `warn` sink. */
  setWarnLogger(warn: (msg: string) => void) {
    this.warnLogger = warn;
    this.sayPoolOutLoadNotes();
  }

  /** v1.187.1 — load the persisted ghost slots (absent or corrupt: start without, the v1.172.0
   *  behaviour; a malformed entry is skipped). */
  private loadPackGhosts(): void {
    this.packGhostsPath = process.env.PACK_GHOSTS_PATH
      ?? (process.env.SUPERVISOR_TOKEN ? resolve(process.cwd(), config.dbPath, '..', 'pack-ghosts.json') : '');
    if (!this.packGhostsPath) return;
    try {
      this.packGhostsOnDisk = parsePackGhosts(JSON.parse(readFileSync(this.packGhostsPath, 'utf8')));
    } catch { /* absent or corrupt → no ghosts carried */ }
  }

  /** v1.187.1 — atomic (temp + rename). Every Core's current ghosts, plus the file's for a Core not
   *  projected yet in this process (kept, not dropped). A failure is logged once and retried —
   *  (log review) at most once per PACK_GHOSTS_RETRY_MS while no ghost changes. */
  private writePackGhosts(): void {
    const path = this.packGhostsPath;
    if (!path) return;
    this.packGhostsLastAttemptMs = this.now();
    const out: Record<string, Record<number, PackGhost>> = {};
    for (const [sn, ghosts] of this.packGhostsOnDisk) if (!this.packHist.has(sn)) out[sn] = Object.fromEntries(ghosts);
    for (const [sn, hist] of this.packHist) if (hist.ghosts.size > 0) out[sn] = Object.fromEntries(hist.ghosts);
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(out));
      renameSync(tmp, path);
      this.packGhostsDirty = false;
    } catch (e) {
      this.packGhostsDirty = true;
      if (!this.packGhostsWriteWarned) {
        this.packGhostsWriteWarned = true;
        this.logger(`packs: could not save the hidden pack slots (${(e as Error)?.message ?? e}) — retrying at most once a minute`);
      }
    }
  }

  get(): FleetSnapshot {
    return this.snap;
  }

  /** Returns the most recent raw quota for a device, or undefined if never fetched. */
  getRaw(sn: string): Record<string, unknown> | undefined {
    return this.rawBySn.get(sn);
  }

  /**
   * v1.225.0 — the raw quota that says how a device is SET. A panel's is that of the body on show, not of the older one a cloud that has
   * gone back served last (setDeviceQuota): two minutes of a reserve of an hour ago were a changed setting to the settings-drift watchdog,
   * and the next new body was another. Undefined while an older one is all that is known, after a restart.
   */
  getSettingsRaw(sn: string): Record<string, unknown> | undefined {
    if (this.snap.devices[sn]?.bodyOlder) return undefined;
    return this.bodyShown.get(sn)?.raw ?? this.rawBySn.get(sn);
  }

  /** v1.225.0 — when the panel sent the body on show, which says how it is SET (its first arrival, where that is all that is known; of a body
   *  with no upload mark or no circuit reading, the poll that brought it, each time it comes): a write is confirmed by a body that was sent
   *  after it. Null while an older one is all that is known. */
  settingsReadAtMs(sn: string): number | null {
    return this.snap.devices[sn]?.bodyOlder ? null : this.bodyShown.get(sn)?.setAtMs ?? null;
  }

  /** v1.231.0 — the backup reserve as the newest body known of a panel has it, and when the panel sent that one: also while an older one is on show, and of
   *  before a restart. Null: none was ever read. */
  reserveWord(sn: string): ReserveWord | null {
    if (this.contentFreshnessPath != null) return this.reserveWords.get(sn) ?? null;
    // No answer since the start (loadContentFreshness waits for the first): the word is asked of the file alone, for what else is on it starts clocks.
    try { return reserveWordFromFile((JSON.parse(readFileSync(this.contentFreshnessFile(), 'utf8')) as Record<string, { reserveWord?: unknown } | undefined>)[sn]?.reserveWord) ?? null; }
    catch { return null; }
  }

  /** Attach computed alerts to the snapshot (called by the alert monitor). */
  setAlerts(alerts: Alert[]) {
    this.snap.alerts = alerts;
  }

  /** v1.186.0 — the alert set is complete enough to publish as counts (see FleetSnapshot). A latch. */
  markAlertsComplete() {
    this.snap.alertsComplete = true;
  }

  /** v1.186.0 — the first poll cycle settled (see firstPollSettledAt). Once; emits 'hydrated'. */
  markFirstPollSettled() {
    if (this.firstPollSettledAt > 0) return;
    this.firstPollSettledAt = Date.now();
    this.emit('hydrated', this.snap);
  }

  /** Returns the MQTT cmdId→param map for a device. */
  getMqttByCmd(sn: string): Record<string, Record<string, unknown>> {
    const m = this.mqttByCmd.get(sn);
    if (!m) return {};
    const obj: Record<string, Record<string, unknown>> = {};
    for (const [cmdId, params] of m.entries()) obj[String(cmdId)] = params;
    return obj;
  }

  /** Returns the flat union of all MQTT param fields seen for a device. */
  getMqttFlat(sn: string): Record<string, unknown> | undefined {
    return this.mqttFlatBySn.get(sn);
  }

  /**
   * Store a parsed MQTT message. Always updates the per-cmdId cache (for /debug/raw)
   * and the flat cache. If `translatedRest` is provided, also merges it into the
   * REST-schema raw cache and re-projects — that's how MQTT drives the live UI.
   * When translatedRest is set, the emit happens inside mergeDeviceQuota, so we
   * skip the duplicate emit here.
   */
  setMqttMessage(sn: string, cmdId: number, param: Record<string, unknown>, translatedRest?: Record<string, unknown> | null) {
    let byCmd = this.mqttByCmd.get(sn);
    if (!byCmd) {
      byCmd = new Map();
      this.mqttByCmd.set(sn, byCmd);
    }
    byCmd.set(cmdId, param);
    const flat = this.mqttFlatBySn.get(sn) ?? {};
    flattenInto(param, '', flat);
    this.mqttFlatBySn.set(sn, flat);
    this.lastMqttAtBySn.set(sn, Date.now());
    this.lastSourceBySn.set(sn, 'mqtt');
    this.mqttMsgCountBySn.set(sn, (this.mqttMsgCountBySn.get(sn) ?? 0) + 1);

    if (translatedRest && Object.keys(translatedRest).length > 0) {
      // mergeDeviceQuota handles raw cache merge, projection refresh, and change emit.
      this.mergeDeviceQuota(sn, translatedRest, 'mqtt');
    } else {
      // v1.3.0 (audit rank 1) — an MQTT message we cannot translate carries NO telemetry,
      // so it must NOT touch `lastUpdated`. That field is the "last fresh telemetry" clock
      // the 'Telemetry stale' alarm keys on (alerts.ts, STALE_MS = 3 min), and only the
      // REST/translated paths actually refresh the projection.
      //
      // This mattered most for the SHP2 — the device that owns the backup pool, reserve
      // floor and grid presence. `ecoflow/mqtt.ts` only translates `delta pro ultra`
      // products, so `translatedRest` is ALWAYS null for the SHP2, and its healthy ~9
      // msg/min MQTT stream perpetually reset the freshness clock. If the REST poll for the
      // SHP2 began failing, its projection would freeze while 'Telemetry stale' never fired.
      // Same class of defect as the v0.97.0 fix on the poll-failure path.
      //
      // We still emit so the WS/UI pick up the new lastMqttAt + source; the stale alert's
      // own detail line already reports "Last MQTT msg Xs ago" beside "no fresh telemetry
      // for Ym", which is exactly the chatter-without-telemetry diagnostic an operator needs.
      this.snap.generatedAt = Date.now();
      const dev = this.snap.devices[sn];
      if (dev) this.noteStream(dev, false, null); // v1.221.0 — the stream is heard; this message carried no percent
      if (dev) this.emit('change', this.snap, sn);
    }
  }

  /** v1.221.0 — one stream message of a device (DeviceSnapshot.stream). `carriedSoc`: it carried a Core's unit percent,
   *  which the projection shows now (so the two read one value by one parse). `shownBefore`: the percent the projection
   *  showed until this message (coreStream.ts: what can bear the new one out). */
  private noteStream(cur: DeviceSnapshot, carriedSoc: boolean, shownBefore: number | null): void {
    cur.stream = streamAfterMessage(cur.stream, this.now(), carriedSoc && cur.projection?.kind === 'dpu' ? cur.projection.soc : null, shownBefore);
  }

  /** v1.186.2 — remember each pack flow field an MQTT delta carried, with its arrival time. */
  private noteStreamPackFlow(sn: string, partial: Record<string, unknown>) {
    let m = this.streamPackFlow.get(sn);
    for (const [k, v] of Object.entries(partial)) {
      if (typeof v !== 'number' || !Number.isFinite(v) || !PACK_FLOW_KEY_RE.test(k)) continue;
      if (!m) { m = new Map(); this.streamPackFlow.set(sn, m); }
      m.set(k, { v, atMs: this.now() });
    }
  }

  /**
   * v1.186.2 — set `liveFlow` on each Core pack whose flow the MQTT stream delivered within
   * STREAM_FLOW_WINDOW_MS. A field the stream has not delivered in the window keeps the polled
   * value, so a Core whose stream is silent shows exactly what it showed before this release.
   * v1.187.0 — and `streamInputW`, the stream's own inputWatts with no fallback (DpuPack).
   */
  private annotateStreamFlow(sn: string, cur: DeviceSnapshot) {
    const proj = cur.projection;
    const m = this.streamPackFlow.get(sn);
    if (proj?.kind !== 'dpu' || !m) return;
    const now = this.now();
    const fresh = (k: string) => {
      const r = m.get(k);
      return r && now - r.atMs <= STREAM_FLOW_WINDOW_MS ? r : null;
    };
    for (const pk of proj.packs ?? []) {
      // v1.187.0 — the ALARM copy (DpuPack.streamInputW): the stream's own last inputWatts at
      // any age, never the polled value. alerts.vdiffKneeChargeW judges its freshness itself,
      // so this display window (STREAM_FLOW_WINDOW_MS) can change without moving that mute.
      const si = m.get(`hs_yj751_bms_slave_addr.${pk.num}.inputWatts`);
      if (si) pk.streamInputW = { w: si.v, atMs: si.atMs };
      const so = m.get(`hs_yj751_bms_slave_addr.${pk.num}.outputWatts`); // v1.221.0 — its pair (DpuPack.streamOutputW)
      if (so) pk.streamOutputW = { w: so.v, atMs: so.atMs };
      const fi = fresh(`hs_yj751_bms_slave_addr.${pk.num}.inputWatts`);
      const fo = fresh(`hs_yj751_bms_slave_addr.${pk.num}.outputWatts`);
      if (!fi && !fo) continue;
      pk.liveFlow = {
        inputWatts: fi ? fi.v : pk.inputWatts,
        outputWatts: fo ? fo.v : pk.outputWatts,
        atMs: Math.max(fi?.atMs ?? 0, fo?.atMs ?? 0),
      };
    }
  }

  setDeviceList(devices: DeviceListItem[]) {
    const now = Date.now();
    if (this.gridReadingPath == null) this.loadGridReadings(); // v1.180.0 — before first sight
    if (this.housePanelPath == null) this.loadHousePanel(); // v1.185.0 — the rosters, before first sight
    this.lastDeviceListSuccessAt = now;
    const seenThisList = new Set<string>();
    let panelGone = false; // v1.224.0 — a panel with a percent on show is no longer listed online
    // v1.191.0 (S8, CA4) — the names first, so two devices the owner never named (both "DELTA Pro
    // Ultra") are told apart: each such name another device also carries gets its panel slot, else
    // its serial's last four characters (topology.ts disambiguateFallbackNames). An owner's name or an
    // alias is never altered; a plant whose devices are all named keeps every name.
    const resolvedNames = disambiguateFallbackNames(
      devices.map((d) => ({
        sn: d.sn,
        name: deviceAliases[d.sn] ?? resolveDeviceName(d.deviceName, d.productName, d.sn),
        fallback: deviceAliases[d.sn] == null && isFallbackName(d.deviceName, d.sn),
      })),
      (sn) => slotOfDpu(this.snap.devices, sn),
    );
    for (const d of devices) {
      const existing = this.snap.devices[d.sn];
      const newOnline = d.online === 1;
      // Log transitions so the next "why is X offline" investigation isn't blind.
      // First-sight (existing == null) doesn't count as a transition since we
      // don't know what the prior state was — just record the inaugural state.
      // Local alias wins; else resolve a real display name from the cloud
      // deviceName, falling back to the product type when the cloud name is just
      // the bare serial (v0.75.0 — resolveDeviceName), then the raw serial.
      const baseName = deviceAliases[d.sn] ?? resolveDeviceName(d.deviceName, d.productName, d.sn);
      const name = resolvedNames.get(d.sn) ?? baseName;
      const productName = d.productName ?? guessProductFromName(baseName);
      // v1.7.0 (security #2) — strip terminal control/ESC bytes from the
      // cloud/alias-sourced display name before it can reach the TUI render.
      const displayName = sanitizeDisplayName(name, 48, d.sn);
      if (existing != null && existing.online !== newOnline) {
        this.logger(`device-list: ${existing.deviceName} (${d.sn}) → ${newOnline ? 'ONLINE' : 'OFFLINE'} per EcoFlow Cloud`);
        if (!newOnline && existing.projection?.kind === 'shp2') panelGone = true;
      } else if (existing == null) {
        // v1.187.10 (log review 10-03, C31) — the name the store keeps, not the raw cloud name: a
        // device the cloud lists under its bare serial printed the serial twice, and a name with a
        // leading space kept it, while every later line used the resolved name.
        this.logger(`device-list: ${displayName} (${d.sn}) first sight, ${newOnline ? 'online' : 'offline'}`);
      }
      seenThisList.add(d.sn);
      this.snap.devices[d.sn] = {
        sn: d.sn,
        deviceName: displayName,
        // v1.191.0 (S8, CA4) — only on a fallback-named DPU; a named device's object is unchanged.
        ...(deviceAliases[d.sn] == null && isFallbackName(d.deviceName, d.sn) && isDpuProduct(productName) ? { nameFallback: true } : {}),
        productName,
        online: newOnline,
        lastUpdated: existing?.lastUpdated ?? 0,
        lastError: existing?.lastError,
        projection: existing?.projection,
        raw: existing?.raw,
        // v1.143.0 — CARRY THE STICKY CLOCKS FORWARD. This literal rebuilds the
        // device object on EVERY /device/list poll, i.e. every 60 s, and silently
        // dropped every field not named here. `lastErrorAt` has been lost that way
        // since v0.97.0 added it — the field whose entire purpose was to stop a
        // REST error resetting the staleness clock. v1.142.0's `lastQuotaAtMs` and
        // `contentStaleSinceMs` would have gone the same way: usually masked,
        // because setDeviceQuota re-derives them microseconds later in the same
        // poll, but NOT when the quota fetch then fails — which is exactly the
        // state in which a frozen projection matters most.
        lastErrorAt: existing?.lastErrorAt,
        lastQuotaAtMs: existing?.lastQuotaAtMs,
        lastTelemetryAtMs: existing?.lastTelemetryAtMs, // v1.176.0 — same trap, same carry
        contentChangedAtMs: existing?.contentChangedAtMs, // v1.181.0 — same trap, same carry
        contentStaleSinceMs: existing?.contentStaleSinceMs,
        contentNewAtMs: existing?.contentNewAtMs, // v1.188.1 — same trap, same carry
        spokeAtMs: existing?.spokeAtMs, // v1.225.0 — and here
        poolRead: existing?.poolRead, // v1.221.0 — same trap, same carry
        bodyOlder: existing?.bodyOlder, // v1.221.0 — same trap, same carry
        olderBodyPct: existing?.olderBodyPct, // v1.225.0 — and here
        shownBodySinceMs: existing?.shownBodySinceMs,
        gridWordAtMs: existing?.gridWordAtMs, // v1.226.0 — same trap, same carry
        stream: existing?.stream, // v1.221.0 — same trap, same carry
        onlineChangedAtMs: existing?.onlineChangedAtMs,
        onlineChangedVia: existing?.onlineChangedVia,
        lastGridReading: existing?.lastGridReading, // v1.178.0 — same trap, same carry
        gridVetoClearedAtMs: existing?.gridVetoClearedAtMs, // v1.184.0 — same trap, same carry
        lastRoster: existing?.lastRoster ?? this.panelRosters.get(d.sn), // v1.185.0 — carried; restored on first sight
        // v1.180.0 — on FIRST sight (a restart), the panel's persisted not-OK reading, so the
        // declared-grid veto survives a restart while the panel is dark (no quota is fetched for
        // a device listed offline, so nothing else would ever restore it).
        ...(existing == null && this.persistedGridReadings.has(d.sn)
          ? { lastGridReading: this.persistedGridReadings.get(d.sn), gridWordAtMs: this.persistedGridReadings.get(d.sn)!.atMs } // v1.228.0 — and when it was first said
          : {}),
      };
      if (existing == null && this.persistedGridReadings.has(d.sn)) {
        const r = this.persistedGridReadings.get(d.sn)!;
        this.logger(`grid-reading: ${this.snap.devices[d.sn].deviceName} restored its last grid reading from before the restart (gridSta=${r.sta}, ${new Date(r.atMs).toISOString()}) — a grid declared present stays vetoed until the panel reports Grid OK`);
      }
      // The transition stamp must land on the REBUILT object, not the one this
      // literal just replaced.
      if (existing != null && existing.online !== newOnline) {
        this.snap.devices[d.sn].onlineChangedAtMs = now;
        this.snap.devices[d.sn].onlineChangedVia = 'device-list';
      }
    }
    // v1.145.0 — a device that DISAPPEARS from /device/list keeps its last `online`
    // value forever with nothing logged, so "it says online but has been gone for
    // hours" is indistinguishable from a healthy device. Deliberately a BREADCRUMB
    // ONLY: marking an absent device offline would invert a cloud-side list glitch
    // into a device alarm, which is the wrong direction on a life-safety system.
    // Logged once per disappearance, not per poll.
    for (const [sn, d] of Object.entries(this.snap.devices)) {
      if (seenThisList.has(sn)) { this.absentFromList.delete(sn); this.listAbsences.delete(sn); continue; }
      // v1.185.0 — counted, for the house-panel census (a panel absent from PANEL_ABSENT_LISTS lists
      // in a row is no longer "on the account"; one glitched list is not evidence).
      this.listAbsences.set(sn, (this.listAbsences.get(sn) ?? 0) + 1);
      if (this.absentFromList.has(sn)) continue;
      this.absentFromList.add(sn);
      if (d.projection?.kind === 'shp2') panelGone = true;
      this.logger(`device-list: ${d.deviceName} (${sn}) ABSENT from /device/list (last known ${d.online ? 'online' : 'offline'}) — state is now frozen, not refreshed`);
    }
    // v1.180.0 — hand the persisted grid readings over PER SERIAL, on evidence. A persisted
    // serial listed here has been rehydrated onto its device (above) and stops being served by
    // persistedGridAbsent(). An empty or partial list is NOT evidence (v1.145.0 above: a
    // cloud-side list glitch), so it leaves the others standing. A DIFFERENT panel listed is
    // evidence the persisted one was replaced or removed: its entry is pruned, so a stale
    // reading cannot veto a later restart made while the cloud is unreachable.
    for (const sn of seenThisList) this.unseenPersistedGrid.delete(sn);
    const listedPanels = devices
      .filter((d) => isShp2Product(d.productName ?? this.snap.devices[d.sn]?.productName))
      .map((d) => d.sn);
    if (listedPanels.length > 0) {
      let pruned = false;
      for (const sn of [...this.persistedGridReadings.keys()]) {
        if (listedPanels.includes(sn)) { this.persistedGridMisses.delete(sn); continue; }
        // v1.185.0 — with two panels supported, one list naming only the other panel is not evidence
        // this one is gone (a partial list is a known cloud glitch): PANEL_ABSENT_LISTS in a row are.
        const misses = (this.persistedGridMisses.get(sn) ?? 0) + 1;
        this.persistedGridMisses.set(sn, misses);
        if (misses < PANEL_ABSENT_LISTS) continue;
        this.persistedGridMisses.delete(sn);
        this.persistedGridReadings.delete(sn);
        this.unseenPersistedGrid.delete(sn);
        pruned = true;
        this.logger(`grid-reading: dropped the saved grid reading of panel ${sn} — no longer on the account (a different panel is listed)`);
      }
      if (pruned) this.writeGridReadings();
    }
    // v1.197.1 — on the store's clock (Date.now in production, as `now`): a panel's first projection
    // hands its pool-unknown onset over from this listing (applyBackupPoolGraceHold), and those
    // onsets are kept on that clock.
    const listedAtMs = this.now();
    for (const sn of seenThisList) if (!this.firstListedAtBySn.has(sn)) this.firstListedAtBySn.set(sn, listedAtMs);
    // v1.224.0 — an outage is on file from the list that shows it (darkListedOnsets), not from the next poll: the add-on
    // may be stopped in between, and be down for as long as an hour.
    if (panelGone) this.writePoolUnknown();
    this.applyHousePanel(true);
    this.snap.generatedAt = now;
    this.emit('change', this.snap);
  }

  // v1.185.0 — the house-panel pin (shp2Membership.resolveHousePanel) and every panel's last roster.
  // Persisted together (house-panel.json) next to the DB in production, nowhere elsewhere
  // (HOUSE_PANEL_PATH overrides).
  private housePanelPath: string | null = null;
  private housePanelPin: string | null = null;
  private housePanelStatus: 'pinned' | 'missing' | 'ambiguous' | 'none' = 'none';
  private housePanelDirty = false;
  private panelRosters = new Map<string, string[]>();
  /** The lone panel a first pin is waiting on, and for how many consecutive lists it has been alone. */
  private pinCandidate: string | null = null;
  private pinCandidateLists = 0;

  private loadHousePanel(): void {
    this.housePanelPath = process.env.HOUSE_PANEL_PATH
      ?? (process.env.SUPERVISOR_TOKEN ? resolve(process.cwd(), config.dbPath, '..', 'house-panel.json') : '');
    if (!this.housePanelPath) return;
    try {
      const raw = JSON.parse(readFileSync(this.housePanelPath, 'utf8')) as { sn?: unknown; rosters?: unknown };
      if (typeof raw.sn === 'string' && raw.sn.length > 0) this.housePanelPin = raw.sn;
      if (raw.rosters && typeof raw.rosters === 'object') {
        for (const [sn, v] of Object.entries(raw.rosters as Record<string, unknown>)) {
          if (Array.isArray(v) && v.every((x) => typeof x === 'string') && v.length > 0) this.panelRosters.set(sn, v as string[]);
        }
      }
    } catch {
      /* absent or unreadable: a lone panel pins again; two stand ambiguous until an operator pins */
    }
  }

  /** Atomic, like writeGridReadings; a failure retries on every later device list. */
  private writeHousePanel(): void {
    const path = this.housePanelPath;
    if (!path) return;
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ sn: this.housePanelPin, rosters: Object.fromEntries(this.panelRosters) }));
      renameSync(tmp, path);
      if (this.housePanelDirty) this.logger('house-panel: pin saved');
      this.housePanelDirty = false;
    } catch (e) {
      if (!this.housePanelDirty) this.logger(`house-panel: could not save the pin (${(e as Error)?.message ?? e}) — retrying on each device list`);
      this.housePanelDirty = true;
    }
  }

  /** v1.185.0 — the panels ON THE ACCOUNT: the identity census, less any absent from
   *  PANEL_ABSENT_LISTS consecutive device lists (the device map never forgets a device). */
  private accountPanels(): string[] {
    return shp2Panels(this.snap.devices).sns.filter((sn) => (this.listAbsences.get(sn) ?? 0) < PANEL_ABSENT_LISTS);
  }

  /** v1.224.0 — the panels on the account whose pool has not been READ for `forMs`, or not yet in this process
   *  (shp2Shadow.ts poolReadAtMs: a figure kept, held or served again is no reading). "All stations report normal" is not
   *  true while there is one (broadcast.ts ALL_CLEAR_POOL_READ_MS). On the store's clock, as those readings are; one stamped more than
   *  `forMs` ahead of it is of before the host's clock was set back (v1.225.0), and says nothing of now. Nor is a pool being read while the
   *  cloud serves older answers of its panel (v1.225.0), however young the figure on show is. */
  poolsUnread(forMs: number): Array<{ sn: string; name: string }> {
    const nowMs = this.now();
    return this.accountPanels()
      .filter((sn) => {
        if (this.snap.devices[sn]?.shownBodySinceMs != null) return true;
        const atMs = this.snap.devices[sn]?.poolRead?.atMs;
        return atMs == null || Math.abs(nowMs - atMs) > forMs;
      })
      .map((sn) => ({ sn, name: this.snap.devices[sn]?.deviceName ?? sn }));
  }

  /** Stamp `housePanel` on the resolved panel and on no other, and `housePanelMissing` on every
   *  panel while the pinned one is gone. Recomputed after every device list, because
   *  setDeviceList rebuilds each device from a literal. The pin itself never moves here once set:
   *  only pinHousePanel moves it. */
  private applyHousePanel(fromList: boolean): void {
    if (this.housePanelPath == null) this.loadHousePanel();
    const census = this.accountPanels();
    if (fromList) {
      const alone = census.length === 1 ? census[0] : null;
      this.pinCandidateLists = alone != null && alone === this.pinCandidate ? this.pinCandidateLists + 1 : alone != null ? 1 : 0;
      this.pinCandidate = alone;
    }
    // v1.197.1 — with every panel in the device map: an empty census keeps a one-panel plant's pin.
    const r = resolveHousePanel(census, this.housePanelPin, this.pinCandidateLists >= FIRST_PIN_LISTS, shp2Panels(this.snap.devices).sns);
    if (r.pin !== this.housePanelPin) {
      this.logger(`house-panel: pinned ${this.snap.devices[r.pin!]?.deviceName ?? r.pin} (${r.pin}) — night charge writes only to this panel`);
      this.housePanelPin = r.pin;
      this.writeHousePanel();
    } else if (this.housePanelDirty) {
      this.writeHousePanel();
    }
    if (r.state !== this.housePanelStatus) {
      if (r.state === 'missing') this.logger(`house-panel: the pinned house panel (${r.pin}) is not on the account — night-charge writes paused, nothing retargeted; pin a panel (POST /api/house-panel) if it was replaced`);
      else if (r.state === 'ambiguous') this.logger(`house-panel: ${census.length} smart panels and none pinned as the house panel — supervised writes refused until one is pinned (POST /api/house-panel)`);
      else if (r.state === 'pinned' && this.housePanelStatus !== 'none') this.logger(`house-panel: resolved (${r.sn})`);
    }
    this.housePanelStatus = r.state;
    const isPanel = (d: DeviceSnapshot) => d.projection?.kind === 'shp2' || isShp2Product(d.productName);
    for (const d of Object.values(this.snap.devices)) {
      if (d.sn === r.sn) d.housePanel = true;
      else if (d.housePanel != null) delete d.housePanel;
      if (r.state === 'missing' && isPanel(d)) d.housePanelMissing = r.pin!;
      else if (d.housePanelMissing != null) delete d.housePanelMissing;
    }
  }

  /** v1.185.0 — the operator's pin (POST /api/house-panel). Only a panel on the account. */
  pinHousePanel(sn: string): boolean {
    if (!this.accountPanels().includes(sn)) return false;
    if (this.housePanelPath == null) this.loadHousePanel();
    const from = this.housePanelPin;
    this.housePanelPin = sn;
    if (from !== sn) {
      this.logger(`house-panel: operator pinned ${this.snap.devices[sn]?.deviceName ?? sn} (${sn})${from ? ` (was ${from})` : ''}`);
      this.writeHousePanel();
    }
    this.applyHousePanel(false);
    this.snap.generatedAt = this.now();
    this.emit('change', this.snap);
    return true;
  }

  /** v1.185.0 — for /api/house-panel and the UI. */
  housePanelState(): { sn: string | null; state: 'pinned' | 'missing' | 'ambiguous' | 'none'; ambiguous: boolean; missing: string | null; panels: Array<{ sn: string; name: string }> } {
    const panels = this.accountPanels().map((sn) => ({ sn, name: this.snap.devices[sn]?.deviceName ?? sn }));
    const house = Object.values(this.snap.devices).find((d) => d.housePanel === true);
    return {
      sn: house?.sn ?? null,
      state: this.housePanelStatus,
      ambiguous: this.housePanelStatus === 'ambiguous',
      missing: this.housePanelStatus === 'missing' ? this.housePanelPin : null,
      panels,
    };
  }

  /** v1.145.0 — SNs already reported absent, so each disappearance logs once. */
  private absentFromList = new Set<string>();
  /** v1.185.0 — consecutive successful device lists each device in the map was absent from. */
  private listAbsences = new Map<string, number>();
  /** v1.185.0 — consecutive panel-naming lists a persisted grid reading's panel was absent from. */
  private persistedGridMisses = new Map<string, number>();
  /** v1.185.0 — when each serial was first listed in this process (a panel dark since a restart). */
  private firstListedAtBySn = new Map<string, number>();
  firstListedAt(sn: string): number | null { return this.firstListedAtBySn.get(sn) ?? null; }

  /** Mark that a /device/list poll attempt happened, regardless of outcome. */
  markDeviceListAttempt() {
    this.lastDeviceListAttemptAt = Date.now();
    // v1.187.4 — the poll loop runs whether or not a panel reports: the pool-unknown file's
    // last-seen time keeps saying this process holds the onset (refreshPoolUnknown).
    this.refreshPoolUnknown();
  }

  /** v0.56.0 — smooth the SHP2 backup-pool gauge across brief cloud-reconnect blips: substitute
   *  the last-COHERENT trio for up to BACKUP_POOL_GRACE_HOLD_MS instead of immediately publishing
   *  "unknown" when coherentBackupPool nulls a transient incoherent read. Mutates the projection
   *  in place so EVERY consumer (gauge/MQTT/recorder/runway/SoC alarm) sees one consistent value.
   *  No-op for non-SHP2 projections. */
  private applyBackupPoolGraceHold(sn: string, proj: Projection | undefined, worth?: PoolBodyWorth): void {
    if (!proj || proj.kind !== 'shp2') return;
    const live = { pct: proj.backupBatPercent, fullCapWh: proj.backupFullCapWh, remainWh: proj.backupRemainWh };
    // v1.197.1 — no earlier projection of this panel in this process has passed here.
    const firstProjection = !this.poolTrioSource.has(sn);
    const { out, hold, source } = backupPoolWithGraceHold(live, this.backupPoolHoldBySn.get(sn) ?? null, this.now(), undefined, worth);
    this.backupPoolHoldBySn.set(sn, hold);
    this.poolTrioSource.set(sn, source); // v1.221.0 — DeviceSnapshot.poolRead
    proj.backupBatPercent = out.pct;
    proj.backupFullCapWh = out.fullCapWh;
    proj.backupRemainWh = out.remainWh;
    if (source === 'held' && worth?.older !== true) this.logger(`backup-pool: holding last-good ${out.pct}% across a reconnect blip (sn=${sn})`); // an older body: setDeviceQuota
    else if (source === 'none' && live.pct == null) this.logger(`backup-pool: grace window expired → unknown (sn=${sn})`);
    else if (source === 'none' && worth?.older !== true) this.logger(`backup-pool: ${live.pct}% is not believed yet, ${hold?.pct}% being the last figure read → unknown (sn=${sn})`);
    // v1.8.0 (review F3) — record the onset of a published-null pool; clear the
    // instant a real read returns. Consumed by backupPoolUnknownSince().
    // v1.187.4 — a pool that reads unknown consumes its panel's entry in pool-unknown.json: it carries
    // the onset of before the restart (carriedPoolUnknownSince).
    // v1.224.0 — a percent on show retires nothing on file: it may be the body of before the outage, served
    // again. What this process holds stays there until the pool is READ (poolReadAgain).
    const nowMs = this.now();
    let changed = false;
    if (out.pct == null) {
      if (!this.backupPoolUnknownSinceBySn.has(sn)) {
        const onDisk = this.poolUnknownOnDisk.get(sn);
        this.poolUnknownOnDisk.delete(sn);
        // v1.195.0 — never from a file this process could not keep current (poolUnknownUntrusted).
        const carried = this.poolUnknownUntrusted ? null : carriedPoolUnknownSince(onDisk, nowMs);
        // v1.197.1 — at its FIRST projection here, a panel listed earlier has been dark since that
        // listing, and its dark alarm said so (alerts.darkPanelBlindSince: the earlier of the carried
        // onset and the first listing). The clock goes on from that onset: restarted at this
        // projection, the alarm was withdrawn (a "Resolved" push) and back 15 minutes later, a
        // warning again until 60 minutes after this projection, though it had been critical.
        const listed = firstProjection ? this.firstListedAtBySn.get(sn) : undefined;
        this.backupPoolUnknownSinceBySn.set(sn, Math.min(carried ?? Infinity, listed ?? Infinity, nowMs));
        changed = true;
        if (carried != null) {
          this.logger(`backup-pool: unknown since ${Math.round((nowMs - carried) / 60_000)} min ago, before the restart (last seen unknown ${Math.round((nowMs - onDisk!.lastSeenMs) / 1000)} s ago) — the reserve-blind clock carries it, not restarted (sn=${sn})`);
        }
      }
    } else {
      const ownMs = this.backupPoolUnknownSinceBySn.get(sn);
      if (ownMs != null) this.poolUnknownDarkOnFile.set(sn, Math.min(ownMs, this.poolUnknownDarkOnFile.get(sn) ?? ownMs));
      this.backupPoolUnknownSinceBySn.delete(sn);
      // v1.225.0 — a panel whose first body here comes within the minutes a percent is believed without one was not dark: its first listing
      // (darkListedOnsets) is no onset. Left on file until the pool is READ, for which a body of before the restart does not count, it was an
      // outage to the next process: an alarm over a panel that had answered every poll.
      const listedMs = firstProjection ? this.firstListedAtBySn.get(sn) : undefined;
      if (listedMs != null && nowMs - listedMs <= POOL_NO_BODY_DARK_MS && this.poolUnknownDarkOnFile.delete(sn)) changed = true;
    }
    if (changed) this.writePoolUnknown();
    else this.refreshPoolUnknown();
  }

  /**
   * v1.225.0 — A PANEL'S BODY IS TAKEN IN ONCE, AS IT CAME, before the store's hold puts another percent in the place of its own: which
   * of the panel's bodies it is (advanceBodySeen by its witness, advanceBodies by its key), and what its pool figures are worth to the
   * hold. The replay latch, the pool-out tracker and the witness on file judged it after the hold until now, by the figures ON SHOW, and
   * one body was two for them: with 80 % held over it, and ten minutes later, the hold run out, with its own 9. So the frozen body
   * itself let go of the latch ("Resolved", with the panel still replayed), and the tracker took its repeats for readings.
   *
   * It joins the run of those that agree on the pool (project.ts PoolRun) where it has pool figures and is new on both counts: a repeat
   * and an old copy say nothing new, and neither does a body in which only a setting changed. One that was late joins it by the time of
   * its upload. One that cannot be told from a repeat (no witness, or no upload mark) neither joins the run nor ends it.
   */
  private takePanelBody(sn: string, proj: Shp2Projection, raw: Record<string, unknown>, witness: string | null, latched: boolean, nowMs: number): PanelBody {
    const { seen, isNew } = advanceBodySeen(this.bodySeen.get(sn), witness, latched);
    this.bodySeen.set(sn, seen);
    if (witness != null) this.lastWitness.set(sn, witness);
    const mark = shp2UploadMark(raw);
    if (witness != null && mark == null && !this.saidUnmarked.has(sn)) {
      this.saidUnmarked.add(sn);
      this.logger(`backup-pool: this panel's answers carry no upload mark (pd303_mc.uploadMark) — an older one that the cloud serves again cannot be told from a new one, and is taken as it comes (sn=${sn})`);
    }
    const key = shp2BodyKey(proj, mark);
    if (key != null && !this.saidUnmarked.has(sn) && markStandsStill(this.poolBodies.get(sn), key)) {
      this.saidUnmarked.add(sn);
      this.logger(`backup-pool: two different answers of this panel carry the same upload time (pd303_mc.uploadMark) — while it stands still, an older one that the cloud serves again is not always told from a new one (sn=${sn})`);
    }
    const served = key == null ? null : advanceBodies(this.poolBodies.get(sn), key, nowMs);
    if (served) this.poolBodies.set(sn, served.bodies);
    const arrivals = [served?.sinceMs, this.contentFreshness.get(sn)?.firstSeenMs].filter((ms): ms is number => ms != null);
    const sinceMs = arrivals.length > 0 ? Math.min(...arrivals) : undefined;
    const { backupBatPercent: pct, backupFullCapWh: fullCapWh } = proj;
    const joins = served?.first === true && !served.older && isNew && pct != null && fullCapWh != null;
    if (joins) this.poolRuns.set(sn, advancePoolRun(this.poolRuns.get(sn) ?? null, { pct, fullCapWh }, served.sinceMs, this.poolLastRead.get(sn) ?? null));
    const run = this.poolRuns.get(sn) ?? null;
    return {
      pct, isNew, served, sinceMs,
      worth: {
        fallBorneOut: joins && poolFallBorneOut(run), older: served?.older === true, n: served?.n, sinceMs,
        alone: served != null && !served.older && run != null && run.bodies < POOL_FALL_BODIES,
      },
    };
  }

  /** v1.225.0 — a reading of the pool, for the run after it to be measured from. It only moves on: a returning old body's reading is as old
   *  as that body. One that lies ahead of the clock (the host's was set back, or the file is damaged) is replaced. */
  private notePoolReading(sn: string, reading: PoolReading, nowMs: number): void {
    const last = this.poolLastRead.get(sn);
    if (last == null || last.atMs > nowMs || reading.atMs >= last.atMs) this.poolLastRead.set(sn, reading);
  }

  /** v1.224.0 — the pool of `sn` has been READ by a body that first came at `atMs` (setDeviceQuota, where
   *  DeviceSnapshot.poolRead is stamped): no onset of it stays on file, there and then. Left, a restart within the hour would
   *  carry an outage that is over. An older body, served again, came before the onset and ends nothing, nor does the very body the
   *  onset is counted from (v1.225.0: it came AT it); an onset ahead of the clock is one of before the host's was set back, and any
   *  reading ends it.
   *  With the replay latch set (`latched`) a single new body among replayed ones ends no standing alarm (alerts.standingReserveBlindSince),
   *  and so it does not take its onset off the file either. v1.225.0 — where no alarm has stood it does: nothing was raised in
   *  this process, and after a restart the onset left there raised a critical over a pool that had been read minutes before. */
  private poolReadAgain(sn: string, atMs: number, latched: boolean): void {
    const onsetMs = this.poolUnknownDarkOnFile.get(sn);
    if (onsetMs != null && atMs <= onsetMs && onsetMs <= this.now()) return;
    if (latched && this.poolBlindStood.has(sn)) return;
    this.poolBlindStood.delete(sn);
    const carried = this.poolUnknownOnDisk.delete(sn);
    if (this.poolUnknownDarkOnFile.delete(sn) || carried) this.writePoolUnknown();
  }

  /** v1.187.4 — while any pool's onset stands (or a save is owed), rewrite the file at most once per
   *  POOL_UNKNOWN_PERSIST_EVERY_MS: its last-seen time says this process still held the onset. */
  private refreshPoolUnknown(): void {
    this.noteBlindStood();
    const sinceAttemptMs = this.now() - this.poolUnknownLastAttemptMs;
    const due = sinceAttemptMs >= POOL_UNKNOWN_PERSIST_EVERY_MS || sinceAttemptMs < 0;
    if (due && (this.backupPoolUnknownSinceBySn.size > 0 || this.poolUnknownDirty || this.pendingPoolUnknown().size > 0
      || this.darkListedOnsets().size > 0)) this.writePoolUnknown();
  }

  /** v1.225.0 — which panels "Reserve alarm blind" has stood for (poolBlindStood), by the clocks that alarm goes by (alerts.ts): the
   *  pool reading unknown, the panel listed offline since its last data or not seen since it was first listed, or the onset carried
   *  over a restart. Not by the onset on file where that is an earlier one: an hour in which its quota failed raised no such alarm. */
  private noteBlindStood(): void {
    const nowMs = this.now();
    const carried = this.poolUnknownCarried();
    for (const sn of shp2Panels(this.snap.devices).sns) {
      const d = this.snap.devices[sn];
      const darkSinceMs = d?.projection?.kind !== 'shp2' ? this.firstListedAtBySn.get(sn) : !d.online && d.lastUpdated > 0 ? panelSilentSinceMs(d) : undefined;
      const sinceMs = Math.min(this.backupPoolUnknownSinceBySn.get(sn) ?? darkSinceMs ?? Infinity, carried.get(sn) ?? Infinity);
      if (nowMs - sinceMs >= RESERVE_BLIND_AFTER_MS) this.poolBlindStood.add(sn);
    }
  }

  /** v1.197.1 — the panels this process has listed and never projected, with their first listing:
   *  their pools have not been read since, and their dark alarm counts from that listing when nothing
   *  earlier is carried (alerts.darkPanelBlindSince). writePoolUnknown saves each, so a SECOND restart
   *  carries the onset that alarm showed. None while the file is untrusted (poolUnknownUntrusted: a
   *  read-only /data, where no save can land; a remount while the process runs then carries nothing
   *  from it).
   *  v1.224.0 — and the panels listed OFFLINE that keep their last percent, with the time of their last
   *  data: the onset their alarm counts from (alerts.ts, `!blindHouse.online`). So are those the list has
   *  dropped, whose flag is frozen as it was, and those listed online that have brought no body for as long
   *  as a percent is believed without one (POOL_NO_BODY_DARK_MS: their quota fails). Once on file it
   *  stands whatever the panel answers, until the pool is read; but a first listing that a body follows
   *  within those minutes was none (applyBackupPoolGraceHold). */
  private darkListedOnsets(): Map<string, number> {
    const out = new Map<string, number>();
    if (this.poolUnknownUntrusted) return out;
    const nowMs = this.now();
    for (const sn of shp2Panels(this.snap.devices).sns) {
      const d = this.snap.devices[sn];
      let sinceMs: number | undefined;
      if (d?.projection?.kind !== 'shp2') sinceMs = this.firstListedAtBySn.get(sn);
      else {
        // `lastUpdated` 0: its first body in this process is being applied (setDeviceQuota), so it is not dark.
        const dark = d.lastUpdated > 0 && (!d.online || this.absentFromList.has(sn) || nowMs - d.lastUpdated > POOL_NO_BODY_DARK_MS);
        sinceMs = this.poolUnknownDarkOnFile.get(sn) ?? (dark ? panelSilentSinceMs(d) ?? undefined : undefined);
      }
      if (sinceMs != null) out.set(sn, sinceMs);
    }
    return out;
  }

  /** v1.187.4 — listed panels whose file entry has not been consumed (their pool neither read nor read
   *  unknown in this process) and is still carriable: their first projection may raise reserve-alarm-blind
   *  at once, so the alert set is not settled before it (alerts.debouncedOnsetsPending). Sorted by serial.
   *  v1.195.0 — whether or not the file is trusted (poolUnknownUntrusted): a panel that has not
   *  reported is pending either way. (The alert set's rule lets a dark panel other than the house
   *  panel go once its own alarm stands: alerts.darkPanelBlindRaised; v1.197.1 — the pinned house
   *  panel too, whose own alarm is raised while it is dark.) */
  poolUnknownCarryPending(): string[] {
    return [...this.pendingPoolUnknown().keys()].sort();
  }

  /** v1.187.4 (review) — the same panels with the onset each would carry: a panel still dark after the
   *  restart (no projection) is blind since then, not since it was first listed in this process
   *  (alerts.secondaryPanelAlerts). v1.224.0 — and so is one that answers with the body of before the
   *  outage (alerts.carriedBlindSince).
   *  v1.195.0 — none from a file this process could not keep current (poolUnknownUntrusted): a dark
   *  panel is then blind since it was first listed in this process. */
  poolUnknownCarried(): Map<string, number> {
    return this.poolUnknownUntrusted ? new Map() : this.pendingPoolUnknown();
  }

  /** v1.187.4 — the listed panels whose file entry is unconsumed and still carriable, with that onset. */
  private pendingPoolUnknown(): Map<string, number> {
    const nowMs = this.now();
    const out = new Map<string, number>();
    for (const [sn, e] of this.poolUnknownOnDisk) {
      const since = carriedPoolUnknownSince(e, nowMs);
      if (this.snap.devices[sn] != null && since != null) out.set(sn, since);
    }
    return out;
  }

  /** v1.187.4 — load pool-unknown.json (absent or corrupt: nothing carried, the pre-v1.187.4 clock). */
  private loadPoolUnknown(): void {
    this.poolUnknownPath = process.env.POOL_UNKNOWN_PATH
      ?? (process.env.SUPERVISOR_TOKEN ? resolve(process.cwd(), config.dbPath, '..', 'pool-unknown.json') : '');
    if (!this.poolUnknownPath) return;
    try {
      this.poolUnknownOnDisk = parsePoolUnknownOnsets(JSON.parse(readFileSync(this.poolUnknownPath, 'utf8')));
    } catch { /* absent or corrupt → nothing carried */ }
    // v1.195.0 — a file in a directory this process cannot write is not believed. A failed save
    // removes the file (writePoolUnknown), but on a read-only /data the unlink fails too, and the
    // file keeps an onset the previous process may have retired: carried, a pool that read again
    // after the last save raised an off-grid critical "unreadable for 2 h" at the first projection.
    // The panels stay pending (poolUnknownCarryPending) until they report or their own alarm, timed
    // from the first listing in this process, stands (darkPanelBlindRaised; v1.197.1 — the house
    // panel's too: before, it stayed pending until it reported).
    if (this.poolUnknownOnDisk.size > 0 && !poolUnknownDirWritable(this.poolUnknownPath)) {
      this.poolUnknownUntrusted = true;
      this.poolUnknownLoadNote = `backup-pool: ${this.poolUnknownOnDisk.size} pool-unknown onset(s) on file are not carried — ${dirname(this.poolUnknownPath)} cannot be written (read-only?), so the file may hold an onset that cleared after its last save; each panel's reserve-blind clock starts in this process (at its first listing, for a pool not read since), and the alert set waits until each panel reports or its own alarm stands`;
    }
  }

  /** v1.187.4 — atomic (temp + rename): every pool unknown now, with when it was last seen so, plus
   *  the file's entry for a panel whose pool this process has not read while it is still carriable
   *  (v1.197.1 — and, with no such entry, its first listing here, v1.224.0 — or the last data of a panel
   *  listed offline: darkListedOnsets). A failure removes the file, is logged once and retried at most
   *  once per POOL_UNKNOWN_PERSIST_EVERY_MS. */
  private writePoolUnknown(): void {
    const path = this.poolUnknownPath;
    if (!path) return;
    const nowMs = this.now();
    this.poolUnknownLastAttemptMs = nowMs;
    const out: Record<string, PoolUnknownOnset> = {};
    for (const [sn, e] of this.poolUnknownOnDisk) {
      if (carriedPoolUnknownSince(e, nowMs) == null) continue;
      // v1.187.4 (review) — a LISTED panel whose pool is not read yet is still held by this process (pending,
      // and blind since its onset): last seen now, so a panel dark across the restart and for an hour
      // after it keeps its onset. One no longer listed is written back as it was, and expires.
      // v1.195.0 — an untrusted file's entries (poolUnknownUntrusted) are held for the pending rule
      // only, never written back: written, a stale onset would come back as a fresh-looking entry
      // once the directory could be written again.
      if (this.snap.devices[sn] != null) {
        // v1.225.0 — an onset ahead of the clock (the host's was set back) counts from now on: left there, each restart began a clock of its own.
        const held = { sinceMs: Math.min(e.sinceMs, nowMs), lastSeenMs: Math.max(e.lastSeenMs, nowMs) };
        this.poolUnknownOnDisk.set(sn, held);
        if (!this.poolUnknownUntrusted) out[sn] = held;
      } else if (!this.poolUnknownUntrusted) {
        out[sn] = e;
      }
    }
    // Held in this process now: last seen now (never before its own onset). v1.224.0 — since the outage before it, where
    // the panel came back without a pool figure: the pool has not been read in between.
    for (const [sn, ownMs] of this.backupPoolUnknownSinceBySn) {
      const sinceMs = Math.min(ownMs, this.poolUnknownDarkOnFile.get(sn) ?? ownMs);
      out[sn] = { sinceMs, lastSeenMs: Math.max(sinceMs, nowMs) };
    }
    // v1.197.1 — and every panel listed here and never projected, blind since its first listing:
    // the onset its dark alarm shows. A panel dark since a COLD boot (nothing carried) had nothing on
    // file, so a second restart started its clock again: its critical absent 15 min (a false
    // "Resolved" push), then a warning until 60 min after the new listing. A panel holding a carried
    // entry (above) keeps that one, which is from before this process (or, the clock set back, from its start) and so no later.
    // v1.224.0 — and every panel listed offline, blind since its last data.
    for (const [sn, darkMs] of this.darkListedOnsets()) {
      if (out[sn] != null) continue;
      out[sn] = { sinceMs: darkMs, lastSeenMs: Math.max(darkMs, nowMs) };
      this.poolUnknownDarkOnFile.set(sn, darkMs);
    }
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(out));
      renameSync(tmp, path);
      this.poolUnknownDirty = false;
    } catch (e) {
      this.poolUnknownDirty = true;
      // A file the save could not replace may say a pool is unknown that reads now: carried after a
      // restart, it would raise a reserve-blind alarm that is not true. Remove it (a full disk still
      // allows that); nothing on file is the pre-v1.187.4 behaviour.
      let removed: string;
      try {
        unlinkSync(path);
        removed = 'the file is removed, so a restart starts the reserve-blind clock again';
      } catch (u) {
        removed = (u as NodeJS.ErrnoException)?.code === 'ENOENT'
          ? 'there is no file, so a restart starts the reserve-blind clock again'
          : `the file could not be removed either (${(u as Error)?.message ?? u}) — a restart may carry what it holds`;
      }
      if (!this.poolUnknownWriteWarned) {
        this.poolUnknownWriteWarned = true;
        this.logger(`backup-pool: could not save the pool-unknown onset (${(e as Error)?.message ?? e}) — ${removed}; retrying at most once a minute`);
      }
    }
  }

  /** v1.8.0 (review F3) — ms epoch when this SHP2's published backup-pool % went
   *  null (post-grace-hold), or null while it is readable. */
  backupPoolUnknownSince(sn: string): number | null {
    return this.backupPoolUnknownSinceBySn.get(sn) ?? null;
  }

  /** v1.11.0 (review F8) — update the per-DPU inverter-error onset from the freshly
   *  applied projection. Called for every device at each ingest so the onset clock
   *  reflects continuous presence of a nonzero code (v1.220.2: of ANY nonzero code). */
  private trackDpuErrOnset(sn: string, proj: Projection | undefined): void {
    if (!proj || proj.kind !== 'dpu') return;
    // v1.225.0 — a body without the code is not a reading of 0. It neither clears the clock nor runs it, as a slot's
    // (trackShp2SrcErrOnsets), and for as long: cleared, a standing fault read "Resolved: Inverter error code" at the first
    // such body, and the speakers said "All clear" three minutes later.
    const kept = this.dpuErrOnset(sn);
    if (proj.sysErrCode == null) {
      if (kept != null && kept.unreadSinceMs == null) this.dpuErrOnsetBySn.set(sn, { ...kept, unreadSinceMs: this.now() });
      return;
    }
    const code = proj.sysErrCode;
    if (code === 0 || kept == null) this.dpuErrOnsetBySn.delete(sn); // read as clear, or kept past its bound: a run that is over
    if (code === 0) return;
    // Read in error again: the stretch between is not counted, so the clock moves on by its length.
    if (kept?.unreadSinceMs != null) this.dpuErrOnsetBySn.set(sn, { code: kept.code, sinceMs: kept.sinceMs + this.now() - kept.unreadSinceMs });
    const prev = this.dpuErrOnsetBySn.get(sn);
    // v1.220.2 — the clock is the DEVICE's: how long it has reported an error without a break. A change of code keeps it
    // (the record takes the new code). Restarted, the standing critical left the alert set for one debounce window: the
    // phone read "Resolved: Inverter error code" for a Core still in fault, then the alarm again three minutes later. A
    // reading of 0 still clears it, as before.
    if (!prev) this.dpuErrOnsetBySn.set(sn, { code, sinceMs: this.now() });
    else if (prev.code !== code) this.dpuErrOnsetBySn.set(sn, { code, sinceMs: prev.sinceMs });
  }

  /** v1.11.0 (review F8) — {code, sinceMs} of the currently-standing inverter
   *  error for this DPU, or null when clear. alerts.ts debounces the CRITICAL on
   *  `now - sinceMs`. v1.225.0 — with `unreadSinceMs` while the Core's bodies do not carry the code; null once that has gone
   *  on for longer than a slot's clock is kept (SRC_ERR_ONSET_UNREAD_KEEP_MS, or SRC_ERR_ONSET_UNRAISED_KEEP_MS for one that
   *  had not stood long enough to be alarmed). */
  dpuErrOnset(sn: string): { code: number; sinceMs: number; unreadSinceMs?: number } | null {
    const o = this.dpuErrOnsetBySn.get(sn);
    if (o?.unreadSinceMs == null) return o ?? null;
    const raised = o.unreadSinceMs - o.sinceMs > SRC_ERR_ONSET_UNRAISED_KEEP_MS;
    return this.now() - o.unreadSinceMs > (raised ? SRC_ERR_ONSET_UNREAD_KEEP_MS : SRC_ERR_ONSET_UNRAISED_KEEP_MS) ? null : o;
  }

  /** v1.225.0 — what was last heard of this error code (alerts.ts errCodeKey: a Core's serial, or `<panel serial>:<slot>`):
   *  'in error', the newest body says it; 'unread', it was read as an error and the bodies since do not say it; null, it was read
   *  as 0, or never in this process. An alarm that is over with either of the first two did not end on a reading of the fault as gone. */
  errCodeLast(key: string): 'in error' | 'unread' | null {
    if (this.dpuErrOnsetBySn.get(key)?.unreadSinceMs != null || this.shp2SrcErrUnreadSinceBySlot.has(key)) return 'unread';
    return this.dpuErrOnsetBySn.has(key) || this.shp2SrcErrOnsetBySlot.has(key) ? 'in error' : null;
  }

  /** v1.14.0 — per-SHP2-slot source-error onset, mirroring trackDpuErrOnset. A
   *  transient device-reported error (60-s flap at 05:35 on 2026-07-12) fired a
   *  full audible red + critical push; alerts.ts now debounces the
   *  `shp2-src-err-<slot>` CRITICAL on `now - sinceMs` with the same 3-min
   *  window. Cleared on a reading of 0 (a slot vanishing from `sources` clears too, so a
   *  stale onset can't debounce a NEW fault later). v1.220.2: a change of code keeps the clock.
   *  v1.220.3: "a reading of 0" is a slot read as CONNECTED with code 0. A body that says nothing of the slot's code keeps
   *  the clock and stops it (see below), for at most SRC_ERR_ONSET_UNREAD_KEEP_MS.
   *  v1.225.0 — so does the newest body while the cloud serves older ones: it stays on show, and says nothing of now. The code of ONE body,
   *  a blip, ran its three minutes under them, and a critical was announced for it. `answered`: the body of this very poll then, as it
   *  came. As long as every one of them has the slot in error too, there is nothing that denies the fault, and the clock runs. */
  private trackShp2SrcErrOnsets(sn: string, proj: Projection | undefined, answered?: Shp2Projection): void {
    if (!proj || proj.kind !== 'shp2') return;
    const live = new Set<string>();
    for (const s of proj.sources) {
      const key = `${sn}:${s.slot}`;
      const count = s.errorCodeNum ?? 0;
      // v1.220.3 — a body that says nothing of this slot's code is not a reading of code 0: the reply shape without the
      // pd303_mc subtree, a body with no code for the slot, a slot not listed as connected (the monitor's 'unread',
      // alertMonitor.ts srcErrSlotReading). It neither clears the clock nor runs it. Cleared, the standing critical was
      // off the dashboard list and the API for three more minutes once the slot was listed in error again, and an error
      // whose every other body omitted the slot was never alarmed. Only a slot read as connected with code 0 ends the run.
      const denied = answered != null && (this.shp2SrcErrUnreadSinceBySlot.has(key) || !answered.sources.some((o) => o.slot === s.slot && (o.errorCodeNum ?? 0) !== 0));
      if ((denied || (count === 0 && !(s.isConnected === true && s.errorCodeNum === 0))) && this.shp2SrcErrOnsetBySlot.has(key)) {
        if (!this.shp2SrcErrUnreadSinceBySlot.has(key)) this.shp2SrcErrUnreadSinceBySlot.set(key, this.now());
        live.add(key);
        continue;
      }
      const unreadSinceMs = this.shp2SrcErrUnreadSinceBySlot.get(key);
      this.shp2SrcErrUnreadSinceBySlot.delete(key); // read again, as clear or in error: the unread stretch is over
      if (count === 0) { this.shp2SrcErrOnsetBySlot.delete(key); continue; }
      live.add(key);
      // v1.220.3 — in error again after bodies that did not read the slot. That stretch is not counted: the clock moves on
      // by its length, so a standing error is alarmed again at once and a fault read once has not stood meanwhile. Past
      // SRC_ERR_ONSET_UNREAD_KEEP_MS the clock is dropped, and the lines below start it again at this reading.
      const kept = this.shp2SrcErrOnsetBySlot.get(key);
      if (kept && unreadSinceMs != null) {
        const unreadMs = this.now() - unreadSinceMs;
        if (unreadMs > SRC_ERR_ONSET_UNREAD_KEEP_MS) this.shp2SrcErrOnsetBySlot.delete(key);
        // A clock that had raised no alarm when the slot went unread: SRC_ERR_ONSET_UNRAISED_KEEP_MS of unread bodies, then a new run.
        else if (unreadSinceMs - kept.sinceMs <= SRC_ERR_ONSET_UNRAISED_KEEP_MS && unreadMs > SRC_ERR_ONSET_UNRAISED_KEEP_MS) this.shp2SrcErrOnsetBySlot.delete(key);
        else this.shp2SrcErrOnsetBySlot.set(key, { count: kept.count, sinceMs: kept.sinceMs + unreadMs });
      }
      const prev = this.shp2SrcErrOnsetBySlot.get(key);
      // v1.220.2 — the clock is the SLOT's: how long it has reported an error without a break. A change of code keeps it
      // (the record takes the new code). Restarted, the standing critical left the alert set for one debounce window: the
      // phone read "Resolved: Energy source error", then the alarm again three minutes later, and a slot whose code went
      // on changing inside the window was never alarmed again. A reading of 0 still clears it, as before.
      if (!prev) this.shp2SrcErrOnsetBySlot.set(key, { count, sinceMs: this.now() });
      else if (prev.count !== count) this.shp2SrcErrOnsetBySlot.set(key, { count, sinceMs: prev.sinceMs });
    }
    for (const key of this.shp2SrcErrOnsetBySlot.keys()) {
      if (key.startsWith(`${sn}:`) && !live.has(key)) this.shp2SrcErrOnsetBySlot.delete(key);
    }
  }

  /** v1.14.0 — copy of the per-slot src-err onset map (keys `<sn>:<slot>`), for
   *  the ConnectivityContext handed to computeAlerts. v1.225.0 — with `unreadSinceMs` while the slot's code is not read. */
  shp2SrcErrOnsets(): Map<string, { count: number; sinceMs: number; unreadSinceMs?: number }> {
    return new Map([...this.shp2SrcErrOnsetBySlot].map(([key, o]) => {
      const unreadSinceMs = this.shp2SrcErrUnreadSinceBySlot.get(key);
      return [key, unreadSinceMs == null ? o : { ...o, unreadSinceMs }];
    }));
  }

  /** v1.174.0 — update the per-string MPPT error onsets from the freshly applied
   *  projection, mirroring trackDpuErrOnset. Two false audible warnings on 2026-09-22
   *  (06:58 and 07:33, ~60 s each) and one on 2026-08-30 came from a benign standby code
   *  riding the sunrise ramp at 407 W / 1.38 A: real watts and real amps, so the
   *  producing test could not reject it. The alarm now also needs the code to STAND, and
   *  this is its clock. */
  private trackMpptErrOnsets(sn: string, proj: Projection | undefined): void {
    if (!proj || proj.kind !== 'dpu') return;
    const channels: Array<['hv' | 'lv', number, number | null, number | null]> = [
      ['hv', proj.pvHighErrCode ?? 0, proj.pvHighWatts, proj.pvHighAmps],
      ['lv', proj.pvLowErrCode ?? 0, proj.pvLowWatts, proj.pvLowAmps],
    ];
    for (const [channel, code, watts, amps] of channels) {
      const key = `${sn}:${channel}`;
      // ★ Both halves of the alarm condition gate the clock. Dropping the entry when the
      // string stops producing is what keeps an all-night standby code from ageing past
      // the window before the sun comes up.
      if (code === 0 || !mpptProducing(watts, amps)) { this.mpptErrOnsetByKey.delete(key); continue; }
      const prev = this.mpptErrOnsetByKey.get(key);
      if (!prev || prev.code !== code) this.mpptErrOnsetByKey.set(key, { code, sinceMs: this.now() });
    }
  }

  /** v1.174.0 — per-string MPPT error onsets, for the dpu-pvh-err / dpu-pvl-err debounce. */
  mpptErrOnsets(): Map<string, { code: number; sinceMs: number }> {
    return new Map(this.mpptErrOnsetByKey);
  }

  /* ───────────── v1.208.0 — a Core out of the panel's backup pool (poolOut.ts) ─────────────
   *
   * Sat 2026-11-14 23:35 the panel's pool capacity fell by one Core's 30.72 kWh and nothing was logged, alerted or
   * recorded for 44.5 hours. The tracker (poolOut.ts advancePoolOut) folds every REST body of a panel; this store
   * holds its state per panel, persists it, logs what it says, and serves the alert, the return notice, the recorder
   * and the debug view from it.
   *
   * The reader's output is kept HERE, beside the raw map, and never on the projection: the projection is cloned to the
   * analytics worker and served to every client.
   */
  /** What the reader took from each panel's newest REST body, and when that body arrived. */
  private poolDiagBySn = new Map<string, { diag: PoolDiag; atMs: number }>();
  /** The tracker's state per panel. A panel with no entry has had no body folded and none restored. */
  private poolOutBySn = new Map<string, PoolOutState>();
  /** The tracker's verdicts on each panel's newest REST body (null signals: that body was skipped, for `skip`). */
  private poolOutLastBySn = new Map<string, { atMs: number; signals: PoolSignals | null; skip: PoolSkipReason | null }>();
  /** The last value logged for every field of the change log, per panel (poolOutRecord.ts); persisted with the state. */
  private poolDiagSigBySn = new Map<string, PoolDiagSig>();
  /** The alert id and the panel's name each standing alarm is shown under, latched at its raise and persisted with the
   *  state: a restart into a cloud outage has no device list to take a name from, and a house pin that moves between
   *  two panels must not move a standing alarm to another id (the monitor would resolve one card and push another). */
  private poolOutCardBySn = new Map<string, PoolOutCard>();
  private poolOutPath: string | null = null;
  private poolEventsDir: string | null = null;
  /** DATA time of the last save attempt (the body that caused it), never the wall clock. */
  private poolOutLastWriteMs = -Infinity;
  private poolOutDirty = false;
  private poolOutWriteWarned = false;
  private poolEventsWarned = false;
  /** Failures of the pool-out wiring already said at warn (poolOutFailed). */
  private poolOutFailuresSaid = new Set<string>();
  /** What loadPoolOut found: the constructor runs before the loggers are wired, so they are said once when they are
   *  (sayPoolOutLoadNotes). A file that could NOT be restored is said at warn: with a Core out, it is the only line
   *  that says why the alarm is gone. */
  private poolOutLoadNotes: Array<{ level: 'info' | 'warn'; text: string }> = [];
  /** The state file was on disk at this start and could not be restored, in whole or in part: this process cannot
   *  say what it held (poolOutSensorStates reads it). Never persisted. */
  private poolOutLoadLost = false;
  /** The add-on's grid verdict for one panel's pool (the alert monitor wires gridState's); unset: not known. */
  private poolOutGridSource: ((sn: string) => PoolObservation['grid']) | null = null;

  /** v1.208.0 — load the tracker's state (absent or unreadable: every panel starts empty, and nothing is invented). */
  private loadPoolOut(opts: SnapshotStoreOptions): void {
    this.poolOutPath = opts.poolOutPath !== undefined ? opts.poolOutPath : config.isAddon ? config.dataFile('pool-out.json') : null;
    this.poolEventsDir = opts.poolEventsDir !== undefined ? opts.poolEventsDir : config.isAddon ? resolve(config.dataRoot, 'pool-events') : null;
    if (!this.poolOutPath) return;
    let fileText: string;
    try {
      fileText = readFileSync(this.poolOutPath, 'utf8');
    } catch {
      return; // no file: nothing to restore
    }
    // A file in a folder this process cannot write is not believed (the pool-unknown rule): a failed save removes the
    // file, and where even that fails it may hold an alarm that ended after its last save.
    if (!poolUnknownDirWritable(this.poolOutPath)) {
      this.poolOutLoadLost = true;
      this.poolOutLoadNotes.push({ level: 'warn', text: `pool-out: the state file is not restored — ${dirname(this.poolOutPath)} cannot be written (read-only?), so the file may be older than the pool it describes; every panel starts with no reference and no alarm.` });
      return;
    }
    // CONTAINED: this runs in the constructor, before anything can log. Whatever the file holds, the store is built:
    // a value that cannot be restored starts every panel empty and says so, like a file that cannot be parsed.
    let rejected = 0;
    try {
      const parsed = parsePoolOutFile(fileText);
      rejected = parsed.rejected;
      const { panels } = parsed;
      const sigs = parsePoolDiagSigs(fileText);
      const cards = parsePoolOutCards(fileText, POOL_OUT_ALERT_ID);
      const standing = [...panels.values()].filter((st) => st.episode != null);
      const notes: Array<{ level: 'info' | 'warn'; text: string }> = [];
      if (rejected > 0) notes.push({ level: 'warn', text: `pool-out: ${rejected} entr${rejected === 1 ? 'y' : 'ies'} of the state file could not be read and ${rejected === 1 ? 'is' : 'are'} left out — ${rejected === 1 ? 'that panel starts' : 'those panels start'} with no reference and no alarm.` });
      if (panels.size > 0) {
        notes.push({ level: 'info', text: `pool-out: state restored for ${panels.size} panel${panels.size === 1 ? '' : 's'} — ${standing.length === 0 ? 'no alarm standing' : standing.map((st) => `"${poolOutTitle(st.episode!.k, st.episode!.slots)}" standing since ${new Date(st.episode!.sinceMs).toISOString()}`).join('; ')}${[...panels.values()].some((st) => st.streak != null) ? '; a streak is on file and is carried only if the next reading comes within 15 min of its last' : ''}.` });
      }
      this.poolOutBySn = panels;
      this.poolDiagSigBySn = sigs;
      // A card is kept only for a panel whose alarm stands.
      this.poolOutCardBySn = new Map([...cards].filter(([sn]) => panels.get(sn)?.episode != null));
      this.poolOutLoadNotes.push(...notes);
    } catch (e) {
      this.poolOutBySn = new Map();
      this.poolDiagSigBySn = new Map();
      this.poolOutCardBySn = new Map();
      rejected = Math.max(rejected, 1);
      this.poolOutLoadNotes.push({ level: 'warn', text: `pool-out: the state file could not be restored (${(e as Error)?.message ?? e}) — every panel starts with no reference and no alarm.` });
    }
    // What could not be read is KEPT beside the file: the first save replaces the file itself, and a file written by
    // a newer version (after a rollback) or damaged in a way worth reading back would otherwise be gone for good.
    if (rejected > 0) {
      this.poolOutLoadLost = true;
      const kept = `${basename(this.poolOutPath)}.unread`;
      try {
        atomicWriteFileSync(`${this.poolOutPath}.unread`, fileText);
        this.poolOutLoadNotes.push({ level: 'info', text: `pool-out: the file as it was read is kept as ${kept}; the next save replaces ${basename(this.poolOutPath)}.` });
      } catch (e) {
        this.poolOutLoadNotes.push({ level: 'warn', text: `pool-out: the file as it was read could not be kept as ${kept} (${(e as Error)?.message ?? e}); the next save replaces it.` });
      }
    }
  }

  /** Say what loadPoolOut found, each line once and in the order found: an INFO line as soon as the logger is wired; a
   *  WARN line through the warn sink, so it waits for that sink and holds back the lines after it (the poll loop wires
   *  the two one after the other). At the first panel reading whatever is still unsaid goes to the sink there is. */
  private sayPoolOutLoadNotes(force = false): void {
    while (this.poolOutLoadNotes.length > 0) {
      const note = this.poolOutLoadNotes[0];
      const sink = note.level === 'warn' ? this.warnLogger ?? (force ? this.logger : null) : this.logger;
      if (sink == null) return;
      this.poolOutLoadNotes.shift();
      try { sink(note.text); } catch { /* the log itself failed: nothing more can be said */ }
    }
  }

  /** v1.208.0 — atomic. On a failure the file is REMOVED (a file the save could not replace may hold an alarm that has
   *  since ended, and a restart would restore it), the failure is logged once, and the save is retried at most once a
   *  minute. `atMs` is the body's time. */
  private writePoolOut(atMs: number): void {
    const path = this.poolOutPath;
    if (!path) return;
    this.poolOutLastWriteMs = atMs;
    try {
      atomicWriteFileSync(path, withPoolOutCards(withPoolDiagSigs(serializePoolOutFile(this.poolOutBySn), this.poolDiagSigBySn), this.poolOutCardBySn));
      this.poolOutDirty = false;
    } catch (e) {
      this.poolOutDirty = true;
      let removed: string;
      try {
        unlinkSync(path);
        removed = 'the file is removed, so a restart starts every panel with no reference and no alarm';
      } catch (u) {
        removed = (u as NodeJS.ErrnoException)?.code === 'ENOENT'
          ? 'there is no file, so a restart starts every panel with no reference and no alarm'
          : `the file could not be removed either (${(u as Error)?.message ?? u}) — a restart may restore what it holds`;
      }
      if (!this.poolOutWriteWarned) {
        this.poolOutWriteWarned = true;
        (this.warnLogger ?? this.logger)(`pool-out: could not save the tracker's state (${(e as Error)?.message ?? e}) — ${removed}; retrying at most once a minute`);
      }
    }
  }

  /** v1.208.0 — a panel's ROLE, for a log line, a capture file and the debug view: never its serial. The house panel
   *  is index 0; any other panel is its position among the panels by serial, counted from 2. */
  private poolOutRole(sn: string): { index: number; label: string } {
    const house = poolOutHouseSn(this.snap.devices);
    if (house === sn) return { index: 0, label: 'house panel' };
    const others = shp2Panels(this.snap.devices).sns.filter((x) => x !== house).sort();
    const at = others.indexOf(sn);
    const index = at < 0 ? 9 : Math.min(9, at + 2);
    return { index, label: `panel ${index}` };
  }

  /** v1.208.0 — the id and the name one panel's standing alarm is shown under: the ones latched for it, else latched
   *  NOW from the device list (the house panel takes the bare id unless another panel's standing alarm holds it). Null
   *  when nothing is latched and this process has not listed the panel: there is no name to show it under. */
  private poolOutCard(sn: string): PoolOutCard | null {
    const have = this.poolOutCardBySn.get(sn);
    if (have) return have;
    const dev = this.snap.devices[sn];
    if (!dev) return null;
    const taken = [...this.poolOutCardBySn].some(([other, c]) => other !== sn && c.id === POOL_OUT_ALERT_ID);
    const card: PoolOutCard = { id: poolOutAlertId(sn, poolOutHouseSn(this.snap.devices) === sn && !taken), device: dev.deviceName };
    this.poolOutCardBySn.set(sn, card);
    this.poolOutDirty = true; // written with the next save
    return card;
  }

  /** v1.208.0 — the alert monitor wires the add-on's grid verdict for one panel's pool (gridState.ts). Until it does,
   *  and whenever the source fails, the grid reads NOT KNOWN: never absent. */
  setPoolOutGridSource(fn: ((sn: string) => PoolObservation['grid']) | null): void {
    this.poolOutGridSource = fn;
  }

  /** CONTAINED: nothing in the tracker, its log lines, its capture or its save may stop the store from taking the
   *  panel's body (the alarms, the recorder and every reader depend on that). A failure is said at warn, once per
   *  distinct message, and the body is taken as usual. */
  private foldPoolOut(sn: string, cur: DeviceSnapshot, raw: Record<string, unknown>, atMs: number, witness: string | null, latched: boolean): void {
    try {
      this.foldPoolOutBody(sn, cur, raw, atMs, witness, latched);
    } catch (e) {
      this.poolOutFailed('the tracker failed on a panel reading', e, 'the reading itself is taken as usual; the pool-out alarm may have missed it');
    }
  }

  /** One WARN line per distinct failure (at most eight are remembered). Never throws. */
  private poolOutFailed(what: string, e: unknown, consequence: string): void {
    const message = `${what} (${(e as Error)?.message ?? e})`;
    if (this.poolOutFailuresSaid.has(message) || this.poolOutFailuresSaid.size >= 8) return;
    this.poolOutFailuresSaid.add(message);
    try {
      (this.warnLogger ?? this.logger)(`pool-out: ${message} — ${consequence}.`);
    } catch {
      /* the log itself failed: nothing more can be said */
    }
  }

  /** Fold one REST body of a panel into its tracker, log what the tracker says and what changed in the panel's own
   *  fields, capture the body at a tracker event, and save. `atMs` is the body's time. */
  private foldPoolOutBody(sn: string, cur: DeviceSnapshot, raw: Record<string, unknown>, atMs: number, witness: string | null, latched: boolean): void {
    if (this.poolOutLoadNotes.length > 0) this.sayPoolOutLoadNotes(true);
    const diag = poolDiagFromRaw(raw);
    this.poolDiagBySn.set(sn, { diag, atMs });
    let grid: PoolObservation['grid'] = null;
    try {
      grid = this.poolOutGridSource ? this.poolOutGridSource(sn) : null;
    } catch {
      grid = null; // a verdict that could not be formed is not known
    }
    const step = advancePoolOut(this.poolOutBySn.get(sn) ?? emptyPoolOutState(), { atMs, online: cur.online === true, witness, latched, diag, grid });
    this.poolOutBySn.set(sn, step.state);
    this.poolOutLastBySn.set(sn, { atMs, signals: step.signals, skip: step.skip });
    const role = this.poolOutRole(sn);
    // Two panels: each line names its panel by role. One panel: the lines are as the tracker wrote them.
    const tagged = (line: string): string => (shp2Panels(this.snap.devices).sns.length > 1 ? line.replace(/^(pool-(?:out|diag))/, `$1 [${role.label}]`) : line);
    const kinds: PoolEventKind[] = [];
    for (const e of step.events) {
      if (e.type === 'first-fault') kinds.push('first-fault');
      else if (e.type === 'raised') kinds.push('raised');
      else if (e.type === 'cleared') kinds.push('ended');
    }
    // The alarm's id and its panel's name are latched AT the raise and let go at the end (both saved with the state
    // below: a raise and an end are each "changed").
    if (kinds.includes('ended')) this.poolOutCardBySn.delete(sn);
    if (kinds.includes('raised')) this.poolOutCard(sn);
    // The change log reads only a body that is NEW content: not an offline panel's, not a replayed or shadowed one
    // (the tracker's own ring decides), so a cloud serving an old body between two new ones invents no transition.
    let sigChanged = false;
    let changeLines: string[] = [];
    if (step.skip !== 'offline' && step.skip !== 'no-witness' && step.skip !== 'latched' && step.skip !== 'replayed') {
      const ch = poolDiagChanges(this.poolDiagSigBySn.get(sn) ?? null, diag, kinds.length > 0);
      changeLines = ch.lines;
      if (ch.changed) {
        this.poolDiagSigBySn.set(sn, ch.sig);
        sigChanged = true;
      }
    }
    // FIRST the save, so that nothing after it (a log sink, a capture) can cost a raise its place on disk. Saved at
    // once on a change; otherwise the last-reading stamp is refreshed at most once a minute, and only while a streak
    // or an alarm stands (or an earlier save failed).
    const sinceWrite = atMs - this.poolOutLastWriteMs;
    const standing = step.state.streak != null || step.state.episode != null;
    if (step.changed || sigChanged || ((standing || this.poolOutDirty) && (sinceWrite >= POOL_OUT_PERSIST_EVERY_MS || sinceWrite < 0))) this.writePoolOut(atMs);
    // Then the log: what the panel's fields did, before what the tracker made of this body.
    for (const line of changeLines) this.logger(tagged(line));
    for (const l of step.logs) (l.level === 'warn' ? this.warnLogger ?? this.logger : this.logger)(tagged(l.text));
    for (const kind of kinds) this.writePoolEvent(kind, atMs, role, raw, step.signals, tagged);
  }

  /** One capture file: the allowlisted keys of this body (poolOutRecord.ts). POOL_EVENT_KEEP are kept, and the oldest
   *  first-fault captures go first (poolEventsToDrop), so they are not simply the newest. The
   *  name is built from the instant, the kind and the panel's role only. A failure is logged once and costs nothing else. */
  private writePoolEvent(kind: PoolEventKind, atMs: number, role: { index: number; label: string }, raw: Record<string, unknown>, signals: PoolSignals | null, tagged: (line: string) => string): void {
    const dir = this.poolEventsDir;
    if (!dir) return;
    try {
      mkdirSync(dir, { recursive: true });
      atomicWriteFileSync(resolve(dir, poolEventFileName(kind, atMs, role.index)), poolEventCapture({ kind, atMs, panel: role.label, verdicts: signals ? poolVerdictsText(signals) : null, raw }));
      const names = readdirSync(dir).filter((n) => POOL_EVENT_FILE.test(n));
      // Too many: the oldest first-fault captures go first, so a run of streak starts cannot push a raise's capture out.
      const drop = poolEventsToDrop(names);
      for (const old of drop) unlinkSync(resolve(dir, old));
      const kept = names.length - drop.length;
      this.logger(tagged(`pool-out: captured the panel's keys at "${kind}" (${kept} capture${kept === 1 ? '' : 's'} kept).`));
    } catch (e) {
      if (!this.poolEventsWarned) {
        this.poolEventsWarned = true;
        (this.warnLogger ?? this.logger)(tagged(`pool-out: could not write an event capture (${(e as Error)?.message ?? e}) — the alarm and the log are unaffected.`));
      }
    }
  }

  /** v1.208.0 — the capture files on disk, oldest first (the debug view lists them by index; none is served by name). */
  poolEventNames(): string[] {
    if (!this.poolEventsDir) return [];
    try {
      return readdirSync(this.poolEventsDir).filter((n) => POOL_EVENT_FILE.test(n)).sort();
    } catch {
      return [];
    }
  }

  /** v1.208.0 — every panel's standing "Core out of the backup pool" alarm, by serial, for the ConnectivityContext
   *  (alerts.ts computeAlerts). From the STORE's state, not from a projection: an alarm stands through an offline
   *  panel, a stale shadow and a restart. Title and fault are latched; the detail is rebuilt here with the newest
   *  reading. */
  poolOutAlerts(nowMs: number): Map<string, PoolOutStanding> {
    const out = new Map<string, PoolOutStanding>();
    for (const [sn, st] of this.poolOutBySn) {
      let card: PoolOutCard | null = null;
      try {
        card = st.episode != null ? this.poolOutCard(sn) : null;
      } catch {
        card = null; // the alert set then names it from the device list, as far as it can
      }
      // CONTAINED: the alert monitor calls this inside every pass, before computeAlerts. A failure to word one
      // panel's alarm must not cost the pass (every other alarm), nor the alarm itself: it stands under its latched
      // title, with a detail that says its readings could not be worded.
      try {
        const parts = poolOutAlertParts(st, { nowMs, timeZone: siteTimeZone() });
        if (parts) out.set(sn, { ...parts, card });
      } catch (e) {
        this.poolOutFailed("a standing alarm's text could not be built", e, 'the alarm stands under its title, without its readings');
        try {
          const ep = st.episode;
          if (ep) {
            out.set(sn, {
              severity: poolOutSeverity(st) ?? 'warning',
              title: poolOutTitle(ep.k, ep.slots),
              fault: poolOutFault(ep.k, ep.slots),
              detail: "The panel's backup capacity has read under the sum of its slots. The readings behind this alarm could not be worded; the add-on's log has them.",
              spoken: "The panel's backup capacity has read under the sum of its slots.",
              facts: [],
              card,
            });
          }
        } catch {
          /* not even the latched title can be read: nothing to show for this panel */
        }
      }
    }
    return out;
  }

  /** v1.208.0 — the return notice for a panel whose alarm has ended: the newest end record, worded at `nowMs`. Null
   *  while an alarm stands for it, or when no end is on record (the monitor then sends its usual resolve text). */
  poolOutEndNotice(sn: string, nowMs: number, notBeforeMs?: number): { title: string; body: string } | null {
    // CONTAINED: asked inside the monitor's resolve dispatch, which retries on a failure.
    try {
      const st = this.poolOutBySn.get(sn);
      if (!st || st.episode != null) return null;
      const end = poolOutLatestEnd(st);
      // `notBeforeMs` (the boot sweep: the time of the push being resolved): an end older than that push is another
      // episode's, and says nothing about this one.
      if (end && notBeforeMs != null && end.atMs < notBeforeMs) return null;
      return end ? poolOutEndText(end, { nowMs, timeZone: siteTimeZone() }) : null;
    } catch (e) {
      this.poolOutFailed('the return notice could not be built', e, 'the resolve push carries the usual text');
      return null;
    }
  }

  /** v1.208.0 — when the alarm that was pushed at `pushedAtMs` ENDED on the tracker's evidence: the newest end record
   *  on file, when it is dated at or after that push — whether or not another alarm stands now. Null when there is
   *  none (the alarm pushed then still stands, or the file that held its end is lost). And null when the alarm
   *  standing now was raised at or before that push: a push follows its own alarm's raise, so that push is this
   *  alarm's, whatever an end record's date says (a host clock set back between an end and the next raise dates the
   *  end AFTER the push of the alarm that followed it, and the monitor would take that alarm for new at every pass).
   *  CONTAINED. */
  poolOutEndedSince(sn: string, pushedAtMs: number): number | null {
    try {
      const st = this.poolOutBySn.get(sn);
      const end = st ? poolOutLatestEnd(st) : null;
      if (st == null || end == null || end.atMs < pushedAtMs) return null;
      return st.episode != null && st.episode.raisedAtMs <= pushedAtMs ? null : end.atMs;
    } catch (e) {
      this.poolOutFailed('the end on file could not be read', e, 'the alarm standing is taken as the one already announced');
      return null;
    }
  }

  /** v1.208.0 — may the boot orphan sweep resolve this panel's pool-out alert? Only once its tracker has, IN THIS
   *  PROCESS, raised or seen a full clear dwell of healthy capacity, or holds the END of that alarm on file: an end
   *  record at or after `pushedAtMs`, the time of the push being resolved (poolOut.ts poolOutOrphanHoldReleased). A
   *  panel with no tracker state has none of them. CONTAINED: the sweep calls this inside the monitor's pass, and a
   *  state it cannot read is held, never a throw. */
  poolOutOrphanReleased(sn: string, pushedAtMs?: number): boolean {
    try {
      const st = this.poolOutBySn.get(sn);
      return st != null && poolOutOrphanHoldReleased(st, pushedAtMs);
    } catch (e) {
      this.poolOutFailed('the hold of the boot sweep could not be read', e, 'the Resolved of this alert stays held');
      return false;
    }
  }

  /** v1.208.0 — each panel's sensor state (poolOut.ts poolOutSensorState): one per panel ON THE ACCOUNT (a panel
   *  absent from PANEL_ABSENT_LISTS device lists no longer holds the plant's state at unknown), and one per panel with
   *  an alarm standing wherever it is listed (a missing panel does not end an alarm). A panel with no tracker state
   *  reads unknown. */
  poolOutSensorStates(nowMs: number): Array<'on' | 'off' | 'unknown'> {
    const standing = [...this.poolOutBySn].filter(([, st]) => st.episode != null).map(([sn]) => sn);
    return [...new Set([...this.accountPanels(), ...standing])].sort().map((sn) => {
      const st = this.poolOutBySn.get(sn);
      const state = st ? poolOutSensorState(st, nowMs) : 'unknown';
      // The state file was on disk at this start and could not be restored: what it held for this panel (an alarm, a
      // reference of every slot) is gone. OFF then, on a roster that leaves out a slot the panel's data holds, says
      // only that the remaining slots add up; a Core that was out with its slot no longer listed as connected reads
      // exactly so. Unknown until a start that restores a file. (With no file at all a first start cannot be told
      // from a lost one, and a panel with an empty slot would never read off: that case is in Known limits.)
      if (state === 'off' && st && this.poolOutLoadLost) {
        const diag = this.poolDiagBySn.get(sn)?.diag;
        if (diag && poolReferenceLeavesOut(diag, poolRoster(diag, st.baseline)).length > 0) return 'unknown';
      }
      return state;
    });
  }

  /** v1.208.0 — poolOutSensorStates for the two Home Assistant payload builders, CONTAINED: a failure here must not
   *  cost the whole state publish. It reads as one unknown panel (the plant's state is then unknown, never OFF). */
  poolOutSensorStatesSafe(nowMs: number): Array<'on' | 'off' | 'unknown'> {
    try {
      return this.poolOutSensorStates(nowMs);
    } catch (e) {
      this.poolOutFailed('the sensor state could not be read', e, 'Home Assistant reads unknown');
      return ['unknown'];
    }
  }

  /** v1.209.0 — the standing alarm's verdict on one panel's slots (poolOut.ts poolOutRead), for the force-charge tick
   *  and the planner's charge cap: the latched count and names, what stands against the latch (the return dwell, a
   *  contest, a larger count on its way), and the data time of the episode's newest COUNTED reading. A panel with no
   *  tracker state reads as no alarm. CONTAINED: both callers sit on
   *  the night-charge path, and a verdict that cannot be read is null there, which they take as no alarm: every
   *  connected slot is then counted for the rate and sent ON, as before this reader existed. */
  poolOutRead(sn: string): PoolOutRead | null {
    try {
      return poolOutRead(this.poolOutBySn.get(sn));
    } catch (e) {
      this.poolOutFailed("the standing alarm's slots could not be read for the force-charge", e, 'every connected slot is counted for its rate and sent ON');
      return null;
    }
  }

  /** v1.208.0 — what the recorder writes for one panel (poolOutRecord.ts poolRecordMetrics): the reader's view of the
   *  newest REST body, the tracker's verdicts on it and the tracker's state. */
  poolRecord(sn: string): { diag: PoolDiag | null; signals: PoolSignals | null; state: PoolOutState | null } {
    return { diag: this.poolDiagBySn.get(sn)?.diag ?? null, signals: this.poolOutLastBySn.get(sn)?.signals ?? null, state: this.poolOutBySn.get(sn) ?? null };
  }

  /** v1.208.0 — GET /api/debug/pool-out. Panels by role; no serial. */
  poolOutDebug(nowMs: number): Record<string, unknown> {
    const sns = [...new Set([...shp2Panels(this.snap.devices).sns, ...this.poolOutBySn.keys()])].sort();
    return poolOutDebugView(sns.map((sn) => ({
      panel: this.snap.devices[sn] ? this.poolOutRole(sn).label : 'a panel not in the device list',
      state: this.poolOutBySn.get(sn) ?? null,
      diag: this.poolDiagBySn.get(sn)?.diag ?? null,
      diagAtMs: this.poolDiagBySn.get(sn)?.atMs ?? null,
      signals: this.poolOutLastBySn.get(sn)?.signals ?? null,
      skip: this.poolOutLastBySn.get(sn)?.skip ?? null,
    })), this.poolEventNames(), nowMs);
  }

  /** Replace the full raw quota for a device (called after a REST refresh). */
  setDeviceQuota(sn: string, raw: Record<string, unknown>, source: 'rest' | 'mqtt' = 'rest') {
    const cur = this.snap.devices[sn];
    if (!cur) return;
    // v1.171.1 — an EMPTY payload must never replace a good one. On 2026-09-20 09:06 an
    // EcoFlow "success with no data" reply wiped the raw quota for every Core at once;
    // within one 20 s alert tick every pack alert evaluated against `packs: []` and
    // RESOLVED — a false "Resolved: Pack confirmed defective" was pushed for
    // the warranty pack and re-paged 100 s later. Keeping the last good quota makes the
    // empty answer a no-op, which is what a device that reported nothing means.
    if (raw == null || Object.keys(raw).length === 0) return;
    this.rawBySn.set(sn, raw);
    cur.projection = projectByProduct(cur.productName, raw);
    if (cur.projection?.kind === 'dpu') cur.stream = streamAfterBody(cur.stream, cur.projection.soc, this.dpuBodyIsNew(sn, cur.projection)); // v1.221.0 — a body can bear out a percent the stream carried, or deny it
    this.hidePhantomPacks(sn, cur);
    this.annotateStreamFlow(sn, cur); // v1.186.2 — liveFlow is display-only and the raw fields stay as polled; v1.187.0 streamInputW is the stream's own value, read by the vdiff knee
    // v1.142.0 — via the injectable clock (line ~116), matching the grace-hold and
    // err-onset trackers in this file. In production this IS Date.now.
    const nowQ = this.now();
    // v1.142.0 — did the CONTENT move, or did the cloud replay a shadow? v1.225.0 — asked first, of the body's own figures (takePanelBody).
    if (this.contentFreshnessPath == null) this.loadContentFreshness(nowQ);
    const witness = shp2ContentWitness(cur.projection);
    const fresh = advanceContentFreshness(this.contentFreshness.get(sn), witness, nowQ);
    if (fresh) this.contentFreshness.set(sn, fresh); else this.contentFreshness.delete(sn);
    const stale = isContentStale(fresh, nowQ);
    const wasStaleSinceMs = cur.contentStaleSinceMs ?? null;
    // v1.154.0 — the RELEASE goes through a latch with hysteresis (shp2Shadow.ts,
    // advanceShadowLatch). The latch side is still exactly `stale` above.
    const prevLatch = this.shadowLatch.get(sn);
    const latch = advanceShadowLatch(prevLatch, fresh, stale);
    if (latch) this.shadowLatch.set(sn, latch); else this.shadowLatch.delete(sn);
    const latched = latch != null;
    cur.contentStaleSinceMs = latch ? latch.sinceMs : null;
    const body = cur.projection?.kind === 'shp2' ? this.takePanelBody(sn, cur.projection, raw, witness, latched, nowQ) : null;
    const wasHeld = (this.poolTrioSource.get(sn) ?? 'live') !== 'live'; // v1.225.0 — or refused with nothing to show in its place (BackupPoolHold.expired)
    this.applyBackupPoolGraceHold(sn, cur.projection, body?.worth);
    const asItCame = cur.projection?.kind === 'shp2' ? cur.projection : undefined;
    // v1.225.0 — NOTHING OF AN OLDER BODY IS SHOWN. The hold keeps the pool of the newest one; the reserve, the grid word, the watts and the
    // slots of the older stood beside it, a state the panel never was in: 80 % of now over the reserve of 85 of an hour ago was an
    // "at or below reserve", critical, with the grid there. So the newest body stays on show whole. Where the hold takes the older one's
    // pool figures (nothing newer is known, or they are the likelier ones), it is shown as it came. After a restart the newest body itself is
    // not there to be shown: then the older one is, but for its pool, which reads unknown, and gives way to one less old.
    let older = false;
    let late = false;
    let oldOnShow = false;
    if (body != null && cur.projection?.kind === 'shp2') {
      const { backupBatPercent, backupFullCapWh, backupRemainWh } = cur.projection;
      const { served } = body;
      const shown = this.bodyShown.get(sn);
      older = served?.older === true;
      // The newest one AGAIN is late, too, where the cloud had stopped answering in between. One that is served without a break has set the
      // replay latch by then, and is the latch's: late is only one that was so before it set, or that comes for the first time.
      late = served?.late === true && (served.first || !latched || (served.n === shown?.n && shown.late));
      const trio = this.poolTrioSource.get(sn);
      const lessOld = trio === 'none' && served?.n != null && shown?.n != null && served.n > shown.n;
      const kept = older && shown != null && trio !== 'live' && !lessOld;
      const saidMs = this.olderBodySaidMs.get(sn);
      if (older && trio !== 'live' && served?.n !== shown?.n && (saidMs == null || nowQ < saidMs || nowQ - saidMs >= OLDER_BODY_LOG_EVERY_MS)) {
        this.olderBodySaidMs.set(sn, nowQ);
        const [its, stays, last] = [body.pct, backupBatPercent, this.backupPoolHoldBySn.get(sn)?.pct].map((pct) => (pct == null ? null : `${pct}%`));
        this.logger(`backup-pool: the cloud serves an older body of this panel (its pool: ${its ?? 'unread'}) — ${kept
          ? `none of it is shown, the figures of a newer one stay (pool ${stays ?? 'unknown'}, sn=${sn})`
          : `it is shown but for its pool, which reads unknown until a newer one comes (the pool's last figure: ${last ?? 'not known'}, sn=${sn})`}`);
      }
      if (kept) {
        cur.projection = { ...shown.projection, backupBatPercent, backupFullCapWh, backupRemainWh };
      } else {
        if (late && served != null && !(served.n === shown?.n && shown.late)) this.logger(`backup-pool: the panel sent this body ${Math.round((nowQ - served.sinceMs) / 60_000)} min ago (its pool: ${body.pct ?? 'unread'}${body.pct == null ? '' : '%'}) — it is shown, and is no reading of now (sn=${sn})`);
        this.bodyShown.set(sn, { projection: cur.projection, raw, sinceMs: body.sinceMs ?? nowQ, setAtMs: served?.sentMs ?? nowQ, n: served?.n, late });
      }
      // The one ON SHOW is itself an older one (after a restart, when it is all there is, for as long as it is; or the likelier one), or was late.
      const { n, late: lateOnShow } = this.bodyShown.get(sn)!;
      oldOnShow = lateOnShow || (n != null && n < newestBodyNumber(this.poolBodies.get(sn)));
      // Gone back: from an older body on, or a late one, through the newest one served again, to one that is new (or cannot be told, and is believed).
      const goesOnBack = this.wentBackAtMs.has(sn) && served?.isNew === false;
      if (!older && !oldOnShow && !goesOnBack) this.wentBackAtMs.delete(sn);
      else if (!goesOnBack || nowQ < this.wentBackAtMs.get(sn)!) this.wentBackAtMs.set(sn, nowQ);
      const backAtMs = this.wentBackAtMs.get(sn);
      cur.shownBodySinceMs = backAtMs == null ? undefined : this.bodyShown.get(sn)!.sinceMs;
      // As long without a new body as makes ONE body served over and over a replay: so are several in turn. And a panel that counted as
      // replayed stays so until a new body comes: three old ones in a row let go of the latch, too.
      if (backAtMs != null && (wasStaleSinceMs != null || nowQ - backAtMs >= SHP2_SHADOW_MIN_MS)) {
        cur.contentStaleSinceMs = Math.min(wasStaleSinceMs ?? backAtMs, latch?.sinceMs ?? Infinity);
      }
    }
    this.trackDpuErrOnset(sn, cur.projection);
    this.trackShp2SrcErrOnsets(sn, cur.projection, body != null && cur.shownBodySinceMs != null ? asItCame : undefined);
    this.trackMpptErrOnsets(sn, cur.projection);
    cur.raw = INCLUDE_RAW ? raw : undefined;
    cur.lastUpdated = nowQ;
    cur.lastQuotaAtMs = nowQ;
    cur.lastTelemetryAtMs = nowQ;
    this.noteDpuContent(sn, cur, nowQ); // v1.181.0
    // v1.225.0 — an older body's word is no reading of the grid: the newest one's stays, on file too. While the cloud goes back, that of the
    // body on show is as old as the body.
    if (cur.projection?.kind === 'shp2' && cur.projection.gridConnected != null && !older) {
      const prev = cur.lastGridReading;
      cur.lastGridReading = { connected: cur.projection.gridConnected, sta: cur.projection.gridSta ?? null, atMs: cur.shownBodySinceMs ?? nowQ };
      // v1.180.0 — persisted only when it CHANGES (not every 60 s poll).
      if (prev?.connected !== cur.lastGridReading.connected || prev?.sta !== cur.lastGridReading.sta) {
        this.persistGridReading(sn, cur.lastGridReading);
      } else if (this.gridReadingDirty) {
        this.writeGridReadings(); // a failed save retries on each panel reading until it lands
      }
    }
    // v1.185.0 — the panel's roster, remembered (and persisted on change) for when it goes dark.
    if (cur.projection?.kind === 'shp2') {
      const roster = (cur.projection.sources ?? []).filter((x) => x.isConnected && x.sn).map((x) => x.sn as string).sort();
      if (roster.length > 0) {
        cur.lastRoster = roster;
        if (this.panelRosters.get(sn)?.join(',') !== roster.join(',')) {
          if (this.housePanelPath == null) this.loadHousePanel();
          this.panelRosters.set(sn, roster);
          this.writeHousePanel();
        }
      }
    }
    if (body != null && cur.projection?.kind === 'shp2') {
      const { served } = body;
      cur.bodyOlder = oldOnShow ? true : undefined;
      cur.olderBodyPct = older ? body.pct ?? undefined : undefined;
      // v1.226.0 — how old the grid word ON SHOW is: as old as the newest marked body's, where it is the same word. An answer without a mark, or one of
      // before that is shown for want of a newer, has no time of its own: it was given the newest mark's, and an old Grid OK that came after a "not
      // detected" was one of now.
      if (served != null && !older) {
        const word = gridWordAfter(this.gridWords.get(sn), served.bodies, asItCame?.gridConnected ?? null);
        if (word) this.gridWords.set(sn, word);
      }
      // v1.231.0 — an answer without an upload mark cannot be told from one of before: while the reserve in it is the same, it is as old as its figures.
      const reservePct = asItCame?.backupReserveSoc;
      if (reservePct != null && !older) {
        const before = this.reserveWords.get(sn);
        this.reserveWords.set(sn, { pct: reservePct, atMs: served?.sentMs ?? (before?.pct === reservePct ? Math.max(before.atMs, body.sinceMs ?? 0) : nowQ) });
      }
      const dated = this.gridWords.get(sn);
      // v1.228.0 — left out of this answer, the last word stands (lastGridReading), and is as old as it is; after a start, as the newest message on file.
      if (cur.projection.gridConnected != null) cur.gridWordAtMs = dated?.connected === cur.projection.gridConnected ? dated.atMs : undefined;
      else if (dated?.connected != null && dated.connected === cur.lastGridReading?.connected) cur.gridWordAtMs = dated.atMs;
      // v1.221.0 — the pool percent's own clock (DeviceSnapshot.poolRead): the percent shown is this body's own, not
      // the one the store holds over it, and the poll is new content (or cannot be judged, which is believed), or the one on
      // which a hold runs out and the store first shows a body's own percent.
      // Stamped with the ARRIVAL OF THE BODY: on that last poll it is a repeat, ten minutes old. The memory of bodies says
      // since when this very body has been served, and whether a newer one has followed it (advanceBodies). A body
      // that has no witness is believed as it comes, and what is known of the others stands.
      // v1.225.0 — a body of before the restart is no reading of this process, whichever of them it is (poolBodiesBefore), and neither is
      // one that was uploaded before the panel was first listed in it.
      const ofBefore = served != null && (served.n <= (this.poolBodiesBefore.get(sn) ?? -1) || (!served.isNew && served.sinceMs < (this.firstListedAtBySn.get(sn) ?? 0)));
      const poolPct = ofBefore ? null : cur.projection.backupBatPercent;
      if (poolPct != null && this.poolTrioSource.get(sn) === 'live' && (body.isNew || witness == null || wasHeld)) {
        cur.poolRead = { pct: poolPct, atMs: body.sinceMs ?? nowQ };
        if (body.worth.fallBorneOut) cur.poolRead.borneOut = true; // v1.225.0
        if (cur.projection.backupFullCapWh != null) this.notePoolReading(sn, { atMs: cur.poolRead.atMs, fullCapWh: cur.projection.backupFullCapWh }, nowQ);
        if (!late) this.poolReadAgain(sn, cur.poolRead.atMs, latched); // v1.224.0
      }
      // v1.188.1 — the panel's content clock for the recorder's gate (shp2Shadow.ts advanceBodySeen):
      // a body not seen since the content froze is new content, whatever the latch's release.
      // v1.225.0 — but not one the cloud has served before, an older one or the newest again after it, nor one that was late: none is a reading of now.
      if (body.isNew && served?.isNew !== false) cur.contentNewAtMs = nowQ;
      if (served?.isNew !== false) cur.spokeAtMs = nowQ; // v1.225.0
    }
    // Saved past the memory of bodies above, so that a restart knows this one too (v1.225.0). A repeat as well: what is held is as fresh as that.
    if (body != null) this.saveContentFreshness();
    // v1.208.0 — the pool-out tracker reads this body: the RAW map (never the projection's held trio), stamped with
    // the body's own time, with the latch as it stands after this poll. v1.225.0 — an older body, or a late one, is to it as one of a latched panel.
    if (source === 'rest' && cur.projection?.kind === 'shp2') this.foldPoolOut(sn, cur, raw, nowQ, witness, latched || older || late);
    const isStale = cur.contentStaleSinceMs != null;
    if (isStale !== (wasStaleSinceMs != null) && latched === (prevLatch != null)) { // v1.225.0 — not by the latch: the body on show is an old one, or a new one has come
      (isStale ? (this.warnLogger ?? this.logger) : this.logger)(isStale
        ? `shp2-shadow: ${cur.deviceName} (${sn}) no new payload for ${Math.round((nowQ - (this.wentBackAtMs.get(sn) ?? nowQ)) / 60_000)} min — the cloud answers with older ones, a STALE SHADOW; grid readings are being treated as UNKNOWN`
        : `shp2-shadow: ${cur.deviceName} (${sn}) a new payload has come`);
    } else if (latched !== (prevLatch != null)) {
      // v1.187.10 (log review) — the latch SETTING is the root condition (grid presence UNKNOWN, the
      // telemetry-blind verdict) and goes to the warn sink; its parallel symptoms (msg-rate-floor,
      // self-heal) already logged at WARN while it sat at INFO. The release lines stay INFO.
      (latched ? (this.warnLogger ?? this.logger) : this.logger)(
        latched
          ? `shp2-shadow: ${cur.deviceName} (${sn}) payload has not moved across ${fresh?.repeats} polls (${Math.round((nowQ - (fresh?.firstSeenMs ?? nowQ)) / 1000)}s) — the cloud is serving a STALE SHADOW; grid readings are being treated as UNKNOWN`
          : witness == null
            ? `shp2-shadow: ${cur.deviceName} (${sn}) payload is unmeasurable — releasing the stale latch (no witness is not evidence of a shadow)`
            : `shp2-shadow: ${cur.deviceName} (${sn}) payload is moving again (${SHP2_SHADOW_CLEAR_DISTINCT} distinct new readings)`,
      );
    } else if (latch && prevLatch && latch.moved.length > prevLatch.moved.length) {
      this.logger(
        `shp2-shadow: ${cur.deviceName} (${sn}) payload moved (${latch.moved.length}/${SHP2_SHADOW_CLEAR_DISTINCT}) — holding the stale latch until the movement is sustained`,
      );
    } else if (latch && prevLatch && latch.moved.length < prevLatch.moved.length && latch.frozenWitness === prevLatch.frozenWitness) {
      this.logger(
        `shp2-shadow: ${cur.deviceName} (${sn}) the frozen payload reappeared — movement count reset (0/${SHP2_SHADOW_CLEAR_DISTINCT}); the cloud is still replaying it`,
      );
    }
    cur.lastError = undefined;
    this.lastSourceBySn.set(sn, source);
    this.snap.generatedAt = Date.now();
    this.emit('change', this.snap, sn);
  }

  /**
   * v1.142.0 — per-SN content-freshness state for the cloud-shadow detector.
   *
   * v1.148.0 — PERSISTED. The map was in-memory only, so every process start
   * disarmed the fail-safe until 5 consecutive identical payloads AND 4 minutes
   * had re-accumulated. Measured: a freshly booted process published
   * `grid_power_home = 7618 W` alongside `shp2_payload_frozen = 0` — 7,618 being
   * the exact value the PREVIOUS process had already declared a stale shadow
   * ~2 minutes earlier. ~60-90 s of a 7.6 kW ghost on the alarm path, and in
   * `resolveGridBackstop` `importLive` is the one backstop term exempt from both
   * `poolDischargingAtFloor` and `floorWithoutFlow`, so a frozen positive reading
   * disables the very guards that would catch it. This is the v1.140.0 restart
   * door, one file over.
   *
   * ★ `firstSeenMs` is RE-STAMPED at rehydrate, deliberately. Carrying the
   * original across downtime would let the duration half of the AND be satisfied
   * by history, so one matching poll after a long gap would latch stale
   * immediately. That fails safe, but it is a nuisance-alarm path: at the reserve
   * floor it removes backstopping and can escalate a benign grid-up low-SoC to
   * critical. The repeat count is likewise reset — what survives a restart is
   * WHICH witness we last saw, not how long we had been seeing it.
   */
  private contentFreshness = new Map<string, import('./shp2Shadow.js').ContentFreshness>();
  /**
   * v1.154.0 — the release-side hysteresis state, per SN. Held HERE, beside the
   * freshness map, and deliberately not on DeviceSnapshot: setDeviceList rebuilds
   * that object from a literal every 60 s and drops any field it does not name.
   * `contentStaleSinceMs` is the published view of this latch. Not persisted: a
   * restart already re-arms the latch side from scratch (see the note below).
   */
  private shadowLatch = new Map<string, import('./shp2Shadow.js').ShadowLatch>();
  /** v1.220.1 — when the panel content now standing was first seen: the earliest over `sns`. A latched replay answers with
   *  the latch's own start, which its two-reading release does not move; any other body with its first sighting. Null when
   *  none of them has a measurable body. Read by the telemetry-blind clock (telemetryBlind.ts notePollFailed).
   *  v1.225.0 — older bodies in turn are such a replay after as long as one body is (setDeviceQuota), and count from the first of them. */
  panelContentSinceMs(sns: readonly string[]): number | null {
    const since = sns
      .map((sn) => this.snap.devices[sn]?.contentStaleSinceMs ?? this.contentFreshness.get(sn)?.firstSeenMs)
      .filter((ms): ms is number => ms != null);
    return since.length > 0 ? Math.min(...since) : null;
  }
  /** v1.188.1 — each panel's previous body and the bodies since its content froze (advanceBodySeen),
   *  for `contentNewAtMs`. In memory only, like the latch. */
  // v1.220.3 — but for its first `last`: loadContentFreshness takes it from the witness on file, so a restart does not make
  // a replayed body new. The bodies since a latch are this process's alone.
  private bodySeen = new Map<string, import('./shp2Shadow.js').BodySeen>();
  private contentFreshnessPath: string | null = null;

  /**
   * v1.180.0 — the SHP2's last NOT-OK grid reading per SN, persisted so the declared-grid veto
   * (gridState.ts) survives a restart. Without it, an outage with `input_boolean.grid_available`
   * ON, a panel gone cloud-dark (an outage that also takes the ISP down) and an add-on restart
   * (watchdog, host reboot, update) left the veto with no input: refreshAll fetches quota only
   * for devices listed online, so the panel stayed unprojected and "grid present" came back for
   * as long as it stayed dark. Only `connected: false` is kept: a Grid OK reading deletes the
   * entry (the veto clears on evidence) and is never rehydrated (presence needs a fresh
   * readback; a persisted "1" must assert nothing). No age limit — the veto clears on evidence,
   * not silence; the cost is a stale "no grid" after a long dark period until the panel
   * reports. Best-effort like the shadow witness: absent or corrupt starts cold (the pre-v1.180
   * behaviour).
   */
  private gridReadingPath: string | null = null;
  private persistedGridReadings = new Map<string, { connected: boolean; sta: number | null; atMs: number }>();
  /** v1.180.0 — persisted serials not yet seen in any /device/list this process. */
  private unseenPersistedGrid = new Set<string>();

  private loadGridReadings(): void {
    // Production (the add-on, SUPERVISOR_TOKEN set) persists next to the DB; elsewhere only an
    // explicit GRID_READING_PATH does — a shared default file would let one test process's
    // reading rehydrate into another's store ('' = disabled).
    this.gridReadingPath = process.env.GRID_READING_PATH
      ?? (process.env.SUPERVISOR_TOKEN ? resolve(process.cwd(), config.dbPath, '..', 'grid-reading.json') : '');
    if (!this.gridReadingPath) return;
    try {
      const raw = JSON.parse(readFileSync(this.gridReadingPath, 'utf8')) as Record<string, { connected?: unknown; sta?: unknown; atMs?: unknown }>;
      for (const [sn, v] of Object.entries(raw ?? {})) {
        if (v && v.connected === false && typeof v.atMs === 'number' && Number.isFinite(v.atMs)) {
          this.persistedGridReadings.set(sn, { connected: false, sta: typeof v.sta === 'number' ? v.sta : null, atMs: v.atMs });
          this.unseenPersistedGrid.add(sn);
        }
      }
    } catch { /* absent or corrupt → start cold */ }
  }

  private persistGridReading(sn: string, r: { connected: boolean; sta: number | null; atMs: number }): void {
    if (this.gridReadingPath == null) this.loadGridReadings();
    if (!this.gridReadingPath) return; // persistence disabled (see loadGridReadings)
    if (r.connected === false) this.persistedGridReadings.set(sn, { ...r });
    else if (!this.persistedGridReadings.delete(sn)) return; // Grid OK and nothing persisted: no write
    this.writeGridReadings();
  }

  /** v1.181.0 — the last content witness per Core; contentChangedAtMs moves only when it does. */
  private dpuWitness = new Map<string, string>();
  private noteDpuContent(sn: string, cur: DeviceSnapshot, nowMs: number): void {
    const w = dpuContentWitness(cur.projection);
    if (w == null) return;
    const prev = this.dpuWitness.get(sn);
    this.dpuWitness.set(sn, w);
    // First sight only SEEDS the witness: after a restart the first body may itself be a replay,
    // so the clock starts at the first real CHANGE (seconds for a Core streaming MQTT).
    if (prev != null && prev !== w) cur.contentChangedAtMs = nowMs;
  }

  /** v1.221.0 — the witness of each Core's last REST BODY, taken of the body alone. dpuWitness above cannot tell a body served
   *  again: the stream's messages move the projection between two polls, and the old body moves it back. */
  private dpuBodyWitness = new Map<string, string>();
  /** v1.221.0 — is this Core's REST body another one than the last? False for the first of the process: nothing to tell it by. */
  private dpuBodyIsNew(sn: string, body: Projection): boolean {
    const w = dpuContentWitness(body);
    const prev = this.dpuBodyWitness.get(sn);
    if (w != null) this.dpuBodyWitness.set(sn, w);
    return w != null && prev != null && prev !== w;
  }

  private gridReadingDirty = false;
  private gridReadingWriteWarned = false;

  /** Atomic (temp + rename, so a crash mid-write cannot corrupt the file); a failure is logged
   *  once and retried on every later panel reading (setDeviceQuota), not dropped. */
  private writeGridReadings(): void {
    const path = this.gridReadingPath;
    if (!path) return;
    try {
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(this.persistedGridReadings)));
      renameSync(tmp, path);
      this.gridReadingDirty = false;
    } catch (e) {
      this.gridReadingDirty = true;
      if (!this.gridReadingWriteWarned) {
        this.gridReadingWriteWarned = true;
        this.logger(`grid-reading: could not save the panel's grid reading (${(e as Error)?.message ?? e}) — retrying on each panel reading`);
      }
    }
  }

  /**
   * v1.184.0 — the operator's "the grid is back" for a veto held on a reading the panel is not
   * refreshing: stamps gridVetoClearedAtMs on every panel device (projected or listed) and forgets
   * the persisted readings. Returns how many panels it stamped.
   */
  clearGridVeto(nowMs: number = this.now()): number {
    let n = 0;
    for (const d of Object.values(this.snap.devices)) {
      if (d.projection?.kind === 'shp2' || isShp2Product(d.productName)) {
        d.gridVetoClearedAtMs = nowMs;
        // Reset the latch too: otherwise the panel's next "no grid" MATCHES it, counts as no
        // change, and is never saved again — a restart while the panel is dark would then lose it.
        d.lastGridReading = undefined;
        n++;
      }
    }
    if (this.persistedGridReadings.size > 0) {
      this.persistedGridReadings.clear();
      this.unseenPersistedGrid.clear();
      this.writeGridReadings();
    }
    this.snap.generatedAt = nowMs;
    this.emit('change', this.snap);
    return n;
  }

  private persistedGridAbsentLogged = false;

  /**
   * v1.180.0 — a persisted NOT-OK reading for the grid resolver while its panel has NOT yet
   * appeared in any /device/list this process: the cloud unreachable since the restart
   * (refreshAll throws before setDeviceList), or lists that come back empty or without the panel
   * (a cloud-side glitch, not evidence). Once the panel is listed, the reading lives on its
   * device (lastGridReading) instead; a different panel listed prunes it (setDeviceList). The
   * resolver uses this only when the device map has no panel at all. Wired in index.ts via
   * setPersistedGridAbsentSource.
   */
  persistedGridAbsent(): { sta: number | null; atMs: number } | null {
    const sn = [...this.unseenPersistedGrid].find((s) => this.persistedGridReadings.get(s)?.connected === false);
    const r = sn != null ? this.persistedGridReadings.get(sn) : undefined;
    if (!r) return null;
    if (!this.persistedGridAbsentLogged) {
      this.persistedGridAbsentLogged = true;
      this.logger(`grid-reading: the device list is unreachable since the restart; the panel's last grid reading from before it (gridSta=${r.sta}, ${new Date(r.atMs).toISOString()}) keeps a grid declared present vetoed`);
    }
    return { sta: r.sta, atMs: r.atMs };
  }

  private contentFreshnessFile(): string {
    return this.contentFreshnessPath
      ?? (process.env.SHADOW_WITNESS_PATH ?? resolve(process.cwd(), config.dbPath, '..', 'shadow-witness.json'));
  }

  /** v1.148.0 — load the shadow witness written by the previous process. */
  private loadContentFreshness(nowMs: number): void {
    const path = this.contentFreshnessFile();
    this.contentFreshnessPath = path;
    try {
      const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, { witness?: unknown; bodies?: unknown; poolLastRead?: Partial<PoolReading>; poolHold?: unknown; poolRun?: unknown; gridWord?: unknown; reserveWord?: unknown }>;
      for (const [sn, v] of Object.entries(raw ?? {})) {
        if (v && typeof v.witness === 'string' && v.witness.length > 0) {
          // Witness only. Clock and count restart — see the note above.
          this.contentFreshness.set(sn, { witness: v.witness, firstSeenMs: nowMs, repeats: 1 });
          this.lastWitness.set(sn, v.witness); // v1.225.0
          // v1.220.3 — and it is the body before the panel's first one in this process (advanceBodySeen): that first body is
          // new content only when it differs from it. Unseeded, the first body after every restart was new, and the cloud
          // replaying the panel's body of before an outage ended a standing "Reserve alarm blind" with "Resolved" (alerts.ts
          // standingReserveBlindSince: a repeat stamps no poolRead). No file, or no entry for the panel: its first body is new, as before.
          this.bodySeen.set(sn, { last: v.witness, sinceLatch: null });
          // v1.225.0 — and the last bodies of before the restart (advanceBodies), so that one of THEM served again is known as
          // well. Only the very last was: the cloud answering with the body before it was taken for a reading, and that ended a
          // "Reserve alarm blind" with the pool unread. A file without them: only the last is known, as before.
          const bodies = bodiesFromFile(v.bodies);
          if (bodies.size > 0) {
            this.poolBodies.set(sn, bodies);
            this.poolBodiesBefore.set(sn, newestBodyNumber(bodies));
          }
          const { atMs, fullCapWh } = v.poolLastRead ?? {};
          if (typeof atMs === 'number' && typeof fullCapWh === 'number') this.poolLastRead.set(sn, { atMs, fullCapWh });
          const [hold, run] = [holdFromFile(v.poolHold, (n) => placeOnFile(v.bodies, n), nowMs), runFromFile(v.poolRun)];
          if (hold) this.backupPoolHoldBySn.set(sn, hold);
          if (run) this.poolRuns.set(sn, run);
          const gridWord = gridWordFromFile(v.gridWord);
          if (gridWord) this.gridWords.set(sn, gridWord);
          const reserveWord = reserveWordFromFile(v.reserveWord);
          if (reserveWord) this.reserveWords.set(sn, reserveWord);
        }
      }
    } catch { /* absent or corrupt → start cold, which is the pre-v1.148.0 behaviour */ }
  }

  /** v1.148.0 — best-effort; losing it costs one re-arm window. v1.225.0 — and the first bodies after a restart are then judged by nothing:
   *  written whole or not at all, for a power cut is when that counts. */
  private saveContentFreshness(): void {
    if (!this.contentFreshnessPath) return;
    try {
      const out: Record<string, { witness: string; bodies: ReturnType<typeof bodiesToFile>; poolLastRead?: PoolReading; poolHold?: BackupPoolHold | null; poolRun?: PoolRun; gridWord?: GridWord; reserveWord?: ReserveWord }> = {};
      // v1.225.0 — with the last bodies, the last reading of the pool, and all that the next body is judged by.
      for (const [sn, witness] of this.lastWitness) {
        out[sn] = { witness, bodies: bodiesToFile(this.poolBodies.get(sn)), poolLastRead: this.poolLastRead.get(sn), poolHold: this.backupPoolHoldBySn.get(sn), poolRun: this.poolRuns.get(sn), gridWord: this.gridWords.get(sn), reserveWord: this.reserveWords.get(sn) };
      }
      atomicWriteFileSync(this.contentFreshnessPath, JSON.stringify(out));
    } catch { /* best effort */ }
  }

  /** Merge a delta (partial) quota into the cached raw and re-project. */
  mergeDeviceQuota(sn: string, partial: Record<string, unknown>, source: 'rest' | 'mqtt' = 'mqtt') {
    const cur = this.snap.devices[sn];
    if (!cur) return;
    // v0.25.0 — merge the delta IN PLACE instead of cloning the whole raw map.
    // The raw map is large (5 packs × cell-temp/voltage arrays + ~hundreds of
    // keys); `partial` is tiny (one cmdId's fields). `{...prev,...partial}` used
    // to re-allocate the entire map on every ~1 Hz MQTT delta — pure GC churn.
    // IMMUTABILITY CONTRACT: this raw map is now mutated in place, so callers
    // must NOT retain a reference expecting it to stay frozen. Safe for every
    // current consumer: `partial` is always a freshly-built object (never aliases
    // prev); mqtt.ts reads getRaw() BEFORE this merge; projectByProduct rebuilds
    // a fresh projection below; the WS frame is JSON-stringified per frameSeq;
    // the analytics worker gets a structuredClone via postMessage. Do not add a
    // lazy consumer that holds this reference across merges.
    const merged = this.rawBySn.get(sn) ?? {};
    Object.assign(merged, partial);
    this.rawBySn.set(sn, merged);
    if (source === 'mqtt') this.noteStreamPackFlow(sn, partial);
    const percentBefore = cur.projection?.kind === 'dpu' ? cur.projection.soc : null; // v1.221.0 — noteStream, below
    cur.projection = projectByProduct(cur.productName, merged);
    this.hidePhantomPacks(sn, cur);
    this.annotateStreamFlow(sn, cur);
    this.applyBackupPoolGraceHold(sn, cur.projection);
    this.trackDpuErrOnset(sn, cur.projection);
    this.trackShp2SrcErrOnsets(sn, cur.projection);
    this.trackMpptErrOnsets(sn, cur.projection);
    cur.raw = INCLUDE_RAW ? merged : undefined;
    cur.lastUpdated = Date.now();
    cur.lastTelemetryAtMs = cur.lastUpdated; // v1.176.0 — content landed
    this.noteDpuContent(sn, cur, cur.lastUpdated); // v1.181.0
    if (source === 'mqtt') this.noteStream(cur, DPU_UNIT_SOC_KEY in partial, percentBefore); // v1.221.0
    cur.lastError = undefined;
    this.lastSourceBySn.set(sn, source);
    this.snap.generatedAt = Date.now();
    this.emit('change', this.snap, sn);
  }

  setDeviceOnline(sn: string, online: boolean) {
    const cur = this.snap.devices[sn];
    if (!cur || cur.online === online) return;
    cur.online = online;
    cur.onlineChangedAtMs = Date.now();
    cur.onlineChangedVia = 'status';
    // v1.142.0 — this bump is DELIBERATE and stays: `lastUpdated` feeds the 3-min
    // 'Telemetry stale' alarm, and a 6 s /status flip must not raise a
    // self-clearing stale alert. What it must NOT do is vouch for the PROJECTION,
    // which this path never refreshes — so `lastQuotaAtMs` is untouched and every
    // control readback keys on that instead.
    cur.lastUpdated = Date.now();
    this.snap.generatedAt = Date.now();
    this.logger(`mqtt-status: ${cur.deviceName} (${sn}) → ${online ? 'ONLINE' : 'OFFLINE'} (via /status topic)`);
    this.emit('change', this.snap, sn);
  }

  setDeviceError(sn: string, error: string) {
    const cur = this.snap.devices[sn];
    if (!cur) return;
    cur.lastError = error;
    // v0.97.0 (re-audit #4) — do NOT bump lastUpdated on a poll FAILURE. lastUpdated
    // is the "last fresh telemetry" clock the 'Telemetry stale' alarm keys on; a
    // recurring REST error (device still listed online, projection frozen) used to
    // reset it every ~60s, holding the device under the 3-min stale threshold forever
    // and defeating the safety-net. Record the failure time separately instead; a
    // live MQTT delta on a healthy device still bumps lastUpdated via mergeDeviceQuota.
    cur.lastErrorAt = Date.now();
    this.snap.generatedAt = Date.now();
    this.emit('change', this.snap, sn);
  }
}

/**
 * v0.75.0 — resolve a human-readable display name for a device. EcoFlow's
 * `/device/list` returns `deviceName === sn` when the owner never set a friendly
 * name, so the raw serial leaks into the UI and the recurring "<SN> is flagged
 * offline" info-alert (live example: KT21XXX0XX000011, deviceName == its SN,
 * productName == "WAVE 2"). Conservatively override ONLY when the cloud name is
 * missing or is exactly the SN: prefer the cloud `deviceName` (a real name), then
 * the `productName`, then fall back to the SN. Trim before comparing so a padded
 * name still reads as "real". Pure + side-effect-free for unit testing.
 */
export function resolveDeviceName(
  deviceName: string | null | undefined,
  productName: string | null | undefined,
  sn: string,
): string {
  const name = (deviceName ?? '').trim();
  if (name !== '' && name !== sn.trim()) return name;
  const product = (productName ?? '').trim();
  if (product !== '') return product;
  return sn;
}

/**
 * v1.191.0 (S8, CA4) — is this cloud name a placeholder the owner never replaced (missing, blank, or
 * the bare serial)? Exactly the case in which resolveDeviceName falls back to the product name or the
 * serial.
 */
export function isFallbackName(deviceName: string | null | undefined, sn: string): boolean {
  const name = (deviceName ?? '').trim();
  return name === '' || name === sn.trim();
}

function guessProductFromName(name: string): string {
  const n = name.toLowerCase();
  if (n.includes('delta pro ultra') || n.startsWith('core ')) return 'DELTA Pro Ultra';
  if (n.includes('smart home panel')) return 'Smart Home Panel 2';
  if (n.includes('powerinsight')) return 'PowerInsight';
  if (n.includes('delta 3 plus')) return 'DELTA 3 Plus';
  if (n.includes('river 3 plus')) return 'RIVER 3 Plus';
  if (n.includes('evse') || n.includes('car charger')) return 'EVSE';
  if (n.includes('wave 2')) return 'WAVE 2';
  if (n.includes('smart generator')) return 'Smart Generator 3000';
  return 'Unknown';
}

/**
 * v1.187.10 (log review 10-03) — the open quota-failure EPISODE per device: the error code its
 * breadcrumb was logged with. Deleted (with a recovery line) when the device's quota fetch succeeds.
 *
 * v1.40.0 kept a once-per-PROCESS set keyed by serial, and every failure line carried the wording
 * written for the permanent product-class 1006 case. On 10-02 the vendor answered 1020 ("Request
 * frequency too fast") to Cores 3, 5 and 1 for one poll, then to Core 2 and the alarm-path panel
 * 16 minutes later: the lines said "serves from device/list presence only (logged once per
 * session)" — false for a Core that recovered within 60 s — and Cores 5 and 1, failing again, got
 * no line at all; a third Core 2 failure at 15:13 left no cause anywhere in the journal. Keyed on
 * serial + code and reset on success, each episode logs its code once and its recovery once, and a
 * standing 1006 device still logs once per process.
 */
const quotaErrOpen = new Map<string, string>();

/** v1.187.10 — the class of a quota-fetch error, for the episode key and the poll summary. Pure. */
export function quotaErrorCode(msg: string): string {
  const api = /EcoFlow API error (\d+)/.exec(msg);
  if (api) return api[1];
  const http = /\bHTTP (\d{3})\b/.exec(msg);
  if (http) return `HTTP ${http[1]}`;
  if (/time(d)? ?out|ETIMEDOUT|UND_ERR_[A-Z_]*TIMEOUT/i.test(msg)) return 'timeout';
  return 'error';
}

/** v1.187.10 — "Core 2 (<sn>)", or the bare serial when the store has no other name for it. */
function snLabel(store: SnapshotStore, sn: string, listName?: string): string {
  const name = store.get().devices[sn]?.deviceName ?? listName;
  return name != null && name !== '' && name !== sn ? `${name} (${sn})` : sn;
}

/**
 * v1.138.0 — what one poll ATTEMPTED, not just what failed.
 *
 * THE DEFECT THIS EXISTS FOR: `refreshAll` used to return only `failedSns`, and
 * two downstream detectors read absence from that array as evidence of success.
 * It is not. `failedSns` can only ever contain devices this poll actually ASKED
 * — the fetch set is `list.filter((d) => d.online === 1)` — so a device that
 * goes cloud-offline is absent for the same reason a healthy one is.
 *
 * Returning the attempt set makes the third state expressible: a device that was
 * never asked is neither recovered nor failing, it is UNEVALUABLE. That is the
 * doctrine `fallingEdgeFrozenByEvidence` already states for the alert falling
 * edge (`alertMonitor.ts`); these two call sites never got it.
 */
export interface RefreshResult {
  /** SNs this poll actually asked (online === 1 at list time). */
  attemptedSns: string[];
  /** Of those, the SNs whose quota fetch threw. Always a subset of attemptedSns. */
  failedSns: string[];
  /** v1.173.0 — of those, the ones that failed with the settled product-class API error 1006
   *  (the standing accessory set). Anything else in failedSns is a NEW failure. */
  standingFailedSns?: string[];
  /** v1.187.10 — the error class of each failed SN (quotaErrorCode: '1006', '1020', 'timeout', …). */
  failureCodes?: Record<string, string>;
}

/**
 * `warn` (v1.187.10): a quota failure of an alarm-path panel (alarmPathShp2Sns) logs its cause at
 * warn; every other device's at `log`.
 */
export async function refreshAll(
  store: SnapshotStore,
  log: (m: string) => void = () => {},
  warn: (m: string) => void = log,
): Promise<RefreshResult> {
  store.markDeviceListAttempt();
  const list = await ecoflow.listDevices();
  store.setDeviceList(list);
  // v1.79.0 — the tick's poll line must not say a bare "ok" when a device
  // fetch inside it timed out (four 10.4-10.5 s polls logged "ok" across two
  // audits with the failing device unnamed).
  const online = list.filter((d) => d.online === 1);
  const attemptedSns = online.map((d) => d.sn);
  const failedSns: string[] = [];
  const standingFailedSns: string[] = [];
  const failureCodes: Record<string, string> = {};
  const alarmPath = new Set(alarmPathShp2Sns(store.get().devices));
  await Promise.all(
    online
      .map(async (d) => {
        try {
          const quota = await ecoflow.getQuotaAll(d.sn);
          store.setDeviceQuota(d.sn, quota);
          // v1.187.10 — a success closes the device's failure episode, with one line.
          const was = quotaErrOpen.get(d.sn);
          if (was != null) {
            quotaErrOpen.delete(d.sn);
            log(`snapshot: quota fetch for ${snLabel(store, d.sn, d.deviceName)} recovered (was failing: ${was})`);
          }
        } catch (e: any) {
          const msg = String(e?.message ?? e);
          store.setDeviceError(d.sn, msg);
          failedSns.push(d.sn);
          const code = quotaErrorCode(msg);
          failureCodes[d.sn] = code;
          if (code === '1006') standingFailedSns.push(d.sn);
          // v1.40.0: a breadcrumb — persistent quota failures previously surfaced ONLY in the
          // snapshot (silent-catch rule). v1.187.10: once per failure EPISODE and code, not once
          // per process; only the product-class 1006 says "presence only".
          if (quotaErrOpen.get(d.sn) !== code) {
            quotaErrOpen.set(d.sn, code);
            const line = `snapshot: quota fetch failed for ${snLabel(store, d.sn, d.deviceName)} (${msg}) — ` + (code === '1006'
              ? 'device serves from device/list presence only (product-class limit; logged once per process)'
              : 'serving its cached quota and MQTT this poll; logged once per failure episode, with a recovery line');
            (alarmPath.has(d.sn) ? warn : log)(line);
          }
        }
      }),
  );
  // v1.186.0 — every listed-online device has now been asked (answered or failed): hydrated.
  store.markFirstPollSettled();
  return { attemptedSns, failedSns, standingFailedSns, failureCodes };
}

/** Flatten nested object/array into a flat key map using dot/bracket notation. */
function flattenInto(input: unknown, prefix: string, out: Record<string, unknown>): void {
  if (input == null) {
    if (prefix) out[prefix] = input;
    return;
  }
  if (Array.isArray(input)) {
    if (input.length === 0) out[prefix] = [];
    input.forEach((item, i) => flattenInto(item, `${prefix}[${i}]`, out));
    return;
  }
  if (typeof input === 'object') {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      const key = prefix ? `${prefix}.${k}` : k;
      flattenInto(v, key, out);
    }
    return;
  }
  out[prefix] = input;
}

// v0.76.0 — the per-tick "poll ok" line fired unconditionally every poll
// (~5541 lines over 52h, the single largest INFO source). It carries no signal
// in steady state: an operator only cares that polling RECOVERED after a
// failure, or that a poll ran slow. Routine successes are demoted to debug
// (visible only at LOG_LEVEL=debug/trace); the recovery and slow-poll lines
// stay at INFO so a grep during an incident still surfaces them.
const POLL_DEBUG = /^(debug|trace)$/i.test(config.logLevel);
/**
 * v1.120.0 — which poll lines to emit, as a pure function.
 *
 * THE DEFECT THIS REPLACES: all three log branches were gated on
 * `failedSns.length === 0`. That guard was written for a fleet where fetch
 * failures are exceptional. On this fleet they are not: four accessory devices
 * (EVSE, PowerInsight, BACC Delta 3 Plus, SEC River 3 Plus) reject /quota/all on
 * EVERY poll — the branch immediately above says so in as many words — so the
 * failure set is never empty and the SLOW_POLL_MS latency detector could never
 * fire. The one 10,488 ms excursion in the 49 h audit window (21x the ~490 ms
 * baseline, and above the 8 s RTT-gate ceiling that decides whether a clock
 * sample is allowed to teach the offset learner) surfaced only by luck, because
 * its failure SET happened to change on that tick.
 *
 * Poll DURATION is a property of the poll. It does not depend on whether some
 * accessory answered, so it is no longer gated on the failure set. The recovery
 * and debug lines keep their original semantics.
 */
/** v1.123.0 — the delay until the next poll, holding a constant period. */
export function nextPollDelayMs(intervalMs: number, tookMs: number): number {
  if (!Number.isFinite(tookMs) || tookMs < 0) return intervalMs;
  return Math.max(0, intervalMs - tookMs);
}

/**
 * v1.139.0 — THE ENABLEMENT DOORBELL IS DELETED. Do not reinstate it.
 *
 * v1.88.0 added a detector to announce the moment the four 1006-blocked
 * accessories (EVSE, PowerInsight, BACC Delta 3 Plus, SEC River 3 Plus) started
 * answering `/quota/all` — the signal that an API-access request to EcoFlow had
 * been granted. v1.138.0 fixed it firing falsely. This release removes it,
 * because the premise it rested on is false.
 *
 * **API error 1006 is a PRODUCT-CLASS limit, not a grantable account
 * permission.** The owner settled this on 2026-09-08: EcoFlow is not expected to
 * extend API coverage to these device classes. The vendor's own wording scopes
 * the denial to the device — "current DEVICE is not allowed to get device info"
 * — and the same credentials read every Delta Pro Ultra and the SHP2 without
 * trouble. So the condition the doorbell watched for cannot occur, and a
 * detector that can only ever fire falsely is worse than no detector: it trains
 * the operator to discount a push on a life-safety system.
 *
 * The repo previously asserted BOTH readings — the manual (then DOCS.md) said "by design" while a
 * v1.40.0 comment here said "account-permission limitation". That contradiction
 * is what allowed the feature to be built at all. It is now reconciled to one
 * reading everywhere.
 *
 * WHAT SURVIVES, and why it is not part of the doorbell:
 *   - `refreshAll` still returns `{ attemptedSns, failedSns }`. The attempt set
 *     is what makes "never asked" distinguishable from "asked and failed", and
 *     `pollHealthVerdict` below depends on it.
 *   - `pollHealthVerdict` (S1) stays. It closed the same faulty inference where
 *     it actually mattered — a cloud-offline SHP2 counting as a healthy poll and
 *     disarming the telemetry-blind CRITICAL for the whole dark window.
 *
 * If EcoFlow ever does extend coverage, the honest signal is already present
 * without a detector: the device stops erroring and `lastUpdated` advances.
 * Look at `/api/debug/raw`, do not rebuild a push.
 */

/**
 * v1.138.0 — is this poll evidence that the alarm path can still see? (S1)
 *
 * THE DEFECT THIS REPLACES: `const shp2Failed = failedSns.some(isShp2)` — the
 * same absence-means-success read, applied to the single most important device
 * in the system. An SHP2 that goes cloud-offline is never fetched, so it is
 * never in `failedSns`, so `shp2Failed` was false and the poll counted as OK.
 * `assessBlind`'s other input counts devices carrying a projection regardless of
 * `online`, and `setDeviceList` deliberately PRESERVES `projection` across the
 * offline transition — so the telemetry-blind CRITICAL saw `hasDevices=true,
 * pollFresh=true` and returned `{blind: false}` for the whole SHP2-dark window.
 *
 * The v1.86.0 comment above the old line states the intent exactly — "the
 * telemetry-blind detector must not count a poll whose ALARM-PATH device (the
 * SHP2) failed as OK" — and closed the FAILED case while leaving NEVER-ASKED
 * open. This is the suspected mechanism behind the recorded "SHP2 cloud-offline
 * → floor gap with no compensating alarm"; confirm by sampling /api/health
 * during the next cloud-offline episode.
 *
 * Fail-open ONLY at bootstrap: before the first quota response there is no
 * projection, so no SHP2 is known and blindness cannot be asserted. Once ANY
 * SHP2 is known, every one of them must have been asked and answered — a
 * partially-dark multi-panel fleet is partial blindness, and v1.129.0 exists
 * because this fleet can have two panels.
 */
/**
 * v1.140.0 — R1: resolve the alarm-path panel roster by IDENTITY, not projection.
 *
 * THE DEFECT THIS REPLACES, and it is v1.138.0's own: the roster was built as
 * `Object.keys(devices).filter(sn => devices[sn]?.projection?.kind === 'shp2')`.
 * A projection only exists after a SUCCESSFUL quota fetch, and the store is
 * in-memory. So after any add-on restart while the SHP2 is cloud-dark the roster
 * is `[]` — not just at bootstrap but for as long as the panel stays dark —
 * `pollHealthVerdict` takes its documented `length === 0 → {ok:true}` branch,
 * `notePollOk` runs every 60 s, and `assessBlind` returns `{blind:false}`.
 *
 * That is the exact outcome v1.138.0 was written to prevent, re-entered through
 * the restart door. `pollHealthVerdict` was never wrong; the caller handed it a
 * collection filtered on the very evidence whose absence was the problem — the
 * same shape as `failedSns` one release earlier. The measured population is 9
 * restarts in one 50 h window, so "restart while the panel is dark" is not a
 * remote case.
 *
 * `shp2Panels` is the right census and its docstring was written for precisely
 * this window: "a panel that is in /device/list but whose /quota has not
 * hydrated yet has no projection at all". `setDeviceList` stores offline devices
 * with their `productName`, and its `smart home panel` test is byte-identical to
 * the projector's own predicate in `ecoflow/project.ts`.
 *
 * Exported and called from both the poll loop and the tests: a source-scan
 * bridge assertion is not a test, so the extraction is what makes the wiring
 * provable.
 */
export function alarmPathShp2Sns(devices: Record<string, DeviceSnapshot>): string[] {
  return shp2Panels(devices).sns;
}

export function pollHealthVerdict(o: {
  /** Every SN currently projected as an SHP2, online or not. */
  knownShp2Sns: readonly string[];
  attemptedSns: readonly string[];
  failedSns: readonly string[];
  /**
   * v1.148.0 — SNs whose payload the cloud is REPLAYING (contentStaleSinceMs set).
   *
   * v1.142.0 taught the CONSUMERS to distrust a shadow — computeHomeGridWatts and
   * computeShp2GridConnected both treat one as offline — and left every GATE
   * untouched. Measured consequence: across both live shadow firings `poll_health`
   * stayed 'ok', /api/health returned blind:false, and `notePollOk` ran on every
   * shadowed poll so the blind clock never aged. The diagnostic sensor moved to
   * 240 and no verdict moved at all.
   *
   * This is the fourth member of the family: asked-and-FAILED (v1.86.0), never
   * ASKED (v1.138.0), the restart door (v1.140.0), and now asked-answered-and-
   * REPLAYED.
   */
  contentFrozenSns?: readonly string[];
}): { ok: true } | { ok: false; reason: 'shp2-fetch-failed' | 'shp2-not-polled' | 'shp2-content-frozen'; sns: string[] } {
  if (o.knownShp2Sns.length === 0) return { ok: true }; // bootstrap: nothing known to be dark
  const failed = new Set(o.failedSns);
  const attempted = new Set(o.attemptedSns);

  const bad = o.knownShp2Sns.filter((sn) => failed.has(sn));
  if (bad.length) return { ok: false, reason: 'shp2-fetch-failed', sns: bad };

  const unasked = o.knownShp2Sns.filter((sn) => !attempted.has(sn));
  if (unasked.length) return { ok: false, reason: 'shp2-not-polled', sns: unasked };

  // Asked, answered 200 OK, and handed a body the cloud is replaying. Ordered
  // LAST because the two above are harder evidence — a fetch that failed or never
  // happened should name itself rather than be described as frozen.
  const frozen = new Set(o.contentFrozenSns ?? []);
  const stale = o.knownShp2Sns.filter((sn) => frozen.has(sn));
  if (stale.length) return { ok: false, reason: 'shp2-content-frozen', sns: stale };

  return { ok: true };
}

/** v1.145.0 — how often the fleet-status dump re-states an unchanged fleet at INFO. */
export const STATUS_ANCHOR_MS = 60 * 60_000;

/** v1.148.0 — polls per duration summary. 30 at a 60 s cadence = one line/30 min. */
export const POLL_SUMMARY_EVERY = Number(process.env.POLL_SUMMARY_EVERY ?? 30);

/**
 * v1.145.0 — the standing-failure heartbeat was HOURLY: 48 lines in 53 h about a
 * PERMANENT, owner-settled product-class limit (error 1006 on four accessories,
 * see v1.139.0). Daily is enough to prove the set is still what we think it is.
 */
export const PERSISTING_FAILURE_HEARTBEAT_MS = 24 * 60 * 60_000;

/**
 * v1.145.0 — the fleet-status dump is a CHANGE log, not a heartbeat.
 *
 * MEASURED over 53.1 h: 314 emissions and — once the per-device message counters
 * and the device-list age are normalised away — exactly **ONE distinct body**.
 * At ~1.1 KB each that is over a fifth of the whole log, and essentially all of
 * it is invariant text. On a ring that reaches only ~53 h, bytes are forensic
 * reach: this one line was costing hours of history to say nothing.
 *
 * Its charter — "which device stopped reporting and when, one grep away" — is now
 * better served by `msg-rate-floor`, which named 25 collapses with their rates and
 * learned baselines in the same window. And the dump cannot actually answer "when"
 * across a restart anyway, because its cumulative counters reset with the process.
 *
 * So: INFO when the state vector CHANGES, plus one hourly anchor so an operator
 * can still see the fleet is being polled at all. The 10-minute cadence stays, at
 * DEBUG. Against the observed window this is roughly 6 INFO lines instead of 314.
 *
 * The signature deliberately EXCLUDES the message counters and the list age — they
 * move every tick and would make every dump a "change", which is the trap this
 * replaces. What survives is per-device ON / OFF / API-online-no-MQTT, which is
 * the thing the dump exists to report.
 */
export function statusDumpLevel(o: {
  signature: string;
  prevSignature: string | null;
  nowMs: number;
  lastInfoMs: number;
  anchorMs?: number;
}): 'info' | 'debug' {
  if (o.prevSignature == null || o.signature !== o.prevSignature) return 'info';
  return o.nowMs - o.lastInfoMs >= (o.anchorMs ?? STATUS_ANCHOR_MS) ? 'info' : 'debug';
}

/**
 * v1.187.10 (log review 10-03, C9) — one fleet-status emission: its level and its LINE.
 *
 * v1.145.0 demoted the unchanged 10-minute dump to DEBUG and called that a byte saving. It was
 * not: LOG_LEVEL=debug is the standing option on the reviewed install, pino writes every level to
 * stdout, and the journal keeps stdout — "level is not emission" (v1.148.0). 203 of the window's
 * 245 fleet-status lines were these DEBUG lines, 44.7 % of the journal's bytes, every one carrying
 * the same state vector. They are not pure redundancy: the per-device MQTT message counters and
 * ages are the only lasting 10-minute message-rate series (they settled an SHP2 resume-time
 * question in the 09-09 audit). So an unchanged tick now emits a COMPACT line: only the devices
 * that report over MQTT (counter and age), and a count standing in for the OFF and
 * API-online/no-MQTT entries, which the signature proves are as the last full line stated. A
 * change, the first dump and the hourly anchor still emit the full line at INFO.
 * Pure + exported for tests.
 */
export function fleetStatusDump(o: {
  entries: ReadonlyArray<{ name: string; online: boolean; msgCount: number; lastMqttAtMs: number | null | undefined }>;
  nowMs: number;
  deviceListSuccessAtMs: number;
  prevSignature: string | null;
  lastInfoMs: number;
  anchorMs?: number;
}): { level: 'info' | 'debug'; line: string; signature: string } {
  const full: string[] = [];
  const compact: string[] = [];
  let quiet = 0;
  for (const e of o.entries) {
    const ageS = e.lastMqttAtMs ? Math.round((o.nowMs - e.lastMqttAtMs) / 1000) : -1;
    // v0.9.75 — a device EcoFlow Cloud reports ON that has NEVER produced an MQTT message is
    // `API-online/no-MQTT` (EVSE / Smart Generator / spare-Core accessories), not `ON/0msg/∞`.
    let status: string;
    if (!e.online) status = 'OFF';
    else if (e.msgCount === 0 && ageS < 0) status = 'API-online/no-MQTT';
    else status = `ON/${e.msgCount}msg/${ageS < 0 ? '∞' : ageS + 's'}`;
    full.push(`${e.name}=${status}`);
    if (status.startsWith('ON/')) compact.push(`${e.name}=${status.slice(3)}`);
    else quiet++;
  }
  const sinceList = o.deviceListSuccessAtMs > 0
    ? `${Math.round((o.nowMs - o.deviceListSuccessAtMs) / 1000)}s ago`
    : 'never';
  // The signature is the STATE vector only — no counters, no list age. Those move every tick and
  // would make every dump a "change" (memory: the trap when deduping a cadence line).
  const signature = full.map((x) => x.replace(/ON\/\d+msg\/(\d+s|∞)/, 'ON')).join('|');
  const level = statusDumpLevel({
    signature, prevSignature: o.prevSignature, nowMs: o.nowMs, lastInfoMs: o.lastInfoMs, anchorMs: o.anchorMs,
  });
  const line = level === 'info'
    ? `fleet-status [device-list last success ${sinceList}]: ${full.join(' · ')}`
    : `fleet-status (unchanged) [list ${sinceList}]: ${compact.join(' · ')}${quiet > 0 ? ` · +${quiet} OFF or API-online/no-MQTT as last stated` : ''}`;
  return { level, line, signature };
}

export function pollLogLines(o: {
  tookMs: number;
  failedCount: number;
  /** v1.173.0 — how many of the failures are the standing 1006 accessory set. */
  standingFailedCount?: number;
  lastPollFailed: boolean;
  slowMs: number;
  pollDebug: boolean;
  /** v1.148.0 — true on the tick that closes a summary window. */
  summaryDue?: boolean;
  summaryCount?: number;
  summaryP50Ms?: number;
  summaryP95Ms?: number;
  summaryMaxMs?: number;
}): string[] {
  const lines: string[] = [];
  // v1.144.0 — UNGATED from the failure set, finishing what v1.120.0 started for
  // the slow-poll line. On this fleet four accessory devices fail /quota/all on
  // every poll by design, so `failedCount === 0` is never true and BOTH of these
  // branches were dead: `grep -c 'poll ok in'` returned 0 across a 52.5 h log
  // that was running at debug level. Two costs. There is no way to obtain a poll
  // DURATION distribution below the slow threshold even with debug on. And after
  // the one total poll failure in that window there was no line anywhere saying
  // polling had recovered — an operator grepping after `poll failed` found
  // nothing. Recovery and duration are properties of the POLL; neither depends
  // on whether an accessory answered.
  if (o.lastPollFailed) {
    lines.push(`poll ok in ${o.tookMs}ms (recovered)`);
  } else if (o.pollDebug && o.summaryDue) {
    // v1.148.0 — a PERIODIC SUMMARY, not a line per poll.
    //
    // v1.144.0 ungated this correctly (four accessories fail every poll by
    // design, so the old `failedCount === 0` guard made it dead code) and then
    // emitted it 60 times an hour: 1,058 lines in 16.4 h, 32.5% of ALL log bytes
    // and 88.3% of INFO lines. Net effect of the three-release hygiene campaign
    // was +52% volume and forensic reach x0.65 — the opposite of its claim.
    //
    // Demoting it to debug would buy NOTHING: LOG_LEVEL=debug is the standing
    // option on this install, pino writes every level to stdout, and the ring
    // captures stdout. Level is not emission. The only lever that moves bytes is
    // emitting fewer lines, so the distribution is reported once per window
    // instead of once per poll. `(recovered)` and `poll slow:` still carry the
    // incident signal per-event, which is what an operator greps for.
    lines.push(
      `poll duration over last ${o.summaryCount} poll(s): p50 ${o.summaryP50Ms}ms `
      + `p95 ${o.summaryP95Ms}ms max ${o.summaryMaxMs}ms`,
    );
  }
  // Unconditional on the failure set — that is the whole point of the fix.
  if (o.tookMs >= o.slowMs) {
    lines.push(
      `poll slow: ${o.tookMs}ms`
      // v1.173.0 — only say "the standing accessory set" when it IS (2026-09-20 09:06 five
      // Cores failed at once and the line blamed the accessories).
      + (o.failedCount > 0
        ? (o.standingFailedCount != null && o.standingFailedCount >= o.failedCount
          ? ` (${o.failedCount} device fetch failure(s) — the standing accessory set)`
          : ` (${o.failedCount} device fetch failure(s) — ${o.failedCount - (o.standingFailedCount ?? 0)} OUTSIDE the standing 1006 accessory set)`)
        : ''),
    );
  }
  return lines;
}

/**
 * v1.187.10 (log review 10-03, C19) — what one poll's failure SET says, as a DELTA.
 *
 * v1.86.0 logged the whole set at warn whenever its sorted key changed, so a shrink read exactly
 * like a growth ("poll completed … with 4 device fetch failure(s): <four serials>" when three Cores
 * RECOVERED), and the first poll of every process restated the standing product-class 1006 set at
 * warn. The window's 13 WARN lines held 3 real growths, 3 recoveries and 3 boot restatements, with
 * serials only and no error codes. Now:
 *   - warn: devices NEWLY failing with anything but the standing 1006 — named, with their code, the
 *     alarm-path panel marked; an alarm-path panel is never treated as standing, whatever its code;
 *   - info: devices newly failing with 1006 (the standing accessory set, expected: at every boot);
 *   - info: devices that left the set because they ANSWERED (attempted and not failed);
 *   - info: devices that left the set because they were not asked (listed offline) — not a recovery;
 *   - info: the daily heartbeat while the set is unchanged (PERSISTING_FAILURE_HEARTBEAT_MS).
 * Pure + exported for tests.
 */
export function pollFailureLines(o: {
  /** The previous poll's failed SNs ([] at boot). */
  prevFailedSns: readonly string[];
  attemptedSns: readonly string[];
  failedSns: readonly string[];
  failureCodes: Readonly<Record<string, string>>;
  /** "Core 2 (<sn>)" for an SN. */
  label: (sn: string) => string;
  alarmPathSns: ReadonlySet<string>;
  tookMs: number;
  nowMs: number;
  /** When the failure set was last stated (any line of this function). */
  lastStatedMs: number;
  heartbeatMs?: number;
}): { warn: string[]; info: string[] } {
  const prev = new Set(o.prevFailedSns);
  const failed = new Set(o.failedSns);
  const attempted = new Set(o.attemptedSns);
  const tag = (sn: string) => `${o.label(sn)}: ${o.failureCodes[sn] ?? 'error'}${o.alarmPathSns.has(sn) ? ' [alarm-path panel]' : ''}`;
  const isStanding = (sn: string) => o.failureCodes[sn] === '1006' && !o.alarmPathSns.has(sn);
  const newly = o.failedSns.filter((sn) => !prev.has(sn));
  const newOther = newly.filter((sn) => !isStanding(sn));
  const newStanding = newly.filter(isStanding);
  const gone = o.prevFailedSns.filter((sn) => !failed.has(sn));
  const recovered = gone.filter((sn) => attempted.has(sn));
  const unasked = gone.filter((sn) => !attempted.has(sn));
  const warn: string[] = [];
  const info: string[] = [];
  const total = `${o.failedSns.length} failing in total`;
  if (newOther.length > 0) {
    warn.push(`poll completed in ${o.tookMs}ms with ${newOther.length} NEW device fetch failure(s): ${newOther.map(tag).join(', ')} — serving from cache/presence; ${total}`);
  }
  if (newStanding.length > 0) {
    info.push(`poll: ${newStanding.length} device(s) failing with product-class error 1006 (the standing accessory set, expected — served from device/list presence only): ${newStanding.map(o.label).join(', ')}`);
  }
  if (recovered.length > 0) {
    info.push(`poll: device fetch recovered — ${recovered.map(o.label).join(', ')}; ${total}`);
  }
  if (unasked.length > 0) {
    info.push(`poll: ${unasked.map(o.label).join(', ')} no longer asked (listed offline) — not a recovery; ${total}`);
  }
  if (warn.length === 0 && info.length === 0 && o.failedSns.length > 0
    && o.nowMs - o.lastStatedMs >= (o.heartbeatMs ?? PERSISTING_FAILURE_HEARTBEAT_MS)) {
    info.push(`poll: ${o.failedSns.length} device fetch failure(s) persisting (${o.failedSns.map(tag).join(', ')}) — daily heartbeat, set unchanged`);
  }
  return { warn, info };
}

/**
 * v1.187.10 — the 10-minute fleet-status dump, as the poll loop runs it (fleetStatusDump over the
 * store, with the last INFO signature and time). Exported so a test drives the real emission.
 */
export function createFleetStatusDumper(
  store: SnapshotStore,
  log: (msg: string) => void,
  debug: (msg: string) => void = log,
): (nowMs: number) => void {
  /** v1.145.0 — the last fleet state vector emitted, and when INFO last went out. */
  let lastStatusSignature: string | null = null;
  let lastStatusInfoMs = 0;
  return (nowMs) => {
    try {
      const out = fleetStatusDump({
        entries: Object.values(store.get().devices).map((d) => ({
          name: d.deviceName, online: d.online, msgCount: store.mqttMsgCountBySn.get(d.sn) ?? 0,
          lastMqttAtMs: store.lastMqttAtBySn.get(d.sn),
        })),
        nowMs,
        deviceListSuccessAtMs: store.lastDeviceListSuccessAt,
        prevSignature: lastStatusSignature,
        lastInfoMs: lastStatusInfoMs,
      });
      if (out.level === 'info') { lastStatusInfoMs = nowMs; log(out.line); } else { debug(out.line); }
      lastStatusSignature = out.signature;
    } catch (e: any) {
      log(`fleet-status dump failed: ${e?.message ?? e}`);
    }
  };
}

const SLOW_POLL_MS = 5_000;

/**
 * v1.3.1 (audit rank 46) — `warn` exists so a FAILED poll (DNS EAI_AGAIN, cloud 5xx) lands at
 * warn level. It used to log at info alongside the routine success lines, so scanning the
 * add-on log for level >= 40 returned nothing even while every poll was failing. Defaults to
 * `log` for callers that don't distinguish levels.
 */
export function startPollLoop(
  store: SnapshotStore,
  intervalMs: number,
  log: (msg: string) => void,
  warn: (msg: string) => void = log,
  /**
   * v1.145.0 — the DEBUG channel. The 10-minute fleet-status dump emitted 314
   * lines carrying exactly ONE distinct state vector in a 53 h window; it now
   * goes out at INFO only when that vector changes, and here otherwise. Defaults
   * to `log` so an existing caller keeps its current behaviour.
   *
   * (The v1.88.0 enablement-doorbell callback that used to occupy this slot was
   * deleted in v1.139.0 — error 1006 is a product-class limit, so it could only
   * ever fire falsely. Its doc comment outlived it by five releases.)
   */
  debug: (msg: string) => void = log,
): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let lastPollFailed = false; // track failure→ok recovery for the one INFO line that matters
  // v1.86.0 — poll-failure set-change dedupe; v1.187.10 — the previous SET, for the delta lines.
  let lastFailedSns: string[] = [];
  let lastFailedSetLoggedMs = 0;
  // Wire the per-SN state-transition logger into the store on first poll.
  store.setLogger(log);
  store.setWarnLogger(warn); // v1.187.10 — the stale-shadow latch setting
  const tick = async () => {
    if (stopped) return;
    const t0 = Date.now();
    try {
      const { attemptedSns, failedSns, standingFailedSns, failureCodes } = await refreshAll(store, log, warn);
      const tookMs = Date.now() - t0;
      // v1.79.0 — a poll with per-device fetch failures is not a bare "ok": name the devices so
      // the 10 s connect-timeout ceiling stops hiding inside "poll ok in 10486ms (slow)".
      // v1.86.0 — on failure-SET CHANGE only (the four 1006 accessories fail EVERY poll; a per-poll
      // warn ran 2,336 lines in 40 h). v1.187.10 — as a DELTA (pollFailureLines): warn names the
      // devices NEWLY failing outside the standing 1006 set, with their codes; recoveries, the
      // standing set at boot and the daily heartbeat are info.
      {
        const nowMs = Date.now();
        const out = pollFailureLines({
          prevFailedSns: lastFailedSns, attemptedSns, failedSns, failureCodes: failureCodes ?? {},
          label: (sn) => snLabel(store, sn), alarmPathSns: new Set(alarmPathShp2Sns(store.get().devices)),
          tookMs, nowMs, lastStatedMs: lastFailedSetLoggedMs,
        });
        for (const line of out.warn) warn(line);
        for (const line of out.info) log(line);
        if (out.warn.length > 0 || out.info.length > 0) lastFailedSetLoggedMs = nowMs;
        lastFailedSns = [...failedSns];
      }
      // v1.148.0 — accumulate durations; report once per window.
      pollDurations.push(tookMs);
      const summaryDue = pollDurations.length >= POLL_SUMMARY_EVERY;
      let summary: { count: number; p50: number; p95: number; max: number } | null = null;
      if (summaryDue) {
        const sorted = [...pollDurations].sort((a, b) => a - b);
        summary = {
          count: sorted.length,
          p50: sorted[Math.floor(sorted.length * 0.5)],
          p95: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))],
          max: sorted[sorted.length - 1],
        };
        pollDurations.length = 0;
      }
      for (const line of pollLogLines({
        tookMs, failedCount: failedSns.length, standingFailedCount: standingFailedSns?.length ?? 0,
        lastPollFailed, slowMs: SLOW_POLL_MS, pollDebug: POLL_DEBUG,
        summaryDue, summaryCount: summary?.count, summaryP50Ms: summary?.p50,
        summaryP95Ms: summary?.p95, summaryMaxMs: summary?.max,
      })) log(line);
      lastPollFailed = false;
      // v1.86.0 — the telemetry-blind detector must not count a poll whose
      // ALARM-PATH device (the SHP2) failed as OK: notePollOk previously ran
      // unconditionally, so an SHP2 fetch failure was invisible to the blind
      // clock. Accessory-only failures still count OK (pool data arrived).
      // v1.138.0 — S1: `failedSns.some(isShp2)` could not see an SHP2 that was
      // never ASKED. Cloud-offline meant absent-from-failures meant "poll OK",
      // so the telemetry-blind CRITICAL stayed disarmed for the entire dark
      // window. pollHealthVerdict distinguishes asked-and-failed from never-asked.
      const devicesNow = store.get().devices;
      const health = pollHealthVerdict({
        knownShp2Sns: alarmPathShp2Sns(devicesNow), attemptedSns, failedSns,
        contentFrozenSns: Object.keys(devicesNow).filter(
          (sn) => (devicesNow[sn] as { contentStaleSinceMs?: number | null })?.contentStaleSinceMs != null,
        ),
      });
      notePollHealth(health.ok, health.ok ? null : health.reason);
      if (!health.ok) {
        notePollFailed(
          health.reason === 'shp2-fetch-failed'
            ? `SHP2 quota fetch failed (${health.sns.join(', ')})`
            : health.reason === 'shp2-content-frozen'
              ? `SHP2 payload is a REPLAYED SHADOW — the fetch succeeded but the content is not moving (${health.sns.join(', ')})`
              : `SHP2 not polled — cloud-offline, so this poll is NOT evidence the alarm path can see (${health.sns.join(', ')})`,
          // v1.154.0 — carry the verdict itself, so the telemetry-blind alert can say
          // WHICH blind this is rather than "no telemetry" while the Cores stream.
          { cause: health.reason, sns: health.sns },
          store.panelContentSinceMs(health.sns), // v1.220.1 — the blind clock runs from the last NEW reading
        );
      } else {
        notePollOk(Date.now()); // v1.69.0 — feeds the telemetry-blind detector
      }
    } catch (e: any) {
      const emsg = e?.message ?? String(e);
      warn(`poll failed: ${emsg}`);
      lastPollFailed = true;
      // v1.69.0 — a failing poll is the alarm system losing its eyes. Record it so
      // telemetryBlind can raise a CRITICAL if it persists; the old code only logged.
      notePollFailed(emsg);
      notePollHealth(false, 'poll-failed'); // v1.231.0 — the sensor and /api/health kept the last verdict, "ok" through a whole outage of the cloud
    }
    // v1.123.0 — DEADLINE-COMPENSATED. Arming the next tick at the END of this
    // one made the wall-clock period (intervalMs + poll duration): measured
    // 3,626-3,638 s against a 3,600 s nominal hour, ~0.8% slow. Small, but the
    // COUPLING is the point — the poll cadence degrades in lockstep with the
    // vendor's own slowness, so telemetry is least fresh exactly when the cloud
    // is misbehaving, which is the nightly starvation window. Subtracting the
    // elapsed time holds the period constant while keeping the no-overlap
    // property a setTimeout chain gives us (and setInterval would not).
    if (!stopped) timer = setTimeout(tick, nextPollDelayMs(intervalMs, Date.now() - t0));
  };
  tick();

  // v0.7.7 — periodic per-SN MQTT msg-count + last-seen dump so the next
  // "which device stopped reporting and when" question is one log-grep
  // away. Runs every 10 min; bounded output (one log line covers the fleet).
  const STATUS_DUMP_INTERVAL_MS = 10 * 60 * 1000;
  /** v1.148.0 — poll durations awaiting their periodic summary. */
  const pollDurations: number[] = [];
  const dumpFleetStatus = createFleetStatusDumper(store, log, debug);
  const dumpTimer = setInterval(() => {
    if (stopped) return;
    dumpFleetStatus(Date.now());
  }, STATUS_DUMP_INTERVAL_MS);
  dumpTimer.unref();

  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    clearInterval(dumpTimer);
  };
}
