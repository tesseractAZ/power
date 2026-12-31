import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  middayEveningGate, middayEveningRule, middayEveningDecision, middayLiveAnnounceInput, middayPlanPush, middayDroppedMessage, chargeMeasuredLately,
  middayLatchRecord, middayRowColumns, MIDDAY_ROW_CLEARED,
  MIDDAY_PROOF_DAYS, MIDDAY_PROOF_KWH, STAND_DOWN_LOW_PTS, STAND_DOWN_NEED_KWH, restOfCarSession, standDownNeedDue, standDownNeedOver, standDownPv, standDownShort, type MiddayEveningInput,
} from '../src/middayEvening.js';
import { eveningAnnouncement } from '../src/chargeAnnounce.js';
import { emptyLegState, emptyCycle, type ChargeLegState } from '../src/chargeCycle.js';
import { MAX_SPOKEN_ADVISORY_CHARS, coerceArmRefusalRecord, servedStandDown, type NightChargeMode } from '../src/nightChargeActuator.js';
import { STAND_DOWN_NEED_CARD, buildStandDownNeed } from '../src/notify.js';
import { standDownShort as cardShort } from '../../web/src/cards/nightChargeText.js';
import {
  DELIVERED_BASIS, getNightStandDown, overnightStandDownFields, setNightStandDownSource, buildNightChargeInputs, computeNightChargePlan, type NightEvCommit,
} from '../src/nightChargeAdvisor.js';
import { depsOf } from './fixtures/decemberEvening.js';
import { shadowCycleConfig, shadowServed, coerceMiddayShadowRecord, middayChargeStateFields, middayShadowPreview, shadowRefreshDue } from '../src/middayShadow.js';
import { latchedPvBasis } from '../src/panelPvSelection.js';
import { siteYmd } from '../src/siteTime.js';
import { CFG, DAY, DAYTIME, NIGHT, NOW, RATED, eveningInput, phx, rated } from './fixtures/middayEveningCase.js';

/**
 * v1.228.0 — WHICH EVENING ARMS TOMORROW'S DAYTIME CHARGE IN PLACE OF TONIGHT'S (middayEvening.ts).
 *
 *  M1 — the evening every condition holds on, sized by the real planner; and what it arms, says and records.
 *  M2 — one row a condition: the first that fails is the reason, in one sentence that names the day.
 *  M3 — the evenings with nothing to miss say nothing: Friday, Saturday, a holiday's eve, summer, the option unset.
 *  M4 — the proof the way to the panel works: its edges.
 *  M5 — no answer but yes ever arms: every condition broken alone, and any two together.
 *  M6 — the night it leaves without a charge, when that night comes to need one for an outage.
 *  M7 — what Home Assistant is told of that night, and what the evening's row says.
 */

type In = Omit<MiddayEveningInput, 'spoken'>;
const GOOD = await eveningInput();
const said = (i: In) => eveningAnnouncement({ cycle: 'midday', midday: middayLiveAnnounceInput(i.rec!, i.model, i.liveReservePct)! }).spoken;
const full = (i: In): MiddayEveningInput => ({ ...i, spoken: i.rec?.cost != null ? said(i) : null });
const no = (say: string) => `No daytime charge is planned for Tuesday: ${say}.`; // the weekday: the card is read on that day too

test('★★★ M1 the evening every condition holds on: the daytime charge alone, with its own figures, notice and record', () => {
  // The night the rule asks about: tonight's plan would charge, the outage backup needs nothing, the daytime plan charges.
  assert.equal(GOOD.overnight!.chargeTonight, true, 'tonight would be charged without the option');
  assert.equal(GOOD.rec!.backup!.chargeTonight, false);
  assert.ok(GOOD.rec!.backup!.cushionTroughSocPct! > GOOD.rec!.backup!.cushionLineSocPct! + 5, 'the backup clears its line with nothing bought');
  assert.ok(GOOD.rec!.cost!.expectedBuyKwh! > 8 && GOOD.rec!.cost!.expectedBuyKwh! < 12, `${GOOD.rec!.cost!.expectedBuyKwh} kWh`);
  assert.deepEqual(middayEveningRule(full(GOOD)), { midday: true });
  const d = middayEveningDecision(GOOD);
  assert.equal(d.line, null);
  assert.equal(d.why, null);
  const a = d.arm!;
  assert.equal(a.kind, 'super_off_peak');
  assert.equal(a.plan, GOOD.costPlan, 'the very plan that was sized');
  assert.deepEqual(a.plan.window, DAYTIME);
  assert.deepEqual(a.tonight, { windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs });
  assert.equal(a.when, 'Tuesday 10am–3pm');
  assert.equal(a.standDownReason, 'the Tuesday 10am–3pm charge is planned in its place');
  // The push: the weekday, what is written and when it is set back, what happens tonight, how to cancel; no refresh is promised.
  assert.equal(a.push.title, 'Charge plan: charging to ~88% Tuesday 10am–3pm, about 10 kWh');
  assert.equal(a.push.dedupId, 'night_charge_plan', "it takes the place of the evening's card");
  assert.equal(a.push.body.slice(0, a.push.body.indexOf(' Sizing basis')),
    'Tuesday 10am–3pm, super off-peak: charging the backup pool to ~88%, about 10 kWh of grid energy expected.'
    + ' On Monday night the add-on charges nothing and leaves the backup reserve at 16%.'
    + ` Even if the grid were lost overnight, the battery is projected to stay at or above ~${Math.floor(GOOD.rec!.backup!.cushionTroughSocPct!)}% until Tuesday night; an unplanned car charge would lower that.`
    + ' SUPERVISED: at 10:00 AM the backup reserve is held at 50%, and Charge Now, with its limit at 88%, switches on just in time;'
    + ' all of it is set back at 3:00 PM, before the 4–7pm on-peak. Cancel from the night-charge card on the panel before 10:00 AM on Tuesday.');
  assert.doesNotMatch(a.push.body, /refresh|[Tt]omorrow|[Tt]onight|outage backup|APS/, 'read on Tuesday it is still true, and it names no utility');
  const { backup: _b, ...alone } = GOOD.rec!;
  assert.doesNotMatch(middayPlanPush({ ...alone, backup: null }, GOOD.model, 16)!.body, /grid were lost/, 'no figure, no sentence');
  // The spoken pair, whole, inside the limit.
  assert.equal(a.spoken.en, 'Charge notice. Tomorrow from 10 AM to 3 PM, charging the backup pool to about 88 percent, about 10 kilowatt hours. Nothing is charged tonight. Cancel on the Power panel before 10 AM tomorrow.');
  assert.match(a.spoken.es, / Esta noche no se carga nada\. Cancele en el panel Power /);
  assert.ok(a.spoken.en.length + a.spoken.es.length <= MAX_SPOKEN_ADVISORY_CHARS);
  // The record the card and the entities read, through its file.
  assert.equal(a.rec.live, true);
  assert.deepEqual(a.rec.stoodDown, a.tonight);
  const back = coerceMiddayShadowRecord(JSON.parse(JSON.stringify(a.rec)))!;
  assert.deepEqual(back, JSON.parse(JSON.stringify(a.rec)));
  const f = middayChargeStateFields(back, NOW + 60_000);
  assert.equal(f.midday_charge_recommended, true);
  assert.equal(f.midday_charge_basis, 'live');
  assert.equal(f.midday_charge_refresh, null, 'no re-check is pending: none is made');
  assert.equal(f.midday_charge_target_soc_percent, GOOD.rec!.cost!.levelPct);
  assert.equal(shadowServed(back, DAYTIME.endMs - 1), true);
  assert.equal(shadowServed(back, DAYTIME.endMs), false);
  assert.equal(shadowRefreshDue(back, DAYTIME.startMs - 20 * 60_000), null, 'the shadow never re-sizes a charge that runs');
  assert.equal(middayShadowPreview(back, RATED), null, 'its words were sent: there is no preview of them');
});

