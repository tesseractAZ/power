import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  armFromPlan, coerceActuationState, decideActuation, emptyActuationState, foreignStep, reserveReading, restoreSummaryDue,
  APPLY_VERIFY_AFTER_MS, FOREIGN_RESERVE_SETTLE_MS, restoreGoesOn, type ActuationTickOpts,
} from '../src/nightChargeActuator.js';
import { decideForceCharge, type ForceChargeOpts } from '../src/nightForceCharge.js';
import { asChargeLeg, cancelLeg, coerceCycle, emptyCycle, serializeCycle, type ChargeLegState } from '../src/chargeCycle.js';
import { buildMiddayChargeSummary, daytimeRestoreSpoken, middayChargeAccount, middayRevertDeadlineSpoken, noticeOfLeg, type MiddayClose, type MiddaySummaryText } from '../src/chargeText.js';
import { middaySummaryFromLeg } from '../src/chargeAnnounce.js';
import {
  buildNightChargeApplyFailure, buildNightChargeForeignReserve, buildNightChargeUndoEnded, buildNightChargeMissedApply, buildNightForceChargeOnFailure, type NotifyMessage,
} from '../src/notify.js';
import { MAX_SPOKEN_ADVISORY_CHARS } from '../src/nightChargeActuator.js';

/**
 * v1.228.0 — A DAYTIME CHARGE ON RECORD: what the engine does differently for it, and what it says of it.
 *
 *  L1 — the reserve set back outside the add-on, to the value the charge restores: two answers of after the raise, five minutes apart.
 *  L2 — it then ends as a cancelled charge does: Charge Now off, the restore written and read back, one summary that says why.
 *  L3 — the record on file: the key is there only when it happened.
 *  L4 — every push for what goes wrong names the charge by its window and speaks of today; an overnight one is untouched.
 *  L5 — the summary and the on-peak page say only what holds.
 *  L6 — the answers of the cancel route.     L7 — the driver.
 */

const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const H = 3_600_000, MIN = 60_000;
/** Phoenix (UTC−7), December 2026. */
const phx = (d: number, h: number, m = 0): number => Date.UTC(2026, 11, d, h + 7, m);
const OPEN = phx(29, 10), CLOSE = phx(29, 15), PEAK = phx(29, 16);
const V = OPEN + 3 * MIN; // the raise read back
const EVENING = '2026-12-28'; // Monday: the evening it was planned on
const WHEN = 'Tuesday 10am–3pm';

const leg = (o: Partial<ChargeLegState> = {}): ChargeLegState => asChargeLeg({
  ...emptyActuationState(), day: EVENING, targetPct: 50, buyKwh: 34, windowStartMs: OPEN, windowEndMs: CLOSE, nextOnPeakStartMs: PEAK,
  applyAttemptedAtMs: OPEN, attemptBaselinePct: 16, appliedAtMs: OPEN, applyLastAttemptMs: OPEN, priorReservePct: 16, applyVerifiedAtMs: V,
  forceChargeCeilingPct: 91, forceChargeRides: true, forceChargeSlots: [1, 2, 3], ...o,
}, { leg: 'cost', windowKind: 'super_off_peak', announcedLevelPct: 90, announcedExpectedKwh: 34, ...o });
const tick = (o: Partial<ActuationTickOpts> = {}): ActuationTickOpts => ({
  mode: 'auto', writeReady: true, currentReservePct: 50, socCoherent: true, vitalsLevel: 'normal', gridPresent: true, ...o,
} as ActuationTickOpts);

/* ══ L1 — set back ════════════════════════════════════════════════════════════ */

test('★★★ L1 set back during a daytime charge: the first answer is recorded, the same five minutes later ends it; nothing sooner', () => {
  const at = V + 40 * MIN;
  const seen = decideActuation(leg(), at, tick({ currentReservePct: 16, reserveReadAtMs: at - 20_000 }));
  assert.deepEqual(seen, { kind: 'foreignSeen', pct: 16 });
  const pending = leg({ foreignReservePct: 16, foreignSeenAtMs: at });
  for (const [after, want] of [[MIN, 'none'], [FOREIGN_RESERVE_SETTLE_MS - 1, 'none'], [FOREIGN_RESERVE_SETTLE_MS, 'setBack'], [H, 'setBack']] as const) {
    const now = at + after;
    assert.deepEqual(decideActuation(pending, now, tick({ currentReservePct: 16, reserveReadAtMs: now - 20_000 })), want === 'none' ? { kind: 'none' } : { kind: 'setBack', pct: 16 }, String(after));
  }
});

test('★★★ L1 the same value in an answer of before the raise had read back, or of no known time, says nothing: it neither starts nor clears a sighting', () => {
  const at = V + 7 * MIN;
  for (const pending of [leg(), leg({ foreignReservePct: 16, foreignSeenAtMs: at - 6 * MIN })]) {
    for (const reserveReadAtMs of [OPEN - 5 * MIN, OPEN, V, null, undefined]) {
      assert.deepEqual(decideActuation(pending, at, tick({ currentReservePct: 16, reserveReadAtMs })), { kind: 'none' }, String(reserveReadAtMs));
    }
    // An hour on as well: the age is the answer's own, not the write's.
    assert.deepEqual(decideActuation(pending, V + 2 * H, tick({ currentReservePct: 16, reserveReadAtMs: OPEN - MIN })), { kind: 'none' });
  }
});

