import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { retrySlotDecision } from '../src/broadcast.js';

/**
 * v1.159.0 — the deferred-retry budget has to COUNT, or a failing announcement repeats forever.
 *
 * 2026-09-15: the panel's payload froze at 20:40, the critical went audible at 20:44, and
 * `music_assistant.play_announcement` then returned HTTP 500 ("Server got itself in trouble")
 * on every attempt. The log shows `deferred retry 1/3` at 20:47:12, 20:50:16 and 20:53:20 —
 * the SAME attempt number three times. The timer callback cleared `retryLevel` before
 * re-running the broadcast, and `scheduleBroadcastRetry` only sees a pending slot while
 * `retryLevel != null`, so every failure started a fresh budget: the retry never gave up and
 * re-announced roughly every 30 s plus call time. broadcast.ts's own single-flight comment
 * records that overlapping play_announcement calls are what wedges MA into those 500s, so the
 * loop can sustain the very failure it is retrying.
 */

const src = (f: string) =>
  readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/', f), 'utf8');

const MAX = 3;

test('★★★ a persistent failure exhausts the budget and gives up', () => {
  // The slot now survives the timer firing, so each failure sees the previous attempt.
  let pending: { level: 'red'; attempt: number } | null = null;
  const attempts: number[] = [];
  for (let i = 0; i < 5; i++) {
    const d = retrySlotDecision(pending, 'red', MAX);
    if (d.action === 'give-up') { attempts.push(-1); break; }
    assert.equal(d.action, 'arm');
    attempts.push(d.attempt);
    pending = { level: 'red', attempt: d.attempt };
  }
  assert.deepEqual(attempts, [1, 2, 3, -1], 'arms 1, 2, 3 then gives up — never 1, 1, 1, …');
});

test('THE DEFECT: a slot cleared at fire time re-arms at attempt 1 forever', () => {
  // What production did before v1.159.0: pending was always null at the next failure.
  const attempts: number[] = [];
  for (let i = 0; i < 5; i++) attempts.push(retrySlotDecision(null, 'red', MAX).attempt);
  assert.deepEqual(attempts, [1, 1, 1, 1, 1], 'the 20:47/20:50/20:53 "deferred retry 1/3" shape');
});

test('a more severe condition still gets a fresh budget', () => {
  const d = retrySlotDecision({ level: 'yellow', attempt: 2 }, 'red', MAX);
  assert.deepEqual([d.action, d.attempt], ['arm', 1], 'yellow churn must not spend the red budget');
});

test('a pending severe retry is not superseded by a milder deferral', () => {
  const d = retrySlotDecision({ level: 'red', attempt: 1 }, 'yellow', MAX);
  assert.equal(d.action, 'keep-pending');
  assert.equal(d.attempt, 1, 'and it keeps its place in the budget');
});

test('★★★ the timer keeps the slot, and a broadcast with no retry pending releases it', () => {
  const code = src('broadcast.ts').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

  // The fire path clears only the timer handle.
  const fire = code.indexOf('    retryTimer = setTimeout(() => {');
  assert.ok(fire > 0, 'the deferred-retry timer is located');
  const body = code.slice(fire, code.indexOf('}, delay);', fire));
  // The PROLOGUE — everything before the stopped-guard — must clear only the handle. The
  // disabled-cancel branch further down legitimately releases the slot, so scope the pin.
  const prologue = code.slice(fire, code.indexOf('if (stopped) return;', fire));
  assert.ok(prologue.includes('retryTimer = null;'), 'the handle is cleared');
  assert.ok(!prologue.includes('retryLevel = null;'),
    'the slot must survive the fire, or the budget restarts at 1 on every failure');
  assert.ok(body.includes("log('broadcast: deferred retry cancelled — broadcasts disabled');"),
    'an operator who disabled broadcasts still cancels the armed retry');
  const cancel = body.indexOf('deferred retry cancelled');
  assert.ok(body.slice(cancel, cancel + 200).includes('retryLevel = null;'),
    'and that cancel path DOES release the slot');

  // The slot is released exactly when nothing is armed.
  assert.ok(code.includes('  const releaseRetrySlotIfIdle = () => {\n    if (retryTimer == null) { retryAttempt = 0; retryLevel = null; }\n  };'),
    'release is guarded on there being no armed timer');
  const completion = code.indexOf("    lastOutcome = errors.length === 0 ? 'success' : 'partial';");
  assert.ok(completion > 0);
  const tail = code.slice(completion, completion + 400);
  assert.ok(tail.includes('releaseRetrySlotIfIdle();'), 'every completed broadcast releases an idle slot');
  assert.ok(tail.indexOf('releaseRetrySlotIfIdle();') < tail.indexOf('persistStatus();'),
    'released before the status is persisted');
});

