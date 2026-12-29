import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  decideForceCharge, forceChargeEnabled, desiredForceChargeCeilingPct, forceChargeInFlight,
  FORCE_CHARGE_MIN_RUN_MS, FORCE_CHARGE_MAX_RUN_MS, FORCE_CHARGE_OFF_VERIFY_AFTER_MS,
  FORCE_CHARGE_OFF_MAX_RETRIES, FORCE_CHARGE_OFF_PERSIST_EVERY_MS, FORCE_CHARGE_CEILING_VERIFY_AFTER_MS,
  FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS, FORCE_CHARGE_PLAN_RATE_KW, FORCE_CHARGE_JIT_BUFFER_MS,
  forceChargeStartAtMs, type ForceChargeOpts, forceChargeRateKw, FORCE_CHARGE_MIN_RATE_KW, shp2HouseLoadKw,
  FORCE_CHARGE_PROVEN_KW_PER_SLOT,
  forceChargeStopPct, forceChargeOffDeadlineMs, FORCE_CHARGE_OFF_DEADLINE_AFTER_OFF_MS,
  FORCE_CHARGE_OFF_DEADLINE_AFTER_WINDOW_MS, FORCE_CHARGE_CEILING_MIN_PCT, forceChargeCommandsOf,
  withoutLimitRepeats, FORCE_CHARGE_CEILING_SYNC_RETRIES,
} from '../src/nightForceCharge.js';
import {
  emptyActuationState, coerceActuationState, armFromPlan, RESERVE_WRITE_MAX_PCT,
  type NightActuationState, type ArmablePlan,
} from '../src/nightChargeActuator.js';
import { FORCE_CHARGE_COOLDOWN_MS } from '../src/ecoflow/commands.js';
import { classifyChange } from '../src/settingsDrift.js';
import { buildNightChargeMessage } from '../src/notify.js';
import type { NightChargePlan } from '../src/nightChargeAdvisor.js';
import { costCeilingKwh, costModeTargetKwh } from '../src/nightChargeAdvisor.js';

/**
 * v1.165.0 — force-charge rides the night-charge window.
 *
 * 2026-09-16: the SHP2 caps backupReserveSoc at 50 (a 90 write settled at 50). That
 * night the panel charged 16% -> 49% by 01:00 at ~15 kW into the pack, then sat
 * FLAT at 49% until 05:00 — four hours of overnight window unused. Force-charge
 * (`ch{n}ForceCharge`, the app's "Charge Now") continues past the reserve up to
 * the panel's own `foceChargeHight` ceiling.
 *
 * It is also the control behind the 2026-08-04 on-peak buy: a force-charge left ON
 * buys grid power at the day's highest rate for hours. So the tests below lean on
 * the OFF side: it must be unconditional, restart-safe, verified, and self-healing.
 */

const H = 3_600_000;
const WIN_START = Date.UTC(2026, 8, 17, 6, 0);   // 23:00 MST
const WIN_END = WIN_START + 6 * H;               // 05:00 MST

/** A night whose reserve write was applied AND verified — the only kind force-charge rides. */
const verifiedNight = (over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(),
  day: '2026-09-16', targetPct: 50, buyKwh: 40,
  windowStartMs: WIN_START, windowEndMs: WIN_END,
  applyAttemptedAtMs: WIN_START - 5 * 60_000, attemptBaselinePct: 16,
  appliedAtMs: WIN_START - 5 * 60_000, priorReservePct: 16,
  applyVerifiedAtMs: WIN_START + 60_000,
  forceChargeCeilingPct: 90, // the announced plan's economic ceiling
  ...over,
});
// v1.186.0 — a force-charge whose ON a readback already PROVED: these tests pin the OFF
// side, and an unverified ON with every slot reading OFF is now re-issued (forceChargeOn.test.ts).
const forcedNight = (over: Partial<NightActuationState> = {}): NightActuationState =>
  verifiedNight({
    forceChargeOnAtMs: WIN_START + 2 * 60_000, forceChargeSlots: [1, 2, 3],
    forceChargeOnVerifiedAtMs: WIN_START + 5 * 60_000, ...over,
  });

const opts = (over: Partial<ForceChargeOpts> = {}): ForceChargeOpts => ({
  enabled: true, gridPresent: true, gridStaLost: false,
  slotsOn: [], connectedSlots: [1, 2, 3], vitalsRed: false, socCoherent: true,
  ceilingReadbackPct: 90, // the panel already reads the fixture night's 90% ceiling
  // v1.167.0 — a pool far enough below the 90% target that the just-in-time start is
  // already due at MID (64 kWh needed ⇒ a ~6.7 h lead in a 6 h window). The JIT timing
  // itself is exercised below with a realistic 50% pool.
  poolSocPct: 20, fullKwh: 92,
  ...over,
});
const MID = WIN_START + 2 * H;

/* ══ the gate ═════════════════════════════════════════════════════════════ */

test('the gate is the options the owner already set — cost mode with a ceiling above the reserve', () => {
  const g = (o: Partial<Parameters<typeof forceChargeEnabled>[0]> = {}) => forceChargeEnabled({
    mode: 'auto', objective: 'cost', costMaxSocPct: 90, reserveWriteMaxPct: RESERVE_WRITE_MAX_PCT, ...o,
  });
  assert.equal(g(), true, 'the live config: auto + cost + 90');
  assert.equal(g({ mode: 'supervised' }), true);
  assert.equal(g({ mode: 'advisory' }), false, 'advisory never writes');
  assert.equal(g({ objective: 'resilience' }), false);
  assert.equal(g({ costMaxSocPct: 50 }), false, 'THE KILL SWITCH: a ceiling at the reserve buys nothing past it');
  assert.equal(g({ costMaxSocPct: Number.NaN }), false, 'an unparseable option fails closed');
});

test('the ceiling synced onto the panel is the owner ceiling, clamped to the device range', () => {
  assert.equal(desiredForceChargeCeilingPct(90), 90);
  assert.equal(desiredForceChargeCeilingPct(60), 80, 'the panel documents 80 as its minimum');
  assert.equal(desiredForceChargeCeilingPct(120), 100);
  assert.equal(desiredForceChargeCeilingPct(85.4), 85);
});

/* ══ ON — narrow, and only on a working night ═════════════════════════════ */

test('★★ ON rides only a night whose reserve write was applied AND verified', () => {
  assert.deepEqual(decideForceCharge(verifiedNight(), MID, opts()), { kind: 'on', slots: [1, 2, 3] });
  assert.equal(decideForceCharge(verifiedNight({ appliedAtMs: null }), MID, opts()).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight({ applyVerifiedAtMs: null }), MID, opts()).kind, 'none',
    'an unverified write is exactly the night the write path may not be working');
});

test('★★ ON is never before the window opens, nor too close to its end to matter', () => {
  assert.equal(decideForceCharge(verifiedNight(), WIN_START - 1, opts()).kind, 'none',
    'never before 23:00 — the overnight rate has not started');
  assert.equal(decideForceCharge(verifiedNight(), WIN_END - FORCE_CHARGE_MIN_RUN_MS, opts()).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight(), WIN_START, opts()).kind, 'on');
});

test('★★★ ON needs the grid KNOWN present — an unknown grid never starts a grid charge', () => {
  assert.equal(decideForceCharge(verifiedNight(), MID, opts({ gridPresent: null })).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight(), MID, opts({ gridPresent: false })).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight(), MID, opts({ gridStaLost: true })).kind, 'none',
    'the panel\'s own gridSta=0 vetoes a start even if the resolver says present');
});

test('★★ ON never takes ownership of an operator\'s Charge Now, and needs a live readback', () => {
  assert.equal(decideForceCharge(verifiedNight(), MID, opts({ slotsOn: [2] })).kind, 'none',
    'someone else switched force-charge on — it is theirs, and the OFF must not be ours to issue');
  assert.equal(decideForceCharge(verifiedNight(), MID, opts({ slotsOn: null })).kind, 'none');
});

test('ON respects every other guard, and happens at most once a night', () => {
  const n = verifiedNight();
  assert.equal(decideForceCharge(n, MID, opts({ enabled: false })).kind, 'none');
  assert.equal(decideForceCharge(n, MID, opts({ vitalsRed: true })).kind, 'none');
  assert.equal(decideForceCharge(n, MID, opts({ socCoherent: false })).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight({ cancelled: true }), MID, opts()).kind, 'none');
  assert.equal(decideForceCharge(verifiedNight({ revertedAtMs: MID - 1 }), MID, opts()).kind, 'none');
  assert.equal(decideForceCharge(n, MID, opts({ connectedSlots: [] })).kind, 'none');
  assert.deepEqual(decideForceCharge(n, MID, opts({ connectedSlots: [1, 3, 7] })), { kind: 'on', slots: [1, 3] },
    'only real slots');
  // Switched on, then switched off for the ceiling-free reasons — never again tonight.
  const done = forcedNight({ forceChargeOffAtMs: MID, forceChargeOffVerifiedAtMs: MID + 60_000 });
  assert.equal(decideForceCharge(done, MID + 2 * 60_000, opts()).kind, 'none');
});

test('★★★ v1.167.0 — ANY target above the reserve is reachable; the panel\'s 80% minimum no longer matters', () => {
  // Design (2026-09-17): force-charge runs until the desired percentage is reached, then
  // reverts. v1.165.0 refused every target under the panel's 80% force-charge minimum —
  // which was every sunny night, 2026-09-17's 64.3% included.
  assert.equal(decideForceCharge(verifiedNight({ forceChargeCeilingPct: 90 }), MID, opts()).kind, 'on');
  assert.equal(decideForceCharge(verifiedNight({ forceChargeCeilingPct: 64.3 }), MID, opts({ ceilingReadbackPct: 80 })).kind, 'on',
    'the 2026-09-17 night: now force-charged, with the panel\'s 80 as a backstop');
  assert.equal(decideForceCharge(verifiedNight({ forceChargeCeilingPct: 50 }), MID, opts()).kind, 'none',
    'at the reserve there is nothing to add');
  assert.equal(decideForceCharge(verifiedNight({ forceChargeCeilingPct: null }), MID, opts()).kind, 'none',
    'no announced ceiling (resilience mode, or a pre-1.165 record) never starts');
  assert.equal(decideForceCharge(verifiedNight({ forceChargeCeilingPct: Number.NaN }), MID, opts()).kind, 'none');
});

