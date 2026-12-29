import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveNightChargeMode,
  effectiveActuationMode,
  clampReserveTarget,
  emptyActuationState,
  coerceActuationState,
  armFromPlan,
  decideActuation,
  APPLY_LEAD_MS,
  APPLY_LATE_MS,
  REVERT_LAG_MS,
  type NightActuationState,
  type ArmablePlan,
  type ActuationTickOpts,
  APPLY_VERIFY_AFTER_MS,
  APPLY_MAX_RETRIES,
  RESERVE_WRITE_MAX_PCT,
  deviceCeilingPct,
} from '../src/nightChargeActuator.js';

/* ═══════════════════════════════════════════════════════════════════════════
 * nightChargeActuator — the supervised-write decision core (v1.50.0).
 *
 * PURE decision logic; these tests pin the fail-CLOSED apply guards (any
 * missing/incoherent input ⇒ no write), the announced-plan arming rules (a
 * hold/incomplete/windowless plan never arms; an unresolved applied night
 * refuses re-arming), and the always-on revert path (mode-independent,
 * cancel-triggered, invalid-restore-refusing).
 * ═════════════════════════════════════════════════════════════════════════ */

const T0 = Date.UTC(2026, 6, 16, 6 + 24, 0); // arbitrary fixed instant
const WINDOW = { startMs: T0 + 2 * 3_600_000, endMs: T0 + 8 * 3_600_000 };

function plan(overrides: Partial<ArmablePlan> = {}): ArmablePlan {
  return {
    chargeTonight: true,
    basisComplete: true,
    buyKwh: 40,
    // v1.60.0 — the write arms from the SETPOINT (the resilience requirement),
    // never from the contention-derated arrival the plan predicts.
    setpointSocPct: 43.2,
    window: { ...WINDOW },
    ...overrides,
  };
}

function armed(): NightActuationState {
  const s = armFromPlan(emptyActuationState(), '2026-07-16', plan(), T0, 10);
  assert.ok(s, 'fixture plan must arm');
  return s!;
}

function opts(overrides: Partial<ActuationTickOpts> = {}): ActuationTickOpts {
  return { mode: 'supervised', writeReady: false, currentReservePct: 10, socCoherent: true, vitalsRed: false, gridPresent: true, ...overrides };
}

// ── Mode + clamp ────────────────────────────────────────────────────────────

test('resolveNightChargeMode: unknown/absent fail closed to advisory', () => {
  assert.equal(resolveNightChargeMode('supervised'), 'supervised');
  assert.equal(resolveNightChargeMode('auto'), 'auto');
  assert.equal(resolveNightChargeMode('advisory'), 'advisory');
  assert.equal(resolveNightChargeMode('Supervised'), 'advisory');
  assert.equal(resolveNightChargeMode(''), 'advisory');
  assert.equal(resolveNightChargeMode(undefined), 'advisory');
  assert.equal(resolveNightChargeMode(null), 'advisory');
});

test('clampReserveTarget: rounds and clamps to the [10, 50] write envelope', () => {
  assert.equal(clampReserveTarget(43.2), 43);
  assert.equal(clampReserveTarget(3), 10);
  assert.equal(clampReserveTarget(49.6), 50);
  // v1.164.0 — back to 50, and this time it is the DEVICE's limit with evidence:
  // 2026-09-16 wrote 90, the cloud accepted it, the SHP2 settled at 50.
  assert.equal(clampReserveTarget(80), 50, 'the panel will not hold more than 50');
  assert.equal(clampReserveTarget(90), 50);
  assert.equal(clampReserveTarget(100), 50);
  assert.equal(RESERVE_WRITE_MAX_PCT, 50, 'the envelope consumers import');
});

// ── Arming ──────────────────────────────────────────────────────────────────

test('armFromPlan: a charge plan arms with the clamped SETPOINT', () => {
  const s = armed();
  assert.equal(s.day, '2026-07-16');
  assert.equal(s.targetPct, 43);
  assert.equal(s.buyKwh, 40);
  assert.equal(s.windowStartMs, WINDOW.startMs);
  assert.equal(s.cancelled, false);
  assert.equal(s.appliedAtMs, null);
});

