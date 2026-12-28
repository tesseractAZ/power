/**
 * v1.221.0 — THE FIGURE A POOL'S SoC LADDER IS FED.
 *
 * A ladder reads its panel's pool percent, and the store keeps that percent while the panel is listed offline (no quota
 * is asked of it), while its quota fails and while the cloud replays one body. A ladder fed the kept percent sat on it
 * for the whole outage: with the panel dark at 80 % and its Cores falling through 40, 30 and 20 %, no rung sounded.
 *
 * THE RULE. While the panel's figure is only KEPT (no reading of the pool for LADDER_PANEL_KEPT_MS, or, v1.225.0, older bodies of the panel
 * served since: panelPoolFigureKept), the ladder is fed the LOWER of that figure and the pool's STAND-IN: the mean of the pool's Cores, weighed and rounded
 * as the panel does its own percent, read only at a tick where EVERY Core of the panel's roster shows a percent its own
 * stream carried and has not been silent since (coreStreamPercent).
 *   - Never above the panel's figure: the stand-in adds announcements and takes none away. The engine goes on crossing,
 *     at the same reading, every rung that a ladder fed the panel's figure alone crosses, one it crossed on the Cores'
 *     word before included (batterySocAlarm.ts update): what the version before spoke is spoken at the same tick, and
 *     what the Cores read is spoken besides, sooner. What the ladder cannot do is follow the pool back UP during the
 *     outage: a rung at or above the kept figure re-arms only when the panel reports.
 *   - The kept figure is never withdrawn. What the ladder owes on it is still spoken on it: a drop the engine was
 *     refusing as implausible when the outage began, the critical form of a rung spoken as an advisory when the grid
 *     drops. With no Core heard on its own stream, once nothing is held of them (STAND_IN_HOLD_MS), the feed is the
 *     kept figure on every tick, exactly as before.
 *   - EVERY Core. In the add-on's own history (three pool Cores, 27 August to 15 October 2026, 13,939 five-minute
 *     samples) the mean of all three sat within half a point of the panel's percent in 98 % of samples (mean
 *     difference 0.00, standard deviation 0.27), while one Core alone sat up to 5 points away in 98 % and 16 to 20 at
 *     the extremes. A mean of some of them would speak a rung early and, the panel returning two points above it,
 *     speak it again at the next outage. So the mean is complete, or it is not read.
 *   - EACH ONE AS ITS OWN STREAM LAST SENT IT, never as a REST body shows it. The cloud can serve a Core's body
 *     again, or an older one, and such a body cannot be told from a reading: counted, a Core frozen at 9 % spoke a
 *     critical for a pool at 80 %. Nor is "its readings are changing" enough: most stream messages carry no percent,
 *     and one pack-power message after an hour of silence made an hour-old 9 % count for a pool at 30 %. A Core's
 *     percent counts while its stream has not been silent for SHP2_READBACK_STALE_MS since it carried that percent
 *     (a percent that changed would have been sent), and while the Core's projection, which REST bodies also write,
 *     shows the same percent within a point; and only a percent that something bore out is one (coreStream.ts). Over
 *     that history, and taking the stream to carry the percent only when it changes, all three Cores counted in 96.5 %
 *     of the minutes in which the pool was falling.
 *   - WEIGHED AND ROUNDED AS THE PANEL'S. The panel's percent is its pool's remaining energy over its full capacity,
 *     to the nearest whole percent (read live on 2026-12-25: 29,184 of 92,160 Wh shown as 32 %, three slots of
 *     30,720 Wh reading 33, 30 and 32 %). So each Core counts by the full capacity the panel's own body gives its
 *     slot, and the stand-in is that mean to the nearest whole percent. Left in thirds, a mean of 40.33 % is not yet
 *     "at 40" where the panel already shows 40: replayed over the same history, the unrounded figure spoke a rung a
 *     median 3 minutes after a panel that had never failed, and 16 minutes after it in one case of twenty; rounded,
 *     1 minute and under 2.
 *   - OF THE SAME POOL. A panel can list a Core as connected and not count it: on 14 November 2026 a panel's pool
 *     capacity fell from 92,160 to 61,440 Wh for 44 hours, with three slots of 30,720 Wh listed connected and no error
 *     code, and its percent became the mean of two (poolOut.ts). Averaged in, the third Core at 10 % beside two at
 *     70 % spoke the 50 % rung. So the Cores are read only where the panel's last body gives every one of them a
 *     capacity and those add up to the capacity of the pool its percent is of, within POOL_OUT_CAP_TOLERANCE_WH. Where
 *     they do not, or a slot shows no capacity (nothing then says how that Core counts, or whether it does), the ladder
 *     reads the kept figure alone, as before this version.
 *   - STOOD FOR NINETY SECONDS. One wrong reading among true ones must not speak a rung. The stand-in is therefore
 *     the HIGHEST value the complete mean has had at any moment of the last STAND_IN_CONFIRM_MS, and only once the
 *     Cores have been read complete for that long without a break (StandInWatch): a low figure drives the ladder
 *     only after it has stood through a full poll of the cloud, beside each Core's next REST body. "At any moment":
 *     the reading in force when the ninety seconds began counts until a newer one replaced it, so a ladder that
 *     was not ticked for two minutes (the cloud unreachable) does not take the first reading after them as one
 *     that has stood.
 *   - HELD between complete readings. With a Core briefly not heard, the ladder keeps the last stand-in it read
 *     (LadderStandIn) instead of going back up to the panel's older figure: going back re-armed the rungs between the
 *     two, and the same rung was spoken again when the Cores were next read. A held stand-in is never OLDER than the
 *     figure it stands in for: it was read while the panel's figure was already a kept one, and one read
 *     before the body that brought the figure now shown is dropped (ladderFeed). It is kept in the ladder's state file,
 *     so a restart inside the outage neither forgets it nor repeats a rung.
 *   - FOR THIRTY MINUTES, AND BESIDE ITS OWN PANEL. A mean that is no longer read says less every minute: the pool may
 *     have recharged. With one Core dark since the first night a stand-in of 9 % was held through a day at 70 %, and a
 *     critical was spoken for it when the grid dropped; read back from the state file it was used at any age. So it is
 *     held for STAND_IN_HOLD_MS after a mean of theirs last stood its ninety seconds (or was read above it), and then
 *     the ladder reads the kept figure as before this version (a rung crossed after that is announced again when the
 *     Cores are next read under it). And
 *     it is held beside the figure of the panel whose Cores it is the mean of, never another's: the house ladder
 *     follows the ROLE, and with the role moved to a second panel (POST /api/house-panel) the 9 % of the first pool
 *     was fed beside the 60 % of the other.
 *   - DOWN ONLY ONCE IT HAS STOOD, UP AT ONCE. The ninety seconds guard the direction in which a rung is spoken. A
 *     held stand-in follows a complete reading of the Cores that stands ABOVE it on the very tick it is read: the
 *     fed figure is still never above the panel's, so nothing the earlier version spoke is lost, and a ladder held
 *     under a pool that has recharged would go on answering for rungs the pool has left. Where the Cores were read
 *     complete for only part of each minute (a pool moving two points a minute: each REST body stood two points
 *     from the stream for some seconds, so no reading ever stood ninety), a stand-in of 1 % was held for twenty
 *     minutes while the pool recharged to 38 %, and a critical was spoken for it when the grid dropped.
 * With the panel showing NO pool figure the feed is the fallback of before (the mean of its Cores listed online),
 * unchanged. What is held waits through such ticks for the figure it stands beside, unless the fallback mean says
 * the pool has risen above it (ladderFeed).
 *
 * One rule, read by the ladders (socLadders.ts tick) and shown to the alert that says what the ladder reads (alerts.ts,
 * "Reserve alarm blind"), so the two cannot differ.
 */
