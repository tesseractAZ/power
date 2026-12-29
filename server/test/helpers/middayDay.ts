/**
 * v1.228.0 — Monday 2026-12-21, 21:05, and what the whole-day tests of the daytime charge share: the start of a run on the rig of nightIndexRig.ts, the
 * lines without their words, the panel as the owner keeps it, and what runs on Tuesday from ten when nothing comes between.
 */
import assert from 'node:assert/strict';
import { rig, HOUR, type RigOptions } from './nightIndexRig.js';

/** A minute of December 2026 on the reference install (UTC−7). */
export const at = (d: number, h: number, m = 0, s = 0): number => Date.UTC(2026, 11, d, h + 7, m, s);
export const START = at(21, 21, 5, 17);
export const DAYTIME = { ARB_COST_WINDOW: 'super_off_peak' };
/** A charge of the night before, measured: the proof that the way to the panel works. */
export const PROOF = [{ plan_date: '2026-12-20', actuated: 1, delivered_kwh: 56.9, delivered_basis: 'source-charge', basis_complete: 1, charge_tonight: 1 }];
export const start = (o: Partial<RigOptions> = {}) => rig({ startMs: START, env: DAYTIME, ledger: PROOF, pool: 70, ...o });
export type Rig = Awaited<ReturnType<typeof start>>;
/** The lines without their words: what was done, and when. */
export const bare = (lines: string[]): string[] => lines.map((l) => l.replace(/^(\S+ \S+ (?:push\+card|push|card|spoken)): .*$/s, '$1'));
/** The panel as the owner keeps it. */
export const asKept = (r: Rig): void => {
  assert.deepEqual({ reserve: r.world.reserve, ceiling: r.world.ceiling, chargeNow: r.world.chargeNow }, { reserve: 16, ceiling: 100, chargeNow: [false, false, false] });
};
/** What runs from Tuesday ten o'clock, when nothing comes between. */
export const THE_DAY = [
  'Tue 10:00 reserve 50', 'Tue 10:01 ceiling 88', 'Tue 13:47 Charge Now on 1,2,3', 'Tue 14:20 Charge Now off 1,2,3', 'Tue 14:22 ceiling 100',
  'Tue 15:00 reserve 16', 'Tue 15:01 push+card',
];
export { HOUR };
