#!/usr/bin/env node
/**
 * mutate-hold-faults.mjs — faults around a reserve the night charge raised, or did not get to raise, and one of the alert history (v1.227.0).
 *
 * WHY COMMITTED: each is a term somebody could take out as redundant, and none of them shows on an ordinary night. (a) What a projection is measured
 * against under a raise: the owner's floor, never our own instruction. (b) From when a write is ours: the reading that shows it, not the tick that
 * stamps it, and never from an order that is proven not to have landed. (c) That a charge which never started is said, once, on every leg, in words that
 * hold. (d) That a raise is taken back with night charging switched off, that nothing is raised then, and that a restore which comes late asks whose value
 * it would write over. (e) That a history row whose level is not that of its first reading says so. (f) That the panel's own force-charge ceiling goes back
 * with it, and only the night's own. (g) That a restore the cloud never confirmed is told by the panel's own reading. (h) What a record still says of the
 * reserve with night charging off. (j) The card on a night whose write never held. (k) A night that was ended by the switch and is taken up again, an
 * evening right after a start, and words that must not outlive their moment.
 *
 *   node scripts/mutate-hold-faults.mjs
 *
 * ★ Anchor-asserted; every mutant runs in its own copy of the tree (scripts/lib/mutateParallel.mjs).
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMutantsParallel } from './lib/mutateParallel.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const ACT = resolve(SERVER, 'src/nightChargeActuator.ts');
const IDX = resolve(SERVER, 'src/index.ts');
const CYC = resolve(SERVER, 'src/chargeCycle.ts');
const NOTIFY = resolve(SERVER, 'src/notify.ts');
const ANA = resolve(SERVER, 'src/analytics.ts');
const MQTT = resolve(SERVER, 'src/mqttDiscovery.ts');
const MON = resolve(SERVER, 'src/alertMonitor.ts');
const HIST = resolve(SERVER, 'src/clearedHistory.ts');
const WEB_HIST = resolve(REPO, 'web/src/pages/clearedHistoryModel.ts');
const WEB_NIGHT = resolve(REPO, 'web/src/cards/nightChargeText.ts');
const WEB_CARD = resolve(REPO, 'web/src/cards/NightChargeCard.tsx');
const FORCE = resolve(SERVER, 'src/nightForceCharge.ts');
const SUBSET = [
  'test/heldFloorReaders.test.ts', 'test/ownerFloorAttribution.test.ts', 'test/chargeCycle.test.ts', 'test/lineNightUnheld.test.ts',
  'test/reserveUndoFeatureOff.test.ts', 'test/alertHistoryWorst.test.ts', 'test/clearedHistory.test.ts', 'test/clearedHistoryWeb.test.ts',
  'test/nightFaultsEndToEnd.test.ts', 'test/nightForceCharge.test.ts', 'test/chargeCardCancel.test.ts', 'test/cancelDuringWrite.test.ts',
  'test/onPeakGuard.test.ts', 'test/readBeforeWrite.test.ts', 'test/shp2ReadbackFreshness.test.ts', 'test/nightChargeExpectedBuy.test.ts',
  'test/eveningNotice.test.ts',
];

const AS_READ = '  return attemptAdoptable(state, liveReservePct, nowMs) ? { ...state, appliedAtMs: state.applyAttemptedAtMs, priorReservePct: state.attemptBaselinePct } : state;';
const FLOOR_OR = 'export function ownerFloorOr<T>(livePct: number | null | undefined, fallback: T): number | T { return getOwnerReserveFloorPct() ?? livePct ?? fallback; }';
const UNDO_FROM = '  const from = writeWindowEndMs(s) ?? s.appliedAtMs ?? s.applyAttemptedAtMs;';
const UNDO_BOUND = '  return from != null && nowMs <= from + RESERVE_UNDO_FEATURE_OFF_MS;';
const UNDO_DUE = '  return s.day != null && revertOutstanding(s) && undoStillOurs(s, nowMs);';
const DUE_GRACE = '  if (leg.applyAttemptedAtMs != null && nowMs - leg.applyAttemptedAtMs < APPLY_VERIFY_AFTER_MS) return false;';
const DUE_BOUND = '  return applyWindowPassed(leg, nowMs) && !(leg.windowEndMs != null && nowMs > leg.windowEndMs + MISSED_APPLY_SAY_FOR_MS);';
const WINDOW_PASSED = '  return s.windowStartMs != null && nowMs > s.windowStartMs + APPLY_LATE_MS;';
const STATE_LINE = "  if (applyWindowPassed(s, nowMs)) return s.applyAttemptedAtMs == null ? 'missed' : 'unconfirmed'; // v1.227.0 — 'armed' until then only";
const WORST_SET = "      if (worseReading(a, existing.worst?.alert ?? existing.openingAlert ?? existing.alert)) existing.worst = { alert: { ...a }, atMs: now }; // v1.227.0";
const WORSE_TIE = '  return ALARM_PRIORITY_ORDER.indexOf(priorityOf(a)) < ALARM_PRIORITY_ORDER.indexOf(priorityOf(than));';
const RECORDED = '        const recordedAlert = peak !== opening.severity || t.worst != null ? { ...opening, severity: peak, priority: t.worst?.alert.priority } : opening;';
const PEAK_AS = '          ...(t.worst != null ? { peakAs: { title: t.worst.alert.title, detail: t.worst.alert.detail, atMs: t.worst.atMs } } : {}), // v1.227.0';
const CANCEL_NOW = '    persistNightActuation({ ...s, cancelled: true });';
const UNDO_CALL = '    try { await runReserveUndoStep(); }';
const LIMIT_CALL = '    if (!forceChargeInFlight(nightActuationMem) && ceilingUndoDue(nightActuationMem, Date.now())) {';
const LIMIT_DUE = '  return ceilingRestorePending(s) && undoStillOurs(s, nowMs);';
const TAKEN_ASK = "    if (!abortOver && restoreTaken(state, opts.currentReservePct, opts.reserveReadAtMs)) return { kind: 'revertTaken' };";
const ASKS_FIRST = '  return undoOnly || s.revertTriedAtMs != null || (dueAt != null && nowMs - dueAt > FOREIGN_RESERVE_SETTLE_MS);';
const IN_FORCE = '  return featureOn || reserveUndoDue(s, nowMs) ? s : emptyActuationState();';
const NOT_LANDED = '  if (state.attemptUnlandedAtMs != null && nowMs != null && closeMs != null && nowMs >= closeMs) return false;';
const CANCEL_IF = '  if (s.appliedAtMs != null && !s.cancelled && s.revertedAtMs == null && (closeMs == null || Date.now() < closeMs)) {';
const LIMIT_SPENT = "    if (spent && !(undone && lastOrder != null && nowMs - lastOrder >= FORCE_CHARGE_OFF_PERSIST_EVERY_MS)) return { kind: 'none' };";
const LEAD_IF = "  if (mode === 'advisory' || a?.writeNeverHeld == null || a.windowEndMs == null || a.windowEndMs !== planEndMs || !actuationBannerVisible(a, nowMs)) return null;";
const UNDONE = '  return s.switchedOffAtMs != null && dueAt != null && nowMs < dueAt;';
const LIMIT_UNDONE = '    const undone = o.undoOnly === true || (s.switchedOffAtMs != null && s.appliedAtMs != null && undoStillOurs(s, nowMs)); // a night that raised nothing has set no limit';
const NIGHT_OPEN = '    if (lastNight != null && nowMs - PROCESS_BOOT_MS < OPEN_NIGHT_WAIT_MS && nowMin < deferUntilMin) {';
const CANCEL_CARD = '  dropMissedApplyCard(announcing != null ? replaced : s);';
const OFF_CARD = '    if (!undoneMissedCardDropped) dropMissedApplyCard(nightActuationMem);';
const TAKEN_TIME = '  return s.revertTriedAtMs != null && readAtMs != null && readAtMs > s.revertTriedAtMs';
const TAKEN_VALUE = '    && liveReservePct != null && liveReservePct === s.priorReservePct && s.priorReservePct !== s.targetPct;';

const MUTANTS = [
  // ── (a) what a projection is measured against ────────────────────────────────────────
  {
    id: 'a1. ★★★ the panel\'s reading goes before the owner\'s floor',
    file: ACT,
    find: FLOOR_OR,
    to: 'export function ownerFloorOr<T>(livePct: number | null | undefined, fallback: T): number | T { return livePct ?? getOwnerReserveFloorPct() ?? fallback; } /* MUTANT */',
    why: 'Under a raise the panel reads our 50: every projection is measured against it again.',
  },
  {
    id: 'a2. ★★ the runtime alert is gated on the raise',
    file: ANA,
    find: '  const reserveForGate = ownerFloorOr(shp2?.projection.backupReserveSoc, RESERVE_FALLBACK_PCT); // v1.227.0 — the owner\'s, as the runway\'s',
    to: '  const reserveForGate = shp2?.projection.backupReserveSoc ?? RESERVE_FALLBACK_PCT; /* MUTANT */',
    why: '58 falling to 30 "reaches the reserve" of a house that keeps 16.',
  },
  {
    id: 'a3. ★★★ the runtime alert is worded, and hidden, on the raise',
    file: ANA,
    find: '      const reserve = ownerFloorOr(sp.backupReserveSoc, RESERVE_FALLBACK_PCT);',
    to: '      const reserve = sp.backupReserveSoc ?? RESERVE_FALLBACK_PCT; /* MUTANT */',
    why: 'With the pool under our raise the alert that the pool reaches the owner\'s floor does not come at all.',
  },
  {
    id: 'a4. ★★ the day forecast on the raise',
    file: ANA,
    find: '  const reserveSoc = ownerFloorOr(shp2?.projection.backupReserveSoc, RESERVE_FALLBACK_PCT); // v1.227.0 — never the night charge\'s raise',
    to: '  const reserveSoc = shp2?.projection.backupReserveSoc ?? RESERVE_FALLBACK_PCT; /* MUTANT */',
    why: '"Reserve floor 50%", "Tight" and "Projected battery dip below reserve" for the hours of a hold.',
  },
  {
    id: 'a5. ★ the dispatch plan on the raise',
    file: ANA,
    find: '  const reservePct = ownerFloorOr(shp2?.projection.backupReserveSoc, 15);',
    to: '  const reservePct = shp2?.projection.backupReserveSoc ?? 15; /* MUTANT */',
    why: 'The plan keeps for the evening what the raise is there to be used for then.',
  },
  {
    id: 'a6. the recommender on the raise',
    file: IDX,
    find: '    reserveFloorPct: ownerFloorOr(sp.backupReserveSoc, MPC_RESERVE_FALLBACK_PCT), // v1.227.0',
    to: '    reserveFloorPct: sp.backupReserveSoc ?? MPC_RESERVE_FALLBACK_PCT, /* MUTANT */',
    why: 'It recommends a night on a floor the owner does not have.',
  },
  {
    id: 'a7. the lighting posture on the raise',
    file: MQTT,
    find: '        reservePct: ownerFloorOr(shp2?.projection.backupReserveSoc, null), // v1.227.0 — the runway\'s floor, not our raise',
    to: '        reservePct: shp2?.projection.backupReserveSoc ?? null, /* MUTANT */',
    why: 'The house goes to its conserve scene for a charge.',
  },
  {
    id: 'a8. ★★ the main thread keeps the floor of the last charge write',
    file: IDX,
    find: '  setOwnerReserveFloorPct(ownerReserveFloorPct(nightRecord(), live, Date.now()));',
    to: '  /* MUTANT */',
    why: 'What an owner sets by day is not seen by the plan, the recommender and the lights until the next night.',
  },
  // ── (b) from when a write is ours ────────────────────────────────────────────────────
  {
    id: 'b1. ★★★ a write whose confirmation was lost is not ours before the tick that stamps it',
    file: ACT,
    find: AS_READ,
    to: '  return state; /* MUTANT */',
    why: 'For up to a minute our raise is the owner\'s floor: an alert evaluated then is the false critical.',
  },
  {
    id: 'b2. ★★ ours, but with no owner\'s floor beside it',
    file: ACT,
    find: AS_READ,
    to: '  return attemptAdoptable(state, liveReservePct, nowMs) ? { ...state, appliedAtMs: state.applyAttemptedAtMs } : state; /* MUTANT */',
    why: 'Raised from nothing: the floor falls back to the panel\'s reading.',
  },
  {
    id: 'b3. ★★ the owner\'s floor is read off the bare record',
    file: ACT,
    find: '  const s = asReadByPanel({ applyAttemptedAtMs: null, attemptBaselinePct: null, ...state }, liveReservePct, nowMs); // v1.227.0',
    to: '  const s = state; /* MUTANT */',
    why: 'Posture and hold say raised, the floor says 50.',
  },
  {
    id: 'b4. ★★ the posture is read off the bare record',
    file: IDX,
    find: '  return isReserveArbitrageRaised(asReadByPanel(s, liveReservePct, nowMs)) || isRevertSettling(s, liveReservePct, nowMs);',
    to: '  return isReserveArbitrageRaised(s) || isRevertSettling(s, liveReservePct, nowMs); /* MUTANT */',
    why: 'The card at the raise is the one of the owner\'s floor until the next tick.',
  },
  {
    id: 'b5. ★★ the hold is read off the bare record',
    file: IDX,
    find: '  setChargeWriteHold(chargeWriteHold(asReadByPanel(nightRecord(), live, Date.now())));',
    to: '  setChargeWriteHold(chargeWriteHold(nightRecord())); /* MUTANT */',
    why: 'The money detectors and the held-reserve card do not know the raise for as long.',
  },
  {
    id: 'b6. ★★★ an order proven not to have landed is ours once a person sets its value',
    file: ACT,
    find: NOT_LANDED,
    to: '  /* MUTANT */',
    why: 'Set to 50 by hand the next noon, the reserve is taken for the night\'s write and set back to 16 within two minutes.',
  },
  {
    id: 'b7. ★★ and from the first old reading on, not from the close',
    file: ACT,
    find: NOT_LANDED,
    to: '  if (state.attemptUnlandedAtMs != null) return false; /* MUTANT */',
    why: 'An order that lands late in its own night is not adopted: the raise stands with nobody to take it back.',
  },
  // ── (c) a charge that never started ──────────────────────────────────────────────────
  {
    id: 'c1. ★★★ an attempt the cloud never confirmed is not said',
    file: CYC,
    find: DUE_GRACE,
    to: '  if (leg.applyAttemptedAtMs != null) return false; /* MUTANT */',
    why: 'A cloud that refuses every order of the first half hour: no charge, and no word.',
  },
  {
    id: 'c2. ★★ said before the last attempt had its readback',
    file: CYC,
    find: DUE_GRACE,
    to: '  /* MUTANT */',
    why: 'A write that landed with its confirmation lost is told as one that did not.',
  },
  {
    id: 'c3. ★★★ the ordinary overnight charge says nothing again',
    file: CYC,
    find: DUE_BOUND,
    to: "  return applyWindowPassed(leg, nowMs) && (forceChargeLineNightPct(leg) != null || leg.leg === 'backup' || leg.windowKind !== 'overnight') && !(leg.windowEndMs != null && nowMs > leg.windowEndMs + MISSED_APPLY_SAY_FOR_MS); /* MUTANT */",
    why: 'The commonest night of all is the one with no word.',
  },
  {
    id: 'c4. ★ said however long ago',
    file: CYC,
    find: DUE_BOUND,
    to: '  return applyWindowPassed(leg, nowMs); /* MUTANT */',
    why: 'An add-on that was down for a week opens with last Monday\'s charge.',
  },
  {
    id: 'c5. the apply window ends one tick early',
    file: CYC,
    find: WINDOW_PASSED,
    to: '  return s.windowStartMs != null && nowMs >= s.windowStartMs + APPLY_LATE_MS; /* MUTANT */',
    why: 'Told as missed on the minute the write may still go.',
  },
  {
    id: 'c6. ★★ the status goes on saying "armed" of an attempt',
    file: CYC,
    find: STATE_LINE,
    to: "  if (applyWindowPassed(s, nowMs) && s.applyAttemptedAtMs == null) return 'missed'; /* MUTANT */",
    why: '"Supervised write armed" at 03:00, of a write that can no longer go.',
  },
  {
    id: 'c7. ★ an attempt is told as a charge with no write',
    file: CYC,
    find: "  if (leg.applyAttemptedAtMs != null) return 'the EcoFlow cloud did not confirm the reserve write';",
    to: '  /* MUTANT */',
    why: '"No write was issued" of a night with six orders.',
  },
  {
    id: 'c8. ★ nothing is left to cancel of an attempt',
    file: CYC,
    find: '  return { writeNeverHeld: { text, cancel: !over, lead } };',
    to: '  return { writeNeverHeld: { text, cancel: false, lead } }; /* MUTANT */',
    why: 'It can still read back at 02:00 and hold the house on the grid until the close.',
  },
  {
    id: 'c9. ★★ the push says "Nothing was written" of an attempt',
    file: NOTIFY,
    find: '    if (o.attempted !== true) return plain;',
    to: '    return plain; /* MUTANT */',
    why: 'It may have landed: that is what the cloud did not say.',
  },
  {
    id: 'c10. its title says the charge did not start',
    file: NOTIFY,
    find: '      title: titled(verb),',
    to: "      title: titled('did not start'), /* MUTANT */",
    why: 'Title and body of one push disagree.',
  },
  {
    id: 'c11. ★ the banner keeps the armed words',
    file: WEB_NIGHT,
    find: '  if (a.writeNeverHeld != null) return',
    to: '  if (false as boolean && a.writeNeverHeld != null) /* MUTANT */ return',
    why: 'The push says it has not started, the card that it is armed.',
  },
  {
    id: 'c12. ★ the status route does not send them',
    file: IDX,
    find: '      ...writeNeverHeldStatus(nightActuationMem, Date.now(), freshReserveReadingPct(Date.now()), nightChargeEnabled),',
    to: '      /* MUTANT */',
    why: 'The card has the words and never gets them.',
  },
  {
    id: 'c13. ★ a panel nobody could read is told as one whose figures contradict each other',
    file: CYC,
    find: "  if (ctx.panelRead === false) return 'the panel could not be read';",
    to: '  /* MUTANT */',
    why: 'With no answer every figure is null, and null fails the coherence check too: the person looks for a fault in the battery.',
  },
  {
    id: 'c14. ★ the step does not say that the panel was not read',
    file: IDX,
    find: '      panelRead: sp != null,',
    to: '      /* MUTANT */',
    why: 'The words exist, and no night ever gets them.',
  },
  {
    id: 'c15. ★★ a night the add-on was down for is told by what it reads now',
    file: CYC,
    find: '  if (ctx.startedAtMs != null && leg.windowStartMs != null && ctx.startedAtMs > leg.windowStartMs + APPLY_LATE_MS - MISSED_APPLY_START_GRACE_MS) {',
    to: '  if ((false as boolean) && ctx.startedAtMs != null) { /* MUTANT */',
    why: '"The panel could not be read" of a night the host was off for: the panel has only not answered in the first minute.',
  },
  {
    id: 'c16. an add-on that started in the last two minutes of the half hour counts as one that was there',
    file: CYC,
    find: ' + APPLY_LATE_MS - MISSED_APPLY_START_GRACE_MS) {',
    to: ' + APPLY_LATE_MS) { /* MUTANT */',
    why: 'It had no first reading and no tick in it.',
  },
  {
    id: 'c17. ★★ a reserve that stood where the write would have put it is told as a charge that failed',
    file: IDX,
    find: '    nothingToRaise = nothingWasToRaise(leg, seen);',
    to: '    /* MUTANT */',
    why: 'The owner\'s own 50: "tonight\'s charge did not start", of a night on which nothing was to be raised.',
  },
  {
    id: 'c18. ★★ with no reading of the panel it is said that the charge has not started',
    file: NOTIFY,
    find: "  const verb = o.reservePct == null ? 'is not confirmed' : pastClose ? 'did not start' : 'has not started';",
    to: "  const verb = pastClose ? 'did not start' : 'has not started'; /* MUTANT */",
    why: 'It may be under way: that is what nobody knows.',
  },
  {
    id: 'c19. ★ inside the window the write is said to be taken back at once',
    file: NOTIFY,
    find: `    const then = pastClose ? "the write counts as the add-on's own and is taken back at once"`,
    to: `    const then = (true as boolean) /* MUTANT */ ? "the write counts as the add-on's own and is taken back at once"`,
    why: 'Before the close it is the night\'s charge, late: it goes ahead.',
  },
  {
    id: 'c20. ★★ the card says it has not started where the panel is not read, or reads the raise',
    file: CYC,
    find: "${reservePct == null || reservePct === s.targetPct ? 'is not confirmed' : over",
    to: '${/* MUTANT */ over',
    why: '"The charge has not started" over a reserve that reads 50.',
  },
  {
    id: 'c21. ★ a Cancel past the close',
    file: CYC,
    find: '  return { writeNeverHeld: { text, cancel: !over, lead } };',
    to: '  return { writeNeverHeld: { text, cancel: true, lead } }; /* MUTANT */',
    why: 'The night is over: what reads back then is taken back at once.',
  },
  {
    id: 'c22. ★★ the card in Home Assistant stays when the charge starts after all',
    file: IDX,
    find: '    dropMissedApplyCard(nightActuationMem);\n',
    to: '    /* MUTANT */\n',
    why: '"Tonight\'s charge has not started" beside a charge that runs.',
  },
  {
    id: 'c23. ★★ and through every night after it',
    file: IDX,
    find: '    if (open && latched()) dropMissedApplyCard(before);',
    to: '    /* MUTANT */',
    why: '"Tonight\'s" of a night three days ago, until somebody dismisses it.',
  },
  {
    id: 'c24. ★ the ledger keeps it as a charge that never started',
    file: IDX,
    find: "      ...(nightActuationMem.missedApplyPushedAtMs != null ? { arm_disposition: 'read back late — the EcoFlow cloud had not confirmed the reserve write' } : {}),",
    to: '      /* MUTANT */',
    why: 'Its energy is on the same row.',
  },
  // ── (d) night charging switched off ──────────────────────────────────────────────────
  {
    id: 'd1. ★★★ the raise stands with night charging switched off',
    file: IDX,
    find: UNDO_CALL,
    to: '    try { await Promise.resolve(); /* MUTANT */ }',
    why: 'The house on the grid at 39.5¢ from 16:00, and nothing in the add-on that would ever change it.',
  },
  {
    id: 'd2. ★★ it waits for the window\'s close',
    file: IDX,
    find: CANCEL_NOW,
    to: '    /* MUTANT */',
    why: 'Switched off at 23:40, the charge goes on until 05:00.',
  },
  {
    id: 'd3. ★★★ the undo runs under the night\'s own mode',
    file: IDX,
    find: "    mode: opts.undoOnly ? 'advisory' : NIGHT_CHARGE_MODE,",
    to: '    mode: NIGHT_CHARGE_MODE, /* MUTANT */',
    why: 'A tick that may raise, with the feature off.',
  },
  {
    id: 'd4. ★★★ a re-issue of the raise is not refused',
    file: IDX,
    find: "  if (opts.undoOnly && (action.kind === 'apply' || action.kind === 'retryApply')) return; // a raise, first or again: never with the feature off",
    to: '  /* MUTANT */',
    why: 'The one path to a raise that the mode does not close.',
  },
  {
    id: 'd5. ★★★ a record of any age is taken back',
    file: ACT,
    find: UNDO_BOUND,
    to: '  return from != null; /* MUTANT */',
    why: 'Night charging off for months, a 50 a person set since: overwritten on the first minute of an update.',
  },
  {
    id: 'd6. ★ the day is counted from the write',
    file: ACT,
    find: UNDO_FROM,
    to: '  const from = s.appliedAtMs ?? s.applyAttemptedAtMs; /* MUTANT */',
    why: 'Another bound than the one said.',
  },
  {
    id: 'd7. ★★ an attempt never confirmed is left alone',
    file: ACT,
    find: UNDO_DUE,
    to: '  return s.day != null && s.appliedAtMs != null && revertOutstanding(s) && undoStillOurs(s, nowMs); /* MUTANT */',
    why: 'It landed, its confirmation was lost, and the switch went off before the reading: raised for good.',
  },
  {
    id: 'd8. ★ a restore that read back is not the end',
    file: ACT,
    find: UNDO_DUE,
    to: '  return s.day != null && undoStillOurs(s, nowMs); /* MUTANT */',
    why: 'The undo runs on a night that is over, and on one that only armed.',
  },
  {
    id: 'd9. ★ the reserve comes down before the force-charge goes off',
    file: IDX,
    find: "    // v1.189.0 — a trailing leg's OFF (chargeCycle.ts), which only ever switches off.\n    if (nightCycleTrailing",
    to: "    await runReserveUndoStep(); /* MUTANT */\n    if (nightCycleTrailing",
    why: 'As at a close: the Cores go on charging from the grid for as long as the restore takes.',
  },
  {
    id: 'd10. ★★★ the undo does not ask whose value it writes over',
    file: ACT,
    find: ASKS_FIRST,
    to: '  return s.revertTriedAtMs != null || (dueAt != null && nowMs - dueAt > FOREIGN_RESERVE_SETTLE_MS); /* MUTANT */',
    why: 'Switched off and set to 30 by hand in the same minute: the 30 is overwritten with 16.',
  },
  {
    id: 'd11. ★★★ nor does a restore that was refused before',
    file: ACT,
    find: ASKS_FIRST,
    to: '  return undoOnly || (dueAt != null && nowMs - dueAt > FOREIGN_RESERVE_SETTLE_MS); /* MUTANT */',
    why: 'Stuck at 50 after a cancel, a person sets 20: the next order writes 16 over it.',
  },
  {
    id: 'd12. ★★★ nor one that comes after a stop of the add-on',
    file: ACT,
    find: ASKS_FIRST,
    to: '  return undoOnly || s.revertTriedAtMs != null; /* MUTANT */',
    why: 'Back at noon, it writes over what was set at eight.',
  },
  {
    id: 'd13. ★★ with night charging off a restore goes on no reading at all',
    file: ACT,
    find: "      if (opts.undoOnly === true && !isReserveSetting(opts.currentReservePct)) return { kind: 'none' };",
    to: '      /* MUTANT */',
    why: 'What it would write over is not known, and nothing presses: the owner has just been at the settings.',
  },
  {
    id: 'd14. ★★ a value seen once and gone again is kept as the first of two sightings',
    file: ACT,
    find: '      const theirs = foreignStep(state, opts.currentReservePct, nowMs);',
    to: '      const theirs = isForeignReserveReading(state, opts.currentReservePct) ? foreignStep(state, opts.currentReservePct, nowMs) : null; /* MUTANT */',
    why: 'Its next single sighting settles the night as somebody else\'s, and our raise stands.',
  },
  {
    id: 'd15. ★★★ an answer from before the switch counts as the panel\'s own of now',
    file: IDX,
    find: ' && !(opts.undoOnly && shp2 != null && answerOfBeforeStart(shp2.sn, nowMs)) ? sp.backupReserveSoc : null;',
    to: ' ? sp.backupReserveSoc : null; /* MUTANT */',
    why: 'It shows our 50 where a person has set 30 since.',
  },
  {
    id: 'd16. ★★ the pause from the raise is forgotten with the restart',
    file: IDX,
    find: '  if (raisedAt != null && Date.now() - raisedAt < NIGHT_RESERVE_COOLDOWN_MS) return;',
    to: '  /* MUTANT */',
    why: 'A restore sent a minute behind the raise can be carried out ahead of it, and be read back as done.',
  },
  {
    id: 'd17. ★ a night whose close has passed is told as cancelled',
    file: IDX,
    find: CANCEL_IF,
    to: '  if (!s.cancelled && s.revertedAtMs == null) { /* MUTANT */',
    why: 'It ran to its end; only its restore is owed.',
  },
  {
    id: 'd18. ★ so is one that an outage ended',
    file: IDX,
    find: CANCEL_IF,
    to: '  if (!s.cancelled && (closeMs == null || Date.now() < closeMs)) { /* MUTANT */',
    why: 'Its reserve is back already, and the message about it names the outage.',
  },
  {
    id: 'd19. ★★ a page says that the restore is being sent again where it waits for a reading',
    file: ACT,
    find: '    if (undoOnly && !readsOwnRaise(s, liveReservePct)) return false;',
    to: '    /* MUTANT */',
    why: 'With night charging off none goes on no reading.',
  },
  {
    id: 'd20. ★ and does not say what it waits for',
    file: ACT,
    find: "  if (undoOnly && s.appliedAtMs != null && s.revertedAtMs == null) return isReserveSetting(s.priorReservePct) ? 'raise' : null;",
    to: '  /* MUTANT */',
    why: '"Once the panel reports again", whatever it reads then: it goes on the raise alone.',
  },
  // ── (e) the alert history ────────────────────────────────────────────────────────────
  {
    id: 'e1. ★★★ the worst reading is not kept',
    file: MON,
    find: WORST_SET,
    to: '      /* MUTANT */',
    why: 'A critical in the words of the notice it began as.',
  },
  {
    id: 'e2. ★★ each reading is measured against the one before it',
    file: MON,
    find: WORST_SET,
    to: '      if (worseReading(a, existing.alert)) existing.worst = { alert: { ...a }, atMs: now }; /* MUTANT */',
    why: 'Critical, notice, warning: the warning is on record as the worst.',
  },
  {
    id: 'e3. ★ the last reading at the worst level instead of the first',
    file: MON,
    find: WORSE_TIE,
    to: '  return ALARM_PRIORITY_ORDER.indexOf(priorityOf(a)) <= ALARM_PRIORITY_ORDER.indexOf(priorityOf(than)); /* MUTANT */',
    why: '"Reached Critical 04:27" of one that began at 04:22.',
  },
  {
    id: 'e4. ★★ only the level counts, not the ISA priority',
    file: MON,
    find: WORSE_TIE,
    to: '  return false; /* MUTANT */',
    why: 'Medium beside the grid, High without it: on record as Medium.',
  },
  {
    id: 'e5. ★★★ the opening priority wins over the worst level',
    file: MON,
    find: RECORDED,
    to: '        const recordedAlert = peak !== opening.severity || t.worst != null ? { ...opening, severity: peak } : opening; /* MUTANT */',
    why: 'A critical listed as Medium, and left out under "Critical + High".',
  },
  {
    id: 'e6. ★★ the record has the level and not the words',
    file: MON,
    find: PEAK_AS,
    to: '          /* MUTANT */',
    why: 'The defect itself.',
  },
  {
    id: 'e7. ★ dated by the clear',
    file: MON,
    find: PEAK_AS,
    to: '          ...(t.worst != null ? { peakAs: { title: t.worst.alert.title, detail: t.worst.alert.detail, atMs: nowMs } } : {}), /* MUTANT */',
    why: 'When it turned critical is the question a person asks of the record.',
  },
  {
    id: 'e8. ★ the history route leaves it out',
    file: HIST,
    find: '  if (e.peakAs != null) row.peakAs =',
    to: '  if (false as boolean && e.peakAs != null) /* MUTANT */ row.peakAs =',
    why: 'On file, and not on the page.',
  },
  {
    id: 'e9. the page repeats words it has just printed',
    file: WEB_HIST,
    find: "  const words = p.title === row.title && p.detail === row.detail ? '' : ",
    to: "  const words = /* MUTANT */ ",
    why: 'The same sentence twice in one row.',
  },
  // ── (f) the panel's own force-charge ceiling, with night charging off ────────────────
  {
    id: 'f1. ★★★ the ceiling stays where the night charge put it',
    file: IDX,
    find: LIMIT_CALL,
    to: '    if (/* MUTANT */ (false as boolean)) {',
    why: 'The defect itself: a Charge Now by hand stops at 80 % for good.',
  },
  {
    id: 'f2. ★★ a leg behind the active one keeps it',
    file: IDX,
    find: '    if (nightCycleTrailing != null && (forceChargeInFlight(nightCycleTrailing) || ceilingUndoDue(nightCycleTrailing, Date.now()))) {',
    to: '    if (nightCycleTrailing != null && forceChargeInFlight(nightCycleTrailing)) { /* MUTANT */',
    why: 'The same, on the other slot of the record.',
  },
  {
    id: 'f3. ★★★ with no end',
    file: CYC,
    find: LIMIT_DUE,
    to: '  return ceilingRestorePending(s); /* MUTANT */',
    why: 'Night charging off for weeks: whenever the panel reads the night\'s limit again, set by a person, it is taken for ours.',
  },
  {
    id: 'f4. ★★★ the step may start a force-charge',
    file: IDX,
    find: LIMIT_CALL + '\n      try { await runForceChargeTick({ forceDisabled: true }); }',
    to: LIMIT_CALL + '\n      try { await runForceChargeTick(); /* MUTANT */ }',
    why: 'A night on a standing reserve is not cancelled here: Charge Now comes on with night charging switched off.',
  },
  {
    id: 'f5. ★★★ a limit that somebody else has set is written over',
    file: FORCE,
    find: "    if (undone && !isNightCeiling(s, o.ceilingReadbackPct)) return { kind: 'none' };",
    to: '    /* MUTANT */',
    why: 'A 95 set by hand after switching off becomes 100.',
  },
  {
    id: 'f6. ★★ the cost ceiling is somebody else\'s',
    file: FORCE,
    find: '  return pct === syncedCeilingPct(s) || (s.forceChargeCeilingPct != null && pct === desiredForceChargeCeilingPct(s.forceChargeCeilingPct));',
    to: '  return pct === syncedCeilingPct(s); /* MUTANT */',
    why: 'A line night whose lowering was refused: the panel stays on the night\'s own 90 for good.',
  },
  {
    id: 'f7. ★★ two tries, and then no more',
    file: FORCE,
    find: LIMIT_SPENT,
    to: "    if (spent) return { kind: 'none' }; /* MUTANT */",
    why: 'With night charging off no later night puts it back.',
  },
  {
    id: 'f8. ★ every tick from then on',
    file: FORCE,
    find: LIMIT_SPENT,
    to: "    if (spent && !undone) return { kind: 'none' }; /* MUTANT */",
    why: 'As often as the write path lets it: twelve orders an hour for a day.',
  },
  {
    id: 'f9. ★ the message of the second try says that it was the last',
    file: FORCE,
    find: '      lastAttempt: !undone && s.forceChargeCeilingRestoreAttempts + 1 >= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS,',
    to: '      lastAttempt: s.forceChargeCeilingRestoreAttempts + 1 >= FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS, /* MUTANT */',
    why: 'It is not.',
  },
  {
    id: 'f10. ★★ the limit of an answer from before the switch counts',
    file: IDX,
    find: ' && !(opts.forceDisabled && answerOfBeforeStart(shp2.sn, nowMs)) ? sp.forceChargeCeilingSoc : null,',
    to: ' ? sp.forceChargeCeilingSoc : null, /* MUTANT */',
    why: 'It shows the night\'s 80 where a person has set 95 since.',
  },
  {
    id: 'f11. ★★ the night\'s own rule is not told that night charging is off',
    file: IDX,
    find: '    undoOnly: opts.forceDisabled === true, // v1.227.0',
    to: '    /* MUTANT */',
    why: 'Then none of the above holds.',
  },
  // ── (g) a restore the cloud never confirmed ──────────────────────────────────────────
  {
    id: 'g1. ★★★ the panel is not asked',
    file: ACT,
    find: TAKEN_ASK,
    to: '    /* MUTANT */',
    why: '2026-09-21: 16 orders, and "the reserve is stuck at 50 percent" aloud on a panel that reads 16.',
  },
  {
    id: 'g2. ★★★ any answer counts, whenever the panel sent it',
    file: ACT,
    find: TAKEN_TIME,
    to: '  return s.revertTriedAtMs != null && readAtMs !== undefined /* MUTANT */',
    why: 'One of before the raise, on show again, books a refused restore as done: the house stays on the grid through the peak.',
  },
  {
    id: 'g3. ★★★ any value but the raised one counts',
    file: ACT,
    find: TAKEN_VALUE,
    to: '    && liveReservePct != null && liveReservePct !== s.targetPct && s.priorReservePct !== s.targetPct; /* MUTANT */',
    why: 'A panel that granted part of the raise, or a value of somebody else\'s.',
  },
  {
    id: 'g4. ★★ from when is not kept',
    file: IDX,
    find: 'revertTriedAtMs: nightActuationMem.revertTriedAtMs ?? nowMs, ',
    to: '/* MUTANT */ ',
    why: 'Nothing to measure the reading against: never told.',
  },
  {
    id: 'g5. ★ lost at a restart',
    file: ACT,
    find: '    revertTriedAtMs: num(o.revertTriedAtMs),',
    to: '    revertTriedAtMs: null, /* MUTANT */',
    why: 'The add-on restarts between the order and the reading.',
  },
  {
    id: 'g6. ★★ booked in the log and not on the record',
    file: IDX,
    find: '    persistNightActuation({ ...nightActuationMem, revertedAtMs: nowMs, lastError: null }); stampLegOutcome(state, { actuation_reverted_at_ms: nowMs });',
    to: '    stampLegOutcome(state, { actuation_reverted_at_ms: nowMs }); /* MUTANT */',
    why: 'The night never ends, and no summary goes.',
  },
  {
    id: 'g7. ★★★ the order of an abort that is over counts for the night that goes on',
    file: ACT,
    find: TAKEN_ASK,
    to: "    if (restoreTaken(state, opts.currentReservePct, opts.reserveReadAtMs)) return { kind: 'revertTaken' }; /* MUTANT */",
    why: 'The grid is back: the raise is due again, and the night would end on the old value.',
  },
  {
    id: 'g8. ★★ its time stays on the record',
    file: IDX,
    find: '    persistNightActuation({ ...nightActuationMem, revertGridLossAbort: false, revertTriedAtMs: null });',
    to: '    persistNightActuation({ ...nightActuationMem, revertGridLossAbort: false }); /* MUTANT */',
    why: 'A person at the old value an hour later ends the night as its restore.',
  },
  {
    id: 'g9. ★ counted from the last order instead of the first',
    file: IDX,
    find: 'revertTriedAtMs: nightActuationMem.revertTriedAtMs ?? nowMs, ',
    to: 'revertTriedAtMs: /* MUTANT */ nowMs, ',
    why: 'What the panel sent between two orders does not count, and the restore goes out again.',
  },
  // ── (h) what a record still says of the reserve, with night charging off ─────────────
  {
    id: 'h1. ★★★ a record that nobody takes back any more goes on counting',
    file: ACT,
    find: IN_FORCE,
    to: '  return s; /* MUTANT */',
    why: 'Night charging off for a month, the owner at 50: the alarm and the runway measure against last month\'s 16.',
  },
  {
    id: 'h2. ★★★ a record says nothing as soon as the switch is off',
    file: ACT,
    find: IN_FORCE,
    to: '  return featureOn ? s : emptyActuationState(); /* MUTANT */',
    why: 'Until the raise is taken back it is ours: the false critical, for the minutes of the undo.',
  },
  {
    id: 'h3. ★★ index.ts publishes the bare record',
    file: IDX,
    find: '  return recordInForce(s, nightChargeEnabled, Date.now());',
    to: '  return s; /* MUTANT */',
    why: 'The rule exists, and nobody asks it.',
  },
  // ── (j) the card on a night whose write never held ───────────────────────────────────
  {
    id: 'j1. ★★ it leads with last night\'s failure over tonight\'s plan',
    file: WEB_NIGHT,
    find: LEAD_IF,
    to: "  if (mode === 'advisory' || a?.writeNeverHeld == null || !actuationBannerVisible(a, nowMs)) return null; /* MUTANT */",
    why: 'The next evening\'s plan is another night\'s.',
  },
  {
    id: 'j2. ★★★ the plan\'s expected charge stands there as the night\'s figure',
    file: WEB_CARD,
    find: '  const unheldLead = neverHeldLead(actuation, status.mode, Date.now(), plan.window?.endMs);',
    to: '  const unheldLead = null as ReturnType<typeof neverHeldLead>; /* MUTANT */',
    why: '"≈ 52 kWh" in large type over "The charge has not started".',
  },
  {
    id: 'j3. ★★ "the armed write stands" over a banner that says the charge has not started',
    file: WEB_NIGHT,
    find: "  return mode !== 'advisory' && a != null && a.writeNeverHeld == null && actuationBannerVisible(a, nowMs) && actuationBannerState(a, null).cancel != null;",
    to: "  return mode !== 'advisory' && a != null && actuationBannerVisible(a, nowMs) && actuationBannerState(a, null).cancel != null; /* MUTANT */",
    why: 'Two sentences of one card, and one of them is not true.',
  },
  {
    id: 'j4. ★★ "nothing will be charged" of a write that may still land',
    file: WEB_NIGHT,
    find: "  return mode !== 'advisory' && a != null && a.writeNeverHeld?.cancel === true && actuationBannerVisible(a, nowMs);",
    to: '  return false; /* MUTANT */',
    why: 'If the panel comes to read it, the charge goes ahead.',
  },
  {
    id: 'j5. ★ "Cancelled — no write tonight." of an order nobody has heard back from',
    file: WEB_NIGHT,
    find: "const writeUnconfirmed = (a: Record<string, unknown> | BannerTextActuation): boolean => typeof a.applyAttemptedAtMs === 'number' && a.attemptUnlandedAtMs == null;",
    to: 'const writeUnconfirmed = (_a: Record<string, unknown> | BannerTextActuation): boolean => false; /* MUTANT */',
    why: 'It may have landed, and is then taken back within a minute.',
  },
  {
    id: 'j6. ★ "Supervised write armed" with night charging switched off',
    file: IDX,
    find: '      ...(!nightChargeEnabled && nightActuationMem.appliedAtMs == null ? (nightActuationMem.applyAttemptedAtMs == null ? { day: null } : { cancelled: true }) : {}),',
    to: '      /* MUTANT */',
    why: 'Nothing is written with it off.',
  },
  // ── (k) after the second look: a night ended by the switch, the evening after a stop, and words that outlived their moment ──
  {
    id: 'k1. ★★★ switched on again, the restore no longer asks whose value it writes over',
    file: ACT,
    find: UNDONE,
    to: '  return false; /* MUTANT */',
    why: 'Off at one, 30 by hand while the panel could not be read, on again at two: 16 over the 30 at the first reading.',
  },
  {
    id: 'k2. ★★★ it waits for a reading past the close',
    file: ACT,
    find: UNDONE,
    to: '  return s.switchedOffAtMs != null; /* MUTANT */',
    why: 'The raise stands into the expensive hours while only old answers come.',
  },
  {
    id: 'k3. ★★★ that the night was ended is not kept',
    file: IDX,
    find: '      persistNightActuation({ ...night, switchedOffAtMs: Date.now() });',
    to: '      /* MUTANT */',
    why: 'The start with the option on takes it for a cancel, which restores whatever the panel reads.',
  },
  {
    id: 'k4. ★★★ lost at the restart that switching on is',
    file: ACT,
    find: '    switchedOffAtMs: num(o.switchedOffAtMs),',
    to: '    switchedOffAtMs: null, /* MUTANT */',
    why: 'As above.',
  },
  {
    id: 'k5. ★ not for a night of which only the limit is outstanding',
    file: IDX,
    find: 'if (night.switchedOffAtMs == null && (stillOpen || reserveUndoDue(night, Date.now()) || ceilingUndoDue(night, Date.now()))) {',
    to: 'if (night.switchedOffAtMs == null && (stillOpen || reserveUndoDue(night, Date.now()))) { /* MUTANT */',
    why: 'Its limit stays at 80 once the option is on again.',
  },
  {
    id: 'k6. ★★ on again, the limit has the two tries that the undo has used up',
    file: FORCE,
    find: LIMIT_UNDONE,
    to: '    const undone = o.undoOnly === true; /* MUTANT */',
    why: 'The panel keeps the night\'s 80 as the limit of a Charge Now by hand to the end of the next charge.',
  },
  {
    id: 'k7. ★★ with no end',
    file: FORCE,
    find: LIMIT_UNDONE,
    to: '    const undone = o.undoOnly === true || s.switchedOffAtMs != null; /* MUTANT */',
    why: 'An order every quarter of an hour for as long as no other charge is planned.',
  },
  {
    id: 'k8. ★★★ the evening after a stop is planned at once',
    file: IDX,
    find: NIGHT_OPEN,
    to: '    if (lastNight != null && (false as boolean)) { /* MUTANT */',
    why: 'The restore holds back for five minutes, or has not gone yet: the arm is refused, and for good.',
  },
  {
    id: 'k9. ★★ every evening with an open night waits',
    file: IDX,
    find: NIGHT_OPEN,
    to: '    if (lastNight != null && nowMin < deferUntilMin) { /* MUTANT */',
    why: 'A restore that is stuck since the morning is said at 22:30 instead of 21:30.',
  },
  {
    id: 'k10. ★ past the time from which every evening is decided on what is known',
    file: IDX,
    find: NIGHT_OPEN,
    to: '    if (lastNight != null && nowMs - PROCESS_BOOT_MS < OPEN_NIGHT_WAIT_MS) { /* MUTANT */',
    why: 'A start at 22:52 would announce it after the window has opened, or not at all.',
  },
  {
    id: 'k11. ★★ the card about a charge that did not start stays with a cancel',
    file: IDX,
    find: CANCEL_CARD,
    to: '  /* MUTANT */',
    why: '"The charge goes ahead" of a charge that a person has cancelled.',
  },
  {
    id: 'k12. ★ a cancel while tonight\'s charge is announced leaves the card of the one before',
    file: IDX,
    find: CANCEL_CARD,
    to: '  dropMissedApplyCard(s); /* MUTANT */',
    why: 'The record it is about is replaced there, and nothing else knows of the card.',
  },
  {
    id: 'k13. ★★ it stays with night charging switched off',
    file: IDX,
    find: OFF_CARD,
    to: '    /* MUTANT */',
    why: 'For good: no evening comes that would end it.',
  },
  {
    id: 'k14. it is taken down every minute',
    file: IDX,
    find: OFF_CARD,
    to: '    dropMissedApplyCard(nightActuationMem); /* MUTANT */',
    why: 'A call to Home Assistant a minute, for good.',
  },
  {
    id: 'k15. ★ every minute after the evening\'s end',
    file: IDX,
    find: '    const open = before.missedApplyPushedAtMs != null && !latched();',
    to: '    const open = before.missedApplyPushedAtMs != null; /* MUTANT */',
    why: 'As above, on an evening that arms nothing.',
  },
  {
    id: 'k16. ★★ "the write retries every few minutes" beside "nothing more is written"',
    file: IDX,
    find: '    dropStuckReserveCards(state);',
    to: '    /* MUTANT */',
    why: 'A critical card about a restore that was given up for somebody else\'s value.',
  },
  {
    id: 'k17. every card is taken down, shown or not',
    file: IDX,
    find: "    if (shown) void sendDrawerCard(loadNotifyConfig(), { severity: 'resolved', dedupId, title: '', body: '' }).catch((e: any) => {",
    to: "    if (shown || dedupId !== '') void sendDrawerCard(loadNotifyConfig(), { severity: 'resolved', dedupId, title: '', body: '' }).catch((e: any) => { /* MUTANT */",
    why: 'Three calls for nothing with every reserve set by hand.',
  },
  {
    id: 'k18. ★★ the card says that no write was made where there was nothing to raise',
    file: IDX,
    find: '...(nothingToRaise && currentReservePct != null ? { nothingToRaisePct: currentReservePct } : {}) };',
    to: '}; /* MUTANT */',
    why: 'The notification says that there was nothing to raise; the card says that the charge did not start.',
  },
  {
    id: 'k19. ★ until the next restart only',
    file: CYC,
    find: '    ...(num(o.nothingToRaisePct) != null ? { nothingToRaisePct: num(o.nothingToRaisePct)! } : {}),',
    to: '    /* MUTANT */',
    why: 'As above.',
  },
  {
    id: 'k20. ★★ a 50 set by hand after the night is "a write the cloud did not confirm"',
    file: CYC,
    find: '  if (over && s.attemptUnlandedAtMs != null) return {',
    to: '  if (over && s.attemptUnlandedAtMs != null && (false as boolean)) return { /* MUTANT */',
    why: 'The panel has shown that it took none.',
  },
  {
    id: 'k21. ★★ "within a minute" for as long as the panel cannot be read',
    file: CYC,
    find: '  if (nightUndone(s, nowMs, o.featureOn) && o.reservePct == null) return {',
    to: '  if (nightUndone(s, nowMs, o.featureOn) && o.reservePct == null && (false as boolean)) return { /* MUTANT */',
    why: 'The undo waits for a reading, for hours if need be.',
  },
  {
    id: 'k22. ★ over a value that it does not write over',
    file: CYC,
    find: '  if (restoreAsksFirst(s, nowMs, nightUndone(s, nowMs, o.featureOn)) && isForeignReserveReading(s, o.reservePct)) {',
    to: '  if (isForeignReserveReading(s, o.reservePct) && (false as boolean)) { /* MUTANT */',
    why: 'It is left alone.',
  },
  {
    id: 'k23. ★ in the pause after the raise',
    file: CYC,
    find: '  return last != null && nowMs - last < o.pauseMs ? { restoreWaits:',
    to: '  return last != null && nowMs < last ? { /* MUTANT */ restoreWaits:',
    why: 'The write path takes no second order for five minutes.',
  },
  {
    id: 'k24. ★ the banner does not read it',
    file: WEB_NIGHT,
    find: "a.restoreWaits ?? 'Cancelled — the applied write reverts within a minute.'",
    to: "'Cancelled — the applied write reverts within a minute.'",
    why: 'As above.',
  },
  {
    id: 'k25. ★ the status route does not send it',
    file: IDX,
    find: '      ...restoreWaitsStatus(nightActuationMem, Date.now(), {',
    to: '      ...(({ ..._o }: object) => ({}))({ /* MUTANT */',
    why: 'As above.',
  },
  {
    id: 'k26. ★ the promise that the charge goes ahead has no end',
    file: NOTIFY,
    find: "      : `the charge goes ahead until ${o.closeText ?? 'the end of its window'}, and then the reserve is taken back`;",
    to: "      : 'the charge goes ahead, and the reserve is taken back'; /* MUTANT */",
    why: 'The card stands until the next evening.',
  },
  {
    id: 'k27. the log knows that it has not started',
    file: IDX,
    find: "${leg.applyAttemptedAtMs == null ? 'did not start' : currentReservePct == null ? 'is not confirmed' : 'has not started'} — ${reason}.",
    to: "${leg.applyAttemptedAtMs == null ? 'did not start' : 'has not started'} — ${reason}.",
    why: 'The order was carried out, and the battery charges at 18 kW.',
  },
  {
    id: 'k28. ★★★ the undo that never got through ends without a word',
    file: IDX,
    find: '    if (s.undoEndedAtMs == null && undoGivenUp(s, Date.now(), false)) {',
    to: '    if (s.undoEndedAtMs == null && undoGivenUp(s, Date.now(), true)) { /* MUTANT */',
    why: 'The reserve stands at 50 for good, and the last that was said is that the add-on keeps retrying.',
  },
  {
    id: 'k29. ★★ said again after every restart',
    file: ACT,
    find: '    undoEndedAtMs: num(o.undoEndedAtMs),',
    to: '    undoEndedAtMs: null, /* MUTANT */',
    why: 'Nothing ends that record: with every update and every changed option a notification about a night long gone.',
  },
  {
    id: 'k30. ★★ of a reserve that has been set since',
    file: IDX,
    find: '      if (reads != null && reads !== s.targetPct) return; // set since, by whomever',
    to: '      /* MUTANT */',
    why: '"Not restored" of a reserve that reads 16.',
  },
  {
    id: 'k31. ★ before the panel has been read',
    file: IDX,
    find: '      if (reads == null && Date.now() - PROCESS_BOOT_MS < OPEN_NIGHT_WAIT_MS) return; // just started: what it reads by now decides what is said',
    to: '      /* MUTANT */',
    why: 'As above, at every start more than a day after the night.',
  },
  {
    id: 'k32. ★★ the cards that promise another try stay',
    file: IDX,
    find: '      dropStuckReserveCards(s);',
    to: '      /* MUTANT */',
    why: 'A critical "the add-on keeps retrying the restore" beside "nothing more is written".',
  },
  {
    id: 'k33. ★★★ the page goes on promising a restore',
    file: CYC,
    find: '  if (undoGivenUp(s, nowMs, o.featureOn)) {',
    to: '  if (undoGivenUp(s, nowMs, o.featureOn) && (false as boolean)) { /* MUTANT */',
    why: '"The applied write reverts within a minute", for days.',
  },
  {
    id: 'k34. ★ beside a reserve that has been set since, or for good',
    file: CYC,
    find: '    if ((o.reservePct != null && o.reservePct !== s.targetPct) || nowMs > from + UNDO_ENDED_SAY_FOR_MS) return { day: null };',
    to: '    if (nowMs < from) return { day: null }; /* MUTANT */',
    why: 'An owner who keeps 50 of their own accord reads it for as long as night charging is off.',
  },
  {
    id: 'k35. ★★★ also with night charging on',
    file: ACT,
    find: '  return !featureOn && s.day != null && s.appliedAtMs != null && revertOutstanding(s) && !undoStillOurs(s, nowMs);',
    to: '  return s.day != null && s.appliedAtMs != null && revertOutstanding(s) && !undoStillOurs(s, nowMs); /* MUTANT */',
    why: 'There the restore is still sent.',
  },
  {
    id: 'k36. ★ the banner puts the promise first',
    file: WEB_NIGHT,
    find: '  if (a.undoEnded) return { text: a.undoEnded, settled: false, cancel: null }; // v1.227.0 — ahead of every word that says it is still to come',
    to: '  /* MUTANT */',
    why: 'As above.',
  },
  {
    id: 'k37. ★★ a Cancel that does nothing',
    file: IDX,
    find: '      ...(!nightChargeEnabled && nightActuationMem.appliedAtMs == null ? (nightActuationMem.applyAttemptedAtMs == null ? { day: null } : { cancelled: true }) : {}),',
    to: '      ...(!nightChargeEnabled && nightActuationMem.appliedAtMs == null && nightActuationMem.applyAttemptedAtMs == null ? { day: null } : {}), /* MUTANT */',
    why: 'With night charging off the refused raise reads "write armed", with a Cancel beside it.',
  },
  // ── (l) off and on again before anything was raised, and a restore the panel did not carry out in the night ──
  {
    id: 'l1. ★★★ a refused raise is dropped by switching off and on',
    file: IDX,
    find: CANCEL_IF,
    to: '  if (!s.cancelled && s.revertedAtMs == null && (closeMs == null || Date.now() < closeMs)) { /* MUTANT */',
    why: 'Announced at 21:30, never tried again, and not a word about it.',
  },
  {
    id: 'l2. ★★ the add-on is named as the reason for a night that was switched off',
    file: CYC,
    find: "    if (leg.switchedOffAtMs != null) return `night charging was switched off until ${ctx.startedAtText ?? 'after that'}`; // it was running, and wrote nothing",
    to: '    /* MUTANT */',
    why: 'It was running all the time.',
  },
  {
    id: 'l3. ★★ the switch is named for a night on which it was off for five minutes of the evening',
    file: IDX,
    find: '    if (goesOnAfterSwitch(nightActuationMem, Date.now())) persistNightActuation({ ...nightActuationMem, switchedOffAtMs: null }); // v1.227.0',
    to: '    /* MUTANT */',
    why: 'The host was down when the window opened.',
  },
  {
    id: 'l4. ★★ that it was switched off is not kept where nothing was raised yet',
    file: IDX,
    find: '    if (night.switchedOffAtMs == null && (stillOpen || reserveUndoDue(night, Date.now()) || ceilingUndoDue(night, Date.now()))) {',
    to: '    if (night.switchedOffAtMs == null && (reserveUndoDue(night, Date.now()) || ceilingUndoDue(night, Date.now()) || (stillOpen && false))) { /* MUTANT */',
    why: 'As l2.',
  },
  {
    id: 'l5. ★★ on again in time, but the raise is past its last moment',
    file: ACT,
    find: '  return s.switchedOffAtMs != null && !s.cancelled && s.appliedAtMs == null && s.windowStartMs != null && nowMs <= s.windowStartMs + APPLY_LATE_MS;',
    to: '  return s.switchedOffAtMs != null && !s.cancelled && s.appliedAtMs == null && s.windowStartMs != null; /* MUTANT */',
    why: 'As l2.',
  },
  {
    id: 'l6. ★★★ a restore called for in the night is not sent again at the close',
    file: ACT,
    find: "      if (restoreOrdersLeft(state) && closeMs != null && nowMs >= closeMs && undoStillOurs(state, nowMs)) return { kind: 'retryRevert', restorePct, anew: true };",
    to: '      /* MUTANT */',
    why: 'The raise stands into the hours at 39.5¢ because the charge was called off early.',
  },
  {
    id: 'l7. ★★ it is sent once there, not three times',
    file: IDX,
    find: '    persistNightActuation({ ...state, revertRetries: action.anew ? 0 : state.revertRetries + 1, revertLastAttemptMs: nowMs });',
    to: '    persistNightActuation({ ...state, revertRetries: state.revertRetries + 1, revertLastAttemptMs: nowMs }); /* MUTANT */',
    why: 'A restore of the close itself has three.',
  },
  {
    id: 'l8. ★★ with no end: days after it',
    file: ACT,
    find: "      if (restoreOrdersLeft(state) && closeMs != null && nowMs >= closeMs && undoStillOurs(state, nowMs)) return { kind: 'retryRevert', restorePct, anew: true };",
    to: "      if (restoreOrdersLeft(state) && closeMs != null && nowMs >= closeMs) return { kind: 'retryRevert', restorePct, anew: true }; /* MUTANT */",
    why: 'The record does not say who has set the 50 since.',
  },
  {
    id: 'l9. ★★ before the close too: an order every five minutes all night',
    file: ACT,
    find: "      if (restoreOrdersLeft(state) && closeMs != null && nowMs >= closeMs && undoStillOurs(state, nowMs)) return { kind: 'retryRevert', restorePct, anew: true };",
    to: "      if (restoreOrdersLeft(state) && closeMs != null && undoStillOurs(state, nowMs)) return { kind: 'retryRevert', restorePct, anew: true }; /* MUTANT */",
    why: 'And its failure is never said.',
  },
  {
    id: 'l10. ★★ the page of 05:30 says that it is not sent again',
    file: ACT,
    find: '  return s.revertRetries < REVERT_MAX_RETRIES || (last != null && closeMs != null && last < closeMs);',
    to: '  return (s.revertRetries < REVERT_MAX_RETRIES && !s.revertReadbackEscalated) || (last != null && closeMs != null && last < closeMs); /* MUTANT */',
    why: 'Two more orders are to come.',
  },
  {
    id: 'l11. ★★ "leaves it at 30%", and the reserve goes to 16',
    file: IDX,
    find: '    if (nightActuationMem.foreignSeenAtMs != null) persistNightActuation({ ...nightActuationMem, foreignSeenAtMs: null, foreignReservePct: null });',
    to: '    /* MUTANT */',
    why: 'The answer of a minute after the restore still shows the value it went over.',
  },
  {
    id: 'l12. ★ the limit of the night before is taken for one of a night that raised nothing',
    file: FORCE,
    find: LIMIT_UNDONE,
    to: '    const undone = o.undoOnly === true || (s.switchedOffAtMs != null && undoStillOurs(s, nowMs)); /* MUTANT */',
    why: 'It has set none, and theirs is then left as one that somebody else has set.',
  },
  {
    id: 'l13. ★ "stuck at 50%" stays in Home Assistant over a reserve that is back',
    file: IDX,
    find: '    dropStuckReserveCards(nightActuationMem); // v1.227.0 — "stuck at 50%" stood in Home Assistant until somebody dismissed it, over a reserve that was back',
    to: '    /* MUTANT */',
    why: 'A critical card about nothing.',
  },
];

await runMutantsParallel({ name: 'mutate-hold-faults', mutants: MUTANTS, subset: SUBSET, root: REPO, fullSuite: false, typecheck: true });