import type { DeviceSnapshot } from './snapshot.js';
import type { Shp2Projection } from './ecoflow/project.js';
import { SHP2_READBACK_STALE_MS, panelRoster, shp2Panels } from './shp2Membership.js';
import { REARM_MARGIN_PCT } from './batterySocAlarm.js';
import { POOL_OUT_CAP_TOLERANCE_WH } from './poolOut.js';
import { CORE_PERCENT_AGREE_PCT } from './coreStream.js';
export { CORE_PERCENT_AGREE_PCT };

/**
 * HOW LONG A COMPLETE MEAN MUST HAVE STOOD BEFORE IT IS THE POOL'S STAND-IN. Ninety seconds: longer than one poll of
 * the cloud (sixty seconds), so each Core's percent has also stood beside its next REST body (coreStreamPercent: the
 * two must agree).
 */
export const STAND_IN_CONFIRM_MS = 90 * 1000;

/**
 * HOW LONG A PANEL'S POOL FIGURE IS READ ALONE AFTER THE BODY THAT BROUGHT IT. Ten minutes: a few missed or replayed
 * polls change nothing, it is inside the fifteen minutes after which "Reserve alarm blind" first says what the ladder
 * reads (alerts.ts RESERVE_BLIND_AFTER_MS), and it is longer than the silence after which a Core's stream no longer
 * counts (SHP2_READBACK_STALE_MS, five minutes), so a stand-in read beside a kept figure rests on stream messages heard
 * after the panel's figure was read. Not so while the cloud serves older bodies (v1.225.0, panelPoolFigureKept): there the Cores are
 * read beside a figure of a minute ago, and a Core that fell silent just before it may stand at a percent of up to five minutes before,
 * two points of the pool at the fastest.
 */
