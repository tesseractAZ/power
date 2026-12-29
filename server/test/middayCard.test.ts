import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  actuationBannerState, actuationBannerVisible, cancelOutcome, daytimeBannerState, farBannerState, holdSummary, middayShadowView, noPlanText, standDownLead,
  withConfirmedCancel, actuationKey, writeMayLand, writeModeNote, writeStands, CANCELLED_UNCONFIRMED_TEXT, DAYTIME_CANCELLED_TEXT, DAYTIME_WINDOW_NOTE, FAR_CANCELLED_TEXT,
  type BannerTextActuation, type HoldSummaryPlan, type MiddayShadowStatus,
} from '../../web/src/cards/nightChargeText.js';
import { ymdIn } from '../../web/src/siteTime.js';
import { daytimeLegStatus } from '../src/chargeText.js';
import { standDownCancelledReason, standDownReason } from '../src/middayEvening.js';

/**
 * v1.228.0 — THE NIGHT-CHARGE CARD WITH A DAYTIME CHARGE ON RECORD (ARB_COST_WINDOW super_off_peak): the banner names it as its push does and speaks of
 * nothing "tonight"; the night left without a charge is said first and calmly; a plan for the coming night is not told as that write's; and an
 * overnight charge reads as it did. The component is checked from its source (it cannot be imported here).
 */

const CARD = readFileSync(new URL('../../web/src/cards/NightChargeCard.tsx', import.meta.url), 'utf8');
const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
/** Phoenix (UTC−7), December 2026: Tuesday the 29th. */
const phx = (d: number, h: number, m = 0): number => Date.UTC(2026, 11, d, h + 7, m);
const OPEN = phx(29, 10), CLOSE = phx(29, 15), MIN = 60_000;
const WHEN = 'Tuesday 10am–3pm';

type Rec = BannerTextActuation & { windowStartMs: number };
const night: Rec = {
  day: '2026-12-28', windowStartMs: OPEN, windowEndMs: CLOSE, cancelDeadlineMs: OPEN, targetPct: 50, priorReservePct: null, appliedAtMs: null, revertedAtMs: null, cancelled: false,
  announcedLevelPct: 90, announcedExpectedKwh: 12.13, announcedWindowBound: false,
};
const armed: Rec = { ...night, ...daytimeLegStatus({ windowKind: 'super_off_peak', windowStartMs: OPEN, windowEndMs: CLOSE }) };
const raised: Rec = { ...armed, appliedAtMs: OPEN, priorReservePct: 16 };
const banner = (a: Rec, reservePct: number | null = 16) => actuationBannerState(a, '10:00', reservePct);

