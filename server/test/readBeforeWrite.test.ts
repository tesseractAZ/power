/**
 * v1.225.0 — A WRITE IS CONFIRMED BY AN ANSWER THAT THE PANEL SENT AFTER IT.
 *
 * An answer is a reading of now for five minutes after it came, and it may have come five minutes after it was sent. A night that is undone within five minutes of being begun (the grid is lost just after the
 * switch-on) therefore had, still on show and good enough to decide by, the panel's answer of before it: slots off, the reserve low, the charge
 * ceiling high. Each of the three is what the undoing waits to read. The switch-off that the cloud had refused was booked as verified, and the slots
 * charged on past the close of the window.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideActuation, emptyActuationState, readBeforeWrite, type ActuationTickOpts, type NightActuationState } from '../src/nightChargeActuator.js';
import { decideForceCharge, type ForceChargeOpts } from '../src/nightForceCharge.js';
import { shp2ReadbackFresh, SHP2_READBACK_STALE_MS } from '../src/shp2Membership.js';
import { SHP2_LATE_MS } from '../src/shp2Shadow.js';
import { rig, MIN, PANEL } from './helpers/ladderOutageRig.js';

const OPEN = Date.UTC(2026, 11, 27, 6, 0); // 23:00 at the site
const CLOSE = OPEN + 6 * 60 * MIN;
const HOUR3 = OPEN + 4 * 60 * MIN; // 03:00

/** A night with its reserve write read back and the force charge on since `onAt`. */
const night = (onAt: number, over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(), day: '2026-12-26', targetPct: 50, buyKwh: 40, windowStartMs: OPEN, windowEndMs: CLOSE,
  applyAttemptedAtMs: OPEN, attemptBaselinePct: 16, appliedAtMs: OPEN, priorReservePct: 16, applyVerifiedAtMs: OPEN + MIN,
  forceChargeCeilingPct: 80, forceChargeCeilingPriorPct: 100, forceChargeCeilingAttemptedAtMs: onAt - MIN,
  forceChargeOnAtMs: onAt, forceChargeOnLastAttemptMs: onAt, forceChargeSlots: [1, 2, 3], ...over,
});
const force = (over: Partial<ForceChargeOpts> = {}): ForceChargeOpts => ({
  enabled: true, gridPresent: false, gridStaLost: true, slotsOn: [], connectedSlots: [1, 2, 3], vitalsRed: false, socCoherent: true,
  ceilingReadbackPct: 80, poolSocPct: 40, fullKwh: 92, ...over,
});
const reserve = (over: Partial<ActuationTickOpts> = {}): ActuationTickOpts => ({
  mode: 'auto', writeReady: true, currentReservePct: 16, socCoherent: true, vitalsRed: false, gridPresent: false, ...over,
});

test('★★★ the rule: an answer of before the write says nothing of it, for as long as one of before it can be a reading of now', () => {
  const T = HOUR3;
  assert.equal(readBeforeWrite(T - 1, T, T + MIN), true);
  assert.equal(readBeforeWrite(T, T, T + MIN), false, 'sent as it was written: not before it');
  assert.equal(readBeforeWrite(T + 20_000, T, T + MIN), false);
  assert.equal(readBeforeWrite(null, T, T + MIN), true, 'the answer on show is itself an older one');
  assert.equal(readBeforeWrite(null, T, T + 60 * MIN), true, '★ and that confirms nothing, however long ago the write was');
  assert.equal(readBeforeWrite(undefined, T, T + MIN), false, 'the caller does not say: as before');
  assert.equal(readBeforeWrite(T - 1, null, T + MIN), false, 'nothing was written');
  assert.equal(readBeforeWrite(T - 1, T, T + 5 * MIN), true);
  assert.equal(readBeforeWrite(T - 1, T, T + 5 * MIN + 1), true, '★★★ an answer may come five minutes after it was sent, and is a reading of now for five more');
  assert.equal(readBeforeWrite(T - 1, T, T + 10 * MIN), true);
  assert.equal(readBeforeWrite(T - 1, T, T + 10 * MIN + 1), false, '★ ten minutes and no more: a clock that is wrong keeps no write unconfirmed for good');
  assert.equal(readBeforeWrite(T - 1, T, T - MIN), false, 'a write ahead of the clock');
  // Three minutes for a write that may still be under way: an answer of them is as good as one of before it, and as long as it can be a reading of now.
  assert.equal(readBeforeWrite(T + 3 * MIN - 1, T, T + 4 * MIN, 3 * MIN), true);
  assert.equal(readBeforeWrite(T + 3 * MIN, T, T + 4 * MIN, 3 * MIN), false);
  assert.equal(readBeforeWrite(T + 3 * MIN - 1, T, T + 13 * MIN, 3 * MIN), true);
  assert.equal(readBeforeWrite(T + 3 * MIN - 1, T, T + 13 * MIN + 1, 3 * MIN), false);
  assert.equal(SHP2_READBACK_STALE_MS, 5 * MIN);
  assert.equal(SHP2_LATE_MS, 5 * MIN);
});

