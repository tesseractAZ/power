import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  eveningNoticeFor, spokenNoticeDue, spokenNoticeConfirmed, owedPushStands, eveningUndeliveredMessage, SPOKEN_NOTICE_RETRY_GAP_MS,
  type EveningNotice,
} from '../src/eveningNotice.js';
import { eveningNotArmedReason, ARM_UNDELIVERED_REASON, emptyActuationState, APPLY_LEAD_MS } from '../src/nightChargeActuator.js';
import { farWindowWords } from '../src/chargeText.js';
import { fmtMinuteOfDay } from '../src/nightSchedule.js';

/**
 * v1.213.0 — THE EVENING ANNOUNCEMENT, WHEN THE PHONE PUSH FAILS (eveningNotice.ts; index.ts runNightChargeEveningJobInner).
 *
 * The push was awaited ahead of the spoken notice with nothing to catch it: a push that failed skipped the second channel, every minute
 * to the cutoff, with the Home Assistant card reading "armed" and nothing armed. index.ts cannot be imported by a test, so E2–E5 RUN its own
 * text — the block from the push to the latch, and the two functions beside it — with the push, the speakers, the clock and the disk handed
 * in, and the pure rules as they are.
 *
 *  E1 — the pure rules: the day's record, the spoken retry gap, what counts as confirmed, when the owed push stands, the words.
 *  E2 — one attempt: push ok / failed against speakers confirmed / unconfirmed / failed / thrown; with and without a write to arm.
 *  E3 — an evening of attempts: the spoken notice's gap, a push that comes back, a restart.
 *  E4 — the cutoff.   E5 — the push a night armed on the speakers alone still owes.
 *  E6 — a prior arm is called superseded only by an arm that was announced.
 */

const INDEX = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
const between = (from: string, to: string): string => {
  const a = INDEX.indexOf(from);
  assert.ok(a >= 0 && INDEX.indexOf(from, a + 1) < 0, `one: ${from}`);
  const b = INDEX.indexOf(to, a);
  assert.ok(b > a, to);
  return INDEX.slice(a, b + to.length);
};
/** index.ts's own text, its types stripped, run with `env` as its scope: a name it reads or assigns is env's. */
const runIn = (body: string, env: object): Promise<unknown> => {
  const js = ts.transpileModule(`async function __run() {\n${body}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\nreturn __run(); }`) as (e: object) => Promise<unknown>)(env);
};
const ANNOUNCE = between('    const cfg = loadNotifyConfig();\n    const msg = buildNightChargeMessage(', '    app.log.info(`night-charge: evening advisory sent (${shape}) and latched for ${today}.`);\n');
const fnBody = (head: string): string => { const f = between(head, '\n}\n'); return f.slice(f.indexOf('{\n', f.indexOf('): Promise<void>')) + 2, -2); };
const OWED = fnBody('async function retryOwedEveningPush(');
const CLOSE = fnBody('async function closeUndeliveredEvening(');

const DAY = '2026-12-08';
const MIN = 60_000;
const T2130 = Date.UTC(2026, 11, 9, 4, 30); // 21:30 MST
const W0 = Date.UTC(2026, 11, 9, 6, 0), W1 = Date.UTC(2026, 11, 9, 12, 0); // 23:00–05:00 MST
const CUTOFF = 23 * 60;
type Msg = { title: string; body: string; dedupId?: string };
type Spoke = { ok: boolean; verified?: boolean; error?: string } | Error;

