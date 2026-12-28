/**
 * v0.76.0 — pure grid-aware dispatch helpers for the backup-pool SoC alarm,
 * extracted out of index.ts's `store.on('change')` handler so the highest-stakes
 * audible-alarm path — the grid-downgrade re-escalation that the v0.75.0
 * regression broke — is unit-testable against the REAL code instead of a
 * hand-copied mirror in the test.
 *
 * Background: when the grid is backstopping the home, a low backup pool is a
 * non-event (the SHP2 transfers to mains at the floor), so the emergency tiers
 * (high/critical) collapse to a low advisory. The consumer records the TRUE
 * priority of each downgraded crossing in a `socDowngraded` map keyed by pct, so
 * that if the grid LATER drops while the pool is still in that band, the genuine
 * high/critical audible is re-announced (closing a one-shot fail-silent window).
 */

import { downgradePriorityForGrid } from './gridState.js';
import { comparePriority, type AlarmPriority } from './alertPriority.js';
import { BATTERY_SOC_THRESHOLDS, type SocThreshold } from './batterySocAlarm.js';

/**
 * The grid-aware decision for a single SoC threshold crossing. Pure. Returns the
 * priority to announce now (downgraded to low advisory when the grid is
 * backstopping) and whether it was downgraded — `onGrid === true` means the
 * consumer must RECORD the crossing's true priority in the re-escalation map so a
 * later grid drop can restore it; `false` means clear any prior record for it.
 */
export function socGridCrossDecision(
  t: Pick<SocThreshold, 'priority'>,
  backstopping: boolean,
): { priority: AlarmPriority; onGrid: boolean } {
  const priority = downgradePriorityForGrid(t.priority, backstopping);
  return { priority, onGrid: priority !== t.priority };
}

/**
 * v1.221.0 — WHAT A READING THAT CROSSED SEVERAL RUNGS SPEAKS. One reading speaks one line (batterySocAlarm.ts, v0.75.0).
 *
 * ITS PERCENT is the deepest rung crossed: that is where the pool is. ITS PRIORITY, and with it the words and the tone,
 * is that of one of the rungs crossed, each as it is announced after the grid decision (on the grid a critical rung is a
 * low-priority advisory, and a medium one keeps its priority):
 *   - of the deepest rung whose priority is switched on in Alert Settings. With every priority on that is the deepest
 *     rung itself, as before. With the low one off, a reading that crossed 20, 15 and 10 % on the grid said nothing,
 *     where the same fall read rung by rung speaks the medium alarms.
 *   - for a reading of the pool's STAND-IN (`standIn`: ladderFeed.ts), of the rung of the HIGHEST priority switched on. A
 *     ladder on its panel's figure follows a fall rung by rung: on the grid it speaks the medium alarm at 15 % and,
 *     minutes later, the advisory at 10 %. The stand-in can arrive far below a kept figure and cross both at once.
 *     Spoken as the advisory alone, the medium alarm was never heard, and where low-priority announcements are quiet
 *     (a night, a muted speaker) nothing was.
 * The percent is never that of the rung the priority comes from: with the critical priority off, a pool read at 3 % was
 * announced "at 15 percent". And it is one line, not one for each of the two rungs: the broadcast keeps one retry for
 * speakers that are out of reach, and the second line's took the place of the first's.
 *
 * `poolAt`: a reading of the pool's STAND-IN, and the rung the pool stands at by it (rungStoodAt); null for a reading of the
 * panel's own figure. Beside a stand-in the panel's KEPT figure crosses rungs too, as it does in the version before
 * (batterySocAlarm.ts update()), and it can stand far above the pool: after one body of 11 % the drop guard let that figure
 * in ten minutes later, and "Medium priority alarm. Backup pool at 15 percent." was the last line the house heard, a minute
 * after the critical one for 8, with the pool at 8. So such a reading speaks at the percent the POOL is at, and that rung
 * counts for the priority as one crossed does.
 *
 * `crossed`: this reading's rungs in the engine's order (shallowest first). Returns the line as a crossing of its own
 * (`t`: that percent at that rung's true priority), or null where no rung's priority is switched on. PURE.
 */
