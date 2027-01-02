import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  decideBlindRemediation, blindRemediationStep, setBlindRemediationHooks, resetBlindRemediation,
  freshBlindRemediationState, BLIND_REMEDIATION_VERIFY_MS, BLIND_RETRIES_MAX, blindRestoredLine, type BlindRemediationState,
} from '../src/blindRemediation.js';
import {
  canRemediateNow, canRetryWhileBlind, evaluateSelfHeal, loadSelfHealState, recordBlindRetry, recordRemediationHeal, saveSelfHealState,
  BLIND_REMEDIATION_MIN_GAP_MS, CLOUD_ANSWERS_MS, DEFAULT_SELF_HEAL_CONFIG, HEAL_BUDGET_WINDOW_MS, type SelfHealState,
} from '../src/sessionSelfHeal.js';
import { silentCriticalEdges } from '../src/alertMonitor.js';
import { TELEMETRY_BLIND_ALERT_ID } from '../src/telemetryBlind.js';
import { allClearSpeechBlocked } from '../src/broadcast.js';

/**
 * v1.166.0 — REMEDIATE FIRST, ALARM ONLY IF IT FAILS (policy set 2026-09-17).
 *
 * 2026-09-17, on-peak: the EcoFlow cloud replayed a stale SHP2 shadow at 16:27:48, the
 * telemetry-blind CRITICAL spoke at 16:32, and the MQTT rebuild that fixed it in two
 * minutes did not start until 16:47:48 — the healer's 20-minute dwell. Policy:
 * the alarm sounds only once an IMMEDIATE remediation has been tried and has failed.
 */

const M = 60_000, H = 60 * M;
const T0 = Date.UTC(2026, 8, 17, 23, 27, 48); // 16:27:48 MST

const step = (s: BlindRemediationState, t: number, blindActive: boolean, healAvailable = true) =>
  decideBlindRemediation(s, t, { blindActive, healAvailable });

const heals = (...ago: number[]): SelfHealState =>
  ({ starvedSinceMs: null, lastHealMs: ago.length ? T0 - Math.min(...ago) : null, healTimesMs: ago.map((a) => T0 - a) } as SelfHealState);

/* ══ the decision ═════════════════════════════════════════════════════════ */

test('★★★ the 2026-09-17 incident, replayed: remediated at once, held, cleared — never sounded', () => {
  let s = freshBlindRemediationState();
  const first = step(s, T0, true);
  assert.equal(first.triggerHeal, true, 'the MQTT rebuild fires IMMEDIATELY — not after a 20-minute dwell');
  assert.equal(first.hold, true, 'and the alarm is held while it works');
  s = first.next;
  // The live rebuild restored a moving payload within ~2 min.
  for (let t = T0 + M; t < T0 + 2 * M; t += M) {
    const d = step(s, t, true);
    assert.equal(d.hold, true, 'held throughout the verify window');
    assert.equal(d.triggerHeal, false, 'one remediation per episode — never re-fired');
    s = d.next;
  }
  const back = step(s, T0 + 2 * M, false);
  assert.equal(back.phase, 'idle');
  assert.equal(back.hold, false);
});

test('★★★ remediation that FAILS releases the alarm at the deadline — the hold cannot be extended', () => {
  let s = step(freshBlindRemediationState(), T0, true).next;
  assert.equal(step(s, T0 + BLIND_REMEDIATION_VERIFY_MS - 1, true).hold, true);
  const due = step(s, T0 + BLIND_REMEDIATION_VERIFY_MS, true);
  assert.equal(due.hold, false, 'still blind at the deadline: the remediation failed — ALARM');
  assert.equal(due.phase, 'failed');
  s = due.next;
  const later = step(s, T0 + 60 * M, true);
  assert.equal(later.hold, false, 'a persisting episode is never re-held');
  assert.equal(later.triggerHeal, false, 'and never re-remediated inside the same episode');
});

test('★★★ no remediation available ⇒ alarm IMMEDIATELY — there is nothing to wait for', () => {
  const d = step(freshBlindRemediationState(), T0, true, false);
  assert.equal(d.hold, false, 'heal budget spent, or the last heal did not hold: sound now, as before');
  assert.equal(d.triggerHeal, false);
  assert.equal(d.phase, 'unavailable');
  assert.equal(step(d.next, T0 + M, true, true).hold, false,
    'budget freeing up mid-episode does not start a late hold on an alarm already sounding');
});

