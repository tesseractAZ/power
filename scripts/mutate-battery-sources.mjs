#!/usr/bin/env node
/**
 * mutate-battery-sources.mjs — committed mutation harness for v1.215.0's Battery Energy from Grid and Battery Energy
 * from Solar (server/src/batterySources.ts, recorder.ts bookBatterySources).
 *
 * WHY COMMITTED: the two counters feed Home Assistant's per-direction home battery, and a wrong split does not look
 * wrong. Both counters still rise, their sum still looks like a charge, and the Energy dashboard draws whatever they say
 * (grid charging shown as solar, or one window booked twice across a hand-off). Every guard below is a way the split
 * stays plausible while being wrong, so each one has to be proven.
 *
 *   MUTATE_CONCURRENCY=3 node scripts/mutate-battery-sources.mjs
 *
 * ★ Every mutation is ANCHOR-ASSERTED: if `find` is not present exactly once the harness ABORTS rather than reporting a
 *   green run against an unmutated tree (scripts/check-mutant-anchors.mjs checks the anchors without running them).
 * ★ Each mutant runs only its own named tests and must typecheck; the full suite is not run.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const BS = resolve(SERVER, 'src/batterySources.ts');
const REC = resolve(SERVER, 'src/recorder.ts');
const MQTT = resolve(SERVER, 'src/mqttDiscovery.ts');

const T_UNIT = 'test/batterySources.test.ts';
const T_REC = 'test/recorderBatterySources.test.ts';

const MUTANTS = [
  // ── the dark split (darkSlotSources, darkWindowSources) ────────────────────────────────────────────────────────────
  {
    id: 'BSRC-i. ★★★ a dark slot\'s whole AC intake is grid, even what went straight back out',
    file: BS, tests: [T_UNIT],
    find: '  const gridWh = Math.min(acIn, inWh);',
    to: '  const gridWh = acIn; /* MUTANT */',
    why: 'Grid plus solar would exceed Battery Energy In: intake that served the slot\'s output is booked as stored grid.',
  },
  {
    id: 'BSRC-ii. ★★ a dark slot\'s solar is its PV, not what is left of Battery Energy In after the intake',
    file: BS, tests: [T_UNIT],
    find: '  const pvShare = inWh - gridWh;',
    to: '  const pvShare = Math.min(inWh, nn(w.pvWh)); /* MUTANT */',
    why: 'PV that served the slot\'s output would be booked as stored solar beside the grid: the two add up past the charge.',
  },
  {
    id: 'BSRC-iii. ★★★ inferred PV beside AC intake is booked as solar',
    file: BS, tests: [T_UNIT],
    find: "w.basis === 'inferred' && acIn > SOURCES_EPS_WH",
    to: "w.basis === 'inferred' && acIn > 1e12 /* MUTANT */",
    why: 'An inferred PV figure is the rise in stored energy less net intake and can carry grid energy: it would be called solar.',
  },
  {
    id: 'BSRC-iv. ★★★ a night window passes its PV figure through',
    file: BS, tests: [T_UNIT],
    find: "  const pv = w.basis === 'night' ? 0 : nn(w.pvWh);",
    to: '  const pv = nn(w.pvWh); /* MUTANT */',
    why: 'A residual PV figure on the night basis would turn part of an overnight grid charge into solar.',
  },
  {
    id: 'BSRC-v. ★★★ an unbridgeable window with AC intake is split as if the bridge had booked it',
    file: BS, tests: [T_UNIT, T_REC],
    find: "    if (w.basis === 'unbridgeable') {",
    to: "    if (w.basis === 'unbridgeable' && !(w.acInWh > 0)) { /* MUTANT */",
    why: 'A refused window books nothing into Battery Energy In; its intake would still be booked as grid.',
  },
  {
    id: 'BSRC-vi. ★★ an own-meter window is also split as a dark window',
    file: BS, tests: [T_UNIT, T_REC],
    find: '    if (w.own === true) { out.own.push({ panelSn: w.panelSn, slot: w.slot, sn: w.sn, inWh: nn(w.inWh) }); continue; }',
    to: '    if (w.own === true) { out.own.push({ panelSn: w.panelSn, slot: w.slot, sn: w.sn, inWh: nn(w.inWh) }); } /* MUTANT */',
    why: 'An own-meter window would also be reported as a window the bridge booked nothing for, though its solar is booked from the Core\'s own meters.',
  },
  // ── reporting Cores' solar (pvIntoPackWh, reportingCoreSolar) ──────────────────────────────────────────────────────
  {
    id: 'BSRC-vii. ★★★ PV with no output reading is booked whole',
    file: BS, tests: [T_UNIT, T_REC],
    find: '    if (o1 == null && o2 == null) { noOutMs += b - a; continue; }',
    to: '    /* MUTANT */',
    why: 'With no ac_out or total_out reading the output is unknown; the PV that served the house would be called stored solar.',
  },
  {
    id: 'BSRC-viii. ★★ only one of the two output readings is subtracted',
    file: BS, tests: [T_UNIT],
    find: '    const o = Math.max(0, o1 ?? 0, o2 ?? 0);',
    to: '    const o = Math.max(0, o1 ?? o2 ?? 0); /* MUTANT */',
    why: 'A Core feeding its own outlets (total_out above ac_out) would book its outlets\' PV as solar into the battery.',
  },
  {
    id: 'BSRC-ix. ★★ a reading is held without limit (no edge at its expiry)',
    file: BS, tests: [T_UNIT],
    find: '    for (const p of s) for (const t of [p.ts, p.ts + maxHoldMs]) if (t > sinceMs && t < untilMs) ts.add(t);',
    to: '    for (const p of s) for (const t of [p.ts]) if (t > sinceMs && t < untilMs) ts.add(t); /* MUTANT */',
    why: 'A last pv_total reading would keep counting until the next row of any series, however old.',
  },
  {
    id: 'BSRC-x. ★★ the sun-down rule is dropped',
    file: BS, tests: [T_UNIT],
    find: '  return x.sunDown ? 0 : Math.min(nn(x.pvBookedWh), nn(x.pvIntoPackWh));',
    to: '  return Math.min(nn(x.pvBookedWh), nn(x.pvIntoPackWh)); /* MUTANT */',
    why: 'A stuck pv_total at night would book solar during an overnight grid charge.',
  },
  {
    id: 'BSRC-xi. ★★ solar is no longer bounded by what PV Production counted for the Core',
    file: BS, tests: [T_UNIT],
    find: '  return x.sunDown ? 0 : Math.min(nn(x.pvBookedWh), nn(x.pvIntoPackWh));',
    to: '  return x.sunDown ? 0 : nn(x.pvIntoPackWh); /* MUTANT */',
    why: 'Battery Energy from Solar could rise faster than PV Production over the same window.',
  },
  // ── the per-panel cap (capPanelGrid) ────────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xii. ★★★ the cut is reported but not applied',
    file: BS, tests: [T_UNIT, T_REC],
    find: '  return { booked: g.map((x) => (sum > 0 ? (x * room) / sum : 0)), cutWh: sum - room, skipped: false };',
    to: '  return { booked: g, cutWh: sum - room, skipped: false }; /* MUTANT */',
    why: 'Energy from another Core crossing the panel would be booked as grid above the panel main\'s own import.',
  },
  {
    id: 'BSRC-xiii. ★★ no reading of the panel main is read as 0 grid',
    file: BS, tests: [T_UNIT, T_REC],
    find: '  if (panelGridWh == null) return { booked: g, cutWh: 0, skipped: sum > 0 };',
    to: '  if (panelGridWh == null) return { booked: g.map(() => 0), cutWh: sum, skipped: false }; /* MUTANT */',
    why: 'A missing reading is unknown, not zero: every slot\'s intake would be cut.',
  },
  {
    id: 'BSRC-xiv. ★★ a panel main with no row over the span caps at 0 in the recorder',
    file: REC, tests: [T_REC],
    find: '      const panelGridWh = main.samples > 0 ? Math.max(0, main.wh) : null;',
    to: '      const panelGridWh = Math.max(0, main.wh); /* MUTANT */',
    why: 'The same unknown-as-zero at the call site: a panel whose main has no reading would book no grid at all.',
  },
  {
    id: 'BSRC-xv. ★★★ the cut is booked as solar',
    file: REC, tests: [T_REC],
    find: '      gridWh += cap.booked.reduce((a, b) => a + b, 0);',
    to: '      gridWh += cap.booked.reduce((a, b) => a + b, 0); solarWh += cap.cutWh; /* MUTANT */',
    why: 'Intake above the main\'s import is energy from another Core or PV crossing the bus, not this battery\'s solar.',
  },
  // ── first run, publication, the write ──────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xvi. ★★★ the rows are created with no panel',
    file: REC, tests: [T_REC],
    find: '      if (shp2Panels(devices).sns.length === 0 || br == null || br.held === true || !pvAdvanced || !ghAdvanced) return;',
    to: '      if (br == null || br.held === true || !pvAdvanced || !ghAdvanced) return; /* MUTANT */',
    why: 'A plant with no panel would publish 0 kWh for a split it cannot make, instead of unknown.',
  },
  {
    id: 'BSRC-xvii. ★★★ the rows are created inside a held window',
    file: REC, tests: [T_REC],
    find: '      if (shp2Panels(devices).sns.length === 0 || br == null || br.held === true || !pvAdvanced || !ghAdvanced) return;',
    to: '      if (shp2Panels(devices).sns.length === 0 || br == null) return; /* MUTANT */',
    why: 'The held window comes back merged and starts before the rows existed: energy from before the first instant is booked.',
  },
  {
    id: 'BSRC-xviii. ★★★ the first rollup books its window too',
    file: REC, tests: [T_REC],
    find: '        log(`battery sources: Battery Energy from Grid and Battery Energy from Solar count from ${new Date(now).toISOString()}, at 0 kWh each — no energy before this instant is booked`);\n      }\n      return;\n    }',
    to: '        log(`battery sources: Battery Energy from Grid and Battery Energy from Solar count from ${new Date(now).toISOString()}, at 0 kWh each — no energy before this instant is booked`);\n      }\n    } /* MUTANT */',
    why: 'The line says nothing before the instant is booked; the window that ends at it would be.',
  },
  {
    id: 'BSRC-xix. ★★ the fields publish only once a row is non-zero',
    file: REC, tests: [T_REC],
    find: '    if (readLifetime(BATTERY_FROM_GRID_KEY).ts > 0 || readLifetime(BATTERY_FROM_SOLAR_KEY).ts > 0) keys.push(',
    to: '    if (readLifetime(BATTERY_FROM_GRID_KEY).wh > 0 || readLifetime(BATTERY_FROM_SOLAR_KEY).wh > 0) keys.push( /* MUTANT */',
    why: 'A counter at 0 after a restart would read unknown again (and Home Assistant would show a gap) though it exists.',
  },
  {
    id: 'BSRC-xx. ★★★ the two rows commit apart',
    file: REC, tests: [T_REC],
    find: '        writeLifetime(BATTERY_FROM_GRID_KEY, gridWh, now);\n        writeLifetime(BATTERY_FROM_SOLAR_KEY, solarWh, now);',
    to: "        writeLifetime(BATTERY_FROM_GRID_KEY, gridWh, now);\n        db.prepare('COMMIT').run(); db.prepare('BEGIN').run(); /* MUTANT */\n        writeLifetime(BATTERY_FROM_SOLAR_KEY, solarWh, now);",
    why: 'A failed solar write would leave grid advanced: the next window then starts at different instants for the two.',
  },
  {
    id: 'BSRC-xxi. ★★ a failed write is not rolled back',
    file: REC, tests: [T_REC],
    find: "        try { db.prepare('ROLLBACK').run(); } catch { /* the transaction is already gone */ }",
    to: '        /* MUTANT */',
    why: 'The grid write would stay in an open transaction and be committed by the next writer.',
  },
  {
    id: 'BSRC-xxii. ★ a failed write is logged at every rollup',
    file: REC, tests: [T_REC],
    find: '        if (msg !== lastSourcesError) log(`battery sources: the write failed',
    to: '        /* MUTANT */ log(`battery sources: the write failed',
    why: 'A stuck write would repeat its line every five minutes and drown the log ring.',
  },
  // ── windows: hand-offs, holds, membership ──────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xxiii. ★★★ a reporting slot\'s grid runs to now across the hand-off to the bridge',
    file: REC, tests: [T_REC],
    find: '      return u === undefined ? now : u === null ? since : Math.min(now, u);',
    to: '      return now; /* MUTANT */',
    why: 'The window after a Core went dark would be booked twice: by the reporting path and by the bridge.',
  },
  {
    id: 'BSRC-xxiv. ★★★ reporting grid is booked at a rollup where Grid Import (Home) held',
    file: REC, tests: [T_REC],
    find: '    if (ghAdvanced) {',
    to: '    if (ghAdvanced || x.ghBefore.ts > 0) { /* MUTANT */',
    why: 'During a panel shadow the held span would be booked at each rollup and again in the merged window.',
  },
  {
    id: 'BSRC-xxv. ★★★ reporting grid starts at the last booking, not at Grid Import (Home)\'s window',
    file: REC, tests: [T_REC],
    find: '      const since = x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts;',
    to: '      const since = gridRow.ts; /* MUTANT */',
    why: 'A held span would never be booked: the rows advance at every rollup while Grid Import (Home) holds.',
  },
  {
    id: 'BSRC-xxvi. ★★★ a Core listed by two panels is counted at both',
    file: REC, tests: [T_REC],
    find: '    const listings = connectedSourceListings(devices, now);',
    to: '    const listings = panels.flatMap((panel: any) => (panel.projection?.sources ?? []).filter((src: any) => src.isConnected && src.sn).map((src: any, index: number) => ({ panel, src, index }))) as ReturnType<typeof connectedSourceListings>; /* MUTANT */',
    why: 'A stale second list naming the same Core would book its intake twice.',
  },
  {
    id: 'BSRC-xxvii. ★★ an own-meter Core\'s held slot value is booked as grid',
    file: REC, tests: [T_REC],
    find: '        if (devices[sn] == null || x.ownInstead.has(sn)) continue;',
    to: '        if (devices[sn] == null) continue; /* MUTANT */',
    why: 'A slot with no reading in the window would book its last value, carried forward, as intake.',
  },
  {
    id: 'BSRC-xxviii. ★★ a slot with no reading over the window is not reported',
    file: REC, tests: [T_REC],
    find: '        if (ac.coverageMs <= 0) {',
    to: '        if (ac.coverageMs < 0) { /* MUTANT */',
    why: 'A reporting slot that books no grid because it has no reading would do so silently.',
  },
  {
    id: 'BSRC-xxix. ★★ the output readings before the window are not fetched',
    file: REC, tests: [T_REC],
    find: '        const from = w.sinceMs - LIFETIME_ROLLUP_LOOKBACK_MS;',
    to: '        const from = w.sinceMs; /* MUTANT */',
    why: 'A heartbeat-spaced output row just before the window would be missed: its first minutes read as PV with no output.',
  },
  {
    id: 'BSRC-xxx. ★★★ the dwell clip is dropped',
    file: REC, tests: [T_REC],
    find: '        const until = o != null && !o.bridged && !x.ownInstead.has(w.sn)\n          ? Math.min(w.untilMs, Math.max(w.sinceMs, o.offlineSinceMs ?? w.sinceMs))\n          : w.untilMs;',
    to: '        const until = w.untilMs; /* MUTANT */',
    why: 'A Core gone silent would keep booking its last PV and output readings as solar until the bridge takes it.',
  },
  {
    id: 'BSRC-xxxi. ★★ solar is booked for a Core whose packs Battery Energy In does not count',
    file: REC, tests: [T_REC],
    find: '        if (members.size > 0 && !members.has(w.sn)) continue;',
    to: '        /* MUTANT */',
    why: 'A Core joining the pool would book solar into a battery the charge counter does not yet include.',
  },
  {
    id: 'BSRC-xxxii. ★★ an unlisted Core books no solar',
    file: REC, tests: [T_REC],
    find: '        if (l == null) notListed += 1;',
    to: '        if (l == null) { notListed += 1; continue; } /* MUTANT */',
    why: 'A panel that is not projected lists no Core: every reporting Core\'s solar, measured on its own meters, would be lost.',
  },
  // ── episodes and labels ────────────────────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xxxiii. ★★ an episode closes at a rollup that did not evaluate it',
    file: BS, tests: [T_UNIT, T_REC],
    find: '        if (!kinds.includes(e.kind) || seen.has(k)) continue;',
    to: '        if (seen.has(k)) continue; /* MUTANT */',
    why: 'A held rollup would log "metered again" for a slot that never was, then re-open it at the next.',
  },
  {
    id: 'BSRC-xxxiv. ★★ a panel name carrying its serial is used as the label',
    file: BS, tests: [T_UNIT],
    find: "  return typeof name === 'string' && name.trim() !== '' && !name.includes(panelSn) ? name.trim() : 'panel';",
    to: "  return typeof name === 'string' && name.trim() !== '' ? name.trim() : 'panel'; /* MUTANT */",
    why: 'The default panel name contains its serial: the log line would print it.',
  },
  // ── publication ────────────────────────────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xxxv. ★★ the MQTT state publishes each counter under the other\'s field',
    file: MQTT, tests: [T_UNIT],
    find: "      battery_from_grid_lifetime_kwh: lifetimeKwh('fleet_battery_from_grid_wh'),\n      battery_from_solar_lifetime_kwh: lifetimeKwh('fleet_battery_from_solar_wh'),",
    to: "      battery_from_grid_lifetime_kwh: lifetimeKwh('fleet_battery_from_solar_wh'), /* MUTANT */\n      battery_from_solar_lifetime_kwh: lifetimeKwh('fleet_battery_from_grid_wh'),",
    why: 'Both still rise, so nothing would notice: Home Assistant would book grid charging as solar.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-battery-sources', mutants: MUTANTS, subset: [], root: REPO, perMutantTests: true, typecheck: true, fullSuite: false });
