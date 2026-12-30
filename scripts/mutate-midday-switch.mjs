#!/usr/bin/env node
/**
 * mutate-midday-switch.mjs — v1.228.0: ARB_COST_WINDOW=super_off_peak. An evening arms tomorrow's 10:00–15:00 charge in place of tonight's when
 * every condition of the rule holds (middayEvening.ts), and tonight's as always when one does not. One charge an evening, never two; a charge
 * that is called off, by a person, by the options or by the reserve set back in the app, is over at once and everything it wrote goes back.
 *
 *   Rule      R-i..R-xxiv   (middayEvening.ts: each condition, and what it reads)
 *   Evening   J-i..J-xi     (index.ts: the sizing, the choice, the arm, the push, the latch, the row, the fault)
 *   Called off O-i..O-xi    (index.ts: the cancel's records, the option taken away, the restart between two records)
 *   By hand   H-i..H-vi     (nightChargeActuator.reserveReading, and what the driver makes of it)
 *   Served    S-i..S-ix     (the night's and the day's entities, the status)
 *   Words     W-i..W-vi     (chargeText.ts, chargeCycle.cancelLeg)
 *   Card      C-i..C-xiv    (NightChargeCard.tsx, nightChargeText.ts)
 *   No margin N-i..N-xiv    (v1.229.0: the outage cushion at 0 hours, everywhere it is read)
 *
 *   node scripts/mutate-midday-switch.mjs [--only <id prefix>]
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const ME = resolve(REPO, 'server/src/middayEvening.ts');
const IDX = resolve(REPO, 'server/src/index.ts');
const ACT = resolve(REPO, 'server/src/nightChargeActuator.ts');
const NCA = resolve(REPO, 'server/src/nightChargeAdvisor.ts');
const MS = resolve(REPO, 'server/src/middayShadow.ts');
const CT = resolve(REPO, 'server/src/chargeText.ts');
const CC = resolve(REPO, 'server/src/chargeCycle.ts');
const CW = resolve(REPO, 'server/src/chargeWindows.ts');
const WEBTXT = resolve(REPO, 'web/src/cards/nightChargeText.ts');
const WEBCARD = resolve(REPO, 'web/src/cards/NightChargeCard.tsx');
/** Every test that guards these mutants but the one that plays whole evenings, nights and days through index.ts: that takes minutes, and is run for the
 *  faults of index.ts alone. */
const FAST = [
  'test/middayEvening.test.ts',
  'test/middayLeg.test.ts',
  'test/middayCard.test.ts',
  'test/middayAnnounce.test.ts',
  'test/middayShadow.test.ts',
  'test/eveningNotice.test.ts',
  'test/chargeCycle.test.ts',
  'test/nightChargeWriteNote.test.ts',
];
const NONE = ['test/floorOnlyEvening.test.ts', 'test/middayEvening.test.ts'];
const DAYS = [...FAST, 'test/middayNightAndDay.test.ts'];

