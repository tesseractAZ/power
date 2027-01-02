import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  coerceActuationState, emptyActuationState, laterReserveOrder, raiseNeverWent, reserveToSendAgain, reserveOrdersFromFile, type NightActuationState, type ReserveOrder,
} from '../src/nightChargeActuator.js';
import { orderMayHaveLanded } from '../src/ecoflow/commands.js';

/**
 * v1.231.0 — "Refresh cloud" sends the panel its backup reserve once more. That changes nothing only while it is what is set, and the button is there for a
 * panel that has stopped reporting: what was last read may be the raise of a charge that is long over. What goes out is the last word on the reserve.
 */
const NOW = Date.UTC(2027, 0, 5, 20, 0, 0);
const MIN = 60_000, HOUR = 60 * MIN;
const leg = (o: Partial<NightActuationState>): NightActuationState => ({ ...emptyActuationState(), ...o });
const IDLE = leg({});
/** An hour into a charge that ends in two. */
const RAISED = leg({ day: '2027-01-05', targetPct: 50, priorReservePct: 15, attemptBaselinePct: 15, applyAttemptedAtMs: NOW - HOUR, appliedAtMs: NOW - HOUR, windowStartMs: NOW - HOUR, windowEndMs: NOW + 2 * HOUR });
/** …one that ended three hours ago. */
const ENDED = { ...RAISED, applyAttemptedAtMs: NOW - 9 * HOUR, appliedAtMs: NOW - 9 * HOUR, windowStartMs: NOW - 9 * HOUR, windowEndMs: NOW - 3 * HOUR };
const RESTORE_SENT = { ...ENDED, revertedAtMs: NOW - 3 * HOUR };
const RESTORE: ReserveOrder = { pct: 15, atMs: NOW - 3 * HOUR };
const OVER = { ...RESTORE_SENT, revertVerifiedAtMs: NOW - 3 * HOUR + 2 * MIN };
/** `at`: when the panel sent the reading. */
const again = (readPct: number | null, legs: Array<NightActuationState | null>, o: { at?: number; order?: ReserveOrder; on?: boolean } = {}) => {
  const r = reserveToSendAgain({ read: readPct == null ? null : { pct: readPct, atMs: o.at ?? NOW - MIN }, order: o.order ?? null, legs, nightChargeOn: o.on ?? true, nowMs: NOW });
  return 'pct' in r ? r.pct : r.none;
};

test('with no charge, or one that is over and read as over, the reserve as the panel last sent it goes out', () => {
  assert.equal(again(15, [IDLE, null]), 15);
  assert.equal(again(15, [OVER, null], { order: RESTORE }), 15);
  assert.equal(again(15, [leg({ targetPct: 50, cancelled: true }), null]), 15, 'armed and cancelled before it wrote anything');
  assert.equal(again(15, [IDLE, null], { at: NOW - 72 * HOUR }), 15, 'of a panel that has been silent for three days');
  assert.equal(again(null, [IDLE, null]), 'unread', 'nothing was ever read, and nothing ordered');
});

test('★★★ nothing is sent while a charge holds the reserve, or may: the raise would stay after it, the floor would end it', () => {
  const before: ReserveOrder = { pct: 15, atMs: NOW - 2 * HOUR };
  for (const order of [undefined, before]) {
    assert.equal(again(50, [RAISED, null], { order }), 'charge');
    assert.equal(again(15, [RAISED, null], { order }), 'charge', 'it has not been read yet');
    assert.equal(again(15, [{ ...RAISED, appliedAtMs: null, priorReservePct: null }, null], { order }), 'charge', 'sent, and the answer never came');
    assert.equal(again(50, [IDLE, RAISED], { order }), 'charge', 'the charge before this one counts, too');
    assert.equal(again(null, [RAISED, null], { order }), 'charge');
    assert.equal(again(50, [{ ...RAISED, windowEndMs: null }, null], { order }), 'charge', 'without an end on record it ends with a cancel');
    assert.equal(again(50, [{ ...RAISED, attemptRefusedAtMs: RAISED.applyAttemptedAtMs }, null], { order }), 'charge', 'refused, and then the panel read it all the same');
  }
  assert.equal(again(15, [{ ...RAISED, applyLastAttemptMs: NOW - 10 * MIN }, null], { order: { pct: 15, atMs: NOW - 20 * MIN } }), 'charge', 'raised once more after a floor was set');
});

