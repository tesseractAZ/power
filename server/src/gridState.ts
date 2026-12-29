/**
 * v0.23.0 — Grid backstop resolver.
 *
 * (v0.23.0 premise, since superseded.) The SHP2 cloud telemetry was believed to expose
 * NO grid-presence field, leaving grid IMPORT watts (the DPU `acInWatts` on SHP2-bound
 * cores) — which reads ZERO whenever PV/battery covers the load even when the mains are
 * live — plus an operator-provided Home Assistant entity (GRID_PRESENCE_ENTITY), with
 * live grid import as positive corroboration. v0.89.0 found the panel's own flag
 * (`pd303_mc.masterIncreInfo.gridSta`, see computeShp2GridConnected): additive when it
 * reads Grid OK, and since v1.178.0 a veto on a declared grid when it does not.
 *
 * This module answers ONE question for the floor / runway / SoC alarms: is the
 * grid backstopping the home right now, such that the backup pool reaching its
 * reserve floor merely transfers to mains (a non-event) rather than risking a
 * local outage (a real emergency)?
 *
 * SAFETY POSTURE (do not weaken):
 *   - Default to NOT present / NOT backstopping whenever the signal is missing,
 *     unavailable, or unknown. A false "grid is fine" that silenced a real
 *     off-grid emergency is the one outcome we refuse; an extra alert when grid
 *     was actually fine is merely annoying.
 *   - The downgrade requires a POSITIVE signal (live import, an entity that
 *     reads present, or the GRID_AVAILABLE standing declaration).
 *   - `backstopping` (the at-the-floor downgrade) additionally withholds when
 *     the declared grid is demonstrably NOT carrying the load — i.e. the SHP2
 *     backup pool is still net-discharging. At the reserve floor a present grid
 *     would have transferred and the pool would stop draining; if it keeps
 *     draining, the declared grid is not really there → stay critical.
 */

import type { DeviceSnapshot } from './snapshot.js';
import type { DpuProjection, Shp2Projection } from './ecoflow/project.js';
import { aggregateFleetFlow, homeCoreCoverage, shp2ReadbackFresh, SHP2_READBACK_STALE_MS, SLOT_UNMETERED_DRAW_W, allShp2s, findShp2, shp2Panels, panelRoster } from './shp2Membership.js';
import type { CachedEntity } from './haStateCache.js';
import * as haStateCache from './haStateCache.js';
import type { AlarmPriority } from './alertPriority.js';
import { isShp2Product } from './topology.js';
import { getDaytimeRaise, getReserveArbitrageRaised, getOwnerReserveFloorPct } from './nightChargeActuator.js';

/** acIn at/above this (W) is positive proof the grid is energized AND drawing. */
export const GRID_IMPORT_WATTS = 5;
/** v0.36.0 — SHP2-metered whole-home grid power (wattInfo.gridWatt) at/above this
 *  (W) is positive proof the grid is energized AND carrying home load. This is the
 *  path the DPU acIn sum MISSES: grid that serves home loads directly through the
 *  panel without charging the DPUs (e.g. the SHP2 backstopping at the reserve
 *  floor). 25 W clears standby/measurement noise while still catching any real
 *  backstop (an at-floor transfer pulls kW). */
export const HOME_GRID_IMPORT_WATTS = 25;
/** fleetBatteryNet above +this (W) ⇒ the SHP2 backup pool is net-discharging (POSITIVE =
 *  discharging, per aggregateFleetFlow / the fleet_battery_net_watts sensor). v0.98.0 —
 *  previously keyed off chargeWattPower's sign, but that field is a non-negative configured
 *  charge LIMIT (~7.2 kW even while idle) and never went negative, so the guard was
 *  PERMANENTLY DEAD; it now reads the live per-pack net. Its effect is FLOOR-SCOPED (only
 *  distrusts a declared/gridSta grid AT/near the reserve floor — where a present grid must
 *  have transferred and the pool must stop draining, true for BOTH grid-priority and
 *  self-consumption SHP2 modes; away from the floor a discharging pool is normal cycling).
 *  It only matters for operators who DECLARE the grid present WITHOUT live import; the
 *  immediate primary defence is still a REAL grid sensor as GRID_PRESENCE_ENTITY (it flips
 *  off when the grid drops). For the islanded operator (declared=false) it is never consulted. */
export const POOL_DISCHARGE_WATTS = 50;
/** v0.23.0 — a configured grid-presence entity older than this (ms) is treated
 *  as UNKNOWN, not its last-known value. When HA is unreachable (Pi reboot /
 *  network partition / token expiry — exactly when the grid may be down), a
 *  failed refresh leaves the cache frozen; replaying a stale "on" is the one
 *  false "grid is fine" the safety posture forbids. 120 s ≈ 4× the 30 s cache
 *  TTL and 6× the 20 s alert-eval refresh, so a healthy system never trips it. */
export const GRID_ENTITY_MAX_AGE_MS = 120_000;