test('★★★ L1 the raised value read again clears the sighting; another value is the foreign rule\'s, as at night', () => {
  const at = V + H;
  const pending = leg({ foreignReservePct: 16, foreignSeenAtMs: at - 6 * MIN });
  assert.deepEqual(decideActuation(pending, at, tick({ currentReservePct: 50, reserveReadAtMs: at })), { kind: 'foreignCleared' });
  assert.deepEqual(decideActuation(pending, at, tick({ currentReservePct: 30, reserveReadAtMs: at })), { kind: 'foreignSeen', pct: 30 });
  assert.deepEqual(decideActuation(leg({ foreignReservePct: 30, foreignSeenAtMs: at - 6 * MIN }), at, tick({ currentReservePct: 30, reserveReadAtMs: at })), { kind: 'foreignSettled', pct: 30 });
  assert.deepEqual(decideActuation(leg({ foreignReservePct: 30, foreignSeenAtMs: at - 6 * MIN }), at, tick({ currentReservePct: 16, reserveReadAtMs: at })), { kind: 'foreignSeen', pct: 16 }, 'a different value starts over');
  assert.deepEqual(decideActuation(pending, at, tick({ currentReservePct: null, reserveReadAtMs: at })), { kind: 'none' });
});

test('★★★ L1 at the close, on a cancel, or with the grid lost the restore comes first: a pending sighting never holds it', () => {
  const pending = leg({ foreignReservePct: 16, foreignSeenAtMs: CLOSE - 6 * MIN });
  const back = { currentReservePct: 16, reserveReadAtMs: CLOSE };
  assert.deepEqual(decideActuation(pending, CLOSE, tick(back)), { kind: 'revert', restorePct: 16 });
  assert.deepEqual(decideActuation({ ...pending, cancelled: true }, CLOSE - MIN, tick(back)), { kind: 'revert', restorePct: 16 });
  assert.deepEqual(decideActuation(pending, CLOSE - MIN, tick({ ...back, gridPresent: false })), { kind: 'revert', restorePct: 16, gridLossAbort: true });
});

test('★★★ L1 a raise that has not read back is the apply ladder\'s: the old value is no set-back', () => {
  const s = leg({ applyVerifiedAtMs: null });
  const now = OPEN + APPLY_VERIFY_AFTER_MS;
  assert.deepEqual(decideActuation(s, now, tick({ currentReservePct: 16, reserveReadAtMs: now })), { kind: 'retryApply', targetPct: 50 });
});

test('★★★ L1 at night nothing changes: on every reading, sighting and answer time the rule is foreignStep\'s', () => {
  let n = 0;
  const now = V + H;
  for (const windowKind of ['overnight', undefined, null] as const) {
    for (const priorReservePct of [16, 30, 50, null]) for (const targetPct of [50, 45, null]) for (const applyLastAttemptMs of [OPEN, null]) {
      for (const live of [null, 0, 9, 10, 16, 30, 45, 50, 51, 16.5]) for (const seen of [null, now - MIN, now - 6 * MIN]) for (const pct of [16, 30, null]) {
        for (const readAt of [undefined, null, OPEN - MIN, V, now]) {
          const s = { ...leg({ priorReservePct, targetPct, applyLastAttemptMs, foreignSeenAtMs: seen, foreignReservePct: pct }), windowKind } as unknown as ChargeLegState;
          assert.deepEqual(reserveReading(s, live, readAt, now), foreignStep(s, live, now)); n++;
          const d = { ...s, windowKind: 'super_off_peak' } as ChargeLegState;
          // By day only the one value differs.
          if (live == null || live !== priorReservePct || priorReservePct === targetPct) assert.deepEqual(reserveReading(d, live, readAt, now), foreignStep(d, live, now));
        }
      }
    }
  }
  assert.ok(n > 10_000, String(n));
});

/* ══ L2 — it ends as a cancelled charge ══════════════════════════════════════════ */

const ended = (o: Partial<ChargeLegState> = {}): ChargeLegState => leg({ cancelled: true, setBackAtMs: V + H, forceChargeCeilingArmedAtMs: OPEN, forceChargeOnAtMs: OPEN + 5 * MIN, forceChargeOnVerifiedAtMs: OPEN + 7 * MIN, ...o } as Partial<ChargeLegState>);