test('armFromPlan: hold / incomplete / windowless / zero-buy plans never arm', () => {
  const prev = emptyActuationState();
  assert.equal(armFromPlan(prev, 'd', plan({ chargeTonight: false }), T0, 10), null);
  assert.equal(armFromPlan(prev, 'd', plan({ basisComplete: false }), T0, 10), null);
  assert.equal(armFromPlan(prev, 'd', plan({ window: null }), T0, 10), null);
  assert.equal(armFromPlan(prev, 'd', plan({ setpointSocPct: null }), T0, 10), null);
  assert.equal(armFromPlan(prev, 'd', plan({ buyKwh: 0 }), T0, 10), null);
  assert.equal(armFromPlan(prev, 'd', plan({ buyKwh: null }), T0, 10), null);
});

test('armFromPlan: refuses to replace an applied-but-unreverted night', () => {
  const prev: NightActuationState = { ...armed(), appliedAtMs: T0, priorReservePct: 10 };
  assert.equal(armFromPlan(prev, '2026-07-17', plan(), T0, 10), null);
});

test('armFromPlan: replaces a resolved (reverted) prior night', () => {
  const prev: NightActuationState = { ...armed(), appliedAtMs: T0, priorReservePct: 10, revertedAtMs: T0 + 1 };
  const s = armFromPlan(prev, '2026-07-17', plan(), T0, 10);
  assert.ok(s);
  assert.equal(s!.day, '2026-07-17');
});

// ── Apply guards (every one fail-closed) ────────────────────────────────────

test('apply fires inside [windowStart − APPLY_LEAD_MS, windowStart + 30 min]', () => {
  const s = armed();
  assert.equal(decideActuation(s, WINDOW.startMs - APPLY_LEAD_MS - 1, opts()).kind, 'none');
  assert.deepEqual(decideActuation(s, WINDOW.startMs - APPLY_LEAD_MS, opts()), { kind: 'apply', targetPct: 43 });
  assert.deepEqual(decideActuation(s, WINDOW.startMs + APPLY_LATE_MS, opts()), { kind: 'apply', targetPct: 43 });
  assert.equal(decideActuation(s, WINDOW.startMs + APPLY_LATE_MS + 1, opts()).kind, 'none');
});

test('apply guards: advisory mode / cancel / red vitals / incoherent SoC → none', () => {
  const s = armed();
  const at = WINDOW.startMs; // inside the apply window
  assert.equal(decideActuation(s, at, opts({ mode: 'advisory' })).kind, 'none');
  assert.equal(decideActuation({ ...s, cancelled: true }, at, opts()).kind, 'none');
  assert.equal(decideActuation(s, at, opts({ vitalsRed: true })).kind, 'none');
  assert.equal(decideActuation(s, at, opts({ socCoherent: false })).kind, 'none');
});

test('apply guards: unknown/out-of-range/non-integer current reserve → none', () => {
  const s = armed();
  const at = WINDOW.startMs;
  assert.equal(decideActuation(s, at, opts({ currentReservePct: null })).kind, 'none');
  assert.equal(decideActuation(s, at, opts({ currentReservePct: 9 })).kind, 'none');
  assert.equal(decideActuation(s, at, opts({ currentReservePct: 51 })).kind, 'none');
  assert.equal(decideActuation(s, at, opts({ currentReservePct: 10.5 })).kind, 'none');
});

test('apply guard: target at/below the current reserve → nothing to raise', () => {
  const s = armed(); // target 43
  assert.equal(decideActuation(s, WINDOW.startMs, opts({ currentReservePct: 43 })).kind, 'none');
  assert.equal(decideActuation(s, WINDOW.startMs, opts({ currentReservePct: 50 })).kind, 'none');
});

test('idle state → none', () => {
  assert.equal(decideActuation(emptyActuationState(), T0, opts()).kind, 'none');
});

// ── Revert (always allowed) ─────────────────────────────────────────────────