const MUTANTS = [
  /* ── the rule ── */
  {
    id: 'R-i. ★★★ an evening in advisory mode passes',
    file: ME, tests: FAST,
    find: "  if (i.mode === 'advisory') return no('the night charge only advises, so nothing is written to the panel');",
    to: '  /* MUTANT */',
    why: 'The push says "SUPERVISED: at 10:00 AM the backup reserve is held at 50%" and nothing is ever written.',
  },
  {
    id: 'R-ii. ★★ another cheap period in the options is not looked at',
    file: ME, tests: FAST,
    find: "  if (i.cheapPeriodPinned) return no('another cheap period is set (NIGHT_CHARGE_CHEAP_PERIOD)');",
    to: '  /* MUTANT */',
    why: 'The overnight plan is then sized for another window than the night the backup is asked about.',
  },
  {
    id: 'R-iii. ★★ rates nobody confirmed are compared',
    file: ME, tests: FAST,
    find: "  if (!i.model.ratesConfirmed) return no('the rates in the options are not confirmed');",
    to: '  /* MUTANT */',
    why: 'A placeholder rate decides where the house buys.',
  },
  {
    id: 'R-iv. ★★ the first days of the season count as winter already',
    file: ME, tests: FAST,
    find: "  if (cal.why === 'season-grace') return no('the utility still bills these days at the summer rates');",
    to: '  /* MUTANT */',
    why: 'The first week of October is billed at the off-peak rate in the daytime: the charge costs more than the night it replaces.',
  },
  {
    id: 'R-v. ★★★ a missing rate is no obstacle',
    file: ME, tests: FAST,
    find: "  if (!fin(daytime.centsPerKwh) || !fin(overnight)) return no('the options hold no rate for the daytime or the overnight window');",
    to: '  /* MUTANT */',
    why: 'The veto compares only what is there: with one rate missing the evening moves its charge on no figure at all.',
  },
  {
    id: 'R-vi. ★★★ an evening that failed after it had passed tries the daytime charge again',
    file: ME, tests: FAST,
    find: "  if (i.failed != null) return no('the first attempt this evening failed', i.failed);",
    to: '  /* MUTANT */',
    why: 'The same fault meets the same evening every minute until the cutoff, and neither charge is armed.',
  },
  {
    id: 'R-vii. ★★★ a plan whose figures are incomplete is good enough',
    file: ME, tests: FAST,
    find: "  if (n == null || n.window == null || !n.basisComplete) return no(\"the figures for tonight's plan are incomplete\", n?.basisBlockedBy ?? (n == null ? 'no overnight plan' : null));",
    to: "  if (n == null || n.window == null) return no(\"the figures for tonight's plan are incomplete\", 'no overnight plan'); /* MUTANT */",
    why: 'The night is called safe on a walk with hours missing from it.',
  },
  {
    id: 'R-viii. ★★★ an evening with no solar forecast passes',
    file: ME, tests: FAST,
    find: '  if (n.cushionOnly != null) return no("tonight\'s plan has no solar forecast it can rely on", \'the overnight plan is cushion-only\');',
    to: '  /* MUTANT */',
    why: 'The cushion-only plan exists because nothing is known of tomorrow: the evening least fit to leave without a charge.',
  },
  {
    id: 'R-ix. ★★★ a night whose outage line is asked for, or not reached, passes',
    file: ME, tests: FAST,
    find: "  if (n.forceChargeLine != null || n.cushionShortfall || n.cushionShortfallCause != null) return no(NEEDS_CHARGE_TONIGHT, 'the overnight plan asks for an outage line, or falls short of it');",
    to: '  /* MUTANT */',
    why: "Tonight's own plan says the pack does not cover an outage, and the night is left without a charge.",
  },
  {
    id: 'R-x. ★★★ an earlier charge still to run, or still open, is written over',
    file: ME, tests: FAST,
    find: '  if (!replaced && (!alone || !legResolved(a, i.nowMs, i.liveReservePct))) {',
    to: '  if ((false as boolean) && !replaced) { /* MUTANT */',
    why: 'A reserve that charge raised is the record that would restore it: the raise then stands for good.',
  },
  {
    id: 'R-xi. ★★★ the backup leg wants a charge and the night is left without one',
    file: ME, tests: FAST,
    find: '  if (b.chargeTonight || !nothingBought || lineOpen(b) || i.backupPlan.cushionOnly != null || !clearsLine(b)) {',
    to: '  if (!nothingBought || lineOpen(b) || i.backupPlan.cushionOnly != null || !clearsLine(b)) { /* MUTANT */',
    why: 'The whole claim of the switch: no night that needs outage backup goes without it.',
  },
  {
    id: 'R-xii. ★★★ the lowest point of the night is not held against its line',
    file: ME, tests: FAST,
    find: '  fin(l.cushionTroughSocPct) && fin(l.cushionLineSocPct) && l.cushionTroughSocPct >= l.cushionLineSocPct;',
    to: '  true || l.cushionTroughSocPct == null; /* MUTANT */',
    why: 'A flag that is missing for another reason is all that stands between a low night and no charge.',
  },
  {
    id: 'R-xiii. ★★★ a backup that could not be sized counts as one that needs nothing',
    file: ME, tests: FAST,
    find: "  if (!b.basisComplete || i.backupPlan == null) return no('the outage backup for tonight could not be worked out', `backup: ${b.disposition}`);",
    to: '  if (i.backupPlan == null) return no(NOT_WORKED_OUT); /* MUTANT */',
    why: 'Absence of a figure is not a figure.',
  },
  {
    id: 'R-xiv. ★★ the two legs may name different nights',
    file: ME, tests: FAST,
    find: '  if (b != null && (b.windowStartMs !== n.window.startMs || b.windowEndMs !== n.window.endMs)) return no(NOT_WORKED_OUT, "the backup leg and tonight\'s plan name different windows");',
    to: '  /* MUTANT */',
    why: 'The night stood down is not the night the backup was sized for.',
  },
  {
    id: 'R-xv. ★★ next to nothing to buy is enough to raise the reserve for five hours',
    file: ME, tests: FAST,
    find: "  if (!fin(c.expectedBuyKwh) || c.expectedBuyKwh < MIDDAY_MIN_EXPECTED_KWH) return no('the plan for it expects next to nothing to buy', `cost: expected ${c.expectedBuyKwh ?? 'unknown'} kWh`);",
    to: '  /* MUTANT */',
    why: 'The house is put on the grid by day for a tenth of a kilowatt hour.',
  },
  {
    id: 'R-xvi. ★★★ a daytime charge that cannot hold the outage line after it',
    file: ME, tests: FAST,
    find: "  if (lineOpen(c) || p.cushionOnly != null) return no('the daytime charge could not hold the outage reserve', `cost: ${c.disposition}`);",
    to: '  /* MUTANT */',
    why: 'The evening after is then the low one, and nothing says so.',
  },
  {
    id: 'R-xvii. ★★ a leg the probe refused is announced',
    file: ME, tests: FAST,
    find: "  if (!c.wouldArm) return no(shadowCycleRefusal(i.rec) ?? c.disposition);",
    to: '  /* MUTANT */',
    why: 'The announcement goes out before the arm refuses it.',
  },
  {
    id: 'R-xviii. ★★ solar figures of an earlier day are good enough',
    file: ME, tests: FAST,
    find: "  if (other != null) return no('its solar figures are from an earlier day', `as of ${other}`);",
    to: '  /* MUTANT */',
    why: 'Yesterday’s sunny forecast leaves tonight without a charge before a rainy day.',
  },
  {
    id: 'R-xix. ★★ a notice too long to be spoken in full is spoken anyway',
    file: ME, tests: FAST,
    find: "  if (i.spoken == null || i.spoken.en.length + i.spoken.es.length > MAX_SPOKEN_ADVISORY_CHARS) return no('it could not be announced in full');",
    to: '  /* MUTANT */',
    why: 'The speakers refuse it, and a phone that is down then arms nothing at all.',
  },
  {
    id: 'R-xx. ★★★ no measured charge is asked for',
    file: ME, tests: FAST,
    find: '  if (!chargeMeasuredLately(i.ledger, i.day)) return no(`no charge of ${MIDDAY_PROOF_KWH} kWh or more was measured in the last ${MIDDAY_PROOF_DAYS} days`);',
    to: '  /* MUTANT */',
    why: 'The way to the panel may have been dead for a month, and the night goes without a charge on its word.',
  },
  {
    id: 'R-xxi. ★★ any measured charge is proof, however small or old',
    file: ME, tests: FAST,
    find: '    && fin(r.delivered_kwh) && r.delivered_kwh >= MIDDAY_PROOF_KWH);',
    to: '    && fin(r.delivered_kwh)); /* MUTANT */',
    why: 'A row that measured 0.2 kWh into the Cores proves nothing but noise.',
  },
  {
    id: 'R-xxii. ★★ a night the add-on wrote nothing on is proof',
    file: ME, tests: FAST,
    find: '  return rows.some((r) => r.plan_date >= from && r.actuated === 1 && r.delivered_basis === DELIVERED_BASIS',
    to: '  return rows.some((r) => r.delivered_basis === DELIVERED_BASIS /* MUTANT */',
    why: "Somebody else's charge, or one from last winter, stands in for ours.",
  },
  {
    id: "R-xxiii. ★★★ armCycle's refusal is not asked about",
    file: ME, tests: FAST,
    find: '  if (i.armRefusal != null) return no(i.armRefusal);',
    to: '  /* MUTANT */',
    why: 'The evening passes, the arm refuses, and the fault path turns a plain "no" into a failed evening.',
  },
  {
    id: 'R-xxiv. ★★ the sentence says tomorrow, and is still read on that day',
    file: ME, tests: FAST,
    find: "  const day = phxParts(cost?.kind === 'super_off_peak' ? cost.startMs : i.nowMs + 86_400_000).weekday;",
    to: "  const day = 'tomorrow'; /* MUTANT */",
    why: 'The web card shows it until the next evening: on Tuesday, tomorrow is Wednesday.',
  },
  /* ── the evening job ── */
  {
    id: 'J-i. ★★★ a sizing that fails takes the evening with it',
    file: IDX, tests: DAYS,
    find: "    return { asked: { ...asked, failed }, rec: null, backup: null, cost: null };",
    to: '    throw e; /* MUTANT */',
    why: "An error in the new part costs tonight's charge, announced and armed for a year without it.",
  },
  {
    id: 'J-ii. ★★★ a decision that fails takes the evening with it',
    file: IDX, tests: DAYS,
    find: "    d = { arm: null, line: g?.line ?? null, why: g?.why ?? failed };",
    to: '    throw e; /* MUTANT */',
    why: 'The same, one step later.',
  },
  {
    id: 'J-iii. ★★★ the comparison the shadow sizes last stands in for the backup',
    file: IDX, tests: DAYS,
    find: '      sizeLeg: (sz) => sizeShadowLeg(sz, false, (r) => { kept[sz.spec.role] ??= { ...r, nextRechargeMs: sz.nextRechargeMs }; }),',
    to: '      sizeLeg: (sz) => sizeShadowLeg(sz, false, (r) => { kept[sz.spec.role] = { ...r, nextRechargeMs: sz.nextRechargeMs }; }), /* MUTANT */',
    why: 'Option B counts on the daytime charge: a night judged by it is judged with the charge it may never get.',
  },
  {
    id: 'J-iv. ★★★ the daytime plan is armed as an overnight leg',
    file: IDX, tests: DAYS,
    find: "        role: 'cost', kind: mdArm?.kind ?? 'overnight', plan, forceChargeEnabled: forceChargeOn(), lineForceChargeEnabled: lineForceChargeOn(), nextOnPeakStartMs: armOnPeakStartMs,",
    to: "        role: 'cost', kind: 'overnight', plan, forceChargeEnabled: forceChargeOn(), lineForceChargeEnabled: lineForceChargeOn(), nextOnPeakStartMs: armOnPeakStartMs, /* MUTANT */",
    why: 'Every word, guard and record that asks for the kind of window then speaks of a night.',
  },
  {
    id: "J-v. ★★★ tonight's push goes out for tomorrow's charge",
    file: IDX, tests: DAYS,
    find: '    const msg = mdArm?.push ?? fallbackNoted(buildNightChargeMessage(plan, shape, supervisedCtx, armRefused, NIGHT_CHARGE_MODE), md?.line);',
    to: '    const msg = fallbackNoted(buildNightChargeMessage(plan, shape, supervisedCtx, armRefused, NIGHT_CHARGE_MODE), md?.line); /* MUTANT */',
    why: 'What is announced is not what is armed.',
  },
  {
    id: "J-vi. ★★★ tonight's window does not stand down",
    file: IDX, tests: DAYS,
    find: '      ...(mdArm != null ? { armRefused: middayLatchRecord(mdArm, notArmed) } : {}),',
    to: '      /* MUTANT */',
    why: 'charge_tonight stays on all night over a charge no one makes.',
  },
  {
    id: "J-vii. ★★★ the evening's row keeps tonight's plan",
    file: IDX, tests: DAYS,
    find: '    if (cost != null) recordNightPlanRow(day, arm.plan, middayRowExtras(cost.extras, fresh?.extras ?? null), middayRowColumns(arm.rec, cost.nextRechargeMs));',
    to: '    if (cost != null && day === \'\') recordNightPlanRow(day, arm.plan, cost.extras); /* MUTANT */',
    why: 'The scorer grades the night’s window for a charge that ran in the day, and measures nothing delivered.',
  },
  {
    id: 'J-viii. ★★★ the record the card and the entities read is never written',
    file: IDX, tests: DAYS,
    find: '  persistMiddayShadow(arm.rec);',
    to: '  /* MUTANT */',
    why: 'midday_charge_recommended stays off on the one day it is for.',
  },
  {
    id: 'J-ix. ★★★ an evening that failed after it had passed does not remember it',
    file: IDX, tests: DAYS,
    find: "  middayEveningMem = { day, arm: null, line: null, why: null, failed: why };\n  throw new Error(`the daytime charge was not armed (${why}); the next minute plans tonight's`);",
    to: "  throw new Error(`the daytime charge was not armed (${why}); the next minute plans tonight's`); /* MUTANT */",
    why: 'The next minute passes the rule again and meets the same fault: no charge at all that night.',
  },
  {
    id: 'J-x. ★★ why no daytime charge was planned is not said',
    file: CT, tests: FAST,
    find: "  return line == null || line === '' ? msg : { ...msg, body: `${msg.body} ${line}` };",
    to: '  return msg; /* MUTANT */',
    why: 'Weeks of falling back look like the option doing nothing.',
  },
  {
    id: 'J-xi. ★★★ the daytime plan’s own row reads as an overnight one to the scorer',
    file: ME, tests: FAST,
    find: "    window_kind: 'super_off_peak', next_recharge_ms: nextRechargeMs,",
    to: "    window_kind: 'overnight', next_recharge_ms: nextRechargeMs, /* MUTANT */",
    why: "The de-bias of the overnight buys learns from the daytime ones.",
  },
  /* ── called off ── */
  {
    id: 'O-i. ★★★ a restart between the record and the latch plans the evening again',
    file: IDX, tests: DAYS,
    find: '  if (resumeMiddayEvening(today)) return; // v1.228.0 — announced and on record, and a restart came before the latch',
    to: '  /* MUTANT */',
    why: "The announced charge is written over by tonight's, or announced a second time.",
  },
  {
    id: "O-ii. ★★★ the record of yesterday's charge closes this evening",
    file: IDX, tests: DAYS,
    find: '  if (s.day !== today || s.cancelled || !isMiddayLeg(s) || s.windowStartMs == null || s.windowEndMs == null) return false;',
    to: '  if (s.cancelled || !isMiddayLeg(s) || s.windowStartMs == null || s.windowEndMs == null) return false; /* MUTANT */',
    why: 'Nothing is planned or said on the evening after a daytime charge.',
  },
  {
    id: 'O-iii. ★★★ the option taken away does not stop the charge announced under it',
    file: IDX, tests: DAYS,
    find: '  dropUnwantedMiddayCharge(Date.now());',
    to: '  /* MUTANT */',
    why: 'The owner turns it off in the evening, and at ten the reserve goes up.',
  },
  {
    id: 'O-iv. ★★★ a charge already written is dropped with its record',
    file: IDX, tests: DAYS,
    find: '  if (daytimeWindowWanted() || !isMiddayLeg(s) || s.day == null || s.cancelled || s.appliedAtMs != null) return;',
    to: '  if (daytimeWindowWanted() || !isMiddayLeg(s) || s.day == null || s.cancelled) return; /* MUTANT */',
    why: 'The record is what sets the reserve back: it stands raised for good.',
  },
  {
    id: 'O-v. ★★ an evening planned again after its cutoff',
    file: IDX, tests: DAYS,
    find: '  const again = day === siteYmd(nowMs) && siteMinuteOfDay(nowMs) + 2 <= nightScheduleNow().eveningCutoffMin;',
    to: '  const again = true; /* MUTANT */',
    why: 'The push says "this evening\'s plan is made again" at eight in the morning.',
  },
  {
    id: 'O-vi. ★★★ the evening is not planned again after the option is taken away before the night',
    file: IDX, tests: DAYS,
    find: '  if (again) writeNightChargeLatch({ lastNotifyDay: null });',
    to: '  if (again) void 0; /* MUTANT */',
    why: 'Neither charge runs, and the push has just said the plan is made again.',
  },
  {
    id: "O-vii. ★★ the row of a night planned again keeps the daytime charge's window",
    file: IDX, tests: DAYS,
    find: '    const cols: Partial<NightLedgerRow> = again ? MIDDAY_ROW_CLEARED',
    to: '    const cols: Partial<NightLedgerRow> = again ? {} /* MUTANT */',
    why: 'An overnight night is scored as a daytime one.',
  },
  {
    id: 'O-viii. ★★★ a cancelled daytime charge is recommended until its window closes',
    file: IDX, tests: DAYS,
    find: '    persistMiddayShadow({ ...rec, cancelled: true });',
    to: '    /* MUTANT */',
    why: 'An automation starts the dishwasher for a charge that was called off.',
  },
  {
    id: "O-ix. ★★ after the cancel tonight still stands down for a charge that is planned",
    file: IDX, tests: DAYS,
    find: '    if (rec.stoodDown != null && latch.lastNotifyDay === day) standDownCalledOff(day, latch, when, rec.stoodDown);',
    to: '    /* MUTANT */',
    why: 'The card says a charge is planned in its place, over a banner that says it is cancelled.',
  },
  {
    id: 'O-x. ★★ the record of a charge called off is served on',
    file: IDX, tests: DAYS,
    find: '  clearMiddayShadow();\n  const latch = readNightChargeLatch();',
    to: '  const latch = readNightChargeLatch(); /* MUTANT */',
    why: 'The record of a charge the options no longer ask for is served until its window closes.',
  },
  {
    id: 'O-xi. ★★ the drop in the morning leaves tonight’s reason as planned',
    file: IDX, tests: DAYS,
    find: '  else if (latch.armRefused?.standDown === true) standDownCalledOff(day, latch, when, latch.armRefused);',
    to: '  /* MUTANT */',
    why: 'The card says the charge is planned that was just called off.',
  },
  /* ── the reserve set back by hand ── */
  {
    id: 'H-i. ★★★ an overnight charge ends too when its reserve reads the old value',
    file: ACT, tests: FAST,
    find: "  const back = s.windowKind === 'super_off_peak' && liveReservePct != null && liveReservePct === s.priorReservePct && s.priorReservePct !== s.targetPct;",
    to: '  const back = liveReservePct != null && liveReservePct === s.priorReservePct && s.priorReservePct !== s.targetPct; /* MUTANT */',
    why: 'Overnight that reading is an answer of before the write: the night is ended by the cloud’s memory.',
  },
  {
    id: 'H-ii. ★★★ an answer of before the raise ends the charge',
    file: ACT, tests: FAST,
    find: '  if (readAtMs == null || s.applyVerifiedAtMs == null || readAtMs <= s.applyVerifiedAtMs) return null;',
    to: '  if (s.applyVerifiedAtMs == null) return null; /* MUTANT */',
    why: 'The cloud repeats an older body for minutes at a time.',
  },
  {
    id: 'H-iii. ★★★ the reserve set back by hand is raised again, or never noticed',
    file: ACT, tests: FAST,
    find: "  return step?.kind === 'foreignSettled' ? { kind: 'setBack', pct: step.pct } : step;",
    to: "  return step?.kind === 'foreignSettled' ? null : step; /* MUTANT */",
    why: 'The owner sets 16% in the app and the charge goes on to the close.',
  },
  {
    id: 'H-iv. ★★★ it settles as a foreign value: no restore is ever sent',
    file: ACT, tests: FAST,
    find: '  if (!back) return foreignStep(s, liveReservePct, nowMs);',
    to: '  if (!back || nowMs > 0) return foreignStep(back ? { ...s, priorReservePct: s.targetPct } : s, liveReservePct, nowMs); /* MUTANT */',
    why: 'Two false readings and the raised reserve stands for good.',
  },
  {
    id: 'H-v. ★★★ a reserve set back does not end the charge',
    file: IDX, tests: DAYS,
    find: '    persistNightActuation({ ...state, cancelled: true, setBackAtMs: nowMs, foreignReservePct: null, foreignSeenAtMs: null, lastError: null });',
    to: '    persistNightActuation({ ...state, setBackAtMs: nowMs, foreignReservePct: null, foreignSeenAtMs: null, lastError: null }); /* MUTANT */',
    why: 'Charge Now comes on two hours after the owner ended the charge.',
  },
  {
    id: 'H-vi. ★★ a charge ended by hand is recommended to its close',
    file: IDX, tests: DAYS,
    find: '    if (state.day != null) recordMiddayCancelled(state.day);',
    to: '    /* MUTANT */',
    why: 'midday_charge_recommended stays on over a charge that is over.',
  },
  /* ── what is served ── */
  {
    id: 'S-i. ★★★ charge_tonight stays on over a night left without a charge',
    file: NCA, tests: FAST,
    find: "  if (rec?.standDown !== true || plan?.window?.startMs !== rec.windowStartMs || plan.window.endMs !== rec.windowEndMs || nowMs >= rec.windowEndMs) return {};",
    to: '  if (rec != null || plan == null || nowMs > 0) return {}; /* MUTANT */',
    why: 'The 30-minute recompute keeps a plan for tonight; its figures announce a charge no one makes.',
  },
  {
    id: 'S-ii. ★★ the next night is stood down too',
    file: NCA, tests: FAST,
    find: "  if (rec?.standDown !== true || plan?.window?.startMs !== rec.windowStartMs || plan.window.endMs !== rec.windowEndMs || nowMs >= rec.windowEndMs) return {};",
    to: '  if (rec?.standDown !== true) return {}; /* MUTANT */',
    why: 'charge_tonight reads off the evening after, over a charge that runs.',
  },
  {
    id: 'S-iii. ★★★ a plain refusal reads as a night left without a charge on purpose',
    file: NCA, tests: FAST,
    find: '  return r?.standDown === true ? r : null;',
    to: '  return r ?? null; /* MUTANT */',
    why: 'An evening that could not be announced drops its figures from the entities.',
  },
  {
    id: 'S-iv. ★★★ a charge computed in shadow is recommended',
    file: MS, tests: FAST,
    find: '    midday_charge_recommended: live && charges && !cancelled,',
    to: '    midday_charge_recommended: charges && !cancelled, /* MUTANT */',
    why: 'With the option unset, automations run on a charge that no one arms.',
  },
  {
    id: 'S-v. ★★★ a cancelled charge is recommended',
    file: MS, tests: FAST,
    find: "  const cancelled = r?.disposition === 'cancelled' || rec!.cancelled === true || (live && !stands);",
    to: "  const cancelled = r?.disposition === 'cancelled' || (live && !stands); /* MUTANT */",
    why: 'The record says it, and the entity does not read it.',
  },
  {
    id: 'S-vi. ★★ a charge that runs says basis shadow',
    file: MS, tests: FAST,
    find: "    midday_charge_basis: live ? 'live' : MIDDAY_CHARGE_BASIS,",
    to: '    midday_charge_basis: MIDDAY_CHARGE_BASIS, /* MUTANT */',
    why: 'The attribute that tells a comparison from a charge says comparison.',
  },
  {
    id: 'S-vii. ★★★ the status never says that tonight stands down',
    file: IDX, tests: DAYS,
    find: '    ...(standDown != null ? { armStandDown: standDown } : {}),',
    to: '    /* MUTANT */',
    why: 'The card leads with a charge to 70% tonight that no one makes.',
  },
  {
    id: 'S-viii. ★★ the daytime charge has no name on the status',
    file: IDX, tests: DAYS,
    find: '      ...daytimeLegStatus(nightActuationMem),',
    to: '      /* MUTANT */',
    why: 'The banner speaks of a night charge armed for ten in the morning.',
  },
  {
    id: 'S-ix. ★★ the status differs with the option unset',
    file: IDX, tests: DAYS,
    find: '    ...(daytimeWindowWanted() ? { daytimeWindow: true } : {}),',
    to: '    daytimeWindow: daytimeWindowWanted(), /* MUTANT */',
    why: 'Unset is to be the version before it, to the byte.',
  },
  /* ── words ── */
  {
    id: "W-i. ★★ a failure of the daytime charge is told as last night's",
    file: CT, tests: FAST,
    find: "  if (leg.windowKind !== 'super_off_peak' || leg.windowStartMs == null || leg.windowEndMs == null) return msg;",
    to: "  if (leg.windowKind !== 'super_off_peak' || leg.windowStartMs == null || leg.windowEndMs == null || leg.windowEndMs > 0) return msg; /* MUTANT */",
    why: '"The night-charge for 2026-12-21 failed" at half past ten in the morning of the 22nd.',
  },
  {
    id: 'W-ii. ★★ an overnight failure is told as a daytime one',
    file: CT, tests: FAST,
    find: "  if (leg.windowKind !== 'super_off_peak' || leg.windowStartMs == null || leg.windowEndMs == null) return msg;",
    to: '  if (leg.windowStartMs == null || leg.windowEndMs == null) return msg; /* MUTANT */',
    why: 'Every overnight page changes its words with the option unset.',
  },
  {
    id: 'W-iii. ★★ a charge ended by hand is summed up as completed',
    file: CT, tests: FAST,
    find: "  if (o.ended === 'setBack') {",
    to: "  if (o.ended === 'setBack' && o.ended.length === 0) { /* MUTANT */",
    why: 'The one message the owner gets after setting the reserve back does not say so.',
  },
  {
    id: 'W-iv. ★ the refusal of a cancel speaks of tonight',
    file: CC, tests: FAST,
    find: "  const whose = s.windowKind === 'super_off_peak' ? 'this charge’s' : 'tonight’s';",
    to: "  const whose = 'tonight’s'; /* MUTANT */",
    why: 'At eleven in the morning "tonight’s write has already been restored".',
  },
  {
    id: 'W-v. ★★ the summary never says it was set back',
    file: IDX, tests: DAYS,
    find: "      ...(state.setBackAtMs != null ? { ended: 'setBack' as const } : {}), // v1.228.0 — its reserve was set back outside the add-on",
    to: '      /* MUTANT */',
    why: 'It reads as a cancel nobody pressed.',
  },
  {
    id: 'W-vi. ★ the push of an option taken away promises a plan that is not made',
    file: ME, tests: FAST,
    find: "      + (o.again ? \"This evening's plan is made again.\" : 'No charge is armed before the next evening plan.'),",
    to: "      + \"This evening's plan is made again.\", /* MUTANT */",
    why: 'Said at eight in the morning, of an evening that is over.',
  },
  /* ── the card ── */
  {
    id: 'C-i. ★★★ the card leads with a charge tonight that no one makes',
    file: WEBCARD, tests: FAST,
    find: '  if (status.armStandDown) {',
    to: '  if (status.armStandDown && status.mode === undefined) { /* MUTANT */',
    why: 'The largest figure on the card is of a charge that does not run.',
  },
  {
    id: 'C-ii. ★★★ the shape of a night stood down has no Cancel',
    file: WEBCARD, tests: FAST,
    find: "        {lead.risk && <div className=\"text-warn mt-1 leading-relaxed\">{lead.risk}</div>}\n        {banner('mt-3')}",
    to: "        {lead.risk && <div className=\"text-warn mt-1 leading-relaxed\">{lead.risk}</div>} {/* MUTANT */}",
    why: 'The charge that is armed cannot be called off from the panel that says it can.',
  },
  {
    id: 'C-iii. ★★★ the banner of a daytime charge speaks of tonight',
    file: WEBTXT, tests: FAST,
    find: '  if (a.daytimeWhen != null) return daytimeBannerState(a, a.daytimeWhen, deadline, reservePct, farBannerState(s));',
    to: '  /* MUTANT */',
    why: '"Cancel tonight" on a charge of tomorrow at ten: the household looks for it in the wrong night.',
  },
  {
    id: 'C-iv. ★★ a reserve set back in the app reads as a cancel on the card',
    file: WEBTXT, tests: FAST,
    find: '  if (a.setBackAtMs != null) return { ...s, text: `The ${when} charge ended — the reserve was set back to ${prior}% outside the add-on.` };',
    to: '  /* MUTANT */',
    why: 'Nobody pressed Cancel; what ended the charge is not said.',
  },
  {
    id: 'C-v. ★★ a level the window closes before is promised',
    file: WEBTXT, tests: FAST,
    find: "  const to = a.announcedLevelPct != null ? `${a.announcedWindowBound === true ? 'toward' : 'to'} ~${fmtPct(a.announcedLevelPct)}` : null;",
    to: '  const to = a.announcedLevelPct != null ? `to ~${fmtPct(a.announcedLevelPct)}` : null; /* MUTANT */',
    why: 'The push says toward, the card says to.',
  },
  {
    id: 'C-vi. ★★★ the risk of a night left without a charge is not said',
    file: WEBTXT, tests: FAST,
    find: "    risk: short === 'shortfall' ? 'The latest recompute cannot meet the outage cushion tonight — residual risk remains.'",
    to: "    risk: short === 'shortfall' && low == null ? 'The latest recompute cannot meet the outage cushion tonight — residual risk remains.' /* MUTANT */",
    why: 'The night looks safer than it is.',
  },
  {
    id: 'C-vii. ★★ the coming night is told as the write of a daytime charge',
    file: WEBTXT, tests: FAST,
    find: "  if (o.daytime === true && (o.writeStands === true || o.mayLand === true)) return holdVerdict(plan, 'nothing will be charged overnight');",
    to: '  /* MUTANT */',
    why: '"The armed write stands" over a night that has none.',
  },
  {
    id: 'C-viii. ★★ the reason of an earlier evening is shown as tomorrow’s',
    file: WEBTXT, tests: FAST,
    find: "  if (s?.fallback != null) return s.day === today ? { title: 'Mid-day charge', lines: [s.fallback], note: '' } : null;",
    to: "  if (s?.fallback != null) return { title: 'Mid-day charge', lines: [s.fallback], note: '' }; /* MUTANT */",
    why: '"No daytime charge is planned for tomorrow", read a day later.',
  },
  {
    id: 'C-ix. ★★ a charge that runs is shown as a shadow too',
    file: WEBTXT, tests: FAST,
    find: '  if (s?.live === true) return null;',
    to: '  /* MUTANT */',
    why: '"Computed only, nothing is written" under the banner of the write.',
  },
  {
    id: 'C-x. ★ the answer to a Cancel in the daytime promises the restore within a minute',
    file: WEBTXT, tests: FAST,
    find: "    if (rec(b?.actuation)?.windowKind === 'super_off_peak') return { ok: true, done: true, text: applied ? DAYTIME_CANCELLED_TEXT : tried ? CANCELLED_UNCONFIRMED_TEXT : FAR_CANCELLED_TEXT };",
    to: '    /* MUTANT */',
    why: 'In the first five minutes after the raise the restore has to wait.',
  },
  {
    id: 'C-xi. ★★ the coming night is told as a daytime write that may land yet',
    file: WEBTXT, tests: FAST,
    find: "  if (o.daytime === true && (o.writeStands === true || o.mayLand === true)) return holdVerdict(plan, 'nothing will be charged overnight');",
    to: "  if (o.daytime === true && o.writeStands === true) return holdVerdict(plan, 'nothing will be charged overnight'); /* MUTANT */",
    why: '"The latest recompute would charge nothing" of a night whose plan has nothing to do with that write.',
  },
  {
    id: 'C-xii. ★★ a daytime order that may land yet is called off as one that never went',
    file: WEBTXT, tests: FAST,
    find: '    const text = a.appliedAtMs != null ? a.restoreWaits ?? DAYTIME_CANCELLED_TEXT : writeUnconfirmed(a) ? CANCELLED_UNCONFIRMED_TEXT : `Cancelled — the ${when} charge does not run.`;',
    to: '    const text = a.appliedAtMs != null ? a.restoreWaits ?? DAYTIME_CANCELLED_TEXT : `Cancelled — the ${when} charge does not run.`; /* MUTANT */',
    why: 'It can run for a minute yet: the panel may carry the order out, and it is then taken back.',
  },
  {
    id: 'C-xiii. ★ nor does the answer to its Cancel say so',
    file: WEBTXT, tests: FAST,
    find: 'text: applied ? DAYTIME_CANCELLED_TEXT : tried ? CANCELLED_UNCONFIRMED_TEXT : FAR_CANCELLED_TEXT };',
    to: 'text: applied ? DAYTIME_CANCELLED_TEXT : FAR_CANCELLED_TEXT }; /* MUTANT */',
    why: 'The button and the banner of one card say two things.',
  },
  {
    id: 'C-xiv. ★★ a restore the cloud has not confirmed stands there as a charge that goes on',
    file: WEBTXT, tests: FAST,
    find: '  if (a.appliedAtMs != null && a.revertTriedAtMs != null) return s;',
    to: '  /* MUTANT */',
    why: '"Auto-restores after the window closes", an hour after it closed.',
  },
  /* ── the outage cushion at 0 hours (v1.229.0) ── */
  {
    id: "N-i. ★★★ a backup leg is planned all the same",
    file: CW, tests: NONE,
    find: "  const backup: ChargeLeg | null = cfg.floorOnly !== true && overnight",
    to: "  const backup: ChargeLeg | null = overnight",
    why: "The option at 0 changes nothing: tonight is charged at the higher rate.",
  },
  {
    id: "N-ii. ★★★ a margin of half an hour reads as none",
    file: MS, tests: NONE,
    find: "...(outageCushionHours === 0 ? { floorOnly: true } : {})",
    to: "...(outageCushionHours != null && outageCushionHours < 1 ? { floorOnly: true } : {})",
    why: "Somebody who asked for half an hour of cover gets none.",
  },
  {
    id: "N-iii. ★★★ the rule still asks for a backup leg",
    file: ME, tests: NONE,
    find: "(b == null && !floorOnly) || c == null)",
    to: "b == null || c == null)",
    why: "Every evening reads \"it could not be worked out\".",
  },
  {
    id: "N-iv. ★★★ a backup leg missing for another reason passes",
    file: ME, tests: NONE,
    find: "(b == null && !floorOnly) || c == null)",
    to: "c == null)",
    why: "A house that keeps 4 hours goes into the night without them, unasked.",
  },
  {
    id: "N-v. ★★ a backup leg that was sized is not asked",
    file: ME, tests: NONE,
    find: "  if (b != null) {\n    if (!b.basisComplete",
    to: "  if (b != null && !floorOnly) {\n    if (!b.basisComplete",
    why: "What was worked out, and says no, is passed over.",
  },
  {
    id: "N-vi. ★★★ the notice does not say that nothing is held",
    file: ME, tests: NONE,
    find: "nothingForOutage: rec.backup == null }",
    to: "nothingForOutage: false }",
    why: "The night has no cover above the reserve, and nobody is told.",
  },
  {
    id: "N-vii. ★★ nor do its words",
    file: CT, tests: NONE,
    find: "i.live.nothingForOutage === true ? ' Nothing above that reserve",
    to: "i.live.nothingForOutage == null ? ' Nothing above that reserve",
    why: "As above.",
  },
  {
    id: "N-viii. ★★★ the row claims a backup that held",
    file: ME, tests: NONE,
    find: "b == null ? NOTHING_KEPT_DISPOSITION : `${BACKUP_NOT",
    to: "`${BACKUP_NOT",
    why: "The night is scored on a claim nobody made.",
  },
  {
    id: "N-ix. ★★★ the warning of a short backup goes out",
    file: ME, tests: NONE,
    find: "  if (plan.cushionBasis === 'disabled') return null; // v1.229.0 — nothing was to be kept\n",
    to: "",
    why: "A push on most nights, about cover that was given up on purpose.",
  },
  {
    id: "N-x. ★★ the card warns alone",
    file: WEBTXT, tests: NONE,
    find: "  if (plan.cushionBasis === 'disabled') return null; // v1.229.0 — nothing above the reserve is kept for an outage\n",
    to: "",
    why: "The card and the phone speak of different nights.",
  },
  {
    id: "N-xi. ★ a warning given before the option changed stays up",
    file: ME, tests: NONE,
    find: "  return plan!.cushionBasis === 'disabled' || (fin(low)",
    to: "  return (fin(low)",
    why: "It says until 5 AM that the night is short of a backup nobody asks for.",
  },
  {
    id: "N-xii. ★★ the card calls the reserve an outage line",
    file: WEBTXT, tests: NONE,
    find: "  const line = !none && plan.cushionOnly == null",
    to: "  const line = plan.cushionOnly == null",
    why: "\"against the ~16% outage line\": there is none.",
  },
  {
    id: "N-xiii. ★★★ the evening is not told of the option",
    file: IDX, tests: NONE,
    find: "  const cfg = shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT, option<number>('ARB_OUTAGE_CUSHION_HOURS'));\n  const asked: MiddayEveningGateInput = {",
    to: "  const cfg = shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT);\n  const asked: MiddayEveningGateInput = {",
    why: "As the first.",
  },
  {
    id: "N-xiv. ★ nor is the cycle in shadow",
    file: IDX, tests: NONE,
    find: "  const cfg = shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT, option<number>('ARB_OUTAGE_CUSHION_HOURS'));\n  const cur = getMiddayShadow();",
    to: "  const cfg = shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT);\n  const cur = getMiddayShadow();",
    why: "The card shows a backup leg the evening would not make.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs), each against the files it names.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
// typecheck: true — a mutant that does not compile is reported INVALID, never counted as a kill.
await runMutantsParallel({ name: 'mutate-midday-switch', mutants: MUTANTS, perMutantTests: true, root: REPO, fullSuite: false, typecheck: true });
