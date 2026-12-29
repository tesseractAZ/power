import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildNightChargeMorningSummary, nightChargeMorningAccount, lowFinish, windowBoundClose, LOW_FINISH_TOLERANCE_PTS,
  type NightChargeCostClose, type NightMorningInput,
} from '../src/notify.js';
import { emptyActuationState, coerceActuationState } from '../src/nightChargeActuator.js';
import { actuationBannerState, actuationBannerVisible, type BannerTextActuation } from '../../web/src/cards/nightChargeText.js';
import { asChargeLeg, coerceLegState, emptyLegState } from '../src/chargeCycle.js';
import { chargeEndsShortOfLevel, chargeIsWindowBound } from '../src/nightChargeAdvisor.js';

/**
 * v1.213.0 — A NIGHT THAT FINISHED LOW IS NOT "COMPLETED", ON THE PUSH OR ON THE WEB CARD (notify.ts nightChargeMorningAccount, lowFinish;
 * index.ts sendRestoreSummary; web nightChargeText.ts).
 *
 * The push named a slot that never charged while the card read "Completed — reserve restored to 16%" for six hours; and a force-charge that
 * ran and closed 20 points short went out as "completed" on both. Now the summary's own flag goes on the record and the card says it, and a
 * close read more than a point under the level announced is a failure, whatever the force-charge did.
 *
 *  F1 — lowFinish.   F2 — the words of a low finish, on every kind of night.   F3 — what is never one.
 *  F4 — the flag: the title's, and a line night's for the card alone.   F5 — the card.   F6 — the wiring.
 *  F7 (v1.213.2) — a night the evening notice said the window closes short of: never a low finish, on any tariff.
 */

const DAY = '2026-12-08';
const TAIL = "Delivery vs plan scores in the ledger at tomorrow evening's update.";
type FC = NonNullable<NightMorningInput['forceCharge']>;
const ran: FC = { kind: 'ran', stopPct: 76.3, expectedLeg: true };
const unconfirmed: FC = { kind: 'unconfirmed', stopPct: 76.3, expectedLeg: true };
const never: FC = { kind: 'neverStarted', stopPct: 76.3, expectedLeg: true };
const failed3: FC = { kind: 'failed', stopPct: 76.3, expectedLeg: true, partialSlots: [3] };
const close = (poolPct: number | null, o: Partial<NightChargeCostClose> = {}): NightChargeCostClose =>
  ({ announcedLevelPct: 76.3, poolPct, readLate: false, offReason: 'windowEnd', offAtMs: null, onReissues: 0, ...o });
const night = (forceCharge: FC | null, cost: NightChargeCostClose | null, o: Partial<NightMorningInput> = {}): NightMorningInput =>
  ({ day: DAY, targetPct: 50, restorePct: 16, expectedKwh: 20, forceCharge, cost, ...o });

/* ══ F1 ═══════════════════════════════════════════════════════════════════════ */

test('★★★ F1 a low finish is more than a point under the level announced: the whole-percent reading and the panel\'s own undershoot are not one', () => {
  assert.equal(LOW_FINISH_TOLERANCE_PTS, 1);
  const low = (announcedLevelPct: number | null, poolPct: number | null, readLate = false) => lowFinish(close(poolPct, { announcedLevelPct, readLate }));
  assert.equal(low(76.3, 76), null);
  assert.deepEqual(low(76.3, 75), { read: 75, announced: 76.3 });
  assert.equal(low(50, 49), null, 'a 50% reserve is held at 49%');
  assert.deepEqual(low(50, 48), { read: 48, announced: 50 });
  assert.equal(low(76.3, 90), null);
  assert.deepEqual(low(76.345, 56), { read: 56, announced: 76.3 }, 'as read, then stated to one decimal');
  for (const bad of [null, NaN, Infinity]) { assert.equal(low(bad, 40), null); assert.equal(low(76.3, bad === Infinity ? -Infinity : bad), null); }
  assert.equal(low(76.3, 40, true), null, 'read too long after the close');
  assert.equal(lowFinish(null), null);
  assert.equal(lowFinish(undefined), null);
});

/* ══ F2 ═══════════════════════════════════════════════════════════════════════ */

