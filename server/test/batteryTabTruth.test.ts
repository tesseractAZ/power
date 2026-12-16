/**
 * v1.216.7 — the Battery tab, in both states: the Cores reporting their own telemetry, and every Core cloud-offline
 * while the panel still reads the wired Cores' slots (SoC, watts, EMS battery temperature).
 *
 * Live 2026-12-15 (all five Cores cloud-offline ~62 d; Cores 1, 2, 5 wired to slots 1-3):
 *  - CAPACITY "92.2 kWh" was the panel's NAMEPLATE aggregate, unlabelled, beside the add-on's own 84.7 kWh pool (F1);
 *  - ROUND-TRIP EFF. "gathering data — needs charge/discharge cycles" over a pool that had cycled (F3);
 *  - the EMS battery temps were dimmed and chipped STALE on the Core's cloud flag, over a fresh panel reading (F4);
 *  - the pack matrix drew the three wired Cores "offline" with red dots, like the unwired and bench Cores (F5);
 *  - CELLS BALANCING "0" with no pack reporting (F6);
 *  - FLEET CAPACITY "capacity not reported" and "Gathering per-pack State-of-Health history." with nothing gathering (F7, F15);
 *  - the diagnostics takeaway "quiet on a healthy fleet" over diagnostics never evaluated.
 * Pure modules run here; the components' wiring is checked from their source. Serials are synthetic.
 *
 * Final review (v1.216.7): a cloud-offline Core whose kept projection still fills its pack cells is not titled "no
 * pack telemetry of its own" above them: the title says the dimmed cells are its latest pack telemetry.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  balancingTile, capacityTile, coreColumnView, diagnosticsTakeaway, emsTileView, homeCoresReporting, listedPackCount, packCellsShown,
  packTileCaption, packTileReason, panelReadingFresh, NAMEPLATE_CAPACITY_TITLE, PACK_CAPACITY_TITLE, DIAGNOSTICS_TAKEAWAY, DIAGNOSTICS_TAKEAWAY_RECORDED,
} from '../../web/src/pages/batteryPanelModel.js';
import * as notEvaluatedModule from '../../web/src/notEvaluated.js';
import {
  emptyTakeaway, fleetCapacityEmptyCaption, noCoreReporting, noPacksText, projectionTilesCaption, rteCaption,
} from '../../web/src/cards/degradationText.js';
import { connectedSourceListings } from '../../web/src/shp2Membership.js';
import type { DeviceSnapshot } from '../../web/src/types.js';

const NOT_EVAL = 'not evaluated · Cores not reporting';
const panelSrc = readFileSync(new URL('../../web/src/pages/ThermalPanel.tsx', import.meta.url), 'utf8');
const degSrc = readFileSync(new URL('../../web/src/cards/DegradationCard.tsx', import.meta.url), 'utf8');

/* ── F1 — the capacity tile names its basis ──────────────────────────────────────────── */

test('★★★ F1 the panel aggregate is labelled NAMEPLATE, with the measured basis named in the tooltip', () => {
  const t = capacityTile(92_160, 0, 0);
  assert.equal(t.label, 'Nameplate capacity');
  assert.equal(t.value, '92.2 kWh');
  assert.equal(t.nameplate, true);
  assert.equal(t.title, NAMEPLATE_CAPACITY_TITLE);
  assert.match(t.title!, /nameplate total of the Cores wired to it/);
  // The runway's basis can be nameplate (no measured pack capacity known yet: runwayText.ts), so the measured basis is
  // hedged as the panel card's pool rows hedge it (shp2PoolText.ts), and the runway card is named as the one that says.
  assert.match(t.title!, /Off-grid runway card\) use the packs' measured full-charge capacity where one is known, at or below nameplate; that card names its basis\.$/);
  assert.doesNotMatch(t.title!, /measured full-charge capacity, which reads/, 'no unconditional measured-capacity claim');
  // Cores reporting: the same panel figure, the same label — the packs do not change what the panel reports.
  assert.equal(capacityTile(92_160, 87.5, 15).label, 'Nameplate capacity');
  assert.equal(capacityTile(92_160, 87.5, 15).value, '92.2 kWh');
});