test('★★★ once it is over, what its restore puts back goes out, whatever was last read, and for as long as nobody has read it', () => {
  for (const hours of [3, 120]) {
    const at = NOW - (hours + 1) * HOUR, windowEndMs = NOW - hours * HOUR;
    assert.equal(again(50, [{ ...RESTORE_SENT, windowEndMs, revertedAtMs: windowEndMs }, null], { at, order: { ...RESTORE, atMs: windowEndMs } }), 15, `carried out, and the panel silent since: ${hours} h`);
    assert.equal(again(50, [{ ...ENDED, windowEndMs }, null], { at }), 15, 'due, and refused so far');
    assert.equal(again(15, [{ ...ENDED, windowEndMs, appliedAtMs: null, priorReservePct: null }, null], { at }), 15, 'of a raise whose answer was lost, no restore is sent by itself');
  }
  assert.equal(again(50, [{ ...RAISED, cancelled: true }, null]), 15);
  assert.equal(again(50, [IDLE, RESTORE_SENT], { order: RESTORE }), 15);
  assert.equal(again(50, [RESTORE_SENT, null], { order: RESTORE }), 15, 'the panel has reported since, and still reads the raise');
  assert.equal(again(null, [RESTORE_SENT, null], { order: RESTORE }), 15, 'no answer of the panel is known');
  assert.equal(again(40, [{ ...RESTORE_SENT, requestedPct: 50, targetPct: 45 }, null], { order: RESTORE }), 15, 'a raise that the panel granted in part');
  assert.equal(again(50, [{ ...ENDED, priorReservePct: null, attemptBaselinePct: null }, null]), 'unread', 'what to put back is not on record');
  assert.equal(again(30, [{ ...ENDED, priorReservePct: null, attemptBaselinePct: null }, null]), 30);
  assert.equal(again(30, [ENDED, null], { at: NOW - 4 * HOUR }), 30, 'set in the middle of the charge by somebody else, and the cloud has refused the restore');
  assert.equal(again(30, [ENDED, null], { at: ENDED.applyAttemptedAtMs - MIN }), 15, 'sent before the raise, which went out over it');
});

test('★★★ the restore ordered back in the middle of a charge, its answer lost: that is the last word, and no charge holds the reserve', () => {
  assert.equal(again(50, [RAISED, null], { at: NOW - 30 * MIN, order: { pct: 15, atMs: NOW - 20 * MIN } }), 15);
});

test('★★★ a reserve that somebody else has set since is sent as read: nothing changes', () => {
  assert.equal(again(30, [RESTORE_SENT, null], { order: RESTORE }), 30);
  assert.equal(again(30, [RESTORE_SENT, null], { at: RESTORE.atMs - 2 * MIN, order: RESTORE }), 15, 'set before the restore, which went out over it');
  assert.equal(again(30, [RESTORE_SENT, null], { at: RESTORE.atMs + 40_000, order: RESTORE }), 15, '…and the panel had not carried that out yet');
  assert.equal(again(30, [{ ...RESTORE_SENT, foreignSettledAtMs: NOW - MIN }, null], { order: RESTORE }), 30);
});

test('★★ with night charging switched off, a day after its close, the raise is a reserve like any other', () => {
  const old = { ...RESTORE_SENT, windowEndMs: NOW - 50 * HOUR, revertedAtMs: NOW - 50 * HOUR }, order = { ...RESTORE, atMs: NOW - 26 * HOUR }; // sent again for a day
  assert.equal(again(50, [old, null], { on: false, order }), 50, 'set by hand since, as far as anybody knows');
  assert.equal(again(50, [old, null], { on: false, order, at: NOW - 49 * HOUR }), 15, '★ read after the first order, and before the last');
  assert.equal(again(50, [old, null], { on: false, order, at: NOW - 51 * HOUR }), 15, 'the last reading is of the charge itself');
  assert.equal(again(50, [old, null], { on: false, order: { ...RESTORE, atMs: NOW - 50 * HOUR }, at: NOW - 49 * HOUR }), 15, '★ the restore had not been carried out yet when the panel was heard last');
  assert.equal(again(50, [old, null], { order }), 15, 'switched on, its restore is still wanted');
  assert.equal(again(50, [RESTORE_SENT, null], { on: false, order: RESTORE }), 15, 'within the day, too');
});

