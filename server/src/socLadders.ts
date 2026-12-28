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
 * feed of the same value is a no-op (a crossing disarms its rung; a re-escalation record that is
 * spoken is deleted, or marked as told). The live roster is still noted on a withheld tick — it is not a ladder feed.
 */

import type { AlarmPriority } from './alertPriority.js';
import { BOOT_HYDRATION_MAX_MS } from './alertMonitor.js';
import {
  createBatterySocAlarm, socAlarmMessage, socAlarmMessageEs, socAlarmAdvisory, socAlarmAdvisoryEs,
  socAlarmStatePathFor, socLadderBootGate, BATTERY_SOC_THRESHOLDS,
} from './batterySocAlarm.js';
import type { SocAlarmCarry, SocThreshold } from './batterySocAlarm.js';
import { socGridCrossDecision, reEscalateGridDrop, spokenCrossing, rungStoodAt, noteCrossing, gridWord, newRecordMarks } from './socGridDispatch.js';
import type { RecordMarks } from './socGridDispatch.js';
import {
  findShp2, shp2ConnectedDpuSns, housePoolFallbackSoc, housePoolFallbackCoverage, houseSnOf,
  secondaryPanels, panelMeanSoc, housePoolRoster, panelRoster,
} from './shp2Membership.js';
import {
  ladderFeed, poolCoresMeanNow, watchStandIn, confirmedStandIn, standInSeenNow, readsStandIn, coresPctOf, feedAsOf, coresMeanBeside, poolAtMostPct, LADDER_PANEL_KEPT_MS, STAND_IN_CONFIRM_MS,
  STAND_IN_HOLD_MS,
} from './ladderFeed.js';
import type { LadderFeed, LadderStandIn, StandInWatch } from './ladderFeed.js';
import type { DeviceSnapshot, FleetSnapshot } from './snapshot.js';

/** A pool's grid verdict as the ladders read it (gridState GridBackstop). v1.186.3 — importLive: wording only.
 *  v1.221.0 — knownGone: "not backstopping" rests on a grid known to be gone; presenceUnknown: on nothing heard of it
 *  (gridState.ts; socGridDispatch.ts gridWord). */
export type PoolGrid = { backstopping: boolean; importLive?: boolean; knownGone?: boolean; presenceUnknown?: boolean; oldWord?: boolean };

/** The slice of SnapshotStore the ladders use. */
export interface SocLadderStore {
  on(event: 'change' | 'hydrated', listener: (snap: FleetSnapshot) => void): unknown;
  off(event: 'change' | 'hydrated', listener: (snap: FleetSnapshot) => void): unknown;
  get(): FleetSnapshot;
  readonly firstPollSettledAt: number;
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
  /** One pool's grid verdict (gridState livePoolGridBackstop). v1.221.0 — `coresPct`: the pool's percent where the ladder
   *  is fed its Cores in place of a figure the panel only keeps (coresPctOf), for the verdict's reserve floor; else null.
   *  `atMostPct`: where the pool stands now at the most (poolAtMostPct), for its `knownGone`; null where that is not known. */
  poolGrid: (devices: Record<string, DeviceSnapshot>, panelSn: string | undefined, coresPct: number | null, atMostPct: number | null) => PoolGrid;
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
  /** v1.221.0 — what the ladder of the pool behind panel `sn` was fed on its last tick, as of now (ladderFeed.ts
   *  feedAsOf), for the alert that says what the ladder reads. Null: that ladder has not been fed in this process. */
  feedOf(sn: string): LadderFeed | null;
  stop(): void;
}

/**
 * v1.221.0 — WHAT ONE POOL'S LADDER HOLDS BETWEEN TICKS (ladderFeed.ts). `carry` is the engine's box, so the stand-in is
 * saved with the arming state; `restored`: it came from the file and has not been checked against the panel yet;
 * `saved`: what of it the file holds (holdKey); `feed`: the last tick's; `marks`: what is known of its grid-downgrade
 * records, and so what each waits for (socGridDispatch.ts RecordMarks). `poolSn`: the last panel this ladder was fed for:
 * the house ladder follows the house ROLE, which can move to another panel (POST /api/house-panel).
 */
