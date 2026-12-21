/**
 * v1.216.7 — the Smart Home Panel card's pool energies, slot energies, discharge timer and slot
 * banner, run against the pure modules they render from (web/src/cards/shp2PoolText.ts,
 * web/src/cards/shp2ChargeText.ts), plus the card's wiring.
 *
 * Live on 2026-12-15 the card read "Capacity (full) 92.16 kWh" and "Capacity (now) 73.11 kWh" — the
 * panel's NAMEPLATE figures (3 × 30,720 Wh; stored = 79 % × that) with no basis — beside the runway's
 * 67.2 of 84.7 kWh on the packs' measured capacity; each slot read "Capacity 30.72 kWh" and
 * "Remain (est) 24.58 kWh" the same way; the slot banner said the pool capacity "stays accurate (the
 * SHP2 measures it directly)"; and "Remain (disch, vendor) 2d 3h" sat as the only hours figure on the
 * page with no word that it is the panel's own estimate. Nothing is recomputed: the same figures,
 * labelled as what they are, in both states (the panel's fields are nameplate whether or not the
 * Cores report).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  poolEnergyRows, slotEnergyRows, POOL_NAMEPLATE_TITLE, SLOT_NAMEPLATE_TITLE, SLOT_STALE_BANNER_TITLE,
} from '../../web/src/cards/shp2PoolText.js';
import { DISCHARGE_TIMER_LABEL, DISCHARGE_TIMER_TITLE, backupTimerText } from '../../web/src/cards/shp2ChargeText.js';

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

/* ══ 1. the pool's energies (F-1) ═══════════════════════════════════════════ */

test('★★★ the pool rows say nameplate, carry the same figures, and explain the basis', () => {
  const [full, now] = poolEnergyRows(92_160, 73_113.59);
  assert.equal(full.label, 'Nameplate capacity (full)');
  assert.equal(full.value, '92.16 kWh');
  assert.equal(now.label, 'Stored now (nameplate)');
  assert.equal(now.value, '73.11 kWh', 'the panel’s figure, not rescaled');
  for (const r of [full, now]) assert.equal(r.title, POOL_NAMEPLATE_TITLE);
  assert.ok(!/Capacity \(now\)/.test(now.label), 'remaining energy is not called a capacity');
});

test('the pool rows read "—" when the panel does not report them', () => {
  const [full, now] = poolEnergyRows(null, undefined);
  assert.equal(full.value, '—');
  assert.equal(now.value, '—');
});

test('★★ the pool tooltip names both bases and points at the runway card, without a cause or a future claim', () => {
  assert.equal(
    POOL_NAMEPLATE_TITLE,
    "The panel's own figures, on nameplate (rated) capacity: stored = the pool % × nameplate. " +
      "The % is a share of the packs' BMS full-charge capacity, so these kWh read high when the packs hold less than nameplate. " +
      "The add-on's own pool figures (Off-grid runway card) count the packs' measured capacity where one is known, at or below nameplate; that card names its basis.",
  );
  assert.ok(!/will /i.test(POOL_NAMEPLATE_TITLE));
  assert.ok(!/measures it directly/.test(POOL_NAMEPLATE_TITLE));
});

/* ══ 2. each slot's energies (F-1) ══════════════════════════════════════════ */

