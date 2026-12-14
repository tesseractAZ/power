#!/usr/bin/env node
/**
 * mutate-battery-sources.mjs — committed mutation harness for v1.216.0's Battery Energy from Grid and Battery Energy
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
const T_PLANT = 'test/recorderBatterySourcesPlant.test.ts';
const T_WATERMARK = 'test/recorderBatterySourcesPlantWatermark.test.ts';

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
    id: 'BSRC-xxiii. ★★★ a reporting slot\'s grid runs on across the bridge\'s windows for it',
    file: REC, tests: [T_REC],
    find: '        const parts = spansOutside(bridgedSpans.get(k) ?? [], since, now);',
    to: '        const parts: Array<[number, number]> = since < now ? [[since, now]] : []; /* MUTANT */',
    why: 'The window after a Core went dark, and the bridge\'s window before it came back, would be booked twice: by the reporting path and by the bridge.',
  },
  {
    id: 'BSRC-xxiv. ★★★ reporting grid is booked at a rollup where Grid Import (Home) held',
    file: REC, tests: [T_REC],
    find: '    const reportingBooks = ghAdvanced && dark != null;',
    to: '    const reportingBooks = dark != null; /* MUTANT */',
    why: 'Inside a panel gap the slots have no row: the rollup would book the window as 0 and move the reporting watermark past it, so the merged window Grid Import (Home) books later is lost here; with the gap on another panel, from Grid rises at a rollup where Grid Import (Home) stands still.',
  },
  {
    id: 'BSRC-xxv. ★★★ reporting grid starts at Grid Import (Home)\'s window, not at its own watermark',
    file: REC, tests: [T_REC],
    find: '      const since = reportingRow.ts > 0 && gridRow.ts >= x.ghBefore.ts ? reportingRow.ts : x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts;',
    to: '      const since = x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts; /* MUTANT */',
    why: 'Grid Import (Home) advances while the bridge holds; the reporting slots\' intake over the held window would never be booked.',
  },
  {
    id: 'BSRC-xxvi. ★★★ a Core listed by two panels is counted at both',
    file: REC, tests: [T_REC],
    find: '    const listings = connectedSourceListings(devices, now);',
    to: '    const listings = panels.flatMap((panel: any) => (panel.projection?.sources ?? []).filter((src: any) => src.isConnected && src.sn).map((src: any, index: number) => ({ panel, src, index }))) as ReturnType<typeof connectedSourceListings>; /* MUTANT */',
    why: 'A stale second list naming the same Core would book its intake twice.',
  },
  {
    id: 'BSRC-xxvii. ★★ an own-meter window is not among the bridge\'s spans',
    file: REC, tests: [T_REC],
    find: '        if (!(w.sinceMs < br.untilMs)) continue;\n        noteBridgedSpan(',
    to: '        if (!(w.sinceMs < br.untilMs) || w.own === true) continue; /* MUTANT */\n        noteBridgedSpan(',
    why: 'A slot with no reading in the window would book its last value, carried across the window, as intake.',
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
    id: 'BSRC-xxxiii. ★★ a window with no PV closes the no-output episode',
    file: REC, tests: [T_REC],
    find: '        } else if (into.coveredMs > 0) {',
    to: '        } else { /* MUTANT */',
    why: 'At sunset a Core that never wrote an output row would log that its output readings are back, and reopen the episode each morning.',
  },
  {
    id: 'BSRC-xxxiv. ★★ a panel name carrying its serial is used as the label',
    file: BS, tests: [T_UNIT],
    find: "  return typeof name === 'string' && name.trim() !== '' && !name.includes(panelSn) ? name.trim() : 'panel';",
    to: "  return typeof name === 'string' && name.trim() !== '' ? name.trim() : 'panel'; /* MUTANT */",
    why: 'The default panel name contains its serial: the log line would print it.',
  },
  // ── review F1: each instant of a slot's intake once, whatever the two watermarks do ──────────────────────────────────
  {
    id: 'BSRC-xxxvi. ★★★ reporting grid is booked at a rollup where the energy bridge held its window',
    file: REC, tests: [T_REC],
    find: '    const reportingBooks = ghAdvanced && dark != null;',
    to: '    const reportingBooks = ghAdvanced; /* MUTANT */',
    why: 'The held bridge window comes back merged and starts at a Core\'s dark instant inside it: the reporting path, booked to the held rollup, and the bridge would both book the span after that instant.',
  },
  {
    id: 'BSRC-xxxviii. ★★★ the bridge\'s windows are not recorded as they are booked',
    file: REC, tests: [T_REC],
    find: '        noteBridgedSpan(`${w.panelSn}#${w.slot}`, w.sinceMs, br.untilMs);',
    to: '        /* MUTANT */',
    why: 'Only the windows read back at start would be left out of a reporting slot: within one process its intake across the hand-offs would be booked twice.',
  },
  {
    id: 'BSRC-xxxix. ★★★ the bridge\'s earlier windows are not read back at start',
    file: REC, tests: [T_REC, T_PLANT],
    find: "'SELECT panel_sn, slot, since_ts, until_ts FROM battery_sources_spans'",
    to: "'SELECT panel_sn, slot, since_ts, until_ts FROM battery_sources_spans WHERE 0' /* MUTANT */",
    why: 'Across a restart the reporting watermark is persisted but the bridge\'s windows after it are not known: booked again when the Cores report.',
  },
  // ── review rv3: what lies after the reporting watermark commits with the counters, and is read back at start ────────
  {
    id: 'BSRC-lvi. ★★★ the spans are read back from the bridge\'s ledger at start (rv3-C, RS1, RS3)',
    file: REC, tests: [T_REC, T_PLANT],
    find: "'SELECT panel_sn, slot, since_ts, until_ts FROM battery_sources_spans'",
    to: "'SELECT panel_sn, slot, since_ts, until_ts FROM bridge_ledger WHERE until_ts > 0' /* MUTANT */",
    why: 'The ledger is written apart from the counters and holds no own-meter window: after a restart a window whose ledger write failed, or an own-meter window, is booked again by the reporting slots.',
  },
  {
    id: 'BSRC-lvii. ★★★ the records after the watermark commit apart from the counters',
    file: REC, tests: [T_REC],
    find: "        db.prepare('DELETE FROM battery_sources_spans').run();",
    to: "        db.prepare('COMMIT').run(); db.prepare('BEGIN').run(); /* MUTANT */ db.prepare('DELETE FROM battery_sources_spans').run();",
    why: 'A failed write of the spans or of the grid booked while the reporting grid held would leave the counters advanced: a restart then reads records that do not match them.',
  },
  {
    id: 'BSRC-lviii. ★★★ v1.216.1\'s grid booked at rollups that held the reporting grid is not read back on return (rv3-B, RS2)',
    file: REC, tests: [T_REC],
    find: "    for (const r of db.prepare('SELECT panel_sn, since_ts, until_ts, wh FROM battery_sources_booked ORDER BY since_ts').all()",
    to: "    for (const r of db.prepare('SELECT panel_sn, since_ts, until_ts, wh FROM battery_sources_booked WHERE 0 ORDER BY since_ts').all() /* MUTANT */",
    why: 'After a return from v1.216.1 at a held rollup the panel main\'s import over its dark windows would be used again by the first booking: the cap allows the same import twice.',
  },
  {
    id: 'BSRC-lix. ★★★ the cap is the main\'s import integrated afresh over the span, not what Grid Import (Home) booked (rv4-cap-1)',
    file: REC, tests: [T_REC],
    find: '      const capWh = panelGridWh == null ? null : Math.max(0, Math.min(panelGridWh, importWh) - legacyWh);',
    to: '      const capWh = panelGridWh == null ? null : Math.max(0, panelGridWh - legacyWh); /* MUTANT */',
    why: 'integrateWh is not additive across a boundary inside a row gap: a lagging reporting window capped by a merged integral books above the import Grid Import (Home) booked in two windows (1050 against 1016.7 Wh), for good.',
  },
  {
    id: 'BSRC-lx. ★★★ the cap takes off v1.216.1\'s window\'s grid whole, not only where it overlaps the span',
    file: REC, tests: [T_REC],
    find: '        const overMs = Math.min(h.untilMs, now) - Math.max(h.sinceMs, spanStart);',
    to: '        const overMs = h.untilMs - h.sinceMs; /* MUTANT */',
    why: 'With every slot dark across a return from v1.216.1, the first booking\'s span starts after the window that release booked: its grid would still be taken off the main\'s import, and grid booked once would be cut.',
  },
  {
    id: 'BSRC-lxi. ★★★ the dark grid held at a rollup whose write failed is booked later',
    file: REC, tests: [T_REC],
    find: '      const mark = reporting ? reporting.ts : reportingRow.ts;',
    to: '      pendingGrid = cap.pending.map((h) => ({ ...h })); /* MUTANT */ const mark = reporting ? reporting.ts : reportingRow.ts;',
    why: 'Nothing was booked or held for that window, yet its grid would be booked at the next release: a failed write would no longer book nothing.',
  },
  // BSRC-lxii (the spans pruned to `since`, rv3-A) is retired in v1.216.1: since skipTo (rv4 P1) a held rollup's write moves
  // the reporting watermark to Grid Import (Home)'s, so no reporting window starts before an earlier rollup's `since`, and
  // pruning the spans to `since` instead of to the watermark changes nothing (an equivalent mutant).
  {
    id: 'BSRC-lxiii. ★★★ a reporting slot is booked on the first part its window leaves, not on every part (T2)',
    file: REC, tests: [T_REC],
    find: '        for (const [a, b] of parts) {',
    to: '        for (const [a, b] of parts.slice(0, 1)) { /* MUTANT */',
    why: 'A Core dark and back inside one lagging reporting window leaves its slot two parts: the intake after the bridge\'s window would be lost.',
  },
  {
    id: 'BSRC-xli. ★★★ the reporting grid\'s watermark moves at a held rollup',
    file: REC, tests: [T_REC],
    find: '    const reportingNext = reportingBooks ? { wh: reportingRow.wh + Math.max(0, reportingBookedWh), ts: now } : skipTo != null ? { wh: reportingRow.wh, ts: skipTo } : null;',
    to: '    const reportingNext = { wh: reportingRow.wh + Math.max(0, reportingBookedWh), ts: now }; /* MUTANT */',
    why: 'A rollup that held the reporting grid would still move its watermark: the held window is never booked.',
  },
  {
    id: 'BSRC-xlii. ★★ a watermark left by a period these rows did not advance is used',
    file: REC, tests: [T_REC],
    find: '      const since = reportingRow.ts > 0 && gridRow.ts >= x.ghBefore.ts ? reportingRow.ts : x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts;',
    to: '      const since = reportingRow.ts > 0 ? reportingRow.ts : x.ghBefore.ts === 0 ? Math.max(now - 60_000, 0) : x.ghBefore.ts; /* MUTANT */',
    why: 'After an older release ran, or a write failed, the reporting slots\' intake over that whole period would be booked at once.',
  },
  {
    id: 'BSRC-lxiv. ★★★ a held rollup after the rows fell behind leaves the reporting watermark where it was (rv4 P1)',
    file: REC, tests: [T_REC],
    find: '    const skipTo = !reportingBooks && reportingRow.ts > 0 && gridRow.ts < x.ghBefore.ts && reportingRow.ts < x.ghBefore.ts ? x.ghBefore.ts : null;',
    to: '    const skipTo = null as number | null; /* MUTANT */',
    why: 'Its write sets the rows\' ts to now, so the next booking rollup starts at the old reporting watermark: an older release\'s whole period, or a failed write\'s window, is booked in one update.',
  },
  // ── re-review N1/N1b: a reporting slot is booked on exactly what the bridge's windows leave ─────────────────────────
  {
    id: 'BSRC-l. ★★★ a reporting slot starts at the bridge\'s last window for it, not at the reporting watermark (N1)',
    file: REC, tests: [T_REC],
    find: '        const parts = spansOutside(bridgedSpans.get(k) ?? [], since, now);',
    to: '        const parts = spansOutside(bridgedSpans.get(k) ?? [], Math.max(since, ...(bridgedSpans.get(k) ?? []).map(([a]) => a)), now); /* MUTANT */',
    why: 'Grid Import (Home) holds while the bridge takes a Core over at its dark instant: the Core\'s intake from the lagging reporting watermark to that instant is booked by neither path (the max(since, bridgedUntil) start).',
  },
  {
    id: 'BSRC-li. ★★★ a reporting slot whose Core the bridge meters ends at its dark instant (N1b)',
    file: REC, tests: [T_REC],
    find: '        const parts = spansOutside(bridgedSpans.get(k) ?? [], since, now);',
    to: "        const parts = spansOutside(bridgedSpans.get(k) ?? [], since, ((u) => (u === undefined ? now : u === null ? since : Math.min(now, u)))(ownEnergyUntil(offline.get(sn), 'rollup'))); /* MUTANT */",
    why: 'A Core inside the dwell at a rollup where Grid Import (Home) held: the bridge\'s next window starts at its watermark, so the intake from the dark instant to it is booked by neither path (the cutAt end); with no dark instant known, none of it.',
  },
  {
    id: 'BSRC-lii. ★★★ the bridge\'s spans are dropped once a rollup passes them, not once the reporting window does',
    file: REC, tests: [T_REC],
    find: '        const kept = spans.filter(([, e]) => e > past);',
    to: '        const kept = spans.filter(([, e]) => e >= now); /* MUTANT */',
    why: 'A reporting window that lags the bridge\'s would no longer leave out the bridge\'s windows inside it: booked twice.',
  },
  {
    id: 'BSRC-liii. ★★★ the part of a reporting window before the bridge\'s first span is dropped',
    file: BS, tests: [T_UNIT, T_REC],
    find: '    if (s > a) out.push([a, Math.min(s, untilMs)]);',
    to: '    if (s > a && a > sinceMs) out.push([a, Math.min(s, untilMs)]); /* MUTANT */',
    why: 'A Core that went dark inside a lagging reporting window would lose its intake up to the bridge\'s window.',
  },
  {
    id: 'BSRC-liv. ★★★ the part of a reporting window after the bridge\'s last span is dropped',
    file: BS, tests: [T_UNIT, T_REC],
    find: '  if (a < untilMs) out.push([a, untilMs]);',
    to: '  /* MUTANT */',
    why: 'A Core back from dark would book none of its intake after the bridge\'s last window, nor any slot the bridge never metered.',
  },
  {
    id: 'BSRC-lv. ★★ a window inside an earlier span cuts that span short',
    file: BS, tests: [T_UNIT],
    find: '    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);',
    to: '    if (prev && a <= prev[1]) prev[1] = b; /* MUTANT */',
    why: 'A bridge window read back at start inside one already recorded would shorten it: the rest would be booked by both paths.',
  },
  // ── review F5: membership ───────────────────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xliii. ★★ grid is booked for a Core whose packs Battery Energy In does not count',
    file: REC, tests: [T_REC],
    find: '        if (members.size > 0 && !members.has(sn)) continue;',
    to: '        /* MUTANT */',
    why: 'A Core joining the pool would book its slot\'s intake into from Grid while Battery Energy In and from Solar leave it out.',
  },
  // ── review F2/F4: episodes ──────────────────────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-xliv. ★★★ a cut episode\'s line waits for one rollup above the threshold, not for its total',
    file: BS, tests: [T_UNIT, T_REC],
    find: '      if (!e.logged && (logAtWh <= 0 || e.wh > logAtWh)) {',
    to: '      if (!e.logged && (logAtWh <= 0 || nn(wh) > logAtWh)) { /* MUTANT */',
    why: 'A sustained cut of 41.7 Wh a rollup (500 W) would never be logged, however much it cut.',
  },
  {
    id: 'BSRC-xlv. ★★ an episode never announced logs its close line',
    file: BS, tests: [T_UNIT],
    find: '      if (e.logged) emit(line(e));',
    to: '      emit(line(e)); /* MUTANT */',
    why: 'A small cut that ended before its open line would log a close for something the log never said began.',
  },
  {
    id: 'BSRC-xlvi. ★★★ a cut at or below 50 Wh in a rollup is neither totalled nor kept open',
    file: REC, tests: [T_REC],
    find: '      if (cap.cutWh > 0) {',
    to: '      if (cap.cutWh > SOURCES_CUT_LOG_WH) { /* MUTANT */',
    why: 'The episode would close while energy is still cut, flapping each rollup across 50 Wh, and its total would leave those cuts out.',
  },
  {
    id: 'BSRC-xlvii. ★★ the cuts are not totalled on the debug endpoint',
    file: REC, tests: [T_REC],
    find: '      sourcesSinceBoot.notSplit.cut += cutWh;',
    to: '      /* MUTANT */',
    why: 'The energy taken off from Grid at a panel main would show nowhere once its episode closed.',
  },
  {
    id: 'BSRC-xlviii. ★★ a slot the bridge no longer meters closes as if the bridge booked it',
    file: REC, tests: [T_REC],
    find: "        if (!slotsNow.has(k)) sourcesEpisodes.close('unmetered', k, (e) => `battery sources: ${e.label} — the energy bridge does not meter the slot as dark now; ${e.rollups} rollup(s) booked nothing for it`);",
    to: "        if (!slotsNow.has(k)) sourcesEpisodes.close('unmetered', k, (e) => `battery sources: ${e.label} — the energy bridge books the slot again; ${e.rollups} rollup(s) booked nothing for it`); /* MUTANT */",
    why: 'When the Core reports again the bridge has no window for the slot: the line would claim a booking that did not happen.',
  },
  {
    id: 'BSRC-xlix. ★★ a reporting slot whose Core no longer reports there keeps its episode open',
    file: REC, tests: [T_REC],
    find: "        if (!reportingNow.has(k)) sourcesEpisodes.close('reporting-unmetered', k, (e) => `battery sources: ${e.label} — no reporting Core's window at the slot now; ${e.rollups} rollup(s) booked no grid for it`);",
    to: '        /* MUTANT */',
    why: 'Once its Core goes dark the slot has no reporting window to read: the episode would stay open, saying a reporting Core has no slot reading, for as long as the Core stays dark.',
  },
  // ── v1.216.2 (review rv4-docs-2): a reporting Core's own outlets ──────────────────────────────────────────────────────
  {
    id: 'BSRC-lxv. ★★★ a reporting slot books its gross AC intake, what the Core passed to its own outlets included',
    file: REC, tests: [T_REC],
    find: '          const outlets = Math.min(o.wh, known);',
    to: '          const outlets = 0; /* MUTANT */',
    why: 'Outlet load carried by the intake never enters the packs: three Cores each passing 1 kW to their outlets would book 9 kWh from Grid in an hour while Battery Energy In adds 6.',
  },
  {
    id: 'BSRC-lxvi. ★★★ a span where the Core reports with no total_out reading books the slot\'s gross intake',
    file: REC, tests: [T_REC],
    find: '          const missingIn = inOver(o.missing);',
    to: '          const missingIn = 0; /* MUTANT */',
    why: 'With its outlets not known, the intake there may be outlet load: booking it whole is the overstatement the fix removes; the slot books no grid there and says so.',
  },
  {
    id: 'BSRC-lxvii. ★★ the Core\'s own PV does not serve its outlets first',
    file: BS, tests: [T_UNIT, T_REC],
    find: '    const uncovered = Math.max(0, outlets - Math.max(0, pvW ?? 0));',
    to: '    const uncovered = outlets; /* MUTANT */',
    why: 'Outlet load the Core\'s solar carried would be taken off the slot\'s intake too: in daylight the grid that did reach the packs would be understated.',
  },
  {
    id: 'BSRC-lxviii. ★★ the AC output to the panel is counted as the Core\'s own outlets',
    file: BS, tests: [T_UNIT],
    find: '    const outlets = Math.max(0, tot - Math.max(0, ac ?? 0));',
    to: '    const outlets = Math.max(0, tot); /* MUTANT */',
    why: 'total_out includes the AC output to the panel, which the slot reading already nets: a Core delivering to the panel would have that taken off its intake as well.',
  },
  {
    id: 'BSRC-lxix. ★★ a span with no reading of the Core\'s own at all is booked as one with no total_out reading',
    file: BS, tests: [T_UNIT, T_REC, T_PLANT],
    find: '      if (ac != null || pvW != null) into(missing, a, b);',
    to: '      into(missing, a, b); /* MUTANT */',
    why: 'A Core that comes back inside a window has no reading before its return: the part of that window the bridge left to the reporting path would book no grid, losing each hand-off\'s intake and logging a missing reading at every return.',
  },
  {
    id: 'BSRC-lxx. ★★ a total_out reading counts however old it is',
    file: BS, tests: [T_UNIT, T_REC],
    find: '      return t - row.ts < maxHoldMs && Number.isFinite(row.value) ? row.value : null;',
    to: '      return Number.isFinite(row.value) ? row.value : null; /* MUTANT */',
    why: 'A Core whose total_out stopped would have its last value stand in for its outlets forever, and the slot\'s intake would be booked against it.',
  },
  {
    id: 'BSRC-lxxi. ★★ the missing-reading episode stays open after the reading is back',
    file: REC, tests: [T_REC],
    find: '        } else if (ac.missingMs <= 0) {',
    to: '        } else if (ac.missingMs < 0) { /* MUTANT */',
    why: 'The log would never say the total_out reading returned, nor total what the slot did not book without it.',
  },
  // ── v1.216.2 (review rv4-cap-1): each panel's cap is the import Grid Import (Home) booked ─────────────────────────────
  {
    id: 'BSRC-lxxii. ★★★ the dark grid is booked at a rollup Grid Import (Home) holds',
    file: REC, tests: [T_REC],
    find: '      if (!ghAdvanced) {\n        if (e.reporting !== true && e.gridWh > 0) heldNow.push(',
    to: '      if (false) { /* MUTANT */\n        if (e.reporting !== true && e.gridWh > 0) heldNow.push(',
    why: 'Grid Import (Home) booked nothing since the base at a rollup where it holds: the cap is 0 there, and the dark window\'s grid is cut and lost (a charge that stops inside a row gap books 75 Wh against the 591.7 Wh the main imported).',
  },
  {
    id: 'BSRC-lxxiii. ★★★ the dark grid held while Grid Import (Home) held is never booked',
    file: REC, tests: [T_REC, T_PLANT],
    find: '    if (reportingBooks) {\n      for (const h of heldBefore) {',
    to: '    if (false) { /* MUTANT */\n      for (const h of heldBefore) {',
    why: 'Every dark window at a rollup Grid Import (Home) held would be lost from Battery Energy from Grid.',
  },
  {
    id: 'BSRC-lxxiv. ★★★ the cap\'s base is not moved when grid is booked',
    file: REC, tests: [T_REC],
    find: "      ? { base: { markTs: now, wh: ghCum }, pending: [] as PendingGrid[], booked: true }",
    to: "      ? { base: null, pending: [] as PendingGrid[], booked: true } /* MUTANT */",
    why: 'The base would stay at the first booking: no longer valid once the watermark moves, the cap falls back to a fresh integral over each span, and the import Grid Import (Home) booked stops binding.',
  },
  {
    id: 'BSRC-lxxv. ★★ dark grid held before a release that wrote none of the cap\'s records ran is read back as held (v1.216.4: re-aimed)',
    file: REC, tests: [T_REC],
    find: '    const heldBefore = pendingGrid.filter((h) => h.markTs === reportingRow.ts);',
    to: '    const heldBefore = pendingGrid; /* MUTANT */',
    why: 'Rows whose watermark the older release moved would be taken for this release\'s held grid. Since v1.216.4 the drop takes them out of the count at the return where Grid Import (Home) advanced past them, but logs them as grid this release held and dropped; they were lost at the downgrade. (Before v1.216.4 they were booked a second time.)',
  },
  {
    id: 'BSRC-lxxvi. ★★ the watermark moved on (skipTo) drops the dark grid held before it',
    file: REC, tests: [T_REC],
    find: '        ? { base: { markTs: skipTo, wh: x.ghCumBefore }, pending: [...heldBefore, ...heldNow].map((h) => ({ ...h, markTs: skipTo })), booked: false }',
    to: '        ? { base: { markTs: skipTo, wh: x.ghCumBefore }, pending: [], booked: false } /* MUTANT */',
    why: 'The bridge\'s window inside the lag, held at its rollup, would never be booked: v1.216.1 booked it there.',
  },
  {
    id: 'BSRC-lxxvii. ★★★ the watermark moved on (skipTo) keeps the older base (rv5-docs-1; v1.216.2 kept it)',
    file: REC, tests: [T_REC],
    find: '        ? { base: { markTs: skipTo, wh: x.ghCumBefore },',
    to: '        ? { base: { markTs: skipTo, wh: capValid ? capBase!.wh : x.ghCumBefore }, /* MUTANT */',
    why: 'The cap that books after the skip would allow the import of the window whose write failed, which nobody booked: across a house row gap the merged integral binds instead, and the slots book above the import Grid Import (Home) booked since the new watermark (1050 against 1016.7 Wh).',
  },
  {
    id: 'BSRC-lxxviii. ★★★ Grid Import (Home)\'s per-panel running total is never written',
    file: REC, tests: [T_REC],
    find: "      if (key === 'fleet_grid_home_wh') writeGridHomeWithCum(() => writeLifetime(key, prev.wh + addedWh, now), perPanelWh);\n      else writeLifetime(key, prev.wh + addedWh, now);",
    to: "      writeLifetime(key, prev.wh + addedWh, now); /* MUTANT */",
    why: 'With no total the cap is only the fresh integral: a lagging window books above the import Grid Import (Home) booked.',
  },
  {
    id: 'BSRC-lxxix. ★★★ the running total is not read back at start',
    file: REC, tests: [T_REC],
    find: "    for (const r of db.prepare('SELECT panel_sn, wh FROM battery_sources_main_cum').all()",
    to: "    for (const r of db.prepare('SELECT panel_sn, wh FROM battery_sources_main_cum WHERE 0').all() /* MUTANT */",
    why: 'After a restart the total would count from 0 against a base read back from the database: no room, and every slot\'s grid cut.',
  },
  {
    id: 'BSRC-lxxx. ★★★ the cap\'s base is not read back at start',
    file: REC, tests: [T_REC],
    find: "    const base = db.prepare('SELECT panel_sn, mark_ts, wh FROM battery_sources_main').all()",
    to: "    const base = db.prepare('SELECT panel_sn, mark_ts, wh FROM battery_sources_main WHERE 0').all() /* MUTANT */",
    why: 'After a restart the cap would fall back to a fresh integral over each span until grid is next booked.',
  },
  {
    id: 'BSRC-lxxxi. ★★★ the dark grid held for Grid Import (Home) is not read back at start',
    file: REC, tests: [T_REC],
    find: "    pendingGrid = (db.prepare('SELECT panel_sn, slot, mark_ts, since_ts, until_ts, wh, pv_out_wh FROM battery_sources_pending ORDER BY since_ts').all()",
    to: "    pendingGrid = (db.prepare('SELECT panel_sn, slot, mark_ts, since_ts, until_ts, wh, pv_out_wh FROM battery_sources_pending WHERE 0 ORDER BY since_ts').all() /* MUTANT */",
    why: 'A restart at a rollup Grid Import (Home) held would lose that window\'s dark grid.',
  },
  {
    id: 'BSRC-lxxxii. ★★ a failed write of the running total fails Grid Import (Home)',
    file: REC, tests: [T_REC],
    find: "        if (!undoSavepoint('battery_sources_cum')) throw e;",
    to: "        throw e; /* MUTANT */",
    why: 'Grid Import (Home), a published counter, would stop at a failure of a record kept only for the cap.',
  },
  // ── v1.216.2 (review rv4-long-episodes-restart): the log episodes are kept with the counters and read back at start ──
  {
    id: 'BSRC-lxxxiii. ★★★ the episodes are not read back at start',
    file: REC, tests: [T_REC],
    find: "FROM battery_sources_episodes WHERE written_ts = ? AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0').all(at, ghAt)",
    to: "FROM battery_sources_episodes WHERE written_ts = ? AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0 AND 0').all(at, ghAt) /* MUTANT */",
    why: 'A condition under way across a restart opens again: a second open line, its start the restart, and an end line that counts only the rollups since.',
  },
  {
    id: 'BSRC-lxxxiv. ★★★ the episodes are read back when from Grid\'s row moved on past them',
    file: REC, tests: [T_REC],
    find: "FROM battery_sources_episodes WHERE written_ts = ? AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0').all(at, ghAt)",
    to: "FROM battery_sources_episodes WHERE (written_ts = ? OR 1) AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0').all(at, ghAt) /* MUTANT */",
    why: 'Rows older than the counters (their write refused while the counters committed, Grid Import (Home) holding) would be read back as under way: a condition the log has moved past restored as it stood then, and not logged again.',
  },
  {
    id: 'BSRC-lxxxv. ★★★ the episodes are not written',
    file: REC, tests: [T_REC],
    find: '          for (const r of sourcesEpisodes.rows(coreSlot, listed)) episodesInsertStmt.run(r.kind, r.panelSn, r.slot, r.sinceMs, r.rollups, r.wh, r.logged ? 1 : 0, now, ghTs);',
    to: '          /* MUTANT */',
    why: 'Nothing to read back: every restart opens each condition under way again.',
  },
  {
    id: 'BSRC-lxxxvi. ★★ the episodes commit apart from the two counters',
    file: REC, tests: [T_REC],
    find: "        db.prepare('DELETE FROM battery_sources_episodes').run();",
    to: "        db.prepare('COMMIT').run(); db.prepare('BEGIN').run(); /* MUTANT */ db.prepare('DELETE FROM battery_sources_episodes').run();",
    why: 'A failed write of the episodes would leave the counters advanced: a restart then reads episodes that do not match them.',
  },
  {
    id: 'BSRC-lxxxvii. ★★★ an episode read back logs its open line again',
    file: BS, tests: [T_UNIT, T_REC],
    find: "label: '', sinceMs: r.sinceMs, rollups: r.rollups, wh: nn(r.wh), logged: r.logged });",
    to: "label: '', sinceMs: r.sinceMs, rollups: r.rollups, wh: nn(r.wh), logged: false }); /* MUTANT */",
    why: 'Each restart logs a second open line for a condition whose first was logged before it.',
  },
  {
    id: 'BSRC-lxxxviii. ★★★ an episode read back counts from the restart',
    file: BS, tests: [T_UNIT, T_REC],
    find: "label: '', sinceMs: r.sinceMs, rollups: r.rollups, wh: nn(r.wh), logged: r.logged });",
    to: "label: '', sinceMs: r.sinceMs, rollups: 0, wh: 0, logged: r.logged }); /* MUTANT */",
    why: 'The end line would total only the rollups and energy since the last restart.',
  },
  {
    id: 'BSRC-lxxxix. ★★ an episode read back starts at the restart',
    file: BS, tests: [T_UNIT, T_REC],
    find: "label: '', sinceMs: r.sinceMs, rollups: r.rollups, wh: nn(r.wh), logged: r.logged });",
    to: "label: '', sinceMs: Date.now(), rollups: r.rollups, wh: nn(r.wh), logged: r.logged }); /* MUTANT */",
    why: 'The episode\'s start (the debug endpoint\'s sinceMs) would be the restart, not when the condition began.',
  },
  {
    id: 'BSRC-xc. ★★ an episode read back is never labelled',
    file: REC, tests: [T_REC],
    find: '    sourcesEpisodes.relabel((kind, key) => {',
    to: '    if (false) sourcesEpisodes.relabel((kind, key) => { /* MUTANT */',
    why: 'An end line from a rollup that does not see the slot (a sweep) would name no slot: "battery sources:  — …".',
  },
  {
    id: 'BSRC-xci. ★★★ a Core\'s episode read back is not moved to the Core listed at its slot',
    file: REC, tests: [T_REC],
    find: "        if (l) sourcesEpisodes.rekey('no-out', `${l.panel.sn}#${l.src.slot}`, w.sn);",
    to: '        /* MUTANT */',
    why: 'The Core\'s next rollup with PV and no output reading opens a second episode beside the one read back: a second open line.',
  },
  {
    id: 'BSRC-xcii. ★★★ a Core listed at no slot keeps its episode under its serial',
    file: BS, tests: [T_UNIT, T_REC],
    find: "  if (CORE_EPISODE_KINDS.has(kind) && !key.includes('#')) return coreSlot(key);",
    to: "  if (CORE_EPISODE_KINDS.has(kind) && !key.includes('#')) return coreSlot(key) ?? { panelSn: key, slot: 0 }; /* MUTANT */",
    why: 'A Core\'s serial would be written to battery_sources_episodes, which keeps panel serials and slots only.',
  },
  {
    id: 'BSRC-xciii. ★★ two episodes at one place are both written',
    file: BS, tests: [T_UNIT],
    find: "        const id = `${e.kind}|${at.panelSn}|${at.slot}`;",
    to: "        const id = k; /* MUTANT */",
    why: 'A restored Core episode not yet moved to its Core, beside one the Core opened since, would write its slot twice: the table\'s key refuses it and every later write fails.',
  },
  {
    id: 'BSRC-xciv. ★★★ a second rollup at the instant a write committed evaluates its empty windows',
    file: REC, tests: [T_REC],
    find: '    if (readLifetime(BATTERY_FROM_GRID_KEY).ts === now) return;',
    to: '    /* MUTANT */',
    why: 'A rollup at the instant of the last write (a test clock\'s stop) sees no dark slot and closes every dark slot\'s episode with an end line, though the condition goes on.',
  },
  // ── review vp1: where a held rollup moves the reporting watermark (skipTo, rv4 P1) ────────────────────────────────────
  {
    id: 'BSRC-xcv. ★★ the watermark is moved on only where Grid Import (Home) holds, not where the energy bridge does',
    file: REC, tests: [T_REC, T_WATERMARK],
    find: 'const skipTo = !reportingBooks && reportingRow.ts > 0',
    to: 'const skipTo = !ghAdvanced && reportingRow.ts > 0 /* MUTANT */',
    why: 'After a failed write, a rollup the bridge holds while Grid Import (Home) advances leaves the reporting watermark behind the failed write: the next booking books that write\'s window too, which no path books.',
  },
  {
    id: 'BSRC-xcvi. ★★★ a held rollup after the rows fell behind moves the reporting watermark to now',
    file: REC, tests: [T_REC, T_WATERMARK],
    find: 'skipTo != null ? { wh: reportingRow.wh, ts: skipTo } : null;',
    to: 'skipTo != null ? { wh: reportingRow.wh, ts: now } : null; /* MUTANT */',
    why: 'The span from where the next window would have started to the held rollup is then booked by neither path: from Grid loses it.',
  },
  // ── v1.216.3 (review rv5-outlets): the outlets' take-off is capped by the Core's own AC input, step by step ─────────────
  {
    id: 'BSRC-xcvii. ★★★ the outlets\' load is taken off whatever the Core\'s own AC input was (rv5-outlets-1)',
    file: BS, tests: [T_UNIT, T_REC],
    find: '    wh += ((inW == null ? uncovered : Math.min(uncovered, Math.max(0, inW))) * (b - a)) / 3_600_000;',
    to: '    wh += (uncovered * (b - a)) / 3_600_000; /* MUTANT */',
    why: 'Outlet load the Core\'s battery fed while its slot was idle or exporting would be taken off a grid charge in the same window: from Grid would read below what the packs took from the grid.',
  },
  {
    id: 'BSRC-xcviii. ★★★ the recorder passes no ac_in series to the outlets\' take-off (rv5-outlets-1)',
    file: REC, tests: [T_REC],
    find: '          const o = outletsUncovered(own.pv, own.acOut, own.totalOut, own.acIn, a, b);',
    to: '          const o = outletsUncovered(own.pv, own.acOut, own.totalOut, [], a, b); /* MUTANT */',
    why: 'The cap would never apply on a real install: battery-fed outlet load would again be taken off a grid charge in the same window.',
  },
  {
    id: 'BSRC-xcix. ★★ an ac_in with no reading caps the outlets\' take-off at 0 (rv5-outlets-1)',
    file: BS, tests: [T_UNIT],
    find: '    wh += ((inW == null ? uncovered : Math.min(uncovered, Math.max(0, inW))) * (b - a)) / 3_600_000;',
    to: '    wh += ((inW == null ? 0 : Math.min(uncovered, Math.max(0, inW))) * (b - a)) / 3_600_000; /* MUTANT */',
    why: 'A Core reporting with no ac_in row would have nothing taken off for its outlets: their pass-through would be booked as grid.',
  },
  {
    id: 'BSRC-c. ★★ the outlets\' take-off is not clipped to the intake over the spans with a total_out reading (rv5-outlets-2)',
    file: REC, tests: [T_REC],
    find: '          const outlets = Math.min(o.wh, known);',
    to: '          const outlets = o.wh; /* MUTANT */',
    why: 'Outlet load carried by AC the Core took at its own input while its slot was idle would be taken off the slot\'s intake over a span with no reading of the Core\'s own (a Core back inside the window).',
  },
  // ── v1.216.3 (review rv5 the cap): held grid behind a failed write, a total never written, a failure that ends the transaction ──
  // BSRC-ci and BSRC-ciii are retired in v1.216.4 (review rv6): the held-alone check and the booking window's start they
  // mutated are removed. BSRC-cii, which added the verifier's step 3, is inverted: the step is the code now.
  {
    id: 'BSRC-cii. ★★★ with the rows behind the rest is held to the import since the base, not the import counted at the booking rollup (v1.216.3; rv6-step3-two-failures)',
    file: REC, tests: [T_REC],
    find: '    const capFrom = fromBase ? capBase!.wh : x.ghCumBefore;',
    to: '    const capFrom = capValid ? capBase!.wh : x.ghCumBefore; /* MUTANT */',
    why: 'The import since the base takes in a failed write\'s window that no slot booked: after two failed writes the merged fresh integral binds, and a lagging dark window books above what Grid Import (Home) counted for it (1,050 Wh against 1,016.7).',
  },
  {
    id: 'BSRC-civ. ★★ a per-panel total never written leaves the cap to the main\'s fresh integral (rv5-cap-1; v1.216.2)',
    file: REC, tests: [T_REC],
    find: '      const importWh = Math.max(0, (ghCum.get(sn) ?? 0) - (capFrom.get(sn) ?? 0));',
    to: '      const importWh = ghCum.has(sn) ? Math.max(0, (ghCum.get(sn) ?? 0) - (capFrom.get(sn) ?? 0)) : Infinity; /* MUTANT */',
    why: 'When every write of the total failed, the cap would be the fresh integral over a lagging window, above what Grid Import (Home) booked: a higher cap where the log line says lower.',
  },
  {
    id: 'BSRC-cv. ★★ a failure that ended the transaction is hidden behind its lost savepoint (rv5-cap-2)',
    file: REC, tests: [T_REC],
    find: "        if (!undoSavepoint('battery_sources_cum')) throw e;",
    to: "        db.prepare('ROLLBACK TO battery_sources_cum').run(); db.prepare('RELEASE battery_sources_cum').run(); /* MUTANT */",
    why: 'The rollup would fail with \'no such savepoint\', the error that ended the transaction never logged.',
  },
  {
    id: 'BSRC-cvi. ★★ a failure that ended the transaction is said once and the rollup goes on (rv5-cap-2)',
    file: REC, tests: [T_REC],
    find: '    } catch {\n      return false;\n    }\n  };',
    to: '    } catch {\n      return true; /* MUTANT */\n    }\n  };',
    why: 'The rollup would go on to a COMMIT with no transaction and fail on that, the error that ended the transaction only in the per-panel total\'s line.',
  },
  // ── v1.216.3 (review rv5 the log episodes) ─────────────────────────────────────────────────────────────────────────
  {
    id: 'BSRC-cvii. ★★★ the episodes are read back whatever Grid Import (Home)\'s ts (rv5-ep-1)',
    file: REC, tests: [T_REC],
    find: "WHERE written_ts = ? AND written_ts > 0 AND gh_ts = ? AND gh_ts > 0').all(at, ghAt)",
    to: "WHERE written_ts = ? AND written_ts > 0 AND ? IS NOT NULL').all(at, ghAt) /* MUTANT */",
    why: 'After a release without the two counters ran (it moves Grid Import (Home) only), a condition still under way would keep its start from before, its open line never logged again.',
  },
  {
    id: 'BSRC-cviii. ★★ gh_ts is the write\'s instant, not Grid Import (Home)\'s ts (rv5-ep-1)',
    file: REC, tests: [T_REC],
    find: '          for (const r of sourcesEpisodes.rows(coreSlot, listed)) episodesInsertStmt.run(r.kind, r.panelSn, r.slot, r.sinceMs, r.rollups, r.wh, r.logged ? 1 : 0, now, ghTs);',
    to: '          for (const r of sourcesEpisodes.rows(coreSlot, listed)) episodesInsertStmt.run(r.kind, r.panelSn, r.slot, r.sinceMs, r.rollups, r.wh, r.logged ? 1 : 0, now, now); /* MUTANT */',
    why: 'A stop at a rollup where Grid Import (Home) held (a panel stall) would keep episodes no start reads back: each condition logged again.',
  },
  {
    id: 'BSRC-cix. ★★★ a v1.216.2 table gets no gh_ts (rv5-ep-1)',
    file: REC, tests: [T_REC],
    find: "  if (!(db.prepare('PRAGMA table_info(battery_sources_episodes)').all() as Array<{ name: string }>).some((c) => c.name === 'gh_ts')) {",
    to: "  if (false) { /* MUTANT */",
    why: 'The recorder would not start over a v1.216.2 database: the INSERT naming gh_ts fails to prepare.',
  },
  {
    id: 'BSRC-cx. ★★ the column is added whether or not it is there (rv5-ep-1)',
    file: REC, tests: [T_REC],
    find: "  if (!(db.prepare('PRAGMA table_info(battery_sources_episodes)').all() as Array<{ name: string }>).some((c) => c.name === 'gh_ts')) {",
    to: "  if (true) { /* MUTANT */",
    why: 'Every start over a table that has it would fail: duplicate column name.',
  },
  {
    id: 'BSRC-cxi. ★★ a rollup\'s episode lines are logged whether or not its write committed (rv5-ep-2)',
    file: REC, tests: [T_REC],
    find: '      sourcesEpisodes.release(sourcesCommitted);',
    to: '      sourcesEpisodes.release(true); /* MUTANT */',
    why: 'A failed write would log an end line the table never saw: after a crash the episode is read back and its end logged a second time, or, without one, an episode that is still open in the table is closed in memory.',
  },
  {
    id: 'BSRC-cxii. ★★★ a fault confined to the episodes stops both counters (rv5-ep-3)',
    file: REC, tests: [T_REC],
    find: "          if (!undoSavepoint('battery_sources_episodes')) throw e;",
    to: "          throw e; /* MUTANT */",
    why: 'Every window while the log\'s own table refuses writes would be booked by neither counter, for good (0 Wh against 6 kWh over the hour).',
  },
  {
    id: 'BSRC-cxiii. ★ a fault of the episodes\' write is logged every rollup (rv5-ep-3)',
    file: REC, tests: [T_REC],
    find: "          if (msg !== lastEpisodesError) log(`battery sources: the log episodes could not be written",
    to: "          log(`battery sources: the log episodes could not be written",
    why: 'A lasting fault would log the same line every 5 minutes.',
  },
  {
    id: 'BSRC-cxiv. ★★★ a rollup behind the last write is skipped (v1.216.3, rv5-ep-4; inverted in v1.216.4, rv6-ep4-guard-window)',
    file: REC, tests: [T_REC],
    find: '    if (readLifetime(BATTERY_FROM_GRID_KEY).ts === now) return;',
    to: '    if (readLifetime(BATTERY_FROM_GRID_KEY).ts >= now) return; /* MUTANT */',
    why: 'Right after a rollup at which the energy bridge held, a rollup with the clock behind the last write books the bridge\'s window into Battery Energy In and nothing into either counter: 400 Wh lost for good.',
  },
  {
    id: 'BSRC-cxv. ★★ the episodes are kept for places no longer listed (rv5-ep-5)',
    file: REC, tests: [T_REC],
    find: 'sourcesEpisodes.rows(coreSlot, listed)',
    to: 'sourcesEpisodes.rows(coreSlot) /* MUTANT */',
    why: 'A removed panel\'s episode, which no rollup can close, would be read back at every start, for ever.',
  },
  {
    id: 'BSRC-cxvi. ★★ the rollup\'s lines are not held (rv5-ep-2)',
    file: BS, tests: [T_UNIT, T_REC],
    find: '      held = { lines: [], was: new Map([...open].map(([k, e]) => [k, { ...e }])) };',
    to: '      held = null; /* MUTANT */',
    why: 'A failed write would log its lines and move the episodes on past what the table keeps.',
  },
  {
    id: 'BSRC-cxvii. ★★ a rollup that did not commit leaves the episodes moved on (rv5-ep-2)',
    file: BS, tests: [T_UNIT, T_REC],
    find: '        open.clear();\n        for (const [k, e] of h.was) open.set(k, e);',
    to: '        /* MUTANT */',
    why: 'An episode closed or opened by a failed write would differ from the table: the next committed rollup logs nothing for a change it did not see, and a crash logs it again.',
  },
  {
    id: 'BSRC-cxviii. ★ a Core\'s episode is kept at a slot that lists no Core (rv5-ep-5)',
    file: BS, tests: [T_UNIT, T_REC],
    find: '(CORE_EPISODE_KINDS.has(e.kind) && !listed.coreSlots.has(`${at.panelSn}#${at.slot}`))',
    to: '(false) /* MUTANT */',
    why: 'An episode read back under a slot whose Core is gone would never close, and would be kept for ever.',
  },
  {
    id: 'BSRC-cxix. ★ a panel not listed keeps its episodes (rv5-ep-5)',
    file: BS, tests: [T_UNIT, T_REC],
    find: '(!listed.panels.has(at.panelSn) || ',
    to: '(false || /* MUTANT */ ',
    why: 'A removed panel\'s episode would be kept for ever.',
  },
  // ── v1.216.4 (review rv6): the cap errs in one direction ────────────────────────────────────────────────────────────
  {
    id: 'BSRC-cxx. ★★★ with the rows behind, a held window from before Grid Import (Home)\'s watermark is booked with the rest (rv6-heldalone-fresh)',
    file: REC, tests: [T_REC],
    find: '        if (!fromBase && h.sinceMs < x.ghBefore.ts) {',
    to: '        if (false) { /* MUTANT */',
    why: 'The import counted for it lies in a window whose write failed: it would take the booking rollup\'s import, and what the log calls a drop would not be one.',
  },
  {
    id: 'BSRC-cxxi. ★★ a held window from before Grid Import (Home)\'s watermark is dropped while the rows are level (rv6)',
    file: REC, tests: [T_REC],
    find: '        if (!fromBase && h.sinceMs < x.ghBefore.ts) {',
    to: '        if (h.sinceMs < x.ghBefore.ts) { /* MUTANT */',
    why: 'After a skip re-bases the cap, the held windows kept under the new watermark would be dropped, a further under-count the base does not call for.',
  },
  {
    id: 'BSRC-cxxii. ★★ the dropped grid is not said (rv6)',
    file: REC, tests: [T_REC],
    find: '      if (droppedWh > 0) log(`battery sources: the dark slots\' grid held from before',
    to: '      if (false /* MUTANT */) log(`battery sources: the dark slots\' grid held from before',
    why: 'Grid the counters never book would vanish without a line: the log would not explain why from Grid reads below Battery Energy In.',
  },
  {
    id: 'BSRC-cxxiii. ★★★ with the rows behind, the cap counts from Grid Import (Home)\'s total after this rollup (rv6)',
    file: REC, tests: [T_REC],
    find: '    const capFrom = fromBase ? capBase!.wh : x.ghCumBefore;',
    to: '    const capFrom = fromBase ? capBase!.wh : ghCum; /* MUTANT */',
    why: 'The cap would be 0 at every booking rollup with the rows behind: the slots\' grid there cut whole.',
  },
  {
    id: 'BSRC-cxxiv. ★★★ with no valid base and the rows level, the cap counts from nothing: the main\'s merged integral binds (v1.216.3; rv6)',
    file: REC, tests: [T_REC],
    find: '    const capFrom = fromBase ? capBase!.wh : x.ghCumBefore;',
    to: '    const capFrom = fromBase ? capBase!.wh : rowsBehind ? x.ghCumBefore : new Map<string, number>(); /* MUTANT */',
    why: 'After an older release moved the watermark, a lagging reporting window would be held only to the main\'s fresh integral over it, which books above what Grid Import (Home) counted (1,050 Wh against 1,016.7).',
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