test('★★★ THE SWITCH-OFF is not verified by an answer of before it, which may be of before the switch-on too', () => {
  // The switch-on half an hour before: no order to switch on is under way (below).
  const off = night(HOUR3 - 30 * MIN, { forceChargeOffAtMs: HOUR3 + MIN, forceChargeOffLastAttemptMs: HOUR3 + MIN, forceChargeOffReason: 'gridLoss' });
  const at = (sent: number | null | undefined, now: number, slotsOn: number[] = [], s = off) => decideForceCharge(s, now, force({ slotsOn, slotsReadAtMs: sent }));
  assert.deepEqual(at(HOUR3 - 2 * MIN, HOUR3 + 2 * MIN), { kind: 'none' }, '★ of three minutes before it');
  assert.deepEqual(at(HOUR3 + 30_000, HOUR3 + 2 * MIN), { kind: 'none' }, 'and of half a minute before it');
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN), { kind: 'offVerified' }, 'one of after it');
  assert.deepEqual(at(undefined, HOUR3 + 2 * MIN), { kind: 'offVerified' }, 'where nothing says when it was sent: as before');
  assert.deepEqual(at(HOUR3 - 2 * MIN, HOUR3 + 6 * MIN + 1), { kind: 'none' }, '★★★ nor six minutes after it, by one that came late: it is a reading of now all the same');
  assert.deepEqual(at(HOUR3 - 2 * MIN, HOUR3 + 11 * MIN), { kind: 'none' });
  assert.deepEqual(at(HOUR3 - 2 * MIN, HOUR3 + 11 * MIN + 1), { kind: 'offVerified' }, 'more than ten minutes after it no answer of before it can be one');
  // Slots that read ON are sent the OFF again as ever, whenever the answer was sent.
  assert.deepEqual(at(HOUR3 + 30_000, HOUR3 + 7 * MIN, [2]), { kind: 'offRetry', slots: [2] });
  assert.deepEqual(at(null, HOUR3 + 2 * MIN), { kind: 'none' }, 'the answer on show is an older one');
  // The last OFF counts, not the first.
  const again = { ...off, forceChargeOffLastAttemptMs: HOUR3 + 5 * MIN, forceChargeOffRetries: 1 };
  assert.deepEqual(at(HOUR3 + 4 * MIN, HOUR3 + 6 * MIN, [], again), { kind: 'none' });
  assert.deepEqual(at(HOUR3 + 5 * MIN + 10_000, HOUR3 + 6 * MIN, [], again), { kind: 'offVerified' });
});