test('★★★ a slot’s DPU detail labels its capacity and its remaining energy as nameplate', () => {
  const [remain, cap] = slotEnergyRows(30_720, 80);
  assert.equal(remain.label, 'Remain (est, nameplate)');
  assert.equal(remain.value, '24.58 kWh', '80 % × 30.72 kWh, as before');
  assert.equal(cap.label, 'Nameplate capacity');
  assert.equal(cap.value, '30.72 kWh');
  assert.equal(remain.title, SLOT_NAMEPLATE_TITLE);
  assert.equal(cap.title, SLOT_NAMEPLATE_TITLE);
  assert.match(SLOT_NAMEPLATE_TITLE, /nameplate \(rated\) capacity for this slot's Core/);
  assert.match(SLOT_NAMEPLATE_TITLE, /Off-grid runway card counts the pool on the packs' measured capacity where one is known/);
});

test('a slot with no percent or no capacity has no remaining-energy figure', () => {
  assert.equal(slotEnergyRows(30_720, null)[0].value, '—');
  assert.equal(slotEnergyRows(null, 80)[0].value, '—');
  assert.equal(slotEnergyRows(null, 80)[1].value, '—');
});

/* ══ 3. the slot banner (F-2) ═══════════════════════════════════════════════ */

test('★★★ the stale-slot banner no longer says the SHP2 measures the pool capacity', () => {
  assert.ok(!/measures it directly/.test(SLOT_STALE_BANNER_TITLE));
  assert.ok(!/stays accurate/.test(SLOT_STALE_BANNER_TITLE));
  assert.match(SLOT_STALE_BANNER_TITLE, /^The panel still counts this slot's battery in the backup pool\. /, 'the true part is kept');
  assert.match(SLOT_STALE_BANNER_TITLE, /the panel's nameplate figure, not a measured capacity/);
});

/* ══ 4. the discharge timer (F-3) ═══════════════════════════════════════════ */

test('★★★ the discharge timer is labelled as the panel’s estimate and the tooltip says what the runway counts that it does not', () => {
  assert.equal(DISCHARGE_TIMER_LABEL, "Remain (disch, panel's estimate)");
  assert.match(DISCHARGE_TIMER_TITLE, /^The panel's own discharge-time estimate \(backupDischargeTime\)/);
  assert.match(DISCHARGE_TIMER_TITLE, /It is not the add-on's projection/);
  assert.match(DISCHARGE_TIMER_TITLE, /standby draw and inverter loss/);
  // The runway's basis can be nameplate (no measured pack capacity known yet: runwayText.ts), so the measured basis is
  // hedged, as the pool rows' tooltips hedge it.
  assert.match(DISCHARGE_TIMER_TITLE, /the Off-grid runway card counts the packs' measured capacity where one is known, and also the Cores' standby draw/);
  assert.doesNotMatch(DISCHARGE_TIMER_TITLE, /measured capacity and also/, 'no unconditional measured-capacity claim');
  assert.match(DISCHARGE_TIMER_TITLE, /Whether the panel counts to its reserve or to empty is not known here\./);
  assert.ok(!/vendor/i.test(DISCHARGE_TIMER_LABEL));
  assert.ok(!/will |wrong|right|correct/i.test(DISCHARGE_TIMER_TITLE), 'no verdict on which is right, no future claim');
  // The value is unchanged: the panel's minutes, on the server's verdict (v1.217.0 — and while its reading is fresh).
  assert.equal(backupTimerText(3099, true, true), '2d 3h');
  assert.equal(backupTimerText(3099, false, true), '—');
  assert.equal(backupTimerText(3099, true, false), '—', 'not fresh: the frozen estimate is not shown');
  assert.match(DISCHARGE_TIMER_TITLE, /\(— while the pool is charging, or while the panel's own reading is not fresh\)/);
});

/* ══ 5. the wiring ══════════════════════════════════════════════════════════ */

test('★★ the panel card renders the labelled rows, not bare fmtWh figures under generic labels', () => {
  // v1.217.0 — the card lays out shp2CardModel's view; the model builds the rows from these helpers.
  const card = src('web/src/cards/Shp2Card.tsx');
  const model = src('web/src/cards/shp2CardModel.ts');
  // (While the panel's reading is not fresh the model keeps these rows with a not-fresh title: shp2CardStaleCue.test.ts.)
  assert.ok(model.includes('const [full, stored] = poolEnergyRows(p.backupFullCapWh, p.backupRemainWh);'));
  assert.ok(model.includes('energyRows: fresh ? [full, stored] : [keptRow(full), { ...keptRow(stored), label: POOL_STORED_LABEL_LAST }],'));
  assert.ok(model.includes('energyRows: slotEnergyRows(s.fullCap, s.batteryPercentage).map((r) => (fresh ? r : keptRow(r))),'));
  assert.ok(model.includes('staleBadge: s.dpuStale ? slotStaleBadge(fresh) : null,'));
  assert.ok(model.includes('rowTitle: DISCHARGE_TIMER_TITLE,') && model.includes('label: DISCHARGE_TIMER_LABEL,'));
  assert.ok(card.includes('{pool.energyRows.map((r) =>') && card.includes('{detail.energyRows.map((r) =>'));
  assert.ok(card.includes('<div className="mt-1" title={s.staleBadge.title}>'));
  assert.ok(card.includes('<div className="kv" title={pool.discharge.rowTitle}><span className="kv-k">{pool.discharge.label}</span>'));
  for (const gone of ['>Capacity (full)<', '>Capacity (now)<', '>Remain (est)<', '>Capacity<', '>Remain (disch, vendor)<', 'measures it directly', 'fmtWh(']) {
    assert.ok(!card.includes(gone), `no ${gone}`);
    assert.ok(!model.includes(gone), `no ${gone} in the model`);
  }
});

test('★★ no labelled row is renamed by the glossary scanner (it overwrites the title of a leaf whose label it defines)', () => {
  // web/src/glossary.ts sets `title` on every leaf whose text, cut at "·" and "(", is a defined term —
  // "Capacity (full)" became "capacity", and its hover read the glossary's line, not the basis.
  const glossary = src('web/src/glossary.ts');
  const terms = new Set([...glossary.matchAll(/def\('([^']+)'/g)].flatMap((m) => m[1].split('|')));
  const normalize = (s: string) => s.split('·')[0].split('(')[0].replace(/\s+/g, ' ').trim().toLowerCase();
  assert.ok(terms.has('capacity'), 'the scanner does define "capacity"');
  const labels = [...poolEnergyRows(1, 1), ...slotEnergyRows(1, 1)].map((r) => r.label).concat(DISCHARGE_TIMER_LABEL);
  assert.deepEqual(labels, [
    'Nameplate capacity (full)', 'Stored now (nameplate)', 'Remain (est, nameplate)', 'Nameplate capacity', "Remain (disch, panel's estimate)",
  ]);
  for (const l of labels) assert.ok(!terms.has(normalize(l)), `${l} → "${normalize(l)}" is not a glossary term`);
});