export interface GridBackstop {
  /** Grid is energized (present) per the best available signal. */
  present: boolean;
  /** Grid is actively backstopping the home — safe to downgrade the floor to an
   *  advisory. Stricter than `present`: also requires the grid to be carrying
   *  the load (proven by live import, or the pool not net-discharging). */
  backstopping: boolean;
  /** Live grid import detected — positive, unambiguous proof grid is energized. */
  importLive: boolean;
  /** Declared present via the HA entity or GRID_AVAILABLE (not via live import) — AFTER the
   *  v1.178.0 measured-absent veto: false while the panel's last reading is not Grid OK, even
   *  with the toggle ON. */
  declared: boolean;
  /** The grid import (W) observed on SHP2-bound cores (DPU ac_in path). */
  importWatts: number;
  /** v0.36.0 — SHP2 main-line grid power into the home (W) (wattInfo.gridWatt). */
  homeGridWatts: number;
  /** v0.89.0 — the SHP2's OWN direct grid-presence flag (pd303_mc.masterIncreInfo.gridSta,
   *  VALUE-1-ONLY): true=Grid OK, false=islanded/out-of-spec, null=unknown — including any
   *  reading that is not a fresh readback (v1.179.0). True is an additive backstop signal.
   *  The v1.178.0 declared-grid veto reads the panel's LAST reading instead
   *  (projection.gridConnected), not this gated value. */
  shp2GridConnected: boolean | null;
  /** Human-readable reason, for status payloads / logs / alert detail. */
  reason: string;
  /** v1.179.0 — `present` is false only because nothing can be heard (every source unknown
   *  or stale), not because anything reports the grid absent. Consumers that must never act
   *  on "unknown" (the night-charge abort, force-charge's grid-loss OFF) read this to pass
   *  null instead of false. Evidence of absence: the panel's last reading not Grid OK (the
   *  declared-grid veto), a fresh not-OK panel reading, or a usable grid entity reading off. */
  presenceUnknown: boolean;
  /** v1.221.0 — `backstopping` is false and the grid is KNOWN not to carry the pool: nothing reports it present and something
   *  reports it absent now (the evidence of `presenceUnknown`, less an `oldWord`), or the Cores MEASURE a drain with the pool
   *  known to stand at or under its reserve (`atReserve`), where a grid that was there would have taken the house over, and
   *  no fresh reading of the panel says Grid OK. Without it "not backstopping" is the resolver's safe answer to nothing
   *  heard: the panel is dark, or its first body since the start is not in; or the pool stands at its floor with no import
   *  measured, and a drain can be neither seen nor ruled out. The last is so in the first poll after EVERY start of the
   *  add-on (a Core's meter counts as fresh only once its content has changed in this process: snapshot.ts
   *  noteDpuContent), and all the time where no Core reports. Read by the SoC ladders alone, for a critical they still owe
   *  (socGridDispatch.ts reEscalateGridDrop): for every other reader "not backstopping" stands as it did. */
  knownGone: boolean;
  /** v1.221.0 — nothing reports the grid present, and all that reports it absent is a body of the panel that the cloud has
   *  served again after a newer one (DeviceSnapshot.bodyOlder): "grid not detected" of an outage that may be over. Such a
   *  body vetoes a declared grid as before (the veto keys on the last body, whatever its age), and it is no knowledge of
   *  the grid now: a critical that waits for that knowledge goes on waiting (socGridDispatch.ts gridWord). */
  oldWord: boolean;
  /** v1.225.0 — nothing reports the grid present, and all that reports it absent is the word of a panel that is not being read now (not a fresh
   *  readback): the last one before it fell silent, one from before a restart, or the "grid not detected" of a power cut that took the internet
   *  along, which is what the cloud still answers with once both are back. No night ends on it, as none starts on an old Grid OK: to
   *  the night charge the grid is unknown then (index.ts gridPresent), as with `presenceUnknown`. Every other reader takes it as before. */
  staleWord: boolean;
  /** v1.228.0 — nothing reports the grid present, and what reports it absent is of NOW: a usable presence entity that reads off, or the house panel, being
   *  read, whose message with the grid word is no older than 25 minutes (panelSaysNoGridNow). An answer is put together from several messages: a
   *  "grid not detected" of an outage that is over can stand in one whose pool and watts move. Read by the raise of a charge alone (nightChargeActuator.ts),
   *  and it is the house panel's reserve that is raised: a second panel that never has a grid held every night's charge back. On a word of now the raise
   *  waits, on an older one it goes as before, and the import then measured says that the grid is there. */
  goneNow: boolean;
  /** v1.226.0 — the panel says Grid OK NOW (panelSaysGridOkNow), and nothing else read here disputes it: no panel's last word is an absent grid (the
   *  declared-grid veto), a usable presence entity does not read off, and the Cores do not measure the pool draining. It says that the grid is THERE in
   *  a reading that measured no import, never that the grid carries the house (`backstopping`). False whenever the panel is not being read. Read by
   *  the reserve alarm alone, and only under a reserve this add-on raised itself (alerts.ts shp2-below-reserve, shp2-near-reserve). */
  okUndisputed: boolean;
  /** v1.179.0 — the server's verdict on the panel's reading: shp2ReadbackFresh (online, a REST
   *  quota within SHP2_READBACK_STALE_MS, not shadowed); null with no projected panel. When
   *  false, homeGridWatts and shp2GridConnected are already zeroed/unknown, so the dashboard
   *  treats the panel's figures as frozen from this — never from a client-side clock. */
  panelFresh: boolean | null;
  /** v1.184.0 — a declared grid is vetoed by a panel reading that is not being refreshed: the
   *  operator may clear it (POST /api/grid-veto/clear) once they know the grid is back. */
  vetoClearable: boolean;
}

/**
 * Sum AC-input watts across the SHP2-bound DPU cores (the house's grid path).
 * A spare DPU plugged into a wall to self-charge must NOT register as house grid
 * power, so we scope STRICTLY to the SHP2's connected source SNs.
 *
 * v0.23.0 safety fix: unlike the cosmetic off-grid detector in alerts.ts (which
 * falls back to summing ALL DPUs when source SNs are unknown), the backstop
 * decision must NOT do that. If the SHP2's source SNs are unavailable (e.g. a
 * partial /quota/all that returns the backup SoC subtree but omits the pd303_mc
 * source subtree), summing all DPUs would let a wall-charging spare's acIn
 * masquerade as house grid import and wrongly downgrade a real off-grid floor
 * emergency. With no source identity we therefore report 0 import — the resolver
 * then treats the grid as NOT live unless separately declared.
 */
export function computeGridImportWatts(
  devices: Record<string, DeviceSnapshot>,
  nowMs: number = Date.now(),
): number {
  const list = Object.values(devices);
  const dpus = list.filter((d) => d.projection?.kind === 'dpu') as Array<
    DeviceSnapshot & { projection: DpuProjection }
  >;
  // v1.185.0 — the sources of EVERY panel, less those of a panel whose FRESH reading says no
  // grid (v1.181.0: its Cores draw ac_in through it, so that cannot be grid — formerly applied
  // by the resolver to the one panel it read). One panel: identical.
  const sourceSns = new Set<string>();
  for (const p of allShp2s(devices)) {
    if (shp2ReadbackFresh(p, nowMs) && p.projection.gridConnected === false) continue;
    for (const s of p.projection.sources ?? []) if (s.sn) sourceSns.add(s.sn);
  }
  // No SHP2 source identity → cannot attribute import to the house grid path →
  // fail safe to 0 (never let an unscoped DPU sum silence a floor emergency).
  if (sourceSns.size === 0) return 0;
  // v1.179.0 — and only a Core whose content is FRESH within the same readback window as the
  // panel (v1.181.0: content that CHANGED — contentChangedAtMs — not merely arrived). A Core left
  // listed online while its telemetry stopped would otherwise keep a frozen acIn ≥ 5 W
  // asserting importLive — exempt from both floor guards — through an outage. A cloud REPLAYING
  // a Core's cached body is covered too (v1.181.0): the gate reads contentChangedAtMs, which an
  // identical body does not move (snapshot.ts dpuContentWitness).
  return dpus
    .filter((d) => d.online && sourceSns.has(d.sn) && coreContentFresh(d, nowMs))
    .reduce((s, d) => s + (d.projection.acInWatts ?? 0), 0);
}

/** v1.179.0 — a Core's content clock is within the shared readback window. */
function coreContentFresh(d: DeviceSnapshot, nowMs: number): boolean {
  // v1.181.0 — the content-CHANGE clock, not the arrival clock: a REST 200 replaying a cached
  // Core body bumps lastTelemetryAtMs every poll, and a replayed acIn is not grid flow.
  const t = d.contentChangedAtMs;
  return typeof t === 'number' && Number.isFinite(t) && t > 0 && nowMs - t <= SHP2_READBACK_STALE_MS;
}

/** v1.221.0 — how old a pack's power may be, as its Core's stream sent it, and still say what the pack does now: two of the
 *  full pack messages a Core sends every minute may be missed. Its own number, not the display's (snapshot.ts
 *  STREAM_FLOW_WINDOW_MS), so that window can change without moving an alarm. */
const DRAIN_STREAM_FRESH_MS = 150_000;

/**
 * v1.221.0 — DO THE HOME CORES MEASURE THE POOL DRAINING? Those whose own stream sends the power of every pack now give more
 * than each draws from its packs for itself (SLOT_UNMETERED_DRAW_W: standby and conversion losses, 65-85 W a Core as
 * measured); and where two or more are measured, two of them must give it: what one Core gives alone is a load on its own
 * sockets, or another Core it charges. (Three Cores that carried the house shared it so in 98.8 % of 24,132 recorded minutes,
 * and in 99.6 % at 30 % and below.) Stricter than the at-floor guard's own test (`poolDischargingObserved` below), which is fail-loud: a held pack
 * figure, or the standby draw of three idle Cores, is reason enough not to TRUST a grid there; it is no proof that the
 * grid is gone (`knownGone`). Nor is the polled power: the cloud's REST body goes on giving each pack's last NON-ZERO
 * reading after a handover to the grid (project.ts DpuPack.liveFlow). Read here, a house on the grid with its batteries
 * at 0 W "drained" at 2 kW, and a critical was spoken for it a minute after the panel's word was lost.
 */
