/**
 * v1.187.22 — the backup-pool SoC audible ladders and the store tick that feeds them, moved out of
 * index.ts so the wiring is driven by tests rather than pinned by source (the boot gate:
 * test/socLadderBootHydration.test.ts; each pool's grid verdict, the Alert Settings toggles, the
 * advisory words and the grid-drop re-escalation: test/socLadders.test.ts and the v0.75.0 regression in
 * test/batterySocAlarm.test.ts; index.ts's call itself stays pinned verbatim, as the only part left
 * there): the HOUSE ladder (v0.12.0, 50/40/30/20/15/10/8/4/2 %, escalating priority) with
 * its grid-downgrade record (v0.23.0), one ladder per SECONDARY panel (v1.185.0), and the grid-drop
 * re-escalation pass — every one of them behind the boot gate (batterySocAlarm.ts socLadderBootGate).
 *
 * THE BOOT GATE. Until the store is hydrated (SnapshotStore.firstPollSettledAt) a tick reads a
 * PARTIAL device map: the device list has landed, but only the devices whose quota already answered
 * carry a projection. On 2026-10-12 the first tick after a host reboot (22:04:09) had no panel pool %
 * and one of the three roster Cores (49 %); the fallback mean read 49 % against a real 52 %, the
 * armed 50 % rung fired, and the house heard it at 22:06:33 and again for the real crossing at
 * 22:26:45. The ladders are a DEDICATED audible path (broadcast.announce, outside the broadcast's
 * boot-confirmation holds), so they wait here for the hydrated map, bounded by BOOT_HYDRATION_MAX_MS
 * from start (the alert monitor's bound): past it, what exists is fed exactly as before, so a cloud
 * outage at boot never holds a real alarm for good. The 'hydrated' event and the bound each run a
 * tick, so the first hydrated value is evaluated at once rather than on the next change; a second
 * feed of the same value is a no-op (a crossing disarms its rung; the re-escalation record deletes
 * what it announces). The live roster is still noted on a withheld tick — it is not a ladder feed.
 */

import type { AlarmPriority } from './alertPriority.js';
import { BOOT_HYDRATION_MAX_MS } from './alertMonitor.js';
import {
  createBatterySocAlarm, socAlarmMessage, socAlarmMessageEs, socAlarmAdvisory, socAlarmAdvisoryEs,
  socAlarmStatePathFor, socLadderBootGate,
} from './batterySocAlarm.js';
import { socGridCrossDecision, reEscalateGridDrop } from './socGridDispatch.js';
import {
  findShp2, shp2ConnectedDpuSns, housePoolFallbackSoc, housePoolFallbackCoverage, houseSnOf,
  secondaryPanels, panelMeanSoc,
} from './shp2Membership.js';
import type { DeviceSnapshot, FleetSnapshot } from './snapshot.js';
import { shp2ContentWitness } from './shp2Shadow.js';

/**
 * v1.220.3 — HOW LONG A PANEL'S POOL FIGURE IS FED TO ITS LADDER AFTER THE BODY THAT BROUGHT IT. The store keeps a
 * panel's projection while the panel is listed offline (setDeviceList carries it; no quota is asked of an offline
 * device), while its quota fails and while the cloud replays one body, and only a REST body ever refreshes it (the
 * panel's MQTT messages are not translated). The ladder read that kept percent for as long as it stood: with the panel
 * dark at 80 % and its Cores falling through 40, 30 and 20 %, no rung sounded, while reserve-alarm-blind said the ladder
 * was running on the Cores. Ten minutes: a few missed or replayed polls change nothing (the pool moves at most about
 * half a point a poll, ecoflow/project.ts), and it is inside RESERVE_BLIND_AFTER_MS (15 min, alerts.ts), so the ladder
 * has left the kept figure before that alarm first says what the ladder reads.
 */
export const LADDER_PANEL_STALE_MS = 10 * 60 * 1000;

