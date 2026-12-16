/**
 * v1.216.7 — the Core card without direct telemetry, run against the pure wording it renders from
 * (web/src/cards/cardText.ts dpuLinkNote / packDetailMissing / slotFlowRow), plus the card's wiring.
 *
 * Live on 2026-12-15 every Core was cloud-offline. Cores 1, 2 and 5 sit in the panel's slots 1–3,
 * and the panel metered each slot (~383 / 365 / 389 W out), yet each Core card read "—" for every
 * power field and its header said "direct WiFi down · using SHP2 link" — a cause the add-on does not
 * know (its own offline alert says why is not known here). With direct telemetry the card must read
 * exactly as before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dpuLinkNote, packDetailMissing, slotFlowRow } from '../../web/src/cards/cardText.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

const via = (liveWatts: number | null, slot = 1) => ({ liveWatts, source: { slot } });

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

/* ══ 2. the header note and the pack line (F-11) ════════════════════════════ */

test('★★★ the header names what is missing, not a cause', () => {
  assert.equal(dpuLinkNote(false, true), 'no direct telemetry · using SHP2 link');
  assert.equal(dpuLinkNote(true, true), null, 'direct telemetry: no note');
  assert.equal(dpuLinkNote(false, false), null, 'no panel slot to fall back on: no note');
  assert.ok(!/wifi/i.test(dpuLinkNote(false, true)!));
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

test('App hands the card the slot’s power sign-flipped: positive = the Core delivering', () => {
  const app = src('web/src/App.tsx');
  assert.ok(app.includes("const liveWatts = typeof w === 'number' ? -w : null;"));
});

test('the slot row’s label is not a glossary term, so its tooltip is not overwritten', () => {
  const glossary = src('web/src/glossary.ts');
  const terms = new Set([...glossary.matchAll(/def\('([^']+)'/g)].flatMap((m) => m[1].split('|')));
  const normalize = (s: string) => s.split('·')[0].split('(')[0].replace(/\s+/g, ' ').trim().toLowerCase();
  for (const w of [383, -7200, null]) {
    const l = slotFlowRow(false, via(w))!.label;
    assert.ok(!terms.has(normalize(l)), `${l} → "${normalize(l)}"`);
  }
});