function coresMeasureDrain(devices: Record<string, DeviceSnapshot>, nowMs: number): boolean {
  const roster = new Set(allShp2s(devices).flatMap((p) => panelRoster(p)));
  const now = (r: { w: number; atMs: number } | undefined): number | null => (r != null && nowMs - r.atMs >= 0 && nowMs - r.atMs <= DRAIN_STREAM_FRESH_MS ? r.w : null);
  let cores = 0;
  let giving = 0;
  let watts = 0;
  for (const sn of roster) {
    const d = devices[sn];
    if (d?.projection?.kind !== 'dpu') continue;
    const net = (d.projection.packs ?? []).map((pk) => { const o = now(pk.streamOutputW); const i = now(pk.streamInputW); return o == null || i == null ? null : o - i; });
    // Every pack, or the Core is not measured: two packs at rest can feed one another, and the one heard alone would drain.
    if (net.length === 0 || net.includes(null)) continue;
    const given = net.reduce<number>((sum, w) => sum + (w ?? 0), 0);
    cores++;
    watts += given;
    if (given > SLOT_UNMETERED_DRAW_W) giving++;
  }
  return giving >= Math.min(2, cores) && watts > SLOT_UNMETERED_DRAW_W * cores;
}

/**
 * v0.36.0 — SHP2-metered whole-home grid power (wattInfo.gridWatt). This is the
 * SHP2's OWN authoritative measurement of grid power into the home; it captures
 * grid that serves home loads directly through the panel — the path
 * computeGridImportWatts (DPU ac_in only) misses. Unlike the DPU sum it needs NO
 * source-SN scoping (it is the SHP2's single main-line figure, not a per-DPU sum),
 * so there is no wall-charging-spare ambiguity to guard against.
 *
 * This closes the gap where an at-floor grid backstop was invisible to the
 * resolver: e.g. 2026-06-20 the SHP2 pulled +32.7 kWh of grid to carry the home
 * overnight at the 10% reserve floor while DPU ac_in read 0 — real, measured grid
 * flow the resolver could not see, leaving the floor downgrade leaning on the
 * declared toggle + the best-effort chargeWattPower discharge guard instead.
 * Only POSITIVE flow counts (gridWatt ≥ 0 by construction; a non-positive or
 * non-finite reading contributes nothing — never fabricates grid presence).
 */
export function computeHomeGridWatts(
  devices: Record<string, DeviceSnapshot>,
  nowMs: number = Date.now(),
): number {
  // v0.88.0 — FAIL-SAFE on an OFFLINE SHP2. `gridWatt` is the SHP2's OWN cloud-MQTT
  // reading; when the SHP2 goes cloud-offline its last value FREEZES in the
  // projection. An unguarded frozen-high gridWatt (e.g. the 7–8 kW it pulls to
  // carry the home at the reserve floor) would keep importLive=true → backstopping
  // =true → silently MUTE a REAL at-floor outage that begins during the offline
  // window. Mirror the `d.online` scoping the DPU ac_in path (computeGridImportWatts
  // above) already applies: an offline SHP2 contributes NO measured grid flow and
  // never fabricates grid presence from a stale sample. A genuinely online SHP2 with
  // bursty MQTT self-corrects on its next message, so this only suppresses the
  // frozen-offline case — it strictly HARDENS the alarm, never weakens it.
  // v1.142.0 — the same freeze, arriving through a different door. The v0.88.0
  // guard above catches a panel that went cloud-OFFLINE. A CLOUD SHADOW is a
  // panel that is still `online: true`, still answering every REST poll with
  // 200 OK, and still serving the identical body — observed live for 16.0 min
  // and 14.5 min on consecutive nights, inside armed charge windows with 4-7 kW
  // flowing. The projection freezes in exactly the same way and the consequence
  // is exactly the one v0.88.0 names: a frozen-high gridWatt keeps
  // importLive=true → backstopping=true → silently MUTES a real at-floor outage
  // that begins during the window. Treat it the same way: contribute no measured
  // flow, fabricate no presence. See shp2Shadow.ts for why the witness is the
  // twelve-channel watt vector and not this scalar.
  // v1.179.0 — and a THIRD door: a panel still `online` whose readings stopped refreshing (a
  // quota fetch failing with the panel still listed, or an OFFLINE→ONLINE /status flip before
  // any quota). gridWatt freezes exactly when gridSta does — both come only from the REST
  // quota — so it takes the same gate as computeShp2GridConnected: shp2ReadbackFresh.
  // v1.185.0 — SUMMED over every panel that passes the gate: each panel meters its own
  // main line, so the plant's grid draw is their total. One panel: identical.
  let total = 0;
  for (const shp2 of allShp2s(devices)) {
    if (!shp2ReadbackFresh(shp2, nowMs)) continue;
    const w = shp2.projection.gridWatt ?? null;
    if (w != null && Number.isFinite(w) && w > 0) total += w;
  }
  return total;
}

/**
 * v0.89.0 — the SHP2's OWN direct grid-presence flag (projection.gridConnected, from
 * pd303_mc.masterIncreInfo.gridSta VALUE-1-ONLY). Returns true (Grid OK) / false
 * (islanded, or energized-but-out-of-spec) / null (unknown). FAIL-SAFE, mirroring
 * computeHomeGridWatts:
 *   - An OFFLINE SHP2 ⇒ null (its last gridSta FROZE; a stale "1" must never assert
 *     presence into an outage that begins during the offline window).
 *   - v1.179.0 — any reading that is not a FRESH READBACK ⇒ null (shp2ReadbackFresh:
 *     online, a REST quota within SHP2_READBACK_STALE_MS, not shadowed). `online` alone
 *     let a stale "1" through twice: an OFFLINE→ONLINE /status flip re-exposes the
 *     pre-offline sample before any quota lands (setDeviceOnline never touches the
 *     projection or lastQuotaAtMs), and a quota fetch that keeps failing with the panel
 *     still listed online left it asserting presence indefinitely. Quotas arrive every
 *     ~60 s, so the 5-min window leaves the burst-gap behaviour below untouched, and a
 *     6 s /status blip does not drop a reading that is still fresh (dropping it would
 *     remove the gridSta backstop at the floor between charge bursts — the false
 *     critical this term exists to close). Residual: a pre-outage "1" can still assert
 *     presence until the next SUCCESSFUL quota, at most SHP2_READBACK_STALE_MS after the last
 *     good one — whether the panel went dark or its polls began failing as the outage began —
 *     still subject to the at-floor pool-discharge guard. The flow terms (gridWatt, Core
 *     ac_in) take the same window, and presenceUnknown lets the night-charge deciders tell
 *     "nothing can be heard" from "the grid is gone".
 *   - Field absent/unknown ⇒ null.
 * This is the panel's live line-sensing flag: it stays true through the zero-watt gaps
 * between the SHP2's 8 kW charge bursts (the exact false-critical this closes), and
 * drops to 0/2 the instant the utility is lost or goes out-of-spec (the SHP2 must
 * island in ms). TRUE is used additively (a positive present-signal), never a sole mute
 * gate, and — in resolveGridBackstop — is still SUBJECT to the pool-discharge guard so a
 * wedged/stale "connected" can't mute a net-discharging at-floor outage. v1.226.0 — with one
 * exception, `okUndisputed`: under a reserve this add-on raised itself this word, with nothing
 * against it, takes the reserve critical back while the pool stands above the owner's floor. A
 * panel that says Grid OK with the grid gone is told there by the falling pool alone, where no
 * Core reports: a warning ten points above that floor, the critical at it. The v1.178.0
 * declared-grid veto reads the projection's gridConnected directly (the LAST reading, not
 * this online-gated value), so changing what projectShp2 maps to false changes when a
 * declaration is trusted in an outage.
 */
