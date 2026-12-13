#!/usr/bin/env node
/**
 * mutate-bridge-rise-ceiling.mjs — committed harness for v1.213.3: the energy bridge's ceiling on the inferred envelope's rise.
 *
 * On 2026-12-11 the packs' BMS lifted each percent to 99 % within minutes under steady ~1.3, ~1.7 and ~2.2 kW fields (slots
 * 1, 2, 3) and no grid input; the
 * inferred bound rose with the percent and revoked all three honest PV fields. A window whose envelope would rise by more
 * than the slot's strings can make in it (slotMaxRiseWh: PV_STRINGS × BRIDGE_PV_RISE_HEADROOM over the window, plus one SoC
 * step) is now not inferred: inferPvStep re-anchors it, and the field check restarts unless a below verdict is in force.
 *
 * (S) THE STEP (energyBridge.ts inferPvStep): the ceiling applied; strictly above it; the ENVELOPE's rise judged, not the
 *     figure; a refused window re-anchored at its end, booking nothing; no ceiling when none is given or it is not finite.
 * (M) THE CEILING (slotMaxRiseWh): the headroom, the one step, the window's length, no ceiling without strings or capacity.
 * (C) THE CALLER (the rollup): the ceiling handed to the step; the refusal logged; the window's reason.
 * (K) THE FIELD CHECK across a refused window (checkField): a below verdict in force kept, its base moved with the re-anchor
 *     and the window's field not added; any other check (a consistent verdict or a candidate on hold) restarted; the log
 *     line saying which.
 * (T) THE MARGIN after a refusal (BRIDGE_PV_REFUSAL_TOLERANCE_STEPS): a check begun within 30 minutes of a refused window
 *     (BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS) needs 3 steps more before a below verdict, on the below side only; the refusal's
 *     time kept across a meter gap; a later check judged with none; a refusal under a kept below verdict not recorded. (The
 *     night clear is memory upkeep: the window alone bounds the margin, so no mutant holds it.)
 * (R) THE RECORDER (recorder.ts) and site.ts: the slot's own strings handed to the bridge, a slot override or a Core-name
 *     entry included, both strings counted.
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
const KEEP = '        kept.envBaseWh = step.state.envWh - kept.inferredWh;';
const KEEP_IF = "      if (kept?.verdict === 'below') {";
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
    why: 'The day\'s figure is judged where its rise was meant: a refusal recurs each time the figure since the last anchor passes one window\'s ceiling (about every third step in sun): each refused window\'s solar goes unbooked while the field is untrusted, and the check restarts each time short of its evidence, so a field is not checked while the sun lasts.',
  },
  {
    id: 'BR-S-iv. ★★ a ceiling of −∞ refuses every window',
    file: EB, tests: [T_EB],
    find: CHECK,
    to: '  if (max != null && rise > max) { /* MUTANT */',
    why: 'A ceiling that is not a finite number is no ceiling: −∞ would refuse every window, including one that rises by nothing.',
  },
  {
    id: 'BR-S-v. ★ a refused window keeps its envelope instead of re-anchoring (a representation pin)',
    file: EB, tests: [T_EB],
    find: REANCHOR,
    to: '    return { state: { anchorPct: st.anchorPct, cumAcNetWh: cum, envWh: env }, pvWh: null, refusedRiseWh: rise }; /* MUTANT */',
    why: 'Equivalent in effect (at a refusal the envelope equals the figure, so every later rise and the check\'s relative sums are the same): it pins the documented re-anchor state the step returns, which the test asserts literally.',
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
    id: 'BR-K-i. ★★★ a refused window ends a below verdict in force (the first v1.213.3 build)',
    file: EB, tests: [T_REC],
    find: KEEP_IF,
    to: "      if (kept?.verdict === 'below' && capWh === -1) { /* MUTANT */",
    why: 'A field already found below is published again as unchecked from the jump on: near full the restarted check cannot reach its evidence before dusk.',
  },
  {
    id: 'BR-K-iv. ★★★ every check is kept across a refused window (the round-two build)',
    file: EB, tests: [T_REC],
    find: KEEP_IF,
    to: '      if (kept) { /* MUTANT */',
    why: 'The climb before a BMS jump passes the ceiling and stays in the sums: a check begun shortly before the jump finds a field short by less than its tolerance below and revokes it (2026-12-11 replayed with the field 3-20 % under the recorded figure: 32 of 66 runs), and a stale candidate keeps its clock.',
  },
  {
    id: 'BR-K-vi. ★★★ a consistent verdict in force is kept across a refused window with its sums',
    file: EB, tests: [T_REC],
    find: KEEP_IF,
    to: "      if (kept != null && kept.verdict !== 'pending') { /* MUTANT */",
    why: 'A plausible refactor ("a verdict in force stands"): the climb around the jump stays in a trusted check\'s sums and revokes the honest field it trusted.',
  },
  {
    id: 'BR-K-v. ★★ the refusal line always says the check restarts',
    file: EB, tests: [T_REC],
    find: "${checks.get(inferKey)?.verdict === 'below' ? 'keeps its below verdict' : 'restarts'}",
    to: 'restarts /* MUTANT */',
    why: 'The log says a below verdict was dropped when it stands: the power sensors keep withholding a field the line says is being checked again.',
  },
  {
    id: 'BR-K-ii. ★ a kept below verdict\'s base is not moved with the re-anchor',
    file: EB, tests: [T_REC],
    find: KEEP,
    to: '        void kept; /* MUTANT */',
    why: 'Display only (a below verdict reads no sums): the debug block shows the verdict\'s bound falling back by everything it had counted before the jump, negative for a check begun mid-day, while its field keeps its sum.',
  },
  {
    id: 'BR-K-iii. ★ the refused window\'s field is added to a kept below verdict',
    file: EB, tests: [T_REC],
    find: KEEP,
    to: '        kept.envBaseWh = step.state.envWh - kept.inferredWh; kept.fieldWh += fieldWh ?? 0; /* MUTANT */',
    why: 'Display only: the field and the bound shown for the verdict no longer cover the same windows.',
  },
  /* ── T: the margin after a refusal ── */
  {
    id: 'BR-T-i. ★★★ no margin after a refusal',
    file: EB, tests: [T_REC],
    find: '  const belowMarginWh = (c: FieldCheck): number => (c.afterRefusal ? BRIDGE_PV_REFUSAL_TOLERANCE_STEPS * c.stepWh : 0);',
    to: '  const belowMarginWh = (_c: FieldCheck): number => 0; /* MUTANT */',
    why: 'The climb after a refused jump lands in a restarted check at the two-step floor: three windows a step over the solar revoke an honest field.',
  },
  {
    id: 'BR-T-ii. ★★★ the margin widens the consistent side too',
    file: EB, tests: [T_EB],
    find: "  if (fieldWh >= inferredWh - tol) return 'consistent';",
    to: "  if (fieldWh >= inferredWh - tol - belowMarginWh) return 'consistent'; /* MUTANT */",
    why: 'After a refusal a field short by up to 3 steps more is trusted: the margin meant to spare an honest field from the climb would admit a short one.',
  },
  {
    id: 'BR-T-iii. ★★★ the margin is not scoped to a check begun just after the refusal',
    file: EB, tests: [T_REC],
    find: '    return at != null && startMs - at <= BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS;',
    to: '    return at != null; /* MUTANT */',
    why: 'A check restarted hours after a refusal holds none of the climb yet gets the margin: a field reading 80 % stands all afternoon (2026-12-12 round-four review).',
  },
  {
    id: 'BR-T-iv. ★★ the refusal is not remembered',
    file: EB, tests: [T_REC],
    find: '      lastRefusalMs.set(key, nowMs);',
    to: '      void key; /* MUTANT */',
    why: 'The restarted check carries no margin: the same as no margin at all.',
  },
  {
    id: 'BR-T-v. ★★ the refusal is forgotten at a window the panel does not cover',
    file: EB, tests: [T_REC],
    find: '    if (!sunUp(nowMs, site)) lastRefusalMs.clear();',
    to: '    for (const k of [...lastRefusalMs.keys()]) if (!live.has(k) || !sunUp(nowMs, site)) lastRefusalMs.delete(k); /* MUTANT */',
    why: 'The lifetime of the check itself: a gap in the panel\'s readings just after a jump restarts the check with no margin, and the climb after the gap revokes an honest field.',
  },
  {
    id: 'BR-T-vi. ★★ a refusal under a kept below verdict is recorded',
    file: EB, tests: [T_REC],
    find: `      const kept = checks.get(key);
      if (kept?.verdict === 'below') {`,
    to: `      lastRefusalMs.set(key, nowMs); /* MUTANT */
      const kept = checks.get(key);
      if (kept?.verdict === 'below') {`,
    why: 'The field is already known short; recording the refusal hands the margin to the check begun after a gap just past the jump: a field short by less than the tolerance and 3 steps is published unchecked for that check\'s life instead of being found below again.',
  },
  {
    id: 'BR-T-vii. ★★ the window is 20 minutes',
    file: EB, tests: [T_REC],
    find: 'export const BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS = 30 * 60_000;',
    to: 'export const BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS = 20 * 60_000; /* MUTANT */',
    why: 'A check begun after a gap of 25 minutes just past the jump can still hold the tail of the climb and gets no margin.',
  },
  {
    id: 'BR-T-viii. ★★ the window is 45 minutes',
    file: EB, tests: [T_REC],
    find: 'export const BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS = 30 * 60_000;',
    to: 'export const BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS = 45 * 60_000; /* MUTANT */',
    why: 'A check begun 35 minutes after the refusal, holding none of the climb, gets the margin for its life.',
  },
  {
    id: 'BR-T-ix. ★ the window\'s end is exclusive',
    file: EB, tests: [T_REC],
    find: '    return at != null && startMs - at <= BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS;',
    to: '    return at != null && startMs - at < BRIDGE_PV_REFUSAL_MARGIN_WINDOW_MS; /* MUTANT */',
    why: 'A check begun exactly 30 minutes after the refusal loses the margin the window promises it.',
  },
  {
    id: 'BR-T-x. ★★ measured to the check\'s first window end, not its start',
    file: EB, tests: [T_REC],
    find: "verdict: 'pending', afterRefusal: begunAfterRefusal(key, startMs) };",
    to: "verdict: 'pending', afterRefusal: begunAfterRefusal(key, nowMs) }; /* MUTANT */",
    why: 'Every check is judged five minutes later than it began: one begun at the window\'s edge loses its margin.',
  },
  {
    id: 'BR-T-xi. ★★ measured from the refused window\'s start, not its end',
    file: EB, tests: [T_REC],
    find: '      lastRefusalMs.set(key, nowMs);',
    to: '      lastRefusalMs.set(key, startMs); /* MUTANT */',
    why: 'The window starts five minutes early: a check begun at its edge loses its margin.',
  },
  /* ── M: the ceiling ── */
  {
    id: 'BR-M-i. ★★ the headroom is not applied',
    file: EB, tests: [T_EB, T_REC],
    find: CEILING,
    to: '  return (stringsW * Math.max(0, windowMs)) / 3_600_000 + capWh / 100; /* MUTANT */',
    why: 'A cold array or a cloud edge over its nameplate for a window is refused as a jump: its solar is not booked while the field is untrusted, and the field check restarts on a sunny window.',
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
    why: 'No capacity is no step: the ceiling becomes the strings\' solar alone (NaN for a NaN capacity). It pins the pure function\'s contract; in the rollup inferPvStep re-anchors first for any capacity that is not positive.',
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
    why: 'The debug block\'s last rollup (lastRollup.slots[].reason) gives the generic re-anchor, read as a meter or reading gap, for a window the meter covered. The ledger row and the Today card are unchanged.',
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