/**
 * v1.220.3 — PURE. Is this panel's pool figure too old to be a reading of the pool? Its age is counted from the last
 * REST body that brought NEW content (contentNewAtMs: the online flag coming back, or a body the cloud replays, does
 * not move it), or from the last body of any kind when the projection carries no twelve-channel witness (such a body
 * cannot be judged a replay and is believed, as alerts.ts poolBodyReplayed and shp2Shadow.ts believe it). ONE clock, and
 * not the cloud-shadow latch: a refreshed body inside a long replay is a reading, and is read on the poll that brings
 * it, as it always was (the latch holds until two, and a slow feed never releases it). An unknown clock is not stale:
 * the figure is read as before.
 *
 * `noNewContentSinceMs`: a body with a witness and NO new-content clock has brought nothing new in this process. The
 * store starts its memory of bodies from the witness the process before it saved (snapshot.ts loadContentFreshness), so
 * a panel whose cloud copy was frozen before a restart answers the new process with that same body, and its clock stays
 * unset for as long as the replay lasts. Its age is then counted from the start of the process (the caller's startMs):
 * the body is at least that old. So a frozen feed is read for the first ten minutes of a process, as it was when the
 * first body of a process counted as new, and not for the whole replay; and a panel that was dark at the start and comes
 * back later with its body of before the restart is not read at all, as it is not in a running process (counted from
 * the ladder's first sight of the figure, it took the ladder off the Cores for ten minutes, re-arming their rungs).
 */
export function panelPoolFigureStale(
  p: Pick<DeviceSnapshot, 'contentNewAtMs' | 'lastQuotaAtMs' | 'projection'>,
  nowMs: number,
  staleMs: number = LADDER_PANEL_STALE_MS,
  noNewContentSinceMs?: number,
): boolean {
  const atMs = panelPoolFigureAtMs(p) ?? (shp2ContentWitness(p.projection) != null ? noNewContentSinceMs : undefined);
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 && nowMs - atMs >= staleMs;
}

/**
 * v1.220.3 — WHEN THE BODY THAT BROUGHT A PANEL'S POOL FIGURE ARRIVED IN THIS PROCESS: its last new content where the
 * body carries the pool witness, else its last answered quota; undefined when this process has seen neither (the
 * figure is then older than the process).
 */
export function panelPoolFigureAtMs(p: Pick<DeviceSnapshot, 'contentNewAtMs' | 'lastQuotaAtMs' | 'projection'>): number | undefined {
  const atMs = shp2ContentWitness(p.projection) != null ? p.contentNewAtMs : p.lastQuotaAtMs;
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0 ? atMs : undefined;
}

/**
 * v1.220.3 — A STALE FIGURE THE LADDER HAS NOT TAKEN YET. The alarm engine refuses a drop of more than 25 points from a
 * healthy baseline for ten minutes (batterySocAlarm.ts, its plausibility hold), which is also the age at which a figure
 * is withdrawn. One refreshed body after a long freeze is such a drop: the figure went stale on the very tick the
 * engine would first have accepted it, and the rung it crossed was not spoken on it (with no Core listed online, not at
 * all; the version before spoke it some twenty minutes after the body). So a stale figure is still owed while the
 * engine has accepted NOTHING since the body that brought it: a reading is withdrawn only once the engine has taken it.
 * Judged on the two clocks, not on the two values: once the Cores have moved the baseline, a kept 80 % differs from it
 * for good, and feeding it again would re-arm the rungs the Cores had crossed. A figure this process never saw arrive
 * is not owed (the process before it had it).
 * EQUAL CLOCKS ARE OWED. The reading accepted in the millisecond the body landed may be the one read just BEFORE it (the
 * device list's tick with the Cores' mean, then the panel's body): that body's own figure, refused since, was then
 * withdrawn unspoken. A figure the engine did accept on the tick that brought it stays owed only until the next
 * reading the engine accepts, which while the figure is fresh is the next tick's: by the time it is stale it is not owed.
 */
export function panelFigureOwed(figureAtMs: number | undefined, lastAcceptedAtMs: number | null): boolean {
  return figureAtMs != null && (lastAcceptedAtMs == null || lastAcceptedAtMs <= figureAtMs);
}

