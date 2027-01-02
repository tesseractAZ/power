#!/usr/bin/env node
/**
 * mutate-held-reserve.mjs — the reserve alarm in a reading without a measured import, under a reserve this add-on raised itself (v1.226.0).
 *
 * WHY COMMITTED: at the reserve floor, with no Core reporting, "no measured import" reads as "not on grid": the loud and safe answer at the floor
 * the owner keeps. Under a reserve the night-charge plan raised, every reading without an import (the panel handing the house to the grid, the
 * sun carrying it) was "[Critical] Backup at or below reserve" with the pool above the owner's floor. One state is taken out of that critical: the
 * panel reads Grid OK now and nothing disputes it, the reserve it reports is our own raise, and the pool stands above the owner's floor. Every
 * condition of it is a term somebody could drop as redundant, and both failures are silent: too wide, and a real outage under a hold loses its
 * critical; too narrow, and the false critical is back. The card one point over the raise ("approaching reserve") follows the same rule. And the
 * word has an age of its own: an answer is put together from several messages, and the one with the word can stand still while the pool moves.
 *
 *   node scripts/mutate-held-reserve.mjs
 *
 * ★ Anchor-asserted; every mutant runs in its own copy of the tree (scripts/lib/mutateParallel.mjs).
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMutantsParallel } from './lib/mutateParallel.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const ALERTS = resolve(SERVER, 'src/alerts.ts');
const GRID = resolve(SERVER, 'src/gridState.ts');
const ACT = resolve(SERVER, 'src/nightChargeActuator.ts');
const STORE = resolve(SERVER, 'src/snapshot.ts');
const BODIES = resolve(SERVER, 'src/shp2Shadow.ts');
const SUBSET = ['test/heldReserveQuiet.test.ts', 'test/reserveFloorPosture.test.ts', 'test/uploadMark.test.ts'];

const HOUSE_OK = '  const houseGridOk = housePoolGrid?.okUndisputed === true && grid?.okUndisputed === true;';
const RAISED_FROM = '    const raisedFrom = arbitrageRaised ? ownRaiseFloorPct(reserve, getChargeWriteHold()) : null;';
const RAISED = '        const raisedUnmeasured = byWordAlone || (!onGrid && houseGridOk && raisedFrom != null && sp.backupBatPercent > raisedFrom);';
const NEAR = '        const nearOwnerFloor = raisedFrom != null && sp.backupBatPercent < raisedFrom + RESERVE_NEAR_BAND_PCT;';
const BAND = 'export const RESERVE_NEAR_BAND_PCT = 10;';
const OVER = '        const overOurRaise = !onGrid && houseGridOk && raisedFrom != null && sp.backupBatPercent >= raisedFrom + RESERVE_NEAR_BAND_PCT && lowBandOf(sp.backupBatPercent) == null;';
const OVER_TEXT = 'is close to the ${reserve}% reserve, which the night-charge plan raised from ${raisedFrom}%. The panel reports the grid connected.`';
const SEVERITY = "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? (nearOwnerFloor || lowBand != null ? 'warning' : 'info') : 'critical',";
const TITLE = "            : onGrid ? 'Backup at reserve — on grid' : raisedUnmeasured ? 'Backup at or below raised reserve' : 'Backup at or below reserve',";
const FROM = 'reserve, which the night-charge plan raised from ${raisedFrom}%${nearOwnerFloor';
const NEAR_CLAUSE = "${nearOwnerFloor ? `, and within ${RESERVE_NEAR_BAND_PCT} points of that ${raisedFrom}%` : ";
const LOW_CLAUSE = "lowBand != null ? `, and ${sp.backupBatPercent > lowBand.pct ? 'near' : 'at or below'} the ${lowBand.pct}% ${lowBand.priority}-priority threshold` : ''}";
const LOW_BAND = '  const band = activeSocBand(pool - REARM_MARGIN_PCT);';
const LOW_ANSWER = "  return band != null && socAlertSeverity(band.priority).severity !== 'info' ? band : null;";
const OK = '  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !absenceEvidence && !coresMeasureDrain(input.devices, nowMs);';
const SAYS = '  return allShp2s(devices).some((p) => p.projection.gridConnected === true && shp2ReadbackFresh(p, nowMs)';
const WORD_AGE = '    && p.gridWordAtMs != null && Math.abs(nowMs - p.gridWordAtMs) <= SHP2_READBACK_STALE_MS);';
const STAMP = '      if (cur.projection.gridConnected != null) cur.gridWordAtMs = dated?.connected === cur.projection.gridConnected ? dated.atMs : undefined;';
const TAKEN = '      if (served != null && !older) {\n        const word = gridWordAfter(this.gridWords.get(sn), served.bodies, asItCame?.gridConnected ?? null);';
const CARRY = '        gridWordAtMs: existing?.gridWordAtMs, // v1.226.0 — same trap, same carry';
const ON_FILE = '        out[sn] = { witness, bodies: bodiesToFile(this.poolBodies.get(sn)), poolLastRead: this.poolLastRead.get(sn), poolHold: this.backupPoolHoldBySn.get(sn), poolRun: this.poolRuns.get(sn), gridWord: this.gridWords.get(sn), reserveWord: this.reserveWords.get(sn) };';
const OFF_FILE = '          if (gridWord) this.gridWords.set(sn, gridWord);';
const FILE_ANSWER = '  return isOne ? { connected, mark, atMs } : undefined;';
const MARK_TIMES = '  const times = all.filter(([key]) => markOf(key) === mark).map(([, b]) => sentAtMs(b));';
const MARK_AGE = '  return { connected, mark, atMs: Math.min(...times, ...(prev?.mark === mark ? [prev.atMs] : [])) };';
const FLOOR_GUARD = '  if (hold == null || hold.requestedPct != null || hold.priorPct >= hold.targetPct) return null;';
const FLOOR_EXACT = '  return liveReservePct === hold.targetPct ? hold.priorPct : null;';
const NOW_CLAUSE = "the grid connected; the grid is not measured carrying the house now.`";
const TWO_PANELS = "      return { ...plant, backstopping: false, knownGone: pool.knownGone, oldWord: pool.oldWord, reason: `${devices[sn]?.deviceName ?? sn}: ${pool.reason}` };";

const MUTANTS = [
  // ── the panel's word, undisputed (gridState.ts) ─────────────────────────────────────────────────
  {
    id: 'a1. ★ undisputed without a current Grid OK of the panel',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = !absenceEvidence && !coresMeasureDrain(input.devices, nowMs); /* MUTANT */',
    why: 'A panel that is not being read counts as Grid OK: an outage that takes the internet along loses its critical under a hold.',
  },
  {
    id: 'a2. ★ a declared grid stands in for the panel\'s word',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = present && !absenceEvidence && !coresMeasureDrain(input.devices, nowMs); /* MUTANT */',
    why: 'GRID_AVAILABLE is an option set once, not a reading: with it on, the unread panel is quiet again.',
  },
  {
    id: 'a3. ★ a report of an absent grid does not dispute it',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !coresMeasureDrain(input.devices, nowMs); /* MUTANT */',
    why: 'A grid sensor that reads off, or a second panel dark since it read "not detected", is ignored.',
  },
  {
    id: 'a4. only the panels\' words dispute it, not the presence sensor',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !gridMeasuredAbsent && !coresMeasureDrain(input.devices, nowMs); /* MUTANT */',
    why: 'The defect of the first draft: Home Assistant reads the grid off, and the card says nothing disputes the panel.',
  },
  {
    id: 'a5. ★ a drain the Cores measure does not dispute it',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !absenceEvidence; /* MUTANT */',
    why: 'The pool carries the house under the raised reserve, measured, and the alarm is a notice.',
  },
  {
    id: 'a6. the polled copy of a drain disputes it too',
    file: GRID,
    find: OK,
    to: '  const okUndisputed = panelSaysGridOkNow(input.devices, nowMs) && !absenceEvidence && !poolDischargingObserved; /* MUTANT */',
    why: 'The cloud goes on giving a pack\'s last non-zero reading after the grid has taken the house over: with the Cores reporting, the false critical at the open is back. And a streamed drain is no longer looked for.',
  },
  // ── how old the word itself is (gridState.ts, snapshot.ts, shp2Shadow.ts) ───────────────────────
  {
    id: 'g1. ★ the age of the word is not asked',
    file: GRID,
    find: WORD_AGE,
    to: '    ); /* MUTANT */',
    why: 'The message with the grid word stands still while the pool moves in another: a Grid OK of three hours ago takes the critical back.',
  },
  {
    id: 'g2. ★ a word of no known age is one of now',
    file: GRID,
    find: WORD_AGE,
    to: '    && (p.gridWordAtMs == null || Math.abs(nowMs - p.gridWordAtMs) <= SHP2_READBACK_STALE_MS)); /* MUTANT */',
    why: 'An answer without an upload mark says nothing of the age of its grid word.',
  },
  {
    id: 'g3. a word ahead of the clock is one of now',
    file: GRID,
    find: WORD_AGE,
    to: '    && p.gridWordAtMs != null && nowMs - p.gridWordAtMs <= SHP2_READBACK_STALE_MS); /* MUTANT */',
    why: 'The host\'s clock is set back by hours, and an old word is young for as long.',
  },
  {
    id: 'g4. ★ an answer that is not read now carries it',
    file: GRID,
    find: SAYS,
    to: '  return allShp2s(devices).some((p) => p.projection.gridConnected === true /* MUTANT */',
    why: 'The cloud repeats one answer, or the panel is not being read, and its Grid OK stands.',
  },
  {
    id: 'g5. ★ no word is as good as Grid OK',
    file: GRID,
    find: SAYS,
    to: '  return allShp2s(devices).some((p) => p.projection.gridConnected !== false && shp2ReadbackFresh(p, nowMs) /* MUTANT */',
    why: 'A fresh answer without the grid word takes the critical back.',
  },
  {
    id: 'g6. ★ the store dates the word by the answer',
    file: STORE,
    find: STAMP,
    to: '      cur.gridWordAtMs = dated == null ? undefined : served?.sinceMs; /* MUTANT */',
    why: 'Each answer in which the pool moved makes the word young again: the hole this field closes.',
  },
  {
    id: 'g6b. ★ an answer that leaves the word out takes its time away',
    file: STORE,
    find: STAMP,
    to: '      cur.gridWordAtMs = dated?.connected != null && dated.connected === cur.projection.gridConnected ? dated.atMs : undefined; /* MUTANT */',
    why: 'The last word stands on, and nothing tells how old it is: "no grid" of a minute ago holds no raise back any more.',
  },
  {
    id: 'g7. ★ the device list drops the word\'s clock',
    file: STORE,
    find: CARRY,
    to: '        /* MUTANT */',
    why: 'The list is polled every minute, and the store builds each device anew from it: where the quota call then fails, the word has no age.',
  },
  {
    id: 'g8. the latest answer under the mark, not the first',
    file: BODIES,
    find: MARK_AGE,
    to: '  return { connected, mark, atMs: Math.max(...times) }; /* MUTANT */',
    why: 'As g6, in the rule itself.',
  },
  {
    id: 'g9. the message is told by its clock alone',
    file: BODIES,
    find: MARK_TIMES,
    to: '  const times = all.filter(([key]) => uploadedMs(key) === uploadedMs(newest[0])).map(([, b]) => sentAtMs(b)); /* MUTANT */',
    why: 'A panel whose clock stands and whose count goes on sends new messages, and none of them would count.',
  },
  {
    id: 'g10. ★ the message is dated by its arrival',
    file: BODIES,
    find: MARK_TIMES,
    to: '  const times = all.filter(([key]) => markOf(key) === mark).map(([, b]) => b.sinceMs); /* MUTANT */',
    why: 'An answer that comes almost five minutes after its upload has a word of now for five more: an outage in between is a notice for nine minutes.',
  },
  {
    id: 'g11. ★ the time of the mark is asked of the answers alone',
    file: BODIES,
    find: MARK_AGE,
    to: '  return { connected, mark, atMs: Math.min(...times) }; /* MUTANT */',
    why: 'Two answers in turn under one mark are each a new one again, and their first arrival is gone: the word is a minute old for as long as that goes on, and an outage is a notice.',
  },
  {
    id: 'g12. the time of another message is this one\'s',
    file: BODIES,
    find: MARK_AGE,
    to: '  return { connected, mark, atMs: Math.min(...times, ...(prev != null ? [prev.atMs] : [])) }; /* MUTANT */',
    why: 'Every new message is as old as the first of the process: never a word of now, and the critical is back.',
  },
  {
    id: 'g13. ★ a word on show has the time of another',
    file: STORE,
    find: STAMP,
    to: '      cur.gridWordAtMs = dated?.atMs; /* MUTANT */',
    why: 'The panel says "not detected", an old answer without a mark says Grid OK after it: an outage that the panel has reported is a notice.',
  },
  {
    id: 'g14. an answer without a mark has no time',
    file: STORE,
    find: STAMP,
    to: '      if (cur.projection.gridConnected != null) cur.gridWordAtMs = served != null && dated?.connected === cur.projection.gridConnected ? dated.atMs : undefined; /* MUTANT */',
    why: 'One answer in ten without its circuits, and the house hears the red alarm and the all-clear twelve times in two hours.',
  },
  {
    id: 'g15. ★ an older answer gives the word, too',
    file: STORE,
    find: TAKEN,
    to: '      if (served != null) { /* MUTANT */\n        const word = gridWordAfter(this.gridWords.get(sn), served.bodies, asItCame?.gridConnected ?? null);',
    why: 'Its Grid OK of before is written down under the mark of the newest, which said "not detected".',
  },
  {
    id: 'g16. ★ the word is not on file',
    file: STORE,
    find: ON_FILE,
    to: '        out[sn] = { witness, bodies: bodiesToFile(this.poolBodies.get(sn)), poolLastRead: this.poolLastRead.get(sn), poolHold: this.backupPoolHoldBySn.get(sn), poolRun: this.poolRuns.get(sn) }; /* MUTANT */',
    why: 'Two answers in turn under one mark, and the add-on starts anew in the outage: the word is a minute old again, and the critical is a notice for four minutes.',
  },
  {
    id: 'g17. ★ the word on file is not read back',
    file: STORE,
    find: OFF_FILE,
    to: '          void gridWord; /* MUTANT */',
    why: 'As g16.',
  },
  {
    id: 'g18. whatever is on file is a word',
    file: BODIES,
    find: FILE_ANSWER,
    to: '  return raw as GridWord; /* MUTANT */',
    why: 'A damaged file, and the first answer of the process dates its word by what is no time.',
  },
  // ── both verdicts (alerts.ts) ───────────────────────────────────────────────────────────────────
  {
    id: 'b1. ★ the plant\'s verdict alone',
    file: ALERTS,
    find: HOUSE_OK,
    to: '  const houseGridOk = grid?.okUndisputed === true; /* MUTANT */',
    why: 'The house panel\'s own verdict is not asked.',
  },
  {
    id: 'b2. ★ the house pool\'s verdict alone',
    file: ALERTS,
    find: HOUSE_OK,
    to: '  const houseGridOk = housePoolGrid?.okUndisputed === true; /* MUTANT */',
    why: 'A second panel that reports no grid is not heard.',
  },
  {
    id: 'b3. a verdict without the field counts as undisputed (the pool\'s)',
    file: ALERTS,
    find: HOUSE_OK,
    to: '  const houseGridOk = housePoolGrid?.okUndisputed !== false && grid?.okUndisputed === true; /* MUTANT */',
    why: 'A missing answer is read as good news.',
  },
  {
    id: 'b5. a verdict without the field counts as undisputed (the plant\'s)',
    file: ALERTS,
    find: HOUSE_OK,
    to: '  const houseGridOk = housePoolGrid?.okUndisputed === true && grid?.okUndisputed !== false; /* MUTANT */',
    why: 'The same, from the plant\'s side.',
  },
  {
    id: 'b4. a verdict without the field counts as undisputed (both)',
    file: ALERTS,
    find: HOUSE_OK,
    to: '  const houseGridOk = housePoolGrid?.okUndisputed !== false && grid?.okUndisputed !== false; /* MUTANT */',
    why: 'Every caller that passes only `backstopping` loses the critical under a hold.',
  },
  {
    id: 'b6. ★ with one pool backstopped, the panels\' words are not asked',
    file: GRID,
    find: TWO_PANELS,
    to: "      return { ...plant, backstopping: false, okUndisputed: true, knownGone: pool.knownGone, oldWord: pool.oldWord, reason: `${devices[sn]?.deviceName ?? sn}: ${pool.reason}` }; /* MUTANT */",
    why: 'A second panel that reports no grid while its meter still shows an import is not heard.',
  },
  {
    id: 'b7. with one pool backstopped, nothing is undisputed',
    file: GRID,
    find: TWO_PANELS,
    to: "      return { ...plant, backstopping: false, okUndisputed: false, knownGone: pool.knownGone, oldWord: pool.oldWord, reason: `${devices[sn]?.deviceName ?? sn}: ${pool.reason}` }; /* MUTANT */",
    why: 'With an import on the other panel the false critical is back on this one.',
  },
  // ── whose reserve it is ─────────────────────────────────────────────────────────────────────────
  {
    id: 'c1. ★ the hold counts past the posture',
    file: ALERTS,
    find: RAISED_FROM,
    to: '    const raisedFrom = ownRaiseFloorPct(reserve, getChargeWriteHold()); /* MUTANT */',
    why: 'A restore that did not take leaves the hold on record for hours: the reserve is then stuck, and the critical goes with it.',
  },
  {
    id: 'c2. ★ never our raise',
    file: ALERTS,
    find: RAISED_FROM,
    to: '    const raisedFrom = null as number | null; /* MUTANT */',
    why: 'The false critical is back, at the raise and for as long as the sun carries the house.',
  },
  {
    id: 'c3. ★ any reserve under a hold is our raise',
    file: ACT,
    find: FLOOR_EXACT,
    to: '  return hold.priorPct; /* MUTANT */',
    why: 'A reserve of 30 % somebody sets during the night is judged against the 16 % it replaced, and the card says that the plan raised it.',
  },
  {
    id: 'c4. ★ a night the panel granted only in part counts too',
    file: ACT,
    find: FLOOR_GUARD,
    to: '  if (hold == null || hold.priorPct >= hold.targetPct) return null; /* MUTANT */',
    why: 'A value set by hand within minutes of a write that never landed is adopted as the granted part: the card calls it the plan\'s raise, and the critical is gone.',
  },
  {
    id: 'c5. a write that lowered the reserve is a raise',
    file: ACT,
    find: FLOOR_GUARD,
    to: '  if (hold == null || hold.requestedPct != null) return null; /* MUTANT */',
    why: 'The function answers 40 for a reserve of 20: "the floor below the raise" is above it. The card never asks in that state (the pool is under both); the answer is still wrong.',
  },
  {
    id: 'c6. ★ the raise ends when the restore falls due',
    file: ALERTS,
    find: RAISED_FROM,
    to: '    const raisedFrom = arbitrageRaised && Date.now() < (getChargeWriteHold()?.restoreDueMs ?? 0) ? ownRaiseFloorPct(reserve, getChargeWriteHold()) : null; /* MUTANT */',
    why: 'The minute between the restore and its reading, and an hour in which the cloud takes no restore, are critical again at 40 %.',
  },
  // ── the three steps ─────────────────────────────────────────────────────────────────────────────
  {
    id: 'd1. ★ without the panel\'s word',
    file: ALERTS,
    find: RAISED,
    to: '        const raisedUnmeasured = byWordAlone || (!onGrid && raisedFrom != null && sp.backupBatPercent > raisedFrom); /* MUTANT */',
    why: 'Every outage under a hold is a notice, and a warning in the last ten points, until the pool is down at the owner\'s floor.',
  },
  {
    id: 'd2. ★ at the owner\'s floor too',
    file: ALERTS,
    find: RAISED,
    to: '        const raisedUnmeasured = byWordAlone || (!onGrid && houseGridOk && raisedFrom != null && sp.backupBatPercent >= raisedFrom); /* MUTANT */',
    why: 'The pool rests at exactly the integer reserve for hours: the floor itself must stay the critical.',
  },
  {
    id: 'd3. ★ at any level of the pool',
    file: ALERTS,
    find: RAISED,
    to: '        const raisedUnmeasured = byWordAlone || (!onGrid && houseGridOk && raisedFrom != null); /* MUTANT */',
    why: 'A pool under the owner\'s floor is no longer an emergency.',
  },
  {
    id: 'd8. the pool is rounded before it is judged',
    file: ALERTS,
    find: RAISED,
    to: '        const raisedUnmeasured = byWordAlone || (!onGrid && houseGridOk && raisedFrom != null && Math.round(sp.backupBatPercent) > raisedFrom); /* MUTANT */',
    why: 'A pool at 16.4 % over a floor of 16 is reported as at it.',
  },
  {
    id: 'd4. the band closes one point late',
    file: ALERTS,
    find: NEAR,
    to: '        const nearOwnerFloor = raisedFrom != null && sp.backupBatPercent <= raisedFrom + RESERVE_NEAR_BAND_PCT; /* MUTANT */',
    why: 'Not the band of the "approaching reserve" card any more.',
  },
  {
    id: 'd5. the band is half as wide',
    file: ALERTS,
    find: BAND,
    to: 'export const RESERVE_NEAR_BAND_PCT = 5; /* MUTANT */',
    why: 'The warning near the owner\'s floor comes later than the "approaching reserve" card gives it with no hold.',
  },
  {
    id: 'd6. ★ near the owner\'s floor is a notice',
    file: ALERTS,
    find: SEVERITY,
    to: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? 'info' : 'critical', /* MUTANT */",
    why: 'A pool at 18 % with no flow from the grid pushes nothing.',
  },
  {
    id: 'd9. ★ a level that is low in itself is a notice',
    file: ALERTS,
    find: SEVERITY,
    to: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? (nearOwnerFloor ? 'warning' : 'info') : 'critical', /* MUTANT */",
    why: 'The owner keeps 10 %, the pool is at 20: without the raise the level card warns, and under it nothing does.',
  },
  {
    id: 'd10. the band ends where it begins',
    file: ALERTS,
    find: LOW_BAND,
    to: '  const band = activeSocBand(pool); /* MUTANT */',
    why: 'On the way up the level card is held for two points more: the raise is the quieter house there.',
  },
  {
    id: 'd11. every band of the ladder is a warning',
    file: ALERTS,
    find: LOW_ANSWER,
    to: '  return band; /* MUTANT */',
    why: 'The built-in ladder begins at 50 %: every reading without an import under a raise pushes.',
  },
  {
    id: 'd7. clear of the owner\'s floor is a warning',
    file: ALERTS,
    find: SEVERITY,
    to: "          severity: onGrid ? (arbitrageRaised ? 'info' : 'warning') : raisedUnmeasured ? 'warning' : 'critical', /* MUTANT */",
    why: 'A hold in which the sun carries the house for a minute pushes a warning, with the pool 30 points clear of the owner\'s floor.',
  },
  // ── the card just over the raise ────────────────────────────────────────────────────────────────
  {
    id: 'f1. ★ just over the raise it is a warning',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = false; /* MUTANT */',
    why: 'A pool at 51 % is louder than the same pool at 50: with the sun carrying the house it pushes a warning each time it crosses.',
  },
  {
    id: 'f2. ★ just over the raise, without the panel\'s word',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = !onGrid && raisedFrom != null && sp.backupBatPercent >= raisedFrom + RESERVE_NEAR_BAND_PCT; /* MUTANT */',
    why: 'A grid reported lost with the pool one point over the raise is a notice.',
  },
  {
    id: 'f3. ★ just over any reserve',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = !onGrid && houseGridOk && sp.backupBatPercent >= (raisedFrom ?? 0) + RESERVE_NEAR_BAND_PCT; /* MUTANT */',
    why: 'The point over a reserve that is not ours loses its warning, at the owner\'s own floor too.',
  },
  {
    id: 'f7. ★ just over the raise, however low the pool is by the level ladder',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = !onGrid && houseGridOk && raisedFrom != null && sp.backupBatPercent >= raisedFrom + RESERVE_NEAR_BAND_PCT; /* MUTANT */',
    why: 'A small lift, 10 to 20: a pool at 21 % pushes nothing, and in the house without the raise it does.',
  },
  {
    id: 'f4. the band closes one point late there',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = !onGrid && houseGridOk && raisedFrom != null && sp.backupBatPercent > raisedFrom + RESERVE_NEAR_BAND_PCT; /* MUTANT */',
    why: 'Not the band of the card at the raise any more.',
  },
  {
    id: 'f5. ★ just over the raise it is a notice, however near the owner\'s floor',
    file: ALERTS,
    find: OVER,
    to: '        const overOurRaise = !onGrid && houseGridOk && raisedFrom != null; /* MUTANT */',
    why: 'Raised from 45 to 50, a pool at 51 % is six points from the owner\'s floor and pushes nothing.',
  },
  {
    id: 'f6. it names the raised reserve as the owner\'s there',
    file: ALERTS,
    find: OVER_TEXT,
    to: 'is close to the ${reserve}% reserve, which the night-charge plan raised from ${reserve}%. The panel reports the grid connected.`',
    why: 'The one figure that says how much is left above the owner\'s floor is wrong.',
  },
  // ── what the card says ──────────────────────────────────────────────────────────────────────────
  {
    id: 'e1. the notice keeps the critical\'s title',
    file: ALERTS,
    find: TITLE,
    to: "            : onGrid ? 'Backup at reserve — on grid' : 'Backup at or below reserve', /* MUTANT */",
    why: 'A notice titled as the emergency.',
  },
  {
    id: 'e4. ★ the title says what only one reading measured',
    file: ALERTS,
    find: TITLE,
    to: "            : onGrid ? 'Backup at reserve — on grid' : raisedUnmeasured ? 'Backup at raised reserve — grid flow not measured' : 'Backup at or below reserve', /* MUTANT */",
    why: 'The history and the morning digest give the title for the whole episode: "not measured, 23:01 to 05:01" of a night with 15.5 kW on the meter but for one minute.',
  },
  {
    id: 'e5. the card denies a flow the meter shows',
    file: ALERTS,
    find: NOW_CLAUSE,
    to: 'the grid connected; no flow from it is measured now.`',
    why: 'Under 25 W the main does show a flow: it is one that carries no house.',
  },
  {
    id: 'e2. it names the raised reserve as the owner\'s',
    file: ALERTS,
    find: FROM,
    to: 'reserve, which the night-charge plan raised from ${reserve}%${nearOwnerFloor',
    why: 'The one figure that says how much is left above the owner\'s floor is wrong.',
  },
  {
    id: 'e3. the warning does not say why it is one',
    file: ALERTS,
    find: NEAR_CLAUSE,
    to: '${nearOwnerFloor ? "" /* MUTANT */ : ',
    why: 'The same sentence at two levels: nothing tells the reader that the pool is near the floor.',
  },
  {
    id: 'e6. nor why a level that is low in itself is one',
    file: ALERTS,
    find: LOW_CLAUSE,
    to: "''}",
    why: 'A warning at 20 % over a floor of 10 with the words of the notice.',
  },
];

await runMutantsParallel({ name: 'mutate-held-reserve', mutants: MUTANTS, subset: SUBSET, root: REPO, fullSuite: false });