/** Every state a daytime charge can be in, with the words of its banner. */
const STATES: ReadonlyArray<readonly [string, Rec, { text: string; settled: boolean; cancel: string | null }]> = [
  ['armed', armed, { text: `${WHEN} charge armed: to ~90%, ~12.1 kWh expected — reserve → 50% at 10:00.`, settled: false, cancel: 'Cancel this write' }],
  ['armed, the window closes before the level', { ...armed, announcedWindowBound: true, announcedLevelPct: 88.4 }, { text: `${WHEN} charge armed: toward ~88.4%, ~12.1 kWh expected — reserve → 50% at 10:00.`, settled: false, cancel: 'Cancel this write' }],
  ['armed, nothing announced on record', { ...armed, announcedLevelPct: null, announcedExpectedKwh: null }, { text: `${WHEN} charge armed — reserve → 50% at 10:00.`, settled: false, cancel: 'Cancel this write' }],
  ['cancelled before it began', { ...armed, cancelled: true }, { text: `Cancelled — the ${WHEN} charge does not run.`, settled: true, cancel: null }],
  ['raised', raised, { text: `${WHEN} charge to ~90%: reserve raised to 50% (was 16%); auto-restores after the window closes.`, settled: false, cancel: 'Cancel & revert' }],
  ['cancelled once raised', { ...raised, cancelled: true }, { text: 'Cancelled — the reserve goes back within a few minutes.', settled: true, cancel: null }],
  ['…its restore waiting for a reading', { ...raised, cancelled: true, restoreWaits: 'Cancelled — the reserve goes back to 16% once the panel can be read.' }, { text: 'Cancelled — the reserve goes back to 16% once the panel can be read.', settled: true, cancel: null }],
  ['…and given up', { ...raised, cancelled: true, revertTriedAtMs: OPEN + 60 * MIN, undoEnded: 'Not restored — nothing more is written to it.' }, { text: 'Not restored — nothing more is written to it.', settled: false, cancel: null }],
  ['the reserve set back outside the add-on', { ...raised, cancelled: true, setBackAtMs: OPEN + 90 * MIN }, { text: `The ${WHEN} charge ended — the reserve was set back to 16% outside the add-on.`, settled: true, cancel: null }],
  ['…and restored since', { ...raised, cancelled: true, setBackAtMs: OPEN + 90 * MIN, revertedAtMs: OPEN + 92 * MIN, revertVerifiedAtMs: OPEN + 94 * MIN }, { text: `The ${WHEN} charge ended — the reserve was set back to 16% outside the add-on.`, settled: true, cancel: null }],
  ['set to another value outside the add-on', { ...raised, foreignSettledAtMs: OPEN + 90 * MIN, foreignReservePct: 30 }, { text: `The reserve was set to 30% outside the add-on — the ${WHEN} charge no longer holds it.`, settled: true, cancel: null }],
  ['completed', { ...raised, revertedAtMs: CLOSE, revertVerifiedAtMs: CLOSE + MIN }, { text: `${WHEN} charge: completed — reserve restored to 16%.`, settled: true, cancel: null }],
  ['…its restore sent and not read back yet', { ...raised, revertedAtMs: CLOSE }, { text: `${WHEN} charge: completed — reserve restore to 16% sent.`, settled: true, cancel: null }],
  ['closed short of its level', { ...raised, revertedAtMs: CLOSE, revertVerifiedAtMs: CLOSE + MIN, closeFlag: 'fell short (57% at the close, ~88% announced)' },
    { text: `${WHEN} charge: fell short (57% at the close, ~88% announced) — reserve restored to 16%.`, settled: false, cancel: null }],
  ['ended by a grid loss', { ...raised, revertedAtMs: OPEN + 60 * MIN, revertVerifiedAtMs: OPEN + 61 * MIN, closeFlag: 'stopped (grid lost)' },
    { text: `${WHEN} charge: stopped (grid lost) — reserve restored to 16%.`, settled: false, cancel: null }],
  ['cancelled once raised, and restored', { ...raised, cancelled: true, revertedAtMs: OPEN + 60 * MIN, revertVerifiedAtMs: OPEN + 61 * MIN }, { text: `${WHEN} charge: cancelled — reserve restored to 16%.`, settled: true, cancel: null }],
  ['a restore the panel has not confirmed', { ...raised, revertedAtMs: CLOSE, revertRetries: 1 }, { text: 'Restore not confirmed — the panel has not reported the reserve back at 16%.', settled: false, cancel: null }],
  ['…also after a set-back', { ...raised, cancelled: true, setBackAtMs: OPEN + 90 * MIN, revertedAtMs: OPEN + 92 * MIN, revertRetries: 1 }, { text: 'Restore not confirmed — the panel has not reported the reserve back at 16%.', settled: false, cancel: null }],
  ['a write that never went', { ...armed, writeNeverHeld: { text: 'The charge did not start: no reserve write was made in the 30 minutes after its window opened.', cancel: false, lead: 'The charge did not start' } },
    { text: 'The charge did not start: no reserve write was made in the 30 minutes after its window opened.', settled: false, cancel: null }],
  ['a write that was never confirmed', { ...armed, applyAttemptedAtMs: OPEN, writeNeverHeld: { text: 'The charge has not started: the EcoFlow cloud did not confirm the reserve write, and the panel reads 16%.', cancel: true, lead: 'The charge has not started' } },
    { text: 'The charge has not started: the EcoFlow cloud did not confirm the reserve write, and the panel reads 16%.', settled: false, cancel: 'Cancel this write' }],
  ['cancelled with a write that may land yet', { ...armed, cancelled: true, applyAttemptedAtMs: OPEN }, { text: CANCELLED_UNCONFIRMED_TEXT, settled: true, cancel: null }],
  ['…and with one that never did', { ...armed, cancelled: true, applyAttemptedAtMs: OPEN, attemptUnlandedAtMs: OPEN + 40 * MIN }, { text: `Cancelled — the ${WHEN} charge does not run.`, settled: true, cancel: null }],
  ['a restore the cloud has not confirmed', { ...raised, revertTriedAtMs: CLOSE }, { text: 'The EcoFlow cloud has not confirmed the restore of the reserve to 16%.', settled: false, cancel: 'Cancel & revert' }],
  ['…of a cancelled one', { ...raised, cancelled: true, revertTriedAtMs: OPEN + 60 * MIN }, { text: 'Cancelled — the EcoFlow cloud has not confirmed the restore of the reserve to 16%.', settled: false, cancel: null }],
  ['…of one set back outside the add-on', { ...raised, cancelled: true, setBackAtMs: OPEN + 90 * MIN, revertTriedAtMs: OPEN + 91 * MIN }, { text: `The ${WHEN} charge ended — the reserve was set back to 16% outside the add-on.`, settled: false, cancel: null }],
];