/** A pool's grid verdict as the ladders read it (gridState GridBackstop). v1.186.3 — importLive: wording only. */
export type PoolGrid = { backstopping: boolean; importLive?: boolean };

/** The slice of SnapshotStore the ladders use. */
export interface SocLadderStore {
  on(event: 'change' | 'hydrated', listener: (snap: FleetSnapshot) => void): unknown;
  off(event: 'change' | 'hydrated', listener: (snap: FleetSnapshot) => void): unknown;
  get(): FleetSnapshot;
  readonly firstPollSettledAt: number;
}

/**
 * v1.220.3 — THE FIGURE THE GRID-DROP PASS JUDGES ON, WHEN A POOL HAS TWO. A band spoken as an advisory while the grid was
 * available is kept on record until the pool climbs back above it (socGridDispatch.ts reEscalateGridDrop: `soc > pct`),
 * and its rung re-arms only two points higher. The pass used to read one figure, the panel's kept percent. Fed the
 * figure the ladder reads, it meets a step that is not a climb each time the ladder changes source: the panel at 10 %
 * and the Cores' mean at 10.7 % dropped the 10 % record ten minutes into a panel outage, the rung stayed disarmed, and a
 * grid drop after that said nothing until 8 %. `soc` is the figure fed; `other` is the pool's other figure at this tick
 * (the panel's kept percent while its Cores stand in; the mean of its Cores listed online while the panel is read), or
 * null. While the other reads lower, a band is dropped as climbed out only once its rung has re-armed on the figure fed
 * (the engine's own rule for "out of the band"), and the rest are judged on the lower figure: kept, and spoken at once
 * if the grid drops. One figure, or the other not lower: `soc`, as before. Mutates `downgraded` as the pass does.
 */
export function gridPassFigure(
  downgraded: Map<number, AlarmPriority>,
  soc: number | null,
  other: number | null,
  armed: Record<number, boolean>,
): number | null {
  if (soc == null || other == null || !(other < soc) || downgraded.size === 0) return soc;
  for (const pct of [...downgraded.keys()]) if (soc > pct && armed[pct] !== false) downgraded.delete(pct);
  return other;
}

export interface SocLaddersDeps {
  /** BATTERY_SOC_ALARM_ENABLED — false: a tick does nothing. */
  enabled: boolean;
  /** broadcast.announce. */
  announce: (priority: AlarmPriority, message: string, messageEs: string | null) => Promise<{ ok: boolean; error?: string }>;
  /** The Alert Settings annunciation toggles. */
  isPriorityEnabled: (priority: AlarmPriority) => boolean;
  /** Keeps the grid-presence entity fresh (TTL-gated) before the tick's grid verdicts; may reject. */
  refreshGrid: () => Promise<void>;
  /** One pool's grid verdict (gridState livePoolGridBackstop). */
  poolGrid: (devices: Record<string, DeviceSnapshot>, panelSn: string | undefined) => PoolGrid;
  /** index.ts's durable roster: noted from every tick, read by the SHP2-blind fallback. */
  noteLiveRoster: (roster: ReadonlySet<string>) => void;
  lastKnownRoster: () => ReadonlySet<string>;
  log: (m: string) => void;
  warn: (m: string) => void;
  /** Test seams: the boot bound (default BOOT_HYDRATION_MAX_MS), the clock, the ladders' state files. */
  bootHydrationMaxMs?: number;
  now?: () => number;
  houseStatePath?: string;
  panelStatePathFor?: (sn: string) => string;
}

export interface SocLadders {
  /** The house ladder's grid-downgraded bands (pct → the TRUE priority) — exposed for tests/diagnostics. */
  readonly houseDowngraded: Map<number, AlarmPriority>;
  stop(): void;
}