function appliedState(): NightActuationState {
  // v1.79.0 — applyVerifiedAtMs is set: these tests pin REVERT timing/refusal
  // semantics in isolation, so the readback machinery (tested separately
  // below) must not trip on the fixture's unverified-write shape.
  return { ...armed(), appliedAtMs: WINDOW.startMs, applyVerifiedAtMs: WINDOW.startMs + 1, priorReservePct: 10 };
}

test('revert fires at window close + REVERT_LAG_MS with the prior value', () => {
  const s = appliedState();
  assert.equal(decideActuation(s, WINDOW.endMs + REVERT_LAG_MS - 1, opts()).kind, 'none');
  assert.deepEqual(decideActuation(s, WINDOW.endMs + REVERT_LAG_MS, opts()), { kind: 'revert', restorePct: 10 });
});

test('revert runs even in advisory mode (mode flip mid-night must not orphan the reserve)', () => {
  const s = appliedState();
  assert.deepEqual(
    decideActuation(s, WINDOW.endMs + REVERT_LAG_MS, opts({ mode: 'advisory' })),
    { kind: 'revert', restorePct: 10 },
  );
});

test('post-apply cancel triggers an immediate revert', () => {
  const s: NightActuationState = { ...appliedState(), cancelled: true };
  assert.deepEqual(decideActuation(s, WINDOW.startMs + 60_000, opts()), { kind: 'revert', restorePct: 10 });
});

test('revert refuses an invalid restore value (never writes garbage back)', () => {
  const bad: NightActuationState = { ...appliedState(), priorReservePct: null };
  assert.equal(decideActuation(bad, WINDOW.endMs + REVERT_LAG_MS, opts()).kind, 'none');
  const oob: NightActuationState = { ...appliedState(), priorReservePct: 7 };
  assert.equal(decideActuation(oob, WINDOW.endMs + REVERT_LAG_MS, opts()).kind, 'none');
});

test('already-reverted night → never a second revert (idempotent)', () => {
  // v1.131.0 — the device reads the restored 10%, so the first tick after the
  // revert now STAMPS that confirmation (it used to return 'none' and stop
  // looking at the panel entirely). What this test pins is unchanged: a
  // reverted night never issues a second restore.
  const s: NightActuationState = { ...appliedState(), revertedAtMs: WINDOW.endMs + REVERT_LAG_MS };
  const first = decideActuation(s, WINDOW.endMs + 2 * REVERT_LAG_MS, opts());
  assert.equal(first.kind, 'revertVerified');
  const confirmed: NightActuationState = { ...s, revertVerifiedAtMs: WINDOW.endMs + 2 * REVERT_LAG_MS };
  assert.equal(decideActuation(confirmed, WINDOW.endMs + 3 * REVERT_LAG_MS, opts()).kind, 'none');
});

// ── Persistence coercion ────────────────────────────────────────────────────

test('coerceActuationState: garbage → idle; sound record round-trips', () => {
  assert.deepEqual(coerceActuationState(null), emptyActuationState());
  assert.deepEqual(coerceActuationState('x'), emptyActuationState());
  assert.deepEqual(coerceActuationState({ day: 'not-a-date' }), emptyActuationState());
  const s = appliedState();
  const rt = coerceActuationState(JSON.parse(JSON.stringify(s)));
  assert.deepEqual(rt, s);
});

// ── v1.50.0 review fixes: auto-mode gating, unconfirmed-write adoption ──────

test('effectiveActuationMode: auto is DEMOTED to supervised until writeReady', () => {
  assert.equal(effectiveActuationMode('auto', false), 'supervised');
  assert.equal(effectiveActuationMode('auto', true), 'auto');
  assert.equal(effectiveActuationMode('supervised', false), 'supervised');
  assert.equal(effectiveActuationMode('supervised', true), 'supervised');
  assert.equal(effectiveActuationMode('advisory', true), 'advisory');
});

test('auto mode without writeReady still runs the supervised flow (evidence collection)', () => {
  const s = armed();
  assert.deepEqual(
    decideActuation(s, WINDOW.startMs, opts({ mode: 'auto', writeReady: false })),
    { kind: 'apply', targetPct: 43 },
  );
});