/**
 * v1.160.0 — v1.159.0 released the slot only at the completion tail, and the broadcast
 * routine returns early in six places before it can arm anything (not supervised, no MA
 * targets, the two storm gates, the two render failures). A fired retry absorbed by the
 * same-level storm gate — the likely case, since a retry replays the same rung ~30 s
 * later — therefore left the slot HELD WITH NO TIMER. The tests below pin the consequence
 * of such a phantom slot and the structure that now prevents one.
 */

test('★★★ a phantom slot (level held, no timer) blocks every later retry', () => {
  // What a leaked slot looks like to scheduleBroadcastRetry: retryLevel set, retryTimer null.
  const phantom = { level: 'red' as const, attempt: 3 };

  const milder = retrySlotDecision(phantom, 'yellow', MAX);
  assert.equal(milder.action, 'keep-pending',
    'every later milder deferral defers to a retry that does not exist — nothing is retried again');

  const same = retrySlotDecision(phantom, 'red', MAX);
  assert.equal(same.action, 'give-up',
    'and the next same-level failure "gives up after 3" having made zero attempts');
});

test('★★★ every exit of the broadcast routine releases an idle retry slot', () => {
  const code = src('broadcast.ts').split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

  // The gated routine is the ATTEMPT; the exported name is a wrapper around it.
  const attempt = code.indexOf('  const runBroadcastAttempt = async (');
  assert.ok(attempt > 0, 'the broadcast attempt is located');
  assert.equal(code.split('runBroadcastAttempt(').length - 1, 1,
    'the attempt is reachable only through the wrapper below');

  // The live scenario: a fired retry meets the same-level storm gate and returns
  // BEFORE any scheduleBroadcastRetry call could re-arm the slot.
  const stormExit = code.indexOf("return { ok: false, errors: ['suppressed: same-or-lower level within gap'] };", attempt);
  assert.ok(stormExit > attempt, 'the same-level storm gate still returns early');
  // v1.213.0 — the attempt arms its deferred retries through one closure (deferRetry), DEFINED at its head and
  // CALLED only further down: the property is that no call — of either — comes ahead of the storm exit.
  const defer = code.indexOf('    const deferRetry = (reason: string): void => {\n      if (ownRetry) scheduleBroadcastRetry(', attempt);
  assert.ok(defer > attempt && defer < stormExit, 'the deferred retry is a closure at the head of the attempt');
  const afterDefer = code.indexOf('\n', code.indexOf('if (ownRetry) scheduleBroadcastRetry(', defer));
  const directArm = code.indexOf('scheduleBroadcastRetry(', afterDefer); // none at all, today: every arm is a deferRetry call
  assert.ok(stormExit < code.indexOf('deferRetry(', attempt) && (directArm < 0 || stormExit < directArm),
    'and it exits before anything can arm a retry — so only a finally can release the slot');

  // v1.187.4 — the try also holds the deferred retry's run-time staleness drop (an early return
  // before the attempt): it leaves through the same finally.
  assert.ok(code.includes(
    '    try {\n'
    + '      const stale = staleReason?.() ?? null;\n'
    + '      if (stale != null) {\n'),
    'the stale-retry drop is inside the try');
  assert.ok(code.includes(
    "        return { ok: false, errors: [`dropped: stale retry (${stale})`] };\n"
    + '      }\n'
    + "      const retried = retryOf != null && kind === 'condition';\n"),
    'the stale-retry drop is followed, inside the same try, by the run-time words');
  // v1.187.11 — the run-time words' own drop (a condition retry the tick would not voice now) and the
  // attempt leave through the same finally.
  assert.ok(code.includes(
    "        return { ok: false, errors: [`dropped: ${w.drop}`] };\n"
    + '      }\n'
    + '      attemptNamed = w.named;\n'
    + '      const result = await runBroadcastAttempt(level, w.rung, w.message, w.messageEs, bypassStormGate, w.skipSip);\n'
    + '      if (retried) afterConditionRetry(level, w.rung, w.named, w.warnFps, w.observed, result);\n'
    + '      return result;\n'
    + '    } finally {\n'
    + '      releaseRetrySlotIfIdle();\n'
    + '    }\n'
    + '  };'),
    'the wrapper releases an idle slot on EVERY exit, including a throw and a dropped retry — not only at the tail');

  // Releasing on the way IN would wipe the budget of the retry that is re-running,
  // which is the v1.159.0 defect restored.
  const wrapper = code.indexOf('  const runBroadcastInner = async (');
  assert.ok(wrapper > attempt);
  const prologue = code.slice(wrapper, code.indexOf('    try {', wrapper));
  assert.ok(!prologue.includes('releaseRetrySlotIfIdle();'),
    'the slot must not be released before the attempt runs — a fired retry would lose its budget');
});