test('★★★ F2 the 2026-12-04 shape: a force-charge that ran to the close and read 56% against ~76.3%', () => {
  const { message, closeFlag } = nightChargeMorningAccount(night(ran, close(56)));
  assert.deepEqual(message, {
    severity: 'info', dedupId: 'night_charge_actuation',
    title: 'Night-charge: fell short (56% at the close, ~76.3% announced) — reserve restored to 16%',
    body: `Supervised night charge for ${DAY} fell short of the level announced: reserve raised to 50%, and force-charge ran toward ~76.3% until the window close `
      + `(~20 kWh expected); the pool read 56% at the close, against the ~76.3% the evening notice named; the reserve is restored to 16%. ${TAIL}`,
  });
  assert.equal(closeFlag, 'fell short (56% at the close, ~76.3% announced)');
});

test('★★★ F2 a charge that reached its stop and was drawn down again finished low too, and both facts are said', () => {
  const { message } = nightChargeMorningAccount(night(ran, close(73, { offReason: 'target', offAtMs: Date.UTC(2026, 11, 9, 10, 0) })));
  assert.match(message.title, /^Night-charge: fell short \(73% at the close, ~76\.3% announced\) — /);
  assert.match(message.body, /force-charge reached ~76\.3% at 3am and was switched off there.*the pool read 73% at the close, against the ~76\.3%/);
});

test('★★★ F2 unconfirmed at its stop, a reserve-only night and a start the evening notice did not expect: each is flagged, and states the close once', () => {
  const shapes: Array<[string, NightMorningInput]> = [
    ['unconfirmed at its stop', night(unconfirmed, close(60, { offReason: 'target' }))],
    ['reserve only', night({ kind: 'none', expectedLeg: false }, close(44, { announcedLevelPct: 50 }))],
    ['reserve only, no outcome', night(null, close(44, { announcedLevelPct: 50 }))],
    ['held as a floor', night({ kind: 'none', expectedLeg: false }, close(44, { announcedLevelPct: 50 }), { expectedKwh: 0 })],
    ['no start expected', night(never, close(44, { announcedLevelPct: 50 }))],
  ];
  for (const [what, o] of shapes) for (const restore of ['readBack', 'acknowledged'] as const) {
    const { message, closeFlag } = nightChargeMorningAccount({ ...o, restore });
    assert.match(message.title, /^Night-charge: fell short \(\d+% at the close, ~[\d.]+% announced\) — reserve /, what);
    assert.ok(message.body.startsWith(`Supervised night charge for ${DAY} fell short of the level announced: `), what);
    assert.equal(message.body.match(/ool read \d+% at the close, against the ~[\d.]+% the evening notice named[;.] /g)?.length, 1, `${what}: ${message.body}`);
    assert.ok(message.body.endsWith(TAIL), what);
    assert.doesNotMatch(message.body, /completed| {2}|;;|\.\./, what);
    assert.ok(message.title.includes(closeFlag!), what);
  }
});

/* ══ F3 ═══════════════════════════════════════════════════════════════════════ */

test('★★★ F3 never on a night that ended early, one that carries an outage line, one with no account, or one a failure already names', () => {
  for (const ended of ['cancelled', 'gridLoss'] as const) {
    const a = nightChargeMorningAccount(night(ran, close(30), { ended }));
    // Review of v1.213.0: a grid loss is flagged on the card in the title's own words; a cancel, the owner's own act, is not.
    assert.equal(a.closeFlag, ended === 'gridLoss' ? 'stopped (grid lost)' : null);
    if (a.closeFlag != null) assert.ok(a.message.title.startsWith(`Night-charge: ${a.closeFlag} — `), a.message.title);
    assert.doesNotMatch(a.message.title, /fell short/);
  }
  const line = { kind: 'ran', stopPct: null, expectedLeg: true, line: { linePct: 55 } } as unknown as FC;
  for (const o of [night(ran, close(30), { linePct: 55, closePoolPct: 60 }), night(line, close(30), { closePoolPct: 60 }), night(null, close(30), { linePct: 55, closePoolPct: 60 })]) {
    assert.deepEqual(nightChargeMorningAccount(o).message, nightChargeMorningAccount({ ...o, cost: null }).message);
    assert.equal(nightChargeMorningAccount(o).closeFlag, null);
  }
  assert.equal(nightChargeMorningAccount(night(ran, null)).closeFlag, null);
  assert.equal(nightChargeMorningAccount(night(failed3, close(56))).closeFlag, 'force-charge not applied on slot(s) 3');
  assert.equal(nightChargeMorningAccount(night(never, close(56))).closeFlag, 'force-charge did not run');
});