/** One evening: the calls made, and the scope index.ts's text runs in. */
function evening(o: { channel?: 'ha' | 'none'; prior?: object; farWindow?: boolean } = {}) {
  const rec = {
    pushes: [] as string[], drawers: [] as Msg[], spoken: 0, armed: [] as unknown[], latches: [] as Array<Record<string, any>>, logs: [] as string[],
    stamps: [] as unknown[], push: null as Error | null, drawer: null as Error | null, speak: { ok: true, verified: true } as Spoke, speakMs: 0,
  };
  let clock = T2130;
  class Clock extends Date { static now(): number { return clock; } }
  const log = (lvl: string) => (m: string) => { rec.logs.push(`${lvl} ${m}`); };
  const ws = o.farWindow ? W0 + 50 * 3_600_000 : W0, we = ws + 6 * 3_600_000;
  const candidate = { ...emptyActuationState(), day: DAY, targetPct: 50, windowStartMs: ws, windowEndMs: we };
  const env: Record<string, any> = {
    Date: Clock, today: DAY, cutoffMin: CUTOFF, shape: 'charge', armRefused: null, NIGHT_CHARGE_MODE: 'auto', RESERVE_WRITE_MAX_PCT: 50, APPLY_LEAD_MS,
    plan: { window: { startMs: ws, endMs: we }, generatedAt: T2130, reserveFloorPct: 16, cushionShortfall: false },
    fresh: null, armedCandidate: candidate, armedCycle: { active: candidate }, supersededPending: [],
    supervisedCtx: { cancelDeadlineText: '11 PM', cancelDeadlineTextEs: 'las 11', targetPct: 50 },
    nightActuationMem: { ...emptyActuationState(), ...(o.prior ?? {}) }, eveningNotice: null as EveningNotice | null,
    app: { log: { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') } },
    loadNotifyConfig: () => ({ channel: o.channel ?? 'ha' }),
    buildNightChargeMessage: () => ({ title: 'ARMED', body: 'armed', severity: 'info', dedupId: 'night_charge_plan' }),
    sendNotification: async (cfg: { channel: string }, m: Msg) => {
      if (cfg.channel === 'none') return;
      if (rec.drawer) throw rec.drawer;
      rec.drawers.push(m);
      if (rec.push) throw rec.push;
      rec.pushes.push(m.title);
    },
    sendDrawerCard: async (_cfg: unknown, m: Msg) => { if (rec.drawer) throw rec.drawer; rec.drawers.push(m); },
    broadcast: { announce: async () => { rec.spoken++; clock += rec.speakMs; if (rec.speak instanceof Error) throw rec.speak; return rec.speak; } },
    nightChargeSpokenNotice: () => ({ en: 'x', es: 'y' }), chargeLevelPct: () => 76.3, statedBuyKwh: () => 20, chargeEndsShortOfLevel: () => false,
    persistCycle: (c: { active: object }) => { rec.armed.push(c); env.nightActuationMem = { ...c.active }; },
    withLiveTrailing: (c: unknown) => c, stampLegOutcome: () => {}, buyFiguresLogText: () => 'figures', forceChargeArmNote: () => '', forceChargeOn: () => true, pvLatchOf: () => null,
    priorArmSuperseded: (p: { superseded?: boolean }) => p.superseded === true,
    recorder: { recordNightOutcome: (...a: unknown[]) => { rec.stamps.push([...a, rec.armed.length]); } }, legLedgerFields: (_r: unknown, f: unknown) => f, legRoleOf: () => 'cost',
    readNightChargeLatch: () => env.latch, writeNightChargeLatch: (l: Record<string, any>) => { env.latch = l; rec.latches.push(l); }, latch: {},
    siteMinuteOfDay: (ms: number) => 21 * 60 + 30 + Math.floor((ms - T2130) / MIN), nightScheduleNow: () => ({ eveningCutoffMin: CUTOFF }),
    eveningNoticeFor, spokenNoticeDue, spokenNoticeConfirmed, owedPushStands, eveningUndeliveredMessage, eveningNotArmedReason, farWindowWords, fmtMinuteOfDay,
  };
  return {
    rec, env, at: (min: number) => { clock = T2130 + min * MIN; },
    attempt: async (): Promise<string | null> => { try { await runIn(ANNOUNCE, env); return null; } catch (e) { return (e as Error).message; } },
    owed: () => { env.nowMs = clock; return runIn(OWED, env); },
    close: () => runIn(CLOSE, env),
  };
}
const FAILED = new Error('HA push failed on all 1 target(s)');
const card = (e: ReturnType<typeof evening>): string => e.rec.drawers.at(-1)!.title;
const NOT_YET = "Night-charge: tonight's charge is not armed yet";
const DID_NOT = "Night-charge: tonight's charge did not arm";

/* ══ E1 — the rules ═══════════════════════════════════════════════════════ */

test('★★★ E1 the record is the evening\'s own: another day\'s never carries over', () => {
  const n: EveningNotice = { day: DAY, spokenAtMs: 5, undelivered: { windowStartMs: W0, windowEndMs: W1, farWhen: null }, pushOwed: null };
  assert.equal(eveningNoticeFor(n, DAY), n);
  const fresh = { day: '2026-12-09', spokenAtMs: null, undelivered: null, pushOwed: null };
  assert.deepEqual(eveningNoticeFor(n, '2026-12-09'), fresh);
  assert.deepEqual(eveningNoticeFor(null, '2026-12-09'), fresh);
});

test('★★★ E1 the spoken notice: always beside a push that went; beside one that failed, once per 15 minutes', () => {
  assert.equal(SPOKEN_NOTICE_RETRY_GAP_MS, 15 * MIN);
  const due = (pushFailed: boolean, ago: number | null): boolean => spokenNoticeDue({ pushFailed, spokenAtMs: ago == null ? null : T2130 - ago, nowMs: T2130 });
  assert.equal(due(false, null), true);
  assert.equal(due(false, 1), true);
  assert.equal(due(true, null), true);
  assert.equal(due(true, 15 * MIN - 1), false);
  assert.equal(due(true, 15 * MIN), true);
});

test('★★★ E1 confirmed is ok AND verified: a dispatch that timed out, or one that does not say, is not', () => {
  assert.equal(spokenNoticeConfirmed({ ok: true, verified: true }), true);
  for (const a of [{ ok: true, verified: false }, { ok: true }, { ok: false, verified: true }, { ok: false }]) assert.equal(spokenNoticeConfirmed(a), false, JSON.stringify(a));
});

test('★★★ E1 broadcast.announce hands the confirmation on', () => {
  const src = readFileSync(new URL('../src/broadcast.ts', import.meta.url), 'utf8');
  assert.ok(src.includes('return r.ok ? { ok: true, verified: r.verified === true } : { ok: false,'));
});

test('★★★ E1 the owed push stands before the cutoff, for this evening\'s own arm, not cancelled', () => {
  const s = (o: Partial<Parameters<typeof owedPushStands>[0]> = {}): boolean => owedPushStands({ nowMin: CUTOFF - 1, cutoffMin: CUTOFF, day: DAY, armed: { day: DAY, cancelled: false }, ...o });
  assert.equal(s(), true);
  assert.equal(s({ nowMin: CUTOFF }), false);
  assert.equal(s({ armed: { day: DAY, cancelled: true } }), false);
  assert.equal(s({ armed: { day: '2026-12-07', cancelled: false } }), false);
  assert.equal(s({ armed: { day: null, cancelled: false } }), false);
});

test('★★★ E1 the words: nothing armed, and what is tried; at the cutoff, what did not happen; a standing arm is never denied', () => {
  const m = (o: Partial<Parameters<typeof eveningUndeliveredMessage>[0]>) => eveningUndeliveredMessage({ farWhen: null, priorArmStands: false, cutoffText: '23:00', final: false, ...o });
  const same = { severity: 'info', dedupId: 'night_charge_plan' };
  assert.deepEqual(m({}), { ...same, title: NOT_YET, body: 'Neither the phone notification nor the spoken notice is confirmed as delivered, so nothing is armed. The phone notification is tried again every minute until 23:00, and the spoken notice about every 15 minutes.' });
  assert.deepEqual(m({ final: true }), { ...same, title: DID_NOT, body: 'Neither the phone notification nor the spoken notice was confirmed as delivered by 23:00, so nothing is armed and the reserve is unchanged.' });
  assert.equal(m({ farWhen: 'Monday 12am–5am' }).title, 'Night-charge: the Monday 12am–5am charge is not armed yet');
  assert.deepEqual(m({ final: true, priorArmStands: true, farWhen: 'Monday 12am–5am' }), { ...same, title: "Night-charge: this evening's plan for the Monday 12am–5am charge was not announced",
    body: "Neither the phone notification nor the spoken notice was confirmed as delivered by 23:00, so this evening's plan is not armed. The charge armed on an earlier evening for the same window still is." });
  for (const final of [false, true]) assert.doesNotMatch(JSON.stringify(m({ final, priorArmStands: true })), /nothing is armed|did not arm|reserve is unchanged/);
});

/* ══ E2 — one attempt, index.ts's own text ════════════════════════════════════ */

test('★★★ E2 the push goes: armed and latched, whatever the speakers did — and "audible" is said only of a notice they confirmed', async () => {
  for (const speak of [{ ok: true, verified: true }, { ok: true, verified: false }, { ok: false, error: 'x' }, new Error('x')] as Spoke[]) {
    const e = evening(); e.rec.speak = speak;
    assert.equal(await e.attempt(), null);
    assert.equal(e.rec.armed.length, 1);
    assert.equal(e.rec.latches.length, 1);
    assert.equal(e.rec.latches[0].armRefused, null);
    assert.equal(e.rec.spoken, 1);
    assert.equal(card(e), 'ARMED');
    assert.equal(e.env.eveningNotice.pushOwed, null);
    const said = e.rec.logs.find((l) => l.includes('supervised write ARMED'))!;
    const confirmed = !(speak instanceof Error) && speak.ok && speak.verified === true;
    assert.ok(said.includes(confirmed ? 'announced via HA notify + audible;' : 'announced via HA notify;'), said);
  }
});

test('★★★ E2 THE DEFECT: the push fails and the speakers confirm — armed, latched, and the push still owed', async () => {
  const e = evening(); e.rec.push = FAILED;
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.spoken, 1, 'the second channel was used');
  assert.equal(e.rec.armed.length, 1);
  assert.deepEqual(e.rec.latches.map((l) => [l.lastNotifyDay, l.armRefused]), [[DAY, null]]);
  assert.equal(card(e), 'ARMED', 'the card is true');
  assert.equal(e.env.eveningNotice.pushOwed.title, 'ARMED');
  assert.ok(e.rec.logs.some((l) => l.includes('announced via audible;')));
});

test('★★★ E2 the push fails and the speakers do not confirm: nothing armed, nothing latched, the card corrected', async () => {
  for (const speak of [{ ok: true, verified: false }, { ok: true }, { ok: false, error: 'suppressed: quiet hours' }, { ok: false, error: 'x' }, new Error('x')] as Spoke[]) {
    const e = evening(); e.rec.push = FAILED; e.rec.speak = speak;
    assert.match((await e.attempt())!, /nothing armed/, JSON.stringify(speak));
    assert.equal(e.rec.armed.length, 0);
    assert.equal(e.rec.latches.length, 0, 'the minute tick tries again');
    assert.equal(card(e), NOT_YET);
    assert.deepEqual(e.env.eveningNotice.undelivered, { windowStartMs: W0, windowEndMs: W1, farWhen: null });
    assert.equal(e.env.eveningNotice.pushOwed, null);
    assert.ok(!e.rec.logs.some((l) => l.includes('arm delivered via HA notify')));
  }
});

test('★★★ E2 Home Assistant down altogether: nothing armed, and a card that cannot be posted does not end the job early', async () => {
  const e = evening(); e.rec.drawer = new Error('HTTP 502'); e.rec.speak = { ok: false, error: 'x' };
  assert.match((await e.attempt())!, /nothing armed: the push failed \(HTTP 502\)/);
  assert.equal(e.rec.armed.length + e.rec.latches.length, 0);
  assert.notEqual(e.env.eveningNotice.undelivered, null);
});

test('★★★ E2 no write to arm: a failed push throws as it always has — nothing spoken, no card of its own', async () => {
  const e = evening(); e.rec.push = FAILED;
  Object.assign(e.env, { armedCandidate: null, armedCycle: null, supervisedCtx: null, shape: 'hold' });
  assert.equal(await e.attempt(), FAILED.message);
  assert.equal(e.rec.spoken + e.rec.latches.length, 0);
  assert.equal(card(e), 'ARMED', "the plan's own card stands");
});

test('★★★ E2 no channel configured: armed on confirmed speakers, refused and latched on any others, as before', async () => {
  const yes = evening({ channel: 'none' });
  assert.equal(await yes.attempt(), null);
  assert.equal(yes.rec.armed.length, 1);
  assert.equal(yes.env.eveningNotice.pushOwed, null, 'no push was ever owed');
  const no = evening({ channel: 'none' }); no.rec.speak = { ok: true, verified: false };
  assert.equal(await no.attempt(), null);
  assert.equal(no.rec.armed.length, 0);
  assert.equal(no.rec.latches[0].armRefused.reason, ARM_UNDELIVERED_REASON);
});

test('★★ E2 a window a day or more out is named on the card, never "tonight"', async () => {
  const e = evening({ farWindow: true }); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  assert.doesNotMatch(card(e), /tonight/);
  assert.match(card(e), /^Night-charge: the .+ charge is not armed yet$/);
});

/* ══ E3 — an evening of attempts ══════════════════════════════════════════════ */

test('★★★ E3 ninety minutes of a dead push and unconfirmed speakers: the push every minute, the voice every 15 from where the last one ended', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: true, verified: false }; e.rec.speakMs = MIN;
  let pushes = 0; const spokeAt: number[] = [];
  for (let m = 0; m < 90; m++) {
    e.at(m);
    const before = e.rec.spoken, d = e.rec.drawers.length;
    assert.notEqual(await e.attempt(), null);
    if (e.rec.drawers.length > d) pushes++;
    if (e.rec.spoken > before) spokeAt.push(m);
    assert.equal(card(e), NOT_YET, `minute ${m}`);
  }
  assert.equal(pushes, 90);
  assert.deepEqual(spokeAt, [0, 16, 32, 48, 64, 80]);
  assert.equal(e.rec.armed.length, 0);
});