function attemptedState(): NightActuationState {
  // Write issued at window open with baseline 10, no success recorded.
  return { ...armed(), applyAttemptedAtMs: WINDOW.startMs, attemptBaselinePct: 10 };
}

test('adopt: device reads the attempted target (≠ baseline) → the lost-confirmation write is adopted', () => {
  const s = attemptedState();
  assert.deepEqual(
    decideActuation(s, WINDOW.startMs + 60_000, opts({ currentReservePct: 43 })),
    { kind: 'adopt', priorPct: 10 },
  );
  // Mode-independent and time-independent: adoption still fires after the
  // window (and even if the owner flipped to advisory) — the raised reserve
  // must find its way back down.
  assert.deepEqual(
    decideActuation(s, WINDOW.endMs + 3_600_000, opts({ mode: 'advisory', currentReservePct: 43 })),
    { kind: 'adopt', priorPct: 10 },
  );
});

test('adopt does NOT fire when the reserve still reads the baseline (write truly failed) — retry applies instead', () => {
  const s = attemptedState();
  assert.deepEqual(
    decideActuation(s, WINDOW.startMs + 60_000, opts({ currentReservePct: 10 })),
    { kind: 'apply', targetPct: 43 },
  );
});

test('adopt does NOT fire on a third-party reading (never guess a revert target)', () => {
  const s = attemptedState();
  assert.equal(decideActuation(s, WINDOW.startMs + 60_000, opts({ currentReservePct: 30 })).kind, 'apply');
  assert.equal(decideActuation(s, WINDOW.endMs + 3_600_000, opts({ currentReservePct: 30 })).kind, 'none');
});

test('adopt is idempotent: an already-applied or reverted night never re-adopts', () => {
  const appliedS: NightActuationState = { ...attemptedState(), appliedAtMs: WINDOW.startMs, priorReservePct: 10 };
  assert.notEqual(decideActuation(appliedS, WINDOW.endMs + REVERT_LAG_MS, opts({ currentReservePct: 43 })).kind, 'adopt');
  const revertedS: NightActuationState = { ...appliedS, revertedAtMs: WINDOW.endMs + REVERT_LAG_MS };
  // v1.131.0 — this reading (43% = the RAISED target, well past the settling
  // window) is now a failed restore and earns a retry. It is still never an
  // adopt, which is what this test is about.
  assert.notEqual(decideActuation(revertedS, WINDOW.endMs + 2 * REVERT_LAG_MS, opts({ currentReservePct: 43 })).kind, 'adopt');
});

test('armFromPlan: an unresolved unconfirmed attempt refuses re-arming unless provably un-applied', () => {
  const prev = attemptedState();
  // Live reading unknown → fail-closed, no re-arm.
  assert.equal(armFromPlan(prev, '2026-07-17', plan(), T0, null), null);
  // Live reading at the old target → the write landed; adoption must resolve it first.
  assert.equal(armFromPlan(prev, '2026-07-17', plan(), T0, 43), null);
  // Live reading still at the attempt baseline → the write provably never landed; safe to arm.
  assert.ok(armFromPlan(prev, '2026-07-17', plan(), T0, 10));
});

test('coerceActuationState round-trips the attempt fields', () => {
  const s = attemptedState();
  assert.deepEqual(coerceActuationState(JSON.parse(JSON.stringify(s))), s);
});

/* ═══ v1.79.0 — readback verification: a cloud ACK is not an actuation ═══════ */

function ackedState(over: Partial<NightActuationState> = {}): NightActuationState {
  // The 08-16 23:55 shape: write ACK'd (appliedAtMs set), device untouched.
  return {
    ...armed(), applyAttemptedAtMs: T0 + 1, appliedAtMs: T0 + 1, priorReservePct: 10,
    ...over,
  };
}

test('THE PHANTOM: device still reads the prior reserve after the grace — retry the write', () => {
  const a = decideActuation(ackedState(), T0 + 1 + APPLY_VERIFY_AFTER_MS, opts({ currentReservePct: 10 }));
  assert.deepEqual(a, { kind: 'retryApply', targetPct: 43 });
});