test('★★★ F3 a night that finished where it said: "completed", and no flag', () => {
  const both: FC[] = [ran, never];
  for (const poolPct of [77, 90]) for (const fc of both) {
    const a = nightChargeMorningAccount(night(fc, close(poolPct)));
    assert.equal(a.closeFlag, null);
    assert.equal(a.message.title, 'Night-charge: reserve restored to 16%');
    assert.ok(a.message.body.startsWith(`Supervised night charge for ${DAY} completed: `));
  }
  assert.equal(nightChargeMorningAccount(night(ran, close(76))).closeFlag, null, 'within the point');
});

/* ══ F4 ═══════════════════════════════════════════════════════════════════════ */

test('★★★ F4 the flag is the title\'s own, and the builder is the account\'s message, on every shape', () => {
  let flagged = 0;
  const outcomes: Array<FC | null> = [ran, never, failed3, { kind: 'failed', stopPct: 76.3, expectedLeg: true, partialSlots: null }, unconfirmed, null];
  for (const fc of outcomes) for (const pool of [40, 56, 76, 90, null])
    for (const offReason of ['target', 'windowEnd', 'maxRun', null]) for (const readLate of [false, true]) for (const announcedLevelPct of [76.3, 50, null]) {
      const o = night(fc, close(pool, { offReason, readLate, announcedLevelPct }));
      const { message, closeFlag } = nightChargeMorningAccount(o);
      assert.deepEqual(buildNightChargeMorningSummary(o), message);
      assert.equal(message.title, `Night-charge: ${closeFlag != null ? `${closeFlag} — ` : ''}reserve restored to 16%`);
      assert.equal(message.body.includes(' completed: '), closeFlag == null);
      if (closeFlag != null) flagged++;
    }
  assert.ok(flagged > 100, `${flagged}`);
});

test('★★★ F4 a line night: its push is unchanged, and the card is told what went wrong', () => {
  const f = (kind: string, o: Partial<NightMorningInput> = {}, extra: object = {}): string | null => {
    const i = night({ kind, stopPct: null, expectedLeg: true, line: { linePct: 55.55 }, ...extra } as unknown as FC, null, { linePct: 55.55, ...o });
    const a = nightChargeMorningAccount(i);
    assert.ok(a.message.title === 'Night-charge: reserve restored to 16%' && a.message.body.includes(' completed: '), kind);
    return a.closeFlag;
  };
  assert.equal(f('ran', { closePoolPct: 53 }), 'closed at 53%, under the 55.6% outage line');
  assert.equal(f('ran', { closePoolPct: 60 }), null);
  assert.equal(f('ran', { closePoolPct: null }), null);
  assert.equal(f('ran', { closePoolPct: 53, closeReadLate: true }), null, 'not the close\'s reading');
  assert.equal(f('failed', { closePoolPct: 60 }, { partialSlots: [2] }), 'force-charge not applied on slot(s) 2');
  assert.equal(f('failed', { closePoolPct: 60 }, { partialSlots: null }), 'force-charge did not take effect');
  assert.equal(f('failed', { closePoolPct: 60 }, { partialSlots: [] }), 'force-charge did not take effect');
  for (const [kind, words] of [['neverStarted', 'force-charge did not run'], ['unconfirmed', 'force-charge not confirmed']] as const) {
    assert.equal(f(kind, { closePoolPct: null }), words);
    assert.equal(f(kind, { closePoolPct: 60 }), null, 'the line held without it');
    assert.equal(f(kind, { closePoolPct: 53 }), 'closed at 53%, under the 55.6% outage line');
  }
});

/* ══ F5 — the card ════════════════════════════════════════════════════════════ */