test('★★★ …NOR BY ONE SENT WHILE A SWITCH-ON MAY STILL BE UNDER WAY: it shows the slots off as if the switch-off had been carried out', () => {
  // The grid is lost in the minute after the switch-on, and the cloud refuses the switch-off or loses it. A slot that takes a switch-on reads ON
  // one to two minutes after the order: the answer the panel sends after the switch-off still shows every slot off.
  const off = night(HOUR3, { forceChargeOffAtMs: HOUR3 + MIN, forceChargeOffLastAttemptMs: HOUR3 + MIN, forceChargeOffReason: 'gridLoss' });
  const at = (sent: number | null | undefined, now: number, slotsOn: number[] = [], s = off) => decideForceCharge(s, now, force({ slotsOn, slotsReadAtMs: sent }));
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN), { kind: 'none' }, '★★★ sent half a minute after the OFF, a minute and a half after the ON');
  assert.deepEqual(at(HOUR3 + 6 * MIN - 1, HOUR3 + 7 * MIN), { kind: 'none' }, 'six minutes: as long as the night waits before it sends a switch-on again');
  assert.deepEqual(at(HOUR3 + 6 * MIN, HOUR3 + 7 * MIN), { kind: 'offVerified' }, '★ one sent after them ends it');
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 7 * MIN, [1, 2, 3]), { kind: 'offRetry', slots: [1, 2, 3] }, '★★★ and the slots that took the order after all are sent the OFF again');
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 11 * MIN + 1), { kind: 'none' }, '★★★ nor eleven minutes after the order, by one that came late');
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 16 * MIN), { kind: 'none' });
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 16 * MIN + 1), { kind: 'offVerified' }, '★ ten minutes more and no longer: a clock that is wrong keeps no OFF unverified for good');
  assert.deepEqual(at(undefined, HOUR3 + 2 * MIN), { kind: 'offVerified' }, 'where nothing says when it was sent: as before');
  // Every order to switch on counts, the latest of them: the end of the ON's writes (and its 15-minute re-issue), the early re-issue, a line re-ON.
  const LONG = HOUR3 - 30 * MIN;
  for (const order of ['forceChargeOnLastAttemptMs', 'forceChargeOnEarlyRetryAtMs', 'forceChargeLineReOnAtMs'] as const) {
    const s = { ...off, forceChargeOnAtMs: LONG, forceChargeOnLastAttemptMs: LONG, [order]: HOUR3 } as NightActuationState;
    assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN, [], s), { kind: 'none' }, order);
    assert.deepEqual(at(HOUR3 + 6 * MIN, HOUR3 + 7 * MIN, [], s), { kind: 'offVerified' }, order);
  }
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN, [], { ...off, forceChargeOnLastAttemptMs: null }), { kind: 'none' }, '…and the ON\'s own stamp, where its writes have not ended');
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN, [], { ...off, forceChargeOnAtMs: LONG, forceChargeOnLastAttemptMs: LONG }), { kind: 'offVerified' },
    'no order in the last six minutes: the answer of after the OFF ends it, as before');
  // A switch-on that every slot has shown is under way no longer: slots that have read ON, and read OFF in an answer of after the switch-off, have been
  // switched off. Held up as well, the night whose grid went three minutes after the switch-on verified its switch-off two minutes later, sent the
  // charge ceiling's restore into the outage that followed, and left the ceiling lowered.
  const shown = { ...off, forceChargeOnVerifiedAtMs: HOUR3 + 50_000 } as NightActuationState;
  assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN, [], shown), { kind: 'offVerified' }, '★★★ shown, then off in an answer of after the OFF: verified at once');
  assert.deepEqual(at(HOUR3 + 30_000, HOUR3 + 2 * MIN, [], shown), { kind: 'none' }, 'an answer of before the OFF says nothing of it, shown or not');
  assert.deepEqual(at(HOUR3 + 6 * MIN + 30_000, HOUR3 + 7 * MIN, [1], shown), { kind: 'offRetry', slots: [1] }, 'and a slot still on is sent it again, six minutes after the OFF');
  for (const order of ['forceChargeOnLastAttemptMs', 'forceChargeOnEarlyRetryAtMs', 'forceChargeLineReOnAtMs'] as const) {
    // Neither re-issue of the ON is sent once it has shown. A line re-ON is, and shows as late as any other order.
    const s = { ...shown, forceChargeOnAtMs: LONG, forceChargeOnLastAttemptMs: LONG, forceChargeOnVerifiedAtMs: LONG + 2 * MIN, [order]: HOUR3 } as NightActuationState;
    assert.deepEqual(at(HOUR3 + 90_000, HOUR3 + 2 * MIN, [], s), { kind: order === 'forceChargeLineReOnAtMs' ? 'none' : 'offVerified' }, `the ON shown, then ${order}`);
  }
});