test('a cleared episode resets, so the NEXT one gets its own remediation', () => {
  let s = step(freshBlindRemediationState(), T0, true).next;
  s = step(s, T0 + 2 * M, false).next;
  const again = step(s, T0 + 30 * M, true);
  assert.equal(again.triggerHeal, true);
  assert.equal(again.hold, true);
});

test('★★★ v1.230.1 THE CASE: blind nine minutes after a rebuild, so none is made for it: the next one is made as soon as the gap is over, not after an hour', () => {
  for (const [lastHeal, expected, why] of [
    [9, [6, 21, 36], 'the last one of either healer counts'],
    [null, [0, 15, 30, 45], 'after one of its own, which the alarm was held for'],
  ] as const) {
    const budget = { starvedSinceMs: null, lastHealMs: lastHeal == null ? null : T0 - lastHeal * M, healTimesMs: lastHeal == null ? [] : [T0 - lastHeal * M] } as SelfHealState;
    let s = freshBlindRemediationState();
    const made: number[] = [];
    for (let t = T0; t <= T0 + 3 * 60 * M; t += M / 3) {
      const d = decideBlindRemediation(s, t, { blindActive: true, healAvailable: canRemediateNow(budget, t), retryAvailable: canRetryWhileBlind(budget, t, t - M) });
      assert.equal(d.hold, lastHeal == null && t < T0 + BLIND_REMEDIATION_VERIFY_MS, 'a further rebuild holds nothing: the alarm stands');
      if (d.triggerHeal) { if (d.hold) recordRemediationHeal(budget, t); else recordBlindRetry(budget, t); made.push((t - T0) / M); }
      s = d.next;
    }
    assert.deepEqual(made, expected, why);
  }
});

test('★★ v1.230.1 a further rebuild: three in 24 hours beside the budget, a quarter of an hour after the last one of any kind, and only while the cloud answers', () => {
  let s = step(freshBlindRemediationState(), T0, true, false).next;
  const made = [1, 2, 3, 4, 5].map((n) => { const d = decideBlindRemediation(s, T0 + n * M, { blindActive: true, healAvailable: true, retryAvailable: true }); s = d.next; return d.triggerHeal; });
  assert.deepEqual(made, [true, true, true, false, false], 'and no more in one episode, whatever the hook answers');
  assert.equal(BLIND_RETRIES_MAX, 3);
  assert.equal(decideBlindRemediation(decideBlindRemediation(s, T0 + 9 * M, { blindActive: false, healAvailable: true }).next, T0 + 10 * M, { blindActive: true, healAvailable: true }).hold, true,
    'the next episode is remediated first again');

  const GAP = BLIND_REMEDIATION_MIN_GAP_MS;
  const after = (retries: number[], ...ago: number[]): SelfHealState => ({ ...heals(...ago), retryTimesMs: retries.map((a) => T0 - a) });
  const may = (b: SelfHealState, answeredAt = T0): boolean => canRetryWhileBlind(b, T0, answeredAt);
  assert.deepEqual([may(heals()), may(heals(GAP)), may(heals(GAP - 1))], [true, true, false]);
  assert.deepEqual([may(after([GAP], 3 * H)), may(after([GAP - 1], 3 * H))], [true, false], 'the gap counts from a further one too');
  assert.deepEqual([may(after([H, 2 * H])), may(after([H, 2 * H, 3 * H])), may(after([H, 2 * H, HEAL_BUDGET_WINDOW_MS]))], [true, false, true], 'three in 24 hours');
  assert.equal(may(heals(H, 2 * H, 3 * H, 4 * H, 5 * H, 6 * H)), true, 'the six of the day are spent: these are beside them');
  assert.deepEqual([may(heals(), T0 - CLOUD_ANSWERS_MS + 1), may(heals(), T0 - CLOUD_ANSWERS_MS), may(heals(), 0)], [true, false, false],
    'no answer from the cloud, or none since the start: a new session finds nothing at the other end');
});