test('★★★ F5 the card says what the summary said, as a warning with nothing to cancel, for as long as "Completed" stands', () => {
  const at = Date.UTC(2026, 11, 9, 12, 0);
  const a: BannerTextActuation = { day: DAY, appliedAtMs: 1, revertedAtMs: at, revertVerifiedAtMs: at, cancelled: false, windowEndMs: at, cancelDeadlineMs: 1, targetPct: 50, priorReservePct: 16 };
  for (const flag of ['force-charge not applied on slot(s) 3', 'fell short (56% at the close, ~76.3% announced)']) {
    assert.deepEqual(actuationBannerState({ ...a, closeFlag: flag }, null), { text: `Night charge: ${flag} — reserve restored to 16%.`, settled: false, cancel: null });
    assert.equal(actuationBannerVisible({ ...a, closeFlag: flag } as BannerTextActuation, at + 6 * 3_600_000 - 1), true);
    assert.equal(actuationBannerVisible({ ...a, closeFlag: flag } as BannerTextActuation, at + 6 * 3_600_000), false);
  }
  for (const none of [null, undefined, '']) {
    assert.deepEqual(actuationBannerState({ ...a, closeFlag: none }, null), { text: 'Completed — reserve restored to 16%.', settled: true, cancel: null });
  }
  // Review of v1.213.0: a restore only the cloud has acknowledged (no readback, no retry yet) is "sent", as in the summary's title.
  assert.deepEqual(actuationBannerState({ ...a, closeFlag: 'force-charge did not run', revertVerifiedAtMs: null }, null),
    { text: 'Night charge: force-charge did not run — reserve restore to 16% sent.', settled: false, cancel: null });
  // What comes ahead of it still does: a restore not confirmed, and a reserve someone else set.
  assert.match(actuationBannerState({ ...a, closeFlag: 'x', revertVerifiedAtMs: null, revertRetries: 1 }, null).text, /^Restore not confirmed/);
  assert.match(actuationBannerState({ ...a, closeFlag: 'x', foreignSettledAtMs: at, foreignReservePct: 30 }, null).text, /^The reserve was set to 30%/);
  // And nothing is said of a night still standing.
  assert.equal(actuationBannerState({ ...a, closeFlag: 'x', revertedAtMs: null, revertVerifiedAtMs: null }, null).cancel, 'Cancel & revert');
});

/* ══ F6 — the wiring ══════════════════════════════════════════════════════════ */

test('★★★ F6 the record keeps the flag, a fresh one has none, and a damaged one reads as none', () => {
  assert.equal(emptyActuationState().closeFlag, null);
  const keep = (closeFlag: unknown) => coerceActuationState({ ...emptyActuationState(), day: DAY, closeFlag }).closeFlag;
  assert.equal(keep('force-charge did not run'), 'force-charge did not run');
  for (const bad of [undefined, null, '', 3, {}]) assert.equal(keep(bad), null);
});

test('★★★ F6 index.ts stamps the flag with the summary, from the account it sends, and a push that fails is said so', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const both = idx.slice(idx.indexOf('function sendRestoreSummary('), idx.indexOf('let nightReserveReadSinceBoot'));
  const fn = both.slice(both.indexOf('\n  } else {\n')); // the night's; a daytime charge's stands before it (v1.228.0), and is stamped in the same way
  const day = both.slice(0, both.indexOf('\n  } else {\n'));
  const order = ['    const account = middayChargeAccount(', '    if (account.closeFlag != null) persistNightActuation({ ...state, restoreSummaryAtMs: nowMs, closeFlag: account.closeFlag });',
    '    void sendNotification(loadNotifyConfig(), account.message).catch((e: any) => {\n      app.log.warn('].map((l) => day.indexOf(l));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), order.join(' '));
  const built = fn.indexOf('    const account = nightChargeMorningAccount({\n');
  const stamped = fn.indexOf('    if (account.closeFlag != null) persistNightActuation({ ...state, restoreSummaryAtMs: nowMs, closeFlag: account.closeFlag });\n');
  const sent = fn.indexOf('    void sendNotification(loadNotifyConfig(), account.message).catch((e: any) => {\n      app.log.warn(');
  assert.ok(built > 0 && stamped > built && sent > stamped, `${built} ${stamped} ${sent}`);
  assert.equal(both.split('could not be sent').length - 1, 2);
  // The status route serves the record as it is, so the card reads it.
  assert.ok(idx.includes('closeFlag') && readFileSync(new URL('../../web/src/cards/NightChargeCard.tsx', import.meta.url), 'utf8').includes('  closeFlag?: string | null;\n'));
});

/* ══ F7 ═══════════════════════════════════════════════════════════════════════ */

// v1.213.2 — Friday's one-hour 23:00 window, and any window a tariff makes too short: the evening notice said "toward ~76.3%", the
// window closes first, and the summary called that a failure. What the notice said is on the record (announcedWindowBound).
const bound = (poolPct: number | null, o: Partial<NightChargeCostClose> = {}): NightChargeCostClose =>
  close(poolPct, { announcedLevelPct: 76.3, announcedWindowBound: true, ...o });