export const LADDER_PANEL_KEPT_MS = 10 * 60 * 1000;

/**
 * HOW LONG A STAND-IN IS HELD AFTER IT WAS LAST READ: after a tick that read a mean of the Cores which had stood
 * STAND_IN_CONFIRM_MS, or one above it. Thirty minutes. In the add-on's history (27 August
 * to 15 October 2026) the pool never rose more than 12 points within thirty minutes (20 within sixty), so what is held
 * says no worse than that of the pool; and the stretches in which the Cores were not all read were either minutes long
 * or hours long (59 of them; 5 between fifteen minutes and an hour), so a longer hold would bridge next to nothing more.
 */
export const STAND_IN_HOLD_MS = 30 * 60 * 1000;

/**
 * A CORE'S PERCENT AS ITS OWN STREAM LAST SENT IT, where that is a reading of now; else null. It is one while:
 *   - the Core is listed online and projected with a percent;
 *   - its stream carried its unit percent in the present unbroken run of messages, and something bore that percent out
 *     (coreStream.ts DeviceStream `soc`: a silence of more than SHP2_READBACK_STALE_MS begins a new run, without a
 *     percent until a message carries one);
 *   - that run is not silent now: its newest message is no older than SHP2_READBACK_STALE_MS, and neither it nor the
 *     percent is stamped in the future (a host clock set back must not make a silent Core read as heard);
 *   - no later message carried a percent that nothing has borne out (`odd`), unless a REST body with new content has
 *     shown this one since (coreStream.ts);
 *   - the percent its projection shows is within CORE_PERCENT_AGREE_PCT of it.
 * A REST body alone never makes one (see the module note). PURE.
 */
export function coreStreamPercent(
  d: Pick<DeviceSnapshot, 'online' | 'projection' | 'stream'> | undefined | null,
  nowMs: number,
): number | null {
  if (!d || !d.online || d.projection?.kind !== 'dpu') return null;
  const read = d.stream?.soc;
  if (d.stream == null || read == null || !Number.isFinite(read.pct)) return null;
  if (d.stream.lastAtMs > nowMs || read.atMs > nowMs) return null;
  if (nowMs - d.stream.lastAtMs > SHP2_READBACK_STALE_MS) return null;
  if (d.stream.odd != null && !d.stream.odd.denied) return null;
  const shown = d.projection.soc;
  if (shown == null || !Number.isFinite(shown) || Math.abs(shown - read.pct) > CORE_PERCENT_AGREE_PCT) return null;
  return read.pct;
}

type PanelRead = Pick<DeviceSnapshot, 'poolRead' | 'projection' | 'olderBodyPct' | 'shownBodySinceMs'> & { sn?: string; online?: boolean; lastQuotaAtMs?: number };