test('★★★ v1.230.1 a further rebuild takes nothing from the others: not the budget, the cooldown nor the dwell; and an episode a quarter of an hour after it has its first answer', () => {
  const b: SelfHealState = { ...heals(2 * H, 5 * H), starvedSinceMs: T0 - 7 * M };
  const { starvedSinceMs, lastHealMs, healTimesMs } = structuredClone(b);
  assert.deepEqual([recordBlindRetry(b, T0), recordBlindRetry(b, T0 + 15 * M), recordBlindRetry(b, T0 + HEAL_BUDGET_WINDOW_MS + M)], [1, 2, 2], 'which one it is of the last 24 hours');
  assert.deepEqual([b.starvedSinceMs, b.lastHealMs, b.healTimesMs], [starvedSinceMs, lastHealMs, healTimesMs]);
  const justNow: SelfHealState = { ...heals(), retryTimesMs: [T0] };
  assert.deepEqual([canRemediateNow(justNow, T0 + BLIND_REMEDIATION_MIN_GAP_MS - 1), canRemediateNow(justNow, T0 + BLIND_REMEDIATION_MIN_GAP_MS)], [false, true]);
});

test('★★★ v1.230.1 THE FINDING: a further rebuild that brings the readings back for some minutes only: the alarm is there again at once, and none of the six of the day goes for it', () => {
  const b = heals(), made: string[] = [], held: number[] = [];
  let s = freshBlindRemediationState();
  for (let n = 0; n < 40 * 3; n++) {
    const t = T0 + n * 20_000, min = n / 3, blind = min < 16 || min >= 23;
    const d = decideBlindRemediation(s, t, { blindActive: blind, healAvailable: canRemediateNow(b, t), retryAvailable: canRetryWhileBlind(b, t, t) });
    s = d.next;
    if (d.triggerHeal) { if (d.hold) recordRemediationHeal(b, t); else recordBlindRetry(b, t); made.push(`${min} ${d.hold ? 'held' : 'further'}`); }
    if (d.hold) held.push(min);
  }
  assert.deepEqual(made, ['0 held', '15 further', '30 further']);
  assert.ok(Math.max(...held) < BLIND_REMEDIATION_VERIFY_MS / M, `held for the first answer alone: ${held.at(-1)}`);
  assert.equal(b.healTimesMs.length, 1);
});

/** One stall of the panel's data for 12 hours that no rebuild ends: its message rate is down two minutes after the last reading, the house blind ten
 *  minutes after it (minute 0). Both healers look as index.ts has them look. The minutes at which a rebuild is made. */
function stall(further: boolean, lastHealAgo?: number): number[] {
  const b = heals(...(lastHealAgo == null ? [] : [lastHealAgo * M]));
  let s = freshBlindRemediationState();
  const made: number[] = [];
  for (let n = -24; n < 12 * 60 * 3; n++) {
    const t = T0 + n * 20_000;
    const d = decideBlindRemediation(s, t, { blindActive: n >= 0, healAvailable: canRemediateNow(b, t), retryAvailable: further && canRetryWhileBlind(b, t, t) });
    s = d.next;
    if (d.triggerHeal) { if (d.hold) recordRemediationHeal(b, t); else recordBlindRetry(b, t); made.push(n / 3); }
    if (n % 3 === 0 && evaluateSelfHeal(t, 1, b, { minStarvedDevices: 2, starvedForMs: 20 * M, cooldownMs: 60 * M, maxPerDay: 6 }, { alarmCriticalStarved: true, accountDevices: 5 }).heal) made.push(n / 3);
  }
  return made;
}

test('★★★ v1.230.1 THE FINDING: through a long stall every rebuild of before is still made, at the same minute, and three more; none is missing at its end', () => {
  assert.deepEqual(stall(false), [0, 60, 120, 180, 240, 300], 'the release before');
  assert.deepEqual(stall(true), [0, 15, 30, 45, 60, 120, 180, 240, 300]);
  for (const ago of [1, 3, 9, 14, 16, 31, 44, 59]) {
    const was = stall(false, ago), is = stall(true, ago);
    assert.deepEqual(was.filter((m) => !is.includes(m)), [], `the last rebuild ${ago} min before the house was blind`);
    assert.equal(is.length, was.length + BLIND_RETRIES_MAX);
  }
});