test('★★★ F7 a night the evening notice said the window closes short of is never a low finish; one it did not is judged as before', () => {
  for (const poolPct of [76, 62, 40, 16]) assert.equal(lowFinish(bound(poolPct)), null, `${poolPct}`);
  for (const announcedWindowBound of [false, null, undefined]) {
    assert.deepEqual(lowFinish(bound(62, { announcedWindowBound })), { read: 62, announced: 76.3 }, `${announcedWindowBound}`);
    assert.equal(lowFinish(bound(76, { announcedWindowBound })), null, `${announcedWindowBound}`);
  }
});

test('★★★ F7 the Friday shape: a force-charge that ran to the close at 62% of a ~76.3% the notice said the window ends short of is "completed"', () => {
  const { message, closeFlag } = nightChargeMorningAccount(night(ran, bound(62), { expectedKwh: 14 }));
  assert.equal(closeFlag, null);
  assert.deepEqual(message, {
    severity: 'info', dedupId: 'night_charge_actuation',
    title: 'Night-charge: reserve restored to 16%',
    body: `Supervised night charge for ${DAY} completed: reserve raised to 50%, and force-charge ran toward ~76.3% until the window close `
      + `(~14 kWh expected); the pool read 62% at the close; the evening notice said the window would close before ~76.3%; the reserve is restored to 16%. ${TAIL}`,
  });
});

test('★★★ F7 with no reading, or one too late, it still says what the evening notice said of the window', () => {
  const none = nightChargeMorningAccount(night(ran, bound(null))).message.body;
  assert.match(none, /; the pool was not read at the close \(no fresh panel reading\); the evening notice said the window would close before ~76.3%; /);
  const late = nightChargeMorningAccount(night(ran, bound(55, { readLate: true }))).message.body;
  assert.match(late, /; the pool reads 55% now, past the window close; the evening notice said the window would close before ~76.3%; /);
  for (const b of [none, late]) assert.doesNotMatch(b, /evening notice named|fell short/);
});

test('★★★ F7 what went wrong is still named on such a night: a slot that never charged, a force-charge that never ran, a grid loss', () => {
  assert.equal(nightChargeMorningAccount(night(failed3, bound(56))).closeFlag, 'force-charge not applied on slot(s) 3');
  assert.equal(nightChargeMorningAccount(night(never, bound(56))).closeFlag, 'force-charge did not run');
  assert.equal(nightChargeMorningAccount(night(ran, bound(30), { ended: 'gridLoss' })).closeFlag, 'stopped (grid lost)');
});

test('★★★ F7 on every shape, "fell short" never goes out on a window-bound night, and nothing else of the account moves', () => {
  const outcomes: Array<FC | null> = [ran, never, failed3, unconfirmed, null, { kind: 'none', expectedLeg: false } as FC];
  let n = 0;
  for (const fc of outcomes) for (const pool of [16, 40, 62, 76, 90, null]) for (const readLate of [false, true])
    for (const announcedLevelPct of [76.3, 50, null]) for (const ended of [undefined, 'cancelled', 'gridLoss'] as const) {
      const b = nightChargeMorningAccount(night(fc, bound(pool, { readLate, announcedLevelPct }), ended ? { ended } : {}));
      const a = nightChargeMorningAccount(night(fc, bound(pool, { readLate, announcedLevelPct, announcedWindowBound: false }), ended ? { ended } : {}));
      assert.doesNotMatch(b.message.title + b.message.body, /fell short/);
      assert.equal(b.closeFlag, a.closeFlag?.startsWith('fell short') ? null : a.closeFlag, `${fc?.kind} ${pool} ${readLate} ${announcedLevelPct} ${ended}`);
      n++;
    }
  assert.ok(n > 600, `${n}`);
});