export function spokenCrossing<T extends { t: SocThreshold; priority: AlarmPriority }>(
  crossed: readonly T[],
  isPriorityEnabled: (p: AlarmPriority) => boolean,
  poolAt: T | null,
): T | null {
  const rungs = poolAt != null && crossed.length > 0 && poolAt.t.pct < crossed[crossed.length - 1].t.pct ? [...crossed, poolAt] : crossed;
  let as: T | null = null;
  for (const c of rungs) {
    if (!isPriorityEnabled(c.priority)) continue;
    if (as == null || poolAt == null || comparePriority(c.priority, as.priority) <= 0) as = c;
  }
  return as == null ? null : { ...as, t: { ...as.t, pct: rungs[rungs.length - 1].t.pct } };
}

/** v1.221.0 — THE RUNG A POOL AT `pct` STANDS AT: the deepest one it is at or under, as that one is announced after the grid
 *  decision; null above them all. PURE. */
export function rungStoodAt(pct: number, backstopping: boolean): { t: SocThreshold; priority: AlarmPriority; onGrid: boolean } | null {
  const under = BATTERY_SOC_THRESHOLDS.filter((r) => pct <= r.pct); // they descend: the last is the deepest
  return under.length === 0 ? null : { t: under[under.length - 1], ...socGridCrossDecision(under[under.length - 1], backstopping) };
}

/**
 * v1.221.0 — IS THE GRID KNOWN TO BE GONE, or does nothing say that it carries the house? "Not backstopping" is the
 * resolver's safe answer to both; its `knownGone` tells them apart (gridState.ts). A verdict that does not say is taken at
 * its word. Read for a record this version keeps and the one before did not (RecordMarks `kept`). PURE.
 */
export function gridKnownGone(grid: { backstopping: boolean; knownGone?: boolean }): boolean {
  return !grid.backstopping && grid.knownGone !== false;
}

/** v1.221.0 — one pool's grid verdict as the pass below reads it (gridWord). `gone`: known to be gone (gridKnownGone).
 *  `unheard`: nothing is heard of it now, neither that it is there nor that it is not (gridState.ts presenceUnknown), or
 *  only in a body the panel sent before its last one (oldWord). NOT WHERE IT IS KNOWN TO BE GONE ALL THE SAME: with the
 *  pool at its reserve the Cores' own streams measure it (gridState.ts coresMeasureDrain) while no source says a word of the
 *  grid. Taken as unheard there, a critical owed on the Cores' word was withheld from 8 % down to empty. */
export interface GridWord { backstopping: boolean; gone: boolean; unheard: boolean }
export function gridWord(grid: { backstopping: boolean; knownGone?: boolean; presenceUnknown?: boolean; oldWord?: boolean }): GridWord {
  return { backstopping: grid.backstopping, gone: gridKnownGone(grid), unheard: !grid.backstopping && grid.knownGone !== true && (grid.presenceUnknown === true || grid.oldWord === true) };
}

/**
 * v1.221.0 — WHAT IS KNOWN OF A RECORD BESIDES ITS PRIORITY, by the rung's percent. The marks go with the record: the pass
 * drops both, and a new crossing of the rung sets both anew (noteCrossing).
 *   kept   the version before would no longer hold it: it was read back from the state file at a start (that version's
 *          restart forgot it), or the figure that version reads has stood above its band since;
 *   cores  its rung was crossed on the Cores' word alone, in this process: that version has never had it;
 *   told   its alarm has been spoken on the Cores' word (below: `before`), and that version still holds it.
 */
export interface RecordMarks { kept: Set<number>; cores: Set<number>; told: Set<number> }
export function newRecordMarks(): RecordMarks {
  return { kept: new Set(), cores: new Set(), told: new Set() };
}

/**
 * v1.221.0 — THE RECORD OF ONE CROSSING: is a critical owed when the grid goes? Where it is announced as an advisory
 * (`onGrid`), as before. And where the version before announces it so (`own`: the rung is crossed by the panel's own
 * figure; `before`: that version's verdict), though this one announces it as the critical it is, on the Cores' word: that
 * version holds the critical for the grid's going, and says it then. Marked `told`, it is not asked for again before that.
 */
export function noteCrossing(
  t: SocThreshold, own: boolean, onGrid: boolean, before: GridWord, records: Map<number, AlarmPriority>, marks: RecordMarks,
): void {
  dropRecord(records, marks, t.pct);
  if (!onGrid && !(own && socGridCrossDecision(t, before.backstopping).onGrid)) return;
  records.set(t.pct, t.priority);
  if (!onGrid) marks.told.add(t.pct);
  else if (!own) marks.cores.add(t.pct);
}
function dropRecord(records: Map<number, AlarmPriority>, marks: RecordMarks, pct: number): void {
  records.delete(pct);
  for (const m of [marks.kept, marks.cores, marks.told]) m.delete(pct);
}