/**
 * WHEN THE POOL PERCENT A PANEL SHOWS WAS LAST READ IN THIS PROCESS: the store's own stamp for it (DeviceSnapshot
 * poolRead: a body that was not a repeat and whose own pool figure the store took), and only while the percent shown
 * is the one that body carried. A replayed body, an old one served again after others (it keeps the time it first
 * arrived), a failed quota and the online flag do not move it; nor does a new
 * body over which the store shows the percent it HOLDS (the first true body after a long replay, when the pool has
 * moved more than the store's plausibility guard allows: read as new, that held percent re-armed every rung the Cores
 * had brought and each was spoken a second time); nor a frozen body served again after one new one (its percent is
 * not the one stamped). Undefined: this process has seen no such body, so the figure is of before the restart. PURE.
 */
export function panelPoolFigureAtMs(p: PanelRead): number | undefined {
  const own = p.projection?.kind === 'shp2' ? (p.projection as Shp2Projection).backupBatPercent : null;
  const read = p.poolRead;
  if (own == null || read == null || read.pct !== own) return undefined;
  return typeof read.atMs === 'number' && Number.isFinite(read.atMs) && read.atMs > 0 ? read.atMs : undefined;
}

/**
 * IS THIS PANEL'S POOL FIGURE ONLY KEPT (no reading of the pool for LADDER_PANEL_KEPT_MS)? A figure with no arrival in
 * this process is kept: it is at least as old as the process. A host clock set back reads as "not kept": the figure is
 * then read alone, as before this version.
 *
 * v1.225.0 — AND WHILE THE CLOUD SERVES OLDER BODIES (shownBodySinceMs), however young it is: the store keeps it on show over them. Until
 * then the older one was shown, with its own age, and the Cores were read from the first of them on; by the age of the newest the ladder
 * would have waited ten minutes, and a critical that was due in the second was said in the ninth. PURE.
 */
export function panelPoolFigureKept(p: PanelRead, nowMs: number): boolean {
  if (p.shownBodySinceMs != null) return true;
  const atMs = panelPoolFigureAtMs(p);
  return atMs == null || nowMs - atMs >= LADDER_PANEL_KEPT_MS;
}

/**
 * A POOL'S CORES, READ NOW: the mean of the Cores of `roster`, and only where EVERY one of them shows a percent that is
 * a reading of now (coreStreamPercent). Null with no roster known, or with any one of them missing, silent or not so
 * read: a mean of some is not read (see the module note). Null also where a Core of the roster is one of ANOTHER panel's
 * (`panel` is this pool's; the other's: coresOfOther): the roster of a panel that is not reporting is as old as its last
 * body, and a Core moved to the other panel since then is no longer this pool's.
 *
 * Each Core counts by the full capacity the panel's own body gives its slot (Shp2EnergySource.fullCap), as the panel's
 * own percent weighs it. Null where that body gives a Core of the roster no capacity, or where those capacities are
 * not together the capacity of the panel's pool (backupFullCapWh): the panel's percent is then of another set of Cores
 * than its roster (see the module note). PURE.
 */
export function poolCoresMeanNow(
  devices: Record<string, DeviceSnapshot>,
  roster: readonly string[],
  nowMs: number,
  panel?: Pick<DeviceSnapshot, 'sn' | 'projection'> | null,
): number | null {
  if (roster.length === 0) return null;
  for (const other of shp2Panels(devices).sns) {
    if (other !== panel?.sn && coresOfOther(devices[other]).some((sn) => roster.includes(sn))) return null;
  }
  const own = panel?.projection?.kind === 'shp2' ? (panel.projection as Shp2Projection) : null;
  const capacity = new Map<string, number>();
  for (const src of own?.sources ?? []) {
    if (src.sn && typeof src.fullCap === 'number' && Number.isFinite(src.fullCap) && src.fullCap > 0) capacity.set(src.sn, src.fullCap);
  }
  let sum = 0;
  let rosterWh = 0;
  for (const sn of roster) {
    const wh = capacity.get(sn);
    const pct = coreStreamPercent(devices[sn], nowMs);
    if (wh == null || pct == null) return null;
    sum += pct * wh;
    rosterWh += wh;
  }
  const poolWh = own?.backupFullCapWh;
  if (poolWh == null || !(Math.abs(poolWh - rosterWh) <= POOL_OUT_CAP_TOLERANCE_WH)) return null;
  return sum / rosterWh;
}

