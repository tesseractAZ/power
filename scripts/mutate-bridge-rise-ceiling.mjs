#!/usr/bin/env node
/**
 * mutate-bridge-rise-ceiling.mjs — committed harness for v1.213.3: the energy bridge's ceiling on the inferred envelope's rise.
 *
 * On 2026-12-11 the packs' BMS lifted each percent to 99 % within minutes under a steady 1.7 kW field and no grid input; the
 * inferred bound rose with the percent and revoked all three honest PV fields. A window whose envelope would rise by more
 * than the slot's strings can make in it (slotMaxRiseWh: PV_STRINGS × BRIDGE_PV_RISE_HEADROOM over the window, plus one SoC
 * step) is now not inferred: inferPvStep re-anchors it and the field check restarts.
 *
 * (S) THE STEP (energyBridge.ts inferPvStep): the ceiling applied; strictly above it; the ENVELOPE's rise judged, not the
 *     figure; a refused window re-anchored at its end, booking nothing; no ceiling when none is given or it is not finite.
 * (M) THE CEILING (slotMaxRiseWh): the headroom, the one step, the window's length, no ceiling without strings or capacity.
 * (C) THE CALLER (the rollup): the ceiling handed to the step; the refusal logged; the window's reason.
 * (R) THE RECORDER (recorder.ts) and site.ts: the slot's own strings handed to the bridge, a slot override included, both
 *     strings counted.
 *
 *   node scripts/mutate-bridge-rise-ceiling.mjs [--only <id prefix>]
 *
 * ★ Every id starts BR- (no other harness uses it). Anchor-asserted (each anchor matches exactly once); every mutant must
 *   TYPECHECK; each mutant names the test files that must kill it, and only those run for it. Run with MUTATE_CONCURRENCY=4,
 *   on a GREEN tree.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const EB = resolve(REPO, 'server/src/energyBridge.ts');
const RC = resolve(REPO, 'server/src/recorder.ts');
const SITE = resolve(REPO, 'server/src/site.ts');

const T_EB = 'test/energyBridge.test.ts';
const T_REC = 'test/recorderEnergyBridge.test.ts';

const CHECK = '  if (max != null && Number.isFinite(max) && rise > max) {';
const REANCHOR = '    return { state: { anchorPct: pctEnd, cumAcNetWh: 0, envWh: 0 }, pvWh: null, refusedRiseWh: rise };';
const CEILING = '  return (stringsW * BRIDGE_PV_RISE_HEADROOM * Math.max(0, windowMs)) / 3_600_000 + capWh / 100;';
const KEEP = '      if (kept) kept.envBaseWh = step.state.envWh - kept.inferredWh;';
const WIRING = "    pvStringsW: (_panelSn, slot, sn, devices) => pvStringsNameplateW(pvStringsFor(pvStrings(), { name: devices[sn]?.deviceName, slot })),";

const MUTANTS = [
  /* ── S: the step ── */
  {
    id: 'BR-S-i. ★★★ no ceiling: every rise is inferred (v1.213.2)',
    file: EB, tests: [T_EB, T_REC],
    find: CHECK,
    to: '  if (max != null && Number.isFinite(max) && rise > max && max < 0) { /* MUTANT: never (a ceiling is never negative) */',
    why: 'The 12-11 jump is booked as solar and the bound overtakes the honest field: all three revoked again.',
  },
  {
    id: 'BR-S-ii. ★★ a rise AT the ceiling is refused',
    file: EB, tests: [T_EB],
    find: CHECK,
    to: '  if (max != null && Number.isFinite(max) && rise >= max) { /* MUTANT */',
    why: 'The ceiling is the most a window may rise: a window that reaches it exactly is solar the strings can make.',
  },
  {
    id: 'BR-S-iii. ★★★ the figure judged, not the envelope\'s rise',
    file: EB, tests: [T_EB],
    find: CHECK,
    to: '  if (max != null && Number.isFinite(max) && f > max) { /* MUTANT */',
    why: 'The day\'s figure is judged where its rise was meant: a refusal recurs each time the figure since the last anchor passes one window\'s ceiling (about every third step in sun), so the bound stays short of its evidence and a field is not checked while the sun lasts.',
  },
  {
    id: 'BR-S-iv. ★★ a ceiling of −∞ refuses every window',
    file: EB, tests: [T_EB],
    find: CHECK,
    to: '  if (max != null && rise > max) { /* MUTANT */',
    why: 'A ceiling that is not a finite number is no ceiling: −∞ would refuse every window, including one that rises by nothing.',
  },
  {
    id: 'BR-S-v. ★★★ a refused window keeps the jump in the envelope (no re-anchor)',
    file: EB, tests: [T_EB],
    find: REANCHOR,
    to: '    return { state: { anchorPct: st.anchorPct, cumAcNetWh: cum, envWh: env }, pvWh: null, refusedRiseWh: rise }; /* MUTANT */',
    why: 'The jump stays in the envelope: the next window is measured from a figure the strings never made, as an uncovered window must not be.',
  },
  {
    id: 'BR-S-vi. ★★★ a refused window is still booked as solar',
    file: EB, tests: [T_EB, T_REC],
    find: REANCHOR,
    to: '    return { state: { anchorPct: st.anchorPct, cumAcNetWh: cum, envWh: env }, pvWh: rise, refusedRiseWh: rise }; /* MUTANT */',
    why: 'The line says the window is not inferred while the jump is booked: 2.29 kWh of solar and battery in that never happened, as slot 2 booked on 12-11.',
  },
  /* ── K: the field check across a refused window ── */
  {
    id: 'BR-K-i. ★★★ a refused window deletes the field check (the first v1.213.3 build)',
    file: EB, tests: [T_REC],
    find: '    if (step.refusedRiseWh != null && step.state && fieldWh != null) {',
    to: '    if (step.refusedRiseWh != null && step.state && fieldWh != null && capWh === -1) { /* MUTANT */',
    why: 'A field already found below is published again as unchecked from the jump on: near full the restarted check cannot reach its evidence before dusk.',
  },
  {
    id: 'BR-K-ii. ★★★ the check is kept but its base is not moved with the re-anchor',
    file: EB, tests: [T_REC],
    find: KEEP,
    to: '      if (kept) void kept; /* MUTANT */',
    why: 'The bound restarts at 0 while the base stays at the old envelope: the check\'s inferred rise goes negative and a field can no longer be found below for the rest of the day.',
  },
  {
    id: 'BR-K-iii. ★★ the refused window\'s field is counted',
    file: EB, tests: [T_REC],
    find: KEEP,
    to: '      if (kept) { kept.envBaseWh = step.state.envWh - kept.inferredWh; kept.fieldWh += fieldWh; } /* MUTANT */',
    why: 'The window is left out of the bound but not of the field: each refusal adds a window of solar to one side of the comparison only.',
  },
  /* ── M: the ceiling ── */
  {
    id: 'BR-M-i. ★★ the headroom is not applied',
    file: EB, tests: [T_EB, T_REC],
    find: CEILING,
    to: '  return (stringsW * Math.max(0, windowMs)) / 3_600_000 + capWh / 100; /* MUTANT */',
    why: 'A cold array or a cloud edge over its nameplate for a window is refused as a jump, and the field check restarts on a sunny window.',
  },
  {
    id: 'BR-M-ii. ★★★ the one step of quantization is not allowed',
    file: EB, tests: [T_EB, T_REC],
    find: CEILING,
    to: '  return (stringsW * BRIDGE_PV_RISE_HEADROOM * Math.max(0, windowMs)) / 3_600_000; /* MUTANT */',
    why: 'An integer percent lands a whole step in one window: replayed, 9 ordinary windows from 10-20 to 12-12 are refused besides the six jumps.',
  },
  {
    id: 'BR-M-iii. ★★ the window\'s length is ignored (always 5 minutes)',
    file: EB, tests: [T_EB],
    find: CEILING,
    to: '  return (stringsW * BRIDGE_PV_RISE_HEADROOM * 300_000) / 3_600_000 + capWh / 100; /* MUTANT */',
    why: 'A 15-minute window after a restart may rise three times as much; held to five minutes it is refused.',
  },
  {
    id: 'BR-M-iv. ★★★ a slot whose strings are set to none gets no ceiling',
    file: EB, tests: [T_EB],
    find: '  if (stringsW == null || !Number.isFinite(stringsW) || stringsW < 0) return null;',
    to: '  if (stringsW == null || !Number.isFinite(stringsW) || !(stringsW > 0)) return null; /* MUTANT */',
    why: 'A Core with no panels (hv=0,lv=0) makes no solar, yet its near-full jump is booked as solar and its honest 0 W field is found below: the 12-11 failure on the Core where it is most plainly wrong.',
  },
  {
    id: 'BR-M-vi. ★★ a negative strings figure is taken as a ceiling',
    file: EB, tests: [T_EB],
    find: '  if (stringsW == null || !Number.isFinite(stringsW) || stringsW < 0) return null;',
    to: '  if (stringsW == null || !Number.isFinite(stringsW)) return null; /* MUTANT */',
    why: 'A negative figure is not a layout: its ceiling falls under the one step and refuses windows that rise by a single percent.',
  },
  {
    id: 'BR-M-v. ★★ no capacity still yields a ceiling',
    file: EB, tests: [T_EB],
    find: '  if (capWh == null || !Number.isFinite(capWh) || !(capWh > 0)) return null;',
    to: '  if (capWh == null) return null; /* MUTANT */',
    why: 'No capacity is no step: the ceiling would be NaN or negative.',
  },
  /* ── C: the caller ── */
  {
    id: 'BR-C-i. ★★★ the rollup does not hand the ceiling to the step',
    file: EB, tests: [T_REC],
    find: '            maxRiseWh,\n          });',
    to: '            maxRiseWh: null, /* MUTANT */\n          });',
    why: 'The ceiling is computed and logged nowhere: the live bridge behaves as v1.213.2 and the 12-11 revocations return.',
  },
  {
    id: 'BR-C-ii. ★★ the refusal is not logged',
    file: EB, tests: [T_REC],
    find: "            deps.log(`energy bridge: ${bridgeSlotLabel(snap.devices, s.panelSn, s.slot)}'s state of charge read",
    to: "            void (/* MUTANT */ `energy bridge: ${bridgeSlotLabel(snap.devices, s.panelSn, s.slot)}'s state of charge read",
    why: 'A refused window leaves no trace in the log: the first sunny day near full cannot be checked from it.',
  },
  {
    id: 'BR-C-iii. ★★ the refused window\'s reason is the generic re-anchor',
    file: EB, tests: [T_REC],
    find: "              : step.refusedRiseWh != null ? 'the state of charge rose by more than the slot\\'s solar can make (re-anchored)'",
    to: "              : false ? '' /* MUTANT */",
    why: 'The ledger row says the meter did not cover the window when it did: the Today card and the debug block blame the panel.',
  },
  /* ── R: the recorder and the strings ── */
  {
    id: 'BR-R-i. ★★★ the recorder hands the bridge no strings',
    file: RC, tests: [T_REC],
    find: WIRING,
    to: '    /* MUTANT: no pvStringsW */',
    why: 'The ceiling exists in the bridge and nowhere in production: the live add-on revokes on the next jump.',
  },
  {
    id: 'BR-R-ii. ★★ the global layout for every slot (a slot override ignored)',
    file: RC, tests: [T_REC],
    find: WIRING,
    to: '    pvStringsW: () => pvStringsNameplateW(pvStrings().global), /* MUTANT */',
    why: 'A Core wired with a different array is held to another Core\'s strings: too low refuses its sunny windows, too high misses its jumps.',
  },
  {
    id: 'BR-R-iii. ★★ the low-voltage string is not counted',
    file: SITE, tests: [T_REC],
    find: '  return s.hv.count * s.hv.watts + s.lv.count * s.lv.watts;',
    to: '  return s.hv.count * s.hv.watts; /* MUTANT */',
    why: 'Today\'s 1.6 kW low-voltage string is dropped from the ceiling: 4 kW where the Core takes 5.6.',
  },
  {
    id: 'BR-R-iv. ★★ a Core-name entry is not looked up (the slot\'s Core name not passed)',
    file: RC, tests: [T_REC],
    find: WIRING,
    to: '    pvStringsW: (_panelSn, slot) => pvStringsNameplateW(pvStringsFor(pvStrings(), { name: undefined, slot })), /* MUTANT */',
    why: 'PV_STRINGS keyed by Core name is the documented way to describe a Core that moves between slots: its ceiling falls back to the slot or global layout.',
  },
  {
    id: 'BR-R-v. ★★ the panel\'s name is looked up, not the slot\'s Core',
    file: RC, tests: [T_REC],
    find: WIRING,
    to: '    pvStringsW: (panelSn, slot, _sn, devices) => pvStringsNameplateW(pvStringsFor(pvStrings(), { name: devices[panelSn]?.deviceName, slot })), /* MUTANT */',
    why: 'Every slot is held to the entry for the panel\'s own name, which no layout names: a Core-name entry never applies.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-bridge-rise-ceiling', mutants: MUTANTS, subset: [], root: REPO, perMutantTests: true, typecheck: true, fullSuite: false });
