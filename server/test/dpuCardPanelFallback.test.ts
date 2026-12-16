/**
 * v1.216.7 — the Core card without direct telemetry, run against the pure wording it renders from
 * (web/src/cards/cardText.ts dpuLinkNote / packDetailMissing / slotFlowRow), plus the card's wiring.
 *
 * Live on 2026-12-15 every Core was cloud-offline. Cores 1, 2 and 5 sit in the panel's slots 1–3,
 * and the panel metered each slot (~383 / 365 / 389 W out), yet each Core card read "—" for every
 * power field and its header said "direct WiFi down · using SHP2 link" — a cause the add-on does not
 * know (its own offline alert says why is not known here). With direct telemetry the card must read
 * exactly as before.
 *
 * v1.216.7 (final review) — the panel's slot figures on that card (the slot row, the headline SoC, the two "via
 * SHP2" sparklines) only while the panel's own reading is fresh (panelReadingFresh, the Battery tab's rule): a
 * cloud-offline panel keeps its last projection and a replayed cloud body is still served, and the row printed
 * "Slot output · via SHP2 380 W" from that frozen figure as the power now.
 *
 * v1.216.7 (final review, round 2) — which panel's slot the card gets (cardText.coreSlotFallbacks): App took the LAST
 * panel listing a Core, so a Core listed by a fresh house panel and by a stale second panel read "—" while a fresh
 * reading was on hand; it now takes the listing the Battery tab reads (connectedSourceListings). And the header note
 * says "SHP2 reading not fresh" when the card holds every SHP2 figure back, not "using SHP2 link".
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  coreSlotFallbacks, dpuHeadlineSoc, dpuLinkNote, packDetailMissing, slotFlowRow, slotReadingFresh, slotSparkNote,
} from '../../web/src/cards/cardText.js';
import { panelReadingFresh } from '../../web/src/pages/batteryPanelModel.js';
import type { DeviceSnapshot } from '../../web/src/types.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

/** A slot as App.tsx hands it to the card; `panelFresh` the panel's own verdict (fresh unless said). */
const via = (liveWatts: number | null, slot = 1, panelFresh = true) => ({ liveWatts, source: { slot }, panelFresh });

/* ══ 1. the slot's metered power (F-8) ═══════════════════════════════════════ */

test('★★★ a Core with no direct projection shows its slot’s metered output, labelled as the panel’s', () => {
  const row = slotFlowRow(false, via(383.33, 1));
  assert.ok(row);
  assert.equal(row.label, 'Slot output · via SHP2');
  assert.equal(row.value, '383 W');
  assert.equal(
    row.title,
    "The panel's meter on SHP2 slot 1: the power between this Core and the panel, not the Core's own telemetry. " +
      'Output = the Core delivering into the panel; input = the panel charging the Core. ' +
      "The Core's own fields read — because no direct telemetry from it is on hand.",
  );
});

test('★★ a slot the panel is charging reads as input, as a positive figure', () => {
  const row = slotFlowRow(false, via(-7_200, 2));
  assert.equal(row?.label, 'Slot input · via SHP2');
  assert.equal(row?.value, '7.20 kW');
  assert.match(row!.title, /SHP2 slot 2/);
});

test('an idle slot reads 0 W output; a slot with no reading reads —', () => {
  assert.deepEqual([slotFlowRow(false, via(0))?.label, slotFlowRow(false, via(0))?.value], ['Slot output · via SHP2', '0 W']);
  assert.deepEqual([slotFlowRow(false, via(-0.3))?.label, slotFlowRow(false, via(-0.3))?.value], ['Slot output · via SHP2', '0 W']);
  assert.deepEqual([slotFlowRow(false, via(null))?.label, slotFlowRow(false, via(null))?.value], ['Slot power · via SHP2', '—']);
});

test('★★★ a Core WITH direct telemetry gets no extra row — the reporting path is unchanged', () => {
  assert.equal(slotFlowRow(true, via(383.33)), null);
  assert.equal(slotFlowRow(true, undefined), null);
});

test('a Core on no panel slot has no slot row', () => {
  assert.equal(slotFlowRow(false, undefined), null);
});

/* ══ 1b. only while the panel's own reading is fresh (final review F1) ═══════ */

