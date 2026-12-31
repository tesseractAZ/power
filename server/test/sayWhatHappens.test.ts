import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { middayWaitsFor } from '../src/middayEvening.js';
import { shadowCycleConfig } from '../src/middayShadow.js';
import { buildNightChargeMessage } from '../src/notify.js';
import type { NightChargePlan } from '../src/nightChargeAdvisor.js';
import { standDownLead } from '../../web/src/cards/nightChargeText.js';
import { emptyActuationState } from '../src/nightChargeActuator.js';
import { NOW, phx, planOf, RATED } from './fixtures/decemberEvening.js';
import { story } from './helpers/nightIndexRig.js';
import { asKept, at, bare, DAYTIME, PROOF, start } from './helpers/middayDay.js';

/**
 * v1.229.1 — THE EVENING NOTICE SAYS WHAT WILL HAPPEN, with nothing held for an outage (ARB_OUTAGE_CUSHION_HOURS 0).
 *
 *  S1 — a Saturday, played through index.ts: the charge of Monday's night was armed and announced, and Sunday gives that night up for Monday's daytime window.
 *  S2 — whom the rule is asked for: the evening before a Monday holiday too; no evening of another configuration, and none whose night is its own.
 *  S3 — "the pack already covers the outage cushion" is not said where there is none.
 *  S4 — the low of the island projection is "tomorrow's" only where it falls on the next day.
 */

const MONDAY = { startMs: phx(2027, 1, 4, 0), endMs: phx(2027, 1, 4, 5) };
const ask = (o: Partial<Parameters<typeof middayWaitsFor>[0]> & { window?: { startMs: number; endMs: number } } = {}) => middayWaitsFor({
  nowMs: phx(2027, 1, 2, 21), model: RATED, cfg: shadowCycleConfig('cost', 90, 0), mode: 'auto', cheapPeriodPinned: false, failed: null,
  overnight: { window: o.window ?? MONDAY } as NightChargePlan, ledger: () => PROOF, reserveNowPct: 16, ...o,
});

