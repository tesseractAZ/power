/**
 * reserveUndoFeatureOff.test.ts — v1.227.0: night charging is switched off (NIGHT_CHARGE_ADVISOR_ENABLED) while a reserve this add-on raised
 * stands. The actuation tick exists only while the feature is on, and changing the option restarts the add-on: until this version the raise stood,
 * and the house with it on the grid, until a person lowered it. What takes it back now is the tick that already switched the force-charge off
 * (index.ts runNightUndoTick → runReserveUndoStep), on nightChargeActuator.reserveUndoDue.
 *
 * Covered here: which records it acts on, and for how long; the walk of a switched-off night through the real decision, minute by minute, with a
 * panel and a cloud that answer as told; that it never writes over a value a person has set, nor does any other restore that comes later than its
 * moment (restoreAsksFirst); that no run of it can raise a reserve; and the wiring in index.ts (source pins). The same through index.ts itself:
 * nightFaultsEndToEnd.test.ts. Mutants: scripts/mutate-hold-faults.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decideActuation, emptyActuationState, reserveUndoDue, restoreAsksFirst, revertDueMs, revertOutstanding, revertResendOnReport, revertRetryPending,
  APPLY_MAX_RETRIES, FOREIGN_RESERVE_SETTLE_MS, RESERVE_UNDO_FEATURE_OFF_MS, REVERT_MAX_RETRIES,
  type ActuationAction, type NightActuationState,
} from '../src/nightChargeActuator.js';

const M = 60_000, H = 60 * M;
const OPEN = Date.UTC(2026, 11, 29, 6), CLOSE = OPEN + 6 * H; // 23:00 → 05:00 in Phoenix
const armed = (over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(), day: '2026-12-28', announcedAtMs: OPEN - 90 * M, targetPct: 50, windowStartMs: OPEN, windowEndMs: CLOSE,
  nextOnPeakStartMs: CLOSE + 11 * H, ...over,
});
const raised = (over: Partial<NightActuationState> = {}): NightActuationState => armed({
  applyAttemptedAtMs: OPEN, attemptBaselinePct: 16, appliedAtMs: OPEN, priorReservePct: 16, applyVerifiedAtMs: OPEN + 2 * M, ...over,
});

test('★★★ which records: a raise of ours not yet taken back, or an attempt not yet told from one that never landed; within a day of the close', () => {
  const t = OPEN + 40 * M;
  for (const [what, s, want] of [
    ['a raise that stands', raised(), true],
    ['a raise the panel has not read back', raised({ applyVerifiedAtMs: null }), true],
    ['a raise a person cancelled just before', raised({ cancelled: true }), true],
    ['an attempt the cloud never confirmed', armed({ applyAttemptedAtMs: OPEN, attemptBaselinePct: 16 }), true],
    ['a restore sent and not read back', raised({ revertedAtMs: OPEN + 30 * M }), true],
    ['a restore read back', raised({ revertedAtMs: OPEN + 30 * M, revertVerifiedAtMs: OPEN + 33 * M }), false],
    ['a reserve settled as someone else\'s', raised({ foreignSettledAtMs: OPEN + 30 * M }), false],
    ['an attempt proven never to have landed', armed({ applyAttemptedAtMs: OPEN, attemptBaselinePct: 16, attemptUnlandedAtMs: OPEN + 35 * M }), false],
    ['armed, nothing written', armed(), false],
    ['a night that rode a reserve already at the target', armed({ reserveStandingAtMs: OPEN }), false],
    ['nothing', emptyActuationState(), false],
  ] as Array<[string, NightActuationState, boolean]>) assert.equal(reserveUndoDue(s, t), want, what);
  // The bound: a day after the close, and never again.
  assert.equal(RESERVE_UNDO_FEATURE_OFF_MS, 24 * H);
  assert.equal(reserveUndoDue(raised(), CLOSE + 24 * H), true);
  assert.equal(reserveUndoDue(raised(), CLOSE + 24 * H + 1), false);
  assert.equal(revertOutstanding(raised()), true, 'the record itself stays open: with the feature on again the normal tick takes it');
  // A record without a window (none is armed so) is dated by its write.
  const bare = raised({ windowStartMs: null, windowEndMs: null, nextOnPeakStartMs: null });
  assert.deepEqual([reserveUndoDue(bare, OPEN + 24 * H), reserveUndoDue(bare, OPEN + 24 * H + 1)], [true, false]);
});

/** index.ts runReserveUndoStep and the parts of runNightActuationTickInner it reaches, on a record of its own, minute by minute: the panel's reserve
 *  moves on an accepted write unless it is told to ignore it. `on`: the normal tick instead, night charging on. Returns every write sent. */