test('device readback shows the target — stamp verification (before or after the grace)', () => {
  assert.deepEqual(decideActuation(ackedState(), T0 + 60_000, opts({ currentReservePct: 43 })), { kind: 'applyVerified' });
  assert.deepEqual(decideActuation(ackedState(), T0 + 1 + APPLY_VERIFY_AFTER_MS + 60_000, opts({ currentReservePct: 43 })), { kind: 'applyVerified' });
});

test('retries exhausted and still not taken — applyFailed fires exactly once', () => {
  const s = ackedState({ applyRetries: APPLY_MAX_RETRIES, applyLastAttemptMs: T0 + 1 });
  assert.deepEqual(decideActuation(s, T0 + 1 + APPLY_VERIFY_AFTER_MS, opts({ currentReservePct: 10 })), { kind: 'applyFailed' });
  assert.deepEqual(
    decideActuation({ ...s, applyEscalated: true }, T0 + 1 + APPLY_VERIFY_AFTER_MS, opts({ currentReservePct: 10 })),
    { kind: 'none' }, 'the warning goes once per night');
});

test('each retry earns a fresh verification window (measured from applyLastAttemptMs)', () => {
  const s = ackedState({ applyRetries: 1, applyLastAttemptMs: T0 + 10 * 60_000 });
  assert.deepEqual(
    decideActuation(s, T0 + 10 * 60_000 + APPLY_VERIFY_AFTER_MS - 1_000, opts({ currentReservePct: 10 })),
    { kind: 'none' }, 'still inside the retry grace');
});

test('no retry once the window is nearly over — escalate instead of writing into a closing window', () => {
  const nearEnd = WINDOW.endMs - APPLY_VERIFY_AFTER_MS + 1;
  const s = ackedState({ applyLastAttemptMs: nearEnd - APPLY_VERIFY_AFTER_MS });
  assert.deepEqual(decideActuation(s, nearEnd, opts({ currentReservePct: 10 })), { kind: 'applyFailed' });
});

test('readback pauses on a null (unknown/starved) reading — never retries or escalates blind', () => {
  assert.deepEqual(
    decideActuation(ackedState(), T0 + 1 + 2 * APPLY_VERIFY_AFTER_MS, opts({ currentReservePct: null })),
    { kind: 'none' });
});

test('a verified night skips the readback machinery entirely', () => {
  const s = ackedState({ applyVerifiedAtMs: T0 + 2 });
  assert.deepEqual(decideActuation(s, T0 + 1 + 2 * APPLY_VERIFY_AFTER_MS, opts({ currentReservePct: 10 })), { kind: 'none' });
});

/* ═══ v1.79.0 — grid-loss abort ═════════════════════════════════════════════ */

test('★★★ v1.228.0 no reserve is raised into a grid that reads lost now; on a word that only stands still in the panel\'s answers it goes as before', () => {
  const open = WINDOW.startMs + 60_000;
  const raise = (o: Partial<ActuationTickOpts>) => decideActuation(armed(), open, opts(o)).kind;
  assert.equal(raise({}), 'apply', 'the grid is there');
  assert.equal(raise({ gridPresent: null }), 'apply', 'nothing is known of it');
  assert.equal(raise({ gridPresent: false }), 'none');
  assert.equal(raise({ gridPresent: false, gridGoneNow: true }), 'none');
  assert.equal(raise({ gridPresent: false, gridGoneNow: false }), 'apply', '★ an outage that was over before the open cost the whole night');
  // What ends a charge that runs asks for no age, as before.
  assert.equal(decideActuation(ackedState(), T0 + 60_000, opts({ gridPresent: false, gridGoneNow: false })).kind, 'revert');
});

test('grid lost mid-window: revert NOW, flagged as the abort path', () => {
  const a = decideActuation(ackedState(), T0 + 60_000, opts({ gridPresent: false }));
  assert.deepEqual(a, { kind: 'revert', restorePct: 10, gridLossAbort: true });
});

