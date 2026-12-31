/**
 * v1.212.1 — which worst-case walk a test plans on.
 *
 *  - 'count' (the default): the planner as it runs. Where the forecast lacks the hour in progress, the walks stand in for it
 *    (nightChargeAdvisor `islandedLeadHours`).
 *  - 'legacy': the walk as v1.212.0 made it, with no stand-in. Every record an earlier release left (a golden, a frozen
 *    figures part, a text captured at a named commit) was made on it, and so was every named night chosen for the path it
 *    takes. A test that holds the planner to such a record plans on it, by `onReferenceWalk`, and says so.
 *
 * Everything else (a property of the year, a census, a figure the planner states) plans as production does. The two walks
 * are held to each other on the year's two shapes (islandedLeadHours.test.ts, Y1) and on the cushion, pool and write-mode
 * variants the year suites plan (islandedLeadVariants.test.ts, Y5).
 */
export type PlanWalk = 'count' | 'legacy';
let walk: PlanWalk = 'count';
/** The walk in force: pass it as computeNightChargePlan's third argument. */
export const planWalk = (): PlanWalk => walk;
/** Run `f` with the reference walk in force (a record of an earlier release, or a named night chosen on it). */
export function onReferenceWalk<T>(f: () => T): T {
  const was = walk;
  walk = 'legacy';
  let out: T;
  try { out = f(); } catch (e) { walk = was; throw e; }
  if (out instanceof Promise) return out.finally(() => { walk = was; }) as T;
  walk = was;
  return out;
}

/** v1.229.1 — a notice with the day of its low put back to what every notice said before ("tomorrow’s"), for the fingerprints taken then. */
export const lowAsTomorrows = (s: string): string => s.replace(/: the low SoC through [A-Z][a-z]+day ~/g, ': tomorrow’s low SoC ~');
