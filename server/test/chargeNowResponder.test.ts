import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  decideChargeNowResponse, freshResponderState, resolveChargeNowMode,
  CHARGE_NOW_DAILY_CAP, FORCE_OFF_RETRY_AFTER_MS, FORCE_OFF_MAX_RETRIES,
  type ResponderInputs, type ResponderState,
} from '../src/chargeNowResponder.js';
import { FORCE_CHARGE_COOLDOWN_MS } from '../src/ecoflow/commands.js';

/* ═══════════════════════════════════════════════════════════════════════════
 * chargeNowResponder — bounded response to the 08-04 incident class (v1.84.0).
 * The verdict already carries the economics (on-peak, grid present, pool above
 * reserve, 10-min dwell); these tests pin the RESPONSE discipline: modes,
 * storm hold, episode latch, daily cap, and the readback loop.
 * ═════════════════════════════════════════════════════════════════════════ */

const T0 = 1_787_000_000_000;
const ON = [{ slot: 1, label: 'Core 3', on: true }, { slot: 2, label: 'Core 1', on: false }];

function inputs(over: Partial<ResponderInputs> = {}): ResponderInputs {
  return {
    mode: 'supervised', verdictActive: true, slots: ON, slotsReadAtMs: over.nowMs ?? T0, nightCharging: false,
    stormPrepActive: false, nowMs: T0, siteDay: '2026-08-17', ...over,
  };
}

test('mode resolution fails safe to advisory', () => {
  assert.equal(resolveChargeNowMode('supervised'), 'supervised');
  assert.equal(resolveChargeNowMode('off'), 'off');
  assert.equal(resolveChargeNowMode('advisory'), 'advisory');
  assert.equal(resolveChargeNowMode('Supervised'), 'advisory');
  assert.equal(resolveChargeNowMode(undefined), 'advisory');
});

test('THE 08-04 RESPONSE: supervised turns OFF exactly the ON channels, once per episode', () => {
  const s = freshResponderState();
  const a = decideChargeNowResponse(s, inputs());
  assert.deepEqual(a, { kind: 'turnOff', on: [{ slot: 1, label: 'Core 3' }] });
  // pendingVerify holds further evaluation; a second tick inside the grace is none
  assert.equal(decideChargeNowResponse(s, inputs({ nowMs: T0 + 60_000 })).kind, 'none');
});

test('★★ v1.231.0 the slots are not read for some minutes: nothing is decided on them, and the episode is not over: one advice, not two', () => {
  const s = freshResponderState();
  const on = (over: Partial<ResponderInputs>) => decideChargeNowResponse(s, inputs({ mode: 'advisory', ...over })).kind;
  assert.equal(on({ verdictActive: false, verdictUnread: true }), 'none');
  assert.equal(on({}), 'advise');
  assert.equal(on({ nowMs: T0 + 60_000, verdictActive: false, verdictUnread: true }), 'none');
  assert.equal(on({ nowMs: T0 + 120_000 }), 'none', '★★ it was advised a second time');
  assert.equal(on({ nowMs: T0 + 180_000, verdictActive: false }), 'none');
  assert.equal(on({ nowMs: T0 + 240_000 }), 'advise', 'control: read as over, the next one is another');
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('      verdictUnread: obs.verdict.unread != null,\n'), 'and the tick passes it on');
});

test('readback: device shows OFF → verified; still ON past grace → one retry → honest failure', () => {
  const s = freshResponderState();
  decideChargeNowResponse(s, inputs());
  // device flips OFF within the grace
  const off = [{ slot: 1, label: 'Core 3', on: false }, { slot: 2, label: 'Core 1', on: false }];
  assert.deepEqual(decideChargeNowResponse(s, inputs({ nowMs: T0 + 90_000, slots: off })),
    { kind: 'verified', slots: [1] });

  // fresh episode where the write never takes:
  const s2 = freshResponderState();
  decideChargeNowResponse(s2, inputs());
  const r = decideChargeNowResponse(s2, inputs({ nowMs: T0 + FORCE_OFF_RETRY_AFTER_MS }));
  assert.deepEqual(r, { kind: 'retryWrite', slots: [1] });
  assert.equal(FORCE_OFF_MAX_RETRIES, 1);
  const f = decideChargeNowResponse(s2, inputs({ nowMs: T0 + 2 * FORCE_OFF_RETRY_AFTER_MS }));
  assert.deepEqual(f, { kind: 'verifyFailed', slots: [1], retried: true });
});

test('★★ v1.225.0 the retry is sent when the write path takes it: a second OFF of a slot within its cooldown is refused, and after three minutes it was, every time', () => {
  assert.ok(FORCE_OFF_RETRY_AFTER_MS >= FORCE_CHARGE_COOLDOWN_MS + 60_000, 'with a minute to spare: the cooldown runs from the write, the wait from the decision');
});

