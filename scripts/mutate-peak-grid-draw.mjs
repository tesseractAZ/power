#!/usr/bin/env node
/**
 * mutate-peak-grid-draw.mjs — committed mutation harness for the v1.70.0 on-peak
 * grid-to-battery detector (server/src/peakGridDraw.ts).
 *
 * WHY COMMITTED: on 2026-08-04 the plant spent an on-peak afternoon importing ~6.4 kW
 * into the battery at 44.4 c/kWh — roughly $2.87/h for energy the overnight window buys
 * at 17c or less — and nothing noticed. This module is the guard, so "the tests would
 * catch a regression" has to be demonstrable rather than asserted.
 *
 * Mutant `iii` is the one that matters most and is the easiest to introduce while
 * "simplifying": dropping the below-reserve guard. That mutation makes the detector
 * MORE sensitive, every remaining test still describes a firing alert, and the harm is
 * invisible in review — the alert would start advising the operator to stop buying back
 * outage protection on a depleted pack. In a Phoenix summer that is a safety regression
 * wearing the costume of a cost optimisation.
 *
 *   node scripts/mutate-peak-grid-draw.mjs
 *
 * ★ Every mutation is ANCHOR-ASSERTED: if `find` is not present exactly once the harness
 *   ABORTS rather than reporting a green run against an unmutated tree.
 * ★ Mutates the working tree in place, restoring in a finally block. Do not run git
 *   add/commit/checkout while it is running.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const PEAK = resolve(SERVER, 'src/peakGridDraw.ts');
const AM = resolve(SERVER, 'src/alertMonitor.ts'); // v1.231.0

const SUBSET = ['test/peakGridDraw.test.ts', 'test/peakSilentCores.test.ts'];

const MUTANTS = [
  {
    id: 'i. PV is ignored when working out what the grid owes the house',
    find: '  const loadNotCoveredByPv = Math.max(0, panelLoadW - pvW);',
    to: '  const loadNotCoveredByPv = panelLoadW; /* MUTANT */',
    why: 'Under-counts grid-to-battery by the PV output, hiding the condition on sunny afternoons.',
  },
  {
    id: 'ii. the residual is allowed to go negative',
    find: '  return Math.max(0, gridImportW - loadNotCoveredByPv);',
    to: '  return gridImportW - loadNotCoveredByPv; /* MUTANT */',
    why: 'A negative "charge rate" would flow into the cost maths and print a negative bill.',
  },
  {
    id: 'iii. ★ the below-reserve safety guard is removed',
    find: `  if (i.socPct != null && i.reserveSocPct != null
      && i.socPct <= i.reserveSocPct + cfg.reserveHeadroomPct) {
    return idle('below-reserve');
  }`,
    to: '  /* MUTANT */',
    why: 'The alert would fire on a depleted pack, advising the operator to stop restoring outage protection to save money.',
  },
  {
    id: 'iv. fires off-peak too',
    find: "  if (!slice.isOnPeak) return idle('off-peak');",
    to: '  /* MUTANT */',
    why: 'Off-peak charging is the DESIRED behaviour; alerting on it trains the operator to ignore the alert.',
  },
  {
    id: 'v. fires during an outage',
    find: "  if (!i.gridPresent) return idle('outage');",
    to: '  /* MUTANT */',
    why: 'There is no grid to buy from during an outage — a cost alert then is pure noise at the worst moment.',
  },
  {
    id: 'vi. the dwell is removed (fires on any transient)',
    find: '    active: heldForMs >= cfg.dwellMs,',
    to: '    active: true, /* MUTANT */',
    why: 'An EV plugging in or a compressor start would raise a cost alert every time.',
  },
  {
    id: 'vii. the noise floor is removed',
    find: '  if (toBattery < cfg.minChargeW) return idle(null);',
    to: '  /* MUTANT */',
    why: 'Two different meters disagreeing by a few hundred watts would read as a buying decision.',
  },
  {
    id: 'viii. missing telemetry is treated as zero rather than unknown',
    find: "  if (i.gridImportW == null || i.panelLoadW == null || i.pvW == null) return idle('insufficient-data');",
    to: '  if (false) { return idle(null); } /* MUTANT */',
    why: 'A telemetry gap would fabricate a verdict from absent data.',
  },
  {
    id: 'ix. ★ cost is fabricated when rates are unconfirmed',
    find: `  const centsPerHour = slice.centsPerKwh == null ? null
    : (toBattery / 1000) * slice.centsPerKwh;`,
    to: '  const centsPerHour = (toBattery / 1000) * (slice.centsPerKwh ?? 44.4); /* MUTANT */',
    why: 'Breaks the null-over-fabrication discipline: an unconfirmed tariff would print a confident dollar figure.',
  },
  {
    id: 'x. severity escalated to critical',
    // v1.187.0 — re-pointed: the idle-pool notice's alert is also a warning.
    find: "    id: PEAK_GRID_DRAW_ALERT_ID,\n    severity: 'warning' as const,",
    to: "    id: PEAK_GRID_DRAW_ALERT_ID,\n    severity: 'critical' as const, /* MUTANT */",
    why: 'Money would ring the same audible tier as a grid loss, devaluing the tier that must never be ignored.',
  },
  {
    id: 'xi. onset advances instead of being held (dwell never elapses)',
    find: '  if (onsetMs == null) onsetMs = nowMs;',
    to: '  onsetMs = nowMs; /* MUTANT */',
    why: 'The dwell clock would restart every tick, so a sustained condition could never reach the threshold.',
  },
  {
    id: 'xii. ★ evaluatePeakDraw never threads the onset (alert can never fire)',
    find: '  const onset = trackOnset(holds, i.nowMs);',
    to: '  const onset = null; trackOnset(holds, i.nowMs); /* MUTANT */',
    why: 'The single most dangerous regression: every unit test on assessPeakDraw still passes, the module looks fully wired, and the alert simply never fires in production.',
  },
  {
    id: 'xiii. a suppressed condition still accrues dwell',
    find: '  const holds = probe.suppressed === null && probe.gridToBatteryW > 0;',
    to: '  const holds = probe.gridToBatteryW >= 0; /* MUTANT */',
    why: 'A depleted pack sitting below the reserve would age into a cost alert the moment it crossed the headroom.',
  },
  {
    id: 'xiv. ★ core attribution silently drops the biggest drawer',
    find: '    .sort((a, b) => b.acInWatts - a.acInWatts);',
    to: '    .sort((a, b) => a.acInWatts - b.acInWatts); /* MUTANT */',
    why: 'The operator would be pointed at the least guilty Core first — worse than no attribution.',
  },
  {
    id: 'xv. idle Cores are named as culprits',
    find: '    .filter((c) => c.acInWatts >= CORE_ATTRIBUTION_MIN_W)',
    to: '    .filter(() => true) /* MUTANT */',
    why: 'Every Core would be listed, including ones at 0 W, making the report useless.',
  },
  {
    id: "xvi. ★★★ what the panel's slots take in is not counted (v1.231.0)",
    find: " + Math.max(0, i.slotIntakeW ?? 0);",
    to: "; /* MUTANT */",
    why: "With every Core silent the check reads 0 W, whatever is charging.",
  },
  {
    id: "xvii. ★★★ …nor handed over",
    file: AM,
    find: "      slotIntakeW: peakCores.slotIntakeW,\n",
    to: "      /* MUTANT */\n",
    why: "The rule stands, and is not fed.",
  },
  {
    id: "xviii. ★★ a Core charged from another one counts as grid energy",
    file: AM,
    find: "Math.min(s.takenW, s.gridW)",
    to: "s.takenW /* MUTANT */",
    why: "The main draws less than the slots take in: the rest is not bought.",
  },
  {
    id: "xix. ★★ a battery that supplies the house counts",
    file: AM,
    find: "    if (w <= 0) continue;\n",
    to: "    /* MUTANT */\n",
    why: "The sign of the meter says which way it goes.",
  },
  {
    id: "xx. ★★★ a Core that reports counts twice",
    file: AM,
    find: "    if (own.some((d) => d.sn === sn)) continue;\n",
    to: "    /* MUTANT */\n",
    why: "By its own reading, and at its slot.",
  },
  {
    id: "xxi. ★★ a Core on the bench counts",
    file: AM,
    find: "filter((d) => isShp2Connected(d.sn, connected) && (dpuContentFresh(d, nowMs) || !listings.some((l) => l.src.sn === d.sn)));",
    to: "filter((d) => (dpuContentFresh(d, nowMs) || !listings.some((l) => l.src.sn === d.sn))); /* MUTANT */ void isShp2Connected; void connected;",
    why: "The total never took it in; the names must agree with it.",
  },
  {
    id: "xxii. ★★★ the figures of a panel that is not read now are taken",
    file: AM,
    find: " || !shp2ReadbackFresh(panel, nowMs)) { unreadCores.push(sn); continue; }",
    to: ") { unreadCores.push(sn); continue; } /* MUTANT */",
    why: "A charge would stand on a reading of an hour ago.",
  },
  {
    id: "xxiii. ★★ …and those of a body that is an older one",
    file: AM,
    find: "panel.bodyOlder === true || ",
    to: "/* MUTANT */ ",
    why: "The cloud answers, with an older one of its own.",
  },
  {
    id: "xxiv. ★★★ \"Resolved\" of a charge that can no longer be seen",
    find: "  if (v.unread != null) return peakGridDrawAlerts(v.unread, v.unread.readAtMs).map((a) => ({ ...a, detail: `${PEAK_DRAW_UNREAD_TEXT} ${a.detail}` }));\n",
    to: "  /* MUTANT */\n",
    why: "Nobody has read it as over; and after three minutes the speakers say \"All clear\".",
  },
  {
    id: "xxv. ★★★ …because the check is not told",
    file: AM,
    find: "      unreadCores: peakCores.unreadCores,\n",
    to: "      /* MUTANT */\n",
    why: "The same.",
  },
  {
    id: "xxvi. ★★ …or takes it as an end",
    find: "  if (!holds && probe.onPeak && lastRead != null && still.length > 0) return { ...probe, unread: lastRead.verdict };\n",
    to: "  /* MUTANT */\n",
    why: "Read again it would need its ten minutes once more, and be told a second time.",
  },
  {
    id: "xxvii. ★★ the end of the on-peak hours does not end it",
    find: " && probe.onPeak && lastRead != null && still.length > 0)",
    to: " && lastRead != null && still.length > 0) /* MUTANT */",
    why: "The clock says so, whatever is read.",
  },
  {
    id: "xxviii. ★★ any Core that is not read keeps it open",
    find: "(i.unreadCores ?? []).filter((sn) => lastRead?.cores.includes(sn));",
    to: "[...(i.unreadCores ?? [])]; /* MUTANT */",
    why: "The Cores that took the power in are read as over, and the notice stands on for one that never did.",
  },
  {
    id: "xxix. ★★★ the online flag of a panel is taken for a reading",
    file: AM,
    find: "!shp2ReadbackFresh(panel, nowMs)",
    to: "!deviceEvidencePositive(panel, nowMs) || !shp2AnswerCurrent(panel, nowMs) /* MUTANT */",
    why: "A panel whose polls fail flips offline and back: what it said half an hour ago is taken as read now.",
  },
  {
    id: "xxx. ★★★ a Core that sends nothing any more counts by what it read last",
    file: AM,
    find: "(dpuContentFresh(d, nowMs) || !listings.some((l) => l.src.sn === d.sn))",
    to: "true /* MUTANT */",
    why: "The device list goes on calling it online: 18 kW unnoticed, or a notice that stands on a figure of an hour ago.",
  },
  {
    id: "xxxi. ★★ …and in a home without a panel it does not count at all",
    file: AM,
    find: "(dpuContentFresh(d, nowMs) || !listings.some((l) => l.src.sn === d.sn))",
    to: "dpuContentFresh(d, nowMs) /* MUTANT */",
    why: "There is no slot to read it at.",
  },
  {
    id: "xxxii. ★★ a Core that is not read is forgotten while another one goes on",
    find: "cores: [...took, ...still]",
    to: "cores: took /* MUTANT */",
    why: "Then that one ends, and \"Resolved\" goes out of both.",
  },
  {
    id: "xxxiii. ★★ a Core that took nothing in keeps it",
    find: "(c.sn != null && c.acInWatts > 0 ? [c.sn] : [])",
    to: "(c.sn != null ? [c.sn] : []) /* MUTANT */",
    why: "As xxviii.",
  },
  {
    id: "xxxiv. ★★ the notice does not say that it is the last reading",
    find: "detail: `${PEAK_DRAW_UNREAD_TEXT} ${a.detail}`",
    to: "detail: a.detail /* MUTANT */",
    why: "It would state as of now what nobody can see.",
  },
  {
    id: "xxxv. ★★★ a restart in the middle of it: \"Resolved\", and pushed again a minute later",
    file: AM,
    find: "\n          || (id === PEAK_GRID_DRAW_ALERT_ID && peakChargeOpen), // v1.231.0\n",
    to: ", /* MUTANT */\n",
    why: "The sweep after the start comes before the ten minutes are over.",
  },
  {
    id: "xxxvi. ★★ …where the panel is read",
    file: AM,
    find: "peakDraw.onPeak && (peakCores.unreadCores.length > 0 || (peakDraw.suppressed == null && peakDraw.gridToBatteryW > 0));",
    to: "peakDraw.onPeak && peakCores.unreadCores.length > 0; /* MUTANT */",
    why: "As xxxv.",
  },
  {
    id: "xxxvii. ★★ …and where it is not",
    file: AM,
    find: "peakDraw.onPeak && (peakCores.unreadCores.length > 0 || (peakDraw.suppressed == null && peakDraw.gridToBatteryW > 0));",
    to: "peakDraw.onPeak && peakDraw.suppressed == null && peakDraw.gridToBatteryW > 0; /* MUTANT */",
    why: "Nobody has read it as over.",
  },
  {
    id: "xxxviii. ★★ …and it is held for ever once on-peak is over",
    file: AM,
    find: "peakDraw.onPeak && (peakCores.unreadCores.length > 0 || ",
    to: "(peakCores.unreadCores.length > 0 || /* MUTANT */ ",
    why: "With the panel away for a day the notice of yesterday would still be open on the phone.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-peak-grid-draw', mutants: MUTANTS.map((m) => ({ file: PEAK, ...m })), subset: SUBSET, root: REPO });