/** THE CORES ANOTHER PANEL COUNTS AS ITS OWN: those it lists now, else those it last did (shp2Membership.ts panelRoster),
 *  and NONE where its last body says that its slots are empty. A Core moved from that panel to this one leaves the
 *  other with a remembered roster that names it for good: read there, it kept this pool's Cores from ever being read,
 *  while the other panel reported every minute that it has no Core. That body is newer than the roster it contradicts,
 *  so it counts while that panel is dark too, however old it is (both panels dark at once: one cloud). A copy the cloud
 *  serves again (contentStaleSinceMs) can be the older of the two, and does not. PURE. */
function coresOfOther(p: DeviceSnapshot): string[] {
  const slots = p.projection?.kind === 'shp2' ? (p.projection as Shp2Projection).sources ?? [] : [];
  const says = slots.some((s) => s.disconnectReported) && slots.every((s) => !s.isConnected && (s.disconnectReported || s.sn == null));
  return says && p.contentStaleSinceMs == null ? [] : panelRoster(p);
}

/**
 * THE COMPLETE MEAN OVER THE LAST STAND_IN_CONFIRM_MS, for one pool (in memory: a restart begins a new run).
 *   sinceMs   when the present unbroken run of complete readings began;
 *   lastAtMs  the tick of the newest complete reading;
 *   steps     the mean as a step function of time, oldest first: each value from its own time until the next one's,
 *             the last until now. The first is the one that was in force when the window began (or the run's first).
 * A step is added only where the mean changes, so the list is as long as the mean's changes in ninety seconds.
 */
export interface StandInWatch { sinceMs: number; lastAtMs: number; steps: Array<{ atMs: number; pct: number }> }

/** One tick of the watch: `mean` is poolCoresMeanNow. A tick with no complete mean ends the run. PURE. */
export function watchStandIn(watch: StandInWatch | null, mean: number | null, nowMs: number): StandInWatch | null {
  if (mean == null) return null;
  // A host clock set back: what was seen "later" than now proves nothing. A new run.
  const run = watch != null && watch.lastAtMs <= nowMs && watch.sinceMs <= nowMs ? watch : null;
  // The steps of the window, from the one in force when it began: the newest at or before its start. That one
  // stood until the next step, however long ago it was read: dropped for its age, a ladder not ticked for longer
  // than the window (the cloud unreachable for two minutes) took the first reading after the gap as the only one
  // of the window, and so as one that had stood.
  const startMs = nowMs - STAND_IN_CONFIRM_MS;
  const prior = run?.steps ?? [];
  let from = 0;
  for (let i = 0; i < prior.length; i++) if (prior[i].atMs <= startMs) from = i;
  const steps = prior.slice(from);
  if (steps.length === 0 || steps[steps.length - 1].pct !== mean) steps.push({ atMs: nowMs, pct: mean });
  return { sinceMs: run?.sinceMs ?? nowMs, lastAtMs: nowMs, steps };
}

/** A MEAN OF THE CORES ON THE PANEL'S OWN SCALE: to the nearest whole percent, as the panel shows its own (a half goes
 *  down: the side on which a rung is spoken, not withheld). An empty pool is 0, not the −0 the rounding gives. PURE. */
export function standInPercent(mean: number): number {
  return Math.ceil(mean - 0.5) + 0;
}

/** THE POOL'S STAND-IN, where the Cores have been read complete for STAND_IN_CONFIRM_MS: the highest value their mean
 *  had at any moment of that window (standInPercent). Null before that. `watch` is this tick's (watchStandIn). PURE. */
export function confirmedStandIn(watch: StandInWatch | null, nowMs: number): number | null {
  if (watch == null || watch.steps.length === 0 || nowMs - watch.sinceMs < STAND_IN_CONFIRM_MS) return null;
  return standInPercent(Math.max(...watch.steps.map((s) => s.pct)));
}

