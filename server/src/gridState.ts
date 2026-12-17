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
import { aggregateFleetFlow, homeCoreCoverage, shp2ReadbackFresh, SHP2_READBACK_STALE_MS, allShp2s, findShp2, shp2Panels, panelRoster } from './shp2Membership.js';
import type { CachedEntity } from './haStateCache.js';
import * as haStateCache from './haStateCache.js';
import type { AlarmPriority } from './alertPriority.js';
import { isShp2Product } from './topology.js';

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
 * wedged/stale "connected" can't mute a net-discharging at-floor outage. The v1.178.0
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
  // poolDischarging, so a wedged/stale "connected" can't mute a net-discharging outage.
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
  const panelFresh = panel ? shp2ReadbackFresh(panel, nowMs) : null;
  // v1.184.0 — offered only while the veto rests on a reading the panel is NOT refreshing (dark,
  // replaying, stale, or restored from before a restart). A panel freshly reporting no grid is not
  // clearable: its next poll would veto again, and it is the measurement. v1.185.0 — every
  // vetoing panel must be one that is not refreshing.
  const vetoClearable = declaredRaw && gridMeasuredAbsent
    && vetoers.every((p) => !(p.projection?.kind === 'shp2' && shp2ReadbackFresh(p, nowMs)));
  return { present, backstopping, importLive, declared, importWatts, homeGridWatts, shp2GridConnected, reason, presenceUnknown, panelFresh, vetoClearable };
}

/** v1.180.0 — the panels by identity (the shp2Panels test: projected, or named a smart home
 *  panel), projected or not. v1.185.0 — all of them, sorted by serial. */
function identityShp2s(devices: Record<string, DeviceSnapshot>): DeviceSnapshot[] {
  return Object.values(devices)
    .filter((d) => d.projection?.kind === 'shp2' || isShp2Product(d.productName))
    .sort((a, b) => (a.sn < b.sn ? -1 : a.sn > b.sn ? 1 : 0));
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
 *  restart (v1.180.0: "from before a restart"), or its latest reply carried no gridSta. A panel
 *  whose polls are failing while it stays listed online, with a projection, is not marked. */
function shp2GridStaText(panel: DeviceSnapshot | undefined): string {
  const proj = panel?.projection?.kind === 'shp2' ? (panel.projection as Shp2Projection) : undefined;
  const fromReply = proj?.gridConnected != null;
  const sta = (fromReply ? proj?.gridSta : panel?.lastGridReading?.sta) ?? null;
  const which = proj ? 'last reading' : 'last reading from before a restart';
  const silent = !panel?.online ? 'panel offline'
    : panel.contentStaleSinceMs != null ? 'panel data replayed'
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
  for (const sn of panels) {
    const pool = liveGridBackstopOver(panelScopedDevices(devices, devices[sn]));
    if (!pool.backstopping) {
      return { ...plant, backstopping: false, reason: `${devices[sn]?.deviceName ?? sn}: ${pool.reason}` };
    }
  }
  return plant;
}

/**
 * v1.185.0 (review) — the verdict ONE pool's alarms are judged against: its panel's own grid
 * reading, main-line flow, Cores' ac_in, veto, floor and discharge. One panel (or an unknown
 * serial): the plant verdict, unchanged.
 */
export function livePoolGridBackstop(devices: Record<string, DeviceSnapshot>, panelSn: string | undefined): GridBackstop {
  const panel = panelSn ? devices[panelSn] : undefined;
  if (!panel || shp2Panels(devices).sns.length <= 1) return liveGridBackstop(devices);
  return liveGridBackstopOver(panelScopedDevices(devices, panel));
}

/** v1.185.0 — one panel and the Cores it lists (live sources, else its persisted roster). */
export function panelScopedDevices(devices: Record<string, DeviceSnapshot>, panel: DeviceSnapshot | undefined): Record<string, DeviceSnapshot> {
  if (!panel) return {};
  const out: Record<string, DeviceSnapshot> = { [panel.sn]: panel };
  for (const sn of panelRoster(panel)) if (devices[sn]) out[sn] = devices[sn];
  return out;
}

function liveGridBackstopOver(devices: Record<string, DeviceSnapshot>): GridBackstop {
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
    return socPct != null && reserveSoc != null && socPct <= reserveSoc + floorSlackPct();
  });
  return resolveGridBackstop({
    devices,
    persistedGridAbsent: persistedGridAbsentSource?.() ?? null,
    gridEntity: entityId ? haStateCache.getCachedEntity(entityId) : null,
    gridEntityConfigured: entityId.length > 0,
    gridAvailableFallback: process.env.GRID_AVAILABLE === 'true',
    gridEntityStale: stale,
    atReserveFloor,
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