test('★★★ JUST IN TIME: it starts late enough to arrive AT the target as the window closes', () => {
  // A realistic night: the reserve has carried the pack to 50% and holds the house on grid.
  // Starting at 23:00 would reach 64.3% by ~02:00 and let the house draw it back toward 50
  // (≈57% by 05:00). Starting late leaves nothing to drain.
  const n = verifiedNight({ forceChargeCeilingPct: 64.3 });
  const o = opts({ ceilingReadbackPct: 80, poolSocPct: 50, fullKwh: 92.16 });
  const startAt = forceChargeStartAtMs(WIN_END, 64.3, 50, 92.16);
  // 13.18 kWh at the planned 10 kW = 79 min, + the 15 min buffer ⇒ ~94 min before 05:00.
  assert.equal(Math.round((WIN_END - startAt) / 60_000), 94);
  assert.equal(decideForceCharge(n, MID, o).kind, 'none', 'at 01:00 it holds off — hours early would drain');
  assert.match((decideForceCharge(n, MID, o) as { why?: string }).why ?? '', /^just in time/);
  assert.equal(decideForceCharge(n, startAt - 1, o).kind, 'none');
  assert.equal(decideForceCharge(n, startAt, o).kind, 'on', '…and starts at the last responsible moment');
});

test('the start moves with the pool, and the plan rate is deliberately below the measured ~15 kW', () => {
  assert.equal(FORCE_CHARGE_PLAN_RATE_KW, 10, 'an EV sharing the grid input slows the pack — plan below the measured peak');
  assert.equal(FORCE_CHARGE_JIT_BUFFER_MS, 15 * 60_000);
  const lead = (soc: number) => WIN_END - forceChargeStartAtMs(WIN_END, 80, soc, 100);
  assert.ok(lead(50) > lead(70), 'a fuller pack starts later');
  assert.equal(lead(80), FORCE_CHARGE_JIT_BUFFER_MS, 'nothing needed ⇒ only the buffer');
});

test('★★ the "why" while waiting is STABLE — a reason that changed every tick would log every tick', () => {
  const n = verifiedNight({ forceChargeCeilingPct: 64.3 });
  const w = (soc: number) => (decideForceCharge(n, MID, opts({ ceilingReadbackPct: 80, poolSocPct: soc, fullKwh: 92.16 })) as { why?: string }).why;
  assert.equal(w(50), w(51), 'the computed start moves with the SoC; the logged reason must not');
});

test('★★ the panel\'s ceiling is synced as soon as the night is live — hours BEFORE the start', () => {
  // Its readback takes minutes; waiting for the start moment to sync would delay the ON.
  const n = verifiedNight({ forceChargeCeilingPct: 64.3 });
  const d = decideForceCharge(n, WIN_START + 60_000, opts({ ceilingReadbackPct: 100, poolSocPct: 30, fullKwh: 92.16 }));
  assert.deepEqual(d, { kind: 'syncCeiling', pct: 80, prior: 100 },
    'at 23:01 — the start is hours away; below 80 the panel\'s 80 is the BACKSTOP for a failed software stop');
});