test('★★★ the banner of a daytime charge: every state, named as its push names it, and nothing "tonight"', () => {
  for (const [what, a, want] of STATES) {
    assert.deepEqual(banner(a), want, what);
    assert.doesNotMatch(want.text, /tonight|overnight|night|undefined|null/i, what);
    // The far flag changes nothing of it: the name says the day.
    assert.deepEqual(actuationBannerState(a, '10:00', 16, true), want, what);
  }
  // The panel already reads the target: no write is due while it does.
  assert.equal(banner(armed, 50).text, `${WHEN} charge armed: to ~90%, ~12.1 kWh expected — the reserve reads 50%, so no write is due while it does.`);
  assert.equal(actuationBannerState(armed, null, null).text, `${WHEN} charge armed: to ~90%, ~12.1 kWh expected — reserve → 50%.`);
});

test('★★★ a Cancel is offered in exactly the states an overnight charge offers one, and the same ones settle', () => {
  for (const [what, a, want] of STATES) {
    const o = actuationBannerState({ ...a, daytimeWhen: undefined }, '10:00', 16);
    assert.equal(want.cancel != null, o.cancel != null, what);
    assert.equal(want.settled, o.settled, what);
    // writeStands reads the same record: the no-plan shape's words follow it. A write that never held does not stand; one with a Cancel may land yet.
    const shown = actuationBannerVisible(a, OPEN + 91 * MIN) && want.cancel != null;
    assert.equal(writeStands(a, 'auto', OPEN + 91 * MIN), shown && a.writeNeverHeld == null, what);
    assert.equal(writeMayLand(a, 'auto', OPEN + 91 * MIN), shown && a.writeNeverHeld != null, what);
  }
  assert.equal(noPlanText(true, true), 'No fresh plan — forecast/telemetry basis incomplete. The write armed with the announced plan stands; cancel it below.');
});