test('★★★ E3 the push comes back: armed then, the evening\'s undelivered write forgotten', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  e.at(1); e.rec.push = null;
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.armed.length, 1);
  assert.equal(e.env.eveningNotice.undelivered, null);
  assert.equal(card(e), 'ARMED');
});

test('★★★ E3 a later attempt with nothing to arm forgets the write an earlier one could not announce', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  e.at(1); Object.assign(e.env, { armedCandidate: null, armedCycle: null, supervisedCtx: null, shape: 'hold' });
  assert.equal(await e.attempt(), FAILED.message);
  assert.equal(e.env.eveningNotice.undelivered, null, 'the cutoff must not call a hold a charge that did not arm');
});

/* ══ E4 — the cutoff ══════════════════════════════════════════════════════════ */

test('★★★ E4 the cutoff after an undelivered evening: the card and the web card both say the charge did not arm, once', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  e.at(90); e.env.latch = { lastNotifyDay: DAY, armRefused: null, noDecision: true };
  await e.close();
  assert.equal(card(e), DID_NOT);
  assert.deepEqual(e.env.latch, { lastNotifyDay: DAY, noDecision: true, armRefused: { reason: ARM_UNDELIVERED_REASON, windowStartMs: W0, windowEndMs: W1 } });
  const n = e.rec.drawers.length;
  await e.close();
  assert.equal(e.rec.drawers.length, n, 'once');
});