/** THE CORES AS READ COMPLETE ON THIS VERY TICK (standInPercent), confirmed or not; null where this tick read no
 *  complete mean. It can only RAISE a stand-in that is held (ladderFeed): never lower one, never make one. PURE. */
export function standInSeenNow(watch: StandInWatch | null, nowMs: number): number | null {
  const last = watch?.steps[watch.steps.length - 1];
  return watch != null && last != null && watch.lastAtMs === nowMs ? standInPercent(last.pct) : null;
}

/** What a ladder holds of its pool's Cores beside a figure its panel is only keeping. Plain data: it is saved in the
 *  ladder's state file (batterySocAlarm.ts `carry`). */
export interface LadderStandIn {
  /** The pool's stand-in (confirmedStandIn) as last read. */
  pct: number;
  /** When that was (host clock, ms). */
  atMs: number;
  /** The panel's kept figure it was last held beside: what a restart checks it against (ladderFeed `restored`). */
  beside: number;
  /** The serial of the panel whose Cores it is the mean of. It stands beside no other panel's figure. */
  of: string;
}

/**
 * What one pool's SoC ladder is fed on a tick, and why.
 *   panel        the panel's own figure, read within LADDER_PANEL_KEPT_MS and with no older body served since;
 *   kept         the panel's kept figure: no stand-in is held, or it is not below that figure;
 *   cores-below  the pool's Cores as read on THIS tick (the stand-in, or a complete reading above the one held), BELOW
 *                the panel's kept figure;
 *   held-below   the stand-in of an EARLIER tick (this tick read none, or none above it), BELOW the panel's kept figure;
 *   cores        the panel shows no pool figure: the mean of its Cores listed online (the fallback of before);
 *   nothing      no pool figure and no Core listed online.
 */
export interface LadderFeed {
  soc: number | null;
  reads: 'panel' | 'kept' | 'cores-below' | 'held-below' | 'cores' | 'nothing';
  /** The panel's own figure where it shows one. */
  kept: number | null;
  /** When the panel's figure arrived, where it is the one read (`reads: 'panel'`); absent otherwise. */
  readAtMs?: number;
  /** v1.225.0 — that figure is borne out by three different bodies since the pool was last read (DeviceSnapshot.poolRead):
   *  the engine's guard does not refuse a far fall to it. Absent otherwise. */
  borneOut?: true;
  /** v1.225.0 — the percent of an OLDER body of the panel's that the cloud serves now (DeviceSnapshot.olderBodyPct), where that is
   *  higher than `kept`. The store shows the newer figure all the same; the version before is fed this one, and says no critical that is
   *  owed under it (socGridDispatch.ts reEscalateGridDrop `older`). Absent otherwise, and once the panel is listed offline or has given no
   *  answer for SHP2_READBACK_STALE_MS: nothing is served then, and what it owes is said as in any other silence. */
  olderPct?: number;
  /** The stand-in to hold for the next tick (null: none). */
  standIn: LadderStandIn | null;
  /** `standIn` came from the state file and the panel has shown no figure to check it against yet. */
  restored: boolean;
}

/** Is this reading the pool's STAND-IN, read now or held, and not a figure of the panel's? PURE. */
export function readsStandIn(feed: LadderFeed): boolean {
  return feed.reads === 'cores-below' || feed.reads === 'held-below';
}
/** The pool's percent as its CORES give it, where the ladder is fed them in place of a figure the panel only KEEPS (the
 *  stand-in); null everywhere else. The grid verdict judges the reserve floor by it (gridState.ts livePoolGridBackstop),
 *  for the ladder and for the alert that says what the ladder reads: the kept figure may stand far above the pool. Beside
 *  a panel that shows NO figure the ladder reads the mean of the Cores listed online, as before, and the verdict is as
 *  before too. The body that lacks the figure is a new one, with its own word on the grid; and a critical said there
 *  because the Cores stand at the floor is used up by the time the grid really goes, when the version before says it.
 *  PURE. */
export function coresPctOf(feed: LadderFeed | null | undefined): number | null {
  return feed != null && readsStandIn(feed) ? feed.soc : null;
}