test('★★ F1 without a panel aggregate: the reporting packs\' own capacity, and with none of either, not evaluated (never "0.0 kWh")', () => {
  assert.deepEqual(capacityTile(null, 87.54, 15), { label: 'Capacity', value: '87.5 kWh', title: PACK_CAPACITY_TITLE, nameplate: false });
  assert.deepEqual(capacityTile(undefined, 0, 0), { label: 'Capacity', value: '—', nameplate: false });
  assert.match(panelSrc, /const cap = capacityTile\(shp2\?\.projection\.backupFullCapWh, perPackCapKwh, capPairs\);/);
  assert.match(panelSrc, /label=\{cap\.label\}\n\s+value=\{cap\.value\}\n\s+title=\{cap\.title\}/);
  assert.doesNotMatch(panelSrc, /value=\{`\$\{poolCapKwh\.toFixed\(1\)\} kWh`\}/);
});

/* ── F6 and the pack-derived tiles ──────────────────────────────────────────────────── */

test('★★★ F6 CELLS BALANCING with no pack reporting is not evaluated — "—", never a counted 0', () => {
  assert.deepEqual(balancingTile(0, packTileReason(0, 0)), { value: '—', accent: 'text-muted', sub: NOT_EVAL });
  assert.deepEqual(balancingTile(0, packTileReason(0, 2)), { value: '—', accent: 'text-muted', sub: 'not evaluated · no data yet' });
  // Packs reporting: the count, as before — a real 0 is a reading.
  assert.deepEqual(balancingTile(0, packTileReason(15, 3)), { value: '0', accent: 'text-muted' });
  assert.deepEqual(balancingTile(4, packTileReason(15, 3)), { value: '4', accent: 'text-accent' });
  assert.match(panelSrc, /<Tile label="Cells balancing" value=\{bal\.value\} accent=\{bal\.accent\} sub=\{bal\.sub\} \/>/);
  assert.doesNotMatch(panelSrc, /value=\{String\(balancing\)\}/);
});

test('★ the pack-derived tiles carry the reason only with no pack reporting', () => {
  assert.equal(packTileReason(0, 0), 'cores');
  assert.equal(packTileReason(0, 3), 'no-data');
  assert.equal(packTileReason(5, 0), null);
  assert.equal(packTileCaption('cores'), NOT_EVAL);
  assert.equal(packTileCaption(null), undefined);
  assert.match(panelSrc, /sub=\{hottest\?\.tag \?\? packTileCaption\(packReason\)\}/);
  assert.match(panelSrc, /sub=\{worstSpread\?\.tag \?\? packTileCaption\(packReason\)\}/);
});

test('★★ homeCoresReporting: home Cores online with a projection; a dark wired Core is home and not reporting', () => {
  const dpus = [
    { sn: 'TESTSN0000000001', online: false },
    { sn: 'TESTSN0000000002', online: true, projection: { kind: 'dpu' } },
    { sn: 'TESTSN0000000003', online: true }, // listed online, no projection yet
    { sn: 'TESTSN0000000004', online: true, projection: { kind: 'dpu' } }, // bench, not home
  ];
  const home = new Set(['TESTSN0000000001', 'TESTSN0000000002', 'TESTSN0000000003']);
  assert.deepEqual(homeCoresReporting(dpus, (sn) => home.has(sn)), { connected: 3, reporting: 1 });
  assert.deepEqual(homeCoresReporting(dpus.slice(0, 1), () => true), { connected: 1, reporting: 0 });
});

/* ── F4 — stale on the PANEL's reading ──────────────────────────────────────────────── */