const STALE_ROW_TITLE =
  "The panel's own reading of SHP2 slot 3 is not fresh, so its last figure is not shown as the power now. " +
  "The Core's own fields read — because no direct telemetry from it is on hand.";

test('★★★ Cores dark, panel NOT fresh: the slot row reads —, says why, and shows no frozen figure', () => {
  for (const w of [383.33, -7_200, 0, null]) {
    const row = slotFlowRow(false, via(w, 3, false));
    assert.deepEqual(row, { label: 'Slot power · via SHP2', value: '—', title: STALE_ROW_TITLE }, `liveWatts ${w}`);
  }
  // No verdict at all is not known fresh: the same.
  assert.deepEqual(slotFlowRow(false, { liveWatts: 383.33, source: { slot: 3 } }), { label: 'Slot power · via SHP2', value: '—', title: STALE_ROW_TITLE });
});

test('★★★ Cores dark, panel fresh: the slot row shows the metered figure (the fresh path is unchanged)', () => {
  assert.equal(slotFlowRow(false, via(383.33, 3, true))?.value, '383 W');
  assert.equal(slotFlowRow(false, via(383.33, 3, true))?.label, 'Slot output · via SHP2');
  assert.match(slotFlowRow(false, via(383.33, 3, true))!.title, /^The panel's meter on SHP2 slot 3: the power between this Core and the panel/);
});

test('★★★ Cores reporting: no slot row, whatever the panel\'s freshness', () => {
  assert.equal(slotFlowRow(true, via(383.33, 3, true)), null);
  assert.equal(slotFlowRow(true, via(383.33, 3, false)), null);
});

test('★★★ the headline SoC: the Core\'s own (one decimal) whatever the panel; else the panel\'s (whole %) only while fresh', () => {
  const slot = (pct: number | null, panelFresh: boolean | undefined) => ({ source: { slot: 2, batteryPercentage: pct }, panelFresh });
  // Cores reporting: the Core's own figure, fresh panel or not.
  assert.deepEqual(dpuHeadlineSoc(62.4, slot(80, true)), { soc: 62.4, digits: 1 });
  assert.deepEqual(dpuHeadlineSoc(62.4, slot(80, false)), { soc: 62.4, digits: 1 });
  assert.deepEqual(dpuHeadlineSoc(62.4, undefined), { soc: 62.4, digits: 1 });
  // Cores dark, panel fresh: the panel's reading of the slot.
  assert.deepEqual(dpuHeadlineSoc(undefined, slot(80, true)), { soc: 80, digits: 0 });
  assert.deepEqual(dpuHeadlineSoc(null, slot(null, true)), { soc: null, digits: 0 }, 'a slot with no reading');
  // Cores dark, panel NOT fresh: no figure, and a title that says why.
  const stale = {
    soc: null,
    digits: 0,
    title: "The panel's own reading of SHP2 slot 2 is not fresh, so its last state of charge is not shown as this Core's now.",
  };
  assert.deepEqual(dpuHeadlineSoc(undefined, slot(80, false)), stale);
  assert.deepEqual(dpuHeadlineSoc(null, slot(80, undefined)), stale, 'no verdict is not known fresh');
  // No panel slot and no direct SoC: nothing.
  assert.deepEqual(dpuHeadlineSoc(undefined, undefined), { soc: null, digits: 0 });
});

test('★★ the two "via SHP2" sparklines give way to a note only on the dark path with a panel reading that is not fresh', () => {
  const note = {
    text: 'panel reading not fresh',
    title: "The panel's own reading of this slot is not fresh, so its recorded history is not drawn as the last hour.",
  };
  assert.deepEqual(slotSparkNote(false, { panelFresh: false }), note);
  assert.deepEqual(slotSparkNote(false, {}), note, 'no verdict is not known fresh');
  assert.equal(slotSparkNote(false, { panelFresh: true }), null, 'Cores dark, panel fresh: the slot sparklines');
  assert.equal(slotSparkNote(true, { panelFresh: false }), null, 'Cores reporting: the Core\'s own sparklines');
  assert.equal(slotSparkNote(true, { panelFresh: true }), null);
  assert.equal(slotSparkNote(false, undefined), null, 'no panel slot: the card\'s own "no data"');
});

test('★★ the verdict is panelReadingFresh\'s, as the Battery tab reads it: offline, replayed, or the server\'s "not fresh"', () => {
  const panel = (o: { online: boolean; readbackFresh?: boolean; contentStaleSinceMs?: number | null }) => ({ sn: 'PANEXXX00XXX0001', ...o });
  const cases: Array<[Parameters<typeof panel>[0], boolean]> = [
    [{ online: true, readbackFresh: true, contentStaleSinceMs: null }, true],
    [{ online: true, readbackFresh: false, contentStaleSinceMs: null }, false], // quota outside the readback window
    [{ online: false, readbackFresh: false, contentStaleSinceMs: null }, false], // cloud-offline, projection kept
    [{ online: true, readbackFresh: false, contentStaleSinceMs: 1_765_000_000_000 }, false], // replayed body
    [{ online: true, contentStaleSinceMs: null }, true], // an older server: no verdict, online and not replaying
    [{ online: true, contentStaleSinceMs: 1_765_000_000_000 }, false],
  ];
  for (const [p, fresh] of cases) {
    const v = { liveWatts: 383.33, source: { slot: 1, batteryPercentage: 81 }, panelFresh: panelReadingFresh(p) };
    assert.equal(slotReadingFresh(v), fresh, JSON.stringify(p));
    assert.equal(slotFlowRow(false, v)!.value, fresh ? '383 W' : '—', JSON.stringify(p));
    assert.equal(dpuHeadlineSoc(null, v).soc, fresh ? 81 : null, JSON.stringify(p));
    assert.equal(slotSparkNote(false, v) == null, fresh, JSON.stringify(p));
  }
});

/* ══ 2. the header note and the pack line (F-11) ════════════════════════════ */

test('★★★ the header names what is missing, not a cause', () => {
  assert.equal(dpuLinkNote(false, { panelFresh: true }), 'no direct telemetry · using SHP2 link');
  assert.equal(dpuLinkNote(true, { panelFresh: true }), null, 'direct telemetry: no note');
  assert.equal(dpuLinkNote(false, undefined), null, 'no panel slot to fall back on: no note');
  for (const panelFresh of [true, false]) assert.ok(!/wifi/i.test(dpuLinkNote(false, { panelFresh })!));
});

test('★★★ the header says "using SHP2 link" only while the panel\'s reading is fresh (final review, round 2)', () => {
  // Cores dark, panel fresh: the card shows the slot's figures, and says it is using the link.
  assert.equal(dpuLinkNote(false, { panelFresh: true }), 'no direct telemetry · using SHP2 link');
  // Cores dark, panel NOT fresh: every SHP2 figure on the card is held back; the note says why, not "using".
  assert.equal(dpuLinkNote(false, { panelFresh: false }), 'no direct telemetry · SHP2 reading not fresh');
  assert.equal(dpuLinkNote(false, {}), 'no direct telemetry · SHP2 reading not fresh', 'no verdict is not known fresh');
  // Cores reporting: no note, whatever the panel's freshness.
  assert.equal(dpuLinkNote(true, { panelFresh: false }), null);
  assert.equal(dpuLinkNote(true, {}), null);
  assert.equal(dpuLinkNote(true, undefined), null);
  // The note agrees with every other SHP2 figure on the card, in both states.
  for (const panelFresh of [true, false]) {
    const v = { liveWatts: 383.33, source: { slot: 1, batteryPercentage: 81 }, panelFresh };
    const using = dpuLinkNote(false, v) === 'no direct telemetry · using SHP2 link';
    assert.equal(using, slotFlowRow(false, v)!.value !== '—', `panelFresh ${panelFresh}: the row`);
    assert.equal(using, dpuHeadlineSoc(null, v).soc != null, `panelFresh ${panelFresh}: the headline`);
    assert.equal(using, slotSparkNote(false, v) == null, `panelFresh ${panelFresh}: the sparklines`);
  }
});

test('the pack line without a pack count names what is missing, not WiFi', () => {
  assert.equal(packDetailMissing(false), 'Pack detail needs direct Core telemetry');
  assert.equal(packDetailMissing(true), 'Pack readings not yet received');
});

/* ══ 3. the wiring ══════════════════════════════════════════════════════════ */

test('★★ the card renders the slot row, the note and the pack line from the helpers', () => {
  const card = src('web/src/cards/DpuCard.tsx');
  assert.ok(card.includes('<DirectGrid p={p} slotFlow={slotFlowRow(directOk, viaShp2)} />'));
  assert.ok(card.includes('<div className="kv col-span-2" title={slotFlow.title}>'));
  assert.ok(card.includes('const note = dpuLinkNote(directOk, viaShp2);'));
  assert.ok(card.includes('{packDetailMissing(!!p)}'));
  assert.ok(!/WiFi down|needs DPU WiFi/.test(card), 'no invented cause left in the card');
});

test('★★ App hands the card coreSlotFallbacks\' map; the card\'s header gets the slot itself, not a flag', () => {
  const app = src('web/src/App.tsx');
  assert.ok(app.includes("import { coreSlotFallbacks } from './cards/cardText';"));
  assert.ok(app.includes('const dpuViaShp2 = useMemo(() => coreSlotFallbacks(snapshot?.devices ?? {}), [snapshot]);'));
  assert.ok(app.includes('viaShp2={dpuViaShp2.get(d.sn)}'));
  assert.ok(!app.includes('m.set('), 'no second slot map built in App');
  const card = src('web/src/cards/DpuCard.tsx');
  assert.ok(card.includes('<Header d={d} directOk={directOk} viaShp2={viaShp2} slot={slot} />'));
  assert.ok(card.includes('viaShp2: DpuViaShp2 | undefined;'));
});

test('★★ the card keys the headline, row and sparklines on the slot\'s freshness verdict', () => {
  const card = src('web/src/cards/DpuCard.tsx');
  assert.ok(card.includes('const headline = dpuHeadlineSoc(p?.soc, viaShp2);'));
  assert.ok(card.includes('const headlineSoc = headline.soc;') && card.includes('const headlineSocDigits = headline.digits;'));
  assert.ok(card.includes('title={headline.title}>{fmtPct(headlineSoc, headlineSocDigits)}</span>'));
  assert.ok(!card.includes('viaShp2?.source.batteryPercentage'), 'no unguarded panel SoC left on the card');
  assert.ok(card.includes('const sparkNote = slotSparkNote(directOk, viaShp2);'));
  const noteCell = '{sparkNote ? (\n              <div className="text-[10px] text-muted" style={{ height: 40 }} title={sparkNote.title}>{sparkNote.text}</div>\n            ) : sparks.';
  assert.ok(card.includes(`${noteCell}soc ? (`), 'the SoC (1h) cell');
  assert.ok(card.includes(`${noteCell}output ? (`), 'the Output (1h) cell');
});

test('the slot row’s label is not a glossary term, so its tooltip is not overwritten', () => {
  const glossary = src('web/src/glossary.ts');
  const terms = new Set([...glossary.matchAll(/def\('([^']+)'/g)].flatMap((m) => m[1].split('|')));
  const normalize = (s: string) => s.split('·')[0].split('(')[0].replace(/\s+/g, ' ').trim().toLowerCase();
  for (const w of [383, -7200, null]) {
    const l = slotFlowRow(false, via(w))!.label;
    assert.ok(!terms.has(normalize(l)), `${l} → "${normalize(l)}"`);
  }
  // The not-fresh row and the sparkline note keep their own titles too.
  assert.ok(!terms.has(normalize(slotFlowRow(false, via(383, 1, false))!.label)));
  const n = slotSparkNote(false, { panelFresh: false })!.text;
  assert.ok(!terms.has(normalize(n)), `${n} → "${normalize(n)}"`);
});

/* ══ 4. which panel's slot the card gets (final review, round 2) ═════════════ */

/** Placeholder serials; which panel is the house panel is said per test (`house`). */
const PANEL_1 = 'PANEXXX00XXX0001';
const PANEL_2 = 'PANEXXX00XXX0002';
const CORE = 'COREXXX00XXX0001';

type PanelState = { online: boolean; readbackFresh?: boolean; contentStaleSinceMs?: number | null };
const FRESH: PanelState = { online: true, readbackFresh: true, contentStaleSinceMs: null };
const OFFLINE: PanelState = { online: false, readbackFresh: false, contentStaleSinceMs: null };
const OUTSIDE_WINDOW: PanelState = { online: true, readbackFresh: false, contentStaleSinceMs: null };
const REPLAYED: PanelState = { online: true, readbackFresh: false, contentStaleSinceMs: 1_765_000_000_000 };
const OLDER_SERVER_FRESH: PanelState = { online: true, contentStaleSinceMs: null };

const slotSrc = (slot: number, sn: string | null, isConnected: boolean, batteryPercentage: number | null) => ({
  slot, sn, batteryPercentage, isConnected, isAcOpen: true, fullCap: null, ratePower: null, emsBatTemp: null, hwConnect: true, errorCodeNum: null,
});
/** A projected panel; `house` flags it as the server's house panel. */
const panelDev = (
  sn: string,
  state: PanelState,
  sources: ReturnType<typeof slotSrc>[],
  sourceWatts: number[] | undefined,
  house = false,
): DeviceSnapshot => ({
  sn, deviceName: sn === PANEL_1 ? 'Panel 1' : 'Panel 2', productName: 'Smart Home Panel 2', ...state,
  ...(house ? { housePanel: true } : {}),
  projection: { kind: 'shp2', sources, ...(sourceWatts ? { sourceWatts } : {}) },
}) as unknown as DeviceSnapshot;
const devs = (...ds: DeviceSnapshot[]): Record<string, DeviceSnapshot> => Object.fromEntries(ds.map((d) => [d.sn, d]));

test('★★★ two panels list the same Core: the card gets the fresh house panel’s slot, not the stale second panel’s', () => {
  for (const stale of [OFFLINE, OUTSIDE_WINDOW, REPLAYED]) {
    const house = panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, true, 80)], [-383.33], true);
    const second = panelDev(PANEL_2, stale, [slotSrc(2, CORE, true, 55)], [-100]);
    // Either order in the device map: the last panel in the loop used to win.
    for (const devices of [devs(house, second), devs(second, house)]) {
      const v = coreSlotFallbacks(devices).get(CORE);
      assert.ok(v, JSON.stringify(stale));
      assert.deepEqual([v.shp2Sn, v.source.slot, v.panelFresh, v.liveWatts], [PANEL_1, 1, true, 383.33], JSON.stringify(stale));
      // The card then shows the fresh reading, and says it is using the link.
      assert.equal(slotFlowRow(false, v)!.value, '383 W');
      assert.deepEqual(dpuHeadlineSoc(null, v), { soc: 80, digits: 0 });
      assert.equal(slotSparkNote(false, v), null);
      assert.equal(dpuLinkNote(false, v), 'no direct telemetry · using SHP2 link');
    }
  }
});