test('★★ a floor set in Power goes out until the panel has sent a reading of after it, however long that takes', () => {
  const order: ReserveOrder = { pct: 25, atMs: NOW - HOUR };
  assert.equal(again(15, [IDLE, null], { order, at: order.atMs - 30 * MIN }), 25);
  assert.equal(again(15, [IDLE, null], { order, at: order.atMs + MIN }), 25, 'the panel takes a minute or two');
  assert.equal(again(15, [IDLE, null], { order, at: order.atMs + 2 * MIN }), 25);
  assert.equal(again(15, [IDLE, null], { order, at: order.atMs + 5 * MIN }), 15, 'never carried out, or set back in the EcoFlow app');
  assert.equal(again(40, [IDLE, null], { order, at: order.atMs + 5 * MIN }), 40, 'set in the EcoFlow app since');
  assert.equal(again(15, [IDLE, null], { order: { ...order, atMs: NOW + MIN } }), 15, 'the clock was set back');
  assert.equal(again(null, [IDLE, null], { order }), 25, 'the add-on has started, and the panel does not answer');
  // The raise's answer was lost, so the record has an attempt and no restore: the floor set the morning after is the last word.
  const attempt = { ...ENDED, appliedAtMs: null, priorReservePct: null };
  assert.equal(again(15, [attempt, null], { order, at: NOW - 10 * HOUR }), 25);
  assert.equal(again(50, [attempt, null], { order, at: NOW - 8 * HOUR }), 25);
  // The floor route writes the new floor into a record whose restore is unread: the reading of before the raise is not somebody else's.
  assert.equal(again(15, [{ ...RESTORE_SENT, priorReservePct: 25 }, null], { order, at: NOW - 10 * HOUR }), 25);
});

/**
 * ★★★ EVERY SHORT STORY. A panel that carries orders out at once, late or never, and that falls silent and is heard again; EcoFlow's cloud, which answers,
 * refuses, or loses the answer; a person with the EcoFlow app and one with Power; a charge; night charging switched off; and the add-on's own steps on what
 * it reads, in short. After each step the button is pressed. What it sends must be what IS set, or what was last MEANT to be: kept here by what happened,
 * not by any time. Nothing goes out while the raise of a charge may be set and nothing has been ordered since, and else something always does.
 */