export function computeShp2GridConnected(
  devices: Record<string, DeviceSnapshot>,
  nowMs: number = Date.now(),
): boolean | null {
  // v1.142.0 — a shadowed panel's gridSta froze with everything else; a stale "1"
  // must never assert presence into an outage, whether the panel went offline or
  // the cloud simply stopped updating it. v1.179.0 — nor one the panel has not
  // refreshed: shp2ReadbackFresh subsumes the online + shadow checks and adds the
  // quota age.
  // v1.185.0 — across EVERY panel, fail-loud: any fresh panel reading not-OK ⇒ false; Grid OK
  // only when every fresh panel that reports gridSta says so; nothing fresh ⇒ null. A dark
  // panel adds nothing here (its last reading still vetoes a declaration — resolveGridBackstop).
  let sawOk = false;
  for (const panel of allShp2s(devices)) {
    if (!shp2ReadbackFresh(panel, nowMs)) continue;
    const c = panel.projection.gridConnected ?? null;
    if (c === false) return false;
    if (c === true) sawOk = true;
  }
  return sawOk ? true : null;
}

/**
 * Interpret a Home Assistant grid-presence entity state into present(true) /
 * absent(false) / unknown(null). Supports the realistic entity kinds:
 *   - binary_sensor / input_boolean / switch: on/true/home/connected/closed → present
 *   - a grid VOLTAGE sensor (numeric): > 50 (volts) → present
 *   - unavailable / unknown / empty → null (unknown ⇒ safe default upstream)
 */
export function interpretGridEntity(e: CachedEntity | null): boolean | null {
  if (!e) return null;
  const s = (e.state ?? '').trim().toLowerCase();
  if (s === '' || s === 'unavailable' || s === 'unknown' || s === 'none') return null;
  // Numeric (e.g. a line-voltage sensor): treat a meaningful magnitude as present.
  const n = Number(s);
  if (Number.isFinite(n)) return Math.abs(n) > 50;
  if (['on', 'true', 'home', 'connected', 'present', 'online', 'energized', 'grid', 'closed', 'yes', 'up'].includes(s))
    return true;
  if (['off', 'false', 'away', 'disconnected', 'absent', 'offline', 'islanded', 'island', 'open', 'no', 'down'].includes(s))
    return false;
  return null; // unrecognised ⇒ unknown ⇒ safe default
}

export interface GridBackstopInput {
  devices: Record<string, DeviceSnapshot>;
  /** Cached state of GRID_PRESENCE_ENTITY, or null if unset / not yet cached. */
  gridEntity: CachedEntity | null;
  /** True when GRID_PRESENCE_ENTITY is configured (vs. relying on the fallback). */
  gridEntityConfigured: boolean;
  /** GRID_AVAILABLE standing declaration — the coarse fallback when no entity. */
  gridAvailableFallback: boolean;
  /** v0.23.0 — the cached entity is older than GRID_ENTITY_MAX_AGE_MS (HA
   *  unreachable). A stale entity is treated as UNKNOWN (not its frozen value)
   *  so a stale "on" can't silence a real outage. */
  gridEntityStale?: boolean;
  /** v0.36.0 — the SHP2 backup pool is AT (or within a hair of) its reserve
   *  floor. When true, a merely-DECLARED grid with NO measured flow on either
   *  path is NOT trusted to backstop (a stale "grid available" toggle must not
   *  mute a real at-floor outage). Away from the floor this is false and a
   *  flow-less declaration remains a valid backstop (grid available, not yet
   *  needed). Resolved from the SHP2 SoC vs backupReserveSoc in liveGridBackstop. */
  atReserveFloor?: boolean;
  /** v1.221.0 — the pool is KNOWN to stand at or under its reserve NOW: the reserve ITSELF, without the slack above it.
   *  Between the two the panel has not handed the house over yet: with the grid there the pool goes on giving, as on every
   *  evening. Read only for `knownGone`: a drain measured there is a grid that did not take the house. In the add-on's
   *  history (27 August to 15 October 2026) a pool that reached its reserve on the grid gave 29 W a Core at the most. */
  atReserve?: boolean;
  /** v1.179.0 — clock for the presence term's readback-freshness gate (defaults to
   *  Date.now(); tests pin it). */
  nowMs?: number;
  /** v1.180.0 — a panel's not-OK reading persisted before a restart, supplied (by
   *  liveGridBackstop from the store) only while no /device/list has succeeded in this process
   *  and so no panel device exists to carry it. Used only when the device map has no SHP2. */
  persistedGridAbsent?: { sta: number | null; atMs: number } | null;
}

/** v1.180.0 — liveGridBackstop's source for GridBackstopInput.persistedGridAbsent (index.ts
 *  registers the SnapshotStore's). Module state, like the env and HA-cache reads here. */
let persistedGridAbsentSource: (() => { sta: number | null; atMs: number } | null) | null = null;
export function setPersistedGridAbsentSource(fn: (() => { sta: number | null; atMs: number } | null) | null): void {
  persistedGridAbsentSource = fn;
}