test('★★★ …and on the real store: the switch-on shows a minute and a half after its order, the switch-off in between is refused, and the answer of after it does not stand in for it', (t) => {
  const r = rig(t, { cores: [], garage: false, slotWh: 30_720, reserve: 16 } as never);
  const read = () => {
    const now = Date.now(); const d = r.store.get().devices[PANEL]!;
    const sp = shp2ReadbackFresh(d, now) ? (d.projection as { sources: Array<{ slot: number; forceCharge: string | null }> }) : null;
    return { slotsOn: sp == null ? null : sp.sources.filter((s) => s.forceCharge === 'FORCE_CHARGE_ON').map((s) => s.slot), slotsReadAtMs: r.store.settingsReadAtMs(PANEL) };
  };
  let k = 0; // the loads move in every answer: no replay
  const slots = (on: number[]) => ({
    ch1ForceCharge: on.includes(1) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF', ch2ForceCharge: on.includes(2) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF',
    'loadInfo.hall1Watt': [++k, 134 + k, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
  });
  r.poll({ panel: { pool: 40, as: 'evening' } } as never);
  const say = (on: number[]) => r.poll({ panel: { same: 'evening', with: slots(on) } } as never);
  for (let i = 0; i < 6; i++) say([]);
  const onAt = Date.now() + 25_000; // the switch-on
  const s = night(onAt, { windowStartMs: onAt - 60 * MIN, windowEndMs: onAt + 120 * MIN, forceChargeSlots: [1, 2] });
  say([]); // 35 s after the order: not yet
  const off = { ...s, forceChargeOffAtMs: Date.now() + 25_000, forceChargeOffLastAttemptMs: Date.now() + 25_000, forceChargeOffReason: 'gridLoss' as const };
  say([]); // 35 s after the refused OFF, 95 s after the ON: the panel does not show it yet
  assert.deepEqual(read().slotsOn, [], 'control: a reading of now, sent after the OFF, and it says "off"');
  assert.ok(read().slotsReadAtMs! > off.forceChargeOffAtMs, 'control: sent after the OFF');
  assert.deepEqual(decideForceCharge(off, Date.now(), force(read())), { kind: 'none' }, '★★★ the refused switch-off is not verified by it');
  const got: string[] = [];
  for (let min = 1; min <= 6; min++) {
    say([1, 2]); // both slots charge
    const a = decideForceCharge(off, Date.now(), force(read()));
    got.push(a.kind === 'offRetry' ? `again: ${a.slots.join()}` : a.kind);
  }
  assert.deepEqual(got, ['none', 'none', 'none', 'none', 'none', 'again: 1,2'], 'six minutes after it, it is given again');
});

test('★★★ …and on the real store, AN ANSWER THAT CAME LATE: the cloud lets go once in the outage, with an upload of before the slots showed the switch-on', (t) => {
  // A slot that takes a switch-on reads ON one to two minutes after the order; this night it takes two. The grid goes a minute after the order, the
  // cloud refuses the switch-off, and the way out is gone. Six and a half minutes after the order the cloud answers once, with what the panel sent
  // 1 min 47 s after it: slots off. It came less than five minutes late, so it is a reading of now, for five minutes: until 11 min 35 s after the
  // order. The two times were compared for eleven.
  const r = rig(t, { cores: [], garage: false, slotWh: 30_720, reserve: 16 } as never);
  const read = (now = Date.now()) => {
    const d = r.store.get().devices[PANEL]!;
    const sp = shp2ReadbackFresh(d, now) ? (d.projection as { sources: Array<{ slot: number; forceCharge: string | null }> }) : null;
    return { slotsOn: sp == null ? null : sp.sources.filter((s) => s.forceCharge === 'FORCE_CHARGE_ON').map((s) => s.slot), slotsReadAtMs: r.store.settingsReadAtMs(PANEL) };
  };
  let k = 0; // the loads move in every answer: no replay
  const slots = (on: number[]) => ({
    ch1ForceCharge: on.includes(1) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF', ch2ForceCharge: on.includes(2) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF',
    'loadInfo.hall1Watt': [++k, 134 + k, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
  });
  r.poll({ panel: { pool: 40, as: 'evening' } } as never);
  const say = (on: number[], uploadedMinAgo = 0) => r.poll({ panel: { same: 'evening', with: slots(on), uploadedMinAgo } } as never);
  const silent = (polls: number) => { for (let i = 0; i < polls; i++) r.poll({ panel: 'fails' } as never); };
  for (let i = 0; i < 6; i++) say([]);
  const onAt = Date.now() + 25_000; // the switch-on
  const s = night(onAt, { windowStartMs: onAt - 60 * MIN, windowEndMs: onAt + 120 * MIN, forceChargeSlots: [1, 2] });
  say([]); // 35 s after the order: not yet
  const off = { ...s, forceChargeOffAtMs: Date.now() + 25_000, forceChargeOffLastAttemptMs: Date.now() + 25_000, forceChargeOffReason: 'gridLoss' as const };
  silent(5); // the way out is gone
  say([], 5); // 6 min 35 s after the switch-on: what the panel sent in the second minute after it, which no poll has seen
  const { slotsReadAtMs: sent } = read();
  assert.deepEqual(read().slotsOn, [], 'control: it is a reading of now, and it says "off"');
  assert.ok(sent! > off.forceChargeOffAtMs && sent! < onAt + 2 * MIN, 'control: sent after the switch-off, in the second minute after the switch-on');
  silent(4); // …and the way out is gone again
  r.advance(40_000);
  assert.equal(Date.now() - onAt, 11 * MIN + 15_000, 'control: 11 min 15 s after the switch-on');
  assert.deepEqual(read().slotsOn, [], 'control: 4 min 40 s after it came it still is a reading of now');
  assert.deepEqual(decideForceCharge(off, Date.now(), force(read())), { kind: 'none' }, '★★★ the refused switch-off is not verified by it');
  silent(1);
  assert.equal(read().slotsOn, null, 'more than five minutes after it came it is none');
  assert.deepEqual(decideForceCharge(off, Date.now(), force(read())), { kind: 'none' }, 'and with no reading the night waits');
  say([1, 2]); // the panel answers again: both slots charge
  assert.deepEqual(decideForceCharge(off, Date.now(), force(read())), { kind: 'offRetry', slots: [1, 2] }, '★ and the switch-off is given again');
});

test('★★★ …and on the real store, OVER A RESTART: an answer of before the write that came late, served again to the add-on that has started anew, is still one of before it', (t) => {
  // The file kept when each answer first ARRIVED. The cloud lets go once, 2 min 35 s after the write, with what the panel had sent 13 s before
  // it; the add-on starts again half a minute later and is served the same answer. By the file it was one "of 2 min 35 s after the write",
  // and the switch-off, the reserve and the charge ceiling were each confirmed by it.
  const r = rig(t, { cores: [], garage: false, slotWh: 30_720, reserve: 16 } as never);
  const read = () => {
    const now = Date.now(); const d = r.store.get().devices[PANEL]!;
    const sp = shp2ReadbackFresh(d, now) ? (d.projection as { backupReserveSoc: number | null; sources: Array<{ slot: number; forceCharge: string | null }> }) : null;
    return { reservePct: sp?.backupReserveSoc ?? null, slotsOn: sp == null ? null : sp.sources.filter((s) => s.forceCharge === 'FORCE_CHARGE_ON').map((s) => s.slot), sent: r.store.settingsReadAtMs(PANEL) };
  };
  let k = 0; // the loads move in every answer: no replay
  const slots = (on: number[]) => ({
    ch1ForceCharge: on.includes(1) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF', ch2ForceCharge: on.includes(2) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF',
    'loadInfo.hall1Watt': [++k, 134 + k, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
  });
  r.poll({ panel: { pool: 40, as: 'evening' } } as never);
  const say = (on: number[], uploadedMinAgo = 0, as?: string) => r.poll({ panel: { same: 'evening', with: slots(on), uploadedMinAgo, ...(as ? { as } : {}) } } as never);
  for (let i = 0; i < 6; i++) say([]);
  const wrote = Date.now() + 25_000; // the write: the switch-off, the reserve put back, the charge ceiling put back
  const onAt = wrote - 20 * MIN;
  const win = { windowStartMs: wrote - 60 * MIN, windowEndMs: wrote + 120 * MIN };
  // The slots had shown the switch-on long before: no order of it is under way.
  const off = night(onAt, { ...win, forceChargeSlots: [1, 2], forceChargeOnVerifiedAtMs: onAt + 2 * MIN, forceChargeOffAtMs: wrote, forceChargeOffLastAttemptMs: wrote, forceChargeOffReason: 'gridLoss' });
  const restored = { ...night(onAt, win), appliedAtMs: wrote - 2 * MIN, applyAttemptedAtMs: wrote - 2 * MIN, applyVerifiedAtMs: null, forceChargeOnAtMs: null, revertedAtMs: wrote, revertGridLossAbort: true };
  const put = night(onAt, { ...win, forceChargeOffAtMs: wrote - 2 * MIN, forceChargeOffLastAttemptMs: wrote - 2 * MIN, forceChargeOffVerifiedAtMs: wrote - MIN,
    forceChargeCeilingRestoreLastAttemptMs: wrote, forceChargeCeilingRestoreAttempts: 1 });
  const three = () => {
    const { reservePct, slotsOn, sent } = read(); const now = Date.now();
    return [decideForceCharge(off, now, force({ slotsOn, slotsReadAtMs: sent })).kind, decideActuation(restored, now, reserve({ currentReservePct: reservePct, reserveReadAtMs: sent })).kind,
      decideForceCharge(put, now, force({ slotsOn, ceilingReadbackPct: 100, slotsReadAtMs: sent })).kind];
  };
  r.poll({ panel: 'fails' } as never); r.poll({ panel: 'fails' } as never); // the way out is gone
  say([], 3, 'left'); // 2 min 35 s after the write: what the panel sent 2 min 48 s ago, slots off, reserve 16
  assert.deepEqual([read().slotsOn, read().reservePct], [[], 16], 'control: a reading of now, and it reads as if all three had been carried out');
  assert.equal(wrote - read().sent!, 13_000, 'control: sent 13 s before the write');
  assert.deepEqual(three(), ['none', 'none', 'none'], 'control: none of the three is confirmed by it');
  r.advance(30_000);
  r.restart(); // the add-on starts again, and the cloud serves the same answer
  r.poll({ panel: { again: 'left' } } as never);
  assert.deepEqual([read().slotsOn, read().reservePct], [[], 16], 'control: still a reading of now, 31 s after it came');
  assert.equal(wrote - read().sent!, 13_000, '★★★ sent when it was: 13 s before the write, not 2 min 35 s after it');
  assert.deepEqual(three(), ['none', 'none', 'none'], '★★★ and none of the three is confirmed by it');
  say([]); // the panel answers anew
  assert.ok(read().sent! > wrote, 'control: sent after the write');
  assert.deepEqual(three(), ['offVerified', 'revertVerified', 'ceilingRestored'], 'an answer of after the write confirms each');
});

test('★★★ THE RESERVE is not back by an answer of before the restore, nor of before its last re-issue', () => {
  const applied = OPEN + 2 * MIN, restored = OPEN + 4 * MIN; // the grid is lost two minutes after the raise
  const s = { ...night(HOUR3), appliedAtMs: applied, applyAttemptedAtMs: applied, applyVerifiedAtMs: null, forceChargeOnAtMs: null, revertedAtMs: restored, revertGridLossAbort: true };
  const at = (sent: number | null | undefined, now: number, over: Partial<NightActuationState> = {}) => decideActuation({ ...s, ...over }, now, reserve({ reserveReadAtMs: sent })).kind;
  assert.equal(at(OPEN + MIN, restored + MIN), 'none', '★ 16 % as before the raise');
  assert.equal(at(restored + 20_000, restored + MIN), 'revertVerified');
  assert.equal(at(undefined, restored + MIN), 'revertVerified', 'as before where nothing says when it was sent');
  assert.equal(at(OPEN + MIN, restored + 5 * MIN + 1), 'none', '★ nor more than five minutes after it, by one that came late');
  assert.equal(at(OPEN + MIN, restored + 10 * MIN), 'none');
  assert.equal(at(OPEN + MIN, restored + 10 * MIN + 1), 'revertVerified', 'more than ten minutes after it');
  const reissued = { revertLastAttemptMs: restored + 5 * MIN, revertRetries: 1 };
  assert.equal(at(restored + 4 * MIN, restored + 6 * MIN, reissued), 'none');
  assert.equal(at(restored + 5 * MIN + 1, restored + 6 * MIN, reissued), 'revertVerified');
});

test('★★★ THE CHARGE CEILING is not back by an answer of before it was lowered, nor of before it was put back', () => {
  const done = night(HOUR3, { forceChargeOffAtMs: HOUR3 + MIN, forceChargeOffLastAttemptMs: HOUR3 + MIN, forceChargeOffVerifiedAtMs: HOUR3 + 2 * MIN });
  const at = (sent: number | null | undefined, now: number, pct: number, over: Partial<NightActuationState> = {}) =>
    decideForceCharge({ ...done, ...over }, now, force({ ceilingReadbackPct: pct, slotsReadAtMs: sent })).kind;
  assert.equal(at(HOUR3 - 2 * MIN, HOUR3 + 3 * MIN, 100), 'none', '★ the 100 % of before the night lowered it at 02:59');
  assert.equal(at(HOUR3 + 4 * MIN, HOUR3 + 5 * MIN, 80), 'restoreCeiling', 'an answer that shows the 80 is reason to put it back');
  assert.equal(at(HOUR3 + 3 * MIN, HOUR3 + 5 * MIN - 1, 80), 'none', '★ not in the minutes after the lowering in which the write path refuses a second order: there are two tries');
  // Lowered at 02:59, and nothing written since: until 03:02 the panel may not have carried it out.
  assert.equal(at(HOUR3 - MIN + 8_000, HOUR3 + 3 * MIN, 100), 'none', '★ sent some seconds after it went out');
  assert.equal(at(HOUR3 + 2 * MIN - 1, HOUR3 + 3 * MIN, 100), 'none', 'up to three minutes');
  assert.equal(at(HOUR3 + 2 * MIN - 1, HOUR3 + 6 * MIN, 100), 'none', '★ and for as long as that answer is a reading of now');
  assert.equal(at(HOUR3 + 2 * MIN - 1, HOUR3 + 7 * MIN + 1, 100), 'none', '★★★ and where it came late, five minutes longer');
  assert.equal(at(HOUR3 + 2 * MIN - 1, HOUR3 + 12 * MIN, 100), 'none');
  assert.equal(at(HOUR3 + 2 * MIN - 1, HOUR3 + 12 * MIN + 1, 100), 'ceilingRestored', 'thirteen minutes after the lowering it no longer can be');
  assert.equal(at(HOUR3 - MIN + 8_000, HOUR3 + 5 * MIN, 80), 'restoreCeiling', 'one that shows the 80 is reason to put it back, whenever it was sent');
  assert.equal(at(HOUR3 + 2 * MIN, HOUR3 + 3 * MIN, 100), 'ceilingRestored', 'the owner had put it back: read after the lowering');
  assert.equal(at(undefined, HOUR3 + 3 * MIN, 100), 'ceilingRestored');
  const put = { forceChargeCeilingRestoreLastAttemptMs: HOUR3 + 3 * MIN, forceChargeCeilingRestoreAttempts: 1 };
  assert.equal(at(HOUR3 + 2 * MIN + 30_000, HOUR3 + 4 * MIN, 100, put), 'none', 'of before the write that put it back');
  assert.equal(at(HOUR3 + 3 * MIN + 10_000, HOUR3 + 4 * MIN, 100, put), 'ceilingRestored');
});

test('★★★ on the real store: the cloud refuses the switch-off, and the panel\'s answer of before the switch-on does not stand in for it', (t) => {
  const r = rig(t, { cores: [], garage: false, slotWh: 30_720, reserve: 16 } as never);
  /** What the tick hands the decision, from the store alone. */
  const read = () => {
    const now = Date.now(); const d = r.store.get().devices[PANEL]!;
    const sp = shp2ReadbackFresh(d, now) ? (d.projection as { sources: Array<{ slot: number; forceCharge: string | null }> }) : null;
    return { slotsOn: sp == null ? null : sp.sources.filter((s) => s.forceCharge === 'FORCE_CHARGE_ON').map((s) => s.slot), slotsReadAtMs: r.store.settingsReadAtMs(PANEL) };
  };
  let k = 0; // the loads move in every answer: no replay
  const slots = (on: number[]) => ({
    ch1ForceCharge: on.includes(1) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF', ch2ForceCharge: on.includes(2) ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF',
    'loadInfo.hall1Watt': [++k, 134 + k, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
  });
  r.poll({ panel: { pool: 40, as: 'evening' } } as never);
  const say = (on: number[], uploadedMinAgo = 0, as?: string) => r.poll({ panel: { same: 'evening', with: slots(on), uploadedMinAgo, ...(as ? { as } : {}) } } as never);
  for (let i = 0; i < 6; i++) say([]);
  r.poll({ panel: 'fails' } as never); r.poll({ panel: 'fails' } as never);
  const onAt = Date.now() + 25_000; // the switch-on, taken by the panel, seen by no poll
  const s = night(onAt, { windowStartMs: onAt - 60 * MIN, windowEndMs: onAt + 120 * MIN, forceChargeSlots: [1, 2] });
  say([], 3, 'of before it'); // the upload the cloud was left with: three minutes old, and good enough to end the night by
  assert.deepEqual(read().slotsOn, [], 'control: a reading of now, and it says "off"');
  const off = { ...s, forceChargeOffAtMs: Date.now() + 25_000, forceChargeOffLastAttemptMs: Date.now() + 25_000, forceChargeOffReason: 'gridLoss' as const };
  r.poll({ panel: { again: 'of before it' } } as never);
  assert.deepEqual(read().slotsOn, [], 'control: it still counts as one a minute later');
  assert.deepEqual(decideForceCharge(off, Date.now(), force(read())), { kind: 'none' }, '★ the refused switch-off is not verified by it');
  const got: string[] = [];
  for (let min = 1; min <= 6; min++) {
    say([1, 2]); // the panel answers again: both slots charge
    const a = decideForceCharge(off, Date.now(), force(read()));
    got.push(a.kind === 'offRetry' ? `again: ${a.slots.join()}` : a.kind);
  }
  assert.deepEqual(got, ['none', 'none', 'none', 'none', 'none', 'again: 1,2'], 'six minutes after it, it is given again');
  const twice = { ...off, forceChargeOffLastAttemptMs: Date.now() + 25_000, forceChargeOffRetries: 1 };
  say([]);
  assert.deepEqual(decideForceCharge(twice, Date.now(), force(read())), { kind: 'offVerified' }, 'and the answer of after the second one ends it');
});

test('★★ BRIDGE: the night\'s ticks hand on when the panel sent what they read', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const of = (start: string) => { const from = src.slice(src.indexOf(start)); assert.equal(src.split(start).length, 2, start); return from.slice(0, from.indexOf('\n}\n')); };
  for (const start of ['async function runForceChargeTick(', 'async function runTrailingLegTick(undoOnly = false): Promise<void> {']) {
    assert.equal(of(start).split('    slotsOn,\n    slotsReadAtMs: store.settingsReadAtMs(shp2.sn),').length, 2, start);
  }
  assert.equal(of('async function runNightActuationTickInner').split('    currentReservePct,\n    reserveReadAtMs: shp2 ? store.settingsReadAtMs(shp2.sn) : null,').length, 2);
});
