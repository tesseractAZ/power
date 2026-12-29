/**
 * v1.228.0 — THE DAYTIME CHARGE, END TO END: the evening job, the actuation tick, the shadow, the status and the cancel route of
 * index.ts itself, from Monday 2026-12-21 21:05 to the next afternoon, on the rig of helpers/nightIndexRig.ts. The rule, the leg and the
 * words are tested by themselves in middayEvening, middayLeg, middayAnnounce and middayCard; here is what the whole of it does.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { hm, story, INDEX_TEXT, type RigOptions } from './helpers/nightIndexRig.js';
import { at, DAYTIME, HOUR, start, bare, asKept, THE_DAY, type Rig } from './helpers/middayDay.js';
import { MIDDAY_PROOF_DAYS } from '../src/middayEvening.js';

describe('v1.228.0 — an evening that passes', () => {
  test('one notice at 21:30, nothing written overnight, the charge from ten, all of it set back at three, and the next evening planned', async () => {
    const r = await start();
    await r.run(at(22, 21, 29));
    assert.deepEqual(story(r.effects), [
      'Mon 21:30 push+card: Charge plan: charging to ~88% Tuesday 10am–3pm, about 11 kWh | Tuesday 10am–3pm, super off-peak: charging the backup pool to ~88%, about 11 kWh of grid energy expected. '
        + 'On Monday night the add-on charges nothing and leaves the backup reserve at 16%. Even if the grid were lost overnight, the battery is projected to stay at or above ~32% until Tuesday night; '
        + 'an unplanned car charge would lower that. SUPERVISED: at 10:00 AM the backup reserve is held at 50%, and Charge Now, with its limit at 88%, switches on just in time; '
        + 'all of it is set back at 3:00 PM, before the 4–7pm on-peak. Cancel from the night-charge card on the panel before 10:00 AM on Tuesday. '
        + 'Sizing basis (the islanded worst case the plan is sized on, not the expected charge): ~28.3 kWh for the daytime charge.',
      'Mon 21:30 spoken: Charge notice. Tomorrow from 10 AM to 3 PM, charging the backup pool to about 88 percent, about 11 kilowatt hours. Nothing is charged tonight. Cancel on the Power panel before 10 AM tomorrow.',
      ...THE_DAY.slice(0, -1),
      'Tue 15:01 push+card: Charge (Tue 10am–3pm): reserve restored to 16% | Charge (Tue 10am–3pm) completed: reserve held at 50%, and Charge Now switched off at ~88% at 2:20 PM (about 11 kWh expected); '
        + 'the pool read 89% at the close, against the ~88% announced; the reserve was restored to 16% at 3:00 PM, before the 4–7pm on-peak. Delivery vs plan scores in the ledger after the cycle ends.',
    ]);
    asKept(r);
    await r.run(at(22, 21, 31));
    assert.match(story(r.effects).at(-2)!, /^Tue 21:30 push\+card: Charge plan: charging to ~88% Wednesday 10am–3pm/, 'the next evening is planned as any other');
    assert.deepEqual(r.logs.filter((l) => l.level !== 'info' && l.level !== 'debug'), [], 'no warning on a day that goes as announced');
    r.end();
  });

  test('what Home Assistant and the card are served, before, during and after', async () => {
    const r = await start();
    const look = async () => {
      const s = await r.status();
      const e = r.entities();
      return {
        tonight: e.charge_tonight, buy: e.night_charge_expected_buy_kwh, role: e.night_charge_role,
        daytime: e.midday_charge_recommended, basis: e.midday_charge_basis, level: e.midday_charge_target_soc_percent,
        why: s.armStandDown ?? null, when: s.actuation?.daytimeWhen ?? null, armed: s.actuation != null && s.actuation.armedReservePct != null,
      };
    };
    await r.run(at(21, 21, 20));
    assert.equal((await look()).tonight, true, 'before the evening run: what the planner sees for tonight, as always');
    await r.run(at(21, 21, 31));
    const armed = { tonight: false, buy: null, role: null, daytime: true, basis: 'live', level: 88, when: 'Tuesday 10am–3pm' };
    const seen = await look();
    assert.deepEqual({ ...seen, why: undefined, armed: undefined }, { ...armed, why: undefined, armed: undefined });
    assert.equal(seen.why, 'the Tuesday 10am–3pm charge is planned in its place');
    await r.run(at(22, 4, 0));
    assert.deepEqual({ ...(await look()), armed: undefined }, { ...seen, armed: undefined }, 'the whole night long');
    assert.equal(r.daytimeRaise(), false);
    await r.run(at(22, 10, 3));
    assert.equal(r.daytimeRaise(), true, "for the grid's verdict: a daytime charge holds the reserve up");
    assert.deepEqual({ daytime: (await look()).daytime, level: (await look()).level, when: (await look()).when }, { daytime: true, level: 88, when: 'Tuesday 10am–3pm' });
    await r.run(at(22, 15, 3));
    const after = await look();
    assert.deepEqual({ daytime: after.daytime, level: after.level }, { daytime: false, level: null }, 'over at three');
    assert.equal(r.daytimeRaise(), false);
    r.end();
    const night = await start({ env: {} });
    await night.run(at(22, 1));
    assert.deepEqual([night.published().raised, night.daytimeRaise()], [true, false], "the night's charge is not one");
    night.end();
  });

  test("the evening's ledger row is the daytime charge's: its window, what it delivered, tonight's outage walk", async () => {
    const r = await start();
    await r.run(at(22, 23, 30));
    const row = r.row('2026-12-21');
    assert.deepEqual(
      { kind: row.window_kind, from: row.window_start_ms, to: row.window_end_ms, actuated: row.actuated, basis: row.delivered_basis, applied: row.actuation_applied_at_ms, back: row.actuation_reverted_at_ms },
      { kind: 'super_off_peak', from: at(22, 10), to: at(22, 15), actuated: 1, basis: 'source-charge', applied: at(22, 10, 0, 17), back: at(22, 15, 0, 17) });
    assert.ok(row.delivered_kwh > 9 && row.delivered_kwh < 11, `about the 10.8 kWh the plan expected: ${row.delivered_kwh}`);
    assert.deepEqual([row.backup_window_start_ms, row.backup_window_end_ms], [at(21, 23), at(22, 5)]);
    assert.ok(row.backup_cushion_trough_soc_pct > row.backup_cushion_line_soc_pct);
    assert.equal(row.arm_disposition, null);
    // The comparison's columns as on every other evening: both legs as they were sized, and that the daytime one would arm.
    assert.deepEqual(
      [row.shadow_cycle_why, row.shadow_cost_arms, row.shadow_cost_window_start_ms, row.shadow_backup_window_start_ms, row.shadow_backup_arms],
      ['midday', 1, at(22, 10), at(21, 23), 0]);
    r.end();
  });

  test('the row names the solar basis its own leg was sized on, under the evening’s selection', async () => {
    const r = await start();
    const extras = r.mem.middayRowExtras;
    const evening = { pvSelection: { pvBasis: 'cores', pvBasisRefusedBy: 'a week over its line', slots: ['a', 'b'] } };
    assert.deepEqual(extras({ socNowPct: 60, shadowPanelPvAsOfDay: '2026-12-21' }, evening).pvSelection, { pvBasis: 'panel', pvBasisRefusedBy: null, slots: ['a', 'b'] });
    assert.deepEqual(extras({ socNowPct: 60 }, evening).pvSelection, { pvBasis: 'cores', pvBasisRefusedBy: 'a week over its line', slots: ['a', 'b'] });
    assert.equal(extras({ socNowPct: 60 }, { pvSelection: { pvBasis: 'panel' } }).pvSelection.pvBasis, null, 'the evening’s panel basis is not this leg’s');
    assert.equal(extras({ socNowPct: 60, shadowPanelPvAsOfDay: '2026-12-21' }, { pvSelection: { pvBasis: 'mixed' } }).pvSelection.pvBasis, 'mixed');
    assert.deepEqual(extras({ socNowPct: 60 }, null), { socNowPct: 60 });
    r.end();
  });
});

describe('v1.228.0 — the day it runs', () => {
  test('a pool under the reserve at ten: the raise itself charges to 50 %, and Charge Now from there', async () => {
    const r = await start();
    await r.run(at(22, 9, 30));
    r.world.pool = 40;
    const from = r.now();
    await r.run(at(22, 11));
    assert.ok(r.world.pool > 49, `the pool is lifted by the reserve alone: ${r.world.pool}`);
    await r.run(at(22, 16));
    assert.deepEqual(bare(story(r.at(from))).map((l) => l.slice(10)), THE_DAY.map((l) => l.slice(10)), 'the same steps, Charge Now at its own minute');
    asKept(r);
    r.end();
  });

  test('the panel silent over ten o’clock: the charge starts late, or, after half an hour, not at all, and says so once', async () => {
    for (const answers of ['fails', 'offline', 'replay'] as const) {
      const late = await start();
      await late.run(at(22, 9, 50));
      late.world.answers = answers;
      const from = late.now();
      await late.run(at(22, 10, 20));
      if (answers !== 'replay') assert.deepEqual(bare(story(late.at(from))), [], `${answers}: nothing is written on a panel that cannot be read`);
      late.world.answers = 'new';
      await late.run(at(22, 16));
      assert.deepEqual(bare(story(late.at(from))).filter((l) => /reserve/.test(l)).map((l) => l.slice(10)), ['reserve 50', 'reserve 16'], answers);
      asKept(late);
      late.end();
    }
    for (const answers of ['fails', 'offline'] as const) {
      const missed = await start();
      await missed.run(at(22, 9, 50));
      missed.world.answers = answers;
      const from = missed.now();
      await missed.run(at(22, 10, 45));
      missed.world.answers = 'new';
      await missed.run(at(22, 16));
      const said = story(missed.at(from));
      assert.equal(said.length, 1, `${answers}: said once, and nothing written: ${said.join(' / ')}`);
      assert.match(said[0], /^Tue 10:30 push\+card: Charge plan: today's charge did not start \| Today's 10am–3pm charge did not start — .* Nothing was written/);
      asKept(missed);
      missed.end();
    }
  });

  test('the grid lost while it charges: the reserve goes back first, and nothing more is charged when the grid returns', async () => {
    const r = await start();
    await r.run(at(22, 13, 55, 30));
    const from = r.now();
    r.world.grid = false;
    await r.run(at(22, 14, 40));
    assert.equal((await r.status()).actuation.closeFlag, 'stopped (grid lost)', 'the card says how it ended');
    assert.equal(r.entities().midday_charge_recommended, false, 'it is over, though its window is open for twenty minutes more');
    r.world.grid = true;
    await r.run(at(22, 16));
    assert.deepEqual(bare(story(r.at(from))), ['Tue 13:56 reserve 16', 'Tue 13:56 Charge Now off 1,2,3', 'Tue 13:57 push+card', 'Tue 13:58 ceiling 100']);
    assert.match(story(r.at(from))[2], /: stopped \(grid lost\) — reserve restored to 16% \| .*, is restored to 16%\. Charge Now was ordered off at 1:56 PM; once the panel reads it off, nothing more is charged before the next evening plan\.$/);
    asKept(r);
    r.end();
  });

  test('the reserve set back by hand ends it; another value is left where it was put', async () => {
    for (const [h, m] of [[11, 30], [13, 50]] as const) {
      const r = await start();
      await r.run(at(22, h, m, 30));
      const from = r.now();
      r.world.reserve = 16;
      await r.run(at(22, 16));
      const said = story(r.at(from)).filter((l) => /push/.test(l));
      assert.equal(said.length, 1);
      assert.match(said[0], /: ended — the reserve was set back to 16% \|/);
      assert.ok(!story(r.at(from)).some((l) => /reserve 50|Now on/.test(l)), 'never raised again');
      asKept(r);
      r.end();
    }
    const other = await start();
    await other.run(at(22, 11, 30, 30));
    const from = other.now();
    other.world.reserve = 30;
    await other.run(at(22, 16));
    assert.deepEqual(bare(story(other.at(from))), ['Tue 11:36 push+card', 'Tue 11:36 ceiling 100'], 'no write to the reserve');
    assert.equal(other.world.reserve, 30);
    other.end();
  });
});

describe('v1.228.0 — a person, or the options, call it off', () => {
  test('a cancel at any time: before ten nothing was written; after, everything goes back within two minutes', async () => {
    for (const [when, d, h, m, then] of [
      ['in the evening', 21, 22, 0, ['card']],
      ['a minute before ten', 22, 9, 59, ['card']],
      ['once the reserve is raised', 22, 11, 0, ['reserve 16', 'ceiling 100', 'push+card']],
      ['while Charge Now is on', 22, 13, 50, ['Charge Now off 1,2,3', 'reserve 16', 'push+card', 'ceiling 100']],
    ] as const) {
      const r = await start();
      await r.run(at(d, h, m, 40));
      const from = r.now();
      assert.equal((await r.cancel()).status, 200, when);
      await r.run(at(22, 16));
      const lines = story(r.at(from));
      assert.deepEqual(bare(lines).map((l) => l.slice(10)), [...then], when);
      assert.match(lines.find((l) => /push|card/.test(l))!, h < 10 || h === 22 ? /charge is cancelled \| The charge was cancelled on the Power panel, so nothing is armed and the reserve is unchanged/ : /: cancelled — reserve restored to 16% \|/, when);
      assert.equal(r.entities().midday_charge_recommended, false, `${when}: nothing is recommended any more`);
      asKept(r);
      r.end();
    }
  });

  test('cancelled in the evening, tonight stays without a charge, and the entities and the card say so', async () => {
    const r = await start();
    await r.run(at(21, 22, 0, 40));
    await r.cancel();
    await r.run(at(22, 4));
    assert.equal((await r.status()).armStandDown, 'the Tuesday 10am–3pm charge planned in its place is cancelled');
    assert.equal(r.entities().charge_tonight, false);
    assert.equal(r.world.reserve, 16);
    r.end();
  });

  test('the option taken away: before the night window the evening is planned again; later the charge is only called off; once it runs, it runs to its end', async () => {
    const evening = await start();
    await evening.run(at(21, 22, 0, 40));
    let from = evening.now();
    await evening.restart(45_000, {});
    await evening.run(at(22, 16));
    assert.notEqual((await evening.status()).middayShadow?.live, true, 'its record goes with it');
    const lines = story(evening.at(from));
    assert.deepEqual(bare(lines).slice(0, 4), ['Mon 22:01 push+card', 'Mon 22:02 push+card', 'Mon 22:02 spoken', 'Mon 23:00 reserve 50']);
    assert.match(lines[0], /charge is cancelled \| The options no longer ask for a daytime charge .* This evening's plan is made again\.$/);
    assert.match(lines[1], /^Mon 22:02 push\+card: Night-charge: charging to ~70\.6% tonight/);
    assert.ok(!lines.some((l) => /^Tue 1[0-4]:/.test(l)), 'nothing runs in the daytime');
    const again = evening.row('2026-12-21');
    assert.deepEqual(
      [again.window_kind, again.next_recharge_ms, again.backup_window_start_ms, again.backup_window_end_ms, again.backup_cushion_trough_soc_pct, again.backup_cushion_line_soc_pct, again.backup_arm_disposition, again.arm_disposition],
      ['overnight', null, null, null, null, null, null, null], 'nothing of the daytime charge is left on its row');
    asKept(evening);
    evening.end();

    // Started in the last minute before eleven, the evening job finds its evening over: no plan is promised.
    for (const [up, promised, then] of [[at(21, 22, 58, 25), "This evening's plan is made again.", ['Mon 22:59 push+card', 'Mon 22:59 spoken', 'Mon 23:00 reserve 50']],
      [at(21, 22, 59, 5), 'No charge is armed before the next evening plan.', []]] as const) {
      const late = await start();
      await late.run(up - 60_000);
      const was = late.now();
      await late.restart(up - was, {});
      await late.run(at(21, 23, 1));
      const told = story(late.at(was));
      assert.ok(told[0].endsWith(promised), told[0]);
      assert.deepEqual(bare(told.slice(1)), [...then], hm(up));
      assert.equal((await late.status()).armStandDown ?? null, then.length > 0 ? null : 'the Tuesday 10am–3pm charge planned in its place is cancelled', hm(up));
      late.end();
    }

    const morning = await start();
    await morning.run(at(22, 8, 0, 40));
    from = morning.now();
    await morning.restart(45_000, {});
    await morning.run(at(22, 8, 5));
    assert.deepEqual([morning.entities().midday_charge_recommended, (await morning.status()).middayShadow?.live === true], [false, false], 'the record of a charge that does not come stood on the card and in Home Assistant until three');
    await morning.run(at(22, 16));
    assert.equal(story(morning.at(from)).length, 1);
    assert.match(story(morning.at(from))[0], /charge does not run and the reserve is unchanged\. No charge is armed before the next evening plan\.$/);
    assert.equal(morning.row('2026-12-21').arm_disposition, 'cancelled: the options no longer ask for a daytime charge');
    asKept(morning);
    morning.end();

    // Down from before ten to past three: the window is over, so there is nothing left to call off. That it did not run is said, with the reason.
    const over = await start();
    await over.run(at(22, 9, 50, 40));
    from = over.now();
    await over.restart(6 * HOUR + 600_000, {});
    await over.run(at(22, 21, 20));
    assert.equal(story(over.at(from)).length, 1);
    assert.match(story(over.at(from))[0], /^Tue 16:01 push\+card: Charge plan: Tuesday's charge did not start \| /);
    assert.match(over.row('2026-12-21').arm_disposition!, /^missed — /);
    over.end();

    const running = await start();
    await running.run(at(22, 12, 0, 40));
    from = running.now();
    await running.restart(45_000, {});
    await running.run(at(22, 16));
    assert.deepEqual(bare(story(running.at(from))).map((l) => l.slice(10)), THE_DAY.slice(2).map((l) => l.slice(10)));
    asKept(running);
    running.end();
  });

  test('the mode set to advisory: the charge is called off at once, and the evening, planned again, only recommends', async () => {
    const env = { ...DAYTIME, NIGHT_CHARGE_MODE: 'advisory' };
    for (const [d, h, then] of [[21, 22, ['Mon 22:01 push+card', 'Mon 22:02 push+card']], [22, 8, ['Tue 08:01 push+card']]] as const) {
      const r = await start();
      await r.run(at(d, h, 0, 40));
      const from = r.now();
      await r.restart(45_000, env);
      await r.run(at(22, 21, 20));
      const lines = story(r.at(from));
      assert.deepEqual(bare(lines), [...then], 'nothing is written, and nothing announced that nobody makes');
      assert.match(lines[0], /charge is cancelled \| The options no longer ask for a daytime charge \(.*NIGHT_CHARGE_MODE\)/);
      if (lines[1] != null) assert.match(lines[1], /^Mon 22:02 push\+card: Night-charge: charge to ~70\.6% recommended tonight /);
      asKept(r);
      r.end();
    }
  });

  test('night charging switched off: armed, nothing is ever written; once it runs, all of it goes back within two minutes, said once', async () => {
    for (const [when, d, h, m, then] of [
      ['in the evening, armed', 21, 22, 0, []],
      ['a minute before ten', 22, 9, 58, []],
      ['once the reserve is raised', 22, 11, 0, ['reserve 16', 'ceiling 100', 'push+card']],
      ['while Charge Now is on', 22, 13, 50, ['Charge Now off 1,2,3', 'reserve 16', 'push+card', 'ceiling 100']],
      ['after Charge Now has reached its level', 22, 14, 30, ['reserve 16', 'push+card']],
    ] as Array<[string, number, number, number, string[]]>) {
      const r = await start();
      await r.run(at(d, h, m, 40));
      const from = r.now();
      await r.restart(45_000, { ...DAYTIME, NIGHT_CHARGE_ADVISOR_ENABLED: 'false' });
      const back = r.now();
      await r.run(back + 60_000);
      assert.equal(r.entities().midday_charge_recommended, false, `${when}: nothing will make it`);
      await r.run(at(22, 21, 45));
      const lines = story(r.at(from));
      assert.deepEqual(bare(lines).map((l) => l.slice(10)), then, when);
      if (then.length > 0) {
        assert.ok(r.at(from).at(-1)!.at - back <= 3 * 60_000, when);
        assert.match(lines.find((l) => l.includes('push+card'))!, /the reserve, held at 50%, is restored to 16% and nothing more is charged before the next evening plan\.$/, when);
      }
      asKept(r);
      r.end();
    }
  });
});

describe('v1.228.0 — an evening the rule turns down is an evening without the option, but for one sentence', () => {
  const SENTENCE = / ?No daytime charge is planned for [^:.]+: [^.]+\./;
  const without = (l: string): string => l.replace(SENTENCE, '');
  /** Everything a night leaves behind. */
  async function whole(o: Partial<RigOptions>, before?: (r: Rig) => void) {
    const r = await start(o);
    before?.(r);
    const seen: unknown[] = [];
    for (const [d, h, m] of [[21, 21, 31], [21, 23, 5], [22, 6, 0], [22, 10, 5], [22, 15, 5]] as const) {
      await r.run(at(d, h, m, 40));
      const { daytimeWindow: _w, middayShadow: _s, middayShadowPreview: _p, ...status } = await r.status();
      const e = r.entities();
      seen.push({ status, tonight: [e.charge_tonight, e.night_charge_expected_buy_kwh, e.night_charge_role], world: { ...r.world, pool: r.world.pool.toFixed(6) } });
    }
    const row = r.row('2026-12-21');
    const out = { lines: story(r.effects), seen, row, warnings: r.logs.filter((l) => l.level === 'warn' || l.level === 'error').map((l) => l.msg) };
    r.end();
    return out;
  }

  test('no charge measured lately; a night that needs its own; a daytime charge that finds nothing to buy; a fault', async () => {
    const cases: Array<[string, Partial<RigOptions>, RegExp, ((r: Rig) => void)?]> = [
      ['no proof', { ledger: [] }, /: no charge of 9 kWh or more was measured in the last 21 days\./],
      ['a low pool', { pool: 45 }, /: an outage is covered through the day only with a charge tonight\./],
      // The backup alone lacks a few tenths of a kilowatt hour; the comparison sized after it counts on the daytime charge, and lacks nothing.
      ['a need under the smallest buy', { pool: 64 }, /: an outage is covered through the day only with a charge tonight\./],
      ['a full pool', { pool: 97, sun: 1.6 }, /: the plan for it expects next to nothing to buy\./],
      ['a fault', {}, /: the first attempt this evening failed\./, (r) => { r.hooks.plan = (leg) => { if (leg === 'cost' && r.now() < at(21, 21, 40)) throw new Error('made-up fault'); }; }],
      ['a fault in the decision', {}, /: the first attempt this evening failed\./, (r) => {
        const read = r.recorder.readNightLedger.bind(r.recorder);
        r.recorder.readNightLedger = (n: number) => { if (n === MIDDAY_PROOF_DAYS + 1 && r.now() < at(21, 21, 40)) throw new Error('made-up fault'); return read(n); };
      }],
    ];
    for (const [name, o, why, before] of cases) {
      const on = await whole(o, before);
      const off = await whole({ ...o, env: {} }, before);
      assert.equal(on.lines.filter((l) => SENTENCE.test(l)).length, 1, `${name}: the sentence is said once: ${on.lines[0]}`);
      assert.match(on.lines[0].match(SENTENCE)![0], why, name);
      assert.deepEqual(on.lines.map(without), off.lines, name);
      assert.deepEqual(on.seen, off.seen, name);
      assert.deepEqual(on.row, off.row, name);
    }
  });

  test('★ passed by the rule and refused by the record a moment later: the next minute plans the night, and the evening does not try again', async () => {
    // Nothing comes between the two in the product: a refusal there is a fault of the program, made here by hand.
    const call = 'const arm = armCycle(nightCycleView(), today, [{';
    assert.equal(INDEX_TEXT.split(call).length - 1, 1);
    const refusing = `const arm = ((...a: any[]) => { const made = (armCycle as any)(...a); return a[2][0].kind === 'super_off_peak' ? { ...made, cycle: null, refused: [{ role: 'cost', reason: 'made-up refusal' }] } : made; })(nightCycleView(), today, [{`;
    const r = await start({ indexText: INDEX_TEXT.replace(call, () => refusing) });
    await r.run(at(22, 15, 5));
    const off = await start({ env: {} });
    await off.run(at(22, 15, 5));
    const [on, night] = [story(r.effects), story(off.effects)];
    assert.match(on[0]!, /^Mon 21:31 push\+card: .* No daytime charge is planned for Tuesday: the first attempt this evening failed\./s);
    assert.ok(night.some((l) => /^Mon 23:00 reserve 50$/.test(l)));
    // Planned a minute later, with the pool a point lower: the purchase stated is another.
    const but = (l: string): string => without(l).replace(/~[\d.]+ kWh expected/, '~x kWh expected');
    assert.deepEqual(on.slice(2).map(but), night.slice(2).map(but), 'the night runs as without the option');
    assert.equal(r.logs.filter((l) => /the daytime charge was not armed \(made-up refusal\)/.test(l.msg)).length, 1, 'tried once');
    r.end(); off.end();
  });

  test('no super off-peak window the next day: nothing at all is different', async () => {
    const friday = Date.UTC(2026, 11, 19, 4, 5, 17);
    for (const startMs of [friday, Date.UTC(2026, 6, 15, 4, 5, 17)]) {
      const run = async (env: Record<string, string>) => {
        const r = await start({ startMs, env });
        await r.run(startMs + 20 * HOUR);
        const out = { lines: story(r.effects), logs: r.logs };
        r.end();
        return out;
      };
      const [on, off] = [await run(DAYTIME), await run({})];
      assert.deepEqual(on.lines, off.lines);
      assert.deepEqual(on.logs.filter((l) => !/no daytime charge in place of tonight/.test(l.msg)), off.logs);
    }
  });
});