test('★★★ L2 the restore is written though the panel reads its value already, and the leg is closed by a reading of after it', () => {
  const now = V + H + MIN;
  assert.deepEqual(decideActuation(ended(), now, tick({ currentReservePct: 16, reserveReadAtMs: now })), { kind: 'revert', restorePct: 16 });
  const sent = ended({ revertedAtMs: now, revertLastAttemptMs: now });
  assert.deepEqual(decideActuation(sent, now + MIN, tick({ currentReservePct: 16, reserveReadAtMs: now - MIN })), { kind: 'none' }, 'an answer of before the restore');
  assert.deepEqual(decideActuation(sent, now + 2 * MIN, tick({ currentReservePct: 16, reserveReadAtMs: now + MIN })), { kind: 'revertVerified' });
  assert.equal(restoreSummaryDue({ ...sent, revertVerifiedAtMs: now + 2 * MIN }, now + 2 * MIN), 'readBack');
  // The two readings were wrong after all and the reserve still stands raised: the restore is what ends it.
  assert.deepEqual(decideActuation(sent, now + 2 * MIN, tick({ currentReservePct: 50, reserveReadAtMs: now + MIN })).kind, 'none');
});

test('★★★ L2 the Charge Now of ours goes off at once', () => {
  const now = V + H;
  const o = {
    enabled: true, slotsOn: [1, 2, 3], connectedSlots: [1, 2, 3], slotsReadAtMs: now, poolSocPct: 70, reservePct: 16, gridPresent: true, vitalsLevel: 'normal', socCoherent: true,
    writeReady: true, mode: 'auto', ceilingReadbackPct: 91,
  } as unknown as ForceChargeOpts;
  const a = decideForceCharge(ended(), now, o);
  assert.equal(a.kind, 'off', JSON.stringify(a));
  assert.equal((a as { reason?: string }).reason, 'cancelled');
});

/* ══ L3 — on file ═════════════════════════════════════════════════════════════ */

test('★★ L3 the key is on the record only when it happened, and survives a restart', () => {
  assert.ok(!('setBackAtMs' in emptyActuationState()));
  assert.ok(!('setBackAtMs' in coerceActuationState(JSON.parse(JSON.stringify(leg())))));
  for (const bad of [null, 'x', NaN]) assert.ok(!('setBackAtMs' in coerceActuationState({ ...leg(), setBackAtMs: bad })));
  const c = coerceCycle(JSON.parse(JSON.stringify(serializeCycle({ ...emptyCycle(), active: ended() }))));
  assert.equal(c.active.setBackAtMs, V + H);
  assert.equal(c.active.cancelled, true);
  assert.equal(c.active.windowKind, 'super_off_peak');
  // An evening's new arm starts without it.
  assert.equal(typeof armFromPlan, 'function');
});

/* ══ L4 — the pushes for what goes wrong ════════════════════════════════════════ */