/** Pure resolver — unit-testable; no env / cache reads. */
export function resolveGridBackstop(input: GridBackstopInput): GridBackstop {
  const nowMs = input.nowMs ?? Date.now();
  // v1.181.0 — a FRESH panel reading of no grid (gridSta ≠ 1) means the Cores' ac_in cannot be
  // grid: they draw it through the panel. Without this a Core the cloud keeps replaying (its
  // own session lost while the panel's is live) held importLive — exempt from both floor
  // guards — against the panel's own fresh "grid not detected".
  // v1.185.0 — applied per panel inside computeGridImportWatts (its sources are dropped).
  const importWatts = computeGridImportWatts(input.devices, nowMs);
  const homeGridWatts = computeHomeGridWatts(input.devices, nowMs);
  // Grid flow is proven LIVE by EITHER measured path: DPU ac_in (grid charging the
  // SHP2-bound DPUs) or the SHP2 main gridWatt (grid serving home loads directly).
  // Either at/above its threshold is positive, unambiguous proof the grid is
  // energized AND carrying — independent of the declared toggle.
  const importLive = importWatts >= GRID_IMPORT_WATTS || homeGridWatts >= HOME_GRID_IMPORT_WATTS;

  // v0.89.0 — the SHP2's OWN direct grid-presence flag (gridSta=Grid OK), online-gated
  // + VALUE-1-ONLY (see computeShp2GridConnected). This is the burst-gap-immune signal:
  // it stays true through the zero-watt gaps between the SHP2's 8 kW charge bursts while
  // measured import momentarily reads 0, closing the between-burst false at-floor
  // critical. As a presence signal it is ADDITIVE — a real outage drops gridSta
  // (→ false/null) and this term vanishes (the declared-grid veto below reads the last
  // reading itself). It is
  // NOT folded into importLive (which would unconditionally bypass
  // the poolDischarging guard); it gets its own term below that is still subject to
  // poolDischarging, so a wedged/stale "connected" can't mute a net-discharging outage
  // (but for okUndisputed, v1.226.0: computeShp2GridConnected).
  const shp2GridConnected = computeShp2GridConnected(input.devices, nowMs);

  // Declared presence: a configured entity is authoritative (unknown ⇒ NOT
  // declared, the safe default); otherwise fall back to GRID_AVAILABLE.
  // v0.23.0 — a STALE configured entity (HA unreachable) is treated as UNKNOWN,
  // never its frozen last value, so it cannot replay a false "grid is fine".
  const entityUsable = input.gridEntityConfigured && !input.gridEntityStale;
  const entityPresent = entityUsable ? interpretGridEntity(input.gridEntity) : undefined;
  const declaredRaw = input.gridEntityConfigured
    ? entityPresent === true
    : input.gridAvailableFallback;
  // v1.178.0 — the panel's reading of NO grid vetoes a DECLARED-only grid, everywhere.
  // The veto keys on the panel's LAST reading (projection.gridConnected: false for any gridSta
  // other than 1 — VALUE-1-ONLY: 0 = grid not detected, 2 = out of spec → the panel islands
  // onto the batteries; an undocumented code is not "Grid OK" either), falling back to the
  // last reply that carried gridSta (lastGridReading) when the latest one omitted it. It
  // clears on EVIDENCE, never on silence: only a newer reading of 1. Measured flow
  // (importLive) proves the grid regardless while it flows, but does not clear it. A not-OK
  // reading survives a restart (v1.180.0: persisted by snapshot.ts and rehydrated on first
  // sight; the panel is then found by identity, having no projection). It is deliberately
  // NOT gated on online / shadow / age the way the presence term is (computeShp2GridConnected:
  // a stale "1" must never assert presence). Each of those lifts proved to republish "grid
  // present" mid-outage — a cloud-replay shadow latch (2-4 a day here, up to 16 min), a
  // cloud-offline panel (an outage that also takes the ISP down), a 6 s /status blip — with
  // off_grid falling, load_shed_recommended dropping so automations restore shed loads, and
  // the runway audible re-gated. The cost of stickiness is a stale "no grid" if the grid
  // returns while the panel is dark: an early alarm, the accepted direction. A field the
  // panel never reported (gridConnected null) vetoes nothing. The declaration — a
  // hand-flipped `input_boolean.grid_available`, or the static GRID_AVAILABLE — was trusted
  // over that measurement away from the reserve floor, so in a surprise outage with the
  // toggle still ON the grid kept "backstopping": the runway audible stayed gated silent,
  // HA's runway_projection_islanded_only read ON and off_grid OFF, until the pool neared the
  // floor where floorWithoutFlow finally withheld it — the hours of warning to shed load or
  // start the generator, lost. Measured flow (importLive) still proves the grid regardless.
  // The failure mode of a false 0 is an early alarm, never a missed one; in three weeks of
  // recorded gridSta (2026-09-01..22) no 0 or 2 appeared while the grid was up.
  // v1.185.0 — EVERY panel, by identity: any panel's last not-OK reading vetoes. The panel the
  // dashboard describes (the house panel) supplies panelFresh below.
  const panel = findShp2(input.devices);
  // v1.180.0 — a panel with NO projection (dark since a restart) is found by identity, so the
  // reading persisted across the restart (snapshot.ts grid-reading.json) still vetoes.
  const idPanels = identityShp2s(input.devices);
  const vetoers = idPanels.filter((p) => panelVetoes(p));
  const vetoPanel = vetoers[0];
  // ...and with NO panel device at all (the cloud unreachable since a restart), the reading the
  // store persisted before it.
  const persistedAbsent = idPanels.length === 0 ? input.persistedGridAbsent ?? null : null;
  const gridMeasuredAbsent = vetoers.length > 0 || persistedAbsent != null;
  const declared = declaredRaw && !gridMeasuredAbsent;

  const present = importLive || declared || shp2GridConnected === true;

  // Re-escalation guard: if presence is only DECLARED (not proven by live
  // import) and the SHP2 backup pool is clearly net-discharging, the declared
  // grid is NOT actually carrying the load → withhold the at-floor downgrade.
  // v0.98.0 (re-audit #1) — pool-discharge from the LIVE per-pack net flow
  // (aggregateFleetFlow.fleetBatteryNet, POSITIVE = discharging), the authoritative signal
  // behind the fleet_battery_net_watts sensor + the TUI header (v0.96.0), scoped to
  // SHP2-connected sources. Replaces `chargeWattPower < -POOL_DISCHARGE_WATTS`, which was
  // PERMANENTLY FALSE (chargeWattPower is the non-negative configured AC charge-rate LIMIT,
  // ~7.2 kW per connected battery even while idle) — so this re-escalation guard was DEAD. index.ts already uses
  // the same `fleetBatteryNet > 50` discharge threshold for backup_charge_minutes (v1.188.1:
  // shp2Membership.ts backupTimerGate, which bounds the pool through the panel when a Core is dark).
  // v1.3.0 (audit rank 3) — COVERAGE-GATE the "not discharging" conclusion. fleetBatteryNet
  // sums only cloud-ONLINE, SHP2-connected DPUs, so a wedged home Core's real drain is
  // invisible: the sum can read under the 50 W threshold while the pool is genuinely
  // draining, and this guard would then hand a stale/declared grid the at-floor downgrade
  // it exists to withhold. We can PROVE discharge from a partial sum, but we can never
  // DISPROVE it. So an incomplete roster resolves toward "discharging" — the direction that
  // keeps a real at-floor emergency audible. The effect stays floor-scoped (below), so a
  // wedged Core away from the floor changes nothing.
  // v1.188.1 (review) — and a Core listed online on a FROZEN meter (its readings unchanged for
  // SHP2_READBACK_STALE_MS: a quota that keeps failing, a cloud replaying its cached body, the first
  // list cycle after an online flip) is not reporting either: its held pack figures are summed
  // below, and a frozen 0 W cannot disprove a drain. The backup timers, the energy bridge and the
  // Battery Net sensor already read such a Core from its panel slot; at the floor with gridSta=1
  // this guard read "every Core reporting, 0 W" and downgraded the critical to a low advisory.
  const poolCoverage = homeCoreCoverage(input.devices, undefined, nowMs);
  const poolDischargingObserved = aggregateFleetFlow(input.devices).fleetBatteryNet > POOL_DISCHARGE_WATTS;
  const poolDischarging = poolDischargingObserved || !poolCoverage.complete;
  // FLOOR-SCOPED effect (matches this module's header intent): only DISTRUST a declared /
  // gridSta grid for pool-discharge AT/near the reserve floor — that is where a present grid
  // must have transferred and the pool must stop draining, true for BOTH grid-priority and
  // self-consumption SHP2 modes. Away from the floor a discharging pool is normal cycling and
  // must NOT withhold the backstop (else a self-consumption home would nuisance-escalate every
  // evening). The grid-presence entity flipping off remains the immediate primary defence.
  const poolDischargingAtFloor = poolDischarging && !!input.atReserveFloor;
  // v0.36.0 floor-hardening: AT the reserve floor, a merely-DECLARED grid with
  // NO measured flow on EITHER path (DPU ac_in AND SHP2 gridWatt both below
  // threshold) must NOT backstop — a stale "grid available" toggle must not mute
  // a real at-floor outage. This is FLOOR-ONLY: away from the floor (or with any
  // measured flow, or with live import) a flow-less declaration stays a valid
  // backstop (grid available, simply not yet needed), so the pre-floor
  // grid-available downgrade is preserved.
  const anyMeasuredFlow = importWatts > 0 || homeGridWatts > 0;
  const floorWithoutFlow = !!input.atReserveFloor && !anyMeasuredFlow;
  // v0.89.0 — the gridSta backstop term. EXEMPT from floorWithoutFlow (that guard exists
  // to distrust a stale operator toggle with no measured flow — but gridSta is a LIVE
  // measured device signal, and burst-gap immunity is the whole point). SUBJECT to
  // poolDischarging: a gridSta=Grid OK reading while the pool is net-discharging past the
  // floor is treated as NOT a real backstop (closes the frozen/wedged-connected mute).
  const gridStaBackstop = shp2GridConnected === true && !poolDischargingAtFloor;
  const backstopping =
    importLive || gridStaBackstop || (declared && !poolDischargingAtFloor && !floorWithoutFlow);

  const reason = importLive
    ? importWatts >= GRID_IMPORT_WATTS
      ? `live grid import ${Math.round(importWatts)} W (DPU ac-in)`
      : `live home-grid ${Math.round(homeGridWatts)} W (SHP2 main)`
    : gridStaBackstop
      ? 'SHP2 reports grid connected (gridSta=Grid OK)'
      : shp2GridConnected === true && poolDischargingAtFloor
        ? poolDischargingObserved
          ? 'SHP2 gridSta=Grid OK but backup pool still discharging at the reserve floor — not backstopping'
          : `SHP2 gridSta=Grid OK but only ${poolCoverage.reporting}/${poolCoverage.connected} home Cores are reporting at the reserve floor — pool drain unobservable, not backstopping`
        : declaredRaw && gridMeasuredAbsent
          ? `grid declared present but the SHP2 reports ${vetoPanel ? `${idPanels.length > 1 ? `${vetoPanel.deviceName}: ` : ''}${shp2GridStaText(vetoPanel)}` : `${gridStaWords(persistedAbsent?.sta ?? null)} (last reading from before a restart; the device list is unreachable)`} — not backstopping`
          : declared
          ? floorWithoutFlow
            ? 'grid declared present but no measured grid flow at the reserve floor — not backstopping'
            : poolDischargingAtFloor
              ? poolDischargingObserved
                ? 'grid declared present but backup pool still discharging at the reserve floor — not backstopping'
                : `grid declared present but only ${poolCoverage.reporting}/${poolCoverage.connected} home Cores are reporting at the reserve floor — pool drain unobservable, not backstopping`
              : 'grid declared present'
          : input.gridEntityConfigured
            ? 'grid entity reports not present (or unknown)'
            : 'off-grid (no grid declared, no import)';

  const absenceEvidence = gridMeasuredAbsent || shp2GridConnected === false || (entityUsable && entityPresent === false);
  const presenceUnknown = !present && !absenceEvidence;
  const oldWord = !present && absenceEvidence && persistedAbsent == null && !(entityUsable && entityPresent === false)
    && idPanels.every((p) => !panelSaysNoGrid(p) || p.bodyOlder === true);
  const staleWord = !present && absenceEvidence && !(entityUsable && entityPresent === false)
    && idPanels.every((p) => !panelSaysNoGrid(p) || !shp2ReadbackFresh(p, nowMs));
  const goneNow = !present && ((entityUsable && entityPresent === false) || (panel != null && panelSaysNoGridNow(panel, nowMs)));
  // v1.221.0 — a drain does not outweigh a fresh Grid OK of the panel here: the pool goes on giving for a moment while the
  // panel hands the house over, and the ladder's own new crossings are judged by `backstopping` as before.
  const knownGone = !backstopping && ((!present && absenceEvidence && !oldWord)
    || (shp2GridConnected !== true && !!input.atReserve && coresMeasureDrain(input.devices, nowMs)));
  // v1.226.0 — here a measured drain does outweigh a fresh Grid OK: this verdict takes a critical back, and `knownGone` above only keeps one.
  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !absenceEvidence && !coresMeasureDrain(input.devices, nowMs);
  const panelFresh = panel ? shp2ReadbackFresh(panel, nowMs) : null;
  // v1.184.0 — offered only while the veto rests on a reading the panel is NOT refreshing (dark,
  // replaying, stale, or restored from before a restart). A panel freshly reporting no grid is not
  // clearable: its next poll would veto again, and it is the measurement. v1.185.0 — every
  // vetoing panel must be one that is not refreshing.
  const vetoClearable = declaredRaw && gridMeasuredAbsent
    && vetoers.every((p) => !(p.projection?.kind === 'shp2' && shp2ReadbackFresh(p, nowMs)));
  return { present, backstopping, importLive, declared, importWatts, homeGridWatts, shp2GridConnected, reason, presenceUnknown, knownGone, oldWord, staleWord, goneNow, okUndisputed, panelFresh, vetoClearable };
}