test('grid UNKNOWN never aborts — normal schedule holds', () => {
  const a = decideActuation(ackedState(), T0 + 60_000, opts({ gridPresent: null, currentReservePct: 43 }));
  assert.deepEqual(a, { kind: 'applyVerified' }, 'null grid falls through to the readback, not the abort');
});

test('★★★ v1.225.0 — an abort that has begun goes on while the grid is unknown: its write did not get out, and the panel\'s word has grown old meanwhile', () => {
  const abort = { kind: 'revert', restorePct: 10, gridLossAbort: true };
  const begun = ackedState({ revertGridLossAbort: true, applyVerifiedAtMs: T0 + 2 });
  const now = T0 + 6 * 60_000, reads = { currentReservePct: 43 };
  assert.deepEqual(decideActuation(begun, now, opts({ ...reads, gridPresent: null })), abort, '★ no page and no push before the close, and the reserve stood raised');
  assert.deepEqual(decideActuation(begun, now, opts({ gridPresent: null, currentReservePct: null })), abort, 'the panel is not being read at all');
  assert.deepEqual(decideActuation(begun, now, opts({ ...reads, gridPresent: false })), abort);
  assert.deepEqual(decideActuation(begun, now, opts({ ...reads, gridPresent: true })), { kind: 'none' }, 'the grid is there: the night goes on, as before');
  assert.deepEqual(decideActuation({ ...begun, revertGridLossAbort: false }, now, opts({ ...reads, gridPresent: null })), { kind: 'none' }, 'none has begun');
  assert.deepEqual(decideActuation(begun, WINDOW.endMs + 1, opts({ ...reads, gridPresent: null })), abort, 'at the close it is still the grid\'s loss that ended the night');
  assert.deepEqual(decideActuation({ ...begun, revertedAtMs: now - 60_000 }, now, opts({ ...reads, gridPresent: null })), { kind: 'none' }, 'its write is out: the readback\'s turn');
  assert.deepEqual(decideActuation({ ...begun, foreignSettledAtMs: now - 60_000 }, now, opts({ currentReservePct: 30, gridPresent: null })), { kind: 'none' }, 'the reserve is someone else\'s');
});

test('grid-loss abort still beats the readback machinery (order: abort > due-revert > readback)', () => {
  const s = ackedState({ applyRetries: APPLY_MAX_RETRIES });
  assert.deepEqual(
    decideActuation(s, T0 + 1 + APPLY_VERIFY_AFTER_MS, opts({ gridPresent: false, currentReservePct: 10 })),
    { kind: 'revert', restorePct: 10, gridLossAbort: true });
});

test('window-close revert unchanged (no abort flag on the normal path)', () => {
  const a = decideActuation(ackedState(), WINDOW.endMs + 5 * 60_000 + 1, opts({}));
  assert.deepEqual(a, { kind: 'revert', restorePct: 10 });
});

/* ══ v1.161.0 — the raised envelope and the device's own ceiling ══════════ */

/**
 * Raising RESERVE_WRITE_MAX_PCT from 50 to 90 (configured 2026-09-16)
 * made a new outcome reachable: the panel accepts the write, moves its reserve
 * UP, and settles BELOW what was asked. Before v1.161.0 that read exactly like
 * the 2026-08-16 phantom — the write the cloud ACK'd and the device ignored —
 * so it would have burned both retries and then logged "write NEVER TOOK
 * EFFECT ... tonight's buy is forfeited", pushed it, and corrected the ledger
 * to actuated:0, all while the panel was holding a raised reserve and charging.
 *
 * Whether the SHP2 actually enforces a ceiling is UNVERIFIED — the old bound
 * called itself "documented" in four places and cited no document. These tests
 * are what make that question safe to leave open.
 */

test('★★★ a device that settles BELOW the target is a partial actuation, not a phantom', () => {
  const st = { targetPct: 90, attemptBaselinePct: 16 };
  assert.equal(deviceCeilingPct(st, 50), 50, 'the panel moved 16 → 50: real, just short');
  assert.equal(deviceCeilingPct(st, 89), 89);
  assert.equal(deviceCeilingPct(st, 17), 17, 'even one point of movement is movement');
});