/**
 * v1.221.0 — WHAT A LADDER READS BY THE CLOCK OF WHOEVER ASKS, from the feed of its last tick. A ladder is ticked when the
 * store changes, and with the whole cloud out nothing changes: five hours into that the alarm said the ladder "is holding
 * the last mean it read of the pool's Cores (10%, 5 h ago)", and judged the grid by that 10 %. A stand-in older than it is
 * held for (STAND_IN_HOLD_MS, by the test ladderFeed makes) is what the next tick drops, so it is not what the ladder
 * reads: that is the figure the panel keeps. PURE.
 */
export function feedAsOf(feed: LadderFeed | null, nowMs: number): LadderFeed | null {
  if (feed?.standIn == null || !readsStandIn(feed) || Math.abs(nowMs - feed.standIn.atMs) <= STAND_IN_HOLD_MS) return feed;
  return { ...feed, soc: feed.kept, reads: 'kept', standIn: null };
}

/** The mean of the pool's Cores that is held beside a figure the panel only KEEPS: below that figure, where the ladder is
 *  fed it, or ABOVE it, where the ladder is not. Null where the panel is read, where it shows no figure and where no mean
 *  is held. PURE. */
export function coresMeanBeside(feed: LadderFeed | null | undefined): number | null {
  return feed?.kept != null ? feed.standIn?.pct ?? null : null;
}

/** How far over the mean of its Cores, as standInPercent rounds it, a pool's percent may stand as its panel shows it: the
 *  two were equal in 96 % and within one point in 99.9 % of 70,171 minutes (27 August to 15 October 2026). */
export const CORES_MEAN_SLACK_PCT = 1;

/** How old a reading of the pool may be and still say where the pool stands beside a drain measured NOW: as old as the
 *  readings of that drain (gridState.ts DRAIN_STREAM_FRESH_MS), two polls of the cloud and a half. */
export const POOL_LEVEL_NOW_MS = 150_000;

/**
 * WHERE THE POOL STANDS NOW, AT THE MOST: the panel's own figure while the panel is read; a point over the mean of its Cores
 * where the panel only keeps a figure; null where neither is known, or where the reading is older than POOL_LEVEL_NOW_MS. For
 * a conclusion that rests on the level of this moment: a drain says that the grid did not take the house over only with the
 * pool AT its reserve (gridState.ts GridBackstop.knownGone).
 *   - By the figure it kept, a pool whose panel had gone dark in the night at 8 % was at its reserve all the next day: the sun
 *     filled it to 43 %, the evening's ordinary drain said that the grid was gone, and "Critical alarm. Backup pool at 8
 *     percent. Restore charge immediately." was spoken with the grid there.
 *   - By a figure the ladder still reads (it does for ten minutes), the same at sunrise: the cloud's copy of the panel stood
 *     still at 10 % for eight minutes, as it often does, while the sun lifted the pool to 11 and the panel gave the house
 *     back to it. The word on the grid in that same body had stopped counting by then (shp2Membership.ts shp2ReadbackFresh);
 *     its percent must not go on counting without it.
 * PURE.
 */
export function poolAtMostPct(feed: LadderFeed, nowMs: number): number | null {
  const ofNow = (atMs: number | undefined): boolean => atMs != null && Math.abs(nowMs - atMs) <= POOL_LEVEL_NOW_MS;
  if (feed.reads === 'panel') return ofNow(feed.readAtMs) ? feed.soc : null;
  const mean = coresMeanBeside(feed);
  return mean != null && ofNow(feed.standIn?.atMs) ? mean + CORES_MEAN_SLACK_PCT : null;
}

