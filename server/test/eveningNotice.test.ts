import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import {
  eveningNoticeFor, spokenNoticeDue, spokenNoticeConfirmed, owedPushStands, owedCardStands, eveningUndeliveredMessage, SPOKEN_NOTICE_RETRY_GAP_MS,
  nextSpokenNoticeAtMs, eveningNowHoldsMessage, spokenNoticeArms, SPOKEN_ATTEMPT_SLACK_MS, type EveningNotice,
  armBeingAnnounced, eveningArmCancelled, eveningCancelledMessage, spokenReplayStale,
} from '../src/eveningNotice.js';
import { eveningNotArmedReason, ARM_UNDELIVERED_REASON, emptyActuationState, APPLY_LEAD_MS } from '../src/nightChargeActuator.js';
import { asChargeLeg, cancelLeg, parseCancelLeg, priorArmSuperseded, withLiveTrailing, type ChargeCycleState } from '../src/chargeCycle.js';
import { fallbackNoted, farWindowWords, weekdayWindowText } from '../src/chargeText.js';
import { isMiddayLeg } from '../src/chargeAnnounce.js';
import { middayLatchRecord, standDownCancelledReason, standDownPv, standDownReason } from '../src/middayEvening.js';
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
 *  E7 — review of v1.213.0: the card corrected before the speakers are tried and put back on a confirmation; what it promises of
 *       the speakers (quiet hours, switched off, the cutoff, the tick it runs on); a notice that went out unconfirmed is not said again;
 *       the monitor's own replays; the line warning.
 *  E8 — second review: an evening on a 24:00 cutoff is closed at the next day's first tick; a deferred minute withdraws the card's
 *       promises; the push goes before the card that says "armed".
 *  E9 — third review: the push went and its card could not be posted: the card is owed.
 *  E10 — v1.213.1: a cancel that lands while the evening is announcing its charge is kept, whatever the announcement comes to.
 *  E11 — v1.213.1: when the speakers' own replay of the notice is stale, and what the job tells them.
 *  E12 — v1.228.0: the same text announces tomorrow's daytime charge in place of tonight's (middayEvening.ts). Every test marked `both` runs
 *        for the two kinds of evening; E12 holds what is the daytime one's alone.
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
const PAST = (): string => fnBody('async function closePastUndeliveredEvening(');
const DEFER = (): string => fnBody('async function cardForDeferredEvening(');
const ANNOUNCE = between('    const cfg = loadNotifyConfig();\n    const msg = mdArm?.push ?? fallbackNoted(buildNightChargeMessage(', '    app.log.info(`night-charge: evening advisory sent (${shape}) and latched for ${today}.`);\n');
const fnBody = (head: string): string => { const f = between(head, '\n}\n'); return f.slice(f.indexOf('{\n', f.indexOf('): Promise<void>')) + 2, -2); };
const OWED = fnBody('async function retryOwedEveningPush(');
const OWEDCARD = (): string => fnBody('async function retryOwedEveningCard(');
const CLOSE = fnBody('async function closeUndeliveredEvening(');
const CANCELLED = (): string => fnBody('async function closeCancelledEvening(');
const RECORD_CANCEL = (): string => { const f = between('function recordMiddayCancelled(day: string): string | null {\n', '\n}\n'); return f.slice(f.indexOf('{\n') + 2, -2); };
const CALLED_OFF = (): string => { const f = between('function standDownCalledOff(', '\n}\n'); return f.slice(f.indexOf('): void {\n') + 10, -2); };
const ROUTE = (): string => { const r = between("app.post('/api/night-charge/cancel'", '\n});\n'); return r.slice(r.indexOf('=> {\n') + 5, -4); };
/** As runIn, for text that awaits nothing: a cancel is one synchronous step of the server. */
const runSync = (body: string, env: object): unknown => {
  const js = ts.transpileModule(`function __run() {\n${body}\n}`, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  // eslint-disable-next-line no-new-func
  return (new Function('env', `with (env) {\n${js}\nreturn __run(); }`) as (e: object) => unknown)(env);
};

const DAY = '2026-12-08';
const MIN = 60_000, DAY_MS = 86_400_000;
const T2130 = Date.UTC(2026, 11, 9, 4, 30); // 21:30 MST
const W0 = Date.UTC(2026, 11, 9, 6, 0), W1 = Date.UTC(2026, 11, 9, 12, 0); // 23:00–05:00 MST
const CUTOFF = 23 * 60;
const D0 = Date.UTC(2026, 11, 9, 17, 0), D1 = Date.UTC(2026, 11, 9, 22, 0); // Wednesday 10:00–15:00 MST
const WHEN = 'Wednesday 10am–3pm';
/** v1.228.0 — the evening the tests below run on: tonight's charge, or (daytime) tomorrow's in its place. What the person reads of the
 *  charge, and what the latch says of tonight's window, differ; what arms, what is owed and what a cancel does do not. */
let daytime = false;
let NOT_YET = '', DID_NOT = '', CANCEL_TITLE = '';
/** The latch's word on tonight's window once the evening armed, and once its charge was cancelled. */
let STOOD: object | null = null, STOOD_CANCELLED: object | null = null;
const kindOfEvening = (day: boolean): void => {
  daytime = day;
  const what = day ? `the ${WHEN} charge` : "tonight's charge";
  NOT_YET = `Night-charge: ${what} is not armed yet`;
  DID_NOT = `Night-charge: ${what} did not arm`;
  CANCEL_TITLE = `Night-charge: ${what} is cancelled`;
  STOOD = day ? { reason: `the ${WHEN} charge is planned in its place`, windowStartMs: W0, windowEndMs: W1, standDown: true } : null;
  STOOD_CANCELLED = day ? { reason: `the ${WHEN} charge planned in its place is cancelled`, windowStartMs: W0, windowEndMs: W1, standDown: true } : null;
};
kindOfEvening(false);
const both = (name: string, fn: () => unknown): void => {
  test(name, async () => { kindOfEvening(false); await fn(); });
  test(`${name} [the daytime evening]`, async () => { kindOfEvening(true); try { await fn(); } finally { kindOfEvening(false); } });
};
type Msg = { title: string; body: string; dedupId?: string };
type Spoke = { ok: boolean; verified?: boolean; error?: string } | Error;

/** One evening: the calls made, and the scope index.ts's text runs in. */
function evening(o: { channel?: 'ha' | 'none'; prior?: object; farWindow?: boolean; speakers?: boolean; quiet?: [number, number] | null } = {}) {
  const rec = {
    pushes: [] as string[], drawers: [] as Msg[], spoken: 0, armed: [] as unknown[], latches: [] as Array<Record<string, any>>, logs: [] as string[],
    stamps: [] as unknown[], push: null as Error | null, drawer: null as Error | null, speak: { ok: true, verified: true } as Spoke, speakMs: 0,
    /** The card alone fails once the push has gone (sendPushThenCard returns it, as notify.ts does). */
    cardAfterPush: null as Error | null,
    opts: [] as unknown[], stale: [] as Array<(() => string | null) | undefined>,
    /** The words handed to the speakers; the daytime charge's record, as the job and a cancel leave it (`armedFirst`: the arm was on record). */
    said: [] as unknown[], daytimeRecords: [] as Array<Record<string, any> & { armedFirst: number; latchedFirst: number }>,
    /** Run while the push, the card or the spoken notice is awaited (a cancel pressed then). */
    /** How often the card of a night that had run short is taken down. */ needCardsGone: 0,
    codes: [] as number[], cancelStamps: [] as Array<Record<string, any>>, missedCardOf: [] as Array<Record<string, any>>,
    duringPush: null as (() => void) | null, duringSpeech: null as (() => void) | null, duringCard: null as (() => void) | null,
  };
  let clock = T2130;
  class Clock extends Date { static now(): number { return clock; } }
  const log = (lvl: string) => (m: string) => { rec.logs.push(`${lvl} ${m}`); };
  const ws = daytime ? D0 : o.farWindow ? W0 + 50 * 3_600_000 : W0, we = daytime ? D1 : ws + 6 * 3_600_000;
  const candidate = { ...emptyActuationState(), day: DAY, targetPct: 50, windowStartMs: ws, windowEndMs: we, ...(daytime ? { leg: 'cost', windowKind: 'super_off_peak' } : {}) };
  const tonight = { windowStartMs: W0, windowEndMs: W1 };
  const mdArm = daytime ? {
    kind: 'super_off_peak', push: { title: 'ARMED', body: 'armed', severity: 'info', dedupId: 'night_charge_plan' }, spoken: { en: 'day', es: 'dia' },
    rec: { day: DAY, live: true, stoodDown: { ...tonight, basis: 'planning' } }, tonight, standDownReason: standDownReason(WHEN), when: WHEN,
  } : null;
  let shadow: Record<string, any> | null = null;
  const recorded = (r: Record<string, any>): void => { shadow = r; rec.daytimeRecords.push({ ...r, armedFirst: rec.armed.length, latchedFirst: rec.latches.length }); };
  const env: Record<string, any> = {
    Date: Clock, today: DAY, cutoffMin: CUTOFF, shape: 'charge', armRefused: null, NIGHT_CHARGE_MODE: 'auto', RESERVE_WRITE_MAX_PCT: 50, APPLY_LEAD_MS,
    plan: { window: { startMs: ws, endMs: we }, generatedAt: T2130, reserveFloorPct: 16, cushionShortfall: false },
    fresh: null, mdArm, mdSized: null, md: mdArm == null ? null : { arm: mdArm, line: null }, armedCandidate: candidate, armedCycle: { active: candidate, pendingLegs: [], trailing: null }, supersededPending: [],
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
    sendDrawerCard: async (_cfg: unknown, m: Msg) => { rec.duringCard?.(); if (rec.drawer) throw rec.drawer; rec.drawers.push(m); },
    // notify.sendPushThenCard: the push, then the card; Home Assistant down fails both.
    sendPushThenCard: async (cfg: { channel: string }, m: Msg) => {
      rec.duringPush?.();
      if (cfg.channel === 'none') return { cardError: null };
      if (rec.drawer) throw rec.drawer;
      if (rec.push) throw rec.push;
      rec.pushes.push(m.title);
      if (rec.cardAfterPush) return { cardError: rec.cardAfterPush.message };
      rec.drawers.push(m);
      return { cardError: null };
    },
    broadcast: {
      announce: async (_p: unknown, _m: unknown, _e: unknown, opts: { replayStale?: () => string | null }) => {
        const { replayStale, ...rest } = opts;
        rec.said.push([_p, _m, _e]);
        rec.spoken++; rec.opts.push(rest); rec.stale.push(replayStale); clock += rec.speakMs; rec.duringSpeech?.(); if (rec.speak instanceof Error) throw rec.speak; return rec.speak;
      },
      config: () => ({ enabled: o.speakers ?? true, quietHours: o.quiet ?? null }),
    },
    // The site clock of this evening (siteMinuteOfDay below), not the process's zone: the suite runs in two.
    inNotifyQuiet: (d: Date, [a, b]: [number, number]) => { const h = Math.floor(env.siteMinuteOfDay(d.getTime()) / 60) % 24; return a < b ? h >= a && h < b : h >= a || h < b; },
    fmtSiteClock: (ms: number) => fmtMinuteOfDay(env.siteMinuteOfDay(ms)),
    nightChargeSpokenNotice: () => ({ en: 'x', es: 'y' }), chargeLevelPct: () => 76.3, statedBuyKwh: () => 20, chargeEndsShortOfLevel: () => false,
    persistCycle: (c: { active: object }) => { rec.armed.push(c); env.nightActuationMem = { ...c.active }; },
    armAnnouncing: null, eveningArmCancelled, eveningCancelledMessage, spokenReplayStale,
    closeCancelledEvening: (d: string) => env.runText(CANCELLED(), { today: d }),
    fallbackNoted, middayLatchRecord, recordMiddayArmed: (a: { rec: Record<string, any> }) => { recorded(a.rec); },
    /** index.ts's own text: the record, tonight's stand-down, and the window in words. */
    recordMiddayCancelled: (day: string): unknown => runSync(RECORD_CANCEL(), {
      day, nightActuationMem: env.nightActuationMem, isMiddayLeg, weekdayWindowText, getMiddayShadow: () => shadow, middayEveningMem: mdArm == null ? null : { day: DAY, arm: mdArm },
      persistMiddayShadow: recorded, readNightChargeLatch: env.readNightChargeLatch,
      standDownCalledOff: (d: string, latch: unknown, when: string, stood: unknown) => runSync(CALLED_OFF(), {
        day: d, latch, when, tonight: stood, writeNightChargeLatch: env.writeNightChargeLatch, dropStandDownNeedCard: () => { rec.needCardsGone++; }, standDownCancelledReason, standDownPv,
      }),
    }),
    withLiveTrailing: (c: unknown) => c, stampLegOutcome: () => {}, buyFiguresLogText: () => 'figures', forceChargeArmNote: () => '', forceChargeOn: () => true, pvLatchOf: () => null,
    priorArmSuperseded: (p: { superseded?: boolean }) => p.superseded === true,
    recorder: { recordNightOutcome: (...a: unknown[]) => { rec.stamps.push([...a, rec.armed.length]); } }, legLedgerFields: (_r: unknown, f: unknown) => f, legRoleOf: () => 'cost',
    readNightChargeLatch: () => env.latch, writeNightChargeLatch: (l: Record<string, any>) => { env.latch = l; rec.latches.push(l); }, latch: {},
    siteMinuteOfDay: (ms: number) => 21 * 60 + 30 + Math.floor((ms - T2130) / MIN), nightScheduleNow: () => ({ eveningCutoffMin: CUTOFF }),
    eveningNoticeFor, spokenNoticeDue, spokenNoticeConfirmed, owedPushStands, owedCardStands, eveningUndeliveredMessage, eveningNotArmedReason, farWindowWords, fmtMinuteOfDay,
    nextSpokenNoticeAtMs, spokenNoticeArms,
    /** A function's own text, its parameters set on env for the call (see `past`). */
    runText: async (body: string, params: Record<string, unknown>) => {
      const keep = Object.fromEntries(Object.keys(params).map((k) => [k, env[k]]));
      Object.assign(env, params);
      try { await runIn(body, env); } finally { Object.assign(env, keep); }
    },
  };
  return {
    rec, env,
    /** POST /api/night-charge/cancel: the route's own text, over the cycle on record. What it answered. */
    cancel: (body: unknown = undefined): Record<string, any> => {
      const route = runSync(ROUTE(), Object.assign(Object.create(null), {
        armAnnouncing: env.armAnnouncing, siteYmd: () => env.siteDay ?? env.today, Date: Clock, readNightChargeLatch: env.readNightChargeLatch,
        nightActuationMem: env.nightActuationMem, nightCycleView: () => ({ active: env.nightActuationMem, pendingLegs: [], trailing: null }),
        armBeingAnnounced, cancelLeg, parseCancelLeg, priorArmSuperseded, withLiveTrailing, req: { body }, reply: { code: (n: number) => { rec.codes.push(n); } },
        persistCycle: env.persistCycle, stampLegOutcome: (l: object, f: object) => { rec.cancelStamps.push({ ...l, ...f }); }, writeWindowEndMs: () => null,
        app: env.app, cycleLegsStatus: () => [], dropMissedApplyCard: (l: object) => { rec.missedCardOf.push(l as Record<string, any>); },
        recordMiddayCancelled: env.recordMiddayCancelled, sendDrawerCard: env.sendDrawerCard, loadNotifyConfig: env.loadNotifyConfig, eveningCancelledMessage,
      }));
      return route as Record<string, any>;
    }, at: (min: number) => { clock = T2130 + min * MIN; },
    attempt: async (): Promise<string | null> => { try { await runIn(ANNOUNCE, env); return null; } catch (e) { return (e as Error).message; } },
    owed: () => { env.nowMs = clock; return runIn(OWED, env); },
    owedCard: () => runIn(OWEDCARD(), env),
    close: () => runIn(CLOSE, env),
    /** The day's first tick: closePastUndeliveredEvening, with closeUndeliveredEvening run as index.ts's own text. */
    // A name the text assigns must resolve on env itself (a `with` scope writes through to the object that holds it), so the two
    // parameters are swapped in and back rather than shadowed.
    past: async (today: string) => {
      const keep = { today: env.today, cutoffMin: env.cutoffMin };
      env.closeUndeliveredEvening = async (d: string, c: number) => { Object.assign(env, { today: d, cutoffMin: c }); await runIn(CLOSE, env); };
      try { env.today = today; await runIn(PAST(), env); } finally { Object.assign(env, keep); }
    },
    deferred: () => runIn(DEFER(), env),
  };
}
const FAILED = new Error('HA push failed on all 1 target(s)');
const card = (e: ReturnType<typeof evening>): string => e.rec.drawers.at(-1)!.title;

/* ══ E1 — the rules ═══════════════════════════════════════════════════════ */

test('★★★ E1 the record is the evening\'s own: another day\'s never carries over', () => {
  const n: EveningNotice = { day: DAY, spokenAtMs: 5, spokenUnconfirmed: true, undelivered: { windowStartMs: W0, windowEndMs: W1, farWhen: null }, pushOwed: null, cardOwed: null };
  assert.equal(eveningNoticeFor(n, DAY), n);
  const fresh = { day: '2026-12-09', spokenAtMs: null, spokenUnconfirmed: false, undelivered: null, pushOwed: null, cardOwed: null };
  assert.deepEqual(eveningNoticeFor(n, '2026-12-09'), fresh);
  assert.deepEqual(eveningNoticeFor(null, '2026-12-09'), fresh);
});

test('★★★ E1 the spoken notice: always beside a push that went; beside one that failed, once per 15 minutes after an attempt that did not go out, and never again after one that went out unconfirmed', () => {
  assert.equal(SPOKEN_NOTICE_RETRY_GAP_MS, 15 * MIN);
  const due = (speakersAlone: boolean, ago: number | null, spokenUnconfirmed = false): boolean =>
    spokenNoticeDue({ speakersAlone, spokenAtMs: ago == null ? null : T2130 - ago, spokenUnconfirmed, nowMs: T2130 });
  assert.equal(due(false, null), true);
  assert.equal(due(false, 1), true);
  assert.equal(due(false, 1, true), true, 'beside a push that went, what it says is armed');
  assert.equal(due(true, null), true);
  assert.equal(due(true, 15 * MIN - 1), false);
  assert.equal(due(true, 15 * MIN), true);
  assert.equal(due(true, 15 * MIN, true), false, 'it may have been heard: said again, it repeats a promise nothing armed');
  assert.equal(due(true, 90 * MIN, true), false);
});

test('★★★ E1 what arms: standing in for a failed push, a confirmed notice; with NOTIFY_CHANNEL none, one that went out, as through v1.212.1', () => {
  const cases = [{ ok: true, verified: true }, { ok: true, verified: false }, { ok: true }, { ok: false, verified: true }, { ok: false }];
  assert.deepEqual(cases.map((a) => spokenNoticeArms(a, { onlyChannel: false })), [true, false, false, false, false]);
  assert.deepEqual(cases.map((a) => spokenNoticeArms(a, { onlyChannel: true })), [true, true, true, false, false]);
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
  assert.deepEqual(m({}), { ...same, title: NOT_YET, body: 'Neither the phone notification nor the spoken notice is confirmed as delivered, so nothing is armed. The phone notification is tried again every minute until 23:00.' });
  assert.equal(m({ spokenAgainText: '21:46' }).body, 'Neither the phone notification nor the spoken notice is confirmed as delivered, so nothing is armed. The phone notification is tried again every minute until 23:00, and the spoken notice again at about 21:46.');
  assert.deepEqual(m({ speakingNow: true }), { ...same, title: NOT_YET, body: 'The phone notification failed, so nothing is armed. The spoken notice is being tried now; the phone notification is tried again every minute until 23:00.' });
  assert.equal(m({ spokenUnconfirmed: true }).body, 'The phone notification failed and the speakers did not confirm the spoken notice, so nothing is armed. If the spoken notice was heard, what it said is not armed, and it is not said again. The phone notification is tried again every minute until 23:00.');
  assert.equal(m({ deferred: true, spokenAgainText: '21:46' }).body, 'Neither the phone notification nor the spoken notice is confirmed as delivered, so nothing is armed. The announcement is tried again once this evening\'s plan can be made, until 23:00.');
  // (review 3) A deferral after a notice that went out unconfirmed keeps the warning, and promises the push alone.
  assert.equal(m({ deferred: true, spokenUnconfirmed: true, spokenAgainText: '21:46' }).body, 'Neither the phone notification nor the spoken notice is confirmed as delivered, so nothing is armed. If the spoken notice was heard, what it said is not armed. The phone notification is tried again once this evening\'s plan can be made, until 23:00.');
  assert.equal(m({ final: true, spokenAgainText: '21:46', speakingNow: true, deferred: true, spokenUnconfirmed: true }).body, m({ final: true }).body, 'the cutoff promises nothing');
  assert.deepEqual(m({ final: true }), { ...same, title: DID_NOT, body: 'Neither the phone notification nor the spoken notice was confirmed as delivered by 23:00, so nothing is armed and the reserve is unchanged.' });
  assert.equal(m({ farWhen: 'Monday 12am–5am' }).title, 'Night-charge: the Monday 12am–5am charge is not armed yet');
  assert.deepEqual(m({ final: true, priorArmStands: true, farWhen: 'Monday 12am–5am' }), { ...same, title: "Night-charge: this evening's plan for the Monday 12am–5am charge was not announced",
    body: "Neither the phone notification nor the spoken notice was confirmed as delivered by 23:00, so this evening's plan is not armed. The charge armed on an earlier evening for the same window still is." });
  for (const final of [false, true]) assert.doesNotMatch(JSON.stringify(m({ final, priorArmStands: true })), /nothing is armed|did not arm|reserve is unchanged/);
});

/* ══ E2 — one attempt, index.ts's own text ════════════════════════════════════ */

both('★★★ E2 the push goes: armed and latched, whatever the speakers did — and "audible" is said only of a notice they confirmed', async () => {
  for (const speak of [{ ok: true, verified: true }, { ok: true, verified: false }, { ok: false, error: 'x' }, new Error('x')] as Spoke[]) {
    const e = evening(); e.rec.speak = speak;
    assert.equal(await e.attempt(), null);
    assert.equal(e.rec.armed.length, 1);
    assert.equal(e.rec.latches.length, 1);
    assert.deepEqual(e.rec.latches[0].armRefused, STOOD);
    assert.equal(e.rec.spoken, 1);
    assert.deepEqual(e.rec.opts, [{ consentNotice: true, selfRetried: false }], 'armed by the push: the monitor retries as it always has');
    assert.deepEqual(e.rec.drawers.map((d) => d.title), ['ARMED']);
    assert.deepEqual(e.rec.pushes, ['ARMED']);
    assert.equal(card(e), 'ARMED');
    assert.equal(e.env.eveningNotice.pushOwed, null);
    assert.equal(e.env.eveningNotice.cardOwed, null, 'the card went up with the push: nothing owed');
    const said = e.rec.logs.find((l) => l.includes('supervised write ARMED'))!;
    const confirmed = !(speak instanceof Error) && speak.ok && speak.verified === true;
    assert.ok(said.includes(confirmed ? 'announced via HA notify + audible;' : 'announced via HA notify;'), said);
  }
});

both('★★★ E2 THE DEFECT: the push fails and the speakers confirm — armed, latched, and the push still owed', async () => {
  const e = evening(); e.rec.push = FAILED;
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.spoken, 1, 'the second channel was used');
  assert.equal(e.rec.armed.length, 1);
  assert.deepEqual(e.rec.latches.map((l) => [l.lastNotifyDay, l.armRefused]), [[DAY, STOOD]]);
  assert.equal(card(e), 'ARMED', 'the card is true');
  // No "armed" card from the failed push (the push goes first); "not armed yet" before the speakers; the plan's card on their confirmation.
  assert.deepEqual(e.rec.drawers.map((d) => d.title), [NOT_YET, 'ARMED']);
  assert.match(e.rec.drawers[0].body, /The spoken notice is being tried now/);
  assert.deepEqual(e.rec.opts, [{ consentNotice: true, selfRetried: true }], 'the job is the only retry of the speakers');
  assert.equal(e.env.eveningNotice.pushOwed.title, 'ARMED');
  assert.ok(e.rec.logs.some((l) => l.includes('announced via audible;')));
});