test('★★★ an overnight charge reads as it did, with what it announced on record or not', () => {
  assert.deepEqual(banner(night), { text: 'Supervised write armed — reserve → 50% at 10:00.', settled: false, cancel: 'Cancel tonight' });
  assert.deepEqual(banner({ ...night, cancelled: true }), { text: 'Cancelled — no write tonight.', settled: true, cancel: null });
  assert.deepEqual(banner({ ...night, appliedAtMs: OPEN, priorReservePct: 16 }), { text: 'Reserve raised to 50% (was 16%); auto-restores after the window closes.', settled: false, cancel: 'Cancel & revert' });
  assert.deepEqual(daytimeLegStatus({ windowKind: 'overnight', windowStartMs: OPEN, windowEndMs: CLOSE }), {});
  assert.deepEqual(daytimeLegStatus({ windowKind: undefined, windowStartMs: OPEN, windowEndMs: CLOSE }), {});
  assert.deepEqual(daytimeLegStatus({ windowKind: 'super_off_peak', windowStartMs: null, windowEndMs: CLOSE }), {});
  assert.deepEqual(daytimeLegStatus({ windowKind: 'super_off_peak', windowStartMs: OPEN, windowEndMs: CLOSE }), { daytimeWhen: WHEN });
  // The words come from the state it is in, not from the state handed over.
  assert.equal(daytimeBannerState(armed, WHEN, '10:00', 16, farBannerState(banner(night))).cancel, 'Cancel this write');
});

test('★★★ a cancel just confirmed shows on the card at once, in the daytime charge\'s words; the answer to a status-blind cancel has them too', () => {
  const key = actuationKey(armed);
  assert.equal(banner(withConfirmedCancel(armed, key)!).text, `Cancelled — the ${WHEN} charge does not run.`);
  const answer = (o: object): string => cancelOutcome(200, { ok: true, actuation: { ...night, windowKind: 'super_off_peak', cancelled: true, ...o } }).text;
  assert.equal(answer({}), FAR_CANCELLED_TEXT);
  assert.equal(answer({ appliedAtMs: OPEN }), DAYTIME_CANCELLED_TEXT);
  assert.equal(answer({ applyAttemptedAtMs: OPEN }), CANCELLED_UNCONFIRMED_TEXT);
  assert.equal(answer({ applyAttemptedAtMs: OPEN, attemptUnlandedAtMs: OPEN + 40 * MIN }), FAR_CANCELLED_TEXT);
  assert.equal(cancelOutcome(200, { ok: true, actuation: { ...night, windowKind: 'overnight', cancelled: true } }).text, 'Cancelled — no write tonight.');
  assert.equal(cancelOutcome(200, { ok: true, actuation: { ...night, windowKind: 'overnight', cancelled: true, appliedAtMs: OPEN } }).text, 'Cancelled — the applied write reverts within a minute.');
  for (const status of [409, 500]) assert.equal(cancelOutcome(status, { error: 'nothing is armed', actuation: { windowKind: 'super_off_peak' } }).ok, false);
});