function switchedOff(start: NightActuationState, from: number, until: number, w: {
  reserve: number; accepts?: (t: number) => boolean; takes?: (t: number) => boolean; reads?: (t: number) => boolean; person?: (t: number) => number | null; on?: boolean;
}) {
  let s = start, reserve = w.reserve;
  const writes: Array<[number, number]> = [], kinds: Array<ActuationAction['kind']> = [];
  for (let t = from; t <= until; t += M) {
    const p = w.person?.(t); if (p != null) reserve = p;
    if (!w.on && !reserveUndoDue(s, t)) continue;
    if (!w.on && s.appliedAtMs != null && !s.cancelled && s.revertedAtMs == null && t < revertDueMs(s)!) s = { ...s, cancelled: true };
    const a = decideActuation(s, t, {
      mode: w.on ? 'supervised' : 'advisory', writeReady: true, currentReservePct: w.reads?.(t) === false ? null : reserve, reserveReadAtMs: t, socCoherent: true, vitalsRed: false, gridPresent: true,
      undoOnly: !w.on,
    });
    if (a.kind !== 'none') kinds.push(a.kind);
    assert.ok(a.kind !== 'apply' && a.kind !== 'retryApply', `a raise at ${new Date(t).toISOString()}`);
    if (a.kind === 'adopt') s = { ...s, appliedAtMs: s.applyAttemptedAtMs, priorReservePct: a.priorPct };
    if (a.kind === 'foreignSeen') s = { ...s, foreignReservePct: a.pct, foreignSeenAtMs: t };
    if (a.kind === 'foreignCleared') s = { ...s, foreignReservePct: null, foreignSeenAtMs: null };
    if (a.kind === 'foreignSettled') s = { ...s, foreignSettledAtMs: t, foreignReservePct: a.pct };
    if (a.kind === 'revertVerified') s = { ...s, revertVerifiedAtMs: t };
    if (a.kind === 'revertTaken') s = { ...s, revertedAtMs: t };
    if (a.kind === 'revertFailed') s = { ...s, revertReadbackEscalated: true };
    if (a.kind === 'revert' || a.kind === 'retryRevert') {
      writes.push([t, a.restorePct]);
      const ok = w.accepts?.(t) !== false;
      if (ok && w.takes?.(t) !== false) reserve = a.restorePct;
      if (a.kind === 'retryRevert') s = { ...s, revertRetries: a.anew ? 0 : s.revertRetries + 1, revertLastAttemptMs: t };
      else if (ok) s = { ...s, revertedAtMs: t };
      else s = { ...s, revertTriedAtMs: s.revertTriedAtMs ?? t };
    }
  }
  return { s, reserve, writes, kinds };
}

test('★★★ switched off at 23:40 under the raise: taken back on the first tick, read back, and nothing after', () => {
  const at = OPEN + 40 * M;
  const r = switchedOff(raised(), at, CLOSE + 2 * H, { reserve: 50 });
  assert.deepEqual(r.writes, [[at, 16]], 'one write, at once: not at the window\'s close');
  assert.equal(r.reserve, 16);
  assert.deepEqual(r.kinds, ['revert', 'revertVerified']);
  assert.equal(reserveUndoDue(r.s, at + 5 * M), false);
  // The host was down over the close: the next morning still takes it back.
  assert.deepEqual(switchedOff(raised(), CLOSE + 5 * H, CLOSE + 8 * H, { reserve: 50 }).writes, [[CLOSE + 5 * H, 16]]);
});