test('★★★ every story of up to five steps: what goes out is what is set, or the last word that could be known', () => {
  const WAYS = ['done', 'late', 'lost', 'ignored', 'refused'] as const;
  type Way = (typeof WAYS)[number];
  type World = { now: number; real: number; due: Array<{ at: number; pct: number }>; silent: boolean; read: { pct: number; atMs: number }; order: ReserveOrder | null; leg: NightActuationState; on: boolean;
    meant: number; seen: { pct: number; since: number } | null;
    /** What happened: when the last order that was to stay was sent, how the raise went, and an order that still waits for its answer. */
    sentAt: number; raise: Way | null; hung: { until: number; order: ReserveOrder; before: number } | null };
  const START: World = { now: NOW, real: 15, due: [], silent: false, read: { pct: 15, atMs: NOW }, order: null, leg: IDLE, on: true, meant: 15, seen: null,
    sentAt: -Infinity, raise: null, hung: null };
  /** An order on its way; true: the add-on has an answer that it was taken. */
  const send = (w: World, pct: number, way: Way, stays: boolean): boolean => {
    if (way !== 'refused' && way !== 'ignored') w.due.push({ at: w.now + (way === 'late' ? 90_000 : 5_000), pct });
    const answer = way === 'refused' ? { outcome: 'failure' as const, code: '1006' } : way === 'lost' ? { outcome: 'failure' as const, code: 'local-error' } : { outcome: 'success' as const, code: '0' };
    if (stays && orderMayHaveLanded(answer)) { w.order = laterReserveOrder(w.order, { pct, atMs: w.now }, w.now); w.meant = pct; w.sentAt = w.now; }
    return answer.outcome === 'success';
  };
  /** The record after a reading, as the engine keeps it. */
  const readBack = (w: World): void => {
    const l = w.leg, pct = w.read.pct, back = l.priorReservePct ?? l.attemptBaselinePct;
    if (l.targetPct == null || l.revertVerifiedAtMs != null || l.foreignSettledAtMs != null) return;
    const orderedBack = l.revertedAtMs != null;
    if (pct === back && orderedBack) w.leg = { ...l, revertVerifiedAtMs: w.now };
    else if (pct === l.targetPct && l.appliedAtMs == null) w.leg = { ...l, appliedAtMs: l.applyAttemptedAtMs, priorReservePct: l.attemptBaselinePct, applyVerifiedAtMs: w.now };
    else if (pct === l.targetPct) w.leg = { ...l, applyVerifiedAtMs: w.now };
    else if (pct === back && w.now - l.applyAttemptedAtMs! > 5 * MIN && l.applyVerifiedAtMs == null) w.leg = l.appliedAtMs == null ? { ...l, attemptUnlandedAtMs: w.now } : { ...l, applyUnlandedAtMs: w.now };
    w.seen = pct === back || pct === l.targetPct ? null : w.seen?.pct === pct ? w.seen : { pct, since: w.now };
    if (w.seen != null && w.now - w.seen.since >= 5 * MIN) w.leg = { ...w.leg, foreignSettledAtMs: w.now };
  };
  /** Time goes by: orders are carried out, and the panel is heard twice a minute. */
  const pass = (w: World, ms: number): void => {
    for (const end = w.now + ms; w.now < end;) {
      w.now += 30_000;
      for (const d of w.due.filter((x) => x.at <= w.now)) w.real = d.pct;
      w.due = w.due.filter((x) => x.at > w.now);
      if (w.hung != null && w.hung.until <= w.now) { w.order = laterReserveOrder(w.order, w.hung.order, w.now); w.hung = null; } // its answer is given up
      if (w.silent) continue;
      w.read = { pct: w.real, atMs: w.now };
      // What the panel says is what is meant from then on: but not the raise of a charge (until nobody takes it back any more), nor anything within two minutes
      // of an order (that may not be carried out yet).
      if ((w.real !== 50 || !w.on) && w.now > w.sentAt + 2 * MIN) w.meant = w.real;
      readBack(w);
    }
  };
  const idle = (w: World): boolean => w.leg.targetPct == null;
  /** What Power answers with 409. */
  const chargeHolds = (w: World): boolean => w.leg.appliedAtMs != null && w.leg.revertedAtMs == null && w.leg.foreignSettledAtMs == null && w.leg.applyUnlandedAtMs == null;
  const steps: Record<string, (w: World) => void | false> = {
    silence: (w) => (w.silent ? false : void (w.silent = true)),
    heard: (w) => (w.silent ? void (w.silent = false) : false),
    'app 30': (w) => { w.real = 30; w.due = []; },
    'switched off, two days': (w) => { if (!w.on || (!idle(w) && w.leg.windowEndMs! > w.now)) return false; w.on = false; w.now += 48 * HOUR; },
    'the restore once more': (w) => { if (!w.on || w.leg.revertedAtMs == null || w.leg.revertVerifiedAtMs != null || w.leg.foreignSettledAtMs != null) return false; send(w, w.leg.priorReservePct!, 'done', true); },
    'Power 20, and no answer for a quarter of an hour': (w) => {
      if (w.hung != null || chargeHolds(w)) return false;
      w.due.push({ at: w.now + 5_000, pct: 20 });
      w.hung = { until: w.now + 15 * MIN, order: { pct: 20, atMs: w.now }, before: w.meant };
      w.meant = 20; w.sentAt = w.now;
    },
  };
  for (const way of WAYS) {
    steps[`Power 25 ${way}`] = (w) => {
      if (chargeHolds(w)) return false;
      const taken = send(w, 25, way, true), l = w.leg;
      if (taken && l.appliedAtMs != null && l.revertedAtMs != null && l.revertVerifiedAtMs == null && l.foreignSettledAtMs == null) w.leg = { ...l, priorReservePct: 25 };
    };
    steps[`raise ${way}`] = (w) => {
      // What a charge takes for the value of before is the last reading. One that is not what is set, or of before the last order, is not played here: the
      // record itself is wrong then.
      if (!idle(w) || !w.on || w.read.pct !== w.real || w.due.length > 0 || w.read.atMs <= w.sentAt + 2 * MIN) return false;
      const base = { day: '2027-01-05', targetPct: 50, attemptBaselinePct: w.read.pct, applyAttemptedAtMs: w.now, windowStartMs: w.now, windowEndMs: w.now + 6 * HOUR };
      w.leg = leg(send(w, 50, way, false) ? { ...base, appliedAtMs: w.now, priorReservePct: w.read.pct } : { ...base, attemptRefusedAtMs: way === 'refused' ? w.now : null });
      w.raise = way;
    };
    steps[`close ${way}`] = (w) => {
      const l = w.leg;
      if (idle(w) || l.windowEndMs! <= w.now) return false;
      w.now = l.windowEndMs! + 5 * MIN; pass(w, MIN);
      if (w.leg.appliedAtMs == null || w.leg.foreignSettledAtMs != null || w.leg.applyUnlandedAtMs != null) return way === 'done' ? undefined : false; // no restore goes out
      if (send(w, w.leg.priorReservePct!, way, true)) w.leg = { ...w.leg, revertedAtMs: w.now };
    };
  }
  const names = Object.keys(steps);
  let presses = 0, held = 0;
  const check = (w: World, story: string[]): void => {
    const r = reserveToSendAgain({ read: w.read, order: w.order, legs: [w.leg, null], nightChargeOn: w.on, nowMs: w.now });
    const holds = w.leg.targetPct != null && w.leg.windowEndMs! > w.now && w.raise !== 'refused';
    presses++;
    if (!('pct' in r)) { held++; assert.ok(r.none === 'charge' && holds, `${story.join(' | ')}: nothing sent (${r.none})`); return; }
    assert.ok(!holds || w.real !== 50 || w.sentAt > w.leg.applyAttemptedAtMs!, `${story.join(' | ')}: sends ${r.pct}% into a charge`);
    assert.ok(r.pct === w.real || r.pct === w.meant || r.pct === w.hung?.before, `${story.join(' | ')}: sends ${r.pct}%, set ${w.real}%, meant ${w.meant}%`);
  };
  const go = (w: World, story: string[], left: number): void => {
    for (const name of names) {
      const n: World = { ...w, due: [...w.due] };
      if (steps[name]!(n) === false) continue;
      const told = [...story, name];
      for (const gap of [30_000, 10 * MIN]) {
        const m: World = { ...n, due: [...n.due] };
        pass(m, gap); check(m, told);
        if (left > 1) go(m, told, left - 1);
      }
    }
  };
  go(START, [], 5);
  assert.ok(presses > 1_000_000 && held > 100_000, `${presses} presses, ${held} of them held`);
});