/** The deepest rung the ladder has crossed that a pool at `level` is at or under. Called with one such rung at least. */
function deepestCrossed(armed: Readonly<Record<number, boolean>>, level: number): number {
  return Math.min(...Object.entries(armed).filter(([pct, on]) => !on && level <= Number(pct)).map(([pct]) => Number(pct)));
}

/**
 * The grid-drop re-escalation pass. PURE except that it mutates the passed
 * `socDowngraded` map (the consumer's persistent state): it deletes any band the
 * pool has climbed back out of, and — only when the grid is NOT backstopping —
 * returns the still-active downgraded bands, each once what it waits for is there
 * (`marks`, below), so the consumer can re-announce them at their true priority. A
 * band returned is deleted, except one spoken on the Cores' word alone (`told`).
 * Returns the bands to announce (empty while the grid is up, or when SoC is unknown /
 * nothing is downgraded).
 *
 * v1.221.0 — "CLIMBED OUT" IS THE ENGINE'S OWN RULE, NOT ONE READING ABOVE THE BAND. `armed` is the alarm engine's
 * armed map as it stands after this tick's reading (batterySocAlarm.ts armed()). A rung re-arms only two points above
 * its threshold (REARM_MARGIN_PCT); the record used to be dropped at the first reading above the threshold itself.
 * Between the two, the rung stayed spoken-as-an-advisory with no record of the critical it owed: a pool read at 10 %
 * on the grid, then 11 %, then 10 % again with the grid down, said nothing until 8 %. A record now lives exactly as
 * long as its rung stays disarmed, and is spoken once the figure is at or under its band with the grid not
 * backstopping; while the figure reads above the band (inside the two points) it is kept and not spoken.
 *
 * v1.221.0 — `marks` (RecordMarks), AND WHAT EACH RECORD WAITS FOR.
 *   - One the version before holds (no mark) is spoken at the first "not backstopping", whatever that rests on, as before.
 *   - One it would no longer hold (`kept`) is spoken where the grid is KNOWN to be gone (`gone`: reported, or measured). So
 *     keeping records longer adds a critical only on evidence. Spoken on any verdict, it added false ones: a restart with the pool at its floor said
 *     "Critical alarm. Backup pool at 10 percent. Restore charge immediately." within ten seconds, for a grid that had
 *     never failed; and on a plant with no Core reporting, a night at the floor with one restart in it, or one reading of
 *     11 %, said it in the morning at the first moment the sun carried the house and the main line read 0 W. No limit in
 *     time stands in for evidence: five minutes were used up by a cloud out for longer, and by a host clock set after the
 *     start.
 *   - One the Cores alone made (`cores`) is spoken at the first "not backstopping" that something says (not `unheard`):
 *     absence reported, or a grid the resolver does not trust at the reserve floor, as a ladder whose panel had never
 *     failed says it there. Spoken on nothing heard, a pool the Cores read at 10 % with the panel dark and the grid there
 *     had its critical announced because Home Assistant was restarting.
 *
 * A `kept` or a `cores` record can come to be spoken long after a deeper rung was: the ladder goes on while it waits, and
 * announces a deeper rung as it is crossed. So it is spoken for THE RUNG THE POOL IS AT, the deepest one crossed: spoken for
 * its own, "Backup pool at 10 percent" was the last critical the house heard, three minutes after the one for 8, with the
 * pool at 8. One line, whatever the number of them. (One the version before holds waits for nothing, and is spoken for its
 * own rung, as before.) It has that rung's own priority where that is the higher one, and where several
 * records come to one percent the highest of theirs is the line's: with a ladder of 15:high,10:critical
 * (BATTERY_SOC_LADDER) the kept record of the 15 % rung said "High priority alarm. Backup pool at 10 percent." in the place
 * of the critical owed at 10. THE LINES COME BACK SHALLOWEST FIRST, so the last of them heard is the deepest.
 *
 * v1.221.0 — `before`: THE VERDICT THE VERSION BEFORE REACHES, where this tick's is judged by the Cores' percent
 * (ladderFeed.ts coresPctOf: with the panel dark at 15 % and the Cores inside the reserve floor, a grid that is only
 * declared carries nothing). A record that version holds is then spoken on the Cores' word, once (`told`), and is NOT used
 * up: that version still holds it for the grid's going. Used up there, and refused by the broadcast in quiet hours, it was
 * missing in the morning when the panel reported the grid gone, and nothing was said where that version said "Critical
 * alarm. Backup pool at 15 percent. Restore charge immediately."
 *
 * v1.221.0 — `own` AND `mean`: THE TWO FIGURES OF WHICH THE LADDER IS FED THE LOWER, with the panel dark: the percent the panel
 * keeps, and the mean of its Cores (ladderFeed.ts coresMeanBeside). `own`: the version before is fed the panel's, and lets go
 * of a record at its first reading above the band. Judged by the fed figure alone, a record it had dropped (one new body
 * at 10 % between the repeats of an old one at 11, the Cores at 10) went on unmarked, and was spoken with the grid there
 * while Home Assistant restarted. `mean`: a `kept` record waits while the Cores read the pool above its band too, and is
 * spoken for the rung the pool is at by them. One the version before holds is spoken for the kept figure, as before.
 *
 * v1.225.0 — `older`: THE PERCENT OF AN OLDER BODY of the panel's that the cloud serves now (ladderFeed.ts `olderPct`). It is not shown; the
 * version before showed it, and its ladder went by it. Where it reads above the band the record waits as a `kept` one does, FOR AS LONG AS
 * THAT BODY IS SERVED: with Home Assistant restarting beside it, the critical was spoken with the grid there. It marks nothing, for it says
 * nothing of the pool as it is. Taken for a reading above the band, one old copy at 14 % silenced for good the criticals of a pool at 8: the
 * panel answered itself for an hour, went dark, and not a word was said, where the version before had crossed both rungs anew.
 *
 * This is the exact loop whose v0.75.0 regression (recording only the worst band
 * starved this map, so a partial recovery above the worst band let a grid drop
 * fail-silent on the shallower emergency bands) is now pinned by a test driving
 * THIS function rather than a copy of it.
 */