test('★★★ the stale panel is the house panel: the card gets the fresh second panel’s slot', () => {
  const house = panelDev(PANEL_1, OFFLINE, [slotSrc(1, CORE, true, 55)], [-100], true);
  const second = panelDev(PANEL_2, FRESH, [slotSrc(3, CORE, true, 81)], [7_200]);
  for (const devices of [devs(house, second), devs(second, house)]) {
    const v = coreSlotFallbacks(devices).get(CORE)!;
    assert.deepEqual([v.shp2Sn, v.source.slot, v.panelFresh, v.liveWatts], [PANEL_2, 3, true, -7_200]);
    assert.equal(slotFlowRow(false, v)!.label, 'Slot input · via SHP2');
  }
});

test('★★ both panels fresh: the house panel’s listing (the chooser’s tie rule), even at the higher serial', () => {
  const house = panelDev(PANEL_2, FRESH, [slotSrc(2, CORE, true, 70)], [-200], true);
  const other = panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, true, 71)], [-201]);
  for (const devices of [devs(house, other), devs(other, house)]) {
    assert.equal(coreSlotFallbacks(devices).get(CORE)!.shp2Sn, PANEL_2);
  }
});

test('★★★ a Core only one panel lists: that panel’s slot, with that panel’s own verdict, and the card says what it shows', () => {
  const cases: Array<[PanelState, boolean]> = [
    [FRESH, true], [OFFLINE, false], [OUTSIDE_WINDOW, false], [REPLAYED, false], [OLDER_SERVER_FRESH, true],
  ];
  for (const [state, fresh] of cases) {
    const v = coreSlotFallbacks(devs(panelDev(PANEL_1, state, [slotSrc(2, CORE, true, 81)], [-383.33], true))).get(CORE)!;
    assert.equal(v.panelFresh, fresh, JSON.stringify(state));
    assert.equal(v.panelFresh, panelReadingFresh(state), 'the Battery tab’s verdict');
    assert.equal(slotFlowRow(false, v)!.value, fresh ? '383 W' : '—', JSON.stringify(state));
    assert.equal(dpuLinkNote(false, v), fresh ? 'no direct telemetry · using SHP2 link' : 'no direct telemetry · SHP2 reading not fresh');
    // Cores reporting: the card's own figures and no note, whatever the panel.
    assert.equal(dpuLinkNote(true, v), null);
    assert.equal(slotFlowRow(true, v), null);
  }
});