test('★★★ E4 an earlier evening\'s arm for the same window still writes: neither card denies it', async () => {
  const e = evening({ prior: { day: '2026-12-07', targetPct: 50, windowStartMs: W0, windowEndMs: W1 } }); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  assert.match(card(e), /this evening's plan for tonight's charge is not announced yet/);
  e.env.latch = { lastNotifyDay: DAY, armRefused: null, noDecision: true };
  await e.close();
  assert.match(card(e), /was not announced$/);
  assert.equal(e.env.latch.armRefused, null);
  // Cancelled since: it no longer writes, and the cutoff reads it as it stands then.
  const c = evening({ prior: { day: '2026-12-07', targetPct: 50, windowStartMs: W0, windowEndMs: W1 } }); c.rec.push = FAILED; c.rec.speak = { ok: false };
  await c.attempt();
  c.env.nightActuationMem = { ...c.env.nightActuationMem, cancelled: true };
  c.env.latch = { lastNotifyDay: DAY, armRefused: null, noDecision: true };
  await c.close();
  assert.equal(card(c), DID_NOT);
});

test('★★★ E4 nothing to say: no evening on record, another day\'s, or one that armed', async () => {
  const e = evening();
  await e.close();
  e.env.eveningNotice = { day: '2026-12-07', spokenAtMs: null, pushOwed: null, undelivered: { windowStartMs: W0, windowEndMs: W1, farWhen: null } };
  await e.close();
  await e.attempt();
  const n = e.rec.drawers.length, l = e.rec.latches.length;
  await e.close();
  assert.equal(e.rec.drawers.length, n);
  assert.equal(e.rec.latches.length, l);
  assert.ok(!e.rec.drawers.some((d) => d.title === DID_NOT));
});

