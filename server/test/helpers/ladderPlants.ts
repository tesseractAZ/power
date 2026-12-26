/**
 * v1.221.0 — THE SAME POOL ON THREE PLANTS, for the tests of the SoC ladders in a panel outage: the pool of a plant with
 * one panel; that of the house panel of a plant with two; and that of the other panel there. The house ladder and
 * another panel's ladder are two pieces of code under one rule (src/socLadders.ts), and a case that holds for one must
 * hold for the other. On the outage rig (ladderOutageRig.ts). Serials are made up.
 */
import type { TestContext } from 'node:test';
import { rig, core, PANEL, GARAGE, CORE1, CORE2, CORE3, CORE9 } from './ladderOutageRig.js';
import type { CoreAnswer, PanelAnswer, PollStep, RigOptions, StreamAnswer } from './ladderOutageRig.js';

const { socAlarmMessage, socAlarmAdvisory, BATTERY_SOC_THRESHOLDS } = await import('../../src/batterySocAlarm.js');

export const PLANTS = ['one panel', 'the house panel of two', 'the other panel of two'] as const;
export type Which = (typeof PLANTS)[number];

/** The pool under test on one of the three plants. The other pool of a plant with two stands at 60 % with Grid OK. */
export function plantOf(t: TestContext, which: Which, o: RigOptions = {}) {
  const two = which !== 'one panel';
  const house = which !== 'the other panel of two';
  const sn = house ? PANEL : GARAGE;
  const other = house ? GARAGE : PANEL;
  const own = house ? [CORE1, CORE2, CORE3] : [CORE9];
  const others = !two ? [] : house ? [CORE9] : [CORE1, CORE2, CORE3];
  const name = house ? undefined : 'Garage Panel';
  const r = rig(t, { ...o, garage: two });
  const key = (p: string): 'panel' | 'garage' => (p === PANEL ? 'panel' : 'garage');
  let from = 0;
  return {
    r, sn, other, own, key,
    /** One poll's answers: the pool's panel, each of its Cores, and what each of their streams sends (left out: as before). */
    step: (panel: PanelAnswer, cores: CoreAnswer, streams?: StreamAnswer): PollStep => ({
      [key(sn)]: panel,
      ...(two ? { [key(other)]: { pool: 60, gridSta: 1 } } : {}),
      cores: { ...core(cores, own), ...core({ soc: 60, inW: 0, outW: 0 }, others) },
      ...(streams != null ? { streams: Object.fromEntries(own.map((c) => [c, streams])) } : {}),
    }),
    /** The line of a rung at its own priority, and the advisory said in its place on the grid. */
    say: (pct: number) => socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((x) => x.pct === pct)!, name),
    advisory: (pct: number, importLive = true) => socAlarmAdvisory(pct, name, importLive),
    /** The rungs whose critical is on record, as the ladder's state file has them. */
    owed: () => (r.file(house ? undefined : GARAGE)?.downgraded ?? []) as number[],
    /** What was announced since the last call. */
    fresh: (): string[] => { const all = r.said().slice(from); from = r.said().length; return all; },
  };
}