test('★★★ F4 a fresh panel reading of a cloud-offline Core is not "stale": no dim, no chip, a muted note says the Core is offline', () => {
  const v = emsTileView(true, true);
  assert.equal(v.dim, false);
  assert.equal(v.chip, null);
  assert.equal(v.note, 'Core offline in cloud · panel reading');
  assert.match(v.noteTitle!, /^The Core is offline in the EcoFlow cloud and sends no telemetry of its own\. This temperature is the panel's own reading of its slot/);
  // Cores reporting, panel fresh: a plain tile, as before.
  assert.deepEqual(emsTileView(true, false), { dim: false, chip: null, note: null });
  assert.deepEqual(emsTileView(true, undefined), { dim: false, chip: null, note: null });
});

test('★★★ F4 a panel whose own reading is not fresh: dimmed and chipped stale, whatever the Core', () => {
  const v = emsTileView(false, false);
  assert.equal(v.dim, true);
  assert.equal(v.chip, 'stale');
  assert.equal(v.chipTitle, "The panel's own reading is not fresh: this is its last reading.");
  assert.equal(emsTileView(false, true).chip, 'stale');
  assert.equal(emsTileView(false, true).note, 'Core offline in cloud · panel reading');
  assert.match(panelSrc, /const ems = emsTileView\(shp2Fresh, s\.dpuStale\);/);
  assert.match(panelSrc, /const shp2Fresh = panelReadingFresh\(shp2\);/);
  assert.doesNotMatch(panelSrc, /s\.dpuStale \? 'opacity-60'/, 'the dim no longer keys on the Core\'s cloud flag');
  assert.doesNotMatch(panelSrc, /\{s\.dpuStale && \(/);
});

test('★★ panelReadingFresh: the server\'s verdict (readbackFresh) first; an older payload, online and not shadowed', () => {
  assert.equal(panelReadingFresh({ online: true, readbackFresh: true, contentStaleSinceMs: null }), true);
  assert.equal(panelReadingFresh({ online: true, readbackFresh: false, contentStaleSinceMs: null }), false);
  assert.equal(panelReadingFresh({ online: true, contentStaleSinceMs: null }), true);
  assert.equal(panelReadingFresh({ online: true, contentStaleSinceMs: 1 }), false);
  assert.equal(panelReadingFresh({ online: false, contentStaleSinceMs: null }), false);
  assert.equal(panelReadingFresh(undefined), false);
});

/* ── F5 — the matrix header tells a wired, panel-read Core from an unwired one ──────── */

/** A Core as ThermalPanel holds it: a projection with `n` packs (absent while it never reported this session). */
const core = (sn: string, online: boolean, n: number | null) => ({
  sn, online, ...(n == null ? {} : { projection: { kind: 'dpu' as const, packs: Array.from({ length: n }, (_, i) => ({ num: i + 1 })) } }),
});

test('★★★ F5 a cloud-offline Core a panel lists: "via SHP2 · slot n" with the slot SoC, not a red "offline"', () => {
  // No pack cell drawn under it (no projection since the add-on started): it has no pack telemetry of its own here.
  const v = coreColumnView(false, { slot: 1, socPct: 80.4, panelFresh: true, panelLabel: 'SHP2' }, false);
  assert.equal(v.dot, 'panel');
  assert.deepEqual(v.lines, ['cloud offline', 'via SHP2 · slot 1 · 80%']);
  assert.equal(v.dim, false);
  assert.equal(v.title, 'Offline in the EcoFlow cloud: no pack telemetry of its own. The panel lists it in slot 1 and reads its state of charge, 80%.');
  // A panel reading that is not fresh: the slot, no SoC, and why.
  const s = coreColumnView(false, { slot: 3, socPct: 81, panelFresh: false, panelLabel: 'SHP2' }, false);
  assert.deepEqual(s.lines, ['cloud offline', 'via SHP2 · slot 3']);
  assert.equal(s.title, "Offline in the EcoFlow cloud: no pack telemetry of its own. The panel lists it in slot 3; the panel's own reading is not fresh.");
});

test('★★★ F5 a cloud-offline Core whose kept projection still fills its pack cells: the title names them its latest pack telemetry, not "none"', () => {
  // It reported since the add-on started, then the cloud listed it offline: the projection is kept, so the matrix
  // draws its packs, dimmed. The title said "no pack telemetry of its own" above them.
  const CELLS = 'the dimmed pack cells show the latest pack telemetry received from it';
  const fresh = coreColumnView(false, { slot: 1, socPct: 80.4, panelFresh: true, panelLabel: 'SHP2' }, true);
  assert.equal(fresh.title, `Offline in the EcoFlow cloud: ${CELLS}. The panel lists it in slot 1 and reads its state of charge, 80%.`);
  assert.deepEqual([fresh.dot, fresh.lines, fresh.dim], ['panel', ['cloud offline', 'via SHP2 · slot 1 · 80%'], false], 'only the title changes');
  const stale = coreColumnView(false, { slot: 3, socPct: 81, panelFresh: false, panelLabel: 'SHP2' }, true);
  assert.equal(stale.title, `Offline in the EcoFlow cloud: ${CELLS}. The panel lists it in slot 3; the panel's own reading is not fresh.`);
  for (const t of [fresh.title, stale.title]) assert.doesNotMatch(t!, /no pack telemetry of its own/);
  // No panel lists it: the same words about its cells.
  assert.deepEqual(coreColumnView(false, null, true), {
    dot: 'offline', lines: ['offline'], title: `Offline in the EcoFlow cloud, and no panel lists it in a connected slot; ${CELLS}.`, dim: true,
  });
  // Reporting its own telemetry: drawn as before, cells or not.
  assert.deepEqual(coreColumnView(true, { slot: 1, socPct: 80, panelFresh: true, panelLabel: 'SHP2' }, true), { dot: 'ok', lines: [], dim: false });
  // The cells under a Core not online are the ones dimmed (the word the title uses).
  assert.match(panelSrc, /d\.online \? '' : 'opacity-50'/);
});

test('★★ F5 packCellsShown: the matrix draws a cell for pack positions 1..maxPacks of the Core\'s projection', () => {
  const kept = core('COREXXX00XXX0001', false, 5); // a projection kept through a cloud-offline flip
  const never = core('COREXXX00XXX0002', false, null); // no projection since the add-on started
  assert.equal(packCellsShown(kept.projection?.packs, 5), true);
  assert.equal(packCellsShown(never.projection?.packs, 5), false);
  assert.equal(packCellsShown([], 5), false);
  assert.equal(packCellsShown(null, 5), false);
  assert.equal(packCellsShown([{ num: 6 }], 5), false, 'a pack past the matrix\'s rows draws no cell');
  assert.equal(packCellsShown([{ num: 6 }, { num: 5 }], 5), true);
  // Reporting or dark, the header reads the same projection the cells do.
  assert.equal(packCellsShown(core('COREXXX00XXX0003', true, 4).projection?.packs, 5), true);
});

test('★★★ F5 a Core no panel lists stays "offline" (red, dimmed); a Core reporting its own telemetry is drawn as before', () => {
  assert.deepEqual(coreColumnView(false, null, false), {
    dot: 'offline', lines: ['offline'], title: 'Offline in the EcoFlow cloud, and no panel lists it in a connected slot.', dim: true,
  });
  assert.deepEqual(coreColumnView(true, { slot: 1, socPct: 80, panelFresh: true, panelLabel: 'SHP2' }, false), { dot: 'ok', lines: [], dim: false });
  assert.deepEqual(coreColumnView(true, null, true), { dot: 'ok', lines: [], dim: false });
  assert.match(panelSrc, /const col = coreColumnView\(d\.online, slotOf\.get\(d\.sn\) \?\? null, packCellsShown\(d\.projection\?\.packs, maxPacks\)\);/);
  assert.match(panelSrc, /const maxPacks = 5;/);
  assert.match(panelSrc, /\{Array\.from\(\{ length: maxPacks \}, \(_, i\) => \{/, 'the rows the cells are drawn in');
  assert.match(panelSrc, /for \(const \{ panel, src \} of connectedSourceListings\(devices\)\) \{/);
  // The header's slot SoC is shown only from a fresh reading of the panel that lists it (panelReadingFresh above).
  assert.match(panelSrc, /slot: src\.slot, socPct: src\.batteryPercentage, panelFresh: panelReadingFresh\(panel\),/);
});

test('★★ F5 the listing the header reads: every connected slot of the house panel, by serial', () => {
  const src = (slot: number, sn: string | null, isConnected: boolean, pct: number) => ({
    slot, sn, isConnected, batteryPercentage: pct, isAcOpen: true, fullCap: null, ratePower: null, emsBatTemp: 30, hwConnect: true, errorCodeNum: null,
  });
  const panel = {
    sn: 'TESTSN000000PNL1', deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: 1, readbackFresh: true,
    projection: { kind: 'shp2', sources: [src(1, 'TESTSN0000000001', true, 80), src(2, 'TESTSN0000000002', true, 77), src(3, null, false, 0)] },
  } as unknown as DeviceSnapshot;
  const listings = connectedSourceListings({ [panel.sn]: panel });
  assert.deepEqual(listings.map((l) => [l.src.sn, l.src.slot, l.src.batteryPercentage]), [['TESTSN0000000001', 1, 80], ['TESTSN0000000002', 2, 77]]);
});

/* ── F3, F7, F15 — the degradation card's empty states ──────────────────────────────── */

test('★★★ F3 ROUND-TRIP EFF.: an empty window with no Core reporting is not evaluated, not "gathering data"', () => {
  assert.equal(rteCaption({ daysWithData: 0, windowDays: 7 }, 0), NOT_EVAL);
  assert.equal(rteCaption(null, 0), NOT_EVAL);
  // Cores reporting and no cycles yet: the reason the card always gave, which is true there.
  assert.equal(rteCaption({ daysWithData: 0, windowDays: 7 }, 3), 'gathering data — needs charge/discharge cycles');
  assert.equal(rteCaption({ daysWithData: 0, windowDays: 7 }, undefined), 'gathering data — needs charge/discharge cycles');
  // A window with data keeps its caption whoever reports now: that 7-day figure was computed.
  assert.equal(rteCaption({ daysWithData: 5, windowDays: 7 }, 3), '5/7-day rolling · healthy ≈ 95–97%');
  assert.equal(rteCaption({ daysWithData: 2, windowDays: 7 }, 0), '2/7-day rolling · healthy ≈ 95–97%');
  assert.match(degSrc, /sub=\{rteCaption\(rte, reportingCores\)\}/);
});

test('★★★ F7 FLEET CAPACITY with no Core reporting: not evaluated; with Cores reporting, "capacity not reported" as before', () => {
  assert.equal(fleetCapacityEmptyCaption(0), NOT_EVAL);
  assert.equal(fleetCapacityEmptyCaption(3), 'capacity not reported');
  assert.equal(fleetCapacityEmptyCaption(null), 'capacity not reported');
  assert.match(degSrc, /: fleetCapacityEmptyCaption\(reportingCores\)/);
});

test('★★★ F15 the takeaway implies no accrual while no Core reports; the projection tiles say not evaluated', () => {
  assert.equal(emptyTakeaway(0, 0), 'End-of-life projection not evaluated · Cores not reporting.');
  assert.equal(emptyTakeaway(0, 3), 'Gathering per-pack State-of-Health history.');
  assert.equal(emptyTakeaway(0, undefined), 'Gathering per-pack State-of-Health history.');
  assert.equal(emptyTakeaway(4, 0), 'Gathering per-pack State-of-Health history.', 'a listed pack: the card\'s own words');
  assert.equal(projectionTilesCaption(0, 0), NOT_EVAL);
  assert.equal(projectionTilesCaption(0, 2), null);
  assert.equal(projectionTilesCaption(3, 0), null);
  assert.equal(noPacksText(0), 'No battery packs reporting: no Core reports its own telemetry.');
  assert.equal(noPacksText(2), 'No battery packs discovered.');
  assert.equal(noCoreReporting(0), true);
  assert.equal(noCoreReporting(null), false);
  assert.match(degSrc, /: emptyTakeaway\(deg\.packs\.length, reportingCores\);/);
  assert.match(degSrc, /value=\{projCaption != null \? NOT_EVALUATED_VALUE : `\$\{projecting\.length\} \/ \$\{deg\.packs\.length\}`\}/);
  assert.match(panelSrc, /<DegradationCard reportingCores=\{reportingCores\} \/>/);
});

/* ── item 7 — the diagnostics takeaway ──────────────────────────────────────────────── */

test('★★ the projection-and-diagnostics takeaway says not evaluated while no Core reports and no pack is listed; unchanged with Cores reporting', () => {
  assert.equal(diagnosticsTakeaway(0, 0), "End-of-life projection and model-driven diagnostics: not evaluated · Cores not reporting (each reads the Cores' own pack telemetry).");
  assert.equal(diagnosticsTakeaway(3, 15), 'End-of-life projection and model-driven diagnostics — quiet on a healthy fleet.');
  assert.equal(diagnosticsTakeaway(1, 0), DIAGNOSTICS_TAKEAWAY, 'a home Core reporting: the usual words, whatever is listed');
  assert.match(panelSrc, /takeaway=\{diagnosticsTakeaway\(reportingCores, listedPackCount\(dpus\)\)\}/);
});

test('★★★ no home Core reporting but packs listed (projections kept, or bench Cores reporting): the takeaway does not call the cards below not evaluated', () => {
  const HOME = new Set(['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0005']);
  const isHome = (sn: string) => HOME.has(sn);
  // Case 1 — a cloud blip lists the three wired Cores offline; their projections are kept (setDeviceList), so the
  // degradation card still shows their packs' recorded projections.
  const blip = [core('COREXXX00XXX0001', false, 5), core('COREXXX00XXX0002', false, 5), core('COREXXX00XXX0005', false, 5)];
  assert.equal(homeCoresReporting(blip, isHome).reporting, 0);
  assert.equal(listedPackCount(blip), 15, 'every listed pack counts, online or not');
  const t1 = diagnosticsTakeaway(homeCoresReporting(blip, isHome).reporting, listedPackCount(blip));
  assert.equal(t1, DIAGNOSTICS_TAKEAWAY_RECORDED);
  assert.equal(t1, "End-of-life projection and model-driven diagnostics — from the listed packs' recorded telemetry; no home Core reports its own telemetry now.");
  assert.doesNotMatch(t1, /not evaluated/);
  assert.doesNotMatch(t1, /quiet on a healthy fleet/, 'not the Cores-reporting words either');
  // Case 2 — the bench Cores 3 and 4 report, the wired Cores are dark with no projection this session.
  const bench = [
    core('COREXXX00XXX0001', false, null), core('COREXXX00XXX0002', false, null), core('COREXXX00XXX0005', false, null),
    core('COREXXX00XXX0003', true, 5), core('COREXXX00XXX0004', true, 4),
  ];
  assert.equal(homeCoresReporting(bench, isHome).reporting, 0);
  assert.equal(listedPackCount(bench), 9);
  assert.equal(diagnosticsTakeaway(0, listedPackCount(bench)), DIAGNOSTICS_TAKEAWAY_RECORDED);
  // Every Core dark with nothing projected (the live 12-15 state after a restart): not evaluated, as before.
  const dark = [core('COREXXX00XXX0001', false, null), core('COREXXX00XXX0002', false, null), core('COREXXX00XXX0005', false, null)];
  assert.equal(listedPackCount(dark), 0);
  assert.match(diagnosticsTakeaway(0, listedPackCount(dark)), /: not evaluated · Cores not reporting \(each reads the Cores' own pack telemetry\)\.$/);
  // A projection with no packs, or none at all, adds nothing.
  assert.equal(listedPackCount([{ projection: null }, { projection: { packs: [] } }, {}]), 0);
});

test('★ notEvaluated.ts exports the shared wording only (the unused evaluatedOrNull is gone)', () => {
  assert.ok(!('evaluatedOrNull' in notEvaluatedModule), 'the unused helper is gone');
});