test('★★★ M1b called off, the record recommends nothing and states no figure; a shadow record never recommends', () => {
  const rec = middayEveningDecision(GOOD).arm!.rec;
  const off = coerceMiddayShadowRecord(JSON.parse(JSON.stringify({ ...rec, cancelled: true })))!;
  const f = middayChargeStateFields(off, NOW + 60_000);
  assert.equal(f.midday_charge_recommended, false);
  assert.equal(f.midday_charge_basis, 'live');
  for (const k of ['midday_charge_target_soc_percent', 'midday_charge_reserve_hold_percent', 'midday_charge_expected_buy_kwh', 'midday_charge_buy_kwh'] as const) assert.equal(f[k], null, k);
  const shadow = middayChargeStateFields(GOOD.rec, NOW + 60_000);
  assert.equal(shadow.midday_charge_recommended, false);
  assert.equal(shadow.midday_charge_basis, 'shadow');
  assert.equal(shadow.midday_charge_refresh, 'pending');
  // `cancelled` and `stoodDown` belong to a live record: on a file without `live` they are not read.
  const odd = coerceMiddayShadowRecord({ ...JSON.parse(JSON.stringify(GOOD.rec)), cancelled: true, stoodDown: { windowStartMs: 1, windowEndMs: 2 } })!;
  assert.equal('cancelled' in odd || 'stoodDown' in odd || 'live' in odd, false);
});

const leg = (o: Partial<ChargeLegState>): ChargeLegState => ({ ...emptyLegState(), day: '2026-12-20', targetPct: 50, windowStartMs: phx(2026, 12, 21, 0), windowEndMs: phx(2026, 12, 21, 5), ...o });
const cost = (o: object): Partial<In> => ({ rec: { ...GOOD.rec!, cost: { ...GOOD.rec!.cost!, ...o } } });
const backup = (o: object): Partial<In> => ({ rec: { ...GOOD.rec!, backup: { ...GOOD.rec!.backup!, ...o } } });
const NEEDS = 'an outage is covered through the day only with a charge tonight';

