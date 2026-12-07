#!/usr/bin/env node
/**
 * mutate-hour-in-progress.mjs — v1.212.1: the islanded walks drain the rest of the hour in progress (islandedLeadHours).
 *
 *   W    the weight and the hours stood in
 *   C    the content of a stood-in hour (no sun, the standby, the efficiency, the encoded walk hour)
 *   E    the committed EV
 *   M    the stood-in slot inside the window
 *   P    the walks the hours are prepended to
 *   L    the 'legacy' reference and the plan's marker
 *   B/A  the builder's figures and the same-hour-tomorrow floor
 *   R/I  the ledger columns and their wiring
 *
 *   node scripts/mutate-hour-in-progress.mjs
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const AD = resolve(REPO, 'server/src/nightChargeAdvisor.ts');
const RC = resolve(REPO, 'server/src/recorder.ts');
const IX = resolve(REPO, 'server/src/index.ts');
const SUBSET = ['test/islandedLeadHours.test.ts'];

const SPAN = 'const spanH = windowHourAvailH(ts, o.nowMs, ts + HOUR_MS);';
const MISSING = 'const missing = Math.floor(first.ts / HOUR_MS) - nowKey;';
const DRAIN = 'const packDrainW = loadW / o.dischargeEff + o.standbyW;';
const EV = 'const evDrained = evPredictedW > 0 && o.lead?.evBlockEndMs != null && o.lead.evBlockEndMs > o.evMarkMs;';
const LEGACY = "const lead = leadStandIn === 'legacy' ? [] : islandedLeadHours({";
const HOUSE = 'const leadHouseW = evBlockFirstTs === leadSrc.ts ? Math.max(0, leadSrcLoadW - (embByTs.get(leadSrc.ts) ?? 0)) : leadSrcLoadW;';
const UNSIZED = 'if (plan.requiredExtraKwh == null || !recorded) return { lead_stand_in_h: null, lead_stand_in_kwh: null };';

const MUTANTS = [
  {
    id: 'W1. ★★★ the hour in progress is drained whole',
    file: AD,
    find: SPAN,
    to: 'const spanH = 1; /* MUTANT */',
    why: 'A plan at :59 would drain a whole hour that has one minute left.',
  },
  {
    id: 'W2. ★★★ the elapsed part of the hour is drained, not the part ahead',
    file: AD,
    find: SPAN,
    to: 'const spanH = i === 0 ? 1 - windowHourAvailH(ts, o.nowMs, ts + HOUR_MS) : 1; /* MUTANT */',
    why: 'Right only at half past: at :01 it drains one minute for 59.',
  },
  {
    id: 'W3. ★★★ nothing is stood in',
    file: AD,
    find: MISSING,
    to: 'const missing = 0; /* MUTANT */',
    why: 'The defect itself: no drain before the first forecast hour.',
  },
  {
    id: 'W4. ★★ only the hour in progress is stood in',
    file: AD,
    find: 'for (let i = 0; i < missing; i++) {',
    to: 'for (let i = 0; i < Math.min(1, missing); i++) { /* MUTANT */',
    why: 'A forecast gap of two hours would drain one.',
  },
  {
    id: 'W5. ★★ presence by timestamp equality, not by epoch hour',
    file: AD,
    find: MISSING,
    to: 'const missing = first.ts === nowKey * HOUR_MS ? 0 : Math.max(1, Math.floor(first.ts / HOUR_MS) - nowKey); /* MUTANT */',
    why: 'A band that begins inside the hour in progress would be drained twice for it.',
  },
  {
    id: "C1. ★★★ the stood-in hour is credited the first hour's sun",
    file: AD,
    find: '? { ts, pvP10W: 0, loadP90W: o.dischargeEff * (drainW - o.standbyW) }',
    to: '? { ts, pvP10W: first.pvP10W, loadP90W: o.dischargeEff * (drainW - o.standbyW) } /* MUTANT */',
    why: 'A whole hour of sun credited to a part-hour: the pool stated above the truth.',
  },
  {
    id: 'C2. ★★★ the standby is not drained for the stood-in hour',
    file: AD,
    find: DRAIN,
    to: 'const packDrainW = loadW / o.dischargeEff; /* MUTANT */',
    why: 'The Cores draw their standby in that half hour too.',
  },
  {
    id: 'C3. ★★★ the load is not taken at the discharge efficiency',
    file: AD,
    find: DRAIN,
    to: 'const packDrainW = loadW + o.standbyW; /* MUTANT */',
    why: 'The pool gives up more than the panel delivers.',
  },
  {
    id: 'C4. ★★ the encoded hour takes the load branch under the standby',
    file: AD,
    find: 'walk: drainW >= o.standbyW',
    to: 'walk: drainW >= 0 /* MUTANT */',
    why: 'A negative load: the walk would charge the pool for a stood-in hour.',
  },
  {
    id: 'E1. ★★ the predicted EV is always drained',
    file: AD,
    find: EV,
    to: 'const evDrained = evPredictedW > 0; /* MUTANT */',
    why: 'A block that ends by the mark is already drained whole by the horizon: counted twice.',
  },
  {
    id: 'E2. ★★★ the predicted EV is never drained',
    file: AD,
    find: EV,
    to: 'const evDrained = false; /* MUTANT */',
    why: 'A session running past the mark would lose the part in the hour in progress.',
  },
  {
    id: 'E3. ★★ a block ending AT the mark is drained',
    file: AD,
    find: EV,
    to: 'const evDrained = evPredictedW > 0 && o.lead?.evBlockEndMs != null && o.lead.evBlockEndMs >= o.evMarkMs; /* MUTANT */',
    why: 'The boundary: a block that ended at the mark ended by it.',
  },
  {
    id: 'M5. ★★ the charge rate is read without the predicted EV',
    file: AD,
    find: 'rateLoadW: houseW + evPredictedW,',
    to: 'rateLoadW: houseW, /* MUTANT */',
    why: 'The car charging beside the packs lowers the rate: the higher one would be claimed.',
  },
  {
    id: "R7. ★★★ the builder's figure for the hour is ignored",
    file: AD,
    find: 'const houseW = Math.max(0, entry != null ? entry.loadP90W : first.loadP90W);',
    to: 'const houseW = Math.max(0, first.loadP90W); /* MUTANT */',
    why: 'The same-hour-tomorrow floor and the block-free load would never reach the walk.',
  },
  {
    id: "L1. ★★ 'legacy' is ignored",
    file: AD,
    find: LEGACY,
    to: 'const lead = islandedLeadHours({ /* MUTANT */',
    why: 'The reference walk every earlier golden is held on would be the new one.',
  },
  {
    id: "L1b. ★★★ the stand-in runs only on 'legacy'",
    file: AD,
    find: LEGACY,
    to: "const lead = leadStandIn !== 'legacy' ? [] : islandedLeadHours({ /* MUTANT */",
    why: 'Production would plan the walk as it was.',
  },
  {
    id: 'P1. ★★ the walk after the close lacks the stood-in hours',
    file: AD,
    find: 'const postHours = [...leadWalk.filter((h) => h.ts >= windowEnd), ...horizon.filter((h) => h.ts >= windowEnd)];',
    to: 'const postHours = [...horizon.filter((h) => h.ts >= windowEnd)]; /* MUTANT */',
    why: 'A forecast gap at the close: the hour after it undrained.',
  },
  {
    id: 'P2. ★★★ the no-buy walk lacks the stood-in hours',
    file: AD,
    find: 'const preHorizon = [...leadWalk, ...horizon.filter((h) => h.ts >= simFromMs)];',
    to: 'const preHorizon = [...horizon.filter((h) => h.ts >= simFromMs)]; /* MUTANT */',
    why: 'The islanded start and the no-buy close as they were.',
  },
  {
    id: 'M1. ★★★ the with-buy walk skips the stood-in window slot',
    file: AD,
    find: 'for (const s of leadSlots) {',
    to: 'for (const s of leadSlots.slice(0, 0)) { /* MUTANT */',
    why: 'Inside the window the buy would be sized with neither the part-hour drain nor its charge.',
  },
  {
    id: 'M2. ★★ the stood-in slot drains while it charges',
    file: AD,
    find: 'pack = Math.max(0, Math.min(fullKwh, pack + leadGainKwh - s.drainKw * Math.max(0, s.spanH - leadFrac)));',
    to: 'pack = Math.max(0, Math.min(fullKwh, pack + leadGainKwh - s.drainKw * s.spanH)); /* MUTANT */',
    why: 'On the grid the house is not on the pool: the buy would be over-sized.',
  },
  {
    id: 'M3. ★★ the stood-in slot is not counted in what the window can deliver',
    file: AD,
    find: '+ leadSlots.reduce((acc, s) => acc + s.gainKw * s.availH, 0),',
    to: '+ 0, /* MUTANT */',
    why: "A window's last part-hour could buy nothing.",
  },
  {
    id: 'M4. ★★★ the stood-in slot can charge for a whole hour',
    file: AD,
    find: 'availH: windowHourAvailH(l.ts, effChargeStartMs, windowEnd), gainKw:',
    to: 'availH: 1, /* MUTANT */ gainKw:',
    why: 'Half an hour left would be claimed to deliver an hour: a line called met that is not.',
  },
  {
    id: "L3. ★★ the marker's energy ignores the weight",
    file: AD,
    find: 'drainKwh: round2(lead.reduce((acc, l) => acc + l.spanH * l.drainKw, 0)),',
    to: 'drainKwh: round2(lead.reduce((acc, l) => acc + l.drainKw, 0)), /* MUTANT */',
    why: "The ledger would record an hour's drain for a half hour.",
  },
  {
    id: 'B3. ★★★ the builder never sets the stand-in figures',
    file: AD,
    find: '...(horizonLead != null ? { horizonLead } : {}),',
    to: '...({}), /* MUTANT */',
    why: "Production would fall back to the first hour as it is: the block's EV, and no floor.",
  },
  {
    id: 'A1. ★★★ the same clock hour tomorrow is not consulted',
    file: AD,
    find: 'hours.push({ ts, loadP90W: Math.max(leadHouseW, leadSameHourHouseW[i]), evP90W });',
    to: 'hours.push({ ts, loadP90W: leadHouseW, evP90W }); /* MUTANT */',
    why: 'An evening load that steps down at the next hour would be under-drained.',
  },
  {
    id: 'A2. ★★ the same clock hour tomorrow is taken with its expected EV',
    file: AD,
    find: 'leadSameHourHouseW.push(sameHour != null ? Math.max(0, sameHour.loadP90W - (embByTs.get(sameHour.ts) ?? 0)) : 0);',
    to: 'leadSameHourHouseW.push(sameHour != null ? Math.max(0, sameHour.loadP90W) : 0); /* MUTANT */',
    why: "Tomorrow's car would be drained tonight as house load.",
  },
  {
    id: 'B2. ★★★ the expected EV is stripped where no block replaced it',
    file: AD,
    find: HOUSE,
    to: 'const leadHouseW = Math.max(0, leadSrcLoadW - (embByTs.get(leadSrc.ts) ?? 0)); /* MUTANT */',
    why: 'An EV the horizon still carries would vanish from the stand-in: under-drained.',
  },
  {
    id: 'B2b. ★★ the expected EV is kept where the block replaced it',
    file: AD,
    find: HOUSE,
    to: 'const leadHouseW = leadSrcLoadW; /* MUTANT */',
    why: 'An EV figure the horizon no longer has, beside the block that replaced it.',
  },
  {
    id: 'B5. ★★ a session due later is predicted for the stood-in hour',
    file: AD,
    find: 'const evP90W = leadEvStartHour != null && leadEvStartHour <= ts ?',
    to: 'const evP90W = leadEvStartHour != null ? /* MUTANT */',
    why: 'Part of the block moved into an hour the car is not charging in.',
  },
  {
    id: 'R1. ★★ a plan that sized nothing records 0',
    file: AD,
    find: UNSIZED,
    to: 'if (!recorded) return { lead_stand_in_h: null, lead_stand_in_kwh: null }; /* MUTANT */',
    why: '0 means the horizon held the hour; an unsized plan never looked.',
  },
  {
    id: 'R1b. ★★ a plan recovered from an earlier snapshot records 0',
    file: AD,
    find: UNSIZED,
    to: 'if (plan.requiredExtraKwh == null) return { lead_stand_in_h: null, lead_stand_in_kwh: null }; /* MUTANT */',
    why: 'A plan sized before the stand-in would read as one whose horizon held the hour.',
  },
  {
    id: 'R2. ★★★ a column is missing from the column-add pass',
    file: RC,
    find: "'lead_stand_in_h REAL', 'lead_stand_in_kwh REAL',",
    to: "'lead_stand_in_h REAL', /* MUTANT */",
    why: 'An existing database would never gain it.',
  },
  {
    id: "R3. ★★★ a column is missing from the ledger's column list",
    file: RC,
    find: "  'lead_stand_in_h', 'lead_stand_in_kwh',",
    to: "  'lead_stand_in_h', /* MUTANT */",
    why: 'recordNightPlan ignores a column it does not list: the figure would vanish with no error.',
  },
  {
    id: 'I1. ★★ the plan row records the stand-in on a recovered plan',
    file: IX,
    find: '...leadStandInLedgerColumns(plan, extras.leadStandInRecorded === true),',
    to: '...leadStandInLedgerColumns(plan, true), /* MUTANT */',
    why: 'See R1b: wired at the row.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant (subset, then the full suite on a subset pass) is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-hour-in-progress', mutants: MUTANTS, subset: SUBSET, root: REPO });
