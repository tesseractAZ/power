/**
 * v1.212.1 — the stand-in for the hour in progress, held to the walk as v1.212.0 made it on every variant the year suites
 * plan: the measured-planner-walks groups (a write mode on four pool bases, advisory, a standing 50, the fixture's own
 * state) at 4, 8, 12, 16 and 20 h of cushion with the Cores' 270 W standby. islandedLeadHours.test.ts Y1 holds the same on
 * the year's two shapes at the fixture's own settings; this file is the bridge the other year suites stand on. They plan as
 * production does (fixtures/planWalk.ts); the records earlier releases left are held on the reference walk. What ties the
 * two together is here:
 *
 *  - a plan with no stand-in is the reference plan, byte for byte;
 *  - no charge is lost and no buy falls;
 *  - the written level and the cost stop fall only inside the window, on a cost night the reference walk marked short of its
 *    line and this walk holds: the part-hour is also time the charge can run, so the line is met, the cost ceiling's
 *    de-bias applies (it is kept off a night short of its line) and the ceiling, which is that night's setpoint, is lower.
 *    The buy is larger and the write is at or above the line. Counted and pinned, one row a cushion.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildNightChargeInputs, computeNightChargePlan, type NightChargeInputDeps, type NightChargePlan } from '../src/nightChargeAdvisor.js';
import { legacyIdentityCases } from './fixtures/legacyIdentityFixtures.js';
import { FIG_GROUPS, FIG_HOURS, FIG_SCALES, FIG_STANDBY_W, figKey, figToken, parseToken, stateDeps } from './fixtures/measuredPlannerWalksFigures.js';

const EPS = 1e-9;
const zero = () => ({ plans: 0, stoodIn: 0, moved: 0, holdToCharge: 0, setpointFalls: 0, writeFalls: 0, stopFalls: 0, shortfallCleared: 0, newShortfall: 0 });
/** Measured on v1.212.1, by cushion hours: 7 groups × 1,104 cases a row. */
const PIN_Y5: Record<number, ReturnType<typeof zero>> = {
  4: { plans: 7728, stoodIn: 4074, moved: 3439, holdToCharge: 61, setpointFalls: 1, writeFalls: 0, stopFalls: 1, shortfallCleared: 31, newShortfall: 29 },
  8: { plans: 7728, stoodIn: 4074, moved: 3439, holdToCharge: 61, setpointFalls: 1, writeFalls: 0, stopFalls: 1, shortfallCleared: 38, newShortfall: 56 },
  12: { plans: 7728, stoodIn: 4074, moved: 3439, holdToCharge: 38, setpointFalls: 0, writeFalls: 0, stopFalls: 0, shortfallCleared: 32, newShortfall: 39 },
  16: { plans: 7728, stoodIn: 4074, moved: 3439, holdToCharge: 27, setpointFalls: 0, writeFalls: 0, stopFalls: 0, shortfallCleared: 40, newShortfall: 27 },
  20: { plans: 7728, stoodIn: 4074, moved: 3439, holdToCharge: 21, setpointFalls: 0, writeFalls: 0, stopFalls: 0, shortfallCleared: 49, newShortfall: 41 },
};

test('★★★ Y5 every cushion, pool and write-mode variant against the walk as v1.212.0 made it: a plan with no stand-in is that plan; no charge is lost and no buy falls; a written level or a cost stop falls only inside the window where a shortfall clears, its buy larger and its write at or above its line', () => {
  const cases = legacyIdentityCases();
  const rows = Object.fromEntries(FIG_HOURS.map((h) => [h, zero()]));
  for (const [st, b] of FIG_GROUPS) for (const h of FIG_HOURS) for (const c of cases) {
    const n = rows[h];
    const sc = FIG_SCALES[b];
    const sd = stateDeps(c.deps, st);
    const inputs = buildNightChargeInputs({ ...sd, outageCushionHours: h, cushionStandbyW: FIG_STANDBY_W, ...(sc != null ? { cushionPoolScale: sc } : {}) } as NightChargeInputDeps);
    const ref: NightChargePlan = computeNightChargePlan(inputs, undefined, 'legacy');
    const now: NightChargePlan = computeNightChargePlan(inputs, undefined, 'count');
    const tag = `${figKey(st, b, h)} ${c.label}`;
    n.plans++;
    if (now.islandedLead == null) { assert.equal(JSON.stringify(now), JSON.stringify(ref), `${tag}: no stand-in, the reference plan`); continue; }
    n.stoodIn++;
    if (JSON.stringify({ ...now, islandedLead: undefined }) !== JSON.stringify(ref)) n.moved++;
    const inWindow = inputs.window != null && inputs.nowMs >= inputs.window.startMs;
    const x = parseToken(figToken(ref, sd)), y = parseToken(figToken(now, sd));
    assert.ok(!(x.charge && !y.charge), `${tag}: a charge lost`);
    assert.ok(!(ref.chargeTonight && !now.chargeTonight), `${tag}: a charge night held`);
    assert.ok((now.buyKwh ?? 0) >= (ref.buyKwh ?? 0) - EPS, `${tag}: buy ${ref.buyKwh} → ${now.buyKwh}`);
    if (!x.charge && y.charge) n.holdToCharge++;
    if (ref.cushionShortfall && !now.cushionShortfall) n.shortfallCleared++;
    if (!ref.cushionShortfall && now.cushionShortfall) n.newShortfall++;
    const setpointFell = ref.chargeTonight && now.chargeTonight && (now.setpointSocPct ?? -1) < (ref.setpointSocPct ?? -1) - EPS;
    const writeFell = x.charge && y.charge && y.written! < x.written!;
    const stopFell = x.stop != null && y.stop != null && y.stop < x.stop - EPS;
    if (setpointFell) n.setpointFalls++;
    if (writeFell) n.writeFalls++;
    if (stopFell) n.stopFalls++;
    if (setpointFell || writeFell || stopFell) {
      const what = `${tag}: setpoint ${ref.setpointSocPct} → ${now.setpointSocPct}, written ${x.written} → ${y.written}, stop ${x.stop} → ${y.stop}`;
      assert.ok(inWindow, `${what}: before the window nothing written falls`);
      assert.equal(now.objective, 'cost_arbitrage', `${what}: a cost night`);
      assert.ok(ref.cushionShortfall === true && now.cushionShortfall !== true, `${what}: the reference walk was short of its line, this walk holds it`);
      assert.ok((now.buyKwh ?? 0) > (ref.buyKwh ?? 0), `${what}: the buy is larger`);
      assert.ok(now.costCeilingSurplusKwh! > now.costCeilingSurplusRawKwh! + 0.005, `${what}: the ceiling's de-bias applied`);
      assert.ok(now.setpointSocPct! >= now.cushionLineSocPct! - EPS, `${what}: the write is at or above its ${now.cushionLineSocPct}% line`);
    }
  }
  assert.deepEqual(rows, PIN_Y5);
});