test('★★★ the cloud refuses, the panel ignores, the readback is dark: the restore has here what it has with the feature on', () => {
  const at = OPEN + 40 * M;
  const refused = switchedOff(raised(), at, CLOSE, { reserve: 50, accepts: (t) => t >= at + 25 * M });
  assert.equal(refused.writes.length, 26, 'sent again each tick until the cloud takes it');
  assert.equal(refused.reserve, 16);
  const ignored = switchedOff(raised(), at, CLOSE + 3 * H, { reserve: 50, takes: () => false });
  // Three orders within ten minutes, and one every quarter of an hour after that; from the close the same again (v1.228.0: it was the first three only).
  const every = (toMin: number): number[] => [0, 5, ...Array.from({ length: Math.floor((toMin - 10) / 15) + 1 }, (_, k) => 10 + 15 * k)];
  assert.deepEqual(ignored.writes.map(([t]) => (t < CLOSE ? t - at : t - CLOSE) / M), [...every((CLOSE - at) / M - 1), ...every(3 * 60)]);
  assert.equal(ignored.kinds.filter((k) => k === 'revertFailed').length, 1, 'and that it failed is said once');
  const taken = switchedOff(raised(), at, CLOSE + 3 * H, { reserve: 50, takes: (t) => t >= at + 90 * M });
  assert.deepEqual([taken.reserve, (taken.writes.at(-1)![0] - at) / M], [16, 100], 'a panel that takes orders again has the next one within a quarter of an hour');
  // With night charging off no restore goes blind: who switched it off may have set the reserve too, and only a reading tells.
  const dark = switchedOff(raised(), at, at + 30 * M, { reserve: 50, reads: (t) => t >= at + 20 * M });
  assert.deepEqual(dark.writes, [[at + 20 * M, 16]], 'it waits for the first reading');
  assert.equal(dark.reserve, 16);
  assert.deepEqual(switchedOff(raised(), CLOSE + 10 * M, CLOSE + 40 * M, { reserve: 50, reads: () => false, on: true }).writes[0], [CLOSE + 10 * M, 16], 'the control: with it on the restore waits for none');
});

test('★★★ a reserve a person sets while ours is owed is left alone: before the switch-off, after it, while the cloud refuses, over a downtime', () => {
  const at = OPEN + 40 * M;
  for (const theirs of [10, 20, 30, 49]) {
    for (const [what, r] of [
      ['set before the switch-off', switchedOff(raised(), at, CLOSE + 2 * H, { reserve: theirs })],
      ['set while the cloud refuses', switchedOff(raised(), at, CLOSE + 2 * H, { reserve: 50, accepts: (t) => t > at + 40 * M, person: (t) => (t === at + 20 * M ? theirs : null) })],
      ['set while the add-on was down over the close', switchedOff(raised(), CLOSE + 5 * H, CLOSE + 9 * H, { reserve: theirs })],
      ['set before the first reading', switchedOff(raised(), at, CLOSE + 2 * H, { reserve: 50, reads: (t) => t > at + 5 * M, person: (t) => (t === at + 3 * M ? theirs : null) })],
    ] as Array<[string, ReturnType<typeof switchedOff>]>) {
      assert.equal(r.reserve, theirs, `${what}: ${theirs}`);
      assert.equal(r.writes.filter(([t]) => t > at + 20 * M).length, 0, `${what}: nothing is written over it`);
      assert.equal(r.kinds.at(-1), 'foreignSettled', `${what}: and that is said, once it has stood for five minutes`);
      assert.equal(reserveUndoDue(r.s, at + 4 * H), false);
    }
  }
  // Set and taken back by hand again: ours is still owed.
  const back = switchedOff(raised(), at, CLOSE, { reserve: 50, accepts: (t) => t > at + 30 * M, person: (t) => (t === at + 10 * M ? 30 : t === at + 13 * M ? 50 : null) });
  assert.ok(back.kinds.includes('foreignSeen') && back.kinds.includes('foreignCleared') && !back.kinds.includes('foreignSettled'));
  assert.equal(back.reserve, 16);
});