test('★★★ the night left without a charge: said first, with the whole-house low without the grid, and the risk where a later recompute finds one', () => {
  assert.deepEqual(standDownLead(standDownReason(WHEN), { baselineMinSocPct: 23.96 }), {
    headline: `No overnight charge tonight — the ${WHEN} charge is planned in its place.`,
    detail: 'The overnight window is left without a charge. If the grid were lost, the whole-house low is projected at ~24% (P10 PV, P90 load).', risk: null,
  });
  assert.equal(standDownLead(standDownCancelledReason(WHEN), { baselineMinSocPct: null }).headline, `No overnight charge tonight — the ${WHEN} charge planned in its place is cancelled.`);
  assert.equal(standDownLead('x', { baselineMinSocPct: null }).detail, 'The overnight window is left without a charge.');
  assert.match(standDownLead('x', { baselineMinSocPct: 0, cushionOnly: {} }).detail, /~0% \(no PV, P90 load\)/);
  assert.equal(standDownLead('x', { baselineMinSocPct: 20, cushionShortfall: true }).risk, 'The latest recompute cannot meet the outage cushion tonight — residual risk remains.');
  assert.equal(standDownLead('x', { baselineMinSocPct: 20, cushionShortfall: false }).risk, null);
  // The line it was held to stands beside the low; and a low that has fallen under it since is a risk, with nothing needed at the window's close.
  const held = { baselineMinSocPct: 32.2, cushionLineSocPct: 26.59, requiredExtraKwh: 0, cushionShortfall: false };
  assert.equal(standDownLead('x', held).detail, 'The overnight window is left without a charge. If the grid were lost, the whole-house low is projected at ~32.2% (P10 PV, P90 load), against the ~26.6% outage line.');
  assert.equal(standDownLead('x', held).risk, null);
  assert.equal(standDownLead('x', { ...held, baselineMinSocPct: 24 }).risk, null, 'within what a projection moves');
  assert.equal(standDownLead('x', { ...held, baselineMinSocPct: 13.3 }).risk, 'The latest recompute puts that low under the outage line, and nothing is armed for tonight — residual risk remains.');
  assert.deepEqual([standDownLead('x', { ...held, baselineMinSocPct: 0, cushionOnly: {} }).risk, /outage line/.test(standDownLead('x', { ...held, baselineMinSocPct: 0, cushionOnly: {} }).detail)], [null, false], 'a walk without any sun is held to no line');
  // The pool fell since the evening, and a recompute would now charge for the outage backup: nothing is armed for tonight, and green said nothing of it.
  const short = { baselineMinSocPct: 0, cushionShortfall: false, requiredExtraKwh: 8.94 };
  assert.equal(standDownLead('x', short).risk, 'The latest recompute would charge for the outage backup tonight (~8.9 kWh short), and nothing is armed for it — residual risk remains.');
  assert.equal(standDownLead('x', { ...short, cushionShortfall: true }).risk, 'The latest recompute cannot meet the outage cushion tonight — residual risk remains.', 'the graver of the two');
  for (const requiredExtraKwh of [0, 0.99, null, undefined]) assert.equal(standDownLead('x', { ...short, requiredExtraKwh }).risk, null, String(requiredExtraKwh));
});

test('★★ the coming night\'s hold is its own while a daytime charge stands: not "the armed write stands"', () => {
  const plan: HoldSummaryPlan = { requiredExtraKwh: 0, cushionShortfall: false, cushionTroughSocPct: 61, cushionLineSocPct: 31, cushionBasis: 'islanded-outage', minProjSocPct: 12, baselineMinSocPct: 12, reserveFloorPct: 16, cushionPct: 15 };
  const own = holdSummary(plan, { writeStands: true, reserveStood: false, daytime: true });
  assert.equal(own.headline, 'No overnight charge needed.');
  assert.match(own.detail, / — nothing will be charged overnight\.$/);
  assert.equal(own.tone, 'ok');
  assert.equal(holdSummary({ ...plan, requiredExtraKwh: 5, cushionShortfall: true }, { writeStands: true, daytime: true }).tone, 'warn', 'a risk stays a warning');
  // Nor is a daytime write that may land yet any of the night's.
  assert.deepEqual(holdSummary(plan, { writeStands: false, mayLand: true, daytime: true }), own);
  // With no write standing, and for an overnight one, the words are as they were.
  assert.deepEqual(holdSummary(plan, { writeStands: false, daytime: true }), holdSummary(plan));
  assert.match(holdSummary(plan).detail, / — nothing will be charged\.$/);
  assert.equal(holdSummary(plan, { writeStands: true, daytime: false }).headline, 'The latest recompute would not charge — the armed write stands.');
});