/** An object literal of index.ts, evaluated with `env` as its scope. */
const inline = (head: string, tail: string, env: object): NotifyMessage => {
  const a = INDEX.indexOf(head);
  assert.ok(a > 0 && INDEX.indexOf(head, a + 1) < 0, head);
  const from = INDEX.lastIndexOf('noticeOfLeg(state, {', a);
  const b = INDEX.indexOf(tail, a);
  assert.ok(from > 0 && a - from < 120 && b > a, tail);
  const js = ts.transpileModule(`return ${INDEX.slice(from, b + tail.length)}`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\n}`) as (e: object) => NotifyMessage)({ noticeOfLeg, restoreGoesOn, ...env });
};
/** Every push a charge of `s` can bring when something goes wrong, in every branch a leg with no outage line reaches. */
const pushes = (s: ChargeLegState): NotifyMessage[] => {
  const out: NotifyMessage[] = [];
  for (const expectedKwh of [34, 0, null]) for (const currentReservePct of [16, null]) {
    out.push(noticeOfLeg(s, buildNightChargeApplyFailure({ day: s.day, currentReservePct, targetPct: 50, applyRetries: 3, expectedKwh })));
  }
  for (const slots of [[1, 2, 3], [2]]) for (const noRetry of [true, false]) for (const retries of [0, 2]) for (const ceilingPct of [91, null]) {
    for (const outOfPoolSlots of [null, [2]]) out.push(noticeOfLeg(s, buildNightForceChargeOnFailure({ day: s.day, slots, ourSlots: [1, 2, 3], retries, noRetry, ceilingPct, outOfPoolSlots })));
  }
  out.push(noticeOfLeg(s, buildNightChargeForeignReserve({ day: s.day, pct: 30, targetPct: 50, restorePct: 16 })));
  out.push(noticeOfLeg(s, buildNightChargeUndoEnded({ day: s.day, targetPct: 50, restorePct: 16 })));
  for (const [unconfirmed, deadline] of [[true, false], [false, true], [false, false]]) {
    out.push(inline("dedupId: 'night_charge_force_charge_stuck',", '\n    })', { state: { ...s, forceChargeOffRetries: 3 }, unconfirmed, action: { slots: [1, 2], deadline } }));
  }
  // While the restore is sent on, and once a day has gone since the window's end.
  for (const nowMs of [CLOSE + 12 * MIN, CLOSE + 25 * H]) {
    out.push(inline("dedupId: 'night_charge_revert_readback_failure',", '\n      })', { state: { ...s, revertedAtMs: CLOSE, revertRetries: 3 }, action: { restorePct: 16 }, nowMs }));
  }
  return out;
};

test('★★★ L4 a daytime charge: each push names it by its window, and none speaks of tonight, the morning or the evening it was planned on', () => {
  const said = pushes(leg());
  assert.ok(said.length > 40, String(said.length));
  for (const m of said) {
    const t = `${m.title} ¦ ${m.body}`;
    assert.doesNotMatch(t, /tonight|overnight|morning|night-charge for|night charge (set|leaves)|2026-/i, t);
    assert.ok(m.body.includes(`the ${WHEN} charge`) || m.body.includes(`The ${WHEN} charge`), t);
    assert.doesNotMatch(t, /undefined|null|NaN|charge charge|The the/, t);
  }
  const has = (x: string): void => assert.ok(said.some((m) => m.body.includes(x)), x);
  has("The supervised reserve write for the Tuesday 10am–3pm charge was accepted by the EcoFlow cloud");
  has("Today's planned charge (~34 kWh expected) will not happen; the pool stays on its normal floor. No action needed today");
  has('The Tuesday 10am–3pm charge switched force-charge ("Charge Now") ON, but');
  has("Today's buy above the 50% reserve");
  has('not the 50% the Tuesday 10am–3pm charge set, nor the 16% it would restore');
  has('so the add-on leaves it at 30%');
  has('The restore after the Tuesday 10am–3pm charge was accepted by the EcoFlow cloud');
  const stuck = said.filter((m) => m.dedupId === 'night_charge_revert_readback_failure').map((m) => m.body);
  assert.deepEqual(stuck.map((b) => b.endsWith('or check the SHP2 cloud link. The add-on goes on sending the restore every quarter of an hour, for up to a day after the end of the window.')), [true, false]);
  assert.ok(stuck[1].endsWith('or check the SHP2 cloud link. The restore is not sent again, and the add-on starts no charge while the panel shows 50%.'), 'it is said only while it is so');
  has('was raised to 50% for the Tuesday 10am–3pm charge and has not been read back at 16% since. Its window ended more than a day ago');
});

test('★★★ L4 an overnight charge\'s message is the same object, and so is one with no window on record', () => {
  const m: NotifyMessage = { severity: 'warning', title: "Tonight's", body: `The night-charge for ${EVENING} tonight` };
  assert.equal(noticeOfLeg({ ...leg(), windowKind: 'overnight' }, m), m);
  assert.equal(noticeOfLeg({ ...leg(), windowKind: undefined }, m), m);
  assert.equal(noticeOfLeg({ ...leg(), windowStartMs: null }, m), m);
  for (const night of pushes(leg({ windowKind: 'overnight' } as Partial<ChargeLegState>))) assert.match(night.body, new RegExp(EVENING));
  // The missed charge speaks by the day of its window already.
  const missed = buildNightChargeMissedApply({ day: EVENING, windowStartMs: OPEN, windowEndMs: CLOSE, windowKind: 'super_off_peak', nowMs: OPEN + 31 * MIN } as never);
  assert.doesNotMatch(`${missed.title} ${missed.body}`, /tonight|overnight/i, missed.body);
});

/* ══ L5 — the summary and the on-peak page ════════════════════════════════════════ */

const summary = (o: Partial<MiddaySummaryText> = {}): NotifyMessage => buildMiddayChargeSummary({
  windowStartMs: OPEN, windowEndMs: CLOSE, targetPct: 50, restorePct: 16, restoredAtMs: CLOSE, expectedKwh: 34, forceCharge: { kind: 'ran', expectedLeg: true, stopPct: 90 } as never,
  forceChargeOffAtMs: phx(29, 14, 41), forceChargeOffReason: 'target', onPeak: { startMs: PEAK, endMs: phx(29, 19) }, ended: 'window', ...o,
});

test('★★★ L5 a charge ended by a reserve set back says so, with Charge Now only where it ran, and never "completed" or "cancelled"', () => {
  const m = summary({ ended: 'setBack', restoredAtMs: phx(29, 11, 20), forceChargeOffAtMs: phx(29, 11, 19) });
  assert.equal(m.title, 'Charge (Tue 10am–3pm): ended — the reserve was set back to 16%');
  assert.equal(m.body, 'Charge (Tue 10am–3pm) ended: the backup reserve was set back to 16% outside the add-on (the EcoFlow app, or the panel itself) while the charge held it at 50%, '
    + 'Charge Now was switched off at 11:19 AM, and nothing more is charged before the next evening plan.');
  const none = summary({ ended: 'setBack', forceChargeOffAtMs: null });
  assert.doesNotMatch(none.body, /Charge Now/);
  const acked = summary({ ended: 'setBack', restore: 'acknowledged' });
  assert.match(acked.body, / The restore to 16% was sent as well \(the EcoFlow cloud acknowledged it\), and the panel has not read it back yet\.$/);
  for (const x of [m, none, acked]) assert.doesNotMatch(`${x.title} ${x.body}`, /completed|cancelled/);
});

test('★★★ L5 "before the on-peak" is said only of a restore that came before it', () => {
  assert.match(summary().body, /was restored to 16% at 3:00 PM, before the 4–7pm on-peak\./);
  assert.match(summary({ restoredAtMs: PEAK - 1 }).body, /before the 4–7pm on-peak/);
  for (const restoredAtMs of [PEAK, phx(29, 17, 12)]) for (const restore of ['readBack', 'acknowledged'] as const) assert.doesNotMatch(summary({ restoredAtMs, restore }).body, /before the/);
});

test('★★★ L5 a charge that ended early says when the next one is planned, not "today": the evening after may charge from eleven', () => {
  for (const ended of ['cancelled', 'gridLoss'] as const) for (const restore of ['readBack', 'acknowledged'] as const) {
    const m = summary({ ended, restore, restoredAtMs: phx(29, 11, 2) });
    assert.match(m.body, /[Nn]othing more is charged before the next evening plan\.$/, `${ended} ${restore}`);
    assert.doesNotMatch(m.body, /today/);
  }
});

test('★★★ L5a a charge that ended early with its Charge Now not confirmed off does not say that nothing more is charged', () => {
  const STILL = 'Charge Now is not confirmed off yet: it is ordered off again until the panel reads it off, and after that nothing more is charged before the next evening plan.';
  const at = phx(29, 13, 52);
  const ORDERED = 'Charge Now was ordered off at 1:51 PM; once the panel reads it off, nothing more is charged before the next evening plan.';
  for (const [o, end] of [
    [{ ended: 'setBack' }, `while the charge held it at 50%. ${STILL}`],
    [{ ended: 'setBack', restore: 'acknowledged' }, ` The restore to 16% was sent as well (the EcoFlow cloud acknowledged it), and the panel has not read it back yet.`],
    [{ ended: 'cancelled' }, `the reserve, held at 50%, is restored to 16%. ${STILL}`],
    [{ ended: 'gridLoss' }, `the reserve, held at 50%, is restored to 16%. ${STILL}`],
    [{ ended: 'cancelled', restore: 'acknowledged' }, `and the panel has not read it back yet. ${STILL}`],
  ] as Array<[Partial<MiddaySummaryText>, string]>) {
    const on = summary({ ...o, restoredAtMs: at, forceChargeStillOn: 'unconfirmed' }).body;
    assert.ok(on.endsWith(end), on);
    assert.equal(on.split(STILL).length, 2, 'said once');
    assert.doesNotMatch(on, /was switched off|Nothing more is charged|16% and nothing more/);
    // Its OFF went a minute ago: the ordinary course of a stop, told as that and not as a fault.
    assert.equal(summary({ ...o, restoredAtMs: at, forceChargeStillOn: 'ordered', forceChargeOffAtMs: at - MIN }).body, on.replace(STILL, ORDERED));
    assert.equal(summary({ ...o, restoredAtMs: at, forceChargeStillOn: 'ordered', forceChargeOffAtMs: null }).body, on, 'no time of an order, no order told');
    const off = summary({ ...o, restoredAtMs: at }).body;
    assert.doesNotMatch(off, /not confirmed off/);
    assert.match(off, /[Nn]othing more is charged before the next evening plan\./);
  }
  // From the record: switched on by the add-on, and no reading of it off yet.
  const from = (o: Partial<ChargeLegState>) => middaySummaryFromLeg(leg(o), {
    restorePct: 16, restoredAtMs: at, expectedKwh: 34, forceCharge: { kind: 'none', expectedLeg: false }, onPeak: null, ended: 'cancelled',
  }).forceChargeStillOn;
  assert.equal(from({ forceChargeOnAtMs: OPEN + 3 * H }), 'unconfirmed', 'no OFF was accepted yet');
  assert.equal(from({ forceChargeOnAtMs: OPEN + 3 * H, forceChargeOffAtMs: at - MIN }), 'ordered');
  assert.equal(from({ forceChargeOnAtMs: OPEN + 3 * H, forceChargeOffAtMs: at - 7 * MIN, forceChargeOffRetries: 1 }), 'unconfirmed', 'it had to be sent again');
  assert.equal(from({ forceChargeOnAtMs: OPEN + 3 * H, forceChargeOffAtMs: at - MIN, forceChargeOffVerifiedAtMs: at }), undefined);
  assert.equal(from({}), undefined, 'it was never switched on');
});

test('★★★ L5e the restore refused, or not taken: a daytime charge is spoken of by its hours, and what it costs is true at every level of the pool', () => {
  const day = { windowKind: 'super_off_peak' as const, windowStartMs: OPEN, windowEndMs: CLOSE };
  const refused = daytimeRestoreSpoken(day, { kind: 'refused', targetPct: 50, restorePct: 16 })!;
  assert.equal(refused.en, 'Critical. The backup reserve could not be restored after the 10 AM to 3 PM charge. It is stuck at 50 percent instead of 16 percent. Retries continue. '
    + 'Meanwhile the house can buy grid power instead of using the battery. Check the Power panel.');
  const notTaken = daytimeRestoreSpoken(day, { kind: 'notTaken', targetPct: 50, restorePct: 16 })!;
  assert.equal(notTaken.en, 'Critical. The backup reserve was restored after the 10 AM to 3 PM charge but the panel did not accept it. It is stuck at 50 percent instead of 16 percent. '
    + 'Meanwhile the house can buy grid power instead of using the battery. Check the Power panel.');
  for (const s of [refused, notTaken]) {
    assert.ok(s.en.length + s.es.length <= MAX_SPOKEN_ADVISORY_CHARS, `${s.en.length + s.es.length} characters: longer than that the second language is cut`);
    assert.match(s.es, /^Alarma crítica\. Alarma crítica\. .* 50 por ciento .* 16 por ciento\..* Mientras siga así, la casa puede comprar energía de la red en lugar de usar la batería\. Revise el panel Power\.$/);
    assert.doesNotMatch(`${s.en} ${s.es}`, /night|morning|noche|mañana por la mañana/i);
    // The panel gives the house back to the battery only some twenty points above the raised reserve: "at 50 percent or below" was said of a pool of 65 % on the grid.
    assert.doesNotMatch(`${s.en} ${s.es}`, /or below|o menos|will buy|comprará/);
  }
  for (const other of [{ ...day, windowKind: 'overnight' as const }, { ...day, windowKind: null }, { ...day, windowStartMs: null }, { ...day, windowEndMs: null }]) {
    assert.equal(daytimeRestoreSpoken(other, { kind: 'refused', targetPct: 50, restorePct: 16 }), null, 'an overnight charge keeps its own words');
  }
  // Both critical announcements take them, and an overnight one falls through to the words it had.
  for (const kind of ['notTaken', 'refused']) assert.equal(INDEX.split(`daytimeRestoreSpoken(state, { kind: '${kind}', targetPct: state.targetPct, restorePct: action.restorePct })`).length - 1, 1, kind);
  assert.equal(INDEX.match(/if \(day != null\) await broadcast\.announce\('critical', day\.en, day\.es\);\n\s+else await broadcast\.announce\(\n\s+'critical',\n/g)?.length, 2);
});

/* The close: what the pool read, and what went wrong. A daytime charge that ended far under its level read "completed", on the phone and on the card. */
const close = (o: Partial<MiddayClose> = {}): MiddayClose => ({ poolPct: 89.2, readLate: false, announcedPct: 88, windowBound: false, low: false, ...o });
const account = (o: Partial<MiddaySummaryText>) => middayChargeAccount({
  windowStartMs: OPEN, windowEndMs: CLOSE, targetPct: 50, restorePct: 16, restoredAtMs: CLOSE, expectedKwh: 11, forceCharge: { kind: 'ran', expectedLeg: true, stopPct: 88 },
  forceChargeOffAtMs: phx(29, 14, 20), forceChargeOffReason: 'target', onPeak: { startMs: PEAK, endMs: phx(29, 19) }, ended: 'window', close: close(), ...o,
} as MiddaySummaryText);

test('★★★ L5b a charge that reached its level: completed, with the pool at the close beside the level announced', () => {
  const a = account({});
  assert.equal(a.closeFlag, null);
  assert.equal(a.message.title, 'Charge (Tue 10am–3pm): reserve restored to 16%');
  assert.equal(a.message.body, 'Charge (Tue 10am–3pm) completed: reserve held at 50%, and Charge Now switched off at ~88% at 2:20 PM (about 11 kWh expected); '
    + 'the pool read 89.2% at the close, against the ~88% announced; the reserve was restored to 16% at 3:00 PM, before the 4–7pm on-peak. Delivery vs plan scores in the ledger after the cycle ends.');
  // Read too late to be the close's, or not at all: said as what it is.
  assert.match(account({ close: close({ readLate: true, poolPct: 84 }) }).message.body, /; the pool reads 84% now, past the window's close, against the ~88% announced; /);
  assert.match(account({ close: close({ poolPct: null }) }).message.body, /; the pool was not read at the close \(no fresh panel reading\), against the ~88% announced; /);
  assert.match(account({ close: close({ windowBound: true, announcedPct: 88.4 }) }).message.body, /; the pool read 89\.2% at the close; the notice said the window would close before ~88\.4%; /);
  assert.match(account({ close: close({ announcedPct: null }) }).message.body, /; the pool read 89\.2% at the close; the reserve was restored/);
  // With nothing known of the close, not a word of it, as before.
  assert.doesNotMatch(account({ close: null }).message.body, /the pool/);
});

test('★★★ L5c what went wrong stands in the title, in the lead and on the card, and never "completed"', () => {
  const ran = { kind: 'ran', expectedLeg: true, stopPct: 88 }, fc = (o: object) => ({ expectedLeg: true, stopPct: 88, ...o });
  const low = close({ poolPct: 57, low: true });
  const rows: Array<[string, object, string, RegExp]> = [
    ['Charge Now switched off early', { forceCharge: ran, forceChargeOffAtMs: CLOSE, forceChargeOffReason: 'windowEnd', close: low }, 'fell short (57% at the close, ~88% announced)', /^Charge \(Tue 10am–3pm\) fell short of the level announced: /],
    ['Charge Now never ran', { forceCharge: fc({ kind: 'neverStarted' }), forceChargeOffAtMs: null, close: low }, 'Charge Now did not run', /closed without Charge Now: .*Charge Now toward ~88% never started; the pool read 57% at the close/],
    ['Charge Now refused', { forceCharge: fc({ kind: 'failed', partialSlots: null }), forceChargeOffAtMs: null, close: low }, 'Charge Now did not take effect', /closed without Charge Now: .*did not take effect; the pool read 57%/],
    ['…on one slot', { forceCharge: fc({ kind: 'failed', partialSlots: [2] }), forceChargeOffAtMs: null, close: low }, 'Charge Now not applied on slot(s) 2', /closed with Charge Now not applied on every slot: .*slot\(s\) 2/],
    ['Charge Now not confirmed', { forceCharge: fc({ kind: 'unconfirmed' }), forceChargeOffAtMs: null, close: low }, 'Charge Now not confirmed', /closed with Charge Now not confirmed: .*never confirmed it/],
    ['the grid lost', { ended: 'gridLoss', restoredAtMs: phx(29, 13, 56), close: low }, 'stopped (grid lost)', / stopped: the grid was lost during the window: /],
  ];
  for (const [what, o, flag, body] of rows) {
    const a = account(o as Partial<MiddaySummaryText>);
    assert.equal(a.closeFlag, flag, what);
    assert.ok(a.message.title.startsWith(`Charge (Tue 10am–3pm): ${flag} — reserve restored to 16%`), `${what}: ${a.message.title}`);
    assert.match(a.message.body, body, what);
    assert.doesNotMatch(`${a.message.title} ${a.message.body}`, /completed/, what);
    assert.equal(a.message.severity, 'info', what);
  }
});

test('★★★ L5f at the close with Charge Now still read on: it was ordered off, or is not confirmed off; "switched off" only once the panel reads it', () => {
  const body = (o: Partial<MiddaySummaryText>) => account({ forceChargeOffAtMs: CLOSE, forceChargeOffReason: 'windowEnd', ...o } as Partial<MiddaySummaryText>).message.body;
  const reached = { forceChargeOffAtMs: phx(29, 14, 20), forceChargeOffReason: 'target' } as Partial<MiddaySummaryText>;
  const ORDERED = { forceChargeStillOn: 'ordered' } as Partial<MiddaySummaryText>, OPEN_STILL = { forceChargeStillOn: 'unconfirmed' } as Partial<MiddaySummaryText>;
  const NOT = 'is not confirmed off yet (it is ordered off again until the panel reads it off)';
  assert.match(body({}), /, and Charge Now ran toward ~88% and switched off at 3:00 PM \(about 11 kWh expected\); /);
  assert.match(body(ORDERED), /, and Charge Now ran toward ~88% and was ordered off at 3:00 PM \(about 11 kWh expected\); /);
  assert.ok(body(OPEN_STILL).includes(`, and Charge Now ran toward ~88% and ${NOT} (about 11 kWh expected); `), body(OPEN_STILL));
  assert.match(body({ ...reached, ...ORDERED }), /, and Charge Now reached ~88% and was ordered off at 2:20 PM /);
  assert.ok(body({ ...ORDERED, forceChargeOffAtMs: null }).includes(` and ${NOT} `), 'no time of an order, no order told');
  // The same where it was switched on and never read on, or not on every slot.
  const failed = { kind: 'failed', expectedLeg: true, stopPct: 88, partialSlots: [2] } as never, unread = { kind: 'unconfirmed', expectedLeg: true, stopPct: 88 } as never;
  assert.match(body({ forceCharge: failed, ...ORDERED }), /was switched ON but did not take effect on slot\(s\) 2, and was ordered off at 3:00 PM; the pool read /);
  assert.ok(body({ forceCharge: unread, ...OPEN_STILL }).includes(`was switched ON but the panel never confirmed it, and ${NOT}; the pool read `));
  assert.doesNotMatch(body({ forceCharge: failed }), /ordered off|confirmed off/);
});

test('★★★ L5d nothing went wrong: the level reached although a readback failed, no level above the reserve announced, or a person ended it', () => {
  const fc = (o: object) => ({ expectedLeg: true, stopPct: 88, ...o }) as never;
  // The pool got to the level: Charge Now "did not take effect" would deny it, and its missing readback is all there is to say.
  const failed = account({ forceCharge: fc({ kind: 'failed', partialSlots: null }), forceChargeOffAtMs: null });
  assert.equal(failed.closeFlag, 'Charge Now not confirmed');
  assert.match(failed.message.body, /was switched ON and its readback check failed; the pool read 89\.2%/);
  assert.equal(account({ forceCharge: fc({ kind: 'unconfirmed' }), forceChargeOffAtMs: null }).closeFlag, null);
  assert.equal(account({ forceCharge: fc({ kind: 'neverStarted' }), forceChargeOffAtMs: null }).closeFlag, null, 'the sun alone brought it there');
  // …but a reading of after the close proves nothing of it.
  assert.equal(account({ forceCharge: fc({ kind: 'unconfirmed' }), forceChargeOffAtMs: null, close: close({ readLate: true }) }).closeFlag, 'Charge Now not confirmed');
  // Announced at the reserve itself: Charge Now was never asked for.
  assert.equal(account({ forceCharge: fc({ kind: 'neverStarted' }), forceChargeOffAtMs: null, close: close({ poolPct: 49, announcedPct: 50 }) }).closeFlag, null);
  for (const ended of ['cancelled', 'setBack'] as const) assert.equal(account({ ended, close: close({ poolPct: 57, low: true }) }).closeFlag, null, ended);
});

test('★★★ L5 the on-peak page: what the raised reserve can cost is said, with no level it would start at, and never as a purchase under way', () => {
  for (const targetPct of [50, 45]) for (const restorePct of [16, null]) for (const forceChargeOffOpen of [true, false]) {
    const p = middayRevertDeadlineSpoken({
      windowStartMs: OPEN, windowEndMs: CLOSE, stage: 'onPeak', unknown: false, targetPct, restorePct, onPeakStartMs: PEAK, forceChargeOffOpen, retrying: true, resendOnReport: null,
    });
    assert.doesNotMatch(p.en, /is buying grid power/);
    assert.doesNotMatch(p.es, /está comprando/);
    assert.match(p.en, / Meanwhile the house can buy grid power at the peak rate\.|; the house can buy at the peak rate\./);
    assert.match(p.es, / Mientras siga así, la casa puede comprar energía de la red a la tarifa punta\.|; la casa puede comprar a tarifa punta\./);
    assert.doesNotMatch(`${p.en} ${p.es}`, /or below|at that level|o menos|a ese nivel/);
    assert.ok(p.en.length + p.es.length <= MAX_SPOKEN_ADVISORY_CHARS, String(p.en.length + p.es.length));
    assert.match(p.en, restorePct != null ? /16 percent in the EcoFlow app|16 percent and switch Charge Now off in the EcoFlow app/ : /its usual level/);
  }
});

/* ══ L6 — the cancel route's answers ═══════════════════════════════════════════════ */

test('★★ L6 nothing left to cancel: a daytime charge is not called tonight\'s; tonight\'s keeps its words', () => {
  const ask = (s: ChargeLegState): string => { const r = cancelLeg({ ...emptyCycle(), active: s }, null); assert.equal(r.ok, false); return (r as { error: string }).error; };
  assert.equal(ask(leg({ revertedAtMs: CLOSE })), 'this charge’s write already completed and reverted');
  assert.equal(ask(leg({ foreignSettledAtMs: V + H, foreignReservePct: 30 })), 'the reserve was set to 30% outside the add-on; nothing of this charge’s write is left to cancel');
  const night = { windowKind: 'overnight' } as Partial<ChargeLegState>;
  assert.equal(ask(leg({ ...night, revertedAtMs: CLOSE })), 'tonight’s write already completed and reverted');
  assert.equal(ask(leg({ ...night, foreignSettledAtMs: V + H, foreignReservePct: 30 })), 'the reserve was set to 30% outside the add-on; nothing of tonight’s write is left to cancel');
  // One that ended on a set-back is still restored by a cancel pressed then: nothing refuses it.
  assert.equal(cancelLeg({ ...emptyCycle(), active: ended() }, null).ok, true);
});

/* ══ L7 — the driver ══════════════════════════════════════════════════════════════ */

test('★★★ L7 index.ts: the set-back is stamped with the cancel in one record, before anything is said; the summary reads it; each push goes through the wording', () => {
  const at = INDEX.indexOf("  if (action.kind === 'setBack') {\n");
  const b = INDEX.slice(at, INDEX.indexOf('\n  }\n', at));
  const stamp = b.indexOf('persistNightActuation({ ...state, cancelled: true, setBackAtMs: nowMs, foreignReservePct: null, foreignSeenAtMs: null, lastError: null });');
  assert.ok(at > 0 && stamp > 0 && stamp < b.indexOf('app.log.warn(') && stamp < b.indexOf('recordMiddayCancelled(state.day)'), b);
  assert.doesNotMatch(b, /setBackupReserveSoc|setChannelForceCharge|sendNotification/, 'the restore, the OFF and the summary are the engine\'s own steps');
  assert.ok(INDEX.includes("      ended: endedBy, restore,\n      ...(state.setBackAtMs != null ? { ended: 'setBack' as const } : {}),"));
  for (const call of [
    'await sendNotification(loadNotifyConfig(), noticeOfLeg(state, buildNightChargeApplyFailure({',
    'await sendNotification(loadNotifyConfig(), noticeOfLeg(state, buildNightForceChargeOnFailure({',
    'void sendNotification(loadNotifyConfig(), noticeOfLeg(state, buildNightChargeForeignReserve({', 'void sendNotification(loadNotifyConfig(), noticeOfLeg(s, buildNightChargeUndoEnded({',
  ]) assert.equal(INDEX.split(call).length - 1, 1, call);
  for (const builder of ['buildNightChargeApplyFailure({', 'buildNightForceChargeOnFailure({', 'buildNightChargeForeignReserve({', 'buildNightChargeUndoEnded({']) assert.equal(INDEX.split(builder).length - 1, 1, builder);
});
