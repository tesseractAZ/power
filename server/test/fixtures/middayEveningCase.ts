import { buildNightChargeInputs, computeNightChargePlan, type NightChargePlan } from '../../src/nightChargeAdvisor.js';
import { nextOnPeakStartMs } from '../../src/chargeWindows.js';
import type { TariffModel } from '../../src/tariff.js';
import { armCycle, emptyCycle, type ChargeCycleState } from '../../src/chargeCycle.js';
import { runMiddayShadowEvening, shadowCycleConfig, windowP50Kwh, type MiddayShadowRecord } from '../../src/middayShadow.js';
import type { MiddayEveningInput } from '../../src/middayEvening.js';
import { DAY, NOW, RATED, depsOf, phx, planOf, type CaseOpts } from './decemberEvening.js';

/**
 * v1.228.0 — THE SAME EVENING (decemberEvening.ts), on which the daytime charge may take the place of tonight's: for Tuesday 10:00–15:00. At 70 % in
 * the pool the outage backup holds with nothing bought (a low of about 33 % against a line of about 27 %), tonight's plan would buy about 18 kWh, and
 * the daytime plan expects about 10 kWh to 88 %.
 */

export { DAY, NIGHT, NOW, RATED, phx, rated } from './decemberEvening.js';
export const DAYTIME = { startMs: phx(2026, 12, 22, 10), endMs: phx(2026, 12, 22, 15) };
export const CFG = shadowCycleConfig('cost', 90);

export interface SizedEvening { rec: MiddayShadowRecord; backupPlan: NightChargePlan | null; costPlan: NightChargePlan | null }

/** Both legs, sized as the evening job sizes them (middayShadow.runMiddayShadowEvening on the real planner). */
export async function sizeEvening(o: CaseOpts & { day?: string; cycle?: ChargeCycleState } = {}): Promise<SizedEvening> {
  const nowMs = o.nowMs ?? NOW;
  const model = o.model ?? RATED;
  const day = o.day ?? DAY;
  let backupPlan: NightChargePlan | null = null;
  let costPlan: NightChargePlan | null = null;
  const rec = await runMiddayShadowEvening({
    nowMs, day, model, cfg: shadowCycleConfig('cost', o.costMaxSocPct ?? 90, o.outageCushionHours), mode: 'auto', chgMaxSocPcts: [100, 100, null],
    sizeLeg: async (sz) => {
      const d = depsOf({ ...o, sizing: sz });
      const plan = computeNightChargePlan(buildNightChargeInputs(d));
      if (sz.spec.role === 'cost') costPlan ??= plan; else backupPlan ??= plan;
      return { plan, ...windowP50Kwh(d.bandHours, sz.spec.window!) };
    },
    armProbe: (cands) => {
      const r = armCycle(o.cycle ?? emptyCycle(), day, cands.map((c) => ({ role: c.role, kind: c.kind, plan: c.plan, forceChargeEnabled: c.role === 'cost' })), nowMs, o.reservePct ?? 16);
      return { armed: r.legs.map((l) => l.leg), refused: r.refused };
    },
  });
  if (rec === 'panelStale') throw new Error('the fixture has no stale panel');
  return { rec, backupPlan, costPlan };
}

/** The candidate the evening job arms for the daytime charge. */
export const candidateOf = (plan: NightChargePlan, model: TariffModel = RATED) => ({
  role: 'cost' as const, kind: 'super_off_peak' as const, plan, forceChargeEnabled: true, lineForceChargeEnabled: true,
  nextOnPeakStartMs: plan.window != null ? nextOnPeakStartMs(model, plan.window.startMs) : null,
});

/** The rule's whole input on this evening, every condition met. */
export async function eveningInput(o: CaseOpts & { day?: string; cycle?: ChargeCycleState } = {}): Promise<Omit<MiddayEveningInput, 'spoken'>> {
  const nowMs = o.nowMs ?? NOW;
  const model = o.model ?? RATED;
  const day = o.day ?? DAY;
  const cycle = o.cycle ?? emptyCycle();
  const s = await sizeEvening(o);
  const arm = s.costPlan == null ? null : armCycle(cycle, day, [candidateOf(s.costPlan, model)], nowMs, o.reservePct ?? 16);
  return {
    nowMs, model, cfg: shadowCycleConfig('cost', o.costMaxSocPct ?? 90, o.outageCushionHours), mode: 'auto', cheapPeriodPinned: false, failed: null,
    day, overnight: planOf(o), ...s, cycle, liveReservePct: o.reservePct ?? 16,
    ledger: [{ plan_date: '2026-12-20', actuated: 1, delivered_kwh: 56.9, delivered_basis: 'source-charge' }],
    armRefusal: arm == null ? 'not sized' : arm.cycle == null ? arm.refused[0]?.reason ?? 'refused' : null,
  };
}