/** Each: what is broken, and the sentence. In the rule's order. */
const ROWS: Array<[name: string, broken: Partial<MiddayEveningInput>, line: string]> = [
  ['1 the objective', { cfg: shadowCycleConfig('resilience', 90) }, no('the night charge is not set to save cost (ARB_OBJECTIVE)')],
  ['1 the ceiling at the reserve', { cfg: shadowCycleConfig('cost', 50) }, no('the level to charge to (ARB_COST_MAX_SOC_PCT) is not above 50%')],
  ['1 the mode', { mode: 'advisory' }, no('the night charge only advises, so nothing is written to the panel')],
  ['1 another cheap period', { cheapPeriodPinned: true }, no('another cheap period is set (NIGHT_CHARGE_CHEAP_PERIOD)')],
  ['1 rates not confirmed', { model: rated({ confirmed: false }) }, no('the rates in the options are not confirmed')],
  ['1 the daytime rate is no lower', { model: rated({ superOffPeak: 12.59 }) }, no('the daytime rate is not below the overnight rate')],
  ['1 no daytime rate', { model: rated({ superOffPeak: null }) }, no('the options hold no rate for the daytime or the overnight window')],
  ['1 no overnight rate', { model: rated({ overnight: null }) }, no('the options hold no rate for the daytime or the overnight window')],
  ['2 an attempt that failed', { failed: 'the sizing threw' }, no('the first attempt this evening failed')],
  ['3 the panel not read since long ago', { panelUnread: true }, no('the panel has not been read lately')],
  ['3 no overnight plan', { overnight: null }, no("the figures for tonight's plan are incomplete")],
  ['3 an incomplete basis', { overnight: { ...GOOD.overnight!, basisComplete: false } }, no("the figures for tonight's plan are incomplete")],
  ['3 no window', { overnight: { ...GOOD.overnight!, window: null } }, no("the figures for tonight's plan are incomplete")],
  ['3 a cushion-only plan', { overnight: { ...GOOD.overnight!, cushionOnly: { refusedBy: 'x' } as never } }, no("tonight's plan has no solar forecast it can rely on")],
  ['3 an outage line above the reserve', { overnight: { ...GOOD.overnight!, forceChargeLine: { askPct: 60, linePct: 59 } } as never }, no(NEEDS)],
  ['3 a cushion it cannot reach', { overnight: { ...GOOD.overnight!, cushionShortfall: true } }, no(NEEDS)],
  ['3 …and its cause alone', { overnight: { ...GOOD.overnight!, cushionShortfallCause: 'envelope' } as never }, no(NEEDS)],
  ['4 a leg still to run', { cycle: { ...emptyCycle(), active: leg({ windowStartMs: phx(2026, 12, 22, 0), windowEndMs: phx(2026, 12, 22, 5) }) } }, no('an earlier charge has still to run')],
  ['4 one announced this very evening, before a restart', { cycle: { ...emptyCycle(), active: leg({ day: DAY, windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs }) } }, no('an earlier charge has still to run')],
  ['4 an earlier evening\'s for tonight, with another behind it', { cycle: { ...emptyCycle(), active: leg({ windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs }), pendingLegs: [leg({})] } }, no('an earlier charge has still to run')],
  ['4 …with one still open before it', { cycle: { ...emptyCycle(), active: leg({ windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs }), trailing: leg({}) } }, no('an earlier charge has still to run')],
  ['4 …whose write was tried', { cycle: { ...emptyCycle(), active: leg({ windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs, applyAttemptedAtMs: NIGHT.startMs }) } }, no('an earlier charge is not finished yet')],
  ['4 a pending leg', { cycle: { ...emptyCycle(), pendingLegs: [leg({})] } }, no('an earlier charge has still to run')],
  ['4 a leg not restored', { cycle: { ...emptyCycle(), active: leg({ appliedAtMs: phx(2026, 12, 21, 0, 1), applyVerifiedAtMs: phx(2026, 12, 21, 0, 7), priorReservePct: 16 }) } }, no('an earlier charge is not finished yet')],
  ['4 a trailing leg', { cycle: { ...emptyCycle(), trailing: leg({}) } }, no('an earlier charge is not finished yet')],
  ['  nothing sized', { rec: null, backupPlan: null, costPlan: null }, no('it could not be worked out')],
  ['  another cycle', { rec: { ...GOOD.rec!, why: 'season-grace' } }, no('it could not be worked out')],
  ['  no daytime leg', { rec: { ...GOOD.rec!, cost: null } }, no('it could not be worked out')],
  ['  no backup leg', { rec: { ...GOOD.rec!, backup: null } }, no('it could not be worked out')],
  ['  the backup of another night', backup({ windowStartMs: NIGHT.startMs + 3_600_000 }), no('it could not be worked out')],
  ['5 the backup not sized', backup({ basisComplete: false }), no('the outage backup for tonight could not be worked out')],
  ['5 its plan is missing', { backupPlan: null }, no('the outage backup for tonight could not be worked out')],
  ['5 the backup charges', backup({ chargeTonight: true }), no(NEEDS)],
  ['5 the backup falls short', backup({ cushionShortfall: true }), no(NEEDS)],
  ['5 …and its cause alone', backup({ cushionShortfallCause: 'envelope' }), no(NEEDS)],
  ['5 it asks for a line', backup({ lineAskPct: 60 }), no(NEEDS)],
  ['5 a line it cannot hold', backup({ lineNotHeld: 'closeUnder' }), no(NEEDS)],
  ['5 it is cushion-only', { backupPlan: { ...GOOD.backupPlan!, cushionOnly: { refusedBy: 'x' } as never } }, no(NEEDS)],
  // A need under the smallest buy is no charge, and the low the leg states is the one with that buy: right on its line, with nothing bought under it.
  ['5 it needs less than a smallest buy', { backupPlan: { ...GOOD.backupPlan!, requiredExtraKwh: 0.4 } }, no(NEEDS)],
  ['5 what it needs is not known', { backupPlan: { ...GOOD.backupPlan!, requiredExtraKwh: null } }, no(NEEDS)],
  ['5 its low is under its line', backup({ cushionTroughSocPct: 26.5, cushionLineSocPct: 26.6 }), no(NEEDS)],
  ['5 its low is not known', backup({ cushionTroughSocPct: null }), no(NEEDS)],
  ['5 its line is not known', backup({ cushionLineSocPct: null }), no(NEEDS)],
  ['6 the daytime leg not sized', cost({ basisComplete: false }), no('it could not be worked out')],
  ['6 its plan is missing', { costPlan: null }, no('it could not be worked out')],
  ['6 its plan is of another window', { costPlan: { ...GOOD.costPlan!, window: NIGHT } }, no('it could not be worked out')],
  ['6 nothing to buy', cost({ chargeTonight: false }), no('the plan for it finds nothing to buy')],
  ['6 held for the re-entry line', { ...cost({ chargeTonight: false }), costPlan: { ...GOOD.costPlan!, middayReentryHold: { x: 1 } as never } }, no('it would not fill the battery far enough')],
  ['6 next to nothing expected', cost({ expectedBuyKwh: 0.99 }), no('the plan for it expects next to nothing to buy')],
  ['6 no expected figure', cost({ expectedBuyKwh: null }), no('the plan for it expects next to nothing to buy')],
  ['6 it falls short of the outage reserve', cost({ cushionShortfall: true }), no('the daytime charge could not hold the outage reserve')],
  ['6 it asks for a line', cost({ lineAskPct: 60 }), no('the daytime charge could not hold the outage reserve')],
  ['6 it is cushion-only', { costPlan: { ...GOOD.costPlan!, cushionOnly: { refusedBy: 'x' } as never } }, no('the daytime charge could not hold the outage reserve')],
  ['6 it would not arm', cost({ wouldArm: false, disposition: "would not arm — a prior night's reserve write is unresolved" }), no("a prior night's reserve write is unresolved")],
  ['7 the solar figures of an earlier day', cost({ panelPvAsOfDay: '2026-12-20' }), no('its solar figures are from an earlier day')],
  ['7 …of the backup leg', backup({ panelPvAsOfDay: '2026-12-20' }), no('its solar figures are from an earlier day')],
  ['8 nothing to say', { spoken: null }, no('it could not be announced in full')],
  ['8 too long to say', { spoken: { en: 'x'.repeat(MAX_SPOKEN_ADVISORY_CHARS), es: 'y' } }, no('it could not be announced in full')],
  ['9 no proof', { ledger: [] }, no('no charge of 9 kWh or more was measured in the last 21 days')],
  ['10 the arm refuses', { armRefusal: 'the panel reads no grid' }, no('the panel reads no grid')],
];