test('★★★ the mid-day section: nothing over a charge that runs, the reason on the evening tonight\'s was kept, the shadow as before', () => {
  const hhmm = (): string => '10:00';
  const leg = { role: 'cost' as const, windowStartMs: OPEN, windowEndMs: CLOSE, basisComplete: true, chargeTonight: true, reservePct: 50, levelPct: 90, buyKwh: 34, expectedBuyKwh: 12.1, wouldArm: true, disposition: 'would arm' };
  const rec: MiddayShadowStatus = { day: '2026-12-28', mode: 'auto', backup: null, cost: leg, refresh: null };
  assert.equal(middayShadowView({ ...rec, live: true }, hhmm, null, '2026-12-28'), null);
  assert.equal(middayShadowView({ ...rec, live: true }, hhmm), null);
  const line = 'No daytime charge is planned for tomorrow: tonight needs its outage backup.';
  assert.deepEqual(middayShadowView({ ...rec, fallback: line }, hhmm, null, '2026-12-28'), { title: 'Mid-day charge', lines: [line], note: '' });
  for (const today of ['2026-12-29', null, undefined]) assert.equal(middayShadowView({ ...rec, fallback: line }, hhmm, null, today), null, `"tomorrow" is another day on ${today}`);
  assert.equal(middayShadowView(rec, hhmm, null, '2026-12-28')!.title, 'Mid-day charge (shadow)');
  assert.deepEqual(middayShadowView(rec, hhmm, null, '2026-12-28'), middayShadowView(rec, hhmm));
  // The site's date, not the browser's.
  assert.equal(ymdIn(phx(28, 23, 59), 'America/Phoenix'), '2026-12-28');
  assert.equal(ymdIn(phx(29, 0), 'America/Phoenix'), '2026-12-29');
  for (const [ms, zone] of [[null, 'America/Phoenix'], [phx(28, 1), null], [phx(28, 1), 'Not/AZone'], [Number.NaN, 'America/Phoenix']] as const) assert.equal(ymdIn(ms, zone), null);
});

test('★★ the write-mode note names the daytime window where the options ask for it, and is what it was elsewhere', () => {
  for (const mode of ['supervised', 'auto'] as const) for (const ready of [true, false]) {
    const base = writeModeNote(mode, { writeReady: ready }, 50)!;
    const on = writeModeNote(mode, { writeReady: ready }, 50, true)!;
    assert.deepEqual(on.lines.filter((l) => l !== DAYTIME_WINDOW_NOTE), base.lines);
    assert.equal(on.lines.length, base.lines.length + 1);
    assert.equal(on.lines[on.lines.length - 1], 'The reserve-floor alarms are independent of this path.');
    assert.deepEqual(writeModeNote(mode, { writeReady: ready }, 50, false), base);
  }
  assert.equal(writeModeNote('advisory', null, 50, true), null);
});

test('★★★ [source pins] the card draws the calm lead before any figure of tonight\'s plan, with the banner under it; the route serves the name and the option', () => {
  const at = CARD.indexOf('  if (status.armStandDown) {\n');
  const shape = CARD.slice(at, CARD.indexOf('\n  }\n', at));
  assert.ok(at > CARD.indexOf('  if (!plan || !fresh) {') && at < CARD.indexOf('  if (!plan.chargeTonight) {'), 'after the no-plan shape, before the hold and the charge');
  for (const part of ['{lead.headline}', '{lead.detail}', "{lead.risk && <div className=\"text-warn", "{banner('mt-3')}"]) assert.ok(shape.includes(part), part);
  assert.doesNotMatch(shape, /chargeFigureParts|sizingLine|outageLineRow|fig\.|refused/, 'no figure of a charge that nothing makes');
  assert.ok(CARD.includes('  const today = ymdIn(Date.now(), status.siteTimeZone);\n'));
  const route = INDEX.slice(INDEX.indexOf("app.get('/api/night-charge/status'"), INDEX.indexOf("app.post('/api/night-charge/cancel'"));
  assert.ok(route.includes('      ...daytimeLegStatus(nightActuationMem),\n    },\n'));
  assert.ok(route.includes('    ...(daytimeWindowWanted() ? { daytimeWindow: true } : {}),\n'));
  assert.ok(INDEX.includes('const daytimeWindowWanted = (): boolean => COST_WINDOW_MIDDAY && NIGHT_CHARGE_MODE !== \'advisory\' && middayConfigGate(shadowCycleConfig(FORCE_CHARGE_OBJECTIVE, FORCE_CHARGE_COST_MAX_SOC_PCT)) == null;\n'));
  // Every state the server can put on record reaches the banner by the names the card reads.
  for (const key of ['daytimeWhen?', 'announcedLevelPct?', 'announcedExpectedKwh?', 'announcedWindowBound?', 'setBackAtMs?']) assert.ok(CARD.includes(`  ${key}: `), key);
});
