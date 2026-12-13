import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decideForceCharge, forceChargeOnReissuesMade, forceChargeOnReissueColumns, forceChargeOnSecondReissueFits,
  FORCE_CHARGE_ON_VERIFY_AFTER_MS, FORCE_CHARGE_ON_MAX_RETRIES, FORCE_CHARGE_ON_RETRY_CUTOFF_MS,
  FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS, FORCE_CHARGE_ON_WRITE_COOLDOWN_MS,
  FORCE_CHARGE_TICK_MS, FORCE_CHARGE_OPEN_ALLOWANCE_MS, type ForceChargeOpts, type ForceChargeAction,
} from '../src/nightForceCharge.js';
import { emptyActuationState, coerceActuationState, onPeakGuardStartMs, type NightActuationState } from '../src/nightChargeActuator.js';
import { FORCE_CHARGE_COOLDOWN_MS } from '../src/ecoflow/commands.js';
import { buildNightForceChargeOnFailure } from '../src/notify.js';

const H = 3_600_000;
const MIN = 60_000;
const WIN_START = Date.UTC(2026, 8, 24, 6, 0);
const WIN_END = WIN_START + 6 * H;
const ON_AT = WIN_END - 100 * MIN;
const F = ON_AT + 2_000; // the ON's writes finished 2 s after its stamp
const EARLY = F + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS;
const DUE = F + FORCE_CHARGE_ON_VERIFY_AFTER_MS;
const onNight = (over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(),
  day: '2026-09-23', targetPct: 50, buyKwh: 40,
  windowStartMs: WIN_START, windowEndMs: WIN_END,
  applyAttemptedAtMs: WIN_START - 5 * MIN, attemptBaselinePct: 16,
  appliedAtMs: WIN_START - 5 * MIN, priorReservePct: 16, applyVerifiedAtMs: WIN_START + MIN,
  forceChargeCeilingPct: 90, forceChargeCeilingAttemptedAtMs: WIN_START + MIN, forceChargeCeilingPriorPct: 100,
  forceChargeOnAtMs: ON_AT, forceChargeSlots: [1, 2, 3], forceChargeOnLastAttemptMs: F,
  ...over,
});
const opts = (over: Partial<ForceChargeOpts> = {}): ForceChargeOpts => ({
  enabled: true, gridPresent: true, gridStaLost: false,
  slotsOn: [1, 2], connectedSlots: [1, 2, 3], vitalsRed: false, socCoherent: true,
  ceilingReadbackPct: 90, poolSocPct: 62, fullKwh: 92,
  slotSocPct: { 1: 62, 2: 61, 3: 63 },
  ...over,
});
const earlySpent = (atMs = EARLY + 2_000, slots = [3]) => onNight({ forceChargeOnEarlyRetryAtMs: atMs, forceChargeOnEarlyRetrySlots: slots });
const lateSpent = (s: NightActuationState, atMs = DUE + 2_000) => ({ ...s, forceChargeOnRetries: 1, forceChargeOnLastAttemptMs: atMs, forceChargeOnRetrySlots: [3] });

test('E1 the constants: past the cooldown by a tick after the ON, and the 15-min re-issue past it by a tick after the latest early one', () => {
  assert.equal(FORCE_CHARGE_ON_WRITE_COOLDOWN_MS, FORCE_CHARGE_COOLDOWN_MS, 'the mirror is the cooldown commands.ts enforces');
  assert.ok(FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS >= FORCE_CHARGE_COOLDOWN_MS + FORCE_CHARGE_TICK_MS);
  assert.equal(FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS, FORCE_CHARGE_ON_VERIFY_AFTER_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS);
  assert.ok(FORCE_CHARGE_ON_VERIFY_AFTER_MS - FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS >= FORCE_CHARGE_COOLDOWN_MS + FORCE_CHARGE_TICK_MS);
  assert.ok(FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS >= 2 * FORCE_CHARGE_TICK_MS, 'a skipped tick leaves another');
  assert.equal(FORCE_CHARGE_ON_VERIFY_AFTER_MS, 15 * MIN, 'unchanged');
  assert.equal(FORCE_CHARGE_ON_MAX_RETRIES, 1, 'the 15-min check keeps its one re-issue');
  assert.equal(FORCE_CHARGE_OPEN_ALLOWANCE_MS, 20 * MIN, 'unchanged');
});