test('★★★ a device that never moved is still the phantom, and must NOT be adopted', () => {
  const st = { targetPct: 90, attemptBaselinePct: 16 };
  assert.equal(deviceCeilingPct(st, 16), null, 'the 2026-08-16 case: unchanged reserve');
  assert.equal(deviceCeilingPct(st, 15), null, 'moved the WRONG way — not an actuation');
  assert.equal(deviceCeilingPct(st, 90), null, 'took it in full — the plain verified path');
  assert.equal(deviceCeilingPct(st, 95), null, 'at or above target is not a ceiling');
  assert.equal(deviceCeilingPct(st, null), null, 'a starved reading decides nothing');
  assert.equal(deviceCeilingPct({ targetPct: null, attemptBaselinePct: 16 }, 50), null);
  assert.equal(deviceCeilingPct({ targetPct: 90, attemptBaselinePct: null }, 50), null);
});

test('★★★ the ceiling is adopted BEFORE the retry ladder can page a forfeited buy', () => {
  const base: NightActuationState = {
    ...emptyActuationState(),
    day: '2026-09-16', targetPct: 90, buyKwh: 40,
    windowStartMs: 1_000_000, windowEndMs: 1_000_000 + 6 * 3_600_000,
    applyAttemptedAtMs: 900_000, attemptBaselinePct: 16,
    appliedAtMs: 900_000, priorReservePct: 16, applyLastAttemptMs: 900_000,
  };
  const opts = (currentReservePct: number | null): ActuationTickOpts =>
    ({ currentReservePct, gridPresent: true } as ActuationTickOpts);
  const after = 900_000 + APPLY_VERIFY_AFTER_MS + 1;

  const clamped = decideActuation(base, after, opts(50));
  assert.equal(clamped.kind, 'applyCeiling', 'not retryApply — re-asking cannot change the answer');
  assert.equal((clamped as { achievedPct: number }).achievedPct, 50);

  // The phantom keeps its ladder, untouched.
  assert.equal(decideActuation(base, after, opts(16)).kind, 'retryApply');
  // And a full take is still the plain verified path.
  assert.equal(decideActuation(base, after, opts(90)).kind, 'applyVerified');
});

test('a partial actuation survives a restart (requestedPct round-trips)', () => {
  const st = { ...emptyActuationState(), day: '2026-09-16', targetPct: 50, requestedPct: 90 };
  const back = coerceActuationState(JSON.parse(JSON.stringify(st)));
  assert.equal(back.targetPct, 50, 'the target is what the device HOLDS');
  assert.equal(back.requestedPct, 90, 'and the intent survives for the ledger');
  assert.equal(coerceActuationState({ day: '2026-09-16' }).requestedPct, null);
});

/* ══ v1.162.0 — the envelope has ONE definition, and the guards move together ══ */

/**
 * v1.161.0 raised RESERVE_WRITE_MAX_PCT to 90 but swept only clampReserveTarget and
 * setBackupReserveSoc's range check. FOUR more copies of the bare [10,50] pair survived:
 * the apply sanity bound on the live reserve, the lost-confirmation adoption baseline,
 * `restorable` on the revert path, and the refresh-cloud bound in ecoflow/commands.ts.
 *
 * ★★★ The apply guard and `restorable` are load-bearing AS A PAIR. While both read 50 the
 * system was still sound — the apply refused a current reserve above 50, so a baseline above
 * 50 could never be captured, so `restorable` never had to judge one. Raising ONE of the two
 * opens the end state this module exists to prevent: apply at 60, capture priorReservePct 60,
 * and `restorable` is false forever — the reserve never comes back down. These tests pin the
 * pairing, not the literals.
 */

const envBase = (over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(),
  day: '2026-09-16', targetPct: 90, buyKwh: 40,
  windowStartMs: 1_000_000, windowEndMs: 1_000_000 + 6 * 3_600_000,
  ...over,
});
// mode/writeReady are REQUIRED on ActuationTickOpts — omitting them let these tests
// pass for the wrong reason (undefined !== 'advisory'), which tsconfig.test.json caught.
const tick = (
  currentReservePct: number | null,
  over: Partial<ActuationTickOpts> = {},
): ActuationTickOpts => ({
  currentReservePct, gridPresent: true, socCoherent: true, vitalsRed: false,
  mode: 'auto', writeReady: true,
  ...over,
});