test('★★ below-target guards: at or past the target, or with no live pool reading, it does not start', () => {
  const n = verifiedNight({ forceChargeCeilingPct: 64.3 });
  const why = (o: ForceChargeOpts) => (decideForceCharge(n, WIN_END - 60 * 60_000, o) as { why?: string }).why ?? '';
  assert.match(why(opts({ ceilingReadbackPct: 80, poolSocPct: 64.3 })), /already at tonight's 64\.3% target/);
  assert.match(why(opts({ ceilingReadbackPct: 80, poolSocPct: null })), /no live pool reading/);
  assert.match(why(opts({ ceilingReadbackPct: 80, fullKwh: null })), /no live pool reading/);
});

test('★★ arming captures the plan\'s ceiling — a fresher recompute never substitutes', () => {
  const a = armFromPlan(emptyActuationState(), '2026-09-17', { ...ARM, costCeilingSocPct: 84.2 }, WIN_END + 16 * H, 16);
  assert.equal(a!.forceChargeCeilingPct, 84.2);
  const r = armFromPlan(emptyActuationState(), '2026-09-17', { ...ARM, costCeilingSocPct: null }, WIN_END + 16 * H, 16);
  assert.equal(r!.forceChargeCeilingPct, null, 'resilience mode arms reserve-only');
  const back = coerceActuationState(JSON.parse(JSON.stringify(a)));
  assert.equal(back.forceChargeCeilingPct, 84.2, 'and it survives a restart');
});

test('★★ ONE definition of the economic ceiling — the planner and the force-charge share it', () => {
  // min(maxSoc, full - P90 morning surplus); a present forecast can only LOWER it.
  assert.deepEqual(costCeilingKwh({ fullKwh: 100, morningPvSurplusKwh: 25, maxSocPct: 90 }),
    { ceilingKwh: 75, basis: 'pv-headroom' });
  assert.deepEqual(costCeilingKwh({ fullKwh: 100, morningPvSurplusKwh: 5, maxSocPct: 90 }),
    { ceilingKwh: 90, basis: 'max-soc' });
  assert.deepEqual(costCeilingKwh({ fullKwh: 100, morningPvSurplusKwh: null, maxSocPct: 90 }),
    { ceilingKwh: 90, basis: 'max-soc' }, 'no forecast never means "fill to 100"');
  // costModeTargetKwh is the same ceiling floored by reserve and resilience.
  const t = costModeTargetKwh({ fullKwh: 100, reserveKwh: 16, morningPvSurplusKwh: 25, maxSocPct: 90, resilienceTargetKwh: 40 });
  assert.equal(t.targetKwh, 75);
  assert.equal(t.ceilingBasis, 'pv-headroom');
});

/* ══ OFF — unconditional ═══════════════════════════════════════════════════ */

test('★★★ OFF at window end — even with a STALE readback', () => {
  const d = decideForceCharge(forcedNight(), WIN_END, opts({ slotsOn: null }));
  assert.deepEqual(d, { kind: 'off', slots: [1, 2, 3], reason: 'windowEnd' },
    'switching off is time-based; it must never wait for a fresh reading');
  assert.equal(decideForceCharge(forcedNight(), WIN_END - 1, opts()).kind, 'none', 'held on inside the window');
});

test('★★★ OFF on every other stop condition', () => {
  const r = (n: NightActuationState, o = opts()) => (decideForceCharge(n, MID, o) as { reason?: string }).reason;
  assert.equal(r(forcedNight({ cancelled: true })), 'cancelled');
  assert.equal(r(forcedNight({ revertedAtMs: MID - 1 })), 'reverted');
  assert.equal(r(forcedNight(), opts({ gridPresent: false })), 'gridLoss');
  assert.equal(r(forcedNight(), opts({ gridStaLost: true })), 'gridLoss',
    'the panel\'s own gridSta=0 is an independent grid-loss signal');
  assert.equal(r(forcedNight({ windowEndMs: null })), 'windowEnd', 'a missing window cannot say when to stop');
});

test('★★★ v1.167.0 — OFF the moment the pack REACHES the target', () => {
  const n = forcedNight({ forceChargeCeilingPct: 64.3 });
  assert.deepEqual(decideForceCharge(n, MID, opts({ poolSocPct: 64.3 })), { kind: 'off', slots: [1, 2, 3], reason: 'target' });
  assert.equal(decideForceCharge(n, MID, opts({ poolSocPct: 64.2 })).kind, 'none', 'still short: keep charging');
  assert.equal(decideForceCharge(n, MID, opts({ poolSocPct: null })).kind, 'none',
    'an unknown SoC never ends it early — the window end and the panel\'s ceiling still do');
  assert.equal((decideForceCharge(n, WIN_END, opts({ poolSocPct: null })) as { reason?: string }).reason, 'windowEnd');
});

test('★★★ OFF is ENABLE-INDEPENDENT — disabling mid-night stops a force-charge we started', () => {
  assert.deepEqual(decideForceCharge(forcedNight(), MID, opts({ enabled: false })),
    { kind: 'off', slots: [1, 2, 3], reason: 'disabled' });
});

test('★★ MAX_RUN — a corrupted window can never hold a force-charge on', () => {
  const on = WIN_START + 2 * 60_000;
  const n = forcedNight({ forceChargeOnAtMs: on, windowEndMs: on + 48 * H }); // absurd window
  assert.equal(decideForceCharge(n, on + FORCE_CHARGE_MAX_RUN_MS - 1, opts()).kind, 'none');
  assert.equal((decideForceCharge(n, on + FORCE_CHARGE_MAX_RUN_MS, opts()) as { reason?: string }).reason, 'maxRun');
});

test('★★★ an ON stamped with no readable slot list switches off — and verifies — all three', () => {
  for (const slots of [null, [] as number[]]) {
    const n = forcedNight({ forceChargeSlots: slots });
    assert.deepEqual(decideForceCharge(n, WIN_END, opts()), { kind: 'off', slots: [1, 2, 3], reason: 'windowEnd' });
    const off = { ...n, forceChargeOffAtMs: WIN_END };
    assert.equal(decideForceCharge(off, WIN_END + 60_000, opts({ slotsOn: [2] })).kind, 'none',
      'slot 2 still ON must NOT read as "nothing still on"');
  }
});

/* ══ VERIFY — and it heals ════════════════════════════════════════════════ */

const offNight = (over: Partial<NightActuationState> = {}) =>
  forcedNight({ forceChargeOffAtMs: WIN_END, forceChargeOffLastAttemptMs: WIN_END, forceChargeOffReason: 'windowEnd', ...over });

test('OFF verifies by readback, waits on an unknown one, and re-issues the stragglers', () => {
  assert.equal(decideForceCharge(offNight(), WIN_END + 60_000, opts({ slotsOn: [] })).kind, 'offVerified');
  assert.equal(decideForceCharge(offNight(), WIN_END + 60_000, opts({ slotsOn: null })).kind, 'none');
  assert.equal(decideForceCharge(offNight(), WIN_END + 60_000, opts({ slotsOn: [2] })).kind, 'none', 'inside the grace');
  assert.deepEqual(
    decideForceCharge(offNight(), WIN_END + FORCE_CHARGE_OFF_VERIFY_AFTER_MS, opts({ slotsOn: [2, 3] })),
    { kind: 'offRetry', slots: [2, 3] },
  );
});

test('★★★ after the escalation the OFF KEEPS being re-issued — escalation changes loudness, not effort', () => {
  // Review finding: the first cut stopped writing after two re-issues (~18 min in). A
  // command path failing 05:00-05:18 then left force-charge ON through the weekday into
  // the 16:00 on-peak — the 2026-08-04 incident, rebuilt.
  // v1.168.0 — kept inside the wall-clock deadline (window end + 60 min), so this pins
  // the RETRY-BUDGET escalation; the deadline has its own tests below.
  const late = WIN_END + 5 * FORCE_CHARGE_OFF_VERIFY_AFTER_MS;
  const exhausted = offNight({ forceChargeOffRetries: FORCE_CHARGE_OFF_MAX_RETRIES });
  assert.deepEqual(decideForceCharge(exhausted, late, opts({ slotsOn: [1] })), { kind: 'offFailed', slots: [1] });
  const escalated = { ...exhausted, forceChargeOffEscalated: true, forceChargeOffLastAttemptMs: late };
  assert.equal(decideForceCharge(escalated, late + 60_000, opts({ slotsOn: [1] })).kind, 'none', 'no second page, no spam');
  assert.deepEqual(decideForceCharge(escalated, late + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, opts({ slotsOn: [1] })),
    { kind: 'offRetry', slots: [1] }, 'still re-issuing OFF, every 15 min, for as long as it reads ON');
  // v1.168.0 — past the wall-clock deadline it pages once more (its own record), then
  // the re-issue carries on.
  const paged = { ...escalated, forceChargeOffDeadlinePagedAtMs: WIN_END + H };
  assert.deepEqual(decideForceCharge(paged, late + 12 * H, opts({ slotsOn: [1] })),
    { kind: 'offRetry', slots: [1] }, '…including hours later, into the afternoon');
  assert.equal(decideForceCharge(escalated, late + 60_000, opts({ slotsOn: [] })).kind, 'offVerified',
    'fixed from the app — the record must resolve itself, or it wedges every later night');
});

test('the persistent re-issue stays above the per-slot write cooldown', () => {
  assert.ok(FORCE_CHARGE_OFF_PERSIST_EVERY_MS > FORCE_CHARGE_COOLDOWN_MS);
});

/* ══ the ceiling — read back before ON, restored after ═══════════════════ */

test('★★★ ON waits until the panel READS the night\'s ceiling — never on an unverified write', () => {
  // Review finding: ON in the same tick as an unverified ceiling write fills to whatever
  // the panel holds (100 live) — past the owner's 90 and past the solar headroom.
  const n = verifiedNight({ forceChargeCeilingPct: 90 });
  assert.equal(decideForceCharge(n, MID, opts({ ceilingReadbackPct: null })).kind, 'none', 'no live ceiling reading');
  assert.deepEqual(decideForceCharge(n, MID, opts({ ceilingReadbackPct: 100 })),
    { kind: 'syncCeiling', pct: 90, prior: 100 }, 'sync first, remembering the panel\'s own 100');
  const synced = { ...n, forceChargeCeilingAttemptedAtMs: MID, forceChargeCeilingPriorPct: 100 };
  assert.equal(decideForceCharge(synced, MID + 60_000, opts({ ceilingReadbackPct: 100 })).kind, 'none',
    'waits out the readback grace — no ON on a ceiling that has not landed');
  assert.deepEqual(decideForceCharge(synced, MID + FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, opts({ ceilingReadbackPct: 100 })),
    { kind: 'syncCeiling', pct: 90, prior: 100 }, 'one retry');
  const refused = { ...synced, forceChargeCeilingSyncRetries: 1 };
  assert.equal(decideForceCharge(refused, MID + 2 * FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, opts({ ceilingReadbackPct: 100 })).kind,
    'none', 'the panel will not take it: reserve-only tonight, never an overfill');
  // ★★★ v1.228.0 — but it is asked again every quarter of an hour, while the panel reads its own value: two tries six minutes apart cost the whole charge.
  const quarter = (o: object, s: object = {}, ms = FORCE_CHARGE_OFF_PERSIST_EVERY_MS) => decideForceCharge({ ...refused, ...s }, MID + ms, opts({ ceilingReadbackPct: 100, ...o }));
  assert.deepEqual(quarter({}), { kind: 'syncCeiling', pct: 90, prior: 100 });
  assert.equal(quarter({}, {}, FORCE_CHARGE_OFF_PERSIST_EVERY_MS - 1).kind, 'none', 'not before');
  assert.deepEqual(quarter({}, { forceChargeCeilingSyncRetries: 9 }), { kind: 'syncCeiling', pct: 90, prior: 100 }, 'for as long as the window has room for a charge');
  assert.equal(quarter({ ceilingReadbackPct: 80 }).kind, 'none', "someone's own value was written over once, and is not again");
  assert.deepEqual(quarter({ ceilingReadbackPct: 80 }, { forceChargeCeilingSyncRetries: 0 }), { kind: 'syncCeiling', pct: 90, prior: 100 }, 'that once');
  assert.equal(quarter({ ceilingTaken: true }).kind, 'none', "and so is the panel's own value, once the panel had taken the order: somebody put it back");
  assert.deepEqual(quarter({ ceilingTaken: true }, { forceChargeCeilingSyncRetries: 0 }), { kind: 'syncCeiling', pct: 90, prior: 100 }, 'that one too once');
  assert.deepEqual(decideForceCharge(synced, MID + 60_000, opts({ ceilingReadbackPct: 90 })),
    { kind: 'on', slots: [1, 2, 3] }, 'reads 90 → ON');
});

test('★★★ v1.228.0 the order of the ceiling that no other follows is the one called the last', () => {
  const day = WIN_END + 24 * 3600_000, quarter = FORCE_CHARGE_OFF_PERSIST_EVERY_MS;
  const owed = offNight({ forceChargeOffVerifiedAtMs: WIN_END + 60_000, forceChargeCeilingPriorPct: 100, forceChargeCeilingSyncedPct: 88, forceChargeCeilingRestoreAttempts: 40 });
  const last = (t: number, reads = 88) => decideForceCharge({ ...owed, forceChargeCeilingRestoreLastAttemptMs: t - quarter }, t, opts({ enabled: false, ceilingReadbackPct: reads }));
  assert.deepEqual(last(day - quarter), { kind: 'restoreCeiling', pct: 100, lastAttempt: false }, 'one more fits');
  assert.deepEqual(last(day - quarter + 1), { kind: 'restoreCeiling', pct: 100, lastAttempt: true });
  assert.equal(last(day + 1).kind, 'none');
  // Over another value than the night's: two orders, as before, and the second is the last.
  const other = (attempts: number) => decideForceCharge({ ...owed, forceChargeCeilingRestoreAttempts: attempts, forceChargeCeilingRestoreLastAttemptMs: attempts === 0 ? null : day - 3 * quarter }, day - 2 * quarter, opts({ enabled: false, ceilingReadbackPct: 95 }));
  assert.deepEqual([other(0), other(1), other(2).kind], [{ kind: 'restoreCeiling', pct: 100, lastAttempt: false }, { kind: 'restoreCeiling', pct: 100, lastAttempt: true }, 'none']);
});

test('★★★ v1.228.0 the orders of the ceiling repeated past the two of a night are not counted as this add-on at work', () => {
  const two = { ...verifiedNight(), forceChargeCeilingAttemptedAtMs: 1, forceChargeCeilingSyncRetries: FORCE_CHARGE_CEILING_SYNC_RETRIES, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS, forceChargeCeilingRestoreLastAttemptMs: 2 };
  assert.deepEqual(withoutLimitRepeats(two), two);
  assert.deepEqual(withoutLimitRepeats({ ...two, forceChargeCeilingSyncRetries: 2 }), { ...two, forceChargeCeilingSyncRetries: 2, forceChargeCeilingAttemptedAtMs: null });
  assert.deepEqual(withoutLimitRepeats({ ...two, forceChargeCeilingRestoreAttempts: 3 }), { ...two, forceChargeCeilingRestoreAttempts: 3, forceChargeCeilingRestoreLastAttemptMs: null });
});

test('★★★ v1.227.0 with night charging switched off: the ceiling is put back only while it reads what the night set, and for as long as that takes', () => {
  const done = offNight({ forceChargeOffVerifiedAtMs: WIN_END + 60_000, forceChargeCeilingPriorPct: 100, forceChargeCeilingSyncedPct: 88 });
  const t = WIN_END + 2 * 60_000;
  const undo = (s: typeof done, at: number, reads: number | null) => decideForceCharge(s, at, opts({ enabled: false, undoOnly: true, ceilingReadbackPct: reads }));
  assert.deepEqual(undo(done, t, 88), { kind: 'restoreCeiling', pct: 100, lastAttempt: false }, 'the night\'s own');
  assert.equal(undo(done, t, 90).kind, 'restoreCeiling', 'and the cost ceiling\'s, where the order that lowered it further was refused');
  assert.equal(undo(done, t, 100).kind, 'ceilingRestored');
  for (const theirs of [95, 85, 80]) {
    assert.equal(undo(done, t, theirs).kind, 'none', `★ ${theirs}: set by someone since`);
    assert.equal(decideForceCharge(done, t, opts({ ceilingReadbackPct: theirs })).kind, 'restoreCeiling', 'the control: with the feature on as before');
  }
  // The two tries of a night that another one follows are not the end of it here: none does. Every quarter of an hour, and never called the last.
  const spent = { ...done, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS, forceChargeCeilingRestoreLastAttemptMs: t };
  assert.equal(undo(spent, t + FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, 88).kind, 'none');
  assert.equal(undo(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS - 1, 88).kind, 'none');
  assert.deepEqual(undo(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, 88), { kind: 'restoreCeiling', pct: 100, lastAttempt: false });
  // v1.228.0 — with the feature on as well, over the night's own limit; over one that someone has set since it stays at the two tries.
  assert.equal(decideForceCharge(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS - 1, opts({ ceilingReadbackPct: 88 })).kind, 'none');
  assert.deepEqual(decideForceCharge(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, opts({ ceilingReadbackPct: 88 })), { kind: 'restoreCeiling', pct: 100, lastAttempt: false });
  assert.deepEqual([WIN_END + 24 * 3_600_000, WIN_END + 24 * 3_600_000 + 1].map((at) => decideForceCharge(spent, at, opts({ ceilingReadbackPct: 88 })).kind), ['restoreCeiling', 'none']);
  assert.equal(decideForceCharge(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, opts({ ceilingReadbackPct: 95 })).kind, 'none');
  assert.deepEqual(undo({ ...spent, forceChargeCeilingRestoreAttempts: 1 }, t + FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, 88), { kind: 'restoreCeiling', pct: 100, lastAttempt: false });
  // Switched off during the night and on again: the same, for the day the undo has; then as with the feature on.
  const again = (s: typeof done, at: number, reads: number) => decideForceCharge({ ...s, switchedOffAtMs: MID }, at, opts({ ceilingReadbackPct: reads }));
  assert.deepEqual(again(spent, t + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, 88), { kind: 'restoreCeiling', pct: 100, lastAttempt: false });
  assert.equal(again(done, t, 95).kind, 'none');
  // Not where that night has raised nothing: a limit left from the one before it goes back as it always did.
  assert.equal(decideForceCharge({ ...done, appliedAtMs: null, revertedAtMs: null, revertVerifiedAtMs: null, cancelled: true, switchedOffAtMs: MID }, t, opts({ ceilingReadbackPct: 87 })).kind, decideForceCharge({ ...done, appliedAtMs: null, revertedAtMs: null, revertVerifiedAtMs: null, cancelled: true }, t, opts({ ceilingReadbackPct: 87 })).kind);
  assert.deepEqual([again(spent, WIN_END + 24 * 3_600_000, 88).kind, again(spent, WIN_END + 24 * 3_600_000 + 1, 88).kind], ['restoreCeiling', 'none']);
});

test('★★★ the panel\'s own ceiling is RESTORED once tonight is done with it', () => {
  // Review finding: without this, an operator's storm-prep Charge Now silently stops at
  // tonight's 90 instead of the panel's 100 — forever, and nothing says so.
  const done = offNight({ forceChargeOffVerifiedAtMs: WIN_END + 60_000, forceChargeCeilingPriorPct: 100 });
  const t = WIN_END + 2 * 60_000;
  assert.deepEqual(decideForceCharge(done, t, opts({ ceilingReadbackPct: 90 })),
    { kind: 'restoreCeiling', pct: 100, lastAttempt: false });
  assert.equal(decideForceCharge(done, t, opts({ ceilingReadbackPct: 100 })).kind, 'ceilingRestored');
  assert.equal(decideForceCharge(done, t, opts({ ceilingReadbackPct: null })).kind, 'none');
  const tried = { ...done, forceChargeCeilingRestoreAttempts: 1, forceChargeCeilingRestoreLastAttemptMs: t };
  assert.equal(decideForceCharge(tried, t + 60_000, opts({ ceilingReadbackPct: 90 })).kind, 'none', 'readback grace');
  assert.deepEqual(decideForceCharge(tried, t + FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, opts({ ceilingReadbackPct: 90 })),
    { kind: 'restoreCeiling', pct: 100, lastAttempt: false }, 'the night\'s own limit: it goes on (v1.228.0)');
  assert.deepEqual(decideForceCharge(tried, t + FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, opts({ ceilingReadbackPct: 95 })),
    { kind: 'restoreCeiling', pct: 100, lastAttempt: true }, 'over another one the second is the last, and says so');
  const gaveUp = { ...tried, forceChargeCeilingRestoreAttempts: FORCE_CHARGE_CEILING_RESTORE_ATTEMPTS };
  assert.equal(decideForceCharge(gaveUp, t + 2 * FORCE_CHARGE_CEILING_VERIFY_AFTER_MS, opts({ ceilingReadbackPct: 90 })).kind, 'none');
  // Synced but never switched ON (e.g. the ON was refused) — restored once the night is over.
  const neverOn = verifiedNight({ forceChargeCeilingAttemptedAtMs: MID, forceChargeCeilingPriorPct: 100 });
  assert.equal(decideForceCharge(neverOn, WIN_END, opts({ ceilingReadbackPct: 90 })).kind, 'restoreCeiling');
  assert.notEqual(decideForceCharge(neverOn, MID, opts({ ceilingReadbackPct: 100 })).kind, 'restoreCeiling',
    'not mid-night: the night is still ours');
});

test('★★ an unrestored original is carried into the next night, so the restore returns the OWNER\'s value', () => {
  const failed = offNight({
    revertedAtMs: WIN_END + 5 * 60_000, forceChargeOffVerifiedAtMs: WIN_END + 60_000,
    forceChargeCeilingPriorPct: 100, forceChargeCeilingRestoreAttempts: 2,
  });
  const next = armFromPlan(failed, '2026-09-17', { ...ARM, costCeilingSocPct: 90 }, WIN_END + 16 * H, 16);
  assert.equal(next!.forceChargeCeilingPriorPct, 100, 'our leftover 90 must never be mistaken for the owner\'s ceiling');
  const clean = { ...failed, forceChargeCeilingRestoredAtMs: WIN_END + 10 * 60_000 };
  assert.equal(armFromPlan(clean, '2026-09-17', ARM, WIN_END + 16 * H, 16)!.forceChargeCeilingPriorPct, null);
  // and the next night's sync keeps it rather than capturing the leftover
  const n2 = verifiedNight({ forceChargeCeilingPriorPct: 100 });
  assert.deepEqual(decideForceCharge(n2, MID, opts({ ceilingReadbackPct: 85 })),
    { kind: 'syncCeiling', pct: 90, prior: 100 });
});

test('★★★ the verify grace outlasts the per-slot write cooldown', () => {
  // The re-issue goes through the same `charge-now-ch{n}` cooldown. A shorter grace
  // makes every retry come back rate-limited: the budget is spent on writes that
  // never reach the panel, and a merely-slow readback escalates as "stuck ON".
  assert.ok(FORCE_CHARGE_OFF_VERIFY_AFTER_MS > FORCE_CHARGE_COOLDOWN_MS,
    `${FORCE_CHARGE_OFF_VERIFY_AFTER_MS} must exceed ${FORCE_CHARGE_COOLDOWN_MS}`);
});

/* ══ restart safety and arming ════════════════════════════════════════════ */

test('★★ the force-charge record survives a restart, and garbage slots are dropped, not guessed', () => {
  const n = offNight({ forceChargeOffRetries: 1, forceChargeOffEscalated: true, forceChargeCeilingAttemptedAtMs: 5 });
  const back = coerceActuationState(JSON.parse(JSON.stringify(n)));
  assert.equal(back.forceChargeOnAtMs, n.forceChargeOnAtMs);
  assert.deepEqual(back.forceChargeSlots, [1, 2, 3]);
  assert.equal(back.forceChargeOffAtMs, WIN_END);
  assert.equal(back.forceChargeOffRetries, 1);
  assert.equal(back.forceChargeOffEscalated, true);
  assert.equal(back.forceChargeCeilingAttemptedAtMs, 5);
  assert.equal(forceChargeInFlight(back), true);
  const junk = coerceActuationState({ day: '2026-09-16', forceChargeOnAtMs: 1, forceChargeSlots: [0, 2, 9, 'x', 3.5] });
  assert.deepEqual(junk.forceChargeSlots, [2]);
  assert.equal(coerceActuationState({ day: '2026-09-16' }).forceChargeOnAtMs, null);
});

const ARM: ArmablePlan = {
  chargeTonight: true, basisComplete: true, buyKwh: 40, setpointSocPct: 50,
  window: { startMs: WIN_START + 24 * H, endMs: WIN_END + 24 * H },
};

test('★★★ arming refuses to bury a force-charge whose OFF never verified', () => {
  // armFromPlan returns a FRESH record. On a reverted night whose force-charge is
  // still unverified, that would erase the only record that knows to switch it off.
  const stuck = offNight({ revertedAtMs: WIN_END + 5 * 60_000 });
  assert.equal(armFromPlan(stuck, '2026-09-17', ARM, WIN_END + 16 * H, 16), null);
  const clean = { ...stuck, forceChargeOffVerifiedAtMs: WIN_END + 60_000 };
  assert.ok(armFromPlan(clean, '2026-09-17', ARM, WIN_END + 16 * H, 16), 'a verified OFF re-arms normally');
  assert.ok(armFromPlan(verifiedNight({ revertedAtMs: WIN_END + 5 * 60_000 }), '2026-09-17', ARM, WIN_END + 16 * H, 16),
    'a night that never force-charged is unaffected');
});

/* ══ settings drift — our own writes are not tampering ════════════════════ */

test('★★ settings-drift: our force-charge is own-write; an operator\'s is still reported', () => {
  const ch = { key: 'Smart Home Panel 2 · ch2ForceCharge', from: 'FORCE_CHARGE_OFF', to: 'FORCE_CHARGE_ON' } as never;
  const ceil = { key: 'Smart Home Panel 2 · foceChargeHight', from: 100, to: 90 } as never;
  const base = { targetPct: null, priorReservePct: null, nightActive: false };
  // v1.187.10 — own-write needs what was COMMANDED: ON to slot 2, and the 90% ceiling synced.
  const commands = forceChargeCommandsOf(forcedNight({ forceChargeCeilingAttemptedAtMs: WIN_START - 4 * 60_000 }));
  assert.equal(classifyChange(ch, { ...base, forceChargeActive: true, forceChargeCommands: commands }), 'own-write');
  assert.equal(classifyChange(ceil, { ...base, forceChargeActive: true, forceChargeCommands: commands }), 'own-write');
  assert.equal(classifyChange(ch, { ...base, forceChargeActive: true }), 'panel-side',
    'with nothing known to be commanded, a movement is never claimed as ours');
  assert.equal(classifyChange(ch, { ...base, forceChargeActive: false }), 'external',
    'an operator\'s Charge Now is exactly what the watchdog exists to report');
  assert.equal(classifyChange(ch, base), 'external');
  const reserve = { key: 'Smart Home Panel 2 · backupReserveSoc', from: 16, to: 50 } as never;
  assert.equal(classifyChange(reserve, { ...base, forceChargeActive: true }), 'external',
    'force-charge context never launders a reserve change');
});

/* ══ v1.187.10 — own-write means COMMANDED, not merely "inside the window" ═══════
 * 10-02 04:25:17 and 04:26:17: "ch2ForceCharge / ch1ForceCharge FORCE_CHARGE_ON →
 * FORCE_CHARGE_OFF (this add-on's night-charge write — not announced)" — 3-4 min BEFORE the
 * add-on's first OFF (04:29:18, "reached the 86.6% target"). The panel's own 87% ceiling had
 * stopped those slots; the context-only rule labelled every force-charge key inside the
 * window as ours, hiding that the backstop fired first. */

const slot = (n: number, from: string, to: string) =>
  ({ key: `Smart Home Panel 2 · ch${n}ForceCharge`, from, to }) as never;
const fcCtx = (night: NightActuationState) => ({
  targetPct: night.targetPct, priorReservePct: night.priorReservePct, nightActive: true,
  forceChargeActive: true, forceChargeCommands: forceChargeCommandsOf(night),
});
// The 10-01 night: ON to slots 1-3 at 03:04, ceiling synced to round(86.6) = 87.
const tenOne = (over: Partial<NightActuationState> = {}) => forcedNight({
  forceChargeCeilingPct: 86.6, forceChargeCeilingAttemptedAtMs: WIN_START - 4 * 60_000,
  forceChargeCeilingPriorPct: 100, ...over,
});

test('★★★ a slot turning OFF before our OFF was issued is PANEL-SIDE, not our write (the 10-02 04:25 lines)', () => {
  const n = tenOne(); // ON in flight, no OFF issued yet
  assert.equal(n.forceChargeOffAtMs, null);
  assert.equal(classifyChange(slot(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF'), fcCtx(n)), 'panel-side');
  assert.equal(classifyChange(slot(1, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF'), fcCtx(n)), 'panel-side');
});

test('★★★ …and once our OFF is issued, the same movement IS our write (the 04:31 ch3 line)', () => {
  const n = tenOne({ forceChargeOffAtMs: WIN_START + 5 * H, forceChargeOffReason: 'target' });
  assert.equal(classifyChange(slot(3, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF'), fcCtx(n)), 'own-write');
  // Our ON readback is ours while no OFF has been issued — and not after.
  assert.equal(classifyChange(slot(3, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'), fcCtx(tenOne())), 'own-write');
  assert.equal(classifyChange(slot(3, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'), fcCtx(n)), 'panel-side',
    'a slot back ON after our OFF is a manual Charge Now, not us');
});

test('★★ a slot this add-on never switched on is never its write', () => {
  const n = tenOne({ forceChargeSlots: [1, 2] });
  assert.equal(classifyChange(slot(3, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'), fcCtx(n)), 'panel-side');
  assert.deepEqual(forceChargeCommandsOf(n).onSlots, [1, 2]);
  // No ON issued at all (a ceiling-only night): no slot movement is ours.
  const ceilingOnly = verifiedNight({ forceChargeCeilingPct: 86.6, forceChargeCeilingAttemptedAtMs: WIN_START });
  assert.equal(forceChargeCommandsOf(ceilingOnly).onSlots, null);
  assert.equal(classifyChange(slot(1, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'), fcCtx(ceilingOnly)), 'panel-side');
  // A record with ON stamped but no slots kept: the OFF step's own fallback, slots 1-3.
  assert.deepEqual(forceChargeCommandsOf(tenOne({ forceChargeSlots: null })).onSlots, [1, 2, 3]);
});

test('★★ the ceiling is ours only at the value synced (round of the target) or restored', () => {
  const ceil = (from: number, to: number) => ({ key: 'Smart Home Panel 2 · foceChargeHight', from, to }) as never;
  const synced = tenOne();
  assert.deepEqual(forceChargeCommandsOf(synced).ceilingPcts, [87]);
  assert.equal(classifyChange(ceil(100, 87), fcCtx(synced)), 'own-write');
  assert.equal(classifyChange(ceil(100, 80), fcCtx(synced)), 'panel-side', 'a value we never wrote');
  assert.equal(classifyChange(ceil(87, 100), fcCtx(synced)), 'panel-side', 'the restore value before the restore was issued');
  const restoring = tenOne({ forceChargeCeilingRestoreLastAttemptMs: WIN_END + 3 * 60_000 });
  assert.deepEqual(forceChargeCommandsOf(restoring).ceilingPcts, [87, 100]);
  assert.equal(classifyChange(ceil(87, 100), fcCtx(restoring)), 'own-write', 'the 04:33 restore line');
  // No sync attempted: nothing written.
  assert.deepEqual(forceChargeCommandsOf(verifiedNight({ forceChargeCeilingPct: 86.6 })).ceilingPcts, []);
});

test('★★ outside a force-charge every force-charge key stays EXTERNAL, whatever was commanded', () => {
  const n = tenOne({ forceChargeOffAtMs: WIN_START + 5 * H });
  const ctx = { ...fcCtx(n), forceChargeActive: false };
  assert.equal(classifyChange(slot(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF'), ctx), 'external');
  assert.equal(classifyChange(slot(2, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'), ctx), 'external');
});

/* ══ v1.216.6 — a movement first seen BEFORE the command it matches is not ours ═══════════════
 * 2026-12-15: the panel's own 80 % stop turned slot 2 OFF at 04:31:22 (pool-diag); the drift tick confirmed it at 04:32:22, a
 * moment after the add-on's OFF was stamped, and logged it as "this add-on's night-charge write". */

const seen = (n: number, from: string, to: string, firstSeenMs: number | null) =>
  ({ key: `Smart Home Panel 2 · ch${n}ForceCharge`, from, to, firstSeenMs }) as never;

test('★★★ v1.216.6 — an OFF first seen before our OFF was issued is PANEL-SIDE, though our OFF is issued by its confirmation', () => {
  const offAt = WIN_START + 5 * H;
  const n = tenOne({ forceChargeOffAtMs: offAt, forceChargeOffReason: 'target' });
  assert.equal(forceChargeCommandsOf(n).offIssuedAtMs, offAt);
  assert.equal(forceChargeCommandsOf(n).onIssuedAtMs, n.forceChargeOnAtMs);
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', offAt - 60_000), fcCtx(n)), 'panel-side');
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', offAt - 1), fcCtx(n)), 'panel-side');
  // At or after the OFF: ours, as before (the write-ahead stamp precedes the write, so a sighting at the stamp may be ours).
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', offAt), fcCtx(n)), 'own-write');
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', offAt + 60_000), fcCtx(n)), 'own-write');
  // Unknown first sighting (a caller with no clock): judged as before.
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', null), fcCtx(n)), 'own-write');
  assert.equal(classifyChange(slot(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF'), fcCtx(n)), 'own-write');
});

test('★★ v1.216.6 — an ON first seen before our ON was issued is panel-side; after it, ours', () => {
  const n = tenOne();
  const onAt = n.forceChargeOnAtMs!;
  assert.ok(Number.isFinite(onAt));
  assert.equal(classifyChange(seen(1, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON', onAt - 30_000), fcCtx(n)), 'panel-side',
    'a Charge Now already on before ours was issued');
  assert.equal(classifyChange(seen(1, 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON', onAt + 30_000), fcCtx(n)), 'own-write');
  // The OFF time never judges an ON, nor the ON time an OFF.
  const off = tenOne({ forceChargeOffAtMs: onAt + 2 * H });
  assert.equal(classifyChange(seen(1, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', onAt + 1 * H), fcCtx(off)), 'panel-side',
    'seen before the OFF, after the ON: the panel');
  assert.equal(classifyChange(seen(1, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', onAt + 3 * H), fcCtx(off)), 'own-write');
  // A record with no OFF: no OFF time.
  assert.equal(forceChargeCommandsOf(n).offIssuedAtMs, null);
});

test('★★ v1.216.6 — a commands record without the times (absent) judges as before', () => {
  const ctx = { targetPct: null, priorReservePct: null, nightActive: true, forceChargeActive: true,
    forceChargeCommands: { onSlots: [2], offIssued: true, ceilingPcts: [] } };
  assert.equal(classifyChange(seen(2, 'FORCE_CHARGE_ON', 'FORCE_CHARGE_OFF', 1), ctx), 'own-write');
});

/* ══ wiring pin (index.ts has no seam a unit test can drive) — a SOURCE PIN, labelled ══ */
// v1.187.20 — the classify-and-log step moved into settingsDriftHold.ts's settleDriftTick, where
// settingsDriftHold.test.ts drives the panel-side and own-write lines behaviourally. index.ts keeps
// the classifier's context (driftActuatorContext), which the drift tick passes to it.
test('★★ SOURCE PIN: the drift tick classifies with the commanded writes', () => {
  const idx = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  const body = idx.slice(idx.indexOf('function driftActuatorContext('), idx.indexOf('\n}\n', idx.indexOf('function driftActuatorContext(')));
  assert.ok(body.includes('    forceChargeCommands: forceChargeCommandsOf(act),'));
  const tick = idx.slice(idx.indexOf('function runSettingsDriftTick('), idx.indexOf('\n}\n', idx.indexOf('function runSettingsDriftTick(')));
  assert.ok(tick.includes('      context: driftActuatorContext,'));
  // v1.216.6 — and on the tick's clock, so each change keeps when it was first seen.
  assert.ok(tick.includes('evaluateDrift(settingsDriftState, surface, Date.now())'), tick);
});

/* ══ the announcement says what the panel will be told ════════════════════ */

const chargePlan = (over: Partial<NightChargePlan> = {}): NightChargePlan => ({
  generatedAt: Date.now(), basisComplete: true, objective: 'cost_arbitrage',
  chargeTonight: true, buyKwh: 34, targetSocPct: 43.5, requiredExtraKwh: 30,
  bindingCap: 'chargePower', cushionShortfall: false, minProjSocPct: 0,
  minProjSocTsMs: null, baselineMinSocPct: 0, projSocAtWindowStartPct: null,
  preWindowMinSocPct: null, confidenceTier: 'forecast',
  window: { startMs: Date.now() + 2 * H, endMs: Date.now() + 8 * H },
  reserveFloorPct: 10, cushionPct: 15, rationale: 'x', ...over,
} as NightChargePlan);

test('the 21:30 announcement names the force-charge and its TARGET, and drops the under-statement', () => {
  const m = buildNightChargeMessage(chargePlan(), 'charge', {
    cancelDeadlineText: 'at 10:55 PM', targetPct: 50, forceChargeTargetPct: 64.3,
  });
  // v1.187.22 (recheck) — a plan with no expected start (issued before it, or no P50 basis): the
  // start is timed to finish by the window close, not "near the end of the window" (updated
  // deliberately; the timed shapes are pinned in nightChargeExpectedBuy.test.ts).
  assert.match(m.body, /Then, just in time to finish by the window close, it switches the panel's force-charge ON just long enough to reach ~64\.3%/);
  assert.match(m.body, /OFF when it gets there/);
  assert.doesNotMatch(m.body, /only expected to reach/,
    'on a force-charge night the reserve is not where charging stops');

  const plain = buildNightChargeMessage(chargePlan(), 'charge', { cancelDeadlineText: 'at 10:55 PM', targetPct: 50 });
  assert.doesNotMatch(plain.body, /force-charge/, 'a reserve-only night reads exactly as before');
  // v1.187.22 — the 43.5% is targetSocPct, the arrival projected on the islanded worst case the
  // plan is sized on: no longer pushed as what the pack is "expected to reach" (the rationale's
  // sizing sentence and the card name it, labelled).
  assert.doesNotMatch(plain.body, /expected to reach|43\.5%/);
});

/* ══ v1.170.0 — the software stop at EVERY target (the 80+ coast is retired) ══ */

test('★★★ an 80+ target is switched OFF when the pool reaches it — the coast is retired', () => {
  // Measured 2026-09-18: at the 90% ceiling grid import fell to 0 and the house drew the
  // pack 90 → 86% by 05:00 (Charge Now's slot state that night is the add-on's record — no OFF
  // was sent — not a readback). v1.170.0 retired the coast.
  const n = forcedNight({ forceChargeCeilingPct: 90 });
  assert.equal(decideForceCharge(n, MID, opts({ poolSocPct: 89 })).kind, 'none');
  assert.deepEqual(decideForceCharge(n, MID, opts({ poolSocPct: 90 })), { kind: 'off', slots: [1, 2, 3], reason: 'target' });
  assert.deepEqual(decideForceCharge(forcedNight({ forceChargeCeilingPct: 100 }), MID, opts({ poolSocPct: 100 })),
    { kind: 'off', slots: [1, 2, 3], reason: 'target' });
});

test('★★★ the rounding miss stays fixed: the stop is the panel\'s whole-number ceiling when lower', () => {
  assert.equal(forceChargeStopPct(85.3), 85, 'synced ceiling 85 — a whole-number reading never reaches 85.3');
  assert.equal(forceChargeStopPct(85.6), 85.6, 'ceiling 86 — the reading 86 passes 85.6');
  assert.equal(forceChargeStopPct(64.6), 64.6, 'below 80 the target is the stop');
  assert.equal(forceChargeStopPct(79.6), 79.6);
  assert.equal(forceChargeStopPct(99.6), 99.6);
  assert.deepEqual(decideForceCharge(forcedNight({ forceChargeCeilingPct: 85.3 }), MID, opts({ poolSocPct: 85 })),
    { kind: 'off', slots: [1, 2, 3], reason: 'target' });
  // …and a pack already at the stop is not switched on at all.
  assert.equal((decideForceCharge(verifiedNight({ forceChargeCeilingPct: 85.3 }), MID, opts({ poolSocPct: 85, ceilingReadbackPct: 85 })) as any).why,
    "the pack is already at tonight's 85.3% target");
});

test('the 21:30 announcement says OFF at the target for an 80+ night too', () => {
  const m = buildNightChargeMessage(chargePlan(), 'charge', {
    cancelDeadlineText: 'at 10:55 PM', targetPct: 50, forceChargeTargetPct: 90,
  });
  assert.match(m.body, /just long enough to reach ~90%, and OFF when it gets there/);
  assert.doesNotMatch(m.body, /runs on grid|stays on until/);
});

/* ══ v1.168.0 — the WALL-CLOCK deadline ═══════════════════════════════════ */

test('★★★ the deadline is the LATER of first-OFF + 30 min and window-end + 60 min', () => {
  assert.equal(FORCE_CHARGE_OFF_DEADLINE_AFTER_OFF_MS, 30 * 60_000);
  assert.equal(FORCE_CHARGE_OFF_DEADLINE_AFTER_WINDOW_MS, 60 * 60_000);
  assert.equal(forceChargeOffDeadlineMs(verifiedNight()), null, 'nothing of ours in flight — no deadline');
  assert.equal(forceChargeOffDeadlineMs(forcedNight()), WIN_END + H, 'ON, no OFF yet: window end + 60 min');
  assert.equal(forceChargeOffDeadlineMs(forcedNight({ forceChargeOffAtMs: MID })), WIN_END + H,
    'a 03:00 target OFF slow to verify does not wake the house before 06:00 — ON inside the cheap window costs nothing extra');
  assert.equal(forceChargeOffDeadlineMs(forcedNight({ forceChargeOffAtMs: WIN_END + 45 * 60_000 })), WIN_END + 75 * 60_000,
    'an OFF sent late still gets its 30 minutes');
  assert.equal(forceChargeOffDeadlineMs(forcedNight({ windowEndMs: null })), WIN_START + 2 * 60_000 + H,
    'no window: judged from the ON');
  assert.equal(forceChargeOffDeadlineMs(forcedNight({ forceChargeOffAtMs: WIN_END, forceChargeOffVerifiedAtMs: WIN_END + 60_000 })), null,
    'verified OFF — nothing to chase');
});

test('★★★ a STALE readback can no longer hold the alarm off forever — past the deadline it escalates, UNCONFIRMED', () => {
  const n = offNight(); // OFF sent at 05:00, never verified
  assert.equal(decideForceCharge(n, WIN_END + H - 1, opts({ slotsOn: null })).kind, 'none', 'before the deadline, it waits as before');
  assert.deepEqual(decideForceCharge(n, WIN_END + H, opts({ slotsOn: null })),
    { kind: 'offFailed', slots: [1, 2, 3], deadline: true, unconfirmed: true },
    'the v1.167.0 loop returned "none" here for as long as the panel stayed stale — into the on-peak');
});

test('★★★ an OFF the cloud keeps refusing is bounded by the deadline (non-ACK retries never counted)', () => {
  // forceChargeOffRetries stays 0 because index.ts counts only ACCEPTED re-issues — the
  // retry-budget escalation can never be reached. The clock can.
  const n = offNight({ forceChargeOffLastAttemptMs: WIN_END + 55 * 60_000, forceChargeOffRetries: 0 });
  assert.deepEqual(decideForceCharge(n, WIN_END + H, opts({ slotsOn: [2] })),
    { kind: 'offFailed', slots: [2], deadline: true, unconfirmed: false }, 'still reads ON: names the slot seen ON');
});

test('★★ past the deadline, slots reading OFF are VERIFIED, not escalated', () => {
  assert.equal(decideForceCharge(offNight(), WIN_END + 2 * H, opts({ slotsOn: [] })).kind, 'offVerified');
});

test('★★ an OFF never sent (the tick could not run) escalates at window end + 60 min', () => {
  const n = forcedNight();
  assert.deepEqual(decideForceCharge(n, WIN_END + H, opts({ slotsOn: null })),
    { kind: 'offFailed', slots: [1, 2, 3], deadline: true, unconfirmed: true });
  // Once the deadline has paged, it hands over: the OFF is still sent.
  assert.deepEqual(decideForceCharge({ ...n, forceChargeOffEscalated: true, forceChargeOffDeadlinePagedAtMs: WIN_END + H }, WIN_END + H, opts({ slotsOn: null })),
    { kind: 'off', slots: [1, 2, 3], reason: 'windowEnd' });
});

test('★★ the deadline pages ONCE — its own record hands over to the 15-min re-issue', () => {
  const esc = offNight({
    forceChargeOffEscalated: true, forceChargeOffDeadlinePagedAtMs: WIN_END + H, forceChargeOffLastAttemptMs: WIN_END + H,
  });
  assert.equal(decideForceCharge(esc, WIN_END + H + 60_000, opts({ slotsOn: null })).kind, 'none', 'no second page');
  assert.equal(decideForceCharge(esc, WIN_END + H + 60_000, opts({ slotsOn: [1] })).kind, 'none', 'no second page');
  assert.deepEqual(decideForceCharge(esc, WIN_END + H + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, opts({ slotsOn: [1] })),
    { kind: 'offRetry', slots: [1] });
});

test('★★★ an EARLIER escalation (possibly silent in quiet hours) does not disarm the deadline\'s page', () => {
  // Review 2026-09-17: a sub-80 target OFF at 03:30 that never takes escalates on the
  // retry budget at ~03:48 — inside BROADCAST_QUIET_HOURS, so push-only. Keyed on
  // forceChargeOffEscalated, the deadline was then skipped, and nothing was ever audible.
  const n = forcedNight({
    forceChargeCeilingPct: 75, forceChargeOffAtMs: MID, forceChargeOffLastAttemptMs: MID + 18 * 60_000,
    forceChargeOffReason: 'target', forceChargeOffRetries: FORCE_CHARGE_OFF_MAX_RETRIES, forceChargeOffEscalated: true,
  });
  assert.equal(decideForceCharge(n, WIN_END + H - 1, opts({ slotsOn: [1] })).kind, 'offRetry', 'the 15-min re-issue runs meanwhile');
  assert.deepEqual(decideForceCharge(n, WIN_END + H, opts({ slotsOn: [1] })),
    { kind: 'offFailed', slots: [1], deadline: true, unconfirmed: false }, 'the morning page still comes, at 06:00');
});

test('★★ escalated and BLIND: the OFF keeps being re-sent every 15 min (it is idempotent)', () => {
  // Review 2026-09-17: a stale readback plus one rejected 05:00 OFF sent exactly one OFF all
  // day — section 1 waited for a readback that never came.
  const esc = offNight({
    forceChargeOffEscalated: true, forceChargeOffDeadlinePagedAtMs: WIN_END + H, forceChargeOffLastAttemptMs: WIN_END + H,
  });
  assert.equal(decideForceCharge(esc, WIN_END + H + FORCE_CHARGE_OFF_PERSIST_EVERY_MS - 1, opts({ slotsOn: null })).kind, 'none');
  assert.deepEqual(decideForceCharge(esc, WIN_END + H + FORCE_CHARGE_OFF_PERSIST_EVERY_MS, opts({ slotsOn: null })),
    { kind: 'offRetry', slots: [1, 2, 3], unconfirmed: true });
  // Before the escalation, blind still means wait.
  assert.equal(decideForceCharge(offNight(), WIN_END + 30 * 60_000, opts({ slotsOn: null })).kind, 'none');
});

test('the deadline\'s page record survives a restart (coerced like every force-charge field)', () => {
  const back = coerceActuationState(JSON.parse(JSON.stringify(offNight({ forceChargeOffDeadlinePagedAtMs: WIN_END + H }))));
  assert.equal(back.forceChargeOffDeadlinePagedAtMs, WIN_END + H);
  assert.equal(coerceActuationState(JSON.parse(JSON.stringify(offNight()))).forceChargeOffDeadlinePagedAtMs, null);
  assert.equal(emptyActuationState().forceChargeOffDeadlinePagedAtMs, null);
});

/* ══ integration pins (index.ts has no seam a unit test can drive) ════════ */

import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8')
  .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('★★★ the force-charge step actually RUNS, in the order actuationStepOrder decides, each step in its own try', () => {
  // v1.187.0 (review) — the order and the per-step try moved into runActuationSteps /
  // actuationStepOrder (nightForceCharge.ts), tested behaviourally in
  // nightChargeCloseOffFirst.test.ts; this pins only that the tick wires both steps to them.
  const tick = INDEX.indexOf('async function runNightActuationTick(): Promise<void> {');
  assert.ok(tick > 0);
  const body = INDEX.slice(tick, INDEX.indexOf('async function runForceChargeTick(', tick));
  assert.ok(body.includes('await runActuationSteps(actuationStepOrder(nightActuationMem, Date.now()), {'));
  assert.ok(body.includes('      reserve: () => runNightActuationTickInner(),'), 'the reserve step is called');
  assert.ok(body.includes('      forceCharge: () => runForceChargeTick(),'), 'the force-charge step is called');
  assert.ok(body.indexOf('nightActuationInFlight = false;') > body.indexOf('await runActuationSteps('),
    'the in-flight latch is released after both steps');
});

test('★★★ WRITE-AHEAD: the ON intent is persisted before any ON write is issued', () => {
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  assert.ok(fn > 0);
  // v1.200.0 (review) — the intent is forceChargeOnStamp's (forceChargeOnAtMs: nowMs, the slots, the mode and the
  // panel ceiling read back; lineForceCharge.test.ts T6), on the leg's LIVE gates, persisted whole.
  const stamp = INDEX.indexOf('const onStamp = forceChargeOnStamp(state, nowMs, action.slots, forceChargeGatesOn(legRoleOf(state)));', fn);
  // v1.209.0 — the same persist also stamps the slots the ON is not sent to (forceChargeLeftOutSlots).
  const intent = INDEX.indexOf('persistNightActuation({ ...nightActuationMem, ...onStamp, forceChargeLeftOutSlots: pool.leftOut.length > 0 ? [...pool.leftOut] : null });', fn);
  const write = INDEX.indexOf("on: true, source: { ua: 'night-force-charge' }", fn);
  assert.ok(stamp > fn && intent > stamp && write > fn, 'all located');
  assert.ok(intent < write,
    'a lost confirmation must never orphan a force-charge — the OFF covers every slot attempted');
});

test('★★★ the OFF side OUTLIVES the master switch (NIGHT_CHARGE_ADVISOR_ENABLED=false)', () => {
  // Review finding: the actuation interval only exists inside `if (nightChargeEnabled)`,
  // and changing any option restarts the add-on — so flipping the most obvious switch
  // mid-night left force-charge ON with nothing left to switch it off.
  const gate = INDEX.indexOf('if (nightChargeEnabled) {');
  const safety = INDEX.indexOf('const forceChargeSafetyTick = setInterval(');
  assert.ok(gate > 0 && safety > 0);
  const gatedTick = INDEX.indexOf('const nightActuationTick = setInterval(', gate);
  assert.ok(safety > gatedTick, 'registered after (outside) the gated block');
  const body = INDEX.slice(safety, INDEX.indexOf('forceChargeSafetyTick.unref();', safety));
  assert.ok(body.includes('if (nightChargeEnabled) return;'), 'defers to the normal tick when it exists');
  assert.ok(body.includes('void runNightUndoTick();'));
  // v1.227.0 — what it runs: the force-charge OFF, then the reserve (reserveUndoFeatureOff.test.ts).
  const undo = INDEX.slice(INDEX.indexOf('async function runNightUndoTick('), safety);
  assert.ok(undo.includes('if (nightActuationInFlight) return;'), 'never concurrent with another tick');
  assert.ok(undo.includes('if (forceChargeInFlight(nightActuationMem)) {'), 'inert unless a force-charge of ours is in flight');
  assert.ok(undo.includes('runForceChargeTick({ forceDisabled: true })'), 'and it can only ever switch OFF');
});

test('★★★ grid-connected is gridSta === 1 ONLY — islanded (2) switches force-charge off', () => {
  // Review finding: the first cut tested `gridSta === 0` and would have MISSED the
  // islanded state (2) — exactly the outage case it exists for.
  assert.ok(INDEX.includes("gridStaLost: sp != null && typeof sp.gridSta === 'number' && sp.gridSta !== 1,"));
  assert.ok(!INDEX.includes('gridStaLost: sp?.gridSta === 0'));
});

test('★★ only an OFF the cloud ACCEPTED spends the readback budget', () => {
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const body = INDEX.slice(fn, INDEX.indexOf('const forceChargeSafetyTick', fn));
  assert.ok(body.includes('if (isRetry && acked > 0) {'),
    'a rejected or rate-limited OFF never reached the panel and must not count as the panel ignoring us');
});

test('★★ the escalation is audible, and its text no longer promises retries that do not happen', () => {
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const body = INDEX.slice(fn, INDEX.indexOf('const forceChargeSafetyTick', fn));
  const fail = body.indexOf('forceChargeOffEscalated: true');
  assert.ok(fail > 0);
  assert.ok(body.indexOf("broadcast.announce(\n      'critical',", fail) > fail
    || body.indexOf("broadcast.announce(", fail) > fail, 'spoken critical, like a stuck reserve');
  assert.ok(body.includes('keeps sending OFF every 15 minutes'), 'the push states what actually happens');
});

/* ══ v1.166.0 — "chose not to" must never read like "broke" ═══════════════ */

test('★★★ every declined START says WHY — a reserve-only night is a decision, not a fault', () => {
  const why = (n: NightActuationState, o = opts()) => (decideForceCharge(n, MID, o) as { why?: string }).why ?? '';
  assert.match(why(verifiedNight({ forceChargeCeilingPct: 48 })), /48% target is at or below the 50% reserve — the reserve alone reaches it/);
  // v1.200.0 (L8) — re-worded: the old text was false on a line night (a resilience night can force-charge).
  assert.match(why(verifiedNight({ forceChargeCeilingPct: null })), /no force-charge target tonight \(no cost ceiling and no outage line above the 50% reserve\) — reserve-only night/);
  assert.match(why(verifiedNight(), opts({ enabled: false })), /^disabled/);
  assert.match(why(verifiedNight(), opts({ slotsOn: [2] })), /Charge Now is already ON for slot\(s\) 2 — that is the operator's/);
  assert.match(why(verifiedNight(), opts({ gridPresent: null })), /grid presence is unknown/);
  assert.match(why(verifiedNight(), opts({ gridStaLost: true })), /gridSta ≠ 1/);
  assert.match(why(verifiedNight({ applyVerifiedAtMs: null })), /waiting for the reserve write to be verified/);
  assert.match(why(verifiedNight(), opts({ ceilingReadbackPct: null })), /no live readback of the panel's force-charge ceiling/);
});

test('★★ the "why not" line fires only while a night is LIVE, once per reason', () => {
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const body = INDEX.slice(fn, INDEX.indexOf("if (action.kind === 'syncCeiling')", fn));
  assert.ok(body.includes('const live = (state.appliedAtMs != null || reserveRideReady(state)) && state.revertedAtMs == null && !state.cancelled'),
    'never logged during the day, or after the night is reverted — only while a decision is being made');
  assert.ok(body.includes('if (!forceChargeWhyLogged.reasons.has(action.why)) {'), 'one line per distinct reason');
  assert.ok(body.includes('force-charge NOT starting for'));
});

test('★★ the 21:30 ARMED line states tonight\'s force-charge decision up front', () => {
  // v1.200.0 — the note reads the plan too (a line night's expected start).
  assert.ok(INDEX.includes("'cancellable until the write moment'}. ${forceChargeArmNote(armedCandidate, plan)}"));
  const note = INDEX.slice(INDEX.indexOf('function forceChargeArmNote('), INDEX.indexOf('async function runForceChargeTick('));
  assert.ok(note.includes('which reaches it alone') && note.includes('ELIGIBLE — just in time'), 'both outcomes are named');
});

test('★★★ v1.168.0 — with the panel MISSING from the device list, the deadline still runs and still alarms', () => {
  // Before: `if (!shp2) return;` — a panel dropped from the list skipped the whole tick,
  // so nothing could escalate a force-charge of ours left ON.
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const noPanel = INDEX.indexOf('if (!shp2) {', fn);
  const firstRead = INDEX.indexOf('shp2.projection', fn);
  assert.ok(fn > 0 && noPanel > fn && noPanel < firstRead, 'the no-panel branch comes before any read of the panel');
  const branch = INDEX.slice(noPanel, INDEX.indexOf('return;\n  }', noPanel));
  assert.ok(branch.includes('decideForceCharge(state, nowMs,'), 'it still asks the decision (only the deadline can answer)');
  assert.ok(branch.includes("if (blind.kind === 'offFailed') await escalateForceChargeStuck(state, blind);"),
    'and escalates what it answers — and nothing else: there is no panel to write to');
  assert.ok(branch.includes('slotsOn: null'), 'with every input unknown');
});

test('★★★ v1.168.0 — every stuck/unconfirmed path goes through ONE escalation, which says "could not confirm" when blind', () => {
  const fn = INDEX.indexOf('async function escalateForceChargeStuck(');
  assert.ok(fn > 0);
  const body = INDEX.slice(fn, INDEX.indexOf('async function runNightActuationTickInner(', fn));
  assert.ok(body.includes('forceChargeOffEscalated: true'), 'pages once, then the 15-min re-issue takes over');
  assert.ok(body.includes('could not confirm that the panel'), 'a blind escalation never claims the panel "still reads ON"');
  assert.ok(body.includes('broadcast.announce(') && body.includes('sendNotification('), 'audible AND pushed');
  const tick = INDEX.slice(INDEX.indexOf('async function runForceChargeTick('), fn);
  assert.ok(tick.includes('await escalateForceChargeStuck(state, action);'), 'the retry-budget escalation uses it too');
});

test('★★ v1.168.0 — the deadline records its own page, and a silenced announcement is logged', () => {
  const fn = INDEX.indexOf('async function escalateForceChargeStuck(');
  const body = INDEX.slice(fn, INDEX.indexOf('async function runNightActuationTickInner(', fn));
  // v1.189.0 — through its leg slot: the active leg's record, or the trailing leg's.
  assert.ok(body.includes('forceChargeOffDeadlinePagedAtMs: action.deadline ? Date.now() : leg.get().forceChargeOffDeadlinePagedAtMs,'));
  assert.ok(body.includes("if (heard && heard.ok === false) {"), 'a quiet-hours suppression is visible in the log');
});

test('★ v1.170.0 — the 21:30 ARMED line says OFF at the target, for every target', () => {
  const fn = INDEX.indexOf('function forceChargeArmNote(');
  const body = INDEX.slice(fn, INDEX.indexOf('\n}\n', fn));
  assert.ok(body.includes('OFF when it gets there (software stop; panel ceiling'));
  assert.ok(!body.includes('panelHoldsTarget') && !body.includes('coasting on grid') && !body.includes('stays on until'));
});

/* ══ v1.169.0 — the LIVE charge rate: the grid-import cap less the house ═══ */

const LEG = Math.sqrt(0.86);

test('★★★ the pack gets what the house leaves under the grid-import cap — both measured regimes', () => {
  // 2026-09-18: grid pinned at 19.1 kW, house ~2.5 kW ⇒ the formula gives 15.4; the pack
  // took ~15.2 kW (SoC-derived, whole-percent steps).
  assert.ok(Math.abs(forceChargeRateKw({ gridCapKw: 19.1, houseLoadKw: 2.5, legEff: LEG })! - 15.4) < 0.1);
  // With the configured 17 kW coexistence cap the same night times at 13.4 — below the
  // measured rate, so the pack arrives a little EARLY, never short.
  const conf = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG })!;
  assert.ok(conf > 13.3 && conf < 13.5 && conf < 15.2);
  // 2026-08-02: the EV drew, panel load 14.0 kW, the pack took ~2.8 kW.
  assert.ok(Math.abs(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 14, legEff: LEG })! - 2.8) < 0.05);
});

test('★★★ a house drawing past the cap still yields a positive rate — the start is NOT pushed past the window end', () => {
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 20, legEff: LEG }), FORCE_CHARGE_MIN_RATE_KW);
  const n = verifiedNight({ forceChargeCeilingPct: 90 });
  const rate = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 20, legEff: LEG });
  assert.deepEqual(decideForceCharge(n, MID, opts({ poolSocPct: 50, chargeRateKw: rate })), { kind: 'on', slots: [1, 2, 3] },
    'a heavy house means START NOW, not never');
});

test('★★ unknown cap, house load or efficiency ⇒ null (the fixed 10 kW fallback times it)', () => {
  assert.equal(forceChargeRateKw({ gridCapKw: null, houseLoadKw: 2, legEff: LEG }), null);
  assert.equal(forceChargeRateKw({ gridCapKw: 0, houseLoadKw: 2, legEff: LEG }), null);
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: null, legEff: LEG }), null);
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: Number.NaN, legEff: LEG }), null);
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2, legEff: 0 }), null);
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: -3, legEff: LEG }), 17 * LEG, 'a negative load reads as none');
  const end = WIN_END;
  assert.equal(forceChargeStartAtMs(end, 90, 50, 92.16, null), forceChargeStartAtMs(end, 90, 50, 92.16));
  assert.equal(forceChargeStartAtMs(end, 90, 50, 92.16, 0.5), forceChargeStartAtMs(end, 90, 50, 92.16, FORCE_CHARGE_MIN_RATE_KW),
    'a known rate under the floor is FLOORED (start sooner) — never swapped for the faster fixed rate (start later, end short)');
});

test('★★★ the JIT start follows the live rate: 2026-09-18 replayed', () => {
  // 50% at 00:58, target 90, 92.16 kWh: at the fixed 10 kW it started 00:58 and arrived
  // 03:30 — 1.5 h early. At the live 13.4 kW it starts ~02:00; the pack (really ~14.6 kW)
  // then arrives ~04:31 — about 30 min early rather than 90 (the 17 kW cap is conservative).
  const fixed = forceChargeStartAtMs(WIN_END, 90, 50, 92.16);
  const live = forceChargeStartAtMs(WIN_END, 90, 50, 92.16, forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG }));
  assert.ok(live - fixed > 55 * 60_000 && live - fixed < 65 * 60_000, `later by ${(live - fixed) / 60_000} min`);
  // and decideForceCharge uses it: at the fixed-rate start it now holds off.
  const n = verifiedNight({ forceChargeCeilingPct: 90 });
  const rate = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG });
  assert.equal(decideForceCharge(n, fixed + 60_000, opts({ poolSocPct: 50, fullKwh: 92.16, chargeRateKw: rate })).kind, 'none');
  assert.equal(decideForceCharge(n, live, opts({ poolSocPct: 50, fullKwh: 92.16, chargeRateKw: rate })).kind, 'on');
  // A heavier house (EV) moves it EARLIER.
  const ev = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 14, legEff: LEG });
  assert.equal(decideForceCharge(n, fixed + 60_000, opts({ poolSocPct: 50, fullKwh: 92.16, chargeRateKw: ev })).kind, 'on');
});

test('★★★ index.ts times the start with the live rate, from ONE grid-cap reader shared with the planner', () => {
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const body = INDEX.slice(fn, INDEX.indexOf('async function escalateForceChargeStuck(', fn));
  assert.ok(body.includes('const gridCapKw = gridInputCapKwFromEnv();'));
  assert.ok(body.includes('const houseLoadKw = shp2HouseLoadKw(sp);'), 'the LIVE house load, from a fresh panel reading only');
  assert.ok(body.includes('gridCapKw, houseLoadKw, legEff: Math.sqrt(DISPATCH_ROUND_TRIP_EFFICIENCY),'));
  assert.ok(body.includes('    chargeRateKw,\n    evDisplacedKwh,\n'), 'both reach the decision');
  assert.ok(INDEX.includes('const gridInputCapKw = gridInputCapKwFromEnv();'), 'the planner reads the same cap');
  // The EV energy comes only from a plan for THIS window, through the charge leg.
  assert.ok(body.includes('fcPlan?.window != null && fcPlan.window.endMs === state.windowEndMs'));
  assert.ok(body.includes('? evDisplacedPackKwh({') && body.includes('evKwh: fcPlan.evContention.windowEvKwh,'),
    'v1.173.0 — through evDisplacedPackKwh (the per-Core slack is taken off first)');
});

test('★★★ the house load is the circuits summed and converted W → kW (the recorder\'s panel_load)', () => {
  assert.equal(shp2HouseLoadKw({ circuits: [{ watts: 1500 }, { watts: 1000 }, { watts: null }, {}] }), 2.5);
  assert.equal(shp2HouseLoadKw({ circuits: [{ watts: 11500 }, { watts: 2500 }] }), 14, 'the EV charger is a circuit');
  assert.equal(shp2HouseLoadKw({ circuits: [{ watts: null }] }), null, 'no circuit reports a number');
  assert.equal(shp2HouseLoadKw({ circuits: [] }), null);
  assert.equal(shp2HouseLoadKw({}), null);
  assert.equal(shp2HouseLoadKw(null), null, 'no fresh panel reading');
  assert.equal(shp2HouseLoadKw({ circuits: [{ watts: Number.NaN }, { watts: 800 }] }), 0.8);
});

test('★★★ an EV predicted LATER in the window moves the start EARLIER (review F1, 2026-09-18)', () => {
  // The live reading at 01:00 cannot see a car that plugs in at 02:00; the planner's P90 EV
  // energy inside the window can. Every grid kWh it takes is ~0.93 kWh the pack does not get.
  const rate = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG });
  const noEv = forceChargeStartAtMs(WIN_END, 90, 50, 92.16, rate);
  const ev = forceChargeStartAtMs(WIN_END, 90, 50, 92.16, rate, 20 * LEG); // a 20 kWh session
  assert.ok(Math.abs((noEv - ev) - (20 * LEG / rate!) * H) < 1, 'earlier by exactly the displaced kWh at the rate');
  assert.equal(forceChargeStartAtMs(WIN_END, 90, 50, 92.16, rate, null), noEv, 'no prediction ⇒ no change');
  assert.equal(forceChargeStartAtMs(WIN_END, 90, 50, 92.16, rate, -5), noEv, 'a negative figure is ignored');
  const n = verifiedNight({ forceChargeCeilingPct: 90 });
  const between = noEv - 30 * 60_000;
  assert.equal(decideForceCharge(n, between, opts({ poolSocPct: 50, fullKwh: 92.16, chargeRateKw: rate })).kind, 'none');
  assert.equal(decideForceCharge(n, between, opts({ poolSocPct: 50, fullKwh: 92.16, chargeRateKw: rate, evDisplacedKwh: 20 * LEG })).kind, 'on',
    'with the EV budgeted, the same moment is already late enough to start');
});

test('★★★ v1.170.0 — with a Core out, the rate is bounded by what each connected Core is PROVEN to take', () => {
  assert.equal(FORCE_CHARGE_PROVEN_KW_PER_SLOT, 5.5, '2026-09-18: ~17.8 kW at the grid over three Cores × the charge leg');
  const three = forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 0, legEff: LEG, slotCount: 3 })!;
  assert.equal(three, 17 * LEG, 'all three connected: the bound (16.5) never binds');
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG, slotCount: 1 }), 5.5,
    'one Core: 5.5, not 13.4 — the start comes earlier instead of the night ending short');
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG, slotCount: 2 }), 11);
  assert.equal(forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG, slotCount: 0 }),
    forceChargeRateKw({ gridCapKw: 17, houseLoadKw: 2.5, legEff: LEG }), 'no count ⇒ no bound (ON needs a slot anyway)');
  const fn = INDEX.indexOf('async function runForceChargeTick(');
  const body = INDEX.slice(fn, INDEX.indexOf('async function escalateForceChargeStuck(', fn));
  // v1.209.0 — the count is forceChargePoolSlots' rateCount: the connected slots of hwSpec's three, less those the pool alarm counts out.
  assert.ok(body.includes('    slotCount: pool.rateCount,\n')
    && body.includes('  const pool = forceChargePoolSlots(hwSlots.filter((n) => n >= 1 && n <= SHP2_SOURCE_SLOTS), store.poolOutRead(shp2.sn), nowMs);\n'),
  'index.ts passes the connected count (v1.191.0: hwSpec\'s three slots; v1.209.0: of the Cores in the pool)');
});