interface PoolHold {
  carry: SocAlarmCarry; restored: boolean; saved: string; feed: LadderFeed | null; feedSn: string | null; poolSn: string | null;
  marks: RecordMarks;
  /** The pool's Cores as read over the last minute and a half (ladderFeed.ts StandInWatch). In memory. */
  watch: StandInWatch | null;
}
/**
 * v1.221.0 — A TICK'S GRID VERDICT FOR ONE POOL, AND THE ONE THE VERSION BEFORE REACHES. They differ only where the ladder is
 * fed the pool's Cores in place of a figure the panel keeps (ladderFeed.ts coresPctOf) and those stand at the reserve floor: there a
 * grid that is only declared no longer counts as carrying the pool. What is announced follows `now`. Whether a critical
 * is still owed when the grid goes follows `before`: that version holds it until its own verdict says so.
 */
export interface GridVerdicts { now: PoolGrid; before: PoolGrid }

/** One rung a reading crossed, with the grid decision for it (socGridDispatch.ts socGridCrossDecision). */
export interface Crossed { t: SocThreshold; priority: AlarmPriority; onGrid: boolean }
/** One tick's reading of a pool: what its ladder is fed, and the watch after this tick. */
interface PoolRead { feed: LadderFeed; watch: StandInWatch | null }
/** v1.221.0 — what the log says beside an announcement that was refused. The battery card and its push are read from the
 *  panel's own figure (alerts.ts): where the ladder reads the Cores they do not say what it says. */
export function toldBesides(feed: LadderFeed | null): string {
  return feed != null && (readsStandIn(feed) || feed.reads === 'cores')
    ? "this is the Cores' reading: the battery card and its push read the panel's own figure"
    : 'push/on-screen unaffected';
}
/** v1.221.0 — the rung a pool stands at by its Cores, where its ladder reads them in place of a figure the panel keeps; null
 *  elsewhere (socGridDispatch.ts spokenCrossing `poolAt`). PURE. */
function poolStoodAt(feed: LadderFeed | null, grid: PoolGrid): Crossed | null {
  return feed != null && readsStandIn(feed) && feed.soc != null ? rungStoodAt(feed.soc, grid.backstopping) : null;
}
/** v1.221.0 — what one reading is announced as, for the log, where that is not its deepest rung at that rung's own
 *  priority (socGridDispatch.ts spokenCrossing); null where it is. The engine's line names the rungs crossed. PURE. */
export function announcedAs(crossed: readonly Crossed[], spoken: Crossed | null): string | null {
  const deepest = crossed[crossed.length - 1];
  if (spoken == null) return `nothing is announced for ${deepest.t.pct}% — no priority this reading crossed is switched on in Alert Settings`;
  if (spoken.t.pct !== deepest.t.pct) return `${deepest.t.pct}% was crossed by the panel's kept figure — announced is ${spoken.t.pct}%, where the pool is by its Cores, with ${spoken.priority} priority`;
  return spoken.priority === deepest.priority ? null
    : `${deepest.t.pct}% is announced with ${spoken.priority} priority, a shallower rung's that this reading crossed too (the ${deepest.t.pct}% rung's own is ${deepest.priority} here)`;
}

/**
 * v1.221.0 — WHAT OF A STAND-IN MUST BE ON FILE: which rungs it is at or below, and the panel and figure it is held beside.
 * The stand-in moves at every tick while the Cores report, and the file is not written at every tick: a restart then
 * reads back a mean up to one rung's width old, which sits on the same side of every rung as the one in memory (the
 * engine saves at each crossing and re-arm besides) and is checked against the same panel and figure. PURE.
 */
export function holdKey(s: LadderStandIn | null): string {
  return s == null ? '' : `${BATTERY_SOC_THRESHOLDS.filter((t) => s.pct <= t.pct).length}|${s.beside}|${s.of}`;
}