test('★★ v1.230.1 the further rebuilds are on file with the budget: a restart gives no new ones; a file without them, or with something else there, holds none', () => {
  const dir = mkdtempSync(join(tmpdir(), 'further-'));
  process.env.SELF_HEAL_STATE_PATH = join(dir, 'budget.json');
  try {
    const b = heals(3 * H);
    for (const ago of [H, 30 * M, 10 * M]) recordBlindRetry(b, T0 - ago);
    saveSelfHealState(b);
    const back = loadSelfHealState(T0);
    assert.deepEqual([back.retryTimesMs, back.healTimesMs, back.lastHealMs], [[T0 - H, T0 - 30 * M, T0 - 10 * M], b.healTimesMs, b.lastHealMs]);
    assert.equal(canRetryWhileBlind(back, T0 + H, T0 + H), false);
    for (const [text, held] of [['{"healTimesMs":[],"lastHealMs":null}', undefined], ['{"healTimesMs":[],"lastHealMs":null,"retryTimesMs":"3"}', undefined], [`{"healTimesMs":[],"retryTimesMs":[null,"x",${T0 - H}]}`, [T0 - H]]] as const) {
      writeFileSync(process.env.SELF_HEAL_STATE_PATH, text);
      const read = loadSelfHealState(T0);
      assert.deepEqual(read.retryTimesMs, held, text);
      assert.equal(canRetryWhileBlind(read, T0, T0), true);
    }
  } finally {
    delete process.env.SELF_HEAL_STATE_PATH;
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ══ the integration step ═════════════════════════════════════════════════ */

test('★★ v1.230.1 a further rebuild is made and logged while the alarm stands; one that cannot start holds nothing and is not tried at every look', () => {
  const logs: string[] = [], reasons: Array<[string, boolean]> = [];
  let retry = false, broken = false;
  resetBlindRemediation();
  setBlindRemediationHooks({ canHeal: () => false, canRetry: () => retry, heal: (r, further) => { reasons.push([r, further]); if (broken) throw new Error('mqtt stop threw'); } });
  const look = (min: number, blind = true) => blindRemediationStep(T0 + min * M, blind, (m) => logs.push(m));
  assert.deepEqual(look(0), { hold: false, phase: 'unavailable' });
  retry = true;
  assert.deepEqual(look(6), { hold: false, phase: 'unavailable' });
  retry = false;
  look(7);
  assert.deepEqual(reasons, [['telemetry still blind — trying again beside the alarm', true]]);
  look(8, false);
  assert.equal(logs.at(-1), 'telemetry-blind: the blind condition cleared 120 s after a further MQTT rebuild; the timing suggests the rebuild, it does not prove it');
  // Hours after the last one it was something else: an hourly rebuild, or nothing of ours.
  look(20); retry = true; look(21); retry = false;
  const lines = logs.length;
  look(21 + BLIND_REMEDIATION_VERIFY_MS / M + 1, false);
  assert.equal(logs.length, lines, 'not credited to a rebuild that did not bring the readings in its five minutes');

  look(60);
  retry = true; broken = true;
  for (let n = 0; n < 6; n++) assert.equal(look(61 + n).hold, false);
  assert.equal(reasons.length, 2 + BLIND_RETRIES_MAX, 'counted, though it did not start');
  assert.equal(logs.filter((l) => l === 'telemetry-blind: the further rebuild failed to start (mqtt stop threw)').length, BLIND_RETRIES_MAX);
  setBlindRemediationHooks({ canHeal: () => false, canRetry: () => { throw new Error('boom'); }, heal: () => assert.fail('not asked for') });
  resetBlindRemediation();
  look(200); look(220);
  setBlindRemediationHooks(null);
  resetBlindRemediation();
});

test('★★ fail toward SOUNDING: no hooks, or a remedy that cannot start, never holds', () => {
  const logs: string[] = [];
  resetBlindRemediation();
  setBlindRemediationHooks(null);
  assert.equal(blindRemediationStep(T0, true, (m) => logs.push(m)).hold, false, 'no remediation registered');

  resetBlindRemediation();
  setBlindRemediationHooks({ canHeal: () => true, heal: () => { throw new Error('mqtt stop threw'); } });
  const r = blindRemediationStep(T0, true, (m) => logs.push(m));
  assert.equal(r.hold, false, 'the remedy could not even start — sound now');
  assert.ok(logs.some((l) => l.includes('remediation failed to start')));

  resetBlindRemediation();
  setBlindRemediationHooks({ canHeal: () => { throw new Error('boom'); }, heal: () => {} });
  assert.equal(blindRemediationStep(T0, true, () => {}).hold, false, 'an unanswerable canHeal is "unavailable"');
  setBlindRemediationHooks(null);
  resetBlindRemediation();
});

test('★★ every phase is logged — "held" and "never sounded" must be visible, not silent', () => {
  const logs: string[] = [];
  let heals = 0;
  resetBlindRemediation();
  setBlindRemediationHooks({ canHeal: () => true, heal: () => { heals++; } });
  assert.equal(blindRemediationStep(T0, true, (m) => logs.push(m)).hold, true);
  assert.equal(heals, 1);
  blindRemediationStep(T0 + M, true, (m) => logs.push(m));
  blindRemediationStep(T0 + 2 * M, false, (m) => logs.push(m));
  assert.ok(logs.some((l) => l.includes('remediating FIRST')));
  // v1.187.10 — the elapsed time since the rebuild, and no claimed cause (blindRestoredLine).
  assert.ok(logs.includes('telemetry-blind: the blind condition cleared 120 s after the MQTT rebuild (inside the 5-min hold) — the alarm never sounded; the timing suggests the rebuild, it does not prove it'), logs.join('\n'));
  assert.ok(!logs.some((l) => l.includes('RESTORED by the remediation')), 'cause is not claimed from timing alone');
  assert.equal(logs.length, 2, 'one line per phase change, not per tick');

  logs.length = 0;
  blindRemediationStep(T0 + 10 * M, true, (m) => logs.push(m));
  blindRemediationStep(T0 + 10 * M + BLIND_REMEDIATION_VERIFY_MS, true, (m) => logs.push(m));
  assert.ok(logs.some((l) => l.includes('did NOT restore telemetry') && l.includes('releasing the alarm')));
  setBlindRemediationHooks(null);
  resetBlindRemediation();
});

/* ══ the shared heal budget ═══════════════════════════════════════════════ */

test('★★ remediation shares the rolling-24h budget and needs its 15-minute gap', () => {
  assert.equal(canRemediateNow(heals(), T0), true);
  assert.equal(canRemediateNow(heals(BLIND_REMEDIATION_MIN_GAP_MS - 1), T0), false,
    'a heal under 15 min ago means the last remedy did not hold — that is a failure: alarm now');
  assert.equal(canRemediateNow(heals(BLIND_REMEDIATION_MIN_GAP_MS), T0), true);
  const six = heals(1 * 60 * M, 2 * 60 * M, 3 * 60 * M, 4 * 60 * M, 5 * 60 * M, 6 * 60 * M);
  assert.equal(canRemediateNow(six, T0), false, 'the shared cap: the two healers together never exceed six a day');
  const aged = heals(HEAL_BUDGET_WINDOW_MS + 1, 2 * 60 * M, 3 * 60 * M, 4 * 60 * M, 5 * 60 * M, 6 * 60 * M);
  assert.equal(canRemediateNow(aged, T0), true, 'only heals inside the rolling 24 h count');
});

test('a remediation is booked exactly like a self-heal (budget, cooldown, onset reset)', () => {
  const s = { starvedSinceMs: T0 - 5 * M, lastHealMs: null, healTimesMs: [] } as SelfHealState;
  recordRemediationHeal(s, T0);
  assert.equal(s.lastHealMs, T0);
  assert.deepEqual(s.healTimesMs, [T0]);
  assert.equal(s.starvedSinceMs, null);
});

/* ══ integration pins (index.ts has no seam a unit test can drive) ════════ */

const WHOLE = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/index.ts'), 'utf8');
const INDEX = WHOLE
  .split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
/** A piece of index.ts, from `from` (found once) up to and including `to`. */
const piece = (from: string, to: string): string => {
  const a = WHOLE.indexOf(from);
  assert.ok(a >= 0 && WHOLE.indexOf(from, a + 1) < 0, `one: ${from}`);
  const z = WHOLE.indexOf(to, a);
  assert.ok(z > a, to);
  return WHOLE.slice(a, z + to.length);
};
/** Run pieces of index.ts with everything they call given in `env`, and give back what `result` names. */
const runIn = (code: string, result: string, env: object): any => {
  const js = ts.transpileModule(`function __run() {\n${code}\nreturn ${result};\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\nreturn __run(); }`) as (e: object) => any)(env);
};

test('★★★ v1.230.1 index.ts: a further rebuild is booked among its own and any other in the budget, each on file before the session is rebuilt', () => {
  const said: string[] = [], order: string[] = [];
  const b = heals(2 * H);
  const hooks = runIn(`const hooks = ${piece('setBlindRemediationHooks({', '\n});').slice('setBlindRemediationHooks('.length, -2)};`, 'hooks', {
    canRemediateNow, canRetryWhileBlind, recordBlindRetry, recordRemediationHeal, BLIND_RETRIES_MAX, DEFAULT_SELF_HEAL_CONFIG, HEAL_BUDGET_WINDOW_MS,
    selfHealState: b, store: { lastDeviceListSuccessAt: T0 - M }, Date: { now: () => T0 }, app: { log: { warn: (m: string) => said.push(m) } },
    saveSelfHealState: (s: SelfHealState) => order.push(`saved ${s.healTimesMs.length} + ${s.retryTimesMs?.length ?? 0}`), rebuildMqttSession: () => order.push('rebuilt'),
  });
  assert.deepEqual([hooks.canHeal(), hooks.canRetry()], [true, true]);
  hooks.heal('blind', true);
  assert.deepEqual([b.lastHealMs, hooks.canRetry(), hooks.canHeal()], [T0 - 2 * H, false, false], 'a quarter of an hour without another one of either kind');
  hooks.heal('blind', false);
  assert.deepEqual(order, ['saved 1 + 1', 'rebuilt', 'saved 2 + 1', 'rebuilt']);
  assert.deepEqual(said, [
    `self-heal: blind — rebuilding the EcoFlow MQTT session now (further rebuild 1/3 in the rolling 24h, beside the budget)`,
    `self-heal: blind — rebuilding the EcoFlow MQTT session now (heal 2/${DEFAULT_SELF_HEAL_CONFIG.maxPerDay} in the rolling 24h)`,
  ]);
});

test('★★★ v1.230.1 index.ts: two rebuilds close together leave ONE session, whichever is answered first, and the earlier one is not tried any more', async () => {
  const code = `${piece('let stopMqtt: (() => void) | null = null;', '\n};\n')}\n${piece('function rebuildMqttSession(): void {', '\n}\n')}`;
  const quiet = { info: () => {}, warn: () => {}, error: () => {} };
  const settle = () => new Promise((r) => setImmediate(r));
  for (const last of [1, 2]) {
    const live = new Set<number>(), asked: Array<{ answer: () => void; fail: () => void }> = [], timers: Array<() => void> = [];
    const { start, rebuild } = runIn(code, '{ start: startMqttWithRetry, rebuild: rebuildMqttSession }', {
      store: {}, app: { log: quiet }, process: { env: {} }, classifyMqttStartFailure: () => 'warn',
      setTimeout: (f: () => void) => { timers.push(f); return { unref: () => {} }; },
      startMqtt: () => new Promise((ok, no) => {
        const n = asked.length;
        asked.push({ answer: () => { live.add(n); ok({ stop: () => live.delete(n) }); }, fail: () => no(new Error('ENOTFOUND')) });
      }),
    });
    void start(); asked[0]!.answer(); await settle();
    assert.deepEqual([...live], [0]);
    rebuild(); rebuild(); // the second while the first still waits for its certificate
    assert.deepEqual([asked.length, live.size], [3, 0]);
    for (const n of last === 1 ? [2, 1] : [1, 2]) { asked[n]!.answer(); await settle(); }
    assert.deepEqual([...live], [2], 'two under one client id throw each other out, in turn');
    // One that failed waits for its next attempt; a rebuild takes its place.
    rebuild(); asked[3]!.fail(); await settle();
    assert.equal(timers.length, 1);
    rebuild();
    timers[0]!(); await settle();
    assert.equal(asked.length, 5);
    asked[4]!.answer(); await settle();
    assert.deepEqual([...live], [4]);
    // … and one alone goes on trying.
    rebuild(); asked[5]!.fail(); await settle(); timers[1]!(); asked[6]!.answer(); await settle();
    assert.deepEqual([...live], [6]);
  }
});

test('★★★ the remediation is registered, books the SHARED budget, and persists it BEFORE rebuilding', () => {
  const reg = INDEX.indexOf('setBlindRemediationHooks({');
  assert.ok(reg > 0, 'the hooks are registered');
  const body = INDEX.slice(reg, INDEX.indexOf('});', reg));
  assert.ok(body.includes('canHeal: () => canRemediateNow(selfHealState, Date.now())'));
  assert.ok(body.includes('canRetry: () => canRetryWhileBlind(selfHealState, Date.now(), store.lastDeviceListSuccessAt),'), 'v1.230.1 — and the further ones');
  const book = body.indexOf('recordRemediationHeal(selfHealState, now);');
  const save = body.indexOf('saveSelfHealState(selfHealState);');
  const rebuild = body.indexOf('rebuildMqttSession();');
  assert.ok(book > 0 && save > book && rebuild > save,
    'book, persist, THEN rebuild — a crash mid-rebuild must not hand back a free heal');
});

test('★★ ONE rebuild implementation — the rate-floor healer uses it too', () => {
  const fn = INDEX.indexOf('function rebuildMqttSession(): void {');
  assert.ok(fn > 0);
  assert.equal(INDEX.split('void startMqttWithRetry();').length - 1, 1,
    'the stop/start pair exists once — inside rebuildMqttSession');
  const heal = INDEX.indexOf('if (healVerdict.heal) {');
  assert.ok(INDEX.slice(heal, INDEX.indexOf('}', INDEX.indexOf('rebuildMqttSession();', heal))).includes('rebuildMqttSession();'));
});

/* ══ "chose not to" vs "broke" — silent criticals by policy ═══════════════ */

test('★★ a critical held silent BY POLICY is announced once per episode', () => {
  const logged = new Set<string>();
  const spare = { id: 'dpu-err-X', severity: 'critical', annunciate: false as const, title: 'Core 4 error' };
  const warn = { id: 'w', severity: 'warning', annunciate: false as const, title: 'w' };
  const loud = { id: 'c', severity: 'critical', title: 'c' };
  const blind = { id: TELEMETRY_BLIND_ALERT_ID, severity: 'critical', annunciate: false as const, title: 'b' };
  assert.deepEqual(silentCriticalEdges(logged, [spare, warn, loud, blind]).map((a) => a.id), ['dpu-err-X'],
    'criticals only; the blind hold logs its own phases');
  assert.deepEqual(silentCriticalEdges(logged, [spare]), [], 'once per episode, not per tick');
  assert.deepEqual(silentCriticalEdges(logged, []), [], 'it clears…');
  assert.deepEqual(silentCriticalEdges(logged, [spare]).map((a) => a.id), ['dpu-err-X'], '…and a return is announced again');
});

/* ══ pre-merge review fixes ═══════════════════════════════════════════════ */

test('★★★ "All clear" is NEVER spoken while the blind alert is held — held is not cleared', () => {
  // Review finding: the hold sets annunciate=false, and the v1.17.0 all-clear speech gate
  // skipped annunciate=false criticals — so a warning clearing during the hold could say
  // "All clear. All stations report normal." while the system was blind.
  const held = { id: TELEMETRY_BLIND_ALERT_ID, severity: 'critical' as const, annunciate: false as const };
  assert.equal(allClearSpeechBlocked([held]), true, 'the held blind alert blocks the all-clear');
  const loud = { id: 'soc-low-x', severity: 'critical' as const };
  assert.equal(allClearSpeechBlocked([loud]), true, 'an ordinary critical still blocks it (v1.17.0)');
  const spare = { id: 'dpu-err-spare', severity: 'critical' as const, annunciate: false as const };
  assert.equal(allClearSpeechBlocked([spare]), false, 'a critical muted by POLICY still does not — unchanged');
  assert.equal(allClearSpeechBlocked([{ id: 'w', severity: 'warning' as const }]), false);
  assert.equal(allClearSpeechBlocked([]), false);
});

test('★★ the all-clear gate is the extracted predicate, in the speech path', () => {
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/broadcast.ts'), 'utf8');
  assert.ok(src.includes("if (level === 'green' && allClearSpeechBlocked(alerts)) {"));
});

test('★★ the hold deadline and the minimum gap are PINNED — "at most 5 minutes" is a promise', () => {
  // Review finding: nothing pinned these; VERIFY at 50 min or GAP at 0 passed the suite.
  assert.equal(BLIND_REMEDIATION_VERIFY_MS, 5 * 60_000, 'the documented bound: the alarm is held at most 5 min');
  assert.equal(BLIND_REMEDIATION_MIN_GAP_MS, 15 * 60_000);
  const s = decideBlindRemediation(freshBlindRemediationState(), T0, { blindActive: true, healAvailable: true }).next;
  assert.equal(decideBlindRemediation(s, T0 + 5 * M - 1, { blindActive: true, healAvailable: true }).hold, true);
  assert.equal(decideBlindRemediation(s, T0 + 5 * M, { blindActive: true, healAvailable: true }).hold, false,
    'released at exactly 5 minutes, by the literal clock');
});

/* ══ v1.173.0 — the rate-collapse warning never SPEAKS (remediate first) ══ */

import { conditionFromAlerts } from '../src/broadcast.js';

test('★★★ a message-rate collapse warning does not raise the spoken condition — it pushes, the blind alarm speaks', () => {
  // 2026-09-21 18:13: a cloud stale-shadow episode; msg-rate-floor fired at the onset and was
  // SPOKEN as a yellow ~4 min before the telemetry-blind alarm could even start the rebuild.
  const rate = { id: 'msg-rate-floor-SHP2', severity: 'warning', title: 'Device barely reporting (rate collapse)', category: 'Connectivity' } as any;
  assert.equal(conditionFromAlerts([rate]).level, 'green', 'no yellow from the rate-collapse warning alone');
  assert.equal(rate.annunciate, undefined, 'annunciate stays unset, so its push and card still go');
  const other = { id: 'soc-low-X-1', severity: 'warning', title: 'x', category: 'Battery' } as any;
  assert.equal(conditionFromAlerts([rate, other]).level, 'yellow', 'every other warning still counts');
});

test('★★★ the "Telemetry stale" warning does not speak either — it pushes, the blind alarm speaks', () => {
  // 2026-09-21 18:23:31: ~20 s after a restart a device read stale until its first fresh
  // reading, and the yellow was SPOKEN — once per deploy.
  const stale = { id: 'stale-SHP2', severity: 'warning', title: 'Telemetry stale', category: 'Connectivity' } as any;
  assert.equal(conditionFromAlerts([stale]).level, 'green');
  assert.equal(stale.annunciate, undefined, 'push and card still go');
  const other = { id: 'soc-low-X-1', severity: 'warning', title: 'x', category: 'Battery' } as any;
  assert.equal(conditionFromAlerts([stale, other]).level, 'yellow');
});

test('★★ v1.187.10 (log review): the end of a held episode states the elapsed time, not a cause — whatever ended it', () => {
  // The phase goes idle whenever the blind verdict clears: telemetry back after the rebuild, back on
  // its own, or the stale-shadow latch released because the panel's payload became unmeasurable (no
  // telemetry back at all). The line cannot tell them apart, so it no longer says "RESTORED by".
  assert.equal(blindRestoredLine(T0, T0 + 62_400), 'telemetry-blind: the blind condition cleared 62 s after the MQTT rebuild (inside the 5-min hold) — the alarm never sounded; the timing suggests the rebuild, it does not prove it');
  assert.equal(blindRestoredLine(null, T0), 'telemetry-blind: the blind condition cleared (inside the 5-min hold) — the alarm never sounded; the timing suggests the rebuild, it does not prove it');
  assert.ok(blindRestoredLine(T0, T0 - 5).includes('cleared 0 s after'), 'never a negative time');
});