/** v1.180.0 — the panels by identity (the shp2Panels test: projected, or named a smart home
 *  panel), projected or not. v1.185.0 — all of them, sorted by serial. */
function identityShp2s(devices: Record<string, DeviceSnapshot>): DeviceSnapshot[] {
  return Object.values(devices)
    .filter((d) => d.projection?.kind === 'shp2' || isShp2Product(d.productName))
    .sort((a, b) => (a.sn < b.sn ? -1 : a.sn > b.sn ? 1 : 0));
}

/** v1.226.0 — does a panel say Grid OK on a fresh answer, in a message of its own that is no older than such an answer may be? The cloud puts its answer
 *  together from several messages of the panel's: the pool can move beside a grid word of hours ago (DeviceSnapshot.gridWordAtMs). A word whose
 *  age nothing tells is none of now here: this verdict takes a critical back. */
function panelSaysGridOkNow(devices: Record<string, DeviceSnapshot>, nowMs: number): boolean {
  return allShp2s(devices).some((p) => p.projection.gridConnected === true && shp2ReadbackFresh(p, nowMs)
    && p.gridWordAtMs != null && Math.abs(nowMs - p.gridWordAtMs) <= SHP2_READBACK_STALE_MS);
}

/** v1.221.0 — is this panel's last word on the grid that it is not there? The word panelVetoes reads, an operator's clear aside. */
function panelSaysNoGrid(p: DeviceSnapshot): boolean {
  return ((p.projection?.kind === 'shp2' ? (p.projection as Shp2Projection).gridConnected : null) ?? p.lastGridReading?.connected) === false;
}

/** v1.228.0 — the last word on the grid of a panel that is being read, and when it was sent: by the upload mark of its message (DeviceSnapshot.gridWordAtMs),
 *  also where the latest answer leaves the word out; null there: nothing tells. Null: not being read, or no word yet. */
function gridWordRead(p: DeviceSnapshot, nowMs: number): { ok: boolean; atMs: number | null } | null {
  if (p.projection?.kind !== 'shp2' || !shp2ReadbackFresh(p, nowMs)) return null;
  const ok = (p.projection as Shp2Projection).gridConnected ?? p.lastGridReading?.connected;
  return ok != null ? { ok, atMs: p.gridWordAtMs ?? null } : null;
}

/** v1.228.0 — how old a "no grid" of the panel may be and still hold a raise back (GridBackstop.goneNow). The message that bears the word does not come with
 *  every answer: in the night of 2026-12-28, with the grid there and an answer a minute, it stood still for 19, 19 and 37 minutes. The five minutes that
 *  an answer as a whole may be old would let about every second outage through that the panel has told. And it is shorter than the half-hour in
 *  which a charge may start (APPLY_LATE_MS): where the word of an outage that is over only stands still, the raise goes before that half-hour is. */
const GRID_GONE_WORD_MS = 25 * 60_000;

/** v1.228.0 — does this panel say "no grid" as of now? It is being read, and the word is no older than GRID_GONE_WORD_MS. One whose age nothing tells is not. */
function panelSaysNoGridNow(p: DeviceSnapshot, nowMs: number): boolean {
  const word = gridWordRead(p, nowMs);
  return word != null && !word.ok && word.atMs != null && Math.abs(nowMs - word.atMs) <= GRID_GONE_WORD_MS;
}

/** v1.178.0 — does this panel's LAST reading veto a declared grid? The current projection's
 *  gridConnected, else the last reply that carried gridSta (lastGridReading); v1.184.0 — not
 *  a reading taken at or before the operator's clear (gridVetoClearedAtMs). */