/** index.ts cannot be imported by a test: these lines of it are run, with the cloud's answers handed in. */
const runLines = (body: string, env: object): Promise<unknown> => {
  const js = ts.transpileModule(`async function __run() {\n${body}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\nreturn __run(); }`) as (e: object) => Promise<unknown>)(env);
};
const DONE = { outcome: 'success', code: '0', durationMs: 250 }, LOST = { outcome: 'failure', code: 'local-error', durationMs: 300_000 };
const REFUSED = { outcome: 'failure', code: '1006', durationMs: 250 }, PAUSE = { outcome: 'failure', code: 'rate-limited', durationMs: 0, rateLimited: true };

test('★★★ a raise that the cloud refused at every try, or that our own pause held back, is no charge; one of whose tries the answer was lost may be', async () => {
  const tries = cut(read('../src/index.ts'), '    persistNightActuation({ ...state, applyAttemptedAtMs: nowMs, attemptBaselinePct: currentReservePct });\n', '\n    return;\n  }\n');
  const underway: unknown[] = [];
  const after = async (...answers: object[]) => {
    const env: Record<string, any> = {
      nightActuationMem: leg({ day: '2027-01-05', targetPct: 50, windowStartMs: NOW - HOUR, windowEndMs: NOW + 5 * HOUR }), nowMs: NOW - HOUR,
      currentReservePct: 15, shp2: { sn: 'X' }, action: { targetPct: 50 }, orderMayHaveLanded, raiseNeverWent, stampLegOutcome: () => {}, app: { log: { info: () => {}, warn: () => {} } },
      persistNightActuation: (s: object) => { env.nightActuationMem = coerceActuationState(JSON.parse(JSON.stringify(s))); }, // as a restart would find it
    };
    const button = () => again(15, [env.nightActuationMem, null], { at: NOW - HOUR });
    for (const answer of answers) {
      Object.assign(env, { state: env.nightActuationMem, nowMs: env.nowMs + MIN, setBackupReserveSoc: async () => { underway.push(button()); return answer; } });
      await runLines(tries, env);
    }
    return button();
  };
  assert.deepEqual([await after(REFUSED), await after(PAUSE), await after(REFUSED, PAUSE, REFUSED)], [15, 15, 15]);
  assert.deepEqual([await after(LOST), await after(REFUSED, LOST), await after(LOST, REFUSED), await after(REFUSED, LOST, PAUSE), await after(REFUSED, DONE)], ['charge', 'charge', 'charge', 'charge', 'charge']);
  assert.ok(underway.length === 15 && underway.every((x) => x === 'charge'), 'while a try waits for its answer, it may be on its way');
});