describe('v1.228.0 — the add-on stops and starts', () => {
  test('around every step of the night and the day: the same story, said once', async () => {
    const whole = await start();
    await whole.run(at(22, 15, 10));
    const told = bare(story(whole.effects)).map((l) => l.slice(10));
    whole.end();
    const around: Array<[number, number, number]> = [
      [21, 21, 30], [21, 22, 59], [22, 4, 59], [22, 9, 59], [22, 10, 1], [22, 10, 4], [22, 13, 46], [22, 13, 48], [22, 14, 20], [22, 14, 22], [22, 14, 59], [22, 15, 1],
    ];
    for (let k = 0; k < 6; k++) {
      const r = await start();
      for (const [d, h, m] of around) {
        await r.run(at(d, h, m, 20 + 10 * k));
        await r.restart(30_000);
      }
      await r.run(at(22, 15, 12));
      assert.deepEqual(bare(story(r.effects)).map((l) => l.slice(10)), told, `stopped ${20 + 10 * k} s into each of those minutes`);
      asKept(r);
      r.end();
    }
  });

  // The one wait between the two is for the card of a push that failed: armed on the speakers alone. The push is still owed then, and nothing else says so.
  test('between the record of the charge and the latch of the evening: not planned again, not spoken again, the push still owed goes once, tonight still stands down', async () => {
    const r = await start();
    r.hooks.basis = 'planning'; // tonight's plan is made on the panel's own solar readings
    r.channels.push = false;
    await r.run(at(21, 21, 30, 40));
    const NIGHT_BASIS = { basis: 'planning', asOfDay: '2026-12-21', windowStartMs: at(21, 23), windowEndMs: at(22, 5) };
    assert.deepEqual(r.mem.nightChargeLatchMem.pv, NIGHT_BASIS, 'premise');
    const kinds = (what: RegExp): string[] => story(r.effects).filter((l) => what.test(l));
    const SPOKEN = /^Mon \S+ spoken: /;
    const PUSHED = /^Mon \S+ push(\+card)?: /;
    assert.deepEqual([kinds(SPOKEN).length, kinds(PUSHED).length], [1, 0]);
    const sized = r.planCalls.filter((c) => c.leg != null).length;
    unlinkSync(join(r.dir, '.night-charge-latch.json'));
    await r.restart();
    await r.run(at(21, 21, 40));
    r.channels.push = true;
    await r.run(at(22, 4));
    assert.deepEqual([kinds(SPOKEN).length, kinds(PUSHED).length], [1, 1]);
    assert.match(kinds(PUSHED)[0], /^Mon 21:\d\d push(\+card)?: Charge plan: charging to ~88% Tuesday 10am–3pm, about 11 kWh \| Tuesday 10am–3pm, super off-peak: .* Cancel from the night-charge card on the panel before 10:00 AM on Tuesday\./);
    assert.equal(r.planCalls.filter((c) => c.leg != null).length, sized, 'its legs are not sized again');
    assert.equal((await r.status()).armStandDown, 'the Tuesday 10am–3pm charge is planned in its place');
    assert.deepEqual(r.mem.nightChargeLatchMem.pv, NIGHT_BASIS, 'the plans that watch the night are made on the evening\'s readings, after the restart too');
    const from = r.now();
    await r.run(at(22, 16));
    assert.deepEqual(bare(story(r.at(from))), THE_DAY);
    r.end();
  });

  test('down over ten o’clock for an hour: not started, and said; down from noon to half past three: set back at once', async () => {
    const late = await start();
    await late.run(at(22, 9, 50));
    let from = late.now();
    await late.restart(HOUR);
    await late.run(at(22, 16));
    assert.equal(story(late.at(from)).length, 1);
    assert.match(story(late.at(from))[0], /charge did not start — no write was issued in the 30 minutes after the window opened, and the add-on has been running only since 10:50 AM\. Nothing was written/);
    asKept(late);
    late.end();

    const out = await start();
    await out.run(at(22, 12));
    from = out.now();
    await out.restart(3.5 * HOUR);
    await out.run(at(22, 16));
    assert.deepEqual(bare(story(out.at(from))), ['Tue 15:31 reserve 16', 'Tue 15:31 ceiling 100', 'Tue 15:32 push+card']);
    // Read half an hour after the close: said as what it is, and no close of a charge that fell short.
    assert.match(story(out.at(from))[2], /: Charge Now did not run — reserve restored to 16% \| .*; the pool reads \d+% now, past the window's close, against the ~88% announced; /);
    asKept(out);
    out.end();
  });
});

describe('v1.228.0 — what was not announced is not armed', () => {
  test('the phone comes back after a quarter of an hour: armed then, and not before', async () => {
    const r = await start();
    r.channels.push = false;
    r.channels.speakers = false;
    await r.run(at(21, 21, 45, 40));
    assert.equal((await r.status()).actuation?.daytimeWhen, undefined);
    assert.ok(story(r.effects).every((l) => /^Mon 21:\d\d card: Night-charge: the Tuesday 10am–3pm charge is not armed yet \|/.test(l)));
    r.channels.push = true;
    r.channels.speakers = true;
    await r.run(at(22, 15, 10));
    assert.deepEqual(bare(story(r.at(at(21, 21, 46)))), ['Mon 21:46 push+card', 'Mon 21:46 spoken', ...THE_DAY]);
    r.end();
  });

  test('no way to say it all evening: no charge, tonight or tomorrow', async () => {
    const r = await start();
    r.channels.push = false;
    r.channels.speakers = false;
    await r.run(at(22, 16));
    assert.match(story(r.effects).at(-1)!, /^Mon 23:00 card: Night-charge: the Tuesday 10am–3pm charge did not arm \| .* nothing is armed and the reserve is unchanged\.$/);
    assert.equal(r.entities().midday_charge_recommended, false);
    asKept(r);
    r.end();
  });
});