test('E2 the schedule: early re-issue at +6, none again before +15, the 15-min re-issue at +15, the warning only after it', () => {
  assert.deepEqual(decideForceCharge(onNight(), EARLY - 1, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(onNight(), EARLY, opts()), { kind: 'onEarlyRetry', slots: [3] });
  for (const t of [EARLY + MIN, EARLY + 2 * MIN, F + 9 * MIN, F + 14 * MIN, DUE - 1]) {
    assert.deepEqual(decideForceCharge(earlySpent(), t, opts()), { kind: 'none' }, `+${(t - F) / MIN}`);
  }
  assert.deepEqual(decideForceCharge(earlySpent(), DUE, opts()), { kind: 'onRetry', slots: [3] }, 'the 15-min re-issue stays, timed from the ON');
  const both = lateSpent(earlySpent());
  for (const t of [DUE + 6 * MIN, DUE + 8 * MIN, DUE + 2_000 + FORCE_CHARGE_ON_VERIFY_AFTER_MS - 1]) {
    assert.deepEqual(decideForceCharge(both, t, opts()), { kind: 'none' }, 'no early re-issue after the 15-min one, and no warning yet');
  }
  assert.deepEqual(decideForceCharge(both, DUE + 2_000 + FORCE_CHARGE_ON_VERIFY_AFTER_MS, opts()), { kind: 'onFailed', slots: [3] });
  assert.deepEqual(decideForceCharge(earlySpent(), EARLY + MIN, opts({ slotsOn: [1, 2, 3] })), { kind: 'onVerified', atCeiling: [] }, 'the early one took');
});

test('E3 the early window: from +6 to +9 after the ON\'s writes, never later', () => {
  assert.deepEqual(decideForceCharge(onNight(), F + FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS - 1, opts()), { kind: 'onEarlyRetry', slots: [3] });
  assert.deepEqual(decideForceCharge(onNight(), F + FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(onNight(), DUE - 1, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(onNight(), DUE, opts()), { kind: 'onRetry', slots: [3] });
  // A legacy record with no last-attempt stamp: from the ON's own.
  assert.deepEqual(decideForceCharge(onNight({ forceChargeOnLastAttemptMs: null }), ON_AT + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, opts()), { kind: 'onEarlyRetry', slots: [3] });
});

test('E4 the early re-issue\'s gates: a stale readback, an unknown grid or red vitals wait; past the window the 15-min re-issue is the only one; never a failure', () => {
  for (const o of [opts({ slotsOn: null, slotSocPct: null }), opts({ gridPresent: null }), opts({ vitalsRed: true })]) {
    for (let t = F; t < DUE; t += MIN) {
      const k = decideForceCharge(onNight(), t, o).kind;
      assert.equal(k, 'none', `+${(t - F) / MIN}`);
    }
  }
  assert.deepEqual(decideForceCharge(onNight(), F + 10 * MIN, opts()), { kind: 'none' }, 'gates cleared past the window: skipped');
  assert.deepEqual(decideForceCharge(onNight(), DUE, opts()), { kind: 'onRetry', slots: [3] });
  for (let t = F; t < DUE; t += 10_000) {
    for (const slotsOn of [[], [1], [1, 2], [3]]) {
      const k = decideForceCharge(onNight(), t, opts({ slotsOn })).kind;
      assert.ok(k === 'none' || k === 'onEarlyRetry' || k === 'onVerified', `${k} at +${(t - F) / 1000}s`);
    }
  }
});

test('E5 the cutoff: no early re-issue inside FORCE_CHARGE_ON_RETRY_CUTOFF_MS of the write window end, and no failure from it', () => {
  const cut = WIN_END - FORCE_CHARGE_ON_RETRY_CUTOFF_MS;
  const n = (fAt: number) => onNight({ forceChargeOnAtMs: fAt, forceChargeOnLastAttemptMs: fAt });
  const fAt = cut - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS - 2 * MIN;
  assert.deepEqual(decideForceCharge(n(fAt), cut - 1, opts()), { kind: 'onEarlyRetry', slots: [3] }, 'one ms before the cutoff');
  assert.deepEqual(decideForceCharge(n(fAt), cut, opts()), { kind: 'none' }, 'at it: skipped, not failed');
  const late = cut - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS + MIN; // its +6 inside the cutoff
  for (let t = late; t < late + FORCE_CHARGE_ON_VERIFY_AFTER_MS; t += MIN) assert.deepEqual(decideForceCharge(n(late), t, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(n(late), late + FORCE_CHARGE_ON_VERIFY_AFTER_MS, opts()), { kind: 'onFailed', slots: [3], noRetry: true });
  // The on-peak guard: the cutoff runs from writeWindowEndMs.
  const guarded = onNight({ nextOnPeakStartMs: WIN_END - H });
  const g = onPeakGuardStartMs(guarded)!;
  assert.ok(g < WIN_END);
  const gs = { ...guarded, forceChargeOnAtMs: g - FORCE_CHARGE_ON_RETRY_CUTOFF_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS + MIN, forceChargeOnLastAttemptMs: g - FORCE_CHARGE_ON_RETRY_CUTOFF_MS - FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS + MIN };
  assert.deepEqual(decideForceCharge(gs, gs.forceChargeOnLastAttemptMs! + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge({ ...gs, nextOnPeakStartMs: null }, gs.forceChargeOnLastAttemptMs! + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, opts()), { kind: 'onEarlyRetry', slots: [3] });
});

test('E6 only the slots a re-issue may go to: none ON, none at the ceiling, none out of the pool; with every slot out of the pool none at all', () => {
  assert.deepEqual(decideForceCharge(onNight(), EARLY, opts({ slotsOn: [1], slotSocPct: { 1: 62, 2: 90, 3: 63 } })), { kind: 'onEarlyRetry', slots: [3] });
  assert.deepEqual(decideForceCharge(onNight(), EARLY, opts({ slotsOn: [1], poolOutSlots: [2], connectedSlots: [1, 3] })), { kind: 'onEarlyRetry', slots: [3] });
  assert.deepEqual(decideForceCharge(onNight(), EARLY, opts({ slotsOn: [] })), { kind: 'onEarlyRetry', slots: [1, 2, 3] });
  for (let t = F; t < DUE; t += MIN) {
    assert.deepEqual(decideForceCharge(onNight(), t, opts({ slotsOn: [], connectedSlots: [], poolOutSlots: [1, 2, 3] })), { kind: 'none' });
  }
  // Every slot OFF at the ceiling and none ON: the all-exempt doubt (far likelier a bad reading). The early re-issue waits; the
  // 15-min check re-issues to all three, as before.
  const allAtCeiling = opts({ slotsOn: [], slotSocPct: { 1: 90, 2: 91, 3: 90 } });
  for (let t = F; t < DUE; t += MIN) assert.deepEqual(decideForceCharge(onNight(), t, allAtCeiling), { kind: 'none' }, `+${(t - F) / MIN}`);
  assert.deepEqual(decideForceCharge(onNight(), DUE, allAtCeiling), { kind: 'onRetry', slots: [1, 2, 3] });
});

test('E7 one early re-issue per ON, and none after a 15-min re-issue that reached the panel; one that was handed back (every write rate-limited) is not on the record', () => {
  assert.deepEqual(decideForceCharge(earlySpent(), EARLY + MIN, opts()), { kind: 'none' });
  const skipped = lateSpent(onNight());
  for (const t of [DUE + 6 * MIN, DUE + 7 * MIN, DUE + 8 * MIN]) assert.deepEqual(decideForceCharge(skipped, t, opts()), { kind: 'none' });
  // Handed back: forceChargeOnRetries back to 0 and the grace restarted from its finish. Nothing reached the panel, so the record
  // reads as before it: one early re-issue may follow (6 to 9 min on), once; spent, none.
  const handedBack = onNight({ forceChargeOnLastAttemptMs: DUE + MIN });
  for (const t of [DUE + 7 * MIN, DUE + 8 * MIN, DUE + 10 * MIN - 1]) assert.deepEqual(decideForceCharge(handedBack, t, opts()), { kind: 'onEarlyRetry', slots: [3] });
  assert.deepEqual(decideForceCharge(handedBack, DUE + 10 * MIN, opts()), { kind: 'none' });
  const spentThen = { ...handedBack, forceChargeOnEarlyRetryAtMs: EARLY + 2_000, forceChargeOnEarlyRetrySlots: [3] };
  for (const t of [DUE + 7 * MIN, DUE + 8 * MIN]) assert.deepEqual(decideForceCharge(spentThen, t, opts()), { kind: 'none' });
});

test('E13 ON writes that took minutes: the early window runs from their finish, never from the ON\'s stamp (one phase)', () => {
  const slowOn = onNight({ forceChargeOnLastAttemptMs: ON_AT + 10 * MIN });
  const fin = ON_AT + 10 * MIN;
  assert.deepEqual(decideForceCharge(slowOn, fin + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS - 1, opts()), { kind: 'none' });
  for (const t of [fin + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, fin + FORCE_CHARGE_ON_EARLY_RETRY_LATEST_MS - 1]) {
    assert.deepEqual(decideForceCharge(slowOn, t, opts()), { kind: 'onEarlyRetry', slots: [3] }, `${(t - ON_AT) / MIN} min after the ON's stamp`);
  }
  assert.deepEqual(decideForceCharge(slowOn, fin + FORCE_CHARGE_ON_VERIFY_AFTER_MS, opts()), { kind: 'onRetry', slots: [3] });
});

test('E14 does a second re-issue still fit: the 15-min check before the window\'s last 20 minutes, as the record stands', () => {
  assert.equal(forceChargeOnSecondReissueFits(onNight()), true, 'ON 100 min before the end');
  const at = (fin: number) => onNight({ forceChargeOnAtMs: fin - 2_000, forceChargeOnLastAttemptMs: fin });
  const edge = WIN_END - FORCE_CHARGE_ON_RETRY_CUTOFF_MS - FORCE_CHARGE_ON_VERIFY_AFTER_MS;
  assert.equal(forceChargeOnSecondReissueFits(at(edge - 1)), true);
  assert.equal(forceChargeOnSecondReissueFits(at(edge)), false, 'its check at the cutoff: none');
  assert.equal(forceChargeOnSecondReissueFits(at(WIN_END - 30 * MIN)), false, 'a short charge: the 15-min check falls inside the last 20 min');
  assert.equal(forceChargeOnSecondReissueFits(lateSpent(onNight())), false, 'spent');
  assert.equal(forceChargeOnSecondReissueFits(onNight({ windowEndMs: null })), false);
  assert.equal(forceChargeOnSecondReissueFits(emptyActuationState()), false);
  // The decision agrees: the ON 30 min before the end re-issues early, then fails at its 15-min check with noRetry.
  const short = at(WIN_END - 30 * MIN);
  assert.deepEqual(decideForceCharge(short, WIN_END - 30 * MIN + FORCE_CHARGE_ON_EARLY_RETRY_AFTER_MS, opts()), { kind: 'onEarlyRetry', slots: [3] });
  assert.deepEqual(decideForceCharge({ ...short, forceChargeOnEarlyRetryAtMs: WIN_END - 24 * MIN, forceChargeOnEarlyRetrySlots: [3] }, WIN_END - 15 * MIN, opts()), { kind: 'onFailed', slots: [3], noRetry: true });
});

test('E8 the 15-min re-issue waits out the cooldown of a slow early re-issue, measured from when its writes finished', () => {
  const slow = earlySpent(F + 11 * MIN);
  assert.deepEqual(decideForceCharge(slow, DUE, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(slow, F + 16 * MIN - 1, opts()), { kind: 'none' });
  assert.deepEqual(decideForceCharge(slow, F + 16 * MIN, opts()), { kind: 'onRetry', slots: [3] });
  assert.deepEqual(decideForceCharge(earlySpent(F + 9 * MIN + 5_000), DUE, opts()), { kind: 'onRetry', slots: [3] }, 'a usual early one never holds it');
});

test('E9 a restart: the record keeps the early re-issue; one before it re-issues early on its first tick', () => {
  const back = coerceActuationState(JSON.parse(JSON.stringify(earlySpent())));
  assert.equal(back.forceChargeOnEarlyRetryAtMs, EARLY + 2_000);
  assert.deepEqual(back.forceChargeOnEarlyRetrySlots, [3]);
  assert.deepEqual(decideForceCharge(back, EARLY + MIN, opts()), { kind: 'none' }, 'spent before the restart: not again');
  const legacy = coerceActuationState(JSON.parse(JSON.stringify({ ...onNight(), forceChargeOnEarlyRetryAtMs: undefined, forceChargeOnEarlyRetrySlots: undefined, forceChargeOnRetrySlots: undefined })));
  assert.equal(legacy.forceChargeOnEarlyRetryAtMs, null);
  assert.deepEqual(decideForceCharge(legacy, EARLY + MIN, opts()), { kind: 'onEarlyRetry', slots: [3] });
  const junk = coerceActuationState({ ...onNight(), forceChargeOnEarlyRetryAtMs: 'soon', forceChargeOnEarlyRetrySlots: [0, 4, 'x'], forceChargeOnRetrySlots: [] });
  assert.equal(junk.forceChargeOnEarlyRetryAtMs, null);
  assert.equal(junk.forceChargeOnEarlyRetrySlots, null);
  assert.equal(junk.forceChargeOnRetrySlots, null);
  const kept = coerceActuationState({ ...onNight(), forceChargeOnRetrySlots: [3, 2] });
  assert.deepEqual(kept.forceChargeOnRetrySlots, [3, 2]);
});

test('E10 the re-issues made, and the push words', () => {
  assert.equal(forceChargeOnReissuesMade({ forceChargeOnEarlyRetryAtMs: null, forceChargeOnRetries: 0 }), 0);
  assert.equal(forceChargeOnReissuesMade({ forceChargeOnEarlyRetryAtMs: EARLY, forceChargeOnRetries: 0 }), 1);
  assert.equal(forceChargeOnReissuesMade({ forceChargeOnEarlyRetryAtMs: null, forceChargeOnRetries: 1 }), 1);
  assert.equal(forceChargeOnReissuesMade({ forceChargeOnEarlyRetryAtMs: EARLY, forceChargeOnRetries: 1 }), 2);
  for (const junk of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.ok(Number.isNaN(forceChargeOnReissuesMade({ forceChargeOnEarlyRetryAtMs: EARLY, forceChargeOnRetries: junk })), `${junk}: not a count`);
  }
  const push = (retries: number, noRetry: boolean) => buildNightForceChargeOnFailure({ day: '2026-09-23', slots: [3], ourSlots: [1, 2, 3], retries, noRetry, ceilingPct: 90 }).body;
  assert.match(push(1, true), /OFF after 1 re-issue\(s\) \(too close to the window end to re-issue again\)\. /);
  assert.match(push(0, true), /OFF after 0 re-issue\(s\) \(too close to the window end to re-issue\)\. /);
  assert.match(push(2, false), /OFF after 2 re-issue\(s\)\. /);
});

test('E11 the ledger: which slots needed a re-issue, slot numbers only', () => {
  assert.deepEqual(forceChargeOnReissueColumns(emptyActuationState()), {});
  assert.deepEqual(forceChargeOnReissueColumns(onNight()), { force_charge_on_early_retry_at_ms: null, force_charge_on_early_retry_slots: null, force_charge_on_retry_slots: null });
  assert.deepEqual(forceChargeOnReissueColumns(onNight(), 'omit'), {});
  assert.deepEqual(forceChargeOnReissueColumns(lateSpent(earlySpent(EARLY, [3, 2])), 'omit'), { force_charge_on_early_retry_at_ms: EARLY, force_charge_on_early_retry_slots: '2,3', force_charge_on_retry_slots: '3' });
  assert.deepEqual(forceChargeOnReissueColumns(lateSpent(onNight()), 'omit'), { force_charge_on_retry_slots: '3' });
  const hostile = { ...onNight(), forceChargeOnEarlyRetryAtMs: Number.NaN, forceChargeOnEarlyRetrySlots: ['x', 3], forceChargeOnRetrySlots: [9, 'garage', 2] } as unknown as NightActuationState;
  assert.deepEqual(forceChargeOnReissueColumns(hostile), { force_charge_on_early_retry_at_ms: null, force_charge_on_early_retry_slots: null, force_charge_on_retry_slots: '2' });
});

const INDEX = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8')
  .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
const TICK = INDEX.slice(INDEX.indexOf('async function runForceChargeTick('), INDEX.indexOf('async function escalateForceChargeStuck('));
const branch = (kind: string): string => {
  const at = TICK.indexOf(`if (action.kind === '${kind}') {`);
  assert.ok(at > 0, `runForceChargeTick handles '${kind}'`);
  return TICK.slice(at, TICK.indexOf('\n  }\n', at));
};

test('E12 index.ts: the early re-issue is spent before its writes, never touches the 15-min check\'s anchor or budget, hands back a wholly rate-limited one, and stamps the ledger after', () => {
  const b = branch('onEarlyRetry');
  assert.ok(b.includes('const blocked = multiPanelWriteBlock();'));
  const spend = b.indexOf('persistNightActuation({ ...nightActuationMem, forceChargeOnEarlyRetryAtMs: nowMs, forceChargeOnEarlyRetrySlots: [...action.slots] });');
  const write = b.indexOf("await setChannelForceCharge({ sn: shp2.sn, slot, on: true, source: { ua: 'night-force-charge-retry-early' } });");
  const back = b.indexOf('const handBack = limited === action.slots.length;');
  const restamp = b.indexOf('      : { ...nightActuationMem, forceChargeOnEarlyRetryAtMs: Date.now() });');
  const cleared = b.indexOf('      ? { ...nightActuationMem, forceChargeOnEarlyRetryAtMs: null, forceChargeOnEarlyRetrySlots: null }');
  const fate = b.indexOf("stampForceChargeOnFate(state, nightActuationMem, 'omit');");
  assert.ok(spend > 0 && write > spend && back > write && cleared > back && restamp > cleared && fate > restamp, 'in that order');
  assert.ok(!b.includes('forceChargeOnLastAttemptMs:') && !b.includes('forceChargeOnRetries'), 'the 15-min check stays timed from the ON, with its own budget');
  assert.ok(!b.includes('sendNotification') && !b.includes('judgeLineNight'), 'no push, and nothing judged on an unverified ON');
  assert.equal(b.split('app.log.info(`night-charge: force-charge ON not yet applied — slot(s) ').length - 1, 1, 'the re-issue is logged at info');
  assert.equal(b.split('app.log.warn(').length - 1, 1, 'the only warning is the write block\'s refusal: the warning comes after the last re-issue the window allows');
  assert.ok(b.includes('const next = forceChargeOnSecondReissueFits(state)'), 'whether a second re-issue follows is said from the record');
  const r = branch('onRetry');
  assert.ok(r.indexOf('forceChargeOnRetrySlots: [...action.slots],') > 0 && r.indexOf('forceChargeOnRetrySlots: [...action.slots],') < r.indexOf('await setChannelForceCharge('));
  assert.ok(r.includes('      ...(unspent ? { forceChargeOnRetrySlots: null } : {}),'));
  const f = branch('onFailed');
  assert.ok(f.includes('    const made = forceChargeOnReissuesMade(state);'));
  assert.ok(f.includes('    const reissues = Number.isNaN(made) ? state.forceChargeOnRetries : made;'), 'a count that is not a count is shown as it stands');
  assert.ok(f.includes("${reissues > 0 ? 'no second one' : 'none sent'}"));
  assert.ok(f.includes('retries: reissues,'));
});