/** v1.221.0 — which records there are and which of them are told: what the state file must hold of them. */
const recordsKey = (records: ReadonlyMap<number, AlarmPriority>, marks: RecordMarks): string => `${[...records.keys()].join()}|${[...marks.told].join()}`;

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
  /** v1.221.0 — the verdict the version before reaches on this tick (GridVerdicts). Set before every update, as the other. */
  let socGridBefore: PoolGrid = { backstopping: false };
  // v0.23.0 — thresholds whose audible was grid-downgraded to a low advisory:
  // pct → the TRUE (high/critical) priority. The SoC ladder is one-shot per
  // downward crossing, so if the grid stops backstopping while the pool is still
  // in a downgraded band, the dedicated audible would otherwise NEVER re-fire
  // (fail-silent). We re-escalate it from the tick below.
  const socDowngraded = new Map<number, AlarmPriority>();
  // v1.221.0 — each pool's hold, filled from its ladder's state file when the engine is created.
  const newHold = (): PoolHold => ({ carry: { standIn: null }, restored: false, saved: '', feed: null, feedSn: null, poolSn: null, watch: null, marks: newRecordMarks() });
  const holdFromFile = (hold: PoolHold, records: ReadonlyMap<number, AlarmPriority>): PoolHold => {
    hold.restored = hold.carry.standIn != null;
    hold.saved = holdKey(hold.carry.standIn);
    for (const pct of records.keys()) hold.marks.kept.add(pct);
    return hold;
  };
  const houseHold = newHold();
  /** v1.221.0 — the rungs one reading crossed, as the engine hands them over (shallowest first; the primary last). */
  const houseCrossed: Crossed[] = [];
  /** v1.221.0 — what is being fed (ladderFeed.ts). Set before every update, as socGridForTick. */
  let houseFed: LadderFeed | null = null;
  /** v1.221.0 — the words the reading being fed was announced in as it crossed a rung; null with none. A kept record is
   *  spoken for the rung the pool is at (reEscalateGridDrop), and that reading may have just said it: a pool at 9 % before
   *  a restart, read at 5 % with the grid gone after it, had "at 8 percent" asked of the broadcast twice in one tick. */
  let houseSaid: string | null = null;
  const batterySocAlarm = createBatterySocAlarm({
    statePath: deps.houseStatePath,
    downgraded: socDowngraded, // v1.221.0 — kept in the ladder's state file: a restart no longer forgets a critical owed
    told: houseHold.marks.told,
    carry: houseHold.carry, // v1.221.0 — and the pool's stand-in (ladderFeed.ts)
    onCross: (t, isPrimary, own) => {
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
      noteCrossing(t, own, onGrid, gridWord(socGridBefore), socDowngraded, houseHold.marks); // v1.221.0 — and what the version before records
      // v0.75.0 — only the most-severe band of a same-tick multi-band crossing
      // announces, so a reconnect-at-low-SoC (or fast discharge) produces ONE audible
      // alarm rather than laddering 50/40/30/20. The on-screen alert (activeSocBand)
      // shows the current band independently, and the per-band socDowngraded record
      // above is unaffected, so nothing is suppressed — only the audio is de-duped.
      // v1.221.0 — the line names the deepest band crossed, at the priority of the deepest one whose announcement is
      // switched on in Alert Settings, or of the highest one where the reading is the pool's stand-in
      // (socGridDispatch.ts spokenCrossing): not the deepest band's or nothing.
      houseCrossed.push({ t, priority, onGrid });
      if (!isPrimary) return;
      const crossed = houseCrossed.splice(0);
      const spoken = spokenCrossing(crossed, isPriorityEnabled, poolStoodAt(houseFed, socGridForTick));
      const as = announcedAs(crossed, spoken);
      if (as) log(`soc-alarm: ${as}`);
      if (spoken == null) return;
      const message = spoken.onGrid
        ? socAlarmAdvisory(spoken.t.pct, undefined, socGridForTick.importLive) // v1.186.3 — wording by measured import
        : socAlarmMessage(spoken.t);
      const messageEs = spoken.onGrid ? socAlarmAdvisoryEs(spoken.t.pct, undefined, socGridForTick.importLive) : socAlarmMessageEs(spoken.t); // v0.62.0 — Spanish second pass
      houseSaid = message;
      // v1.78.0 — surface the disposition: the 08-12 21:11 SoC-ladder suppression
      // (deepest rung of the day) left NO log line and cost two audits a false
      // timezone theory. Suppressions are config-correct; they must still be seen.
      const besides = toldBesides(houseFed);
      void announce(spoken.priority, message, messageEs).then(
        (a) => { if (!a.ok) log(`soc-alarm: audible suppressed (${a.error ?? 'unknown'}) — ${besides}`); },
        () => { /* announce() reports via its own path; never let a rejection escape a fire-and-forget */ },
      );
    },
    log,
  });

  holdFromFile(houseHold, socDowngraded);
  /** v1.221.0 — one tick of the feed rule for one pool (ladderFeed.ts), read against what its ladder holds. PURE of state. */
  const readPool = (
    hold: PoolHold, panel: DeviceSnapshot | undefined, devices: Record<string, DeviceSnapshot>,
    fallback: () => number | null, roster: () => string[],
  ): PoolRead => {
    const t = now();
    // The Cores are watched on every tick, the panel reporting or not: when its figure is first only kept, the
    // minute and a half a stand-in must have stood is already behind it.
    const watch = watchStandIn(hold.watch, poolCoresMeanNow(devices, roster(), t, panel), t);
    return { watch, feed: ladderFeed(panel, fallback, () => confirmedStandIn(watch, t), hold.carry.standIn, t, hold.restored, () => standInSeenNow(watch, t)) };
  };
  /** v1.221.0 — take a tick's feed as the pool's state, and put the file right where what is held changed (holdKey).
   *  Before the engine is fed: a start that follows finds the stand-in beside the arming state it belongs to. */
  const holdFeed = (hold: PoolHold, sn: string | null, { feed, watch }: PoolRead, save: () => void): void => {
    hold.watch = watch;
    hold.carry.standIn = feed.standIn;
    hold.restored = feed.restored;
    hold.feed = feed;
    hold.feedSn = sn;
    if (sn != null) hold.poolSn = sn;
    const key = holdKey(feed.standIn);
    if (key !== hold.saved) {
      hold.saved = key;
      save();
    }
  };
  /** v1.221.0 — both verdicts of a tick for one pool (GridVerdicts): one, asked once, where the Cores are not read. */
  const gridVerdicts = (devices: Record<string, DeviceSnapshot>, sn: string | undefined, feed: LadderFeed): GridVerdicts => {
    const coresPct = coresPctOf(feed);
    const atMostPct = poolAtMostPct(feed, now());
    const before = deps.poolGrid(devices, sn, null, atMostPct);
    return { before, now: coresPct == null ? before : deps.poolGrid(devices, sn, coresPct, atMostPct) };
  };
  /** v1.221.0 — what the pass over the criticals still owed is told of the pool besides the figure its ladder is fed. */
  const ofPool = (feed: LadderFeed | null): { own: number | null; older: number | null; mean: number | null } => ({ own: feed?.kept ?? null, older: feed?.olderPct ?? null, mean: coresMeanBeside(feed) });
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
  const reEscalateHouse = (soc: number | null, grid: PoolGrid): void => {
    const onRecord = recordsKey(socDowngraded, houseHold.marks);
    const besides = toldBesides(houseFed);
    const by = { marks: houseHold.marks, now: gridWord(grid), before: gridWord(socGridBefore), ...ofPool(houseFed) };
    for (const { pct, priority } of reEscalateGridDrop(socDowngraded, soc, grid.backstopping, isPriorityEnabled, batterySocAlarm.armed(), by)) {
      const message = socAlarmMessage({ pct, priority });
      if (message === houseSaid) continue; // v1.221.0 — this reading has just been announced in these words
      void announce(priority, message, socAlarmMessageEs({ pct, priority })).then(
        (a) => { if (!a.ok) log(`soc-alarm: grid-drop re-escalation audible suppressed (${a.error ?? 'unknown'}) — ${besides}`); },
        () => { /* see soc-alarm note above */ },
      );
    }
    // v1.221.0 — the pass removes records (spoken, or the rung re-armed) or marks one as told: put the file right at once,
    // so a record already spoken is not read back at the next start and spoken a second time.
    if (recordsKey(socDowngraded, houseHold.marks) !== onRecord) batterySocAlarm.save();
  };

  // v1.185.0 — one SoC ladder per SECONDARY panel, created on first sight: its own persisted arming
  // state (battery-soc-alarm-<serial>.json), its own grid-downgrade record, and words that name
  // its pool. The rules are the house ladder's above, read against the same tick's grid.
  const panelStatePathFor = deps.panelStatePathFor ?? socAlarmStatePathFor;
  type PanelLadder = {
    hold: PoolHold;
    read: (panel: DeviceSnapshot, devices: Record<string, DeviceSnapshot>) => PoolRead;
    update: (read: PoolRead, name: string, grid: GridVerdicts) => void;
  };
  const panelLadders = new Map<string, PanelLadder>();
  function panelSocLadder(sn: string): PanelLadder {
    const have = panelLadders.get(sn);
    if (have) return have;
    const downgraded = new Map<number, AlarmPriority>();
    const hold = newHold();
    const poolCrossed: Crossed[] = [];
    let fed: LadderFeed | null = null; // v1.221.0 — as houseFed
    let said: string | null = null; // v1.221.0 — as houseSaid
    let name = sn;
    // v1.185.0 (review) — THIS pool's grid verdict (livePoolGridBackstop), set before each update.
    let poolGrid: PoolGrid = { backstopping: false };
    let poolGridBefore: PoolGrid = { backstopping: false }; // v1.221.0 — as socGridBefore
    const say = (priority: AlarmPriority, en: string, es: string, what: string) => {
      const besides = toldBesides(fed);
      void announce(priority, en, es).then(
        (a) => { if (!a.ok) log(`soc-alarm [${name}]: ${what} audible suppressed (${a.error ?? 'unknown'}) — ${besides}`); },
        () => { /* see soc-alarm note above */ },
      );
    };
    const alarm = createBatterySocAlarm({
      statePath: panelStatePathFor(sn),
      downgraded, // v1.221.0 — as the house ladder's
      told: hold.marks.told,
      carry: hold.carry, // v1.221.0 — as the house ladder's
      onCross: (t, isPrimary, own) => {
        const { priority, onGrid } = socGridCrossDecision(t, poolGrid.backstopping);
        noteCrossing(t, own, onGrid, gridWord(poolGridBefore), downgraded, hold.marks); // v1.221.0 — as the house ladder's
        poolCrossed.push({ t, priority, onGrid }); // v1.221.0 — as the house ladder's
        if (!isPrimary) return;
        const crossed = poolCrossed.splice(0);
        const spoken = spokenCrossing(crossed, isPriorityEnabled, poolStoodAt(fed, poolGrid));
        const as = announcedAs(crossed, spoken); // v1.221.0 — as the house ladder's
        if (as) log(`soc-alarm [${name}]: ${as}`);
        if (spoken == null) return;
        said = spoken.onGrid ? socAlarmAdvisory(spoken.t.pct, name, poolGrid.importLive) : socAlarmMessage(spoken.t, name); // v1.186.3
        say(
          spoken.priority,
          said,
          spoken.onGrid ? socAlarmAdvisoryEs(spoken.t.pct, name, poolGrid.importLive) : socAlarmMessageEs(spoken.t, name),
          'crossing',
        );
      },
      log: (m) => log(`${m} [${name}]`),
    });
    holdFromFile(hold, downgraded);
    const ladder: PanelLadder = {
      hold,
      // v1.221.0 — as the house pool's: its own figure, its own Cores' fallback, its own roster.
      read: (panel, devices) => readPool(hold, panel, devices, () => panelMeanSoc(devices, panel), () => panelRoster(panel)),
      update: (read: PoolRead, n: string, grid: GridVerdicts) => {
        const soc = read.feed.soc;
        name = n;
        poolGrid = grid.now;
        poolGridBefore = grid.before;
        holdFeed(hold, sn, read, () => alarm.save());
        fed = read.feed;
        said = null;
        alarm.update(soc, undefined, readsStandIn(fed) ? fed.kept : null, fed.borneOut); // v1.221.0 — as the house ladder's
        const onRecord = recordsKey(downgraded, hold.marks);
        const by = { marks: hold.marks, now: gridWord(poolGrid), before: gridWord(poolGridBefore), ...ofPool(fed) };
        for (const { pct, priority } of reEscalateGridDrop(downgraded, soc, poolGrid.backstopping, isPriorityEnabled, alarm.armed(), by)) {
          const message = socAlarmMessage({ pct, priority }, name);
          if (message === said) continue; // v1.221.0 — as the house ladder's
          say(priority, message, socAlarmMessageEs({ pct, priority }, name), 'grid-drop re-escalation');
        }
        if (recordsKey(downgraded, hold.marks) !== onRecord) alarm.save(); // v1.221.0 — as the house ladder's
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

  // v1.221.0 — a log line where what a pool's ladder reads BESIDE a kept figure changes (ladderFeed.ts): the stand-in
  // below it, the kept figure again, the fallback of a panel that shows none, and at the end the panel's own figure. It
  // begins with a stand-in (a plant with no Core reporting logs none of this) and ends with the panel's figure, so its
  // last word is never of a state that is over. A stand-in read now and one held between readings are ONE state here (a
  // Core's stream that comes and goes would write a line a minute); a held one gets one line when it is
  // LADDER_PANEL_KEPT_MS old, and one when the Cores are read again after it. Each line says what the ladder reads and no
  // more than the rule itself knows of why: a silent Core, one the cloud lists offline and one whose copy is frozen all
  // end a run of complete readings, and "not heard" was written of Cores heard twenty seconds before.
  const readsNoted = new Map<string, { said: 'below' | LadderFeed['reads']; oldNoted: boolean }>();
  const noteReads = (sn: string, name: string, feed: LadderFeed): void => {
    const was = readsNoted.get(sn);
    const below = readsStandIn(feed);
    if (was == null && !below) return;
    const pct = (v: number | null | undefined): string => (v == null ? 'none' : `${v.toFixed(1)}%`);
    const say = (what: string): void => log(`soc-ladder: ${name}: ${what}`);
    const kept = `the panel's last figure (${pct(feed.kept)})`;
    if (below) {
      const mean = pct(feed.standIn?.pct);
      const reading = feed.reads === 'cores-below';
      const heldMs = reading || feed.standIn == null ? 0 : Math.max(0, now() - feed.standIn.atMs);
      const heldMin = Math.round(heldMs / 60_000);
      const old = heldMs >= LADDER_PANEL_KEPT_MS;
      const opens = was?.said !== 'below';
      if (opens) {
        say(`its pool figure (${pct(feed.kept)}) was read ${Math.round(LADDER_PANEL_KEPT_MS / 60_000)} min ago or longer, or before the add-on started, or before the older bodies the cloud serves — its SoC `
          + `ladder ${reading ? `reads the mean of its Cores (${mean})` : `holds the mean of its Cores read ${heldMin} min ago (${mean})`}, which is lower`);
      } else if (old && !was.oldNoted) {
        say(`no newer mean of its Cores has stood for ${Math.round(STAND_IN_CONFIRM_MS / 1000)} s — its SoC ladder still holds the one read ${heldMin} min ago (${mean}), below ${kept}`);
      } else if (reading && was.oldNoted) {
        say(`its SoC ladder reads the mean of its Cores again (${mean}), below ${kept}`);
      }
      readsNoted.set(sn, { said: 'below', oldNoted: !reading && (opens || old || was.oldNoted) });
      return;
    }
    if (was!.said === feed.reads) return;
    if (feed.reads === 'panel') {
      say(`its SoC ladder reads the panel's own figure alone again (${pct(feed.kept)})`);
      readsNoted.delete(sn);
      return;
    }
    if (feed.reads === 'kept') {
      say(feed.standIn != null
        ? `the mean of its Cores (${pct(feed.standIn.pct)}) is not below ${kept} — its SoC ladder reads that figure`
        : `no mean of its Cores from the last ${Math.round(STAND_IN_HOLD_MS / 60_000)} min is held — its SoC ladder reads ${kept}`);
    } else {
      say(`the panel shows no pool figure now — its SoC ladder reads ${feed.reads === 'cores' ? `the mean of its Cores listed online (${pct(feed.soc)})` : 'nothing'}`);
    }
    readsNoted.set(sn, { said: feed.reads, oldNoted: false });
  };

  const tick = (snap: FleetSnapshot): void => {
    if (!deps.enabled) return;
    const shp2 = findShp2(snap.devices);
    const shp2Soc = shp2 && shp2.projection?.kind === 'shp2' ? shp2.projection.backupBatPercent : null;
    // v1.8.0 (review F3) — reserve-chain SHP2-blind failover. The SoC ladder reads
    // ONLY the SHP2 backup-pool %, which is null where the store has no pool figure for the
    // panel (dark since a restart, or a body whose pool figures are missing; a panel that goes
    // cloud-offline KEEPS its last percent in the store: the v1.221.0 note below); the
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
    // v1.221.0 — the house ROLE is another panel's now: what was read of the first pool's Cores is not carried to it (what
    // is HELD of them is of the panel it was read for: ladderFeed.ts LadderStandIn `of`), and the rungs crossed on their
    // word alone are armed again. The engine forgets where it is fed (below): a tick of the first panel can still be
    // waiting for the grid's state here.
    const roleMoved = shp2 != null && houseHold.poolSn != null && houseHold.poolSn !== shp2.sn;
    if (roleMoved) houseHold.watch = null;
    // v1.221.0 — and beside a figure the panel is only KEEPING, the lower of that figure and the mean of the pool's
    // Cores, read where every one of them is heard and held between such readings (ladderFeed.ts): never a swap.
    const houseRead = readPool(
      houseHold, shp2, snap.devices,
      () => housePoolFallbackSoc(snap.devices, deps.lastKnownRoster()),
      () => housePoolRoster(snap.devices, deps.lastKnownRoster()),
    );
    const houseFeed = houseRead.feed;
    const soc = houseFeed.soc;
    // v1.187.22 — nothing below (house ladder, secondary ladders, re-escalation) reads a partial boot map.
    if (!bootGateOpen(snap.devices, shp2Soc, soc)) return;
    // v1.221.0 — only past the gate is the feed taken as the pool's state: a partial boot map drops no stand-in.
    holdFeed(houseHold, shp2?.sn ?? null, houseRead, () => batterySocAlarm.save());
    if (shp2) noteReads(shp2.sn, shp2.deviceName, houseFeed);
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
      const houseSn = houseSnOf(snap.devices);
      ({ now: socGridForTick, before: socGridBefore } = gridVerdicts(snap.devices, houseSn, houseFeed));
      houseFed = houseFeed;
      houseSaid = null;
      if (roleMoved) batterySocAlarm.forgetCores();
      // v1.221.0 — a stand-in goes in with the panel's kept figure it is read beside: the engine's guard does not hold it
      // back, and that figure stays the guard's baseline (batterySocAlarm.ts update).
      batterySocAlarm.update(soc, undefined, readsStandIn(houseFeed) ? houseFeed.kept : null, houseFeed.borneOut); // fires onCross synchronously, reading socGridForTick
      // v1.185.0 — every OTHER panel's pool on its own ladder, against its own panel's grid — including
      // a panel with no projection (dark since a restart): its own Cores, from its persisted roster.
      for (const p of secondaryPanels(snap.devices)) {
        const ladder = panelSocLadder(p.sn);
        const read = ladder.read(p, snap.devices); // v1.221.0 — as the house pool's
        noteReads(p.sn, p.deviceName, read.feed);
        ladder.update(read, p.deviceName, gridVerdicts(snap.devices, p.sn, read.feed));
      }
      reEscalateHouse(soc, socGridForTick);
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
    feedOf: (sn: string) => feedAsOf(houseHold.feedSn === sn ? houseHold.feed : panelLadders.get(sn)?.hold.feed ?? null, now()),
    stop: () => {
      if (boundTimer) clearTimeout(boundTimer);
      boundTimer = null;
      store.off('change', tick);
      store.off('hydrated', onHydrated);
    },
  };
}