export function reEscalateGridDrop(
  socDowngraded: Map<number, AlarmPriority>,
  soc: number | null,
  backstopping: boolean,
  isPriorityEnabled: (p: AlarmPriority) => boolean,
  armed: Readonly<Record<number, boolean>>,
  by: { marks?: RecordMarks; now?: GridWord; before?: GridWord; own?: number | null; older?: number | null; mean?: number | null } = {},
): { pct: number; priority: AlarmPriority }[] {
  const marks = by.marks ?? newRecordMarks();
  const now = by.now ?? gridWord({ backstopping });
  const before = by.before ?? now;
  const toAnnounce: { pct: number; priority: AlarmPriority }[] = [];
  if (soc == null || socDowngraded.size === 0) return toAnnounce;
  const own = by.own ?? soc;
  const level = Math.max(soc, by.mean ?? soc);
  for (const [pct, truePriority] of [...socDowngraded]) {
    if (armed[pct] !== false) {
      dropRecord(socDowngraded, marks, pct); // climbed back out of the band: its rung has re-armed
      continue;
    }
    // Above its band, inside the re-arm margin: still on record, from here on as `kept` says. Above it is what the figure
    // that crossed it says too, the lower of the two or not: the panel's, or, for a record the Cores alone made, the Cores'.
    const cores = marks.cores.has(pct);
    if ((cores ? level : Math.max(soc, own)) > pct) marks.kept.add(pct);
    const late = marks.kept.has(pct) || (!cores && (by.older ?? pct) > pct); // v1.225.0 — `older` holds it back, and leaves no mark
    if (late && level > pct) continue; // not spoken above its band
    const word = marks.told.has(pct) ? before : now;
    if (!(late ? word.gone : !word.backstopping && !(cores && word.unheard))) continue;
    if (late || cores || !before.backstopping) dropRecord(socDowngraded, marks, pct);
    else marks.told.add(pct); // spoken on the Cores' word: still owed when the grid goes
    if (!isPriorityEnabled(truePriority)) continue;
    const atPool = late || cores; // the version before says none of it here: spoken for where the pool is
    const at = atPool ? deepestCrossed(armed, level) : pct;
    const rung = atPool ? BATTERY_SOC_THRESHOLDS.find((t) => t.pct === at)?.priority : undefined;
    const priority = rung != null && isPriorityEnabled(rung) && comparePriority(rung, truePriority) < 0 ? rung : truePriority;
    const line = toAnnounce.find((a) => a.pct === at);
    if (line == null) toAnnounce.push({ pct: at, priority });
    else if (comparePriority(priority, line.priority) < 0) line.priority = priority;
  }
  return toAnnounce.sort((a, b) => b.pct - a.pct);
}