test('the log says what is missing where the leg itself says "no buy needed"', () => {
  const why = (o: Partial<In>): string | null => { const r = middayEveningRule({ ...full(GOOD), ...o }); return r.midday ? null : r.why; };
  assert.equal(why({ backupPlan: { ...GOOD.backupPlan!, requiredExtraKwh: 0.4 } }), `${NEEDS} (the backup is 0.4 kWh short, less than the smallest buy)`);
  assert.match(why({ backupPlan: { ...GOOD.backupPlan!, requiredExtraKwh: null } })!, /\(backup: /);
  assert.match(why({ ...backup({ chargeTonight: true, disposition: 'would arm' }), backupPlan: { ...GOOD.backupPlan!, requiredExtraKwh: 12 } })!, /\(backup: would arm\)$/);
});

test('★★★ M2 one row a condition: the first that fails is the reason, in one sentence that names the day', () => {
  const base = full(GOOD);
  for (const [name, broken, line] of ROWS) {
    const r = middayEveningRule({ ...base, ...broken });
    assert.equal(r.midday, false, name);
    assert.equal((r as { line: string | null }).line, line, name);
    assert.ok((r as { why: string }).why.length > 0, name);
  }
  // This evening's own solar figures, on both legs: condition 7 holds.
  assert.deepEqual(middayEveningRule({ ...base, rec: { ...GOOD.rec!, backup: { ...GOOD.rec!.backup!, panelPvAsOfDay: DAY }, cost: { ...GOOD.rec!.cost!, panelPvAsOfDay: DAY } } }), { midday: true });
  // Exactly a kWh is a charge; exactly the limit is spoken; a low exactly on the line holds.
  assert.deepEqual(middayEveningRule({ ...base, ...cost({ expectedBuyKwh: 1 }) }), { midday: true });
  assert.deepEqual(middayEveningRule({ ...base, spoken: { en: 'x'.repeat(MAX_SPOKEN_ADVISORY_CHARS - 1), es: 'y' } }), { midday: true });
  assert.deepEqual(middayEveningRule({ ...base, ...backup({ cushionTroughSocPct: 26.6, cushionLineSocPct: 26.6 }) }), { midday: true });
});

test('★★★ M2b an earlier charge that is over leaves the evening free: restored and read back, cancelled, or never written', () => {
  const base = full(GOOD);
  const done = { appliedAtMs: phx(2026, 12, 21, 0, 1), applyVerifiedAtMs: phx(2026, 12, 21, 0, 7), priorReservePct: 16, revertedAtMs: phx(2026, 12, 21, 5), revertVerifiedAtMs: phx(2026, 12, 21, 5, 6) };
  for (const [name, active] of [
    ['restored', leg(done)],
    ['cancelled before its write', leg({ cancelled: true })],
    ['its window passed unwritten', leg({ missedApplyPushedAtMs: phx(2026, 12, 21, 1) })],
    // Saturday's evening armed Sunday night's window: Sunday's plan replaces or cancels it, whichever charge it makes. It was "an earlier charge has
    // still to run" in the same minute as the log said it was superseded, and no Sunday could plan Monday's daytime charge.
    ["Saturday's, for this very night", leg({ day: '2026-12-19', windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs })],
  ] as const) assert.deepEqual(middayEveningRule({ ...base, cycle: { ...emptyCycle(), active } }), { midday: true }, name);
});

test('★★★ M2c the push of a charge on record, said again after a restart, is the one that announced it', () => {
  const a = middayEveningDecision(GOOD).arm!;
  const back = coerceMiddayShadowRecord(JSON.parse(JSON.stringify(a.rec)))!;
  assert.deepEqual(middayPlanPush(back, GOOD.model, GOOD.liveReservePct), a.push, 'word for word, from the record on file');
  assert.match(middayPlanPush(back, GOOD.model, null)!.body, /leaves the backup reserve as it is\./, 'the panel not read yet');
  assert.equal(middayPlanPush({ ...back, cost: null }, GOOD.model, 16), null, 'a record with no daytime charge');
});

test('★★ M2d a charge the options withdraw: the message names every option that asks for one', () => {
  for (const again of [true, false]) {
    const m = middayDroppedMessage({ when: 'Tuesday 10am–3pm', again });
    assert.match(m.body, /\(ARB_COST_WINDOW, ARB_OBJECTIVE, ARB_COST_MAX_SOC_PCT, NIGHT_CHARGE_MODE\), so the Tuesday 10am–3pm charge does not run and the reserve is unchanged\. /);
    assert.match(m.body, again ? /This evening's plan is made again\.$/ : /No charge is armed before the next evening plan\.$/);
  }
  // Its raise was ordered before the option went, and the cloud never confirmed it: "unchanged" would be a guess.
  const ordered = middayDroppedMessage({ when: 'Tuesday 10am–3pm', again: false, orderedPriorPct: 16 }).body;
  assert.ok(ordered.endsWith(' so the Tuesday 10am–3pm charge does not run. The raise of its reserve was ordered already and the EcoFlow cloud has not confirmed it: if the panel took it, '
    + 'the reserve goes back to 16%. No charge is armed before the next evening plan.'), ordered);
  assert.doesNotMatch(ordered, /unchanged/);
});

test('★★★ M3 evenings with nothing to miss say nothing: no super off-peak window tomorrow, or the option unset', () => {
  const g = (nowMs: number, o: object = {}) => middayEveningGate({ ...GOOD, nowMs, ...o });
  for (const [name, nowMs] of [
    ['Friday', phx(2026, 12, 18, 21, 30)], ['Saturday', phx(2026, 12, 19, 21, 30)],
    ["Christmas Eve's eve (12-24 is billed as a holiday)", phx(2026, 12, 23, 21, 30)], ["New Year's Eve's eve", phx(2026, 12, 30, 21, 30)],
    ['a July evening', phx(2026, 7, 14, 21, 30)],
  ] as const) {
    const r = g(nowMs);
    assert.deepEqual([r?.midday, r?.line], [false, null], name);
    // …whatever else is missing: nothing is said of options on a day that has no daytime window.
    assert.equal(g(nowMs, { cfg: shadowCycleConfig('resilience', 50), mode: 'advisory', failed: 'x' })?.line, null, `${name}, unset options`);
  }
  assert.equal(g(NOW, { cfg: { costWindow: 'overnight', objective: 'cost', costMaxSocPct: 90 } })?.line, null, 'the option unset');
  assert.equal(g(NOW), null, 'Monday 12-21: sized');
  // Sunday: the window is Monday's, by its name. The first week of the season: billed at the summer rates still.
  assert.equal(g(phx(2026, 12, 20, 21, 30)), null);
  assert.match(g(phx(2026, 12, 20, 21, 30), { mode: 'advisory' })!.line!, /^No daytime charge is planned for Monday: /);
  assert.equal(g(phx(2026, 10, 5, 21, 30))?.line, no('the utility still bills these days at the summer rates'));
  // The holiday's own evening: Friday 12-25's next window is Monday's, out of the scan.
  assert.equal(g(phx(2026, 12, 25, 21, 30))?.line, null);
});

test('★★ M4 the proof: a measured charge of ours of 9 kWh or more, on one of the last 21 evenings', () => {
  const row = (o: object = {}) => [{ plan_date: '2026-12-18', actuated: 1, delivered_kwh: 18.2, delivered_basis: DELIVERED_BASIS, ...o }];
  assert.equal(MIDDAY_PROOF_DAYS, 21);
  assert.equal(MIDDAY_PROOF_KWH, 9);
  assert.equal(chargeMeasuredLately(row(), DAY), true);
  assert.equal(chargeMeasuredLately(row({ delivered_kwh: 9 }), DAY), true);
  assert.equal(chargeMeasuredLately(row({ delivered_kwh: 8.99 }), DAY), false);
  assert.equal(chargeMeasuredLately(row({ plan_date: '2026-11-30' }), DAY), true, '21 evenings back');
  assert.equal(chargeMeasuredLately(row({ plan_date: '2026-11-29' }), DAY), false, '22 evenings back');
  assert.equal(chargeMeasuredLately(row({ actuated: 0 }), DAY), false, 'a write the panel never took');
  assert.equal(chargeMeasuredLately(row({ actuated: null }), DAY), false);
  assert.equal(chargeMeasuredLately(row({ delivered_basis: 'import-minus-load' }), DAY), false, 'an estimate is not a measurement');
  assert.equal(chargeMeasuredLately(row({ delivered_kwh: null }), DAY), false);
  assert.equal(chargeMeasuredLately([], DAY), false);
  // Over the turn of the year and of a month with 28 days.
  assert.equal(chargeMeasuredLately(row({ plan_date: '2026-12-20' }), '2027-01-10'), true);
  assert.equal(chargeMeasuredLately(row({ plan_date: '2026-12-19' }), '2027-01-10'), false);
  assert.equal(chargeMeasuredLately(row({ plan_date: '2027-02-15' }), '2027-03-08'), true);
  assert.equal(chargeMeasuredLately(row({ plan_date: '2027-02-14' }), '2027-03-08'), false);
});

test('★★★ M5 no evening with a condition broken arms, alone or beside another', () => {
  const base = full(GOOD);
  for (const [a, x] of ROWS.entries()) for (const [b, y] of ROWS.entries()) {
    if (b < a || (x[1].rec != null && y[1].rec != null)) continue; // two rows that each replace the record: the later would hide the first
    const both = { ...base, ...y[1], ...x[1] };
    const r = middayEveningRule(both);
    assert.equal(r.midday, false, `${x[0]} + ${y[0]}`);
    // The decision builds its own notice (condition 8): the rows that hand one in are the rule's alone.
    if (![x, y].every(([n]) => n.startsWith('8'))) assert.equal(middayEveningDecision(both).arm, null, `${x[0]} + ${y[0]}`);
  }
});

/* ══ M6 — the night without a charge comes to need one ═══════════════════ */

const STOOD = { reason: 'the Tuesday 10am–3pm charge is planned in its place', windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs, standDown: true as const };
/** The night's plan, worked out again: as the evening saw it, unless a row says otherwise. */
const later = (o: object = {}) => ({ window: { ...NIGHT }, basisComplete: true, requiredExtraKwh: 0, cushionShortfall: false, baselineMinSocPct: 32.2, cushionLineSocPct: 26.59, ...o }) as never;
const AT_TWO = NIGHT.startMs + 3 * 3_600_000;

test('★★★ M6 a stood-down night whose plan no longer holds what the evening said of it: told once, on the plan of that very window', () => {
  const due = (o: object = {}, rec: object | null = STOOD, mode: NightChargeMode = 'auto', nowMs = AT_TWO) => standDownNeedDue(rec as never, later(o), mode, nowMs);
  const LOW = { baselineMinSocPct: 13.3 };
  // The evening's question: the whole house without the grid until the next overnight window, nothing bought, against the outage line. The plan itself needs nothing
  // at the window's close (`requiredExtraKwh` 0): asked that alone, the watch was silent down to a projected low of 10%.
  assert.deepEqual(due(LOW), { reason: STOOD.reason, windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs, untilDay: 'Tuesday', lowPct: 13.3, linePct: 26.59 });
  assert.equal(due(), null, 'the ordinary night: nothing');
  assert.equal(STAND_DOWN_LOW_PTS, 3);
  assert.equal(due({ baselineMinSocPct: 23.6 }), null, 'a projection moves by a point or two from one half hour to the next');
  assert.equal(due({ baselineMinSocPct: 23.5 })?.lowPct, 23.5);
  assert.equal(due({ baselineMinSocPct: 0 })?.lowPct, 0);
  assert.equal(due({ baselineMinSocPct: null }), null);
  assert.equal(due({ ...LOW, cushionLineSocPct: null }), null);
  // A plan with no solar forecast walks the next day without any sun: its low says nothing of the evening's question.
  assert.equal(due({ ...LOW, cushionOnly: { refusedBy: 'x' } }), null);
  // An outage of a few hours at the window's close, which every plan answers: with no figures of its own.
  const plain = { lowPct: null, linePct: null };
  const figures = (o: object) => { const d = due(o); return d == null ? null : { lowPct: d.lowPct, linePct: d.linePct }; };
  assert.equal(STAND_DOWN_NEED_KWH, 1);
  assert.deepEqual(figures({ requiredExtraKwh: 1 }), plain, 'a kilowatt hour is a need');
  assert.equal(due({ requiredExtraKwh: 0.99 }), null, 'less is none');
  assert.equal(due({ requiredExtraKwh: null }), null);
  assert.deepEqual(figures({ cushionShortfall: true }), plain, 'its line out of reach in what is left of the window');
  assert.deepEqual(figures({ ...LOW, cushionOnly: { refusedBy: 'x' }, requiredExtraKwh: 8.9 }), plain);
  assert.deepEqual(figures({ ...LOW, requiredExtraKwh: 8.9, cushionShortfall: true }), { lowPct: 13.3, linePct: 26.59 }, "the evening's own figures where there are any");
  // Not on a plan without its figures, on another window's, past the close, in a mode that writes nothing, or twice.
  assert.equal(due({ ...LOW, basisComplete: false }), null);
  assert.equal(due({ ...LOW, window: { startMs: NIGHT.startMs + 86_400_000, endMs: NIGHT.endMs + 86_400_000 } }), null);
  assert.equal(due({ ...LOW, window: null }), null);
  assert.equal(due(LOW, STOOD, 'auto', NIGHT.endMs), null);
  assert.ok(due(LOW, STOOD, 'auto', NIGHT.endMs - 1));
  assert.equal(due(LOW, STOOD, 'advisory'), null);
  assert.equal(due(LOW, { ...STOOD, needSaid: true }), null, 'once a window');
  assert.ok(due(LOW, { ...STOOD, needSaid: false }), 'it did not get through: said by the plan worked out next');
  assert.equal(due(LOW, { ...STOOD, standDown: undefined }), null, 'a refused arm has warnings of its own');
  assert.equal(due(LOW, null), null);
  assert.equal(standDownNeedDue(STOOD, null, 'auto', AT_TWO), null);
});

test('★★★ M6b what it says: the figures it has, that nothing charges tonight and why, and what a person can still do', () => {
  const say = (o: object = {}) => buildStandDownNeed({ reason: STOOD.reason, atText: '2:05 AM', untilDay: 'Tuesday', lowPct: 13.3, linePct: 26.59, poolPct: 41.2, closeText: '5:00 AM', ...o });
  const m = say();
  assert.deepEqual([m.severity, m.dedupId], ['warning', STAND_DOWN_NEED_CARD]);
  assert.equal(m.title, 'Night-charge: the outage backup has run short on a night without a charge');
  assert.equal(m.body, 'Worked out again at 2:05 AM, the battery (it reads 41.2%) would not stay above the outage line until Tuesday night if the grid were lost: its lowest is projected at ~13%, and the line is ~27%. '
    + 'No charge runs tonight: the Tuesday 10am–3pm charge is planned in its place. '
    + 'Charge Now switched on by hand in the EcoFlow app can still lift the pool tonight; switch it off again by ~5:00 AM.');
  assert.ok(say({ poolPct: null }).body.startsWith('Worked out again at 2:05 AM, the battery would not stay above the outage line until Tuesday night '));
  assert.ok(say({ lowPct: null, linePct: null }).body.startsWith('Worked out again at 2:05 AM, the battery (it reads 41.2%) holds less than an outage would need. No charge runs tonight: '));
});

test('★★★ M6e the warning is taken down by the plan that needs nothing again, and not by a point or two', () => {
  const SAID = { ...STOOD, needSaid: true };
  const over = (o: object = {}, rec: object | null = SAID, mode: NightChargeMode = 'auto', nowMs = AT_TWO) => standDownNeedOver(rec as never, later(o), mode, nowMs);
  assert.equal(over(), true);
  assert.equal(over({}, { ...STOOD, needSaid: false }), true, 'one the phone did not get: its card stands all the same');
  assert.equal(over({}, STOOD), false, 'nothing was said');
  assert.deepEqual([32, 26.59, 26.58, 23.6, 23.5].map((baselineMinSocPct) => over({ baselineMinSocPct })), [true, true, false, false, false], 'from the line up; said from three points under it');
  const next = { window: { startMs: NIGHT.startMs + 86_400_000, endMs: NIGHT.endMs + 86_400_000 } };
  for (const o of [{ requiredExtraKwh: 1 }, { cushionShortfall: true }, { basisComplete: false }, { cushionOnly: { refusedBy: 'x' } }, { baselineMinSocPct: null }, { cushionLineSocPct: null }, { window: null }, next]) {
    assert.equal(over(o), false, JSON.stringify(o));
  }
  assert.equal(over({}, SAID, 'advisory'), false);
  assert.deepEqual([NIGHT.endMs - 1, NIGHT.endMs].map((t) => over({}, SAID, 'auto', t)), [true, false]);
  assert.equal(over({}, { ...SAID, standDown: undefined }), false);
  assert.equal(over({}, null), false);
  assert.equal(standDownNeedOver(SAID, null, 'auto', AT_TWO), false);
});

test('★★★ M6g a car that is charging is counted with what it is still expected to take, and that once', () => {
  const ev: NightEvCommit = { p90SessionKwh: 26, chargeStartMs: phx(2026, 12, 21, 22), sessionCount: 11 };
  const live = (projectedRemainingHours: number, consumedKwh = 6, watts = 10_400) => ({ watts, consumedKwh, projectedRemainingHours });
  const nowMs = phx(2026, 12, 21, 22, 35);
  const rest = (l: ReturnType<typeof live> | null | undefined, t = nowMs, e = ev) => restOfCarSession(e, l, t, NIGHT.endMs);
  assert.deepEqual(rest(live(0.5)), { ...ev, p90SessionKwh: 5.2, rest: true });
  assert.deepEqual(rest(live(6)), { ...ev, rest: true }, 'never more than the whole');
  for (const none of [null, undefined]) assert.deepEqual(rest(none), ev, 'none is running: the next one counts whole');
  const unknown = { ...ev, p90SessionKwh: null };
  assert.deepEqual(rest(live(0.5), nowMs, unknown), unknown);
  // A large one has 20 kWh to go, 1 h 55 min: from 2:35 AM on it would last past 4:30, and the plan of about then is the last that sees the car.
  assert.deepEqual([[2, 34], [2, 35], [4, 59]].map(([h, m]) => rest(live(0.5), phx(2026, 12, 22, h!, m)).p90SessionKwh), [5.2, 20, 20]);
  assert.deepEqual([[4, 20, 40], [4, 59, 40], [4, 59, 27], [4, 59, 25.9]].map(([h, m, had]) => Math.round(rest(live(0.1, had), phx(2026, 12, 22, h!, m)).p90SessionKwh! * 100)), [104, 104, 104, 104], 'one that has had that much, or more: the least that is counted');
  // By the real planner: 80% at ten, an ordinary charge of 13 kWh, and the plan of 22:35 in the middle of it.
  const planAt = (t: number, socPct: number, e: NightEvCommit, inForecast: number[] = []) => {
    const deps = depsOf({ nowMs: t, socPct });
    // The day's forecast begins at the next hour, and carries a running charge in whole hours (analytics.evLoadByHour), at its P90 factor.
    deps.bandHours = deps.bandHours.filter((h) => h.ts > t).map((h) => (inForecast.includes(h.ts) ? { ...h, loadP90W: h.loadP90W + 14_040, embeddedEvW: 14_040 } : h));
    return computeNightChargePlan(buildNightChargeInputs({ ...deps, ev: e }));
  };
  assert.notEqual(standDownShort(planAt(nowMs, 73, ev)), null, 'what it had taken already was counted again');
  assert.equal(standDownShort(planAt(nowMs, 73, rest(live(0.7)))), null);
  // Counted once: the lowest level falls by what it still takes, through the packs' discharge, and by no more: not in the hour in progress and again in the next ones,
  // and not beside the hours the forecast has put the same charge in.
  const NO_CAR: NightEvCommit = { p90SessionKwh: null, chargeStartMs: null, sessionCount: 11 };
  const pts = (kwh: number): number => (kwh / 0.94 / 92.16) * 100;
  for (const [h, m] of [[22, 5], [22, 35], [22, 55], [23, 5], [1, 20], [4, 10]] as const) for (const hours of [0.3, 1.2, 1.7]) {
    const t = phx(2026, 12, h < 12 ? 22 : 21, h, m), next = Math.ceil(t / 3_600_000) * 3_600_000;
    const kwh = 10.4 * hours;
    const e: NightEvCommit = { ...ev, p90SessionKwh: kwh, chargeStartMs: next - 3_600_000, rest: true };
    const none = planAt(t, 90, NO_CAR).baselineMinSocPct!;
    for (const inForecast of [[], [next, next + 3_600_000, next + 2 * 3_600_000]]) {
      const low = planAt(t, 90, e, inForecast).baselineMinSocPct!;
      assert.ok(Math.abs(none - low - pts(kwh)) < 0.15, `${h}:${m}, ${kwh.toFixed(1)} kWh to go${inForecast.length > 0 ? ', and in the forecast' : ''}: ${none} → ${low}, wanted ${pts(kwh).toFixed(1)} less`);
    }
  }
  // Another charge that the forecast expects, later in the night, stays in it.
  const t = phx(2026, 12, 21, 22, 35), later = phx(2026, 12, 22, 3);
  const one = { ...ev, p90SessionKwh: 5.2, rest: true } as const;
  assert.ok(planAt(t, 90, one).baselineMinSocPct! - planAt(t, 90, one, [phx(2026, 12, 21, 23), later]).baselineMinSocPct! > pts(14), 'not taken out with the running one');
  // index.ts: only in the plans of a window left without a charge, until that window is over.
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const a = src.indexOf('function carOfTonight(');
  const js = ts.transpileModule(src.slice(a, src.indexOf('\n}\n', a) + 3), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const counted = (armRefused: object | null, now = AT_TWO, lastNotifyDay = '2026-12-21'): number | null => {
    // eslint-disable-next-line no-new-func
    const run = new Function('readNightChargeLatch', 'restOfCarSession', 'Date', 'siteYmd', `${js}\nreturn carOfTonight;`)(() => ({ lastNotifyDay, armRefused }), restOfCarSession, { now: () => now }, siteYmd) as (e: NightEvCommit, l: object) => NightEvCommit;
    return run(ev, live(0.5)).p90SessionKwh;
  };
  const { standDown: _s, ...refused } = STOOD;
  assert.deepEqual([counted(STOOD), counted(STOOD, NIGHT.endMs - 1), counted(STOOD, NIGHT.endMs), counted(refused), counted(null)], [5.2, 20, 26, 26, 26]);
  assert.equal(counted(STOOD, AT_TWO, '2026-12-20'), 26, 'v1.229.1: stood down by the evening before, which waits: its own evening counts the whole car');
});

test('★★★ M6d the web card marks the very nights the warning goes out for', () => {
  let short = 0;
  for (const low of [null, 0, 13.3, 23.5, 23.59, 23.6, 26.59, 32]) for (const line of [null, 26.59]) for (const need of [null, 0, 0.99, 1, 8.9]) {
    for (const cushionShortfall of [false, true]) for (const cushionOnly of [undefined, { refusedBy: 'x' }]) {
      const p = { baselineMinSocPct: low, cushionLineSocPct: line, requiredExtraKwh: need, cushionShortfall, cushionOnly } as never;
      assert.equal(cardShort(p) != null, standDownShort(p) != null, JSON.stringify(p));
      if (standDownShort(p) != null) short++;
    }
  }
  assert.ok(short > 100 && short < 300, String(short));
});

test('★★★ M6f the solar basis of the evening is on the daytime charge\'s record, for a latch written without the evening\'s plan', () => {
  const NIGHT_WINDOW = { windowStartMs: NIGHT.startMs, windowEndMs: NIGHT.endMs };
  assert.deepEqual(middayEveningDecision(GOOD).arm!.rec.stoodDown, NIGHT_WINDOW, 'none known, none said');
  for (const tonightBasis of ['planning', 'published'] as const) {
    const { rec } = middayEveningDecision({ ...GOOD, tonightBasis }).arm!;
    assert.deepEqual(rec.stoodDown, { ...NIGHT_WINDOW, basis: tonightBasis });
    assert.deepEqual(coerceMiddayShadowRecord(JSON.parse(JSON.stringify(rec)))!.stoodDown, rec.stoodDown, 'read back from the file');
    assert.deepEqual(middayLatchRecord({ tonight: rec.stoodDown!, standDownReason: 'x' }, null), { reason: 'x', ...NIGHT_WINDOW, standDown: true });
    // As the plans of the night read it.
    const pv = standDownPv(DAY, rec.stoodDown!);
    const read = (latch: typeof pv) => latchedPvBasis({ lastNotifyDay: DAY, pv: latch, noDecision: false, recorded: true, ...NIGHT_WINDOW, nowMs: AT_TWO, planDate: DAY, armed: { day: null, windowStartMs: null, standing: false } })?.basis;
    assert.deepEqual([read(pv), read(null)], [tonightBasis, 'published']);
  }
  const odd = { ...JSON.parse(JSON.stringify(GOOD.rec)), live: true, stoodDown: { ...NIGHT_WINDOW, basis: 'x' } };
  assert.deepEqual(coerceMiddayShadowRecord(odd)!.stoodDown, NIGHT_WINDOW);
  assert.equal(standDownPv(DAY, NIGHT_WINDOW), null);
});

test('★★ M6c the mark that it was said is read back from the file, beside a stood-down window only', () => {
  const back = (o: object) => coerceArmRefusalRecord(JSON.parse(JSON.stringify(o)));
  assert.deepEqual(back({ ...STOOD, needSaid: true }), { ...STOOD, needSaid: true });
  assert.deepEqual(back({ ...STOOD, needSaid: false }), { ...STOOD, needSaid: false });
  assert.deepEqual(back(STOOD), STOOD);
  assert.deepEqual(back({ ...STOOD, needSaid: 'yes' }), STOOD);
  const { standDown: _s, ...refused } = STOOD;
  assert.deepEqual(back({ ...refused, needSaid: true }), refused);
  assert.equal(servedStandDown({ ...STOOD, needSaid: true }, later(), 'auto', AT_TWO), STOOD.reason, 'the card goes on saying why the night has none');
});

test('★★ the module reads no clock, file, option or panel, and sends nothing', () => {
  const src = readFileSync(new URL('../src/middayEvening.ts', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
  for (const banned of ['Date.now(', 'new Date()', 'process.env', 'option(', 'readFile', 'writeFile', 'sendNotification', 'announce(', 'setBackupReserveSoc', 'persist', 'setLatest', 'await ']) {
    assert.ok(!src.includes(banned), banned);
  }
  // Each figure it is given is judged by its own condition: the configuration is the one the chooser is asked with.
  assert.deepEqual(CFG, { costWindow: 'super_off_peak', objective: 'cost', costMaxSocPct: 90 });
});

test('★★★ M7 the night entities on a night left without a charge: off and without figures for that window until it closes, and only where it was left on purpose', () => {
  const arm = middayEveningDecision(GOOD).arm!;
  const left = middayLatchRecord(arm, null);
  const plan = { window: { ...GOOD.overnight!.window!, startMs: NIGHT.startMs, endMs: NIGHT.endMs } };
  const none = {
    night_charge_target_soc_percent: null, night_charge_expected_soc_percent: null, night_charge_buy_kwh: null, night_charge_expected_buy_kwh: null,
    charge_tonight: false, night_charge_role: null,
  };
  for (const t of [NOW, NIGHT.startMs, NIGHT.endMs - 1]) assert.deepEqual(overnightStandDownFields(left, plan, t), none, new Date(t).toISOString());
  assert.deepEqual(overnightStandDownFields(left, plan, NIGHT.endMs), {}, 'over');
  // The plan worked out from that morning on is the next night's: that one charges.
  const next = { window: { ...plan.window, startMs: NIGHT.startMs + 24 * 3600_000, endMs: NIGHT.endMs + 24 * 3600_000 } };
  assert.deepEqual(overnightStandDownFields(left, next, NIGHT.startMs), {});
  assert.deepEqual(overnightStandDownFields(left, { window: null }, NOW), {});
  // An evening whose charge could not be announced is a refusal, with figures of its own.
  const refused = middayLatchRecord(arm, 'nobody could be told');
  assert.deepEqual([overnightStandDownFields(refused, plan, NOW), overnightStandDownFields(null, plan, NOW)], [{}, {}]);
  try {
    for (const [rec, is] of [[left, left], [refused, null], [undefined, null]] as const) { setNightStandDownSource(() => rec); assert.equal(getNightStandDown(), is); }
  } finally { setNightStandDownSource(() => null); }
});

test('★★★ M7b the evening\'s row: the daytime plan as such, tonight\'s window with the walk that needed nothing there; emptied when the evening is planned again', () => {
  const b = GOOD.rec!.backup!;
  const row = middayRowColumns(middayEveningDecision(GOOD).arm!.rec, 1234);
  assert.deepEqual(row, {
    window_kind: 'super_off_peak', next_recharge_ms: 1234, backup_window_start_ms: b.windowStartMs, backup_window_end_ms: b.windowEndMs,
    backup_cushion_trough_soc_pct: b.cushionTroughSocPct, backup_cushion_line_soc_pct: b.cushionLineSocPct,
    backup_arm_disposition: 'not needed: the outage backup for the night held with nothing bought',
  });
  assert.deepEqual(Object.keys(MIDDAY_ROW_CLEARED).sort(), Object.keys(row).sort(), 'every one of them');
  const { window_kind: kind, ...rest } = MIDDAY_ROW_CLEARED;
  assert.equal(kind, 'overnight');
  assert.ok(Object.values(rest).every((v) => v === null));
});