test('★★★ with night charging on: a restore at its moment asks nothing; one that comes later asks first', () => {
  const s = raised();
  for (const [t, over, undoOnly, asks] of [
    [CLOSE, {}, false, false], [CLOSE + FOREIGN_RESERVE_SETTLE_MS, {}, false, false], [CLOSE + FOREIGN_RESERVE_SETTLE_MS + 1, {}, false, true],
    [OPEN + H, {}, false, false], [OPEN + H, { revertTriedAtMs: OPEN + H - M }, false, true], [OPEN + H, {}, true, true],
  ] as Array<[number, Partial<NightActuationState>, boolean, boolean]>) assert.equal(restoreAsksFirst({ ...s, ...over }, t, undoOnly), asks, `${t - CLOSE} ${JSON.stringify(over)} ${undoOnly}`);
  assert.equal(restoreAsksFirst({ ...s, windowEndMs: null, nextOnPeakStartMs: null }, CLOSE + H, false), false, 'a record with no close is never late');
  // At the close it overwrites a value of the last minutes, as it always has (the wait for a second reading does not hold it).
  assert.deepEqual(switchedOff(s, CLOSE, CLOSE + H, { reserve: 30, on: true }).writes, [[CLOSE, 16]]);
  // The host was down over the close, or the cloud refused, and a person has set the reserve since: 1.226.0 wrote 16 over it.
  for (const theirs of [20, 30]) {
    assert.deepEqual(switchedOff(s, CLOSE + 3 * H, CLOSE + 6 * H, { reserve: theirs, on: true }).writes, [], '★ down');
    const refused = switchedOff(s, CLOSE, CLOSE + 6 * H, { reserve: 50, on: true, accepts: (t) => t > CLOSE + 2 * H, person: (t) => (t === CLOSE + H ? theirs : null) });
    assert.equal(refused.writes.filter(([t]) => t >= CLOSE + H).length, 0, '★ refused');
    assert.deepEqual([refused.reserve, refused.kinds.at(-1)], [theirs, 'foreignSettled']);
  }
  // With nobody's value there it goes as before: over ours, over the old one (a raise still under way), and blind.
  for (const [reserve, reads] of [[50, true], [16, true], [50, false]] as Array<[number, boolean]>) {
    assert.deepEqual(switchedOff(s, CLOSE + 3 * H, CLOSE + 3 * H + 2 * M, { reserve, on: true, reads: () => reads }).writes[0], [CLOSE + 3 * H, 16]);
  }
  // The grid's loss does not make a value someone set ours to take down.
  const cut = { mode: 'supervised' as const, writeReady: true, currentReservePct: 30, reserveReadAtMs: CLOSE + 3 * H, socCoherent: true, vitalsRed: false, gridPresent: false };
  assert.equal(decideActuation(s, CLOSE + 3 * H, cut).kind, 'foreignSeen');
  assert.equal(decideActuation(s, OPEN + H, { ...cut, currentReservePct: 50, reserveReadAtMs: OPEN + H }).kind, 'revert', 'the control: at its moment it is an abort');
});

test('★★ what is said of a restore that waits: with night charging off, sent once the panel reads the raise, and only then', () => {
  const s = raised({ cancelled: true, revertTriedAtMs: OPEN + H });
  for (const [live, off, on] of [[50, 'sends', 'sends'], [null, 'raise', 'sends'], [30, null, 'sends']] as Array<[number | null, string | null, string]>) {
    const say = (undoOnly: boolean) => (revertRetryPending(s, live, true, OPEN + 2 * H, undoOnly) ? 'sends' : revertResendOnReport(s, live, true, OPEN + 2 * H, undoOnly));
    assert.deepEqual([say(true), say(false)], [off, on], String(live));
  }
  assert.equal(revertResendOnReport(s, null, false, OPEN + 2 * H, true), 'raise', 'the panel not even listed');
  assert.equal(revertResendOnReport(s, null, false, OPEN + 2 * H, false), 'listed');
});