test('★★ the slot’s power is handed over sign-flipped: positive = the Core delivering; no reading reads null', () => {
  const house = panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, true, 80), slotSrc(2, 'COREXXX00XXX0002', true, 60), slotSrc(3, 'COREXXX00XXX0003', true, 50)], [-383.33, 7_200], true);
  const m = coreSlotFallbacks(devs(house));
  assert.equal(m.get(CORE)!.liveWatts, 383.33);
  assert.equal(m.get('COREXXX00XXX0002')!.liveWatts, -7_200);
  assert.equal(m.get('COREXXX00XXX0003')!.liveWatts, null, 'no figure for the slot');
  const noWatts = coreSlotFallbacks(devs(panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, true, 80)], undefined, true)));
  assert.equal(noWatts.get(CORE)!.liveWatts, null, 'a projection with no sourceWatts at all');
});

test('★★ a slot listing a Core as not connected: used only when no panel lists it connected, a fresh panel first', () => {
  // Listed only as not connected, on one panel: that slot, as before.
  const lone = coreSlotFallbacks(devs(panelDev(PANEL_1, FRESH, [slotSrc(2, CORE, false, 40)], [0], true))).get(CORE)!;
  assert.deepEqual([lone.shp2Sn, lone.source.slot, lone.panelFresh], [PANEL_1, 2, true]);
  // Connected on a fresh panel, not connected on a stale one: the connected listing stands.
  {
    const a = panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, true, 80)], [-383.33], true);
    const b = panelDev(PANEL_2, OFFLINE, [slotSrc(4, CORE, false, 10)], [0]);
    for (const devices of [devs(a, b), devs(b, a)]) assert.equal(coreSlotFallbacks(devices).get(CORE)!.shp2Sn, PANEL_1);
  }
  // Connected only on a stale panel, not connected on a fresh one: the connected listing still stands (the chooser
  // the Battery tab reads), and the card says the reading is not fresh.
  {
    const a = panelDev(PANEL_1, FRESH, [slotSrc(1, CORE, false, 80)], [0], true);
    const b = panelDev(PANEL_2, OFFLINE, [slotSrc(4, CORE, true, 10)], [-50]);
    for (const devices of [devs(a, b), devs(b, a)]) {
      const v = coreSlotFallbacks(devices).get(CORE)!;
      assert.deepEqual([v.shp2Sn, v.panelFresh], [PANEL_2, false]);
      assert.equal(dpuLinkNote(false, v), 'no direct telemetry · SHP2 reading not fresh');
    }
  }
  // Not connected on two panels: the one whose reading is fresh, whichever of them is the house panel.
  for (const [houseState, secondState, want] of [[FRESH, OFFLINE, PANEL_1], [OFFLINE, FRESH, PANEL_2]] as const) {
    const a = panelDev(PANEL_1, houseState, [slotSrc(1, CORE, false, 80)], [0], true);
    const b = panelDev(PANEL_2, secondState, [slotSrc(4, CORE, false, 10)], [0]);
    for (const devices of [devs(a, b), devs(b, a)]) assert.equal(coreSlotFallbacks(devices).get(CORE)!.shp2Sn, want);
  }
});

test('a slot with no serial is no Core’s; no panel, no slots', () => {
  const m = coreSlotFallbacks(devs(panelDev(PANEL_1, FRESH, [slotSrc(1, null, true, 80), slotSrc(2, '', false, 70)], [-1, -2], true)));
  assert.equal(m.size, 0);
  assert.equal(coreSlotFallbacks({}).size, 0);
});
