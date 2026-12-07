import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildNightChargeInputs, computeNightChargePlan, resolveCheapWindow, OVERNIGHT_WINDOW_SPEC,
  type NightChargePlan,
} from '../src/nightChargeAdvisor.js';
import { nextChargeableOpenMs, OVERNIGHT_CYCLE, resolveCheapWindow as cwResolveCheapWindow } from '../src/chargeWindows.js';
import { pvSurplusFromBand, surplusSpanEndMs } from '../src/chargeTaper.js';
import {
  legacyIdentityCases, legacyIdentityDigests, legacyMorningSurplus, planDigest, MODEL, periodIdAt,
} from './fixtures/legacyIdentityFixtures.js';

/**
 * R2 — THE OVERNIGHT PLAN DOES NOT MOVE.
 *
 * R2 threads a WindowSpec (the leg a plan sizes) through buildNightChargeInputs and
 * computeNightChargePlan and adds the terms a mid-day window needs: the PV acceptance bound on the
 * grid gain, the P50 PV credited against the expected buy, the taper ceiling, T_mid, the backup
 * hold. Each is a no-op on the overnight leg, where there is no sun. Nothing live consumes the
 * mid-day leg yet, so every plan the add-on makes must be the one it made before R2, byte for byte.
 *
 * legacyIdentity.golden.json holds the digest (JSON and key list) of 1,104 plans: a year of
 * live-shaped evenings, middays and mid-window recomputes (legacyIdentityFixtures.ts), and the
 * 2026-10-12 and 2026-09-29/30 nights. They were produced at 4d10c53, the tree before R2, and R2
 * reproduced every one.
 *
 * v1.194.0 — REGENERATED, deliberately. The planner's walks now store a PV surplus at the charge
 * leg (legEff, physics/chargeLeg.ts) instead of at unity, and the walks that cross a sunny day (the
 * post-window trough, a 13:00 recompute's carry to the window) moved: 472 of the 1,104 digests.
 * What it may move, and in which direction, is pinned below against the figures the planner
 * produced at 3fc751c3 (legacyIdentity.v1192.figures.json); the digests then hold the new plans
 * byte for byte, as they held the old ones.
 *
 * v1.196.0 — REGENERATED again, deliberately (the golden's `_amended` names every field that moved
 * and why: 870 digests): the overnight write setpoint on the islanded-outage basis is the leg's own
 * arm test (setpointOneTest.test.ts), a refused plan names its gate (noPlanReason.test.ts), and a
 * cost plan carries the PV factor beside the load factor (costCeilingPvDebias.test.ts). The charge
 * leg's direction is now held against the planner it joins without it
 * (legacyIdentity.withoutChargeLeg.figures.json), and the release as a whole against v1.192.0.
 * Since then the digests are the planner at v1.196.0, and every later plan must reproduce them.
 *
 * v1.199.0 — ON THE NAMEPLATE LINE. index.ts now passes the house pool's measured capacity scale
 * (cushionPoolScale), which converts an islanded-outage cushion to the panel's percent on the packs'
 * measured capacity and so moves the line of every plan the add-on makes on that basis. These cases
 * pass no scale, and a plan without one (or with a scale of 1) reproduces the digests byte for byte;
 * measuredCushionLine.test.ts holds the same year at the reference fleet's 0.944 to its own per-case
 * figures (measuredCushionLine.figures.json) and to its direction against these digests.
 *
 * v1.203.0 — REGENERATED, deliberately, for one change: the panel holds the pool one point under a reserve it charged up to
 * (PANEL_RESERVE_HOLD_UNDERSHOOT_PCT; 11 of 11 charge-ups to 50 closed at 49), so a line the reserve write holds is written at
 * its whole percent and one point more (lineReserveAskPct), and a line whose ⌈line⌉ + 1 is above 50 is the line force-charge's.
 * The digests before it are legacyIdentity.v1202.golden.json: computeNightChargePlan(inputs, 0) — the planner with no hold
 * point — reproduces every one, and the 166 that move are accounted for night by night below (the +1 and nothing else). The
 * v1.194.0 and v1.196.0 tests below measure their own changes, so they run on that planner too.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(readFileSync(resolve(HERE, 'fixtures/legacyIdentity.golden.json'), 'utf8')) as {
  generatedAt: string;
  digests: Record<string, string>;
};
type PlanFigures = Record<string, [number, number | null, number | null, number | null, number | null, number | null]>;
/** v1.194.0 — per case, the plan at 3fc751c3 (v1.192.0): [chargeTonight (1/0), buyKwh,
 *  expectedBuyKwh, setpointSocPct, requiredExtraKwh, targetSocPct]. */