export function startSocLadders(store: SocLadderStore, deps: SocLaddersDeps): SocLadders {
  const { announce, isPriorityEnabled, log } = deps;
  const now = deps.now ?? Date.now;
  const startMs = now();
  const maxMs = deps.bootHydrationMaxMs ?? BOOT_HYDRATION_MAX_MS;

  // v0.23.0 — the grid-backstop verdict for the CURRENT tick, recomputed once per
  // store change (with a fresh HA cache when a grid entity is configured) and read
  // by onCross — so the audible downgrade decision uses the same grid state as the
  // on-screen alerts.ts path (no stale-cache divergence). Assigned before every update.
  let socGridForTick: PoolGrid = { backstopping: false };
  // v0.23.0 — thresholds whose audible was grid-downgraded to a low advisory:
  // pct → the TRUE (high/critical) priority. The SoC ladder is one-shot per
  // downward crossing, so if the grid stops backstopping while the pool is still
  // in a downgraded band, the dedicated audible would otherwise NEVER re-fire
  // (fail-silent). We re-escalate it from the tick below.
  const socDowngraded = new Map<number, AlarmPriority>();
  const batterySocAlarm = createBatterySocAlarm({
    statePath: deps.houseStatePath,
    onCross: (t, isPrimary) => {
      // Grid-aware: when the grid is backstopping the home, a low pool is a
      // non-event (the SHP2 transfers to mains at the floor), so the emergency
      // tiers (high/critical — the ≤10% bands) collapse to a low advisory. Off-grid
      // (the safe default) keeps the original priority.
      // v0.76.0 — grid-aware downgrade decision extracted to the pure, tested
      // socGridCrossDecision() (was inline downgradePriorityForGrid + comparison).
      const { priority, onGrid } = socGridCrossDecision(t, socGridForTick.backstopping);
      // Record/clear the grid-downgrade re-escalation state for EVERY crossed band —
      // primary or not — so a later grid drop re-escalates every band the pool is
      // still in. v0.75.0 collapses only the ANNOUNCE (below), never this bookkeeping;
      // recording only the worst band would let a grid drop fail-silent on the higher
      // emergency bands after a partial recovery above the worst one.
      if (onGrid) socDowngraded.set(t.pct, t.priority);
      else socDowngraded.delete(t.pct);
      // v0.75.0 — only the most-severe band of a same-tick multi-band crossing
      // announces, so a reconnect-at-low-SoC (or fast discharge) produces ONE audible
      // alarm rather than laddering 50/40/30/20. The on-screen alert (activeSocBand)
      // shows the current band independently, and the per-band socDowngraded record
      // above is unaffected, so nothing is suppressed — only the audio is de-duped.
      if (!isPrimary) return;
      if (!isPriorityEnabled(priority)) return;          // honour the Alert Settings annunciation toggles
      const message = onGrid
        ? socAlarmAdvisory(t.pct, undefined, socGridForTick.importLive) // v1.186.3 — wording by measured import
        : socAlarmMessage(t);
      const messageEs = onGrid ? socAlarmAdvisoryEs(t.pct, undefined, socGridForTick.importLive) : socAlarmMessageEs(t); // v0.62.0 — Spanish second pass
      // v1.78.0 — surface the disposition: the 08-12 21:11 SoC-ladder suppression
      // (deepest rung of the day) left NO log line and cost two audits a false
      // timezone theory. Suppressions are config-correct; they must still be seen.
      void announce(priority, message, messageEs).then(
        (a) => { if (!a.ok) log(`soc-alarm: audible suppressed (${a.error ?? 'unknown'}) — push/on-screen unaffected`); },
        () => { /* announce() reports via its own path; never let a rejection escape a fire-and-forget */ },
      );
    },
    log,
  });

  // Re-escalate a previously grid-downgraded crossing if the grid is no longer
  // backstopping while the pool is still at/below that threshold — closes the
  // one-shot fail-silent window on a grid drop.
  //
  // NOTE (do not "fix" as fail-silent): the store 'change' tick is NOT driven only
  // by SHP2 MQTT telemetry. SnapshotStore.setDeviceList() emits 'change'
  // UNCONDITIONALLY on every REST poll tick (refreshAll → setDeviceList, driven by
  // startPollLoop every POLL_INTERVAL_MS, default 60s), and that same poll refreshes
  // acInWatts / backupBatPercent / chargeWattPower via getQuotaAll; the grid-presence
  // HA entity is refreshed independently in the tick (deps.refreshGrid). So this
  // re-escalation self-heals on the ~60s REST cadence even under a TOTAL MQTT stall —
  // the poll loop is the de facto timer that closes the grid-drop window; it does not
  // depend on fresh SHP2 MQTT telemetry.
  // v0.76.0 — the grid-drop re-escalation pass is the pure, tested reEscalateGridDrop()
  // (mutates socDowngraded + returns the bands to announce).
  // v1.220.3 — the pools whose panel figure is stale and so not fed (liveFigure below), and whether their Cores stand
  // in. While a pool is in it and no Core stands in, a grid drop is still judged, on the last figure its ladder READ:
  // the pass below does nothing on null, and the kept figure it read before this version may be far from where the
  // Cores left the ladder (a band downgraded on the Cores' 9 % would be forgotten on a kept 30 %).
  const stalePools = new Map<string, 'cores' | 'none'>();
  let houseStale = false;
  let houseLastRead: number | null = null;
  // v1.220.3 — the pool's OTHER figure at the tick being judged (gridPassFigure), set by the tick just before each pass;
  // null on a tick that fed its ladder nothing (the last figure read, substituted below, is not a second figure).
  let houseOther: number | null = null;
  let panelOther: number | null = null;
  const reEscalateHouse = (soc: number | null, backstopping: boolean): void => {
    if (soc != null) houseLastRead = soc;
    else if (houseStale) soc = houseLastRead;
    soc = gridPassFigure(socDowngraded, soc, houseOther, batterySocAlarm.armed());
    for (const { pct, priority } of reEscalateGridDrop(socDowngraded, soc, backstopping, isPriorityEnabled)) {
      void announce(priority, socAlarmMessage({ pct, priority }), socAlarmMessageEs({ pct, priority })).then(
        (a) => { if (!a.ok) log(`soc-alarm: grid-drop re-escalation audible suppressed (${a.error ?? 'unknown'})`); },
        () => { /* see soc-alarm note above */ },
      );
    }
  };

  // v1.185.0 — one SoC ladder per SECONDARY panel, created on first sight: its own persisted arming
  // state (battery-soc-alarm-<serial>.json), its own grid-downgrade record, and words that name
  // its pool. The rules are the house ladder's above, read against the same tick's grid.
  const panelStatePathFor = deps.panelStatePathFor ?? socAlarmStatePathFor;
  type PanelLadder = { update: (soc: number | null, name: string, grid: PoolGrid) => void; lastAcceptedAtMs: () => number | null };
  const panelLadders = new Map<string, PanelLadder>();
  function panelSocLadder(sn: string): PanelLadder {
    const have = panelLadders.get(sn);
    if (have) return have;
    const downgraded = new Map<number, AlarmPriority>();
    let name = sn;
    let lastRead: number | null = null; // v1.220.3 — as houseLastRead, for this pool
    // v1.185.0 (review) — THIS pool's grid verdict (livePoolGridBackstop), set before each update.
    let poolGrid: PoolGrid = { backstopping: false };
    const say = (priority: AlarmPriority, en: string, es: string, what: string) => {
      void announce(priority, en, es).then(
        (a) => { if (!a.ok) log(`soc-alarm [${name}]: ${what} audible suppressed (${a.error ?? 'unknown'}) — push/on-screen unaffected`); },
        () => { /* see soc-alarm note above */ },
      );
    };
    const alarm = createBatterySocAlarm({
      statePath: panelStatePathFor(sn),
      onCross: (t, isPrimary) => {
        const { priority, onGrid } = socGridCrossDecision(t, poolGrid.backstopping);
        if (onGrid) downgraded.set(t.pct, t.priority);
        else downgraded.delete(t.pct);
        if (!isPrimary || !isPriorityEnabled(priority)) return;
        say(
          priority,
          onGrid ? socAlarmAdvisory(t.pct, name, poolGrid.importLive) : socAlarmMessage(t, name), // v1.186.3
          onGrid ? socAlarmAdvisoryEs(t.pct, name, poolGrid.importLive) : socAlarmMessageEs(t, name),
          'crossing',
        );
      },
      log: (m) => log(`${m} [${name}]`),
    });
    const ladder: PanelLadder = {
      lastAcceptedAtMs: () => alarm.lastAcceptedAtMs(),
      update: (soc: number | null, n: string, grid: PoolGrid) => {
        name = n;
        poolGrid = grid;
        alarm.update(soc);
        if (soc != null) lastRead = soc;
        else if (stalePools.has(sn)) soc = lastRead;
        soc = gridPassFigure(downgraded, soc, panelOther, alarm.armed());
        for (const { pct, priority } of reEscalateGridDrop(downgraded, soc, poolGrid.backstopping, isPriorityEnabled)) {
          say(priority, socAlarmMessage({ pct, priority }, name), socAlarmMessageEs({ pct, priority }, name), 'grid-drop re-escalation');
        }
      },
    };
    panelLadders.set(sn, ladder);
    return ladder;
  }

  // v1.187.22 — the boot gate's latch: open once, never closed again. One line when it first
  // withholds a tick, one when it opens.
  let gateOpen = false;
  let boundReached = maxMs <= 0;
  let withheldTicks = 0;
  let boundTimer: ReturnType<typeof setTimeout> | null = null;
  const bootGateOpen = (devices: Record<string, DeviceSnapshot>, shp2Soc: number | null, soc: number | null): boolean => {
    if (gateOpen) return true;
    const elapsedMs = now() - startMs;
    // Once the bound timer has fired, its tick IS the bound: setTimeout runs on the monotonic clock
    // and now() is the wall clock, which can read a millisecond short (or be stepped back at boot).
    const gate = socLadderBootGate({
      firstPollSettledAt: store.firstPollSettledAt,
      elapsedMs: boundReached ? Math.max(elapsedMs, maxMs) : elapsedMs,
      maxMs,
    });
    if (gate === 'withhold') {
      if (withheldTicks === 0) {
        const cov = housePoolFallbackCoverage(devices, deps.lastKnownRoster());
        const house = shp2Soc != null
          ? `the house pool reads ${shp2Soc.toFixed(1)}%`
          : `the house pool's own figure is not hydrated; the fallback would read ${soc == null ? 'nothing' : `${soc.toFixed(1)}%`} from ${cov.reporting} of ${cov.roster} roster Cores`;
        const others = secondaryPanels(devices).length;
        log(`soc-ladder: withholding the SoC ladders until the first poll settles (at most ${Math.round(maxMs / 1000)} s) — ${house}${others > 0 ? `; ${others} other panel ladder(s) held too` : ''}`);
      }
      withheldTicks++;
      return false;
    }
    gateOpen = true;
    if (boundTimer) clearTimeout(boundTimer);
    if (gate === 'hydrated') {
      log(`soc-ladder: the first poll settled ${Math.max(0, store.firstPollSettledAt - startMs)} ms after start — the SoC ladders read the hydrated map from here (${withheldTicks} tick(s) withheld)`);
    } else {
      deps.warn(`soc-ladder: WARNING — no complete poll within ${Math.round(maxMs / 1000)} s of start; the SoC ladders read the data that exists (${withheldTicks} tick(s) withheld)`);
    }
    return true;
  };

  // v1.220.3 — THE PANEL'S OWN FIGURE, WHILE IT IS A READING. `held` is the percent the panel's projection holds; once
  // it is stale (panelPoolFigureStale) it is not fed: null is returned, and the caller's fallback (the mean of the pool's
  // Cores listed online) takes its place, as it does for a pool that reads null. With none listed online the ladder is
  // fed nothing: it keeps its armed rungs and its baseline, so a kept 80 % cannot re-arm rungs the Cores had crossed,
  // and the first reading after the outage is judged against a baseline as old as it is. The one exception is a stale
  // figure the engine has not taken yet (panelFigureOwed): it stays fed until the engine accepts it, so the rung it
  // crosses is spoken, and only then does the stand-in take its place. One log line per change of what a pool's ladder
  // reads (the tick that takes an owed figure is not such a change).
  // A LADDER THAT HAS RUN WITHOUT THE PANEL'S FIGURE DOES NOT GO BACK TO ONE THAT CARRIES NOTHING NEW. A panel dark at the
  // start (listed offline: the new store has no projection of it; or its body has no pool percent) leaves its ladder on
  // the Cores, or on nothing. A figure of before the restart that the cloud serves after that is older than everything
  // the ladder has read in this process, and is not read: counted from the start alone it was read for what was left
  // of the first ten minutes (a restart three minutes before the flag came back: seven minutes of the kept 80 %, the
  // rungs the Cores had crossed re-armed, the rung crossed meanwhile never spoken and the next one late by the engine's
  // plausibility hold). Only a figure the process's ladder has had from its first feed keeps the ten minutes.
  const fedWithoutFigure = new Set<string>(); // panel sn → its pool's ladder was fed, in this process, on a tick with no figure of the panel's
  const liveFigure = (p: DeviceSnapshot, held: number | null, fallback: () => number | null, lastAcceptedAtMs: number | null): number | null => {
    const was = stalePools.get(p.sn);
    const sinceMs = fedWithoutFigure.has(p.sn) ? startMs - LADDER_PANEL_STALE_MS : startMs; // read only for a body with no arrival in this process
    if (held == null || !panelPoolFigureStale(p, now(), LADDER_PANEL_STALE_MS, sinceMs)) {
      if (was != null) {
        stalePools.delete(p.sn);
        // "the panel's figure", not "a new reading": for up to ten minutes after a long freeze the store shows its
        // last-good percent in place of a much lower one the body brought (ecoflow/project.ts backupPoolWithGraceHold).
        if (held != null) log(`soc-ladder: ${p.deviceName} has sent a new body — its SoC ladder reads the panel's figure again (${held}%)`);
      }
      return held;
    }
    if (panelFigureOwed(panelPoolFigureAtMs(p), lastAcceptedAtMs)) return held; // one tick, as a rule: the one that takes it
    const mean = fallback();
    const is = mean != null ? 'cores' : 'none';
    if (is !== was) {
      stalePools.set(p.sn, is);
      log(`soc-ladder: ${p.deviceName} has brought no new pool reading ${panelPoolFigureAtMs(p) == null ? 'since the restart' : `for ${Math.round(LADDER_PANEL_STALE_MS / 60_000)} min or more`} — its last figure (${held}%) is not fed to its SoC ladder; ${mean != null ? `the ladder reads the mean of its Cores listed online (${mean.toFixed(1)}%)` : 'none of its Cores is listed online, so the ladder has no figure to read'}`);
    }
    return null;
  };

  const tick = (snap: FleetSnapshot): void => {
    if (!deps.enabled) return;
    // v1.220.3 — WHEN THIS TICK'S FIGURES WERE READ. The engines are fed after the awaited grid refresh below (all of
    // HA's states, refetched every 30 s), and stamped their baseline with the time of the feed: a refresh that answered
    // AFTER the panel's quota body of the same poll put the device list's reading (the Cores' mean, or the figure of
    // before) later than the body that came after it, panelFigureOwed judged that body's figure taken, and the rung of
    // one refreshed body was lost as before. Stamped with the time the figure was read, the two clocks are in order.
    const readAtMs = now();
    const shp2 = findShp2(snap.devices);
    const shp2Held = shp2 && shp2.projection?.kind === 'shp2' ? shp2.projection.backupBatPercent : null;
    const shp2Soc = shp2 ? liveFigure(shp2, shp2Held, () => housePoolFallbackSoc(snap.devices, deps.lastKnownRoster()), batterySocAlarm.lastAcceptedAtMs()) : null;
    houseStale = shp2 != null && stalePools.has(shp2.sn);
    // v1.8.0 (review F3) — reserve-chain SHP2-blind failover. The SoC ladder reads
    // ONLY the SHP2 backup-pool %, which nulls when the SHP2 goes cloud-offline; the
    // 30-day review found two blackouts (42.2h, 25.8h) in which the pool crossed
    // 50/40/30/20% while the ladder sat dark for 17.8-20.8h. When that field is null,
    // fall back to the mean SoC of the home Cores still reporting (the pool IS those
    // batteries) so the audible ladder keeps firing. homeFleetMeanSoc returns null
    // only when NO Core is reporting — then the reserve-blind warning (computeAlerts)
    // + the offline alerts are the signal, and update(null) is a safe no-op. The
    // engine's own coherence guard still rejects an implausible drop from a fresh
    // baseline, so a bad fallback read can't ladder falsely.
    // v1.117.0 — keep the durable roster fresh, and hand it to the fallback so an
    // unhydrated tick can never admit a bench spare into the pool mean.
    deps.noteLiveRoster(shp2ConnectedDpuSns(snap.devices));
    const soc = shp2Soc != null ? shp2Soc : housePoolFallbackSoc(snap.devices, deps.lastKnownRoster());
    // v1.187.22 — nothing below (house ladder, secondary ladders, re-escalation) reads a partial boot map.
    if (!bootGateOpen(snap.devices, shp2Soc, soc)) return;
    // The house ladder is fed on this tick (the gate is open). With no figure of the panel's: remembered (liveFigure).
    const houseSn = shp2?.sn ?? houseSnOf(snap.devices);
    if (shp2Held == null && houseSn != null) fedWithoutFigure.add(houseSn);
    void (async () => {
      // Keep the grid-presence entity fresh (TTL-gated) so onCross + the
      // re-escalation below see live grid state. Assign + update run synchronously
      // after the await, so onCross reads exactly the grid computed for this tick.
      try {
        await deps.refreshGrid();
      } catch {
        /* cold/stale cache ⇒ resolves to off-grid (safe) */
      }
      // v1.185.0 (review) — the HOUSE pool's own verdict on a multi-panel plant; one panel: identical
      // (livePoolGridBackstop returns liveGridBackstop there).
      socGridForTick = deps.poolGrid(snap.devices, houseSnOf(snap.devices));
      batterySocAlarm.update(soc, readAtMs); // fires onCross synchronously, reading socGridForTick
      // The other panels' figures are read HERE, after the refresh, from the store's live snapshot: their engines'
      // own clock is the time of the read, and they take no stamp.
      // v1.185.0 — every OTHER panel's pool on its own ladder, against its own panel's grid — including
      // a panel with no projection (dark since a restart): its own Cores, from its persisted roster.
      for (const p of secondaryPanels(snap.devices)) {
        const held = p.projection?.kind === 'shp2' ? p.projection.backupBatPercent : null;
        if (held == null) fedWithoutFigure.add(p.sn);
        const own = liveFigure(p, held, () => panelMeanSoc(snap.devices, p), panelSocLadder(p.sn).lastAcceptedAtMs());
        panelOther = own != null ? panelMeanSoc(snap.devices, p) : panelMeanSoc(snap.devices, p) != null ? held : null;
        panelSocLadder(p.sn).update(own ?? panelMeanSoc(snap.devices, p), p.deviceName, deps.poolGrid(snap.devices, p.sn));
      }
      houseOther = soc == null ? null : shp2Soc != null ? housePoolFallbackSoc(snap.devices, deps.lastKnownRoster()) : shp2Held;
      reEscalateHouse(soc, socGridForTick.backstopping);
    })();
  };

  const onHydrated = (snap: FleetSnapshot): void => tick(snap);
  store.on('change', tick);
  store.on('hydrated', onHydrated);
  // v1.187.22 — at the bound, the ticks withheld so far are fed what exists without waiting for the
  // next change (a timer, as the alert monitor's).
  if (deps.enabled && !boundReached) {
    boundTimer = setTimeout(() => {
      boundTimer = null;
      boundReached = true;
      if (!gateOpen) tick(store.get());
    }, maxMs);
    boundTimer.unref?.();
  }

  return {
    houseDowngraded: socDowngraded,
    stop: () => {
      if (boundTimer) clearTimeout(boundTimer);
      boundTimer = null;
      store.off('change', tick);
      store.off('hydrated', onHydrated);
    },
  };
}