test('★★★ a raised reserve is ALWAYS restorable inside the envelope (else it strands)', () => {
  // Any baseline the apply can capture, the revert must be able to restore. If it
  // refuses one, the panel holds a raised reserve indefinitely.
  const st = envBase({ appliedAtMs: 1_000_000, priorReservePct: 40, targetPct: 50 });
  const d = decideActuation(st, 1_000_000 + 6 * 3_600_000 + REVERT_LAG_MS + 1, tick(50));
  assert.equal(d.kind, 'revert', 'a 40% baseline MUST revert — 40 is inside [10,50]');
  assert.equal(d.restorePct, 40);

  // Outside the envelope it correctly refuses to guess a revert target.
  const bad = envBase({ appliedAtMs: 1_000_000, priorReservePct: 95, targetPct: 50 });
  const db = decideActuation(bad, 1_000_000 + 6 * 3_600_000 + REVERT_LAG_MS + 1, tick(50));
  assert.notEqual(db.kind, 'revert', '95 is outside the envelope — never guess a restore target');
});

test('★★★ the apply guard and `restorable` read the SAME envelope', () => {
  // The invariant: any current reserve the APPLY will act on must also be one the
  // REVERT will restore. Walk the whole integer range and assert they agree.
  for (let cur = 0; cur <= 100; cur++) {
    const applyOk = decideActuation(
      envBase({ announcedAtMs: 1, targetPct: 95 }),
      1_000_000, tick(cur),
    ).kind === 'apply';
    const revertOk = decideActuation(
      envBase({ appliedAtMs: 1_000_000, priorReservePct: cur, targetPct: 95 }),
      1_000_000 + 6 * 3_600_000 + REVERT_LAG_MS + 1, tick(95),
    ).kind === 'revert';
    if (applyOk) {
      assert.ok(revertOk,
        `a reserve of ${cur}% can be raised FROM but not restored TO — it would strand`);
    }
  }
});

test('★★★ the apply ACTS across the whole envelope, not just near the floor', () => {
  // The negative cases below are not enough on their own: a guard NARROWED to, say,
  // [10,20] still refuses everything they test. These are the cases that catch that.
  const st = envBase({ announcedAtMs: 1, targetPct: 50 });
  assert.equal(decideActuation(st, 1_000_000, tick(11)).kind, 'apply');
  assert.equal(decideActuation(st, 1_000_000, tick(40)).kind, 'apply',
    'a 40% floor is inside [10,50] — the nightly apply must still raise from it');
  assert.equal(decideActuation(st, 1_000_000, tick(49)).kind, 'apply');
});

test('★★ a lost confirmation is adopted from a baseline anywhere in the envelope', () => {
  // Same trap in the other direction: a bound narrowed below the real floor orphans a
  // reserve the device really did raise, and its revert target is lost with it.
  const st = envBase({
    applyAttemptedAtMs: 900_000, appliedAtMs: null, revertedAtMs: null,
    attemptBaselinePct: 40, targetPct: 50,
  });
  const d = decideActuation(st, 1_000_000, tick(50));
  assert.equal(d.kind, 'adopt', 'the device reads the target — the write landed');
  assert.equal(d.priorPct, 40, 'and 40 is the revert target');
});

test('the apply refuses a live reserve outside the envelope', () => {
  const st = envBase({ announcedAtMs: 1, targetPct: 90 });
  assert.equal(decideActuation(st, 1_000_000, tick(16)).kind, 'apply', 'in-envelope proceeds');
  assert.equal(decideActuation(st, 1_000_000, tick(RESERVE_WRITE_MAX_PCT + 1)).kind, 'none');
  assert.equal(decideActuation(st, 1_000_000, tick(9)).kind, 'none');
  assert.equal(decideActuation(st, 1_000_000, tick(null)).kind, 'none');
});