function panelVetoes(p: DeviceSnapshot): boolean {
  const proj = p.projection?.kind === 'shp2' ? (p.projection as Shp2Projection) : undefined;
  const fromProjection = proj?.gridConnected != null;
  const reading = fromProjection ? proj!.gridConnected : p.lastGridReading?.connected;
  if (reading !== false) return false;
  const readingAtMs = fromProjection ? p.lastQuotaAtMs : p.lastGridReading?.atMs;
  const clearedAtMs = p.gridVetoClearedAtMs;
  return !(clearedAtMs != null && (readingAtMs == null || readingAtMs <= clearedAtMs));
}

/** v1.178.0 — the panel's own words for a not-Grid-OK reading, for the resolver's reason.
 *  Names the code it actually reported, so the reason never says 0 for another value, and
 *  marks it a last reading when the panel is offline, replaying, has sent nothing since a
 *  restart (v1.180.0: "from before a restart"), or its latest reply carried no gridSta. Replaying is
 *  also a cloud that goes back to older replies (v1.225.0, shownBodySinceMs). A panel
 *  whose polls are failing while it stays listed online, with a projection, is not marked. */
function shp2GridStaText(panel: DeviceSnapshot | undefined): string {
  const proj = panel?.projection?.kind === 'shp2' ? (panel.projection as Shp2Projection) : undefined;
  const fromReply = proj?.gridConnected != null;
  const sta = (fromReply ? proj?.gridSta : panel?.lastGridReading?.sta) ?? null;
  const which = proj ? 'last reading' : 'last reading from before a restart';
  const silent = !panel?.online ? 'panel offline'
    : (panel.shownBodySinceMs ?? panel.contentStaleSinceMs) != null ? 'panel data replayed'
      : !proj ? 'nothing since'
        : !fromReply ? 'latest reply omitted gridSta' : null;
  return silent ? `${gridStaWords(sta)} (${which}; ${silent})` : gridStaWords(sta);
}

function gridStaWords(sta: number | null): string {
  return sta === 0 ? 'grid not detected (gridSta=0)'
    : sta === 2 ? 'grid out of spec (gridSta=2, islanded)'
      : `grid status not OK (gridSta=${sta})`;
}

/** Live wrapper: reads GRID_PRESENCE_ENTITY / GRID_AVAILABLE from env and the
 *  HA state cache. The caller is responsible for keeping the cache warm
 *  (haStateCache.refreshIfStale) when a grid entity is configured. */
export function gridPresenceEntityId(): string {
  return (process.env.GRID_PRESENCE_ENTITY ?? '').trim();
}

/**
 * v1.74.0 — the floor-hardening slack (percentage points above the reserve at
 * which the resolver stops trusting a flow-less declared grid, and austerity can
 * pre-arm). Read per call so tests and live config changes apply without a
 * module reload. Empty/absent/garbage -> the historical 1.5; clamped to [0, 10]
 * (0 = distrust only AT the floor; >10 would arm austerity in normal cycling).
 */
export function floorSlackPct(): number {
  const raw = process.env.GRID_FLOOR_SLACK_PCT;
  if (raw == null || raw.trim() === '' || raw === 'null') return 1.5;
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1.5;
  return Math.min(10, Math.max(0, n));
}

/** v1.228.0 — how far under a reserve that a daytime charge holds raised a pool must be before a grid that shows no current is not believed. */
const DAYTIME_RAISE_UNDER_PTS = 1.5;

/**
 * v1.228.0 — THE PERCENT FROM WHICH ON DOWN A PANEL'S POOL COUNTS AS AT ITS RESERVE FLOOR. The slack stands above the reserve, as the early warning, except
 * over a reserve that a daytime charge holds raised. There the battery carries the house by design until the pool has come down to the reserve, and only then
 * does the panel hand the house to the grid: no current at the main says nothing of the grid. On a dim noon that took a pool 70 minutes from 51.5 to 50 %,
 * and all that time a grid that was there was "not backstopping": the runway was spoken, a warning went out, the lighting turned amber, and with the Cores
 * reporting "Backup at or below reserve" was a critical. A pool that has come clearly under the raised reserve with no current is one the grid does not
 * carry: from there on it counts, and from the owner's own floor (with its slack) in any case. An overnight raise keeps the level it has always had.
 * All of it on the word of a panel that is being read, and whose last word on the grid is Grid OK (gridWordRead): from one that is not read nothing is known of
 * the grid, and the level is the ordinary one. How old the word is does not count: its message has stood still for 37 minutes with the grid there.
 * `houseSn`: the panel the night charge writes to, told from the WHOLE fleet: on a map narrowed to one panel every panel would be it.
 */
function floorLevelPct(houseSn: string | undefined, panel: DeviceSnapshot, reserveSoc: number): number {
  if (!getDaytimeRaise() || houseSn !== panel.sn || gridWordRead(panel, Date.now())?.ok !== true) return reserveSoc + floorSlackPct();
  const owners = getOwnerReserveFloorPct();
  return Math.max(reserveSoc - DAYTIME_RAISE_UNDER_PTS, owners != null ? owners + floorSlackPct() : 0);
}

/**
 * v1.185.0 (review) — the live verdict. One panel: exactly the resolver over the device map, as
 * before. Two or more: the PLANT verdict (presence, the veto, the summed flows — fail-loud across
 * panels) backstops only when EVERY pool is backstopped by its own panel (livePoolGridBackstop).
 * Without that, one panel's live import proved "grid" for a pool whose own panel freshly reported
 * no grid, and a pool charging from PV on one panel hid the other pool discharging at its floor.
 */
export function liveGridBackstop(devices: Record<string, DeviceSnapshot>): GridBackstop {
  const panels = shp2Panels(devices).sns;
  const plant = liveGridBackstopOver(devices);
  if (panels.length <= 1 || !plant.backstopping) return plant;
  const houseSn = findShp2(devices)?.sn;
  for (const sn of panels) {
    const pool = liveGridBackstopOver(panelScopedDevices(devices, devices[sn]), undefined, null, null, houseSn);
    if (!pool.backstopping) {
      return { ...plant, backstopping: false, knownGone: pool.knownGone, oldWord: pool.oldWord, reason: `${devices[sn]?.deviceName ?? sn}: ${pool.reason}` };
    }
  }
  return plant;
}

/**
 * v1.185.0 (review) — the verdict ONE pool's alarms are judged against: its panel's own grid
 * reading, main-line flow, Cores' ac_in, veto, floor and discharge. One panel (or an unknown
 * serial): the plant verdict, unchanged.
 *
 * v1.221.0 — `coresPct`: the pool's percent as its Cores read it, from a caller that reads them in place of a percent the
 * panel is only keeping (ladderFeed.ts coresPctOf). The pool is then at its reserve floor by either
 * figure. Read from the panel's kept 80 % alone, the floor was never reached in an outage: a grid that was only
 * declared went on "backstopping", and a pool its Cores read at 10, 8, 4 and 2 % was announced as "the grid is
 * available as backup, no action needed", where the same day with the panel reporting says "Restore charge
 * immediately". Null (the default): the panel's own figure, as before.
 *
 * v1.221.0 — `atMostPct`: the percent the pool stands at NOW at the most, from a caller that knows it (ladderFeed.ts
 * poolAtMostPct); null where it is not known. Read for `knownGone` alone: a drain says that the grid did not take the house
 * over only with the pool at its reserve now, and a percent older than the drain's own readings does not say where it is now.
 */