const AT_V1192 = JSON.parse(readFileSync(resolve(HERE, 'fixtures/legacyIdentity.v1192.figures.json'), 'utf8')) as {
  generatedAt: string;
  figures: PlanFigures;
};
/** v1.196.0 — the same figures from the planner the charge leg now joins, without it: 3fc751c3
 *  with v1.196.0's write setpoint (the islanded-outage leg's line), basisBlockedBy and PV factor
 *  (lane commit 7f78fd6e). Until v1.196.0 the charge leg was held to its direction against
 *  AT_V1192; once the setpoint on that leg stopped being a walk, v1.192.0 no longer isolates it. */
const BEFORE_CHARGE_LEG = JSON.parse(readFileSync(resolve(HERE, 'fixtures/legacyIdentity.withoutChargeLeg.figures.json'), 'utf8')) as {
  generatedAt: string;
  figures: PlanFigures;
};
/** v1.203.0 — the digests before the reserve hold's point: v1.202.0's (v1.196.0's, unchanged since). */
const GOLDEN_V1202 = JSON.parse(readFileSync(resolve(HERE, 'fixtures/legacyIdentity.v1202.golden.json'), 'utf8')) as {
  generatedAt: string;
  digests: Record<string, string>;
};
const H = 3_600_000;
const plan = (deps: Parameters<typeof buildNightChargeInputs>[0]): NightChargePlan => computeNightChargePlan(buildNightChargeInputs(deps), undefined, 'legacy');
/** v1.203.0 — the planner with no hold point (computeNightChargePlan's holdUndershootPct 0): v1.202.0's plans. */
const plan0 = (deps: Parameters<typeof buildNightChargeInputs>[0]): NightChargePlan => computeNightChargePlan(buildNightChargeInputs(deps), 0, 'legacy');