test('★★★ S1 a weekend: Saturday arms and announces nothing for Monday\'s night, Sunday arms the day, and nothing is written before ten on Monday', async () => {
  const r = await start({ startMs: at(26, 20, 55, 17), pool: 60, env: { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0' } });
  await r.run(at(27, 20));
  const sat = story(r.effects);
  assert.deepEqual(bare(sat), ['Sat 21:30 push+card'], 'one notice, nothing spoken, no write');
  assert.match(sat[0], /nothing tonight, next Monday 10am–3pm \| No charge tonight\..*decides on that charge on Sunday evening\. The backup reserve stays at 16%;/);
  const e = r.entities() as Record<string, unknown>;
  assert.deepEqual([e.charge_tonight, e.night_charge_buy_kwh, e.night_charge_role], [false, null, null], 'Home Assistant is told of no charge either');
  assert.equal(r.row('2026-12-26').arm_disposition, 'not armed: it waits for Monday 10am–3pm, which is decided on Sunday evening');
  await r.run(at(28, 9, 55));
  assert.deepEqual(bare(story(r.effects)).slice(1), ['Sun 21:30 push+card', 'Sun 21:30 spoken'], 'nothing at midnight on Monday');
  await r.run(at(28, 15, 6));
  const day = bare(story(r.effects)).slice(3);
  assert.match(day[0], /^Mon 10:00 reserve \d\d$/);
  assert.deepEqual(day.slice(-2), ['Mon 15:00 reserve 16', 'Mon 15:01 push+card']);
  asKept(r);
  assert.deepEqual(r.logs.filter((l) => l.level !== 'info' && l.level !== 'debug'), [], 'no warning');
  r.end();
});

test('S1b with those notices turned off nothing is sent, and the entities still say so', async () => {
  const r = await start({ startMs: at(26, 20, 55, 17), pool: 60, env: { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0', NIGHT_CHARGE_NOTIFY_ON_HOLD: 'false' } });
  await r.run(at(27, 20));
  assert.deepEqual(story(r.effects), []);
  assert.equal((r.entities() as Record<string, unknown>).charge_tonight, false);
  assert.ok(r.logs.some((l) => /nothing armed on 2026-12-26 for Monday 12am–5am: it waits for Monday 10am–3pm/.test(l.msg)));
  r.end();
});

test('★★★ S1c a fault in that question costs no evening: Saturday plans the night it has, as before', async () => {
  const r = await start({ startMs: at(26, 20, 55, 17), pool: 60, env: { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0' } });
  const read = r.recorder.readNightLedger.bind(r.recorder);
  r.recorder.readNightLedger = (n: number) => { if (n === 22) throw new Error('the disk is busy'); return read(n); };
  await r.run(at(26, 22));
  assert.deepEqual(bare(story(r.effects)), ['Sat 21:30 push+card', 'Sat 21:30 spoken'], 'at the first try');
  assert.match(story(r.effects)[0], /charging to ~\d+(\.\d)?% Monday 12am–5am/);
  assert.ok(r.logs.some((l) => l.level === 'warn' && /could not be worked out \(the disk is busy\); it plans the night it has/.test(l.msg)));
  r.end();
});

test('★★ S1d the phone was not reached and the question failed in the first minute: the card that promised a charge goes with the notice, and no later one speaks of it', async () => {
  for (const say of ['true', 'false']) {
    const r = await start({ startMs: at(26, 20, 55, 17), pool: 60, env: { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0', NIGHT_CHARGE_NOTIFY_ON_HOLD: say } });
    const read = r.recorder.readNightLedger.bind(r.recorder);
    let busy = true;
    r.recorder.readNightLedger = (n: number) => { if (n === 22 && busy) throw new Error('the disk is busy'); return read(n); };
    r.channels.push = false;
    r.channels.speakers = false;
    await r.run(at(26, 21, 31));
    assert.match(story(r.effects).at(-1)!, /^Sat 21:3\d card: .*not armed/, 'what the first minute leaves standing');
    busy = false;
    r.channels.push = true;
    const from = r.now();
    await r.run(at(27, 20));
    const after = story(r.at(from));
    assert.equal(after.length, 1, `${say}: ${after.join(' // ')}`);
    assert.match(after[0]!, /push\+card: Charge plan: nothing tonight, next Monday 10am–3pm/);
    r.end();
  }
});

test('★★ S1e an arm still open for that night goes', async () => {
  const r = await start({ startMs: at(26, 20, 55, 17), pool: 60, env: { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0' } });
  writeFileSync(join(r.dir, '.night-charge-actuation.json'), JSON.stringify({
    ...emptyActuationState(), day: '2026-12-25', announcedAtMs: at(25, 21, 30), targetPct: 50, buyKwh: 20, windowStartMs: at(28, 0), windowEndMs: at(28, 5),
  }));
  await r.restart();
  assert.equal(r.mem.nightActuationMem.day, '2026-12-25', 'armed when the evening begins');
  await r.run(at(26, 22));
  assert.notEqual(r.mem.nightActuationMem.day, '2026-12-25', 'it would have been written at midnight on Monday');
  assert.ok(r.logs.some((l) => /it waits for Monday 10am–3pm/.test(l.msg) && /2026-12-25/.test(l.msg)));
  r.end();
});

test('★★ S2 the evenings the rule is for, and no other', () => {
  const w = ask()!;
  assert.deepEqual([w.windowStartMs, w.windowEndMs, w.reason], [MONDAY.startMs, MONDAY.endMs, 'it waits for Monday 10am–3pm, which is decided on Sunday evening']);
  assert.equal(standDownLead(w.reason, { baselineMinSocPct: null, cushionBasis: 'disabled' }).headline, 'No overnight charge tonight — it waits for Monday 10am–3pm, which is decided on Sunday evening.');
  assert.match(ask({ reserveNowPct: null })!.push.body, /The backup reserve stays as it is; if/);
  // The Sunday before a Monday that bills as a holiday: its night opens on Tuesday, and Monday evening decides.
  const tuesday = { startMs: phx(2027, 2, 16, 0), endMs: phx(2027, 2, 16, 5) };
  assert.equal(ask({ nowMs: phx(2027, 2, 14, 21), window: tuesday, ledger: () => [{ ...PROOF[0], plan_date: '2027-02-10' }] })?.reason, 'it waits for Tuesday 10am–3pm, which is decided on Monday evening');
  for (const [why, o] of Object.entries({
    'a margin is kept for an outage': { cfg: shadowCycleConfig('cost', 90, 4) },
    'the night is this evening\'s own': { nowMs: phx(2027, 1, 3, 21) },
    'the option asks for no daytime charge': { cfg: { ...shadowCycleConfig('cost', 90, 0), costWindow: 'overnight' as const } },
    'nothing is written': { mode: 'advisory' as const },
    'the window is pinned': { cheapPeriodPinned: true },
    'no charge was measured lately': { ledger: () => [] },
    'the proof is too old by that evening': { ledger: () => [{ ...PROOF[0], plan_date: '2026-12-12' }] },
    'summer has no such window': { nowMs: phx(2026, 7, 11, 21), window: { startMs: phx(2026, 7, 13, 0), endMs: phx(2026, 7, 13, 5) }, ledger: () => [{ ...PROOF[0], plan_date: '2026-07-10' }] },
    'there is no plan': { overnight: null },
    'the plan has no window': { overnight: { window: null } as NightChargePlan },
  })) assert.equal(ask(o), null, why);
});

test('★★★ S3 no outage cushion: the notice of an overnight charge does not say that one is covered', () => {
  const none = planOf({ socPct: 80, outageCushionHours: 0 });
  assert.deepEqual([none.cushionBasis, none.requiredExtraKwh, none.chargeTonight], ['disabled', 0, true]);
  const said = buildNightChargeMessage(none, 'charge').body;
  assert.match(said, / Nothing above the 16% reserve is held for an outage \(Outage Cushion Hours is 0\); this buy is economic \(cost mode\)\. /);
  assert.doesNotMatch(said, /covers the outage cushion|Resilience needs/);
  const kept = planOf({ socPct: 80, outageCushionHours: 4 });
  assert.deepEqual([kept.cushionBasis, kept.requiredExtraKwh], ['islanded-outage', 0]);
  assert.match(buildNightChargeMessage(kept, 'charge').body, / Resilience needs no buy tonight — the pack already covers the outage cushion; this buy is economic \(cost mode\)\. /);
});

test('★★ S4 the low is named by the day it falls on', () => {
  const p = planOf({ socPct: 80 });
  const says = (ts: number | null): string => /\(if the grid were lost\): (.*?) ~/.exec(buildNightChargeMessage({ ...p, generatedAt: NOW, minProjSocTsMs: ts }, 'charge').body)![1];
  assert.equal(says(phx(2026, 12, 22, 23, 59)), 'tomorrow’s low SoC');
  assert.equal(says(phx(2026, 12, 23, 0)), 'the low SoC through Wednesday');
  assert.equal(says(phx(2026, 12, 24, 20)), 'the low SoC through Thursday');
  for (const ts of [null, Number.NaN, Number.POSITIVE_INFINITY]) assert.equal(says(ts), 'tomorrow’s low SoC', String(ts));
});