both('★★★ E2 the push fails and the speakers do not confirm: nothing armed, nothing latched, the card says what is tried', async () => {
  for (const speak of [{ ok: true, verified: false }, { ok: true }, { ok: false, error: 'suppressed: quiet hours' }, { ok: false, error: 'x' }, new Error('x')] as Spoke[]) {
    const e = evening(); e.rec.push = FAILED; e.rec.speak = speak;
    assert.match((await e.attempt())!, /nothing armed/, JSON.stringify(speak));
    assert.equal(e.rec.armed.length, 0);
    assert.equal(e.rec.latches.length, 0, 'the minute tick tries again');
    assert.equal(card(e), NOT_YET);
    assert.deepEqual(e.rec.drawers.map((d) => d.title), [NOT_YET, NOT_YET], 'before the speakers and after them; never "armed"');
    const wentOut = !(speak instanceof Error) && speak.ok;
    assert.equal(e.env.eveningNotice.spokenUnconfirmed, wentOut);
    assert.match(e.rec.drawers.at(-1)!.body, wentOut ? /If the spoken notice was heard, what it said is not armed, and it is not said again\./
      : /, and the spoken notice again at about 21:45\.$/, JSON.stringify(speak));
    assert.deepEqual(e.rec.opts, [{ consentNotice: true, selfRetried: true }]);
    assert.deepEqual(e.env.eveningNotice.undelivered, { windowStartMs: W0, windowEndMs: W1, farWhen: daytime ? WHEN : null }, "keyed by tonight's window, which the web card shows");
    assert.equal(e.env.eveningNotice.pushOwed, null);
    assert.ok(!e.rec.logs.some((l) => l.includes('arm delivered via HA notify')));
  }
});

