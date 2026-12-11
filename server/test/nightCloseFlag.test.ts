import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  buildNightChargeMorningSummary, nightChargeMorningAccount, lowFinish, LOW_FINISH_TOLERANCE_PTS,
  type NightChargeCostClose, type NightMorningInput,
} from '../src/notify.js';
import { emptyActuationState, coerceActuationState } from '../src/nightChargeActuator.js';
import { actuationBannerState, actuationBannerVisible, type BannerTextActuation } from '../../web/src/cards/nightChargeText.js';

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
  const fn = idx.slice(idx.indexOf('function sendRestoreSummary('), idx.indexOf('let nightReserveReadSinceBoot'));
  const built = fn.indexOf('    const account = nightChargeMorningAccount({\n');
  const stamped = fn.indexOf('    if (account.closeFlag != null) persistNightActuation({ ...state, restoreSummaryAtMs: nowMs, closeFlag: account.closeFlag });\n');
  const sent = fn.indexOf('    void sendNotification(loadNotifyConfig(), account.message).catch((e: any) => {\n      app.log.warn(');
  assert.ok(built > 0 && stamped > built && sent > stamped, `${built} ${stamped} ${sent}`);
  assert.equal(fn.split('could not be sent').length - 1, 2);
  // The status route serves the record as it is, so the card reads it.
  assert.ok(idx.includes('closeFlag') && readFileSync(new URL('../../web/src/cards/NightChargeCard.tsx', import.meta.url), 'utf8').includes('  closeFlag?: string | null;\n'));
});