test('★★★ the grid back before the abort\'s order was confirmed: the night goes on, whatever became of that order', () => {
  const t = OPEN + 2 * H;
  const s = raised({ revertGridLossAbort: true, revertTriedAtMs: t - M });
  const tick = (gridPresent: boolean | null, live: number) => decideActuation(s, t, { mode: 'supervised', writeReady: true, currentReservePct: live, reserveReadAtMs: t, socCoherent: true, vitalsRed: false, gridPresent }).kind;
  assert.equal(tick(false, 16), 'revertTaken', 'the grid still out: the restore took');
  assert.equal(tick(null, 16), 'revertTaken');
  assert.equal(tick(true, 16), 'none', '★ back: not told as a night ended by an outage that is over');
  assert.equal(tick(true, 50), 'none');
  assert.equal(tick(false, 50), 'revert');
});

test('★★★ an attempt never confirmed: taken back once the panel reads the target, else nothing is written', () => {
  const at = OPEN + 40 * M;
  const tried = armed({ applyAttemptedAtMs: OPEN + 30 * M, attemptBaselinePct: 16 });
  const landed = switchedOff(tried, at, at + H, { reserve: 50 });
  assert.deepEqual(landed.kinds, ['adopt', 'revert', 'revertVerified']);
  assert.equal(landed.reserve, 16);
  assert.deepEqual(switchedOff(tried, at, at + H, { reserve: 16 }).writes, [], 'it never landed: nothing of ours is there');
  assert.deepEqual(switchedOff(tried, at, at + H, { reserve: 30 }).writes, [], 'neither value: someone else\'s');
});

test('★★★ a reserve someone else set stays: a night settled as theirs, and a record older than a day after its close', () => {
  const at = OPEN + 40 * M;
  assert.deepEqual(switchedOff(raised({ foreignSettledAtMs: at - M }), at, CLOSE + H, { reserve: 30 }).writes, []);
  // Orders that never landed, the feature switched off, and a 50 a person sets days later: not ours, though it reads what the orders asked for.
  assert.deepEqual(switchedOff(armed({ applyAttemptedAtMs: OPEN + 30 * M, attemptBaselinePct: 16, attemptUnlandedAtMs: OPEN + 36 * M }), at, CLOSE + 20 * H, { reserve: 50 }).writes, []);
  assert.deepEqual(switchedOff(raised(), CLOSE + 24 * H + M, CLOSE + 30 * H, { reserve: 50 }).writes, [], 'switched off for days: a 50 on the panel may be a person\'s');
});

test('★★★ no run of it raises a reserve: every record of a night, every reading, switched off', () => {
  let looked = 0;
  for (const attempted of [null, OPEN]) for (const appliedAt of [null, OPEN]) for (const verified of [null, OPEN + M]) for (const reverted of [null, OPEN + 30 * M])
    for (const retries of [0, APPLY_MAX_RETRIES]) for (const prior of [16, null, 7, 55]) for (const requested of [null, 50]) for (const target of [50, 40])
      for (const t of [OPEN - M, OPEN, OPEN + 10 * M, OPEN + 40 * M, CLOSE, CLOSE + H]) for (const reads of [null, 0, 7, 16, 30, 40, 50, 55]) {
        const s = armed({
          targetPct: target, requestedPct: requested, applyAttemptedAtMs: attempted, attemptBaselinePct: attempted == null ? null : prior, appliedAtMs: appliedAt,
          priorReservePct: appliedAt == null ? null : prior, applyVerifiedAtMs: verified, revertedAtMs: reverted, applyRetries: retries, cancelled: true,
        } as Partial<NightActuationState>);
        if (!reserveUndoDue(s, t)) continue;
        looked++;
        const a = decideActuation(s, t, { mode: 'advisory', writeReady: true, currentReservePct: reads, reserveReadAtMs: t, socCoherent: true, vitalsRed: false, gridPresent: true, undoOnly: true });
        assert.notEqual(a.kind, 'apply');
        // And nothing at all is written on no reading, or over a value that is none of ours.
        if (a.kind === 'revert' || a.kind === 'retryRevert') assert.ok(reads === target || reads === prior || (requested != null && reads != null && prior != null && reads > prior && reads <= requested), `${a.kind} over ${reads}: ${JSON.stringify(s)}`);
        // Only a record whose own prior is no reserve (none is written so) gets as far as a re-issue: index.ts refuses it (below).
        if (a.kind === 'retryApply') assert.ok(prior == null || prior < 10 || prior > 50, JSON.stringify(s));
        if (a.kind === 'revert' || a.kind === 'retryRevert') assert.ok(a.restorePct === prior, 'only ever back to what it was');
      }
  assert.ok(looked > 5_000, String(looked));
});