both('★★★ E2 Home Assistant down altogether: nothing armed, and a card that cannot be posted does not end the job early', async () => {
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

both('★★★ E2 no channel configured: armed on a notice that went out, confirmed or not, as through v1.212.1; one the speakers could not take latches, as before', async () => {
  for (const speak of [{ ok: true, verified: true }, { ok: true, verified: false }] as Spoke[]) {
    const yes = evening({ channel: 'none' }); yes.rec.speak = speak;
    assert.equal(await yes.attempt(), null);
    assert.equal(yes.rec.armed.length, 1, JSON.stringify(speak));
    assert.equal(yes.env.eveningNotice.pushOwed, null, 'no push was ever owed');
    assert.deepEqual(yes.rec.opts, [{ consentNotice: true, selfRetried: true }], 'the speakers are the only channel from the start: no replay of the monitor\'s own');
    assert.ok(yes.rec.logs.some((l) => l.includes('announced via audible;')));
  }
  for (const speak of [{ ok: false, error: 'broadcast disabled' }, { ok: false, error: 'suppressed: quiet hours' }, new Error('x')] as Spoke[]) {
    const no = evening({ channel: 'none' }); no.rec.speak = speak;
    assert.equal(await no.attempt(), null);
    assert.equal(no.rec.armed.length, 0);
    assert.equal(no.rec.latches[0].armRefused.reason, ARM_UNDELIVERED_REASON);
  }
});

test('★★ E2 a window a day or more out is named on the card, never "tonight"', async () => {
  const e = evening({ farWindow: true }); e.rec.push = FAILED; e.rec.speak = { ok: false };
  await e.attempt();
  assert.doesNotMatch(card(e), /tonight/);
  assert.match(card(e), /^Night-charge: the .+ charge is not armed yet$/);
});

/* ══ E3 — an evening of attempts ══════════════════════════════════════════════ */

both('★★★ E3 ninety minutes of a dead push and an unconfirmed notice: the push every minute, the notice once — it may have been heard', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: true, verified: false }; e.rec.speakMs = MIN;
  const spokeAt: number[] = [];
  for (let m = 0; m < 90; m++) {
    e.at(m);
    const before = e.rec.spoken;
    assert.notEqual(await e.attempt(), null);
    if (e.rec.spoken > before) spokeAt.push(m);
    assert.equal(card(e), NOT_YET, `minute ${m}`);
  }
  assert.deepEqual(spokeAt, [0]);
  assert.equal(e.rec.armed.length, 0);
});