test('★★★ v1.225.0 the OFF is judged by what the panel has sent since it, and by nothing older: what comes of it, minute by minute', () => {
  const slot = (n: number, on: boolean) => ({ slot: n, label: `Core ${n}`, on });
  /** One minute: what the slots on show say, how many minutes after the write their body came (negative: before it), and whether the draw goes on. */
  type Minute = { slots?: ResponderInputs['slots']; at: number | null; draw?: boolean; night?: boolean; storm?: boolean };
  const run = (from: ResponderInputs['slots'], minute: (m: number) => Minute, minutes = 20): string[] => {
    const s = freshResponderState();
    assert.equal(decideChargeNowResponse(s, inputs({ slots: from })).kind, 'turnOff');
    const out: string[] = [];
    for (let m = 1; m <= minutes && s.pendingVerify != null; m++) {
      const { slots = from, at, draw = true, night = false, storm = false } = minute(m);
      const a = decideChargeNowResponse(s, inputs({ slots, verdictActive: draw, nightCharging: night, stormPrepActive: storm, nowMs: T0 + m * 60_000, slotsReadAtMs: at == null ? null : T0 + at * 60_000 }));
      if (a.kind !== 'none') out.push(`${m} ${a.kind} ${'slots' in a ? a.slots : ''}${'retried' in a && a.retried ? ' retried' : ''}`);
    }
    return out;
  };
  const one = [slot(1, true), slot(2, false)], off = [slot(1, false), slot(2, false)], two = [slot(1, true), slot(2, true)];
  for (const [what, from, minute, says] of [
    ['control: it lands, and the panel says so a minute later', one, (m: number) => ({ slots: m < 2 ? one : off, at: m }), ['2 verified 1']],
    ['★ it lands, and the cloud serves nothing but bodies of before it: the newest of those stays on show, and the draw has stopped', one, () => ({ at: -0.5, draw: false }), ['12 unconfirmed 1']],
    ['★ the same for eight minutes, then a new one', one, (m: number) => (m <= 8 ? { at: -0.5, draw: false } : { slots: off, at: m, draw: false }), ['9 verified 1']],
    ['★ it is lost behind such bodies, and the draw goes on: one more', one, () => ({ at: -0.5 }), ['6 retryWrite 1', '12 unconfirmed 1 retried']],
    ['★ OFF in a body of BEFORE the write is none of it', one, () => ({ slots: off, at: -90, draw: false }), ['12 unconfirmed 1']],
    ['nor is one that nothing newer is known than', one, () => ({ slots: off, at: null, draw: false }), ['12 unconfirmed 1']],
    ['nor one that arrived with the write', one, () => ({ slots: off, at: 0, draw: false }), ['12 unconfirmed 1']],
    ['★ ON in a body a minute after the write, before the panel has had its three, and none after it', one, (m: number) => ({ at: Math.min(m, 1), draw: false }), ['12 unconfirmed 1']],
    ['ON three minutes after it', one, (m: number) => ({ at: Math.min(m, 3), draw: false }), ['12 verifyFailed 1']],
    ['★ ON at every minute, and the draw has stopped with the peak: no second write, someone may have switched it on again', one, (m: number) => ({ at: m, draw: false }), ['12 verifyFailed 1']],
    ['★ a body that says nothing of the slot has not said OFF', one, (m: number) => ({ slots: [slot(2, false)], at: m, draw: false }), ['12 unconfirmed 1']],
    ['★ two of them, one lands: the retry is of the other, and so is what is said', two, (m: number) => ({ slots: [slot(1, false), slot(2, true)], at: m }), ['6 retryWrite 2', '12 verifyFailed 2 retried']],
    ['and where nothing is read after the retry', two, (m: number) => ({ slots: [slot(1, false), slot(2, true)], at: Math.min(m, 5) }), ['6 retryWrite 2', '12 unconfirmed 2 retried']],
    ['★ one of two lands, and is switched ON again a minute later: that is someone\'s own, and the retry is of the other alone', two, (m: number) => ({ slots: m === 2 ? [slot(1, false), slot(2, true)] : two, at: m }), ['6 retryWrite 2', '12 verifyFailed 2 retried']],
    ['the same, and the other lands as well: both are confirmed, whatever the first reads by then', two, (m: number) => ({ slots: m === 2 ? [slot(1, false), slot(2, true)] : m < 5 ? two : [slot(1, true), slot(2, false)], at: m }), ['5 verified 1,2']],
    ['and the second try keeps what the first one had confirmed', two, (m: number) => ({ slots: m === 2 ? [slot(1, false), slot(2, true)] : m < 9 ? two : [slot(1, true), slot(2, false)], at: m }), ['6 retryWrite 2', '9 verified 1,2']],
    ['★ a storm advisory comes up before the retry is due: none, someone may be charging ahead of it', one, (m: number) => ({ at: m, storm: m >= 4 }), ['12 verifyFailed 1']],
    ['and it goes out when the advisory has gone and the draw has not', one, (m: number) => ({ at: m, storm: m >= 4 && m < 9 }), ['9 retryWrite 1', '15 verifyFailed 1 retried']],
    ['★ the night\'s own force charge has switched slots ON: no OFF of ours after that', one, (m: number) => ({ at: m, night: m >= 5 }), ['5 handedOver 1']],
  ] as Array<[string, ResponderInputs['slots'], (m: number) => Minute, string[]]>) assert.deepEqual(run(from, minute), says, what);
});