test('★★★ SOURCE PIN: the tick that runs with the feature off, its order, and its refusal of any raise', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const step = idx.slice(idx.indexOf('async function runReserveUndoStep('), idx.indexOf('async function runNightUndoTick('));
  assert.ok(step.includes('  if (!reserveUndoDue(s, Date.now())) {\n'));
  assert.ok(step.includes('if (s.appliedAtMs != null && !s.cancelled && s.revertedAtMs == null && (closeMs == null || Date.now() < closeMs)) {\n    persistNightActuation({ ...s, cancelled: true });'), 'its restore is due now, as by a cancel: a night that had closed was not cancelled');
  assert.ok(step.includes('await runNightActuationTickInner({ undoOnly: true });'));
  const tick = idx.slice(idx.indexOf('async function runNightUndoTick('), idx.indexOf('const forceChargeSafetyTick = setInterval('));
  // The limit after the reserve step: that one ends the night, and only an ended night gives the limit back (nightForceCharge.ts, step 3).
  const order = ['if (nightActuationInFlight) return;', 'await runTrailingLegTick(true);', 'await runForceChargeTick({ forceDisabled: true });', 'await runReserveUndoStep();',
    'if (!forceChargeInFlight(nightActuationMem) && ceilingUndoDue(nightActuationMem, Date.now())) {', 'nightActuationInFlight = false;'].map((x) => tick.indexOf(x));
  assert.ok(order.every((x, i) => x > 0 && (i === 0 || x > order[i - 1])), String(order));
  // Neither force-charge step may start one: a night that rode a standing reserve is not cancelled here.
  assert.equal(tick.match(/runForceChargeTick\(/g)?.length, 2);
  assert.equal(tick.match(/runForceChargeTick\(\{ forceDisabled: true \}\)/g)?.length, 2);
  // Each in its own try: an OFF that throws does not keep the restore from going.
  assert.equal(tick.match(/\n +try \{ await [^\n]+\}\n +catch \(e: any\)/g)?.length, 4);
  assert.ok(idx.includes("    mode: opts.undoOnly ? 'advisory' : NIGHT_CHARGE_MODE,\n    undoOnly: undone,\n") && idx.includes('  const undone = nightUndone(state, nowMs, opts.undoOnly !== true);'));
  // Neither setting is taken back on an answer from before this process: the switch-off restarted it.
  assert.ok(idx.includes("    typeof sp?.backupReserveSoc === 'number' && !(opts.undoOnly && shp2 != null && answerOfBeforeStart(shp2.sn, nowMs)) ? sp.backupReserveSoc : null;"));
  assert.ok(idx.includes('  return readBeforeWrite(store.settingsReadAtMs(sn), PROCESS_BOOT_MS, nowMs);'));
  assert.equal(idx.match(/ceilingReadbackPct: typeof sp\?\.forceChargeCeilingSoc === 'number' && !\((?:opts\.forceDisabled|undoOnly) && answerOfBeforeStart\(shp2\.sn, nowMs\)\)/g)?.length, 2);
  assert.ok(idx.includes('    undoOnly: opts.forceDisabled === true,') && idx.includes('    undoOnly, // v1.227.0'), 'the limit, on either leg');
  assert.ok(idx.includes("  if (opts.undoOnly && (action.kind === 'apply' || action.kind === 'retryApply')) return;"));
  const inner = idx.slice(idx.indexOf('async function runNightActuationTickInner('));
  assert.ok(inner.indexOf('if (opts.undoOnly &&') < inner.indexOf('setBackupReserveSoc({'), 'ahead of every write');
});
