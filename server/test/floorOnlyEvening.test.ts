import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  middayEveningDecision, middayEveningRule, middayRowColumns, standDownNeedDue, standDownNeedOver, standDownShort, NOTHING_KEPT_DISPOSITION, type MiddayEveningInput,
} from '../src/middayEvening.js';
import { chooseChargeCycle } from '../src/chargeWindows.js';
import { shadowCycleConfig } from '../src/middayShadow.js';
import { MAX_SPOKEN_ADVISORY_CHARS } from '../src/nightChargeActuator.js';
import { standDownLead, standDownShort as cardShort } from '../../web/src/cards/nightChargeText.js';
import { DAY, DAYTIME, NIGHT, NOW, RATED, eveningInput, phx } from './fixtures/middayEveningCase.js';

/**
 * v1.229.0 — WITH THE OUTAGE CUSHION AT 0 HOURS NOTHING ABOVE THE RESERVE IS KEPT FOR AN OUTAGE: the evening before a day with a super off-peak window waits for it.
 *
 *  F1 — a pool too low for the outage rule: 4 hours keep tonight's charge, 0 hours arm tomorrow's, sized from the pool as it will be.
 *  F2 — what the push, the row and the card say of it: nothing is held, and no line is claimed.
 *  F3 — a Sunday evening, and a pool at the reserve.
 *  F4 — the other conditions stand; without the option a missing backup leg is still no yes.
 *  F5 — the warning about a night short of outage backup is not given, on the server and on the card.
 *  F6 — the chooser leaves the backup leg out of a daytime cycle and changes no other; the program hands it the option.
 */

const LOW = 45;
const kept = await eveningInput({ socPct: LOW });
const free = await eveningInput({ socPct: LOW, outageCushionHours: 0 });
const PLANNED = middayEveningDecision(free);

test('★★★ F1 a pool too low for the outage rule: 4 hours keep the charge tonight, 0 hours arm the day', () => {
  const k = middayEveningDecision(kept);
  assert.equal(k.arm, null);
  assert.match(k.line!, /an outage is covered through the day only with a charge tonight/);
  assert.ok(PLANNED.arm != null, PLANNED.why ?? '');
  const { rec, plan } = PLANNED.arm!;
  assert.deepEqual([rec.backup, rec.live, rec.cost!.windowStartMs, rec.cost!.windowEndMs], [null, true, DAYTIME.startMs, DAYTIME.endMs]);
  assert.deepEqual(PLANNED.arm!.tonight, { windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs });
  // Sized from the pool the night leaves, not from one a backup charge had filled: more to buy, to the same level.
  assert.ok(plan.chargeTonight && plan.setpointSocPct != null);
  assert.ok(rec.cost!.expectedBuyKwh! > kept.rec!.cost!.expectedBuyKwh! + 1, `${rec.cost!.expectedBuyKwh} against ${kept.rec!.cost!.expectedBuyKwh}`);
  assert.ok(Math.abs(rec.cost!.levelPct! - kept.rec!.cost!.levelPct!) <= 3, `${rec.cost!.levelPct} against ${kept.rec!.cost!.levelPct}`);
});

test('★★★ F2 what is said: nothing above the reserve is held, and no outage level or line is claimed', () => {
  const { push, spoken, rec } = PLANNED.arm!;
  assert.match(push.body, /leaves the backup reserve at 16%\. Nothing above that reserve is held for an outage \(Outage Cushion Hours is 0\)\./);
  assert.doesNotMatch(push.body, /Even if the grid were lost|outage backup/);
  assert.doesNotMatch(`${spoken.en} ${spoken.es}`, /outage|corte|respaldo ante/i);
  assert.ok(spoken.en.length + spoken.es.length <= MAX_SPOKEN_ADVISORY_CHARS);
  const row = middayRowColumns(rec, null);
  assert.deepEqual([row.window_kind, row.backup_arm_disposition, row.backup_cushion_trough_soc_pct, row.backup_cushion_line_soc_pct],
    ['super_off_peak', NOTHING_KEPT_DISPOSITION, null, null]);
  assert.ok(!NOTHING_KEPT_DISPOSITION.startsWith('not needed')); // nightChargeGate scores the nights that open with that
  const lead = standDownLead('the Tuesday 10am–3pm charge is planned in its place', { ...free.overnight!, baselineMinSocPct: 4.2 });
  assert.match(lead.detail, /projected at ~4\.2%.*Nothing above the backup reserve is held for an outage \(Outage Cushion Hours is 0\)\./);
  assert.doesNotMatch(lead.detail, /outage line/);
  assert.equal(lead.risk, null);
  assert.match(standDownLead('x', { ...kept.overnight!, baselineMinSocPct: 4.2 }).detail, /outage line/);
});