/**
 * ONE TICK OF THE RULE (see the module note). `fallback()`: the mean of the pool's Cores listed online, read only where
 * the panel shows no pool figure. `standInNow()`: confirmedStandIn for this pool. `held`: what the last tick returned in
 * `standIn` (or what the state file held at the start: then `restored` is true). `seenNow()`: standInSeenNow for this
 * pool, read only where a stand-in is held and none is confirmed: a complete reading ABOVE the one held replaces it at
 * once (see the module note: down only once it has stood, up at once).
 *
 * A stand-in is dropped when the panel's own figure is read from a new body: that is newer than it. It is dropped when the
 * Cores have not been read complete for STAND_IN_HOLD_MS (a stamp that far in the future, by a clock set back, is no
 * better), and when the panel is not the one it is `of`. A RESTORED one is
 * used only where the panel still shows, as a kept figure, the very percent it was held beside: a restart can fall
 * between the arrival of a new body and its tick, and that body, replayed after the restart, is content the ladder
 * never read; held under an older stand-in it would lose the re-arm it owes.
 *
 * A tick with NO panel figure feeds the fallback of before, and what is held WAITS for the figure it stands beside
 * (dropped there, a start whose first poll brought no body from the panel read that panel's replayed figure alone on
 * the next, re-armed every rung under it and spoke one a second time), with one exception: a fallback mean standing
 * REARM_MARGIN_PCT or more ABOVE it is a newer reading that says the pool has risen, and the stand-in is dropped.
 * Kept through hours of such ticks, a stand-in of 9 % read before the pool recharged to 80 % would have been fed again
 * beside the panel's old figure and spoken a critical for a pool at 80. The margin is the engine's own: no rung at or
 * above the stand-in can have re-armed on a mean under it, so a stand-in that outlasted those ticks speaks nothing
 * when it is fed again. PURE.
 */
export function ladderFeed(
  panel: PanelRead | undefined,
  fallback: () => number | null,
  standInNow: () => number | null,
  held: LadderStandIn | null,
  nowMs: number,
  restored = false,
  seenNow: () => number | null = () => null,
): LadderFeed {
  const own = panel?.projection?.kind === 'shp2' ? (panel.projection as Shp2Projection).backupBatPercent ?? null : null;
  const sn = panel?.sn ?? '';
  // What is held, while it still stands: of this panel's Cores (any panel's, where none is listed now), and not for
  // longer than STAND_IN_HOLD_MS after they were last read.
  const still = held != null && (panel == null || held.of === sn) && Math.abs(nowMs - held.atMs) <= STAND_IN_HOLD_MS ? held : null;
  if (panel == null || own == null) {
    const mean = fallback();
    // No figure to stand beside: what is held waits (a restored one for the figure to be checked against), unless
    // this tick's mean, a newer reading, stands the re-arm margin or more above it.
    const waits = still != null && (mean == null || mean < still.pct + REARM_MARGIN_PCT) ? still : null;
    return { soc: mean, reads: mean != null ? 'cores' : 'nothing', kept: null, standIn: waits, restored: waits != null && restored };
  }
  const figureAtMs = panelPoolFigureAtMs(panel);
  const answers = panel.online !== false && nowMs - (panel.lastQuotaAtMs ?? nowMs) <= SHP2_READBACK_STALE_MS;
  const olderPct = answers && panel.olderBodyPct != null && panel.olderBodyPct > own ? { olderPct: panel.olderBodyPct } : {}; // v1.225.0
  if (!panelPoolFigureKept(panel, nowMs)) {
    return { soc: own, reads: 'panel', kept: own, readAtMs: figureAtMs, ...(panel.poolRead?.borneOut ? { borneOut: true as const } : {}), ...olderPct, standIn: null, restored: false };
  }
  // A stand-in read before the body that brought the figure now shown is older than the figure it would stand in for.
  const older = still != null && figureAtMs != null && still.atMs < figureAtMs;
  const before = older || (restored && still != null && still.beside !== own) ? null : still;
  const mean = standInNow();
  // Up at once: a complete reading above the stand-in held, on the tick it is read. Never down, and never a first one.
  const seen = mean == null && before != null ? seenNow() : null;
  const read = mean ?? (seen != null && before != null && seen > before.pct ? seen : null);
  const standIn: LadderStandIn | null = read != null
    ? { pct: read, atMs: nowMs, beside: own, of: sn }
    : before != null ? { ...before, beside: own } : null;
  return standIn != null && standIn.pct < own
    ? { soc: standIn.pct, reads: read != null ? 'cores-below' : 'held-below', kept: own, ...olderPct, standIn, restored: false }
    : { soc: own, reads: 'kept', kept: own, ...olderPct, standIn, restored: false };
}