test('★★ v1.225.0 the tick hands on when the slots were read and whether the night charges, and counts the readback from the write itself', () => {
  const src = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const tick = src.slice(src.indexOf('async function runChargeNowTick('), src.indexOf('v1.83.0 — settings-drift watchdog tick'));
  assert.match(tick, /slotsReadAtMs: obs\.slotsReadAtMs,\n\s+nightCharging: forceChargeInFlight\(nightActuationMem\),/);
  assert.doesNotMatch(tick, /FORCE_CHARGE_OFF was (?:written|sent)|wrote FORCE_CHARGE_OFF/, 'a write can be refused, or not go out at all: "tried to" is what is known');
  assert.match(tick, /CHARGE_NOW_MODE === 'supervised' \? `: the add-on has tried to do so \$\{CHARGE_NOW_DAILY_CAP\} times today, and tries no more than that in a day\.`/,
    'and a house on "supervised" is not told to set it, nor that an order was carried out: a switch-off can have been refused both times');
  assert.match(tick, /source: \{ ua: 'charge-now-responder' \} \}\);[\s\S]{0,420}if \(chargeNowState\.pendingVerify\) chargeNowState\.pendingVerify\.writtenAtMs = Date\.now\(\);\n\s+return;/);
});

test('readback verifies even after the draw stops (the write is owed its outcome)', () => {
  const s = freshResponderState();
  decideChargeNowResponse(s, inputs());
  const off = [{ slot: 1, label: 'Core 3', on: false }];
  const a = decideChargeNowResponse(s, inputs({ verdictActive: false, slots: off, nowMs: T0 + 60_000 }));
  assert.equal(a.kind, 'verified');
});

test('STORM HOLD: an active storm-prep advisory stands the responder down, logged once', () => {
  const s = freshResponderState();
  assert.deepEqual(decideChargeNowResponse(s, inputs({ stormPrepActive: true })), { kind: 'stormHold' });
  assert.equal(decideChargeNowResponse(s, inputs({ stormPrepActive: true, nowMs: T0 + 60_000 })).kind, 'none');
  // storm clears while the episode continues → responds normally
  assert.equal(decideChargeNowResponse(s, inputs({ nowMs: T0 + 120_000 })).kind, 'turnOff');
});

test('episode latch: one response per continuous episode; a NEW episode responds again', () => {
  const s = freshResponderState();
  assert.equal(decideChargeNowResponse(s, inputs({ mode: 'advisory' })).kind, 'advise');
  assert.equal(decideChargeNowResponse(s, inputs({ mode: 'advisory', nowMs: T0 + 60_000 })).kind, 'none');
  // condition clears (force charge off), then a new episode starts
  decideChargeNowResponse(s, inputs({ mode: 'advisory', slots: [{ slot: 1, label: 'Core 3', on: false }], nowMs: T0 + 120_000 }));
  assert.equal(decideChargeNowResponse(s, inputs({ mode: 'advisory', nowMs: T0 + 180_000 })).kind, 'advise');
});

test('daily cap: past CHARGE_NOW_DAILY_CAP supervised responses, it names but does not write', () => {
  const s: ResponderState = { ...freshResponderState(), day: '2026-08-17', actionsToday: CHARGE_NOW_DAILY_CAP };
  const a = decideChargeNowResponse(s, inputs());
  assert.equal(a.kind, 'advise', 'the responder can never fight a determined operator');
  // and the day rolling over resets the budget
  const b = decideChargeNowResponse(
    { ...freshResponderState(), day: '2026-08-17', actionsToday: CHARGE_NOW_DAILY_CAP },
    inputs({ siteDay: '2026-08-18' }),
  );
  assert.equal(b.kind, 'turnOff');
});

test('mode off is inert; advisory never writes; unknown force-charge state never acts', () => {
  assert.equal(decideChargeNowResponse(freshResponderState(), inputs({ mode: 'off' })).kind, 'none');
  const s = freshResponderState();
  const a = decideChargeNowResponse(s, inputs({ mode: 'advisory' }));
  assert.equal(a.kind, 'advise');
  assert.equal(s.pendingVerify, null, 'advisory sets no write in flight');
  assert.equal(decideChargeNowResponse(freshResponderState(), inputs({ slots: null })).kind, 'none',
    'no reported state = no basis to act');
});