test('★★★ F3 a Sunday evening waits for Monday, and a pool at the reserve is planned from the reserve', async () => {
  const sunday = phx(2026, 12, 20, 21, 30);
  const s = await eveningInput({ nowMs: sunday, day: '2026-12-20', socPct: 30, outageCushionHours: 0 });
  const d = middayEveningDecision({ ...s, ledger: [{ plan_date: '2026-12-17', actuated: 1, delivered_kwh: 30, delivered_basis: 'source-charge' }] });
  assert.equal(d.arm?.when, 'Monday 10am–3pm', d.why ?? '');
  const empty = await eveningInput({ socPct: 17, outageCushionHours: 0 });
  const e = middayEveningDecision(empty);
  assert.ok(e.arm != null, e.why ?? '');
  // The kWh the notice gives start from no less than the reserve: the grid carries the house there. (The worst case beside it is the islanded one.)
  assert.ok(e.arm!.plan.expectedStartSocPct! >= 16, String(e.arm!.plan.expectedStartSocPct));
  assert.ok(e.arm!.rec.cost!.expectedBuyKwh! < e.arm!.plan.buyKwh!);
});

test('★★★ F4 every other condition stands, and a backup leg that is missing without the option is no yes', () => {
  const spoken = PLANNED.arm!.spoken;
  const base: MiddayEveningInput = { ...free, spoken };
  assert.deepEqual(middayEveningRule(base), { midday: true });
  const c = free.rec!.cost!;
  const broken: Array<[string, Partial<MiddayEveningInput>]> = [
    ['1 the option', { cfg: { ...free.cfg, costWindow: 'overnight' } }], ['1 advisory', { mode: 'advisory' }], ['2 failed before', { failed: 'x' }],
    ['3 panel unread', { panelUnread: true }], ['3 no plan', { overnight: null }], ['6 not sized', { costPlan: null }],
    ['6 nothing to buy', { rec: { ...free.rec!, cost: { ...c, chargeTonight: false } } }], ['6 would not arm', { rec: { ...free.rec!, cost: { ...c, wouldArm: false } } }],
    ['7 an earlier day', { rec: { ...free.rec!, cost: { ...c, panelPvAsOfDay: '2026-12-19' } } }], ['8 not spoken', { spoken: null }],
    ['9 no proof', { ledger: [] }], ['10 refused', { armRefusal: 'x' }], ['the option is not at 0', { cfg: { ...free.cfg, floorOnly: false } }],
  ];
  for (const [name, b] of broken) assert.equal(middayEveningRule({ ...base, ...b }).midday, false, name);
  // A backup leg that was sized all the same is asked, as before.
  assert.equal(middayEveningRule({ ...base, rec: { ...free.rec!, backup: kept.rec!.backup }, backupPlan: kept.backupPlan }).midday, false);
  assert.deepEqual(middayEveningRule({ ...base, rec: { ...free.rec!, cost: { ...c, panelPvAsOfDay: DAY } } }), { midday: true });
});

test('★★★ F5 no warning that the night is short of an outage backup nobody asked for, and one given before the option changed is taken down', () => {
  const plan = { ...free.overnight!, window: { ...free.overnight!.window!, startMs: NIGHT.startMs, endMs: NIGHT.endMs } };
  assert.equal(plan.cushionBasis, 'disabled');
  const latch = { reason: 'the Tuesday 10am–3pm charge is planned in its place', windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs, standDown: true as const };
  for (const p of [{ baselineMinSocPct: 2 }, { requiredExtraKwh: 8 }, { cushionShortfall: true }]) {
    const off = { ...plan, ...p }; const on = { ...off, cushionBasis: 'islanded-outage' as const, cushionLineSocPct: 26.6 };
    assert.deepEqual([standDownShort(off), cardShort(off), standDownNeedDue(latch, off, 'auto', NOW + 60_000)], [null, null, null], JSON.stringify(p));
    assert.ok(standDownShort(on) != null && cardShort(on) != null && standDownNeedDue(latch, on, 'auto', NOW + 60_000) != null, JSON.stringify(p));
    assert.deepEqual([standDownNeedOver({ ...latch, needSaid: true }, off, 'auto', NOW + 60_000), standDownNeedOver({ ...latch, needSaid: true }, on, 'auto', NOW + 60_000)], [true, false]);
  }
});

test('★★★ F6 the chooser leaves out the backup leg of a daytime cycle alone, for a cushion of exactly 0 hours; the program hands it the option', () => {
  assert.deepEqual([0, 0.5, 4, undefined].map((h) => shadowCycleConfig('cost', 90, h).floorOnly), [true, undefined, undefined, undefined]);
  for (let d = 0; d < 21; d++) {
    const at = phx(2026, 12, 14 + d, 21, 30);
    const a = chooseChargeCycle(RATED, at, shadowCycleConfig('cost', 90, 4)); const b = chooseChargeCycle(RATED, at, shadowCycleConfig('cost', 90, 0));
    assert.deepEqual([b.why, b.cost], [a.why, a.cost], String(d));
    assert.equal(b.backup, null);
    assert.deepEqual(b.legs, b.cost == null ? [] : [b.cost]);
    if (a.why !== 'midday') assert.deepEqual(b, a);
  }
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.equal(src.split("const cfg = shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT, option<number>('ARB_OUTAGE_CUSHION_HOURS'));").length - 1, 2);
  assert.match(src, /arm\.rec\.backup == null \? 'nothing above the reserve is kept for an outage'/);
});