both('★★★ E3 ninety minutes of a dead push and speakers that cannot take the notice: the push every minute, the voice every 15 from where the last one ended', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false, error: 'play_announcement failed' }; e.rec.speakMs = MIN;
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

both('★★★ E3 the push comes back: armed then, the evening\'s undelivered write forgotten', async () => {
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

both('★★★ E4 the cutoff after an undelivered evening: the card and the web card both say the charge did not arm, once', async () => {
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

both('★★★ E4 nothing to say: no evening on record, another day\'s, or one that armed', async () => {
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

both('★★★ E5 the owed push: tried each minute, sent once, and dropped when the arm is cancelled or at the cutoff', async () => {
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
  assert.ok(job.includes('  if (latch.lastNotifyDay === today) { // already fired today (survives restart)\n    await retryOwedEveningPush(today, nowMs);\n    await retryOwedEveningCard(today); // v1.213.0 (review 3)\n    return;\n  }\n'));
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

/* ══ E7 — review of v1.213.0 ══════════════════════════════════════════════════ */

test('★★★ E7 the card promises a spoken attempt only where one can play: never in quiet hours, never with the speakers off, never past the cutoff', () => {
  const quiet = (h0: number, h1: number) => (t: number) => { const h = new Date(t).getUTCHours(); return h0 < h1 ? h >= h0 && h < h1 : h >= h0 || h < h1; };
  const at = (h: number, m: number) => Date.UTC(2026, 11, 8, h, m);
  const n = (o: Partial<Parameters<typeof nextSpokenNoticeAtMs>[0]>) => nextSpokenNoticeAtMs({
    enabled: true, spokenAtMs: at(21, 30), spokenUnconfirmed: false, nowMs: at(21, 31), cutoffAtMs: at(23, 0), quietAt: () => false, ...o,
  });
  assert.equal(SPOKEN_ATTEMPT_SLACK_MS, 90_000);
  assert.equal(n({}), at(21, 45));
  assert.equal(n({ nowMs: at(21, 50) }), at(21, 50), 'overdue: the next minute');
  assert.equal(n({ quietAt: quiet(22, 6), spokenAtMs: at(21, 50), nowMs: at(21, 51) }), null, '22:05 is in quiet hours');
  assert.equal(n({ quietAt: quiet(22, 6) }), at(21, 45), 'before they begin');
  assert.equal(n({ quietAt: quiet(22, 6), spokenAtMs: at(21, 44) + 40_000 }), null, 'due 21:59:40, it runs at the 22:00 tick: inside them');
  assert.equal(n({ enabled: false }), null);
  assert.equal(n({ spokenAtMs: null }), null);
  assert.equal(n({ spokenUnconfirmed: true }), null, 'never said again');
  assert.equal(n({ spokenAtMs: at(22, 46), nowMs: at(22, 47) }), null, '23:01 is past the cutoff');
  assert.equal(n({ spokenAtMs: at(22, 44), nowMs: at(22, 45) }), null, 'due 22:59, it can run at the 23:00 tick, which latches');
  assert.equal(n({ spokenAtMs: at(22, 43), nowMs: at(22, 44) }), at(22, 58));
  assert.equal(n({ spokenAtMs: at(22, 43) + 40_000, nowMs: at(22, 44) }), null);
});

test('★★★ E7 the job hands the cutoff minute\'s START: never an instant\'s seconds past it', () => {
  assert.ok(INDEX.includes('        cutoffAtMs: nowT - (nowT % 60_000) + (cutoffMin - siteMinuteOfDay(nowT)) * 60_000,\n'));
});

both('★★★ E7 the job: in quiet hours, or with the speakers off, the card promises the phone notification alone', async () => {
  const q = evening({ quiet: [22, 6] }); q.rec.push = FAILED; q.rec.speak = { ok: false, error: 'suppressed: quiet hours' };
  q.at(20); // 21:50: the next attempt would be 22:05
  await q.attempt();
  assert.match(q.rec.drawers.at(-1)!.body, /tried again every minute until 23:00\.$/);
  const off = evening({ speakers: false }); off.rec.push = FAILED; off.rec.speak = { ok: false, error: 'broadcast disabled' };
  await off.attempt();
  assert.doesNotMatch(off.rec.drawers.at(-1)!.body, /spoken notice again/);
  // A minute with no spoken attempt: one card, naming the attempt to come — or, after a notice that went out, saying it is not repeated.
  const later = evening(); later.rec.push = FAILED; later.rec.speak = { ok: false, error: 'x' };
  await later.attempt();
  later.at(5); const d = later.rec.drawers.length;
  await later.attempt();
  assert.deepEqual(later.rec.drawers.slice(d).map((x) => x.title), [NOT_YET]);
  assert.match(later.rec.drawers.at(-1)!.body, /spoken notice again at about 21:45\.$/);
  const heard = evening(); heard.rec.push = FAILED; heard.rec.speak = { ok: true, verified: false };
  await heard.attempt();
  heard.at(5); await heard.attempt();
  assert.match(heard.rec.drawers.at(-1)!.body, /it is not said again\. The phone notification is tried again every minute until 23:00\.$/);
  // In quiet hours, "being tried now" is not said of an attempt the broadcast layer holds.
  const held = evening({ quiet: [21, 6] }); held.rec.push = FAILED; held.rec.speak = { ok: false, error: 'suppressed: quiet hours' };
  await held.attempt();
  assert.ok(!held.rec.drawers.some((x) => x.body.includes('being tried now')));
});

test('★★★ E7 a hold left by an attempt with notifications off for holds: the "not armed yet" card is replaced, once', () => {
  const hold = between("    if (shape === 'hold' && !notifyOnHold) {\n", '\n      return;\n    }\n');
  assert.ok(hold.includes('      if (eveningNotice?.day === today && eveningNotice.undelivered != null) {\n        eveningNotice = { ...eveningNotice, undelivered: null };\n'));
  assert.ok(hold.includes('await sendDrawerCard(loadNotifyConfig(), eveningNowHoldsMessage());'));
  assert.deepEqual(eveningNowHoldsMessage(), { severity: 'info', dedupId: 'night_charge_plan', title: "Night-charge: this evening's plan now holds",
    body: 'The plan made since the last attempt needs no charge tonight, so it arms nothing and the announcement is not tried again.' });
});

test('★★★ E7 the outage-line warning: an undelivered evening said nothing, so it does not silence it', () => {
  const fn = between('function pushLineNotArmedIfDue(', '\n}\n');
  assert.ok(fn.includes('  const refusal = servedArmRefusal(latch.armRefused, plan, NIGHT_CHARGE_MODE, nowMs);\n'));
  assert.ok(fn.includes('lineNotArmedPushDue(closure, plan, latch.lineNotArmedWindowStartMs ?? null, refusal === ARM_UNDELIVERED_REASON ? null : refusal);'));
});

/* ══ E8 — second review of v1.213.0 ══════════════════════════════════════════ */

both('★★★ E8 a 24:00 cutoff, which the minute of the day never reaches: the next day\'s first tick closes the evening — the web card\'s reason and the last message', async () => {
  const job = between('async function runNightChargeEveningJobInner(): Promise<void> {', '\n}\n');
  assert.ok(job.includes('  const today = siteYmd(nowMs);\n  await closePastUndeliveredEvening(today); // v1.213.0 (review)\n  const latch = readNightChargeLatch();\n'));
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false, error: 'x' };
  Object.assign(e.env, { cutoffMin: 24 * 60, nightScheduleNow: () => ({ eveningCutoffMin: 24 * 60 }) });
  await e.attempt();
  assert.match(e.rec.drawers.at(-1)!.body, /until 24:00/);
  await e.past(DAY);
  assert.equal(card(e), NOT_YET, 'the same day: nothing to close');
  await e.past('2026-12-09');
  assert.equal(card(e), DID_NOT);
  assert.match(e.rec.drawers.at(-1)!.body, /by 24:00, so nothing is armed and the reserve is unchanged\.$/);
  assert.deepEqual(e.env.latch.armRefused, { reason: ARM_UNDELIVERED_REASON, windowStartMs: W0, windowEndMs: W1 });
  const n = e.rec.drawers.length;
  await e.past('2026-12-09');
  assert.equal(e.rec.drawers.length, n, 'once');
  // An evening that armed, or one the cutoff already closed, has nothing to close.
  const armed = evening(); await armed.attempt(); await armed.past('2026-12-09');
  assert.deepEqual(armed.rec.drawers.map((d) => d.title), ['ARMED']);
});

both('★★★ E8 a minute that defers after an attempt that armed nothing: the card withdraws what it promised — nothing is tried until the plan can be made', async () => {
  const job = between('async function runNightChargeEveningJobInner(): Promise<void> {', '\n}\n');
  assert.equal(job.split('      await cardForDeferredEvening(today, cutoffMin); // v1.213.0 (review)\n      return;\n').length - 1, 2, 'both deferrals: a stale panel and a basis that waits');
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false, error: 'x' };
  await e.attempt();
  assert.match(e.rec.drawers.at(-1)!.body, /spoken notice again at about 21:45/);
  await e.deferred();
  assert.equal(card(e), NOT_YET);
  assert.match(e.rec.drawers.at(-1)!.body, /tried again once this evening's plan can be made, until 23:00\.$/);
  assert.doesNotMatch(e.rec.drawers.at(-1)!.body, /every minute|spoken notice again/);
  const none = evening(); await none.deferred();
  assert.equal(none.rec.drawers.length, 0, 'no undelivered attempt: no card');
  // (review 3) After a notice that went out unconfirmed: the deferral card keeps the warning and promises only the push.
  const heard = evening(); heard.rec.push = FAILED; heard.rec.speak = { ok: true, verified: false };
  await heard.attempt();
  await heard.deferred();
  assert.match(heard.rec.drawers.at(-1)!.body, /If the spoken notice was heard, what it said is not armed\. The phone notification is tried again once this evening's plan can be made, until 23:00\.$/);
});

test('★★★ E8 a write to arm: the push goes before the card that says it is armed; a plan with nothing to arm keeps the card first', () => {
  const send = between('      if (armedCandidate != null) {\n        ({ cardError } = await sendPushThenCard(cfg, msg));\n', '      } else {\n        await sendNotification(cfg, msg);\n      }\n');
  assert.ok(send.length > 0);
});

/* ══ E9 — the push went and its card could not be posted (review 3) ══════════════ */

both('★★★ E9 THE REVIEW\'S CASE: a minute that armed nothing left "not armed yet"; the next one arms by the push and its card fails — the card is owed, and goes up at the next minute', async () => {
  const e = evening(); e.rec.push = FAILED; e.rec.speak = { ok: false, error: 'x' };
  assert.match(String(await e.attempt()), /nothing armed/);
  assert.equal(card(e), NOT_YET);
  e.at(1); e.rec.push = null; e.rec.cardAfterPush = new Error('HA persistent_notification.create returned HTTP 500');
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.armed.length, 1, 'armed by the push');
  assert.equal(e.rec.latches.at(-1)!.lastNotifyDay, DAY);
  assert.equal(card(e), NOT_YET, 'the failed card left the last one standing');
  assert.equal(e.env.eveningNotice.cardOwed.title, 'ARMED', 'so the plan\'s card is owed');
  assert.equal(e.env.eveningNotice.pushOwed, null, 'the push went');
  assert.ok(e.rec.logs.some((l) => /its Home Assistant card could not be posted \(HA persistent_notification\.create returned HTTP 500\), and is tried again/.test(l)));
  e.at(2); e.rec.drawer = new Error('HTTP 502'); await e.owedCard();
  assert.equal(card(e), NOT_YET); assert.notEqual(e.env.eveningNotice.cardOwed, null, 'still failing: still owed');
  e.at(3); e.rec.drawer = null; await e.owedCard(); await e.owedCard();
  assert.equal(card(e), 'ARMED', 'the card is true');
  assert.equal(e.rec.drawers.filter((d) => d.title === 'ARMED').length, 1, 'once');
  assert.equal(e.env.eveningNotice.cardOwed, null);
  assert.deepEqual(e.rec.pushes, ['ARMED'], 'and the push is not sent again');
});

both('★★★ E9 the first minute: the push arms and the card fails — yesterday\'s card would stand; it is owed too', async () => {
  const e = evening(); e.rec.cardAfterPush = new Error('timeout');
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.armed.length, 1);
  assert.equal(e.rec.drawers.length, 0, 'no card went up');
  assert.equal(e.env.eveningNotice.cardOwed.title, 'ARMED');
  await e.owedCard();
  assert.deepEqual(e.rec.drawers.map((d) => d.title), ['ARMED']);
});

both('★★★ E9 the owed card: past the cutoff too (it is silent), never for a cancelled night, never on another day', async () => {
  const start = async () => { const e = evening(); e.rec.cardAfterPush = new Error('x'); await e.attempt(); return e; };
  const late = await start(); late.at(100); await late.owedCard();
  assert.equal(card(late), 'ARMED', '23:10: the night is armed and the card says so');
  const cancelled = await start();
  cancelled.env.nightActuationMem = { ...cancelled.env.nightActuationMem, cancelled: true };
  await cancelled.owedCard();
  assert.deepEqual(cancelled.rec.drawers, [], 'never "armed" of a cancelled night');
  assert.equal(cancelled.env.eveningNotice.cardOwed, null);
  assert.ok(cancelled.rec.logs.some((l) => l.includes('was never posted (the push announced it); no longer trying')));
  const next = await start();
  next.env.today = '2026-12-09'; await next.owedCard(); next.env.today = DAY;
  assert.deepEqual(next.rec.drawers, [], 'yesterday\'s plan is not today\'s card, though its arm stands');
  assert.equal(next.env.eveningNotice.cardOwed, null);
  const none = evening(); await none.owedCard();
  assert.deepEqual(none.rec.drawers, [], 'nothing owed: nothing posted');
});

test('★★★ E9 owedCardStands: this evening\'s own arm, not cancelled; no cutoff', () => {
  const s = (o: Partial<Parameters<typeof owedCardStands>[0]> = {}): boolean => owedCardStands({ day: DAY, armed: { day: DAY, cancelled: false }, ...o });
  assert.equal(s(), true);
  assert.equal(s({ armed: { day: DAY, cancelled: true } }), false);
  assert.equal(s({ armed: { day: '2026-12-07', cancelled: false } }), false);
  assert.equal(s({ armed: { day: null, cancelled: false } }), false);
});

/* ══ E10 — a cancel while the charge is being announced ════════════════════════ */

/** Saturday's arm for the window Sunday's plan shares: what the evening finds on record. */
const SATURDAY = { ...emptyActuationState(), day: '2026-12-07', targetPct: 44, windowStartMs: W0, windowEndMs: W1, leg: 'cost', windowKind: 'overnight' };
/** What holds once a cancel that landed mid-announcement is done with: no write stands, the evening is closed, and nothing says otherwise. */
const keptCancelled = (e: ReturnType<typeof evening>, label: string): void => {
  assert.equal(e.env.nightActuationMem.cancelled, true, `${label}: the cancel stands`);
  assert.equal(e.env.nightActuationMem.day, DAY, `${label}: on tonight's charge`);
  assert.ok(e.rec.armed.every((c) => (c as ChargeCycleState).active.cancelled), `${label}: no write was ever put on record`);
  assert.deepEqual([...new Set(e.rec.latches.map((l) => l.lastNotifyDay))], [DAY], `${label}: the evening is closed`);
  assert.deepEqual(e.rec.latches.at(-1)!.armRefused ?? null, STOOD_CANCELLED, `${label}: tonight's window has no charge either`);
  assert.equal(e.rec.latches.length, daytime ? 2 : 1, label);
  // The night that is left without a charge goes on being watched, on the solar basis its evening was planned on.
  assert.deepEqual(e.rec.latches.at(-1)!.pv ?? null, daytime ? { basis: 'planning', asOfDay: DAY, windowStartMs: W0, windowEndMs: W1 } : null, label);
  assert.equal(e.rec.needCardsGone, 0, `${label}: nothing had been said of the night yet`);
  assert.deepEqual(e.rec.daytimeRecords.map((r) => [r.day, r.cancelled]), daytime ? [[DAY, true]] : [], `${label}: its record recommends nothing`);
  assert.equal(e.env.armAnnouncing, null, label);
  assert.equal(e.env.eveningNotice.pushOwed, null, label);
  assert.equal(e.env.eveningNotice.cardOwed, null, label);
  assert.equal(e.env.eveningNotice.undelivered, null, label);
  assert.equal(card(e), CANCEL_TITLE, label);
  assert.ok(!e.rec.logs.some((l) => l.includes('supervised write ARMED')), `${label}: never logged as armed`);
};

both('★★★ E10 THE DEFECT: a cancel pressed while the spoken notice plays is kept, whatever the two channels came to', async () => {
  for (const push of [null, FAILED]) {
    for (const speak of [{ ok: true, verified: true }, { ok: true, verified: false }, { ok: false, error: 'x' }, new Error('x')] as Spoke[]) {
      for (const prior of [SATURDAY, emptyActuationState(), { ...SATURDAY, appliedAtMs: 1, revertedAtMs: 2 }]) {
        const e = evening({ prior });
        e.rec.push = push; e.rec.speak = speak;
        e.rec.duringSpeech = () => { const r = e.cancel(); assert.equal(r.ok, true, JSON.stringify(r)); };
        const label = JSON.stringify([push != null, speak, prior.day]);
        assert.equal(await e.attempt(), null, label);
        assert.equal(e.rec.spoken, 1, label);
        keptCancelled(e, label);
      }
    }
  }
});

both('★★★ E10 a cancel pressed while the push is sent: nothing is spoken of a charge that will not run', async () => {
  for (const push of [null, FAILED]) {
    const e = evening({ prior: SATURDAY });
    e.rec.push = push;
    e.rec.duringPush = () => { assert.equal(e.cancel().ok, true); };
    assert.equal(await e.attempt(), null);
    assert.equal(e.rec.spoken, 0);
    keptCancelled(e, String(push));
  }
});

both('★★★ E10 a cancel pressed while the "not armed yet" card goes up is kept too', async () => {
  const e = evening({ prior: SATURDAY });
  e.rec.push = FAILED;
  e.rec.duringCard = () => { e.rec.duringCard = null; assert.equal(e.cancel().ok, true); };
  assert.equal(await e.attempt(), null);
  assert.equal(e.rec.spoken, 0);
  keptCancelled(e, 'card');
});

both('★★★ E10 between two attempts of an evening neither channel announced: cancelled for good, with nothing pushed or spoken again', async () => {
  const e = evening({ prior: SATURDAY });
  e.rec.push = FAILED; e.rec.speak = { ok: false, error: 'x' };
  assert.match((await e.attempt())!, /nothing armed/);
  assert.equal(e.rec.latches.length, 0);
  e.at(0.5);
  const r = e.cancel();
  assert.equal(r.ok, true);
  assert.equal(r.actuation.day, DAY, "the answer is about tonight's charge, not the earlier evening's it replaces");
  // The next minute's attempt, its push now good: it must not arm over the cancel.
  e.at(1); e.rec.push = null; e.rec.speak = { ok: true, verified: true };
  const { pushes, spoken } = { pushes: e.rec.pushes.length, spoken: e.rec.spoken };
  assert.equal(await e.attempt(), null);
  assert.deepEqual([e.rec.pushes.length, e.rec.spoken], [pushes, spoken]);
  keptCancelled(e, 'next minute');
});

both("★★★ E10 a cancel of an earlier evening's charge, before tonight's is announced, does not cancel tonight's", async () => {
  for (const prior of [{ ...SATURDAY, cancelled: true }, { ...emptyActuationState(), day: '2026-12-07', cancelled: true }]) {
    const e = evening({ prior });
    assert.equal(await e.attempt(), null);
    assert.equal(e.env.nightActuationMem.cancelled, false);
    assert.equal(e.env.nightActuationMem.day, DAY);
    assert.ok(e.rec.logs.some((l) => l.includes('supervised write ARMED')));
    assert.equal(card(e), 'ARMED');
    assert.equal(e.env.armAnnouncing, null, 'no longer being announced');
    // And after it is armed, the cancel is the record's, as it always was.
    assert.equal(e.cancel().ok, true);
    assert.equal(e.env.nightActuationMem.cancelled, true);
  }
});

test('★★★ E10 the cancel route: mid-announcement it answers for tonight, and says what became of the charge it replaced', async () => {
  // A weeknight: last night's record, restored, which alone would answer 409 "already completed".
  const last = { ...SATURDAY, appliedAtMs: 1, revertedAtMs: 2 };
  const e = evening({ prior: last });
  e.rec.duringSpeech = () => {
    const r = e.cancel();
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.actuation.day, DAY);
    assert.equal(r.actuation.cancelled, true);
    assert.equal(e.cancel().ok, true, 'pressed twice');
  };
  await e.attempt();
  assert.deepEqual(e.rec.codes, []);
  assert.deepEqual(e.rec.cancelStamps, [], 'last night ran: nothing to say of it');
  assert.equal(e.rec.missedCardOf[0]!.day, last.day, 'v1.227.0: its card, if it has one, goes with the record it is about');
  assert.ok(e.rec.logs.some((l) => l.includes('owner CANCELLED') && l.includes('while it was being announced')));
  // Saturday's charge, never written, is marked as the person's cancel (once).
  const s = evening({ prior: SATURDAY });
  s.rec.duringSpeech = () => { s.cancel(); s.cancel(); };
  await s.attempt();
  assert.deepEqual(s.rec.cancelStamps.map((x) => [x.day, x.arm_disposition]), [['2026-12-07', `cancelled by a person, as the ${DAY} plan for the same window was announced`]]);
  // Not a night the cancel was never about: another window's, or one cancelled on its own evening.
  for (const prior of [{ ...SATURDAY, windowStartMs: W0 - DAY_MS, windowEndMs: W1 }, { ...SATURDAY, windowStartMs: W0, windowEndMs: W1 - DAY_MS }, { ...SATURDAY, cancelled: true }]) {
    const n = evening({ prior });
    n.rec.duringSpeech = () => { assert.equal(n.cancel().ok, true); };
    await n.attempt();
    assert.deepEqual(n.rec.cancelStamps, [], JSON.stringify(prior));
  }
  // A leg the cycle has none of is still refused, and changes nothing.
  const b = evening({ prior: SATURDAY });
  b.rec.duringSpeech = () => { assert.equal(b.cancel({ leg: 'backup' }).error, 'no outage backup is armed'); };
  await b.attempt();
  assert.deepEqual(b.rec.codes, [409]);
  assert.equal(b.env.nightActuationMem.cancelled, false);
  assert.ok(b.rec.logs.some((l) => l.includes('supervised write ARMED')));
});

test('★★★ E10 outside an announcement the route answers for the record in place, as it always has', () => {
  const pending: ChargeCycleState = { active: asChargeLeg({ ...SATURDAY, day: DAY } as never), pendingLegs: [], trailing: null };
  const restored = { ...SATURDAY, appliedAtMs: 1, revertedAtMs: 2 };
  // Nothing being announced; the evening closed; another day's, never closed.
  for (const [armAnnouncing, latch, siteDay] of [[null, {}, DAY], [{ day: DAY, cycle: pending }, { lastNotifyDay: DAY }, DAY], [{ day: DAY, cycle: pending }, {}, '2026-12-09']] as const) {
    const e = evening({ prior: restored });
    Object.assign(e.env, { armAnnouncing, latch, siteDay });
    assert.equal(e.cancel().error, 'tonight’s write already completed and reverted');
    assert.deepEqual(e.rec.codes, [409]);
    assert.equal(e.rec.armed.length, 0);
  }
  assert.equal(armBeingAnnounced(null, { today: DAY, latchedDay: null }), null);
  assert.equal(armBeingAnnounced({ day: DAY, cycle: pending }, { today: DAY, latchedDay: '2026-12-07' }), pending);
});

test('★★★ E10 an evening that announces nothing to arm hands the cancel nothing', async () => {
  const e = evening({ prior: SATURDAY });
  Object.assign(e.env, { armedCandidate: null, armedCycle: null, supervisedCtx: null, armAnnouncing: { day: DAY, cycle: { active: SATURDAY, pendingLegs: [], trailing: null } } });
  assert.equal(await e.attempt(), null);
  assert.equal(e.env.armAnnouncing, null);
});

test('★★ E10 the words of the cancelled card, and one that cannot be posted', async () => {
  assert.deepEqual(eveningCancelledMessage({ farWhen: null }), { severity: 'info', dedupId: 'night_charge_plan', title: CANCEL_TITLE,
    body: 'The charge was cancelled on the Power panel, so nothing is armed and the reserve is unchanged.' });
  assert.equal(eveningCancelledMessage({ farWhen: 'Monday 12am–5am' }).title, 'Night-charge: the Monday 12am–5am charge is cancelled');
  const e = evening({ prior: SATURDAY, farWindow: true });
  e.rec.duringSpeech = () => { e.cancel(); };
  await e.attempt();
  assert.match(card(e), /^Night-charge: the .+ charge is cancelled$/);
  const f = evening({ prior: SATURDAY });
  f.rec.duringSpeech = () => { f.cancel(); f.rec.drawer = new Error('HTTP 502'); };
  assert.equal(await f.attempt(), null, 'the evening closes all the same');
  assert.equal(f.rec.latches.length, 1);
  assert.equal(f.env.nightActuationMem.cancelled, true);
});

test('★★★ E10 a cancelled evening is closed at the next minute, ahead of the recompute and the cutoff', () => {
  assert.equal(eveningArmCancelled({ day: DAY, cancelled: true }, DAY), true);
  assert.equal(eveningArmCancelled({ day: DAY, cancelled: false }, DAY), false);
  assert.equal(eveningArmCancelled({ day: '2026-12-07', cancelled: true }, DAY), false, "an earlier evening's");
  assert.equal(eveningArmCancelled({ day: null, cancelled: true }, DAY), false);
  const job = INDEX.slice(INDEX.indexOf('async function runNightChargeEveningJobInner('));
  const at = (t: string): number => { const i = job.indexOf(t); assert.ok(i > 0, t); return i; };
  const check = at('  if (eveningArmCancelled(nightActuationMem, today)) {\n    await closeCancelledEvening(today);\n    return;\n  }\n');
  assert.ok(check > at('if (latch.lastNotifyDay === today) {') && check < at('  const nowMin = siteMinuteOfDay(nowMs);') && check < at('if (nowMin >= cutoffMin) {'));
});

/* ══ E11 — the speakers' own replay of the notice ═════════════════════════════ */

test('★★★ E11 a replay is stale once its charge is cancelled, replaced, or past the time to cancel; never before', () => {
  const by = W0;
  const stale = (o: Partial<Parameters<typeof spokenReplayStale>[0]> = {}) => spokenReplayStale({ day: DAY, cancelByMs: by, nowMs: T2130, armed: { day: DAY, cancelled: false }, ...o });
  assert.equal(stale(), null);
  assert.equal(stale({ armed: { day: DAY, cancelled: true } }), 'the charge it announced has been cancelled');
  assert.equal(stale({ armed: { day: '2026-12-07', cancelled: false } }), 'the charge it announced is not the one on record');
  assert.equal(stale({ armed: { day: null, cancelled: false } }), 'the charge it announced is not the one on record');
  // It can take SPOKEN_ATTEMPT_SLACK_MS to be heard, so it goes only where it ends before the time it names.
  assert.equal(stale({ nowMs: by - SPOKEN_ATTEMPT_SLACK_MS }), null);
  assert.equal(stale({ nowMs: by - SPOKEN_ATTEMPT_SLACK_MS + 1 }), 'it could end after the time it gives to cancel by');
});

both('★★★ E11 the job hands the speakers that test, read when the replay would run', async () => {
  const e = evening();
  await e.attempt();
  const stale = e.rec.stale[0]!;
  assert.equal(stale(), null, 'armed as announced');
  const last = ((daytime ? D0 : W0) - T2130) / MIN - 1.5; // 90 s before the write
  e.at(last); assert.equal(stale(), null);
  e.at(last + 0.5); assert.equal(stale(), 'it could end after the time it gives to cancel by');
  e.at(1); e.env.nightActuationMem.cancelled = true;
  assert.equal(stale(), 'the charge it announced has been cancelled');
  // Cancelled while the first attempt played: the replay that attempt armed is stale as well.
  const c = evening({ prior: SATURDAY });
  c.rec.speak = { ok: false, error: 'x' };
  c.rec.duringSpeech = () => { c.cancel(); };
  await c.attempt();
  assert.equal(c.rec.stale[0]!(), 'the charge it announced has been cancelled');
});

/* ══ E12 — v1.228.0: tomorrow's daytime charge in place of tonight's ════════════════ */

test('★★★ E12 the daytime charge is recorded once it is on record and before the evening is latched, and only then; the speakers get its own words', async () => {
  kindOfEvening(true);
  try {
    const e = evening();
    assert.equal(await e.attempt(), null);
    assert.deepEqual(e.rec.daytimeRecords.map((r) => [r.day, r.live, r.cancelled ?? false, r.armedFirst, r.latchedFirst]), [[DAY, true, false, 1, 0]]);
    assert.ok(JSON.stringify(e.rec.said[0]).includes('"day"') && JSON.stringify(e.rec.said[0]).includes('"dia"'), JSON.stringify(e.rec.said));
    // Neither channel: nothing is armed, so nothing is recorded, and tonight's window is not said to stand down.
    const no = evening(); no.rec.push = FAILED; no.rec.speak = { ok: false, error: 'x' };
    assert.match((await no.attempt())!, /nothing armed/);
    assert.deepEqual([no.rec.daytimeRecords, no.rec.latches], [[], []]);
    // No channel configured and speakers that could not take it: the latch holds the refusal, which is no stand-down.
    const none = evening({ channel: 'none' }); none.rec.speak = { ok: false, error: 'x' };
    assert.equal(await none.attempt(), null);
    assert.deepEqual(none.rec.latches[0].armRefused, { reason: ARM_UNDELIVERED_REASON, windowStartMs: W0, windowEndMs: W1 });
    assert.deepEqual(none.rec.daytimeRecords, []);
  } finally { kindOfEvening(false); }
  const tonight = evening(); await tonight.attempt();
  assert.deepEqual(tonight.rec.daytimeRecords, [], "tonight's charge has no daytime record");
  assert.ok(JSON.stringify(tonight.rec.said[0]).includes('"x"'));
});

test('★★★ E12 cancelled after it was announced: the card, the record and tonight\'s stand-down all say so; one already written keeps its card', async () => {
  kindOfEvening(true);
  try {
    const e = evening();
    await e.attempt();
    assert.equal(e.cancel().ok, true);
    await Promise.resolve();
    assert.equal(e.env.nightActuationMem.cancelled, true);
    assert.equal(card(e), CANCEL_TITLE);
    assert.equal(e.rec.daytimeRecords.at(-1)!.cancelled, true);
    assert.deepEqual(e.env.latch.armRefused, STOOD_CANCELLED);
    // The night had run short and that was said, with the reason of then: its card goes, and the plan worked out next says it with this one.
    const short = evening();
    await short.attempt();
    short.env.latch = { ...short.env.latch, armRefused: { ...short.env.latch.armRefused, needSaid: true } };
    assert.equal(short.cancel().ok, true);
    assert.deepEqual([short.env.latch.armRefused, short.rec.needCardsGone], [{ ...STOOD_CANCELLED, needSaid: false }, 1]);
    const w = evening();
    await w.attempt();
    w.env.nightActuationMem = { ...w.env.nightActuationMem, appliedAtMs: 1 };
    const n = w.rec.drawers.length;
    assert.equal(w.cancel().ok, true);
    await Promise.resolve();
    assert.equal(w.rec.drawers.length, n, '"the reserve is unchanged" would be false of a written one');
    assert.equal(w.rec.daytimeRecords.at(-1)!.cancelled, true);
  } finally { kindOfEvening(false); }
  // Tonight's own charge: the route leaves the card as it always has.
  const t = evening(); await t.attempt();
  const n = t.rec.drawers.length;
  assert.equal(t.cancel().ok, true);
  await Promise.resolve();
  assert.equal(t.rec.drawers.length, n);
  assert.deepEqual(t.rec.daytimeRecords, []);
});

test('★★★ E12 an evening that keeps tonight\'s charge says why in the push and the card; with nothing to say, the message is the one it always was', async () => {
  const line = 'No daytime charge is planned for tomorrow: the outage backup for tonight needs a charge of its own.';
  const e = evening();
  Object.assign(e.env, { md: { arm: null, line } });
  const sent: Msg[] = [];
  const send = e.env.sendPushThenCard;
  e.env.sendPushThenCard = async (c: unknown, m: Msg) => { sent.push(m); return send(c, m); };
  assert.equal(await e.attempt(), null);
  assert.deepEqual(sent.map((m) => [m.title, m.body]), [['ARMED', `armed ${line}`]]);
  for (const md of [null, { arm: null, line: null }]) {
    const p = evening(); const got: Msg[] = [];
    Object.assign(p.env, { md, sendPushThenCard: async (_c: unknown, m: Msg) => { got.push(m); return { cardError: null }; } });
    await p.attempt();
    assert.deepEqual(got, [{ title: 'ARMED', body: 'armed', severity: 'info', dedupId: 'night_charge_plan' }]);
  }
});
