#!/usr/bin/env node
/**
 * mutate-drift-first-seen-coverage.mjs — committed mutation harness for the v1.216.6 fixes from the 2026-12-15 log review:
 *
 *  - DF: settings drift keeps when each change was first seen (evaluateDrift), and a force-charge movement first seen before the
 *        add-on issued the command it matches is 'panel-side', never 'own-write' (settingsDrift.forceChargeCommanded,
 *        nightForceCharge.forceChargeCommandsOf). The 04:31:22 panel stop on slot 2 confirmed at 04:32:22, just after the OFF.
 *  - BC: the night-charge solar-basis gate reads the band's EXACT share of covered days (analytics.bandCoverageFracOf), its
 *        refusal never prints a figure at the bar (coveragePctText), and the evening's plan-row line gives the margin
 *        (planBandLogText). 21 of 27 days (77.8 %) reads 78 % and passed; the 2026-12-14 evening passed on 21 or 22 of 27.
 *  - CT: the cut line names no single cause (recorder.ts).
 *
 *   node scripts/mutate-drift-first-seen-coverage.mjs            all mutants
 *   node scripts/mutate-drift-first-seen-coverage.mjs --only DF  one group
 *
 * Not here: the band-edge epsilon in the count (`(1 + 1e-9)`, v1.31.0), moved unchanged into bandCoveredDays; no test pins it.
 *
 * Each mutant runs in its own copy of the tree (scripts/lib/mutateParallel.mjs), typechecked, against its own named tests; the
 * real tree is never written. Every anchor must match exactly once.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runMutantsParallel } from './lib/mutateParallel.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DRIFT = resolve(REPO, 'server/src/settingsDrift.ts');
const FC = resolve(REPO, 'server/src/nightForceCharge.ts');
const ANALYTICS = resolve(REPO, 'server/src/analytics.ts');
const ADVISOR = resolve(REPO, 'server/src/nightChargeAdvisor.ts');
const INDEX = resolve(REPO, 'server/src/index.ts');
const RECORDER = resolve(REPO, 'server/src/recorder.ts');

const T_FC = 'test/nightForceCharge.test.ts';
const T_HOLD = 'test/settingsDriftHold.test.ts';
const T_BC = 'test/bandCoverageExact.test.ts';
const T_CAL = 'test/bandCalIntegrity.test.ts';
const T_SOURCES = 'test/recorderBatterySources.test.ts';

const MUTANTS = [
  /* ── DF the first sighting ─────────────────────────────────────────────────────────────────────── */
  { id: 'DF1 ★★★ the first-seen rule is gone (the 12-15 defect)', file: DRIFT, tests: [T_FC, T_HOLD],
    find: '  if (c.firstSeenMs != null && issuedAtMs != null && c.firstSeenMs < issuedAtMs) return false;',
    to: '  /* MUTANT */',
    why: 'The panel\'s own stop, seen a minute before the OFF, is logged as the add-on\'s write again.' },
  { id: 'DF2 a sighting AT the stamp is the panel\'s', file: DRIFT, tests: [T_FC],
    find: 'c.firstSeenMs < issuedAtMs) return false;', to: 'c.firstSeenMs <= issuedAtMs) return false; /* MUTANT */',
    why: 'The write-ahead stamp precedes the write: a readback at the stamp may be ours.' },
  { id: 'DF3 an ON judged by the OFF time', file: DRIFT, tests: [T_FC],
    find: "  const issuedAtMs = c.to === 'FORCE_CHARGE_ON' ? cmd.onIssuedAtMs : c.to === 'FORCE_CHARGE_OFF' ? cmd.offIssuedAtMs : null;",
    to: "  const issuedAtMs = cmd.offIssuedAtMs; /* MUTANT */",
    why: 'A Charge Now on before ours would be ours; every ON after it judged by an OFF not yet issued.' },
  { id: 'DF4 the pending change keeps no first-seen time', file: DRIFT, tests: [T_HOLD],
    find: '      nextPending[c.key] = { to: c.to, firstSeenMs: nowMs }; // first sight (or the target moved again)',
    to: '      nextPending[c.key] = { to: c.to, firstSeenMs: null }; /* MUTANT */',
    why: 'Every confirmed change reads "first seen: unknown" and the rule never applies.' },
  { id: 'DF5 the confirmed change drops it', file: DRIFT, tests: [T_HOLD],
    find: '      confirmedChanges.push(p.firstSeenMs != null ? { ...c, firstSeenMs: p.firstSeenMs } : c);',
    to: '      confirmedChanges.push(c); /* MUTANT */',
    why: 'The classifier never sees when the change was first seen.' },
  { id: 'DF6 the first-seen time is the confirming tick\'s', file: DRIFT, tests: [T_HOLD],
    find: '? { ...c, firstSeenMs: p.firstSeenMs } : c);', to: '? { ...c, firstSeenMs: nowMs } : c); /* MUTANT */',
    why: 'The 04:32:22 confirmation, after the OFF, would read as the first sighting: the defect again.' },
  { id: 'DF7 the OFF time read from the verify', file: FC, tests: [T_FC],
    find: 'onIssuedAtMs: s.forceChargeOnAtMs, offIssuedAtMs: s.forceChargeOffAtMs };',
    to: 'onIssuedAtMs: s.forceChargeOnAtMs, offIssuedAtMs: s.forceChargeOffVerifiedAtMs }; /* MUTANT */',
    why: 'Our own OFF, seen before its verify, would be logged panel-side.' },
  { id: 'DF8 the ON time read from the last attempt', file: FC, tests: [T_FC],
    find: 'onIssuedAtMs: s.forceChargeOnAtMs, offIssuedAtMs', to: 'onIssuedAtMs: s.forceChargeOnVerifiedAtMs /* MUTANT */, offIssuedAtMs',
    why: 'A slot seen ON before the verify would be logged panel-side.' },
  { id: 'DF9 the drift tick passes no clock', file: INDEX, tests: [T_FC, T_HOLD],
    find: '    const evaln = evaluateDrift(settingsDriftState, surface, Date.now());',
    to: '    const evaln = evaluateDrift(settingsDriftState, surface); /* MUTANT */',
    why: 'In production no change carries a first-seen time: the rule ships dead.' },

  /* ── BC the exact coverage ─────────────────────────────────────────────────────────────────────── */
  { id: 'BC1 ★★★ the gate reads the rounded percent again (the 12-14 defect)', file: ANALYTICS, tests: [T_BC],
    find: '  if (covered != null && scored != null && scored > 0) return covered / scored;',
    to: '  if (covered != null && scored != null && scored > 0) return Math.round((covered / scored) * 100) / 100; /* MUTANT */',
    why: '21 of 27 days (77.8 %) passes the 78 % bar.' },
  { id: 'BC2 the selector\'s gate reads the percent', file: INDEX, tests: [T_BC],
    find: 'bandCoverageFrac: bandCoverageFracOf(p),', to: 'bandCoverageFrac: (p?.bandRealizedCoveragePct ?? 0) / 100, /* MUTANT */',
    why: 'The basis selector would admit the panel band on the rounded figure.' },
  { id: 'BC3 the planner\'s gate reads the percent', file: INDEX, tests: [T_BC],
    find: '  const bandCoverageFrac = bandCoverageFracOf(prob);', to: '  const bandCoverageFrac = (prob?.bandRealizedCoveragePct ?? 0) / 100; /* MUTANT */',
    why: 'The planner would size on a band the selector refused, or the reverse.' },
  { id: 'BC4 the band publishes no count', file: ANALYTICS, tests: [T_CAL],
    find: '    bandCoveredDays,\n  };', to: '    bandCoveredDays: null, /* MUTANT */\n  };',
    why: 'Every gate would fall back to the rounded percent.' },
  { id: 'BC5b the count takes every scored day', file: ANALYTICS, tests: [T_CAL],
    find: '    ? calErrs.filter((e) => e <= producedHalfFrac * bandCal * (1 + 1e-9)).length',
    to: '    ? calErrs.length /* MUTANT */',
    why: 'Every band reads 100 % covered: a band with 6 of 27 days far outside it passes the gate.' },
  { id: 'BC6 the refusal prints the rounded percent', file: ADVISOR, tests: [T_BC],
    find: '  if (!Number.isFinite(pct) || frac >= BASIS_MIN_BAND_COVERAGE || Math.round(pct) < bar) return `${Math.round(pct)}`;',
    to: '  return `${Math.round(pct)}`; /* MUTANT */',
    why: '"PV band coverage 78% < 78%".' },
  { id: 'BC7 the refusal rounds its decimal up to the bar', file: ADVISOR, tests: [T_BC],
    find: '  return (one < bar ? one : Math.floor(pct * 10) / 10).toFixed(1);', to: '  return one.toFixed(1); /* MUTANT */',
    why: '0.7799 would read "78.0% < 78%".' },
  { id: 'BC8 the plan-row line gives no margin', file: INDEX, tests: [T_BC],
    find: 'window=${winStr}${planBandLogText(fresh.extras)}`', to: 'window=${winStr}` /* MUTANT */',
    why: 'How close a pass or a refusal was is in no line again.' },
  { id: 'BC9 the margin read on the wrong count', file: ADVISOR, tests: [T_BC],
    find: '  const pct = (100 * x.bandCoveredDays) / x.calScoredDays;', to: '  const pct = Math.round((100 * x.bandCoveredDays) / x.calScoredDays); /* MUTANT */',
    why: 'The line would show 78.0 for 21 of 27, the figure that hid the defect.' },

  /* ── CT the cut's cause ─────────────────────────────────────────────────────────────────────────── */
  { id: 'CT1 the cut line names one cause again', file: RECORDER, tests: [T_SOURCES],
    find: "(the readings do not say from where: energy from another Core or solar crossing the panel, a step in the charge that the slots and the main read at different moments, or, after a failed write, a dark slot's own grid; the dark slots' output solar served: ",
    to: "(energy from another Core or solar crossing the panel; the dark slots' output solar served: /* MUTANT */ ",
    why: 'A cut at night with every Core charging would be blamed on cross-feed or solar.' },
];

await runMutantsParallel({
  name: 'mutate-drift-first-seen-coverage',
  mutants: MUTANTS,
  root: REPO,
  perMutantTests: true,
  typecheck: true,
  fullSuite: false,
  nameEveryKiller: true,
});