test('★★★ v1.203.0 — THE +1, night by night: with no hold point every digest is v1.202.0\'s; with it 166 move, each a line the reserve write held, written ⌈line⌉ + 1, and nothing else', () => {
  assert.equal(GOLDEN_V1202.generatedAt, 'v1.196.0 (v1.195.0 + the islanded-outage write setpoint, basisBlockedBy, the PV factor)');
  const moved: string[] = [];
  const keys = new Map<string, number>();
  for (const c of legacyIdentityCases()) {
    const inputs = buildNightChargeInputs(c.deps);
    const p0 = computeNightChargePlan(inputs, 0, 'legacy');
    const p1 = computeNightChargePlan(inputs, undefined, 'legacy');
    assert.equal(planDigest(p0), GOLDEN_V1202.digests[c.label], `${c.label}: the planner with no hold point is v1.202.0's`);
    if (planDigest(p1) === planDigest(p0)) continue;
    moved.push(c.label);
    const diff = Object.keys({ ...p0, ...p1 }).filter((k) => JSON.stringify((p0 as never)[k]) !== JSON.stringify((p1 as never)[k]));
    for (const k of diff) keys.set(k, (keys.get(k) ?? 0) + 1);
    // Each one: the overnight leg's line, held by the reserve (the setpoint was ⌈line⌉, under 50), now one point above it.
    const ask0 = Math.ceil(((p0.cushionLineSocPct ?? NaN) * 1) - 1e-9);
    assert.equal(p0.cushionBasis, 'islanded-outage', c.label);
    assert.ok(p0.setpointSocPct === ask0 || p0.setpointSocPct === ask0 + 1 || (p0.setpointSocPct! > ask0 - 1 && p0.setpointSocPct! < ask0 + 1),
      `${c.label}: the setpoint was the line's whole percent, or a cost target within a point of it (${p0.setpointSocPct}, line ${p0.cushionLineSocPct})`);
    assert.ok(p1.setpointSocPct! <= 50 && p1.setpointSocPct! > p0.setpointSocPct!, `${c.label}: ${p0.setpointSocPct} → ${p1.setpointSocPct}`);
    // (A line stated at a whole percent may lie a hair above it, as 42.00: its whole percent is 43, written 44.)
    assert.ok(Number.isInteger(p1.setpointSocPct) && p1.setpointSocPct! - 1 >= p1.cushionLineSocPct! - 1e-9 && p1.setpointSocPct! - 2 < p1.cushionLineSocPct! + 0.01,
      `${c.label}: written ⌈line⌉ + 1 (${p1.setpointSocPct}, line ${p1.cushionLineSocPct})`);
    assert.deepEqual(diff.filter((k) => !['setpointSocPct', 'expectedWriteLevelPct', 'expectedBuyKwh', 'expectedDeliverableBound', 'rationale'].includes(k)), [], c.label);
    // The rationale moves only in the sentences that name the write: the headline (the level, the expected draw — a night that
    // expected no charge at the lower write can charge up to the higher one: 2027-04-24 +1 01:30, ~0.03 → ~1 kWh), the Expected:
    // clause and the reserve sentence, which names the point (and appears where the higher write first stands above the worst-case
    // arrival). Every other sentence — the sizing basis and worst-case buy, the cushion, the notes — is v1.202.0's word for word.
    const words = (p: NightChargePlan) => p.rationale
      .replace(/^(Charge (to|toward) ~[\d.]+% in the .+? window(: ~[\d.]+ kWh expected)?|Hold the reserve at \d+% in the .+? window: no charge expected)\./, '')
      .replace(/ Expected: [^]*?(?= Sized on )/, '')
      .replace(/ The reserve is set to \d+% \(the resilience requirement(: one point above the [\d.]+% outage line's whole percent, since the panel holds the pool one point under a reserve it charges up to)?\)\./g, '');
    assert.equal(words(p1), words(p0), `${c.label}: the rationale moves by its figures and the point's clause alone`);
  }
  assert.equal(moved.length, 166);
  assert.deepEqual(Object.fromEntries([...keys].sort()), { expectedBuyKwh: 90, expectedDeliverableBound: 2, expectedWriteLevelPct: 161, rationale: 161, setpointSocPct: 166 });
});

test('★★★ a year of overnight plans is byte-identical to the golden (no spec)', () => {
  const got = legacyIdentityDigests();
  const labels = Object.keys(GOLDEN.digests);
  assert.equal(labels.length, 1104);
  assert.deepEqual(Object.keys(got), labels, 'the same cases, in the same order');
  const moved = labels.filter((l) => got[l] !== GOLDEN.digests[l]);
  assert.deepEqual(moved, [], `${moved.length} plan(s) moved: ${moved.slice(0, 5).join('; ')}`);
});

test('★★★ ... and with the overnight spec passed explicitly (what index.ts passes)', () => {
  const got = legacyIdentityDigests((c) => ({ ...c.deps, windowSpec: OVERNIGHT_WINDOW_SPEC }));
  const moved = Object.keys(GOLDEN.digests).filter((l) => got[l] !== GOLDEN.digests[l]);
  assert.deepEqual(moved, []);
});

test('★★★ v1.201.0 — ... and with the Cores\' standby passed explicitly as 0 W: every digest less the key is the golden, and the key is only where the cushion is energy', () => {
  // index.ts now passes the runway's standby figure (cushionStandbyW). A figure of 0 W (both overhead options
  // set to 0) is the cushion without it: no number and no word moves; the plan states the 0 W it counted.
  let n = 0;
  for (const c of legacyIdentityCases()) {
    const p = plan({ ...c.deps, cushionStandbyW: 0 } as Parameters<typeof buildNightChargeInputs>[0]) as NightChargePlan & { cushionStandby?: unknown };
    const { cushionStandby, ...rest } = p;
    assert.equal(planDigest(rest as NightChargePlan), GOLDEN.digests[c.label], c.label);
    if (p.cushionBasis === 'islanded-outage') assert.deepEqual(cushionStandby, { w: 0, kwh: 0, basis: 'runway-overhead' }, c.label);
    else assert.equal('cushionStandby' in p, false, `${c.label}: a key off the islanded-outage basis`);
    n += 1;
  }
  assert.equal(n, 1104);
});

test('★★ ... and with a spec that pins the window the resolver finds, carries the default acceptance and no backup', () => {
  // The PV terms are evaluated, not skipped: an explicit acceptance (the default value), a pinned
  // window, an explicit null hold. With no sun in the window they change nothing.
  const got = legacyIdentityDigests((c) => {
    const w = resolveCheapWindow(c.deps.periodIdAt, c.deps.nowMs, c.deps.cheapPeriodId!, c.deps.windowScanHours);
    return {
      ...c.deps,
      windowSpec: { kind: 'overnight', role: 'cost', window: w, packAcceptKw: c.deps.chargeCapKw * c.deps.legEff, backupHold: null },
    };
  });
  const moved = Object.keys(GOLDEN.digests).filter((l) => got[l] !== GOLDEN.digests[l]);
  assert.deepEqual(moved, []);
});

test('★★★ v1.194.0 — the charge leg moves the year only toward buying more: no buy, no expected buy and no requirement falls', () => {
  // Against the planner without the charge leg, which credited a PV surplus at unity (v1.196.0:
  // with the night-charge changes it joins — BEFORE_CHARGE_LEG). A surplus stored at
  // legEff leaves every walk at or below where it was, so the trough the buy is sized on can only
  // fall and the buy can only rise. A setpoint may fall in two shapes only: a charge night whose
  // requirement rose but whose window cannot deliver more (the setpoint is the arrival, from a
  // lower pack at the open — the buy itself is unchanged), and a hold (nothing armed, nothing
  // required) whose setpoint is the no-buy pack at the close, which the charge leg lowers.
  const labels = Object.keys(GOLDEN.digests);
  assert.equal(BEFORE_CHARGE_LEG.generatedAt, '7f78fd6e');
  assert.deepEqual(Object.keys(BEFORE_CHARGE_LEG.figures), labels, 'the same cases, in the same order');
  // v1.203.0 — on the planner with no hold point (plan0): this test measures the charge leg, and the +1 is accounted above.
  const plans = new Map(legacyIdentityCases().map((c) => [c.label, plan0(c.deps)]));
  const ge = (a: number | null | undefined, b: number | null, what: string, l: string): void => {
    if (b == null) { assert.equal(a ?? null, null, `${l}: ${what} appeared`); return; }
    assert.ok(a != null && a >= b - 1e-9, `${l}: ${what} ${b} → ${a}`);
  };
  let buyRose = 0, expectedRose = 0, holdToCharge = 0, setpointFell = 0, setpointMoved = 0;
  let maxBuyRise = 0;
  for (const l of labels) {
    const [charge0, buy0, exp0, sp0, req0, tgt0] = BEFORE_CHARGE_LEG.figures[l];
    const p = plans.get(l)!;
    ge(p.buyKwh, buy0, 'buyKwh', l);
    ge(p.expectedBuyKwh, exp0, 'expectedBuyKwh', l);
    ge(p.requiredExtraKwh, req0, 'requiredExtraKwh', l);
    assert.ok(!(charge0 === 1 && !p.chargeTonight), `${l}: a charge night became a hold`);
    if (charge0 === 0 && p.chargeTonight) holdToCharge += 1;
    if (buy0 != null && p.buyKwh! > buy0 + 1e-9) { buyRose += 1; maxBuyRise = Math.max(maxBuyRise, p.buyKwh! - buy0); }
    if (exp0 != null && p.expectedBuyKwh! > exp0 + 1e-9) expectedRose += 1;
    if (sp0 == null) { assert.equal(p.setpointSocPct ?? null, null, l); continue; }
    if (p.setpointSocPct !== sp0) setpointMoved += 1;
    if (p.setpointSocPct! < sp0 - 1e-9) {
      setpointFell += 1;
      const windowBound = p.chargeTonight && p.requiredExtraKwh! > req0! + 1e-9 && p.buyKwh === buy0 && p.setpointSocPct === p.targetSocPct;
      const holdArrival = !p.chargeTonight && p.requiredExtraKwh === 0 && p.setpointSocPct === p.targetSocPct && p.targetSocPct! < tgt0!;
      assert.ok(windowBound || holdArrival, `${l}: setpoint ${sp0} → ${p.setpointSocPct} (requirement ${req0} → ${p.requiredExtraKwh}, buy ${buy0} → ${p.buyKwh})`);
    }
  }
  // The year as measured when the change was made (v1.194.0, against v1.192.0): 95 buys rise (by
  // up to 2.84 kWh), 118 expected buys rise, one hold becomes a charge (0.96 → 1.49 kWh, over the
  // 1 kWh minimum buy), and 264 setpoints move, 16 of them down.
  // v1.196.0 — re-measured against the planner it joins (BEFORE_CHARGE_LEG). The buys, the hold
  // that becomes a charge and the largest rise are the same: the write setpoint does not size a
  // buy. 64 setpoints move (was 264) and 5 fall (was 16): 200 of the setpoints the charge leg moved
  // were solved on the whole-house walk on the islanded-outage leg (112 resilience and 85 cost
  // charge nights, 3 holds) and are now the line or the cost target, which no walk reaches; 11 of
  // the 16 falls were cost charge nights among them. 108 expected buys rise (was 118): 13 rose only
  // through that walk's setpoint, now the line (9 of them expect no buy at all), and 3 rise from
  // the line's lower write level ('2027-06-26 21:30', '2027-06-26 +1 01:30', '2027-09-03 13:00').
  assert.deepEqual({ buyRose, expectedRose, holdToCharge, setpointMoved, setpointFell }, { buyRose: 95, expectedRose: 108, holdToCharge: 1, setpointMoved: 64, setpointFell: 5 });
  assert.ok(Math.abs(maxBuyRise - 2.84) < 0.005, `largest buy rise ${maxBuyRise}`);
  const flipped = labels.filter((l) => BEFORE_CHARGE_LEG.figures[l][0] === 0 && plans.get(l)!.chargeTonight);
  assert.deepEqual(flipped.map((l) => [l, BEFORE_CHARGE_LEG.figures[l][1], plans.get(l)!.buyKwh]), [['2027-08-25 21:30', 0.96, 1.49]]);
});

test('★★★ v1.196.0 — against v1.192.0, the charge leg and the write setpoint together: no buy and no requirement falls; an expected buy or a setpoint falls only on the islanded-outage leg', () => {
  // The release as a whole, against AT_V1192. The charge leg only raises a buy or a requirement and
  // the write setpoint sizes neither, so neither falls, and no charge night becomes a hold. The
  // setpoint on the islanded-outage (or disabled) leg is now the line or the cost target, not the
  // whole-house walk, so it and the expected buy drawn to it fall there (setpointOneTest.test.ts);
  // on the legacy-pct band the setpoint is still the walk, and falls only in the charge leg's two
  // shapes (above).
  const labels = Object.keys(GOLDEN.digests);
  assert.equal(AT_V1192.generatedAt, '3fc751c3');
  assert.deepEqual(Object.keys(AT_V1192.figures), labels, 'the same cases, in the same order');
  // v1.203.0 — on the planner with no hold point (plan0), as the test above.
  const plans = new Map(legacyIdentityCases().map((c) => [c.label, plan0(c.deps)]));
  let expectedFell = 0, setpointFell = 0;
  for (const l of labels) {
    const [charge0, buy0, exp0, sp0, req0, tgt0] = AT_V1192.figures[l];
    const p = plans.get(l)!;
    if (buy0 == null) assert.equal(p.buyKwh ?? null, null, `${l}: buyKwh appeared`);
    else assert.ok(p.buyKwh != null && p.buyKwh >= buy0 - 1e-9, `${l}: buyKwh ${buy0} → ${p.buyKwh}`);
    if (req0 == null) assert.equal(p.requiredExtraKwh ?? null, null, `${l}: requiredExtraKwh appeared`);
    else assert.ok(p.requiredExtraKwh != null && p.requiredExtraKwh >= req0 - 1e-9, `${l}: requiredExtraKwh ${req0} → ${p.requiredExtraKwh}`);
    assert.ok(!(charge0 === 1 && !p.chargeTonight), `${l}: a charge night became a hold`);
    const lineLeg = p.cushionBasis === 'islanded-outage' || p.cushionBasis === 'disabled';
    if (exp0 != null && p.expectedBuyKwh! < exp0 - 1e-9) {
      expectedFell += 1;
      assert.ok(lineLeg, `${l}: expectedBuyKwh ${exp0} → ${p.expectedBuyKwh} on the ${p.cushionBasis} basis`);
    }
    if (sp0 != null && p.setpointSocPct! < sp0 - 1e-9) {
      setpointFell += 1;
      const windowBound = p.chargeTonight && p.requiredExtraKwh! > req0! + 1e-9 && p.buyKwh === buy0 && p.setpointSocPct === p.targetSocPct;
      const holdArrival = !p.chargeTonight && p.requiredExtraKwh === 0 && p.setpointSocPct === p.targetSocPct && p.targetSocPct! < tgt0!;
      assert.ok(lineLeg || windowBound || holdArrival, `${l}: setpoint ${sp0} → ${p.setpointSocPct} on the ${p.cushionBasis} basis`);
    }
  }
  // Measured at v1.196.0: 122 expected buys and 381 setpoints fall, every one on the islanded-outage
  // leg (171 resilience and 200 cost charge nights, 10 holds).
  assert.deepEqual({ expectedFell, setpointFell }, { expectedFell: 122, setpointFell: 381 });
});

test('★★ the cases are not vacuous: buys, holds, force-charge starts, cost and resilience, null plans, mid-window', () => {
  const plans = legacyIdentityCases().map((c) => ({ c, p: plan(c.deps) }));
  const count = (f: (x: { c: (typeof plans)[number]['c']; p: NightChargePlan }) => boolean): number => plans.filter(f).length;
  // (At 4d10c53: 740 charge, 232 hold, 132 null, 524 cost, 216 resilience, 324 force-charge starts,
  // 562 expected buys, 248 mid-window, 100 long-gap, 71 EV-bound, 131 shortfall, 117 window-bound.)
  assert.ok(count((x) => x.p.chargeTonight) >= 600, 'charge nights');
  assert.ok(count((x) => !x.p.chargeTonight && x.p.basisComplete) >= 180, 'hold nights');
  assert.ok(count((x) => !x.p.basisComplete) >= 100, 'null plans');
  assert.ok(count((x) => x.p.objective === 'cost_arbitrage') >= 400, 'cost buys');
  assert.ok(count((x) => x.p.objective === 'resilience_cushion') >= 170, 'resilience buys');
  assert.ok(count((x) => typeof x.p.expectedForceChargeStartMs === 'number') >= 250, 'force-charge starts expected');
  assert.ok(count((x) => (x.p.expectedBuyKwh ?? 0) > 1) >= 450, 'expected buys');
  assert.ok(count((x) => x.p.window != null && x.c.deps.nowMs >= x.p.window.startMs) >= 200, 'mid-window recomputes');
  assert.ok(count((x) => x.p.longGapAhead === true) >= 80, 'long-gap nights');
  assert.ok(count((x) => x.p.bindingCap === 'evContention') >= 50, 'EV contention');
  assert.ok(count((x) => x.p.cushionShortfall) >= 100, 'cushion shortfalls');
  assert.ok(count((x) => x.p.expectedDeliverableBound === true) >= 90, 'window-bound expected buys');
});

test('★★ the premise: no overnight window hour of any case carries sun', () => {
  for (const c of legacyIdentityCases()) {
    const inputs = buildNightChargeInputs(c.deps);
    const w = inputs.window;
    if (!w) continue;
    for (const h of inputs.horizon) {
      if (h.ts < w.startMs || h.ts >= w.endMs) continue;
      assert.equal(h.pvP10W, 0, `${c.label}: P10 PV at ${new Date(h.ts).toISOString()}`);
      assert.ok(!(h.pvP50W ?? 0), `${c.label}: P50 PV at ${new Date(h.ts).toISOString()}`);
    }
  }
});

test('★★ the planDigest notices a field added with an undefined value', () => {
  const p = plan(legacyIdentityCases()[0].deps);
  assert.notEqual(planDigest({ ...p, reserveTargetBasis: undefined }), planDigest(p));
});

test('★★★ nextChargeableOpenMs under the overnight cycle is the 96 h overnight scan index.ts ran, every hour of a year', () => {
  const t0 = Date.UTC(2026, 9, 13, 7);
  for (let t = t0, i = 0; t < t0 + 366 * 24 * H; t += H, i++) {
    const from = t + (i % 2) * 30 * 60_000; // on the hour and on the half hour, alternately
    const legacy = resolveCheapWindow(periodIdAt, from, 'overnight', 96)?.startMs ?? null;
    assert.equal(i % 3 === 0 ? nextChargeableOpenMs(MODEL, from, OVERNIGHT_CYCLE) : nextChargeableOpenMs(MODEL, from), legacy, new Date(from).toISOString());
  }
});

test('★★★ the morning surplus helper is the loop index.ts ran inline, on every case', () => {
  for (const c of legacyIdentityCases()) {
    const w = resolveCheapWindow(c.deps.periodIdAt, c.deps.nowMs, c.deps.cheapPeriodId!, 30);
    const windowEndMs = w?.endMs ?? c.deps.nowMs;
    // The band the fixtures build, as the probabilistic forecast hours index.ts reads.
    const prob = c.deps.bandHours.map((h) => ({ ts: h.ts, p50W: h.pvP50W ?? 0, p90W: (h.pvP50W ?? 0) * 1.25, loadW: h.loadP50W ?? 0 }));
    const legacy = legacyMorningSurplus(prob, w, windowEndMs);
    const loads = new Map(prob.map((p) => [p.ts, p.loadW]));
    const now = w
      ? pvSurplusFromBand({ hours: prob, loadAt: (ts) => loads.get(ts), fromMs: windowEndMs, toMs: surplusSpanEndMs('overnight', windowEndMs, null) })
      : { p90Kwh: null, p50Kwh: null };
    assert.deepEqual([now.p90Kwh, now.p50Kwh], [legacy.p90, legacy.p50], c.label);
  }
});

test('★ resolveCheapWindow moved to chargeWindows.ts: the planner re-exports the same function', () => {
  assert.equal(resolveCheapWindow, cwResolveCheapWindow);
});

test('★★ wiring — index.ts plans the overnight leg: the overnight cycle, the overnight span, the overnight spec', () => {
  const index = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
  // R4 — a shadow leg (middayShadow.ts) pins its own; every live plan takes the overnight branch.
  assert.ok(index.includes('const nextRechargeMs: number | null = shadowLeg ? shadowLeg.nextRechargeMs : nextChargeableOpenMs(tariffModel, windowEndMs + HOUR_MS);'),
    'the horizon end is the overnight cycle\'s next open (no mid-day config passed until the switch)');
  assert.ok(index.includes("const morningEndMs = shadowLeg ? shadowLeg.surplusEndMs : surplusSpanEndMs('overnight', windowEndMs, null);"));
  assert.ok(index.includes("windowSpec: shadowLeg ? shadowLeg.spec : legRole === 'cost' ? OVERNIGHT_WINDOW_SPEC : { kind: 'overnight', role: legRole },"));
  assert.ok(index.includes('const window = shadowLeg ? (shadowLeg.spec.window ?? null)\n    : cheapPeriodId == null ? null : resolveCheapWindow(periodIdAt, nowMs, cheapPeriodId, 30, cheapNight);'));
  // The shadow passes a pinned leg, and so does the live morning refresh (R5, inert until the switch:
  // it plans only an armed super off-peak leg); no other caller does.
  assert.equal(index.split('shadowLeg: sizing').length - 1, 2, 'sizeShadowLeg and the morning refresh pin a leg');
  assert.ok(index.includes('const r = await recomputeNightChargePlan({ allowStalePanel, shadowLeg: sizing, shadowPvBasis: true });'));
  const refresh = index.slice(index.indexOf('async function runMorningRefreshTickInner('), index.indexOf('\n}\n', index.indexOf('async function runMorningRefreshTickInner(')));
  assert.ok(refresh.includes('const r = await recomputeNightChargePlan({ shadowLeg: sizing, maxWeatherAgeMs: REFRESH_MAX_WEATHER_AGE_MS });'));
  assert.match(refresh, /^async function runMorningRefreshTickInner\(nowMs: number\): Promise<void> \{\n {2}const due = liveRefreshDue\(nightCycleView\(\), nowMs\);\n {2}if \(due == null\) return;/);
  // v1.191.0 (W1) — the cheap period is the tariff's own (cheapPeriodIdOf: 'overnight' on the APS preset).
  assert.ok(index.includes('  const cheapPeriodId = cheapPeriodIdOf(tariffModel);'));
  assert.ok(index.includes('    periodIdAt, cheapPeriodId, cheapNight, windowScanHours: 30,'));
  // Per leg: the force-charge gate and the objective follow the leg's role.
  assert.ok(index.includes("const forceChargeOn = (role: ChargeLegRole = 'cost'): boolean => legForceChargeEligible(role, forceChargeEnabled({"));
  // v1.191.0 — ARB_OBJECTIVE is read through its config.ts row (the same 'cost'-in-any-case rule).
  assert.ok(index.includes("const objectiveMode = legObjective(legRole, option<'cost' | 'resilience'>('ARB_OBJECTIVE'));"));
  assert.equal(index.split('chooseChargeCycle(').length - 1, 0, 'the chooser is not wired to the actuator in this release');
  assert.equal(index.split('recomputeNightChargePlan({ role').length - 1, 0, 'every caller plans the overnight cost leg');
});