test('★★★ E4 the cutoff path latches the day first, then says it', () => {
  const path = between('  if (nowMin >= cutoffMin) {\n', '\n    return;\n  }\n');
  const latched = path.indexOf('writeNightChargeLatch({ lastNotifyDay: today, armRefused: latch.armRefused ?? null, noDecision: true });');
  assert.ok(latched > 0 && path.indexOf('await closeUndeliveredEvening(today, cutoffMin);') > latched);
});

/* ══ E5 — the owed push ═══════════════════════════════════════════════════════ */

test('★★★ E5 the owed push: tried each minute, sent once, and dropped when the arm is cancelled or at the cutoff', async () => {
  const start = async () => { const e = evening(); e.rec.push = FAILED; await e.attempt(); return e; };
  const ok = await start();
  ok.at(1); await ok.owed();
  assert.notEqual(ok.env.eveningNotice.pushOwed, null, 'still failing: still owed');
  ok.at(2); ok.rec.push = null; await ok.owed(); await ok.owed();
  assert.deepEqual(ok.rec.pushes, ['ARMED'], 'once');
  const cancelled = await start();
  cancelled.rec.push = null; cancelled.env.nightActuationMem = { ...cancelled.env.nightActuationMem, cancelled: true };
  await cancelled.owed();
  assert.deepEqual(cancelled.rec.pushes, [], 'never "armed" of a cancelled night');
  const late = await start();
  late.rec.push = null; late.at(90); await late.owed();
  assert.deepEqual(late.rec.pushes, []);
  assert.equal(late.env.eveningNotice.pushOwed, null);
  assert.equal(late.rec.armed.length, 1, 'and it arms nothing more');
  assert.equal(late.rec.spoken, 1, 'nor speaks');
});

test('★★★ E5 a latched evening runs the owed push and nothing else', () => {
  const job = between('async function runNightChargeEveningJobInner(): Promise<void> {', '\n}\n');
  assert.ok(job.includes('  if (latch.lastNotifyDay === today) { // already fired today (survives restart)\n    await retryOwedEveningPush(today, nowMs);\n    return;\n  }\n'));
});

/* ══ E6 — superseded ══════════════════════════════════════════════════════════ */

test('★★★ E6 a prior arm is called superseded only by an arm that was announced', async () => {
  const prior = { day: '2026-12-06', targetPct: 50, buyKwh: 30, windowStartMs: W0, windowEndMs: W1, superseded: true };
  const no = evening({ prior }); no.rec.push = FAILED; no.rec.speak = { ok: false };
  await no.attempt();
  assert.deepEqual(no.rec.stamps, []);
  assert.ok(!no.rec.logs.some((l) => l.includes('superseded')));
  const yes = evening({ prior });
  await yes.attempt();
  assert.deepEqual(yes.rec.stamps, [['2026-12-06', { arm_disposition: `superseded by the ${DAY} plan — Sat/Sun share one Monday window, so only the later arm writes` }, 0]]);
});