test('★★★ an order counts from when it was sent, and of two the one sent later is the last: an answer that is lost is missed only after minutes', async () => {
  const note = `${cut(read('../src/index.ts'), 'function noteReserveOrder(', '\n}\n')}\n}\nnoteReserveOrder(sn, pct, answer);`;
  let now = NOW, written = '';
  const env: Record<string, any> = {
    reserveOrders: new Map<string, ReserveOrder>(), orderMayHaveLanded, laterReserveOrder, RESERVE_ORDERS_PATH: 'x', atomicWriteFileSync: (_: string, s: string) => { written = s; }, Date: { now: () => now }, sn: 'A',
  };
  const answered = async (at: number, pct: number, answer: object) => { now = at; await runLines(note, Object.assign(env, { pct, answer })); return reserveOrdersFromFile(JSON.parse(written)).get('A'); };
  assert.deepEqual(await answered(NOW + MIN + 250, 30, DONE), { pct: 30, atMs: NOW + MIN });
  assert.deepEqual(await answered(NOW + 5 * MIN, 16, LOST), { pct: 30, atMs: NOW + MIN }, 'sent a minute before the 30%, and given up four minutes after it');
  assert.deepEqual(await answered(NOW + 7 * MIN, 20, LOST), { pct: 20, atMs: NOW + 2 * MIN });
  assert.deepEqual(await answered(NOW + 9 * MIN, 25, REFUSED), { pct: 20, atMs: NOW + 2 * MIN });
  assert.deepEqual(await answered(NOW - HOUR, 25, DONE), { pct: 25, atMs: NOW - HOUR - 250 }, 'the clock was set back: the one on file is of no time that has been');
  // Ordered before the raise and given up after it: the charge holds the reserve all the same.
  assert.equal(again(50, [RAISED, null], { order: laterReserveOrder(null, { pct: 15, atMs: RAISED.applyAttemptedAtMs! - 2 * MIN }, NOW) }), 'charge');
});

test('★★ an order counts when the panel may have it: taken, or its answer lost; not when it never went out, or the cloud refused it', () => {
  assert.deepEqual([
    { outcome: 'success', code: '0' }, { outcome: 'failure', code: 'local-error' }, { outcome: 'failure', code: '1006' }, { outcome: 'failure', code: 'rate-limited' },
    { outcome: 'failure', code: 'reserve-out-of-range' }, { outcome: 'failure', code: 'no-reserve-soc' },
  ].map((r) => orderMayHaveLanded(r as Parameters<typeof orderMayHaveLanded>[0])), [true, true, false, false, false, false]);
  assert.ok(read('../src/ecoflow/commands.ts').includes("const code = m?.[1] ?? 'local-error';"), 'no code of the cloud\'s: no answer of its own came');
});

test('★★ the orders on file, and what is none of them', () => {
  const one: ReserveOrder = { pct: 30, atMs: NOW };
  assert.deepEqual([...reserveOrdersFromFile(JSON.parse(JSON.stringify(Object.fromEntries([['A', one], ['B', { pct: 50, atMs: 1 }]]))))], [['A', one], ['B', { pct: 50, atMs: 1 }]]);
  assert.deepEqual([...reserveOrdersFromFile({ A: { ...one, by: 'someone' } })], [['A', one]]);
  for (const bad of [null, 30, 'x', [], {}, { pct: 30 }, { atMs: NOW }, { pct: 30.5, atMs: NOW }, { pct: '30', atMs: NOW }, { pct: 9, atMs: NOW }, { pct: 51, atMs: NOW }, { pct: 30, atMs: 'x' }]) {
    assert.equal(reserveOrdersFromFile({ A: bad, B: one }).size, 1, JSON.stringify(bad));
  }
  for (const none of [null, undefined, 3, []]) assert.equal(reserveOrdersFromFile(none).size, 0);
});

const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
const cut = (text: string, from: string, to: string): string => { const a = text.indexOf(from), b = text.indexOf(to, a); assert.ok(a >= 0 && b > a, from); return text.slice(a, b); };