export function livePoolGridBackstop(
  devices: Record<string, DeviceSnapshot>,
  panelSn: string | undefined,
  coresPct: number | null = null,
  atMostPct: number | null = null,
): GridBackstop {
  const panel = panelSn ? devices[panelSn] : undefined;
  if (!panel) return liveGridBackstop(devices);
  if (shp2Panels(devices).sns.length <= 1) return liveGridBackstopOver(devices, panel.sn, coresPct, atMostPct);
  return liveGridBackstopOver(panelScopedDevices(devices, panel), panel.sn, coresPct, atMostPct, findShp2(devices)?.sn);
}

/**
 * v1.221.0 — THE GRID VERDICT A POOL'S "RESERVE ALARM BLIND" CARD TAKES FROM ITS SoC LADDER (alerts.ts ConnectivityContext
 * .ladderGridOf): the one that ladder goes by while it reads the pool's Cores (`coresPct`, ladderFeed.ts coresPctOf). Null
 * where it reads the panel's figure: the card then goes by that figure, as before.
 *
 * Null too while the house pool rests on a reserve that the night-charge plan holds RAISED, and stands above the owner's own.
 * The plan raises the reserve to as much as 50 % so that the grid carries the house, and a pool at that level is where it is
 * meant to be. With the panel dark at 60 %, its Cores at 50 and a grid that is only declared, the card turned critical after
 * its hour and was pushed; the version before had a warning there. From the owner's reserve down (and the slack every
 * reserve floor has) the ladder's verdict counts again, and so it does where the owner's reserve is not known. The plan
 * writes to the house panel alone: another panel's reserve is always its owner's.
 */
export function ladderCardGrid(devices: Record<string, DeviceSnapshot>, panelSn: string, coresPct: number | null): GridBackstop | null {
  if (coresPct == null) return null;
  const owners = getReserveArbitrageRaised() && findShp2(devices)?.sn === panelSn ? getOwnerReserveFloorPct() : null;
  if (owners != null && coresPct > owners + floorSlackPct()) return null;
  return livePoolGridBackstop(devices, panelSn, coresPct);
}

/** v1.185.0 — one panel and the Cores it lists (live sources, else its persisted roster). */
export function panelScopedDevices(devices: Record<string, DeviceSnapshot>, panel: DeviceSnapshot | undefined): Record<string, DeviceSnapshot> {
  if (!panel) return {};
  const out: Record<string, DeviceSnapshot> = { [panel.sn]: panel };
  for (const sn of panelRoster(panel)) if (devices[sn]) out[sn] = devices[sn];
  return out;
}

/** `coresPct`, `atMostPct`: the pool behind panel `poolSn` as its Cores read it, and at the most (livePoolGridBackstop). `houseSn`: floorLevelPct. */
function liveGridBackstopOver(
  devices: Record<string, DeviceSnapshot>, poolSn?: string, coresPct: number | null = null, atMostPct: number | null = null, houseSn = findShp2(devices)?.sn,
): GridBackstop {
  const entityId = gridPresenceEntityId();
  // v0.23.0 — getCacheAgeMs reports the age since the last SUCCESSFUL HA fetch
  // (a failed refresh does not advance it), so it's the right staleness signal:
  // if HA has been unreachable beyond the bound, the cached entity is treated as
  // UNKNOWN rather than replaying a frozen last value.
  const stale = entityId.length > 0 && haStateCache.getCacheAgeMs() > GRID_ENTITY_MAX_AGE_MS;
  // v0.36.0 — derive whether the SHP2 backup pool is at (or within a hair of) its
  // reserve floor, so the resolver can apply the floor-hardening (a flow-less
  // declared grid is not trusted to backstop AT the floor). The slack above the
  // reserve absorbs SoC quantisation / sample jitter so we don't oscillate right
  // at the boundary — and it is ALSO the austerity pre-arm point: on 2026-08-05
  // the lighting posture went red at 11% SoC (reserve 10 + slack 1.5) while the
  // grid was up, because the pool was discharging into the floor with no proven
  // grid flow yet. v1.74.0 makes the slack configurable (GRID_FLOOR_SLACK_PCT)
  // so the operator can trade earlier warning against fewer grid-up dim events.
  // At the observed evening drain (~7%/h) each 1% of slack is ~9 min of pre-arm.
  // v1.185.0 — ANY panel at its own floor: the stricter resolver (a flow-less declaration and a
  // discharging pool are distrusted) is the fail-loud direction. One panel: identical.
  const atReserveFloor = allShp2s(devices).some((shp2) => {
    const backupFullCapWh = shp2.projection.backupFullCapWh ?? null;
    const backupRemainWh = shp2.projection.backupRemainWh ?? null;
    const socPct =
      backupFullCapWh != null && backupFullCapWh > 0 && backupRemainWh != null
        ? (backupRemainWh / backupFullCapWh) * 100
        : null;
    const reserveSoc = shp2.projection.backupReserveSoc ?? null;
    // v1.221.0 — or by its Cores, where the caller reads them (livePoolGridBackstop).
    if (shp2.sn === poolSn && coresPct != null && reserveSoc != null && coresPct <= floorLevelPct(houseSn, shp2, reserveSoc)) return true;
    return socPct != null && reserveSoc != null && socPct <= floorLevelPct(houseSn, shp2, reserveSoc);
  });
  const pool = poolSn != null ? devices[poolSn]?.projection : undefined;
  const reserve = pool?.kind === 'shp2' ? (pool as Shp2Projection).backupReserveSoc ?? null : null;
  return resolveGridBackstop({
    devices,
    persistedGridAbsent: persistedGridAbsentSource?.() ?? null,
    gridEntity: entityId ? haStateCache.getCachedEntity(entityId) : null,
    gridEntityConfigured: entityId.length > 0,
    gridAvailableFallback: process.env.GRID_AVAILABLE === 'true',
    gridEntityStale: stale,
    atReserveFloor,
    // v1.221.0 — without the slack, and by what is known of the pool now (GridBackstop.knownGone).
    atReserve: atMostPct != null && reserve != null && atMostPct <= reserve,
  });
}

/**
 * v1.217.0 — DISPLAY ONLY. Does a usable grid-presence entity report the grid ABSENT? The resolver's own entity term
 * (resolveGridBackstop: `entityUsable && entityPresent === false`, one of its three kinds of absence evidence), restated
 * for the panel card's grid line, which says "Off-grid (islanded)" in the present tense only on a fresh panel reading or
 * on this. PURE. Nothing in the resolver, the alarms or the night plan reads it.
 */
export function gridEntityReportsAbsent(entity: CachedEntity | null, configured: boolean, stale: boolean): boolean {
  return configured && !stale && interpretGridEntity(entity) === false;
}

/** v1.217.0 — DISPLAY ONLY: gridEntityReportsAbsent on the live entity, read as liveGridBackstopOver reads it. */
export function liveGridEntityAbsent(): boolean {
  const entityId = gridPresenceEntityId();
  if (entityId.length === 0) return false;
  const stale = haStateCache.getCacheAgeMs() > GRID_ENTITY_MAX_AGE_MS;
  return gridEntityReportsAbsent(haStateCache.getCachedEntity(entityId), true, stale);
}

/**
 * Downgrade an audible alarm priority when the grid is backstopping: a low
 * backup pool is a non-event (it just transfers to mains), so the emergency
 * tiers (high/critical) collapse to a low advisory. Medium/low are left intact
 * (they are already non-emergency status announcements).
 */
export function downgradePriorityForGrid(p: AlarmPriority, backstopping: boolean): AlarmPriority {
  return backstopping && (p === 'critical' || p === 'high') ? 'low' : p;
}