test('★★★ F7 a window-bound night with no close account of its own states its reading beside what the notice said, once', () => {
  const reserveOnly = { kind: 'none', expectedLeg: false } as FC;
  const said = 'The pool read 35% at the close; the evening notice said the window would close before ~50%. ';
  for (const [what, fc] of [['reserve only', reserveOnly], ['reserve only, no outcome', null], ['no start expected', never]] as const) {
    const { message, closeFlag } = nightChargeMorningAccount(night(fc, bound(35, { announcedLevelPct: 50 })));
    const plain = nightChargeMorningAccount(night(fc, null)).message;
    assert.equal(closeFlag, null, what);
    assert.deepEqual(message, { ...plain, body: plain.body.replace(TAIL, said + TAIL) }, what);
    assert.ok(message.body.startsWith(`Supervised night charge for ${DAY} completed: `), what);
    assert.doesNotMatch(message.body, /evening notice named| {2}|;;|\.\./, what);
  }
  // Unread, read too late, no level on the record, or a night the notice did not say so of: nothing is added.
  for (const c of [bound(null, { announcedLevelPct: 50 }), bound(35, { announcedLevelPct: 50, readLate: true }), bound(35, { announcedLevelPct: null }),
    close(50, { announcedLevelPct: 50 }), bound(50, { announcedLevelPct: 50, announcedWindowBound: false })]) {
    assert.deepEqual(nightChargeMorningAccount(night(reserveOnly, c)).message, nightChargeMorningAccount(night(reserveOnly, null)).message, JSON.stringify(c));
  }
  // A night with a close account says it there and only there; a line night keeps its own account.
  assert.equal(nightChargeMorningAccount(night(ran, bound(62))).message.body.split('the evening notice said the window would close').length - 1, 1);
  const line = { kind: 'ran', stopPct: null, expectedLeg: true, line: { linePct: 55 } } as unknown as FC;
  for (const o of [night(reserveOnly, bound(30, { announcedLevelPct: 50 }), { linePct: 55, closePoolPct: 60 }), night(line, bound(30), { closePoolPct: 60 })]) {
    assert.deepEqual(nightChargeMorningAccount(o).message, nightChargeMorningAccount({ ...o, cost: null }).message);
  }
  assert.deepEqual(windowBoundClose(bound(61.96, { announcedLevelPct: 76.34 })), { read: 62, announced: 76.3 });
  for (const v of [null, undefined, close(35)]) assert.equal(windowBoundClose(v), null);
});

test('★★★ F7 the record keeps what the notice said across a restart; anything else reads as not said', () => {
  assert.equal(emptyLegState().announcedWindowBound, null);
  for (const v of [true, false]) assert.equal(coerceLegState({ ...emptyLegState(), announcedWindowBound: v }).announcedWindowBound, v);
  for (const v of ['true', 1, 0, null, undefined, {}]) assert.equal(coerceLegState({ ...emptyLegState(), announcedWindowBound: v }).announcedWindowBound, null, String(v));
  assert.equal(coerceLegState(JSON.parse(JSON.stringify({ ...emptyLegState(), announcedWindowBound: true }))).announcedWindowBound, true);
  assert.equal(asChargeLeg({ ...emptyLegState(), announcedWindowBound: true }).announcedWindowBound, true);
  const { announcedWindowBound: _drop, ...older } = emptyLegState();
  assert.equal(asChargeLeg(older, { announcedWindowBound: true }).announcedWindowBound, true);
  assert.equal(asChargeLeg(older).announcedWindowBound, null);
});

test('★★★ F7 the arm stamps the spoken notice\'s "toward", the push\'s agrees wherever it is read, and the summary reads it from the record', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const notify = readFileSync(new URL('../src/notify.ts', import.meta.url), 'utf8');
  assert.ok(idx.includes('announcedLevelPct: chargeLevelPct(plan), announcedExpectedKwh: statedBuyKwh(plan), announcedWindowBound: chargeEndsShortOfLevel(plan),\n'));
  assert.equal(idx.split('announcedWindowBound: chargeEndsShortOfLevel(plan)').length - 1, 1);
  assert.ok(idx.includes('        toward: chargeEndsShortOfLevel(plan),\n'), 'the spoken notice (the evening job)');
  // Review of v1.213.2: the push (buildNightChargeMessage) says "toward" by chargeIsWindowBound. The two rules agree on every plan with
  // no line walk; a line night's record carries its line, and its summary is passed no cost, so the stamp is not read there.
  assert.ok(notify.includes('  const bound = chargeIsWindowBound(plan);\n  const to = bound ? \'toward\' : \'to\';'), 'the push');
  for (const expectedDeliverableBound of [true, false, undefined]) for (const expectedWriteLevelPct of [null, 40, 50, 58, 84.5]) {
    const p = { expectedDeliverableBound, expectedWriteLevelPct };
    assert.equal(chargeEndsShortOfLevel(p), chargeIsWindowBound(p), JSON.stringify(p));
  }
  assert.ok(idx.includes('const lineNight = forceChargeLineNightPct('), 'a line night is known from its record');
  const fn = idx.slice(idx.indexOf('function sendRestoreSummary('), idx.indexOf('let nightReserveReadSinceBoot'));
  assert.ok(fn.includes('        announcedWindowBound: state.announcedWindowBound, '));
});