test('★★★ the route asks that rule, of the panel\'s newest answer and the last order, and sends the answer or nothing', () => {
  const index = read('../src/index.ts');
  const rule = cut(index, 'function refreshCloudReserve(', '\n}\n');
  assert.match(rule, /read: store\.reserveWord\(sn\), order: reserveOrders\.get\(sn\) \?\? null,\n\s+legs: houseSnOf\(store\.get\(\)\.devices\) === sn \? \[nightActuationMem, nightCycleTrailing\] : \[\],.*\n\s+nightChargeOn: nightChargeEnabled, nowMs: Date\.now\(\),/);
  const route = cut(index, "'/api/device/refresh-cloud/:sn'", "'/api/device/refresh-cloud-cooldown'");
  const refusals = cut(route, 'const again = refreshCloudReserve(sn);', 'await refreshShp2CloudPresence(');
  assert.match(refusals, /if \(!\('pct' in again\)\) \{\n\s+reply\.code\(409\);\n\s+return /);
  assert.match(refusals, /if \(req\.query\.pct != null && Number\(req\.query\.pct\) !== again\.pct\) \{\n\s+reply\.code\(409\);\n\s+return /);
  assert.match(route, /await refreshShp2CloudPresence\(\{\n\s+sn,\n\s+currentReserveSoc: again\.pct,\n/);
});

test('★★★ every write of the reserve is noted with its answer as soon as that is there, but for the raise of a charge', () => {
  const index = read('../src/index.ts');
  const writes = [...index.matchAll(/const (\w+) = await (?:setBackupReserveSoc|refreshShp2CloudPresence)\(\{/g)];
  assert.equal(writes.length, [...index.matchAll(/(?:setBackupReserveSoc|refreshShp2CloudPresence)\(/g)].length, 'each in this form');
  const seen = writes.map((m) => {
    const call = index.slice(m.index, index.indexOf('});\n', m.index) + 4), next = index.slice(m.index + call.length).split('\n')[0]!.trim();
    const pct = /(?:targetPct|currentReserveSoc)(?:: ([\w.]+))?,/.exec(call)!;
    return [/ua: '([^']+)'/.exec(call)?.[1] ?? 'the button', next === `noteReserveOrder(${/\bsn(?:: ([\w.]+))?,/.exec(call)?.[1] ?? 'sn'}, ${pct[1] ?? 'targetPct'}, ${m[1]});`];
  });
  assert.deepEqual(seen, [
    ['the button', true], ['night-charge-supervised', false], ['night-charge-supervised-retry', false], ['night-charge-supervised-revert-retry', true], ['night-charge-supervised-revert', true], ['owner-reserve-floor', true],
  ]);
  const note = cut(index, 'function noteReserveOrder(', '\n}\n');
  assert.match(note, /if \(!orderMayHaveLanded\(answer\)\) return;\n\s+const now = Date\.now\(\);\n\s+reserveOrders\.set\(sn, laterReserveOrder\(.*\);\n\s+try \{ atomicWriteFileSync\(RESERVE_ORDERS_PATH, JSON\.stringify\(Object\.fromEntries\(reserveOrders\)\)\); \}/);
  assert.match(index, /\nconst reserveOrders: Map<string, ReserveOrder> = \(\(\) => \{\n  try \{ return reserveOrdersFromFile\(JSON\.parse\(readFileSync\(RESERVE_ORDERS_PATH, 'utf8'\)\)\); \}/);
});

test('★★★ the dialog names what the server will send, asked for when the button is pressed, and the order carries it', () => {
  const index = read('../src/index.ts');
  assert.match(index.slice(index.indexOf("'/api/device/refresh-cloud-cooldown'")).slice(0, 700), /sends: refreshCloudReserve\(sn\),/);
  const button = read('../../web/src/components/RefreshCloudButton.tsx');
  assert.match(button, /if \('pct' in sends\) setAsked\(sends\.pct\);\n\s+else setLastResult\(\{ ok: false, \.\.\.sends \}\);/);
  assert.match(button, /its backup reserve again: \{asked\}%\./);
  assert.match(button, /refresh-cloud\/\$\{encodeURIComponent\(sn\)\}\?pct=\$\{asked\}/);
  assert.match(button, /If the reserve has been changed in the EcoFlow app since\s+the panel last reported, this sets it back\./);
  assert.doesNotMatch(button, /no-op|without changing any state|backupReserveSoc :/);
});
