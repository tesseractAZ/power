/**
 * v1.228.0 — THE DAYTIME CHARGE WHEN SOMETHING GOES WRONG, END TO END, on index.ts itself (helpers/nightIndexRig.ts): a panel that refuses, that answers
 * and does nothing, or whose answer is lost; the option taken away in the middle of that; a restore that hangs into the next evening; the grid lost at ten;
 * a night left without a charge that comes to need one; an announcement only some of whose channels arrive. The days that go as announced, and those a
 * person ends, are in middayNightAndDay.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { INDEX_TEXT, story } from './helpers/nightIndexRig.js';
import { at, DAYTIME, start, bare, asKept, THE_DAY, type Rig } from './helpers/middayDay.js';

const writes = (r: Rig, from: number): string[] => story(r.at(from)).filter((l) => /^\S+ \S+ (reserve|ceiling|Charge Now) /.test(l));
const pushes = (r: Rig, from: number): string[] => story(r.at(from)).filter((l) => /^\S+ \S+ push(\+card)?: /.test(l));
const spoken = (r: Rig, from: number): string[] => story(r.at(from)).filter((l) => /^\S+ \S+ spoken: /.test(l));
const priorKept = (r: Rig) => ({ day: r.mem.nightActuationMem.day, prior: r.mem.nightActuationMem.priorReservePct });

describe('the raise was ordered and not confirmed, and the option is taken away within that half-hour', () => {
  const DROPPED = /the Tuesday 10am–3pm charge is cancelled \| .* so the Tuesday 10am–3pm charge does not run\. The raise of its reserve was ordered already and the EcoFlow cloud has not confirmed it: if the panel took it, the reserve goes back to 16%\. No charge is armed before the next evening plan\.$/;

  test('refused: it is not ordered again, and the words do not say that nothing was written', async () => {
    const r = await start();
    await r.run(at(22, 9, 59));
    r.channels.panel = 'refuses';
    await r.run(at(22, 10, 2, 40));
    assert.deepEqual(writes(r, at(22, 9)), ['Tue 10:00 reserve 50']);
    const from = r.now();
    await r.restart(20_000, {});
    r.channels.panel = 'does';
    await r.run(at(22, 21, 29));
    assert.deepEqual(writes(r, from), [], 'the order would go again every five minutes to half past ten');
    assert.deepEqual(bare(story(r.at(from))), ['Tue 10:03 push+card']);
    assert.match(story(r.at(from))[0], DROPPED);
    assert.equal(r.entities().midday_charge_recommended, false);
    asKept(r);
    r.end();
  });

  test('the answer lost, and the panel did it: found on the readings, and taken back', async () => {
    const r = await start();
    await r.run(at(22, 9, 59));
    r.channels.panel = 'answerLost';
    await r.run(at(22, 10, 0, 40));
    assert.equal(r.world.reserve, 50, 'the panel has done it');
    r.channels.panel = 'does';
    const from = r.now();
    await r.restart(15_000, {});
    await r.run(at(22, 21, 29));
    assert.deepEqual(bare(story(r.at(from))), ['Tue 10:00 push+card', 'Tue 10:02 reserve 16', 'Tue 10:04 push+card']);
    assert.match(story(r.at(from))[0], DROPPED);
    assert.match(story(r.at(from))[2], /: cancelled — reserve restored to 16% \| /);
    asKept(r);
    r.end();
  });
});

describe('orders the panel takes and does not carry out', () => {
  test('★ the raise itself: said once, and Home Assistant no longer shows a charge that does not come; one taken late is shown again', async () => {
    const shown = (r: Rig): unknown => r.entities().midday_charge_recommended;
    for (const late of [false, true]) {
      const r = await start();
      await r.run(at(22, 9, 59));
      r.channels.panel = 'ignores';
      await r.run(at(22, 10, 5));
      assert.equal(shown(r), true, 'ordered, and not given up yet');
      await r.run(at(22, 10, 25));
      const said = pushes(r, at(22, 10)).join('\n');
      assert.match(said, /did not take effect/);
      assert.equal(shown(r), false, said);
      if (late) { r.world.reserve = 50; await r.run(at(22, 10, 40)); assert.equal(shown(r), true, 'the panel has it after all'); }
      r.channels.panel = 'does';
      r.end();
    }
  });

  test('the reserve set back by hand while Charge Now is on, and its switch-off ignored: sent again, said, and not told as done', async () => {
    const r = await start();
    await r.run(at(22, 13, 50, 30));
    const from = r.now();
    r.world.reserve = 16;
    r.channels.panel = 'ignores';
    await r.run(at(22, 14, 12));
    r.channels.panel = 'does';
    await r.run(at(22, 16));
    assert.deepEqual(writes(r, from).slice(0, 4), ['Tue 13:56 Charge Now off 1,2,3', 'Tue 13:57 reserve 16', 'Tue 14:02 Charge Now off 1,2,3', 'Tue 14:08 Charge Now off 1,2,3']);
    assert.match(pushes(r, from)[0], /: ended — the reserve was set back to 16% \| .* Charge Now was ordered off at 1:56 PM; once the panel reads it off, nothing more is charged before the next evening plan\.$/);
    assert.match(pushes(r, from)[1], /^Tue 14:14 push\+card: Night-charge: force-charge stuck ON \| The Tuesday 10am–3pm charge switched force-charge/);
    assert.equal(pushes(r, from).length, 2);
    asKept(r);
    r.end();
  });

  test('the restore ignored from three o’clock through the next evening: sent every quarter of an hour, said once a stage, no night armed over it, the 16 kept', async () => {
    const r = await start();
    await r.run(at(22, 14, 59));
    r.channels.panel = 'ignores';
    const from = r.now();
    await r.run(at(22, 23, 33));
    const sent = r.at(from).filter((e) => e.kind === 'reserve');
    assert.ok(sent.every((e) => e.kind === 'reserve' && e.pct === 16), 'nothing but the restore');
    const minutes = sent.map((e) => Math.round((e.at - at(22, 15)) / 60_000));
    assert.deepEqual(minutes.slice(0, 5), [0, 5, 10, 25, 40]);
    assert.ok(minutes.slice(3).every((m, i, all) => i === 0 || m - all[i - 1] === 15), `and so on: ${minutes.join()}`);
    assert.ok(minutes.at(-1)! >= 505, 'to the last quarter of an hour');
    // 15:15 not taken; 15:30 the deadline; 16:00 the on-peak: a page each, in the daytime charge's own words.
    assert.deepEqual(bare(spoken(r, from)), ['Tue 15:15 spoken', 'Tue 15:30 spoken', 'Tue 16:00 spoken']);
    assert.match(spoken(r, from)[0], /^Tue 15:15 spoken: Critical\. The backup reserve was restored after the 10 AM to 3 PM charge but the panel did not accept it\. It is stuck at 50 percent instead of 16 percent\. Meanwhile the house can buy grid power instead of using the battery\./);
    assert.deepEqual(bare(pushes(r, from)), ['Tue 15:05 push+card', 'Tue 15:15 push+card', 'Tue 15:30 push+card', 'Tue 16:00 push+card', 'Tue 21:30 push+card']);
    assert.match(pushes(r, from)[1], / treats 50% as its floor and can buy grid power instead of discharging the pack\. .* The add-on goes on sending the restore every quarter of an hour, for up to a day after the end of the window\.$/);
    assert.match(pushes(r, from)[4], /: planned charge NOT armed tonight \| .*the panel still reads 50%\).* No daytime charge is planned for Wednesday: an earlier charge is not finished yet\.$/);
    assert.deepEqual(priorKept(r), { day: '2026-12-21', prior: 16 });
    // The panel obeys again: set back at the next of them, and both critical cards go.
    const back = r.now();
    r.channels.panel = 'does';
    await r.run(at(23, 16));
    assert.deepEqual(bare(story(r.at(back))), ['Tue 23:40 reserve 16', 'Tue 23:41 card gone: night_charge_revert_readback_failure', 'Tue 23:41 card gone: night_charge_revert_deadline']);
    asKept(r);
    r.end();
  });

  test('the restore ignored for a day: that is the end of it, said once and in the daytime charge\'s words, and the cards that promise another order go', async () => {
    const r = await start();
    await r.run(at(22, 14, 59));
    r.channels.panel = 'ignores';
    await r.run(at(23, 14, 58));
    const from = r.now();
    await r.run(at(23, 21, 20));
    const said = pushes(r, from);
    assert.equal(said.length, 1, said.join('\n'));
    assert.match(said[0], /^Wed 15:0[0-5] push\+card: Night-charge: reserve not restored \| The backup reserve was raised to 50% for the Tuesday 10am–3pm charge and has not been read back at 16% since\. .* the restore is not sent again, and the add-on starts no charge while the panel shows 50%\. /);
    const ended = story(r.at(from)).findIndex((l) => l === said[0]);
    assert.deepEqual(writes(r, from).filter((l) => story(r.at(from)).indexOf(l) > ended), [], 'nothing is ordered after it');
    assert.deepEqual(story(r.at(from)).filter((l) => /card gone/.test(l)).map((l) => l.slice(10)).sort(), ['card gone: night_charge_revert_deadline', 'card gone: night_charge_revert_readback_failure']);
    r.end();
  });

  // The owner's floor is served as restored for five minutes from the cloud's yes. An evening planned within them saw a reserve of 16, and armed over the record.
  test('the first restore the cloud accepts comes three minutes before the evening plan: the plan waits for its reading', async () => {
    for (const then of ['does', 'ignores'] as const) {
      const r = await start();
      await r.run(at(22, 14, 59));
      r.channels.panel = 'refuses';
      const three = r.now();
      await r.run(at(22, 21, 26, 10));
      assert.match(pushes(r, three).find((l) => /revert FAILING/.test(l))!, / \| After the Tuesday 10am–3pm charge, the restore of the backup reserve to 16% has failed 3 time\(s\) /);
      r.channels.panel = then;
      const from = r.now();
      await r.restart(30_000, DAYTIME); // its first order goes at once
      await r.run(at(22, 21, 50));
      assert.equal(writes(r, from)[0], 'Tue 21:27 reserve 16');
      const evening = pushes(r, from).filter((l) => !/ Charge \(Tue|stuck raised/.test(l));
      assert.equal(evening.length, 1, then);
      if (then === 'does') {
        assert.match(evening[0], /^Tue 21:30 push\+card: Charge plan: charging to ~88% Wednesday 10am–3pm/, 'read back by then: an evening like any other');
        asKept(r);
      } else {
        assert.match(evening[0], /^Tue 21:36 push\+card: Night-charge: planned charge NOT armed tonight \| .*the 2026-12-21 reserve restore was sent and has not read back \(the panel still reads 50%\)/);
        assert.equal(r.logs.filter((l) => l.at >= from && /evening plan DEFERRED/.test(l.msg)).length, 1);
        assert.deepEqual(priorKept(r), { day: '2026-12-21', prior: 16 }, 'the record that knows the 16 is not replaced');
        r.channels.panel = 'does';
        await r.run(at(22, 22, 20));
        asKept(r);
      }
      r.end();
    }
  });

  // The same with nothing else to wait for: the add-on has been up for half an hour, and the cloud says yes in the minute before the plan.
  test('…and accepted one minute before it, and not carried out: no charge is armed over the record that knows the 16', async () => {
    const r = await start();
    await r.run(at(22, 14, 59));
    r.channels.panel = 'refuses';
    await r.run(at(22, 21, 3));
    await r.restart(30_000, DAYTIME);
    await r.run(at(22, 21, 26));
    r.channels.panel = 'ignores';
    const from = r.now();
    await r.run(at(22, 21, 50));
    assert.equal(writes(r, from)[0], 'Tue 21:29 reserve 16');
    const evening = pushes(r, from).filter((l) => !/ Charge \(Tue|stuck raised/.test(l));
    assert.equal(evening.length, 1);
    assert.match(evening[0], /^Tue 21:35 push\+card: Night-charge: planned charge NOT armed tonight \| .*the 2026-12-21 reserve restore was sent and has not read back \(the panel still reads 50%\)/);
    assert.deepEqual(priorKept(r), { day: '2026-12-21', prior: 16 });
    r.end();
  });

  test('called off at noon, and the restore ignored from then on: every quarter of an hour, and at three, before the peak hours, as if it were the first', async () => {
    const r = await start();
    await r.run(at(22, 12));
    r.channels.panel = 'ignores';
    const from = r.now();
    await r.cancel();
    await r.run(at(22, 15, 27));
    const sent = r.at(from).filter((e) => e.kind === 'reserve').map((e) => Math.round((e.at - at(22, 15)) / 60_000));
    assert.deepEqual([...sent.slice(0, 4), '…', ...sent.slice(-6)], [-180, -175, -170, -155, '…', -20, -5, 0, 5, 10, 25]);
    r.end();
  });

  test("Charge Now's limit is not taken back, the next charge is armed over that, and the option goes: the panel's own limit still comes back", async () => {
    // Before the next night opens the evening is planned again, and that night's charge brings the limit back; in the morning the record does it at once.
    for (const [d, h, m, soon] of [[22, 21, 40, false], [23, 8, 0, true]] as const) {
      const r = await start();
      await r.run(at(22, 14, 21));
      r.channels.limit = 'ignores';
      await r.run(at(d, h, m));
      assert.equal(r.world.ceiling, 88);
      assert.equal(r.mem.nightActuationMem.day, '2026-12-22', 'the next evening is armed');
      assert.equal(r.mem.nightActuationMem.forceChargeCeilingPriorPct, 100, 'and still knows what the panel had');
      r.channels.limit = null;
      const from = r.now();
      await r.restart(20_000, {});
      await r.run(soon ? at(d, h, 20) : at(23, 6));
      asKept(r);
      if (soon) assert.deepEqual(writes(r, from).map((l) => l.slice(10)), ['ceiling 100']);
      else {
        // The record kept for that limit does not close the evening: tonight's charge is planned, announced and run.
        assert.match(pushes(r, from)[1], /^Tue 21:41 push\+card: Night-charge: charging to ~70\.6% tonight/);
        assert.deepEqual(writes(r, from).filter((l) => / reserve /.test(l)), ['Tue 23:00 reserve 50', 'Wed 05:00 reserve 16']);
      }
      r.end();
    }
  });
});

describe('the grid lost at ten', () => {
  test('back within the half-hour: raised then; not back: nothing is written, and the reason said is the grid', async () => {
    const late = await start();
    await late.run(at(22, 9, 58));
    late.world.grid = false;
    let from = late.now();
    await late.run(at(22, 10, 20));
    assert.deepEqual(story(late.at(from)), []);
    late.world.grid = true;
    await late.run(at(22, 15, 5));
    assert.deepEqual(bare(story(late.at(from))), ['Tue 10:21 reserve 50', 'Tue 10:22 ceiling 88', ...THE_DAY.slice(2)]);
    asKept(late);
    late.end();

    const missed = await start();
    await missed.run(at(22, 9, 58));
    missed.world.grid = false;
    from = missed.now();
    await missed.run(at(22, 11));
    missed.world.grid = true;
    await missed.run(at(22, 16));
    assert.deepEqual(story(missed.at(from)), [
      "Tue 10:30 push+card: Charge plan: today's charge did not start | Today's 10am–3pm charge did not start — the grid reads as lost. Nothing was written; the reserve stays at 16%.",
    ]);
    // The window has passed: an option taken away now has nothing left to call off.
    from = missed.now();
    await missed.restart(45_000, {});
    await missed.run(at(22, 21, 29));
    assert.deepEqual(story(missed.at(from)), []);
    asKept(missed);
    missed.end();
  });
});

describe('the charge ends short of its level', () => {
  // A car takes the battery down at two o'clock: an hour of Charge Now does not bring it back.
  const short = async (r: Rig): Promise<{ push: string; flag: unknown }> => {
    await r.run(at(22, 14));
    r.world.pool = 45;
    await r.run(at(22, 15, 10));
    return { push: pushes(r, at(22, 14))[0], flag: (await r.status()).actuation.closeFlag };
  };

  test('said in the title, with both levels, and on the card; not "completed"', async () => {
    const r = await start();
    const { push, flag } = await short(r);
    assert.match(push, /^Tue 15:01 push\+card: Charge \(Tue 10am–3pm\): fell short \(70% at the close, ~88% announced\) — reserve restored to 16% \| Charge \(Tue 10am–3pm\) fell short of the level announced: /);
    assert.match(push, /; the pool read 70% at the close, against the ~88% announced; /);
    assert.equal(flag, 'fell short (70% at the close, ~88% announced)');
    asKept(r);
    r.end();
  });

  test('no shortfall where the notice had said that the window would close before the level', async () => {
    const line = 'announcedWindowBound: chargeEndsShortOfLevel(plan),';
    assert.equal(INDEX_TEXT.split(line).length, 2);
    const r = await start({ indexText: INDEX_TEXT.replace(line, 'announcedWindowBound: true,') });
    const { push, flag } = await short(r);
    assert.match(push, /^Tue 15:01 push\+card: Charge \(Tue 10am–3pm\): reserve restored to 16% \| Charge \(Tue 10am–3pm\) completed: .*; the pool read 70% at the close; the notice said the window would close before ~88%; /);
    assert.equal(flag ?? null, null);
    asKept(r);
    r.end();
  });
});

describe('the evening cannot size the daytime charge', () => {
  const REFUSED = (why: string): RegExp => new RegExp(` No daytime charge is planned for Tuesday: ${why}\\.$`);

  test('the panel’s reading goes stale while it sizes: tried every minute; read again, an evening like any other; never, tonight’s charge from half past ten', async () => {
    for (const until of [at(21, 21, 50), Infinity]) {
      const r = await start();
      r.hooks.plan = (leg) => (leg != null && r.now() < until ? 'panelStale' : undefined);
      await r.run(at(21, 22, 45));
      const said = pushes(r, 0);
      assert.equal(said.length, 1, said.join('\n').slice(0, 300));
      if (until < Infinity) assert.match(said[0], /^Mon 21:50 push\+card: Charge plan: charging to ~88% Tuesday 10am–3pm/);
      else {
        assert.match(said[0], /^Mon 22:30 push\+card: Night-charge: charging to ~70\.6% tonight/);
        assert.match(said[0], REFUSED('the panel has not been read lately'));
      }
      assert.equal(r.logs.filter((l) => /DEFERRED .*went stale while the daytime charge was sized/.test(l.msg)).length, 1, 'logged once, not every minute');
      r.end();
    }
  });

  test('a fault costs its own evening, and not the next', async () => {
    const r = await start();
    r.hooks.plan = (leg) => { if (leg === 'cost' && r.now() < at(21, 22)) throw new Error('made-up fault'); };
    await r.run(at(22, 21, 35));
    assert.match(pushes(r, 0)[0], REFUSED('the first attempt this evening failed'));
    // The night's own charge ran, so the next evening finds a full pool: its own reason, and no word of the fault.
    assert.match(pushes(r, at(22, 21))[0], /^Tue 21:30 push\+card: .* No daytime charge is planned for Wednesday: the plan for it expects next to nothing to buy\.$/);
    r.end();
  });
});

describe('what an evening asks before it leaves the night without a charge', () => {
  const evening = async (o: Parameters<typeof start>[0]): Promise<string> => {
    const r = await start(o);
    await r.run(at(21, 21, 31));
    const line = pushes(r, 0)[0];
    r.end();
    return line;
  };

  test('a charge measured within three weeks is found there, and an older one is not', async () => {
    const measured = (plan_date: string) => ({ ledger: [{ plan_date, actuated: 1, delivered_kwh: 56.9, delivered_basis: 'source-charge', basis_complete: 1, charge_tonight: 1 }] });
    assert.match(await evening(measured('2026-12-02')), /: Charge plan: charging to ~88% Tuesday/);
    assert.match(await evening(measured('2026-11-28')), / No daytime charge is planned for Tuesday: no charge of 9 kWh or more was measured in the last 21 days\.$/);
  });

  test('an add-on that only advises: the night is recommended as ever, the daytime charge is not planned, and it says why', async () => {
    const r = await start({ env: { ...DAYTIME, NIGHT_CHARGE_MODE: 'advisory' } });
    await r.run(at(22, 16));
    assert.deepEqual(writes(r, 0), []);
    assert.equal(pushes(r, 0).length, 1);
    assert.match(pushes(r, 0)[0], /: Night-charge: charge to ~70\.6% recommended tonight .* Advisory only — .* No daytime charge is planned for Tuesday: the night charge only advises, so nothing is written to the panel\.$/);
    r.end();
  });

  test('another cheap period named in the options stands: the two do not go together', async () => {
    assert.match(await evening({ env: { ...DAYTIME, NIGHT_CHARGE_CHEAP_PERIOD: 'overnight' } }), /^Mon 21:30 push\+card: Night-charge: charging to ~70\.6% tonight/);
  });
});

describe('a night left without a charge comes to need one', () => {
  test('a car takes the pool down: one warning, with what can still be done; the charge runs as planned; the card goes with the night', async () => {
    const r = await start();
    await r.run(at(21, 23, 20));
    r.world.pool = 32;
    const from = r.now();
    await r.run(at(22, 15, 5));
    const said = pushes(r, from);
    assert.equal(said.length, 2, said.map((l) => l.slice(0, 90)).join(' / '));
    assert.match(said[0], /^Mon 23:35 push\+card: Night-charge: the outage backup has run short on a night without a charge \| Worked out again at 11:35 PM, the battery \(it reads \d+(\.\d)?%\) would not stay above the outage line until Tuesday night if the grid were lost: its lowest is projected at ~0%, and the line is ~27%\. No charge runs tonight: the Tuesday 10am–3pm charge is planned in its place\. Charge Now switched on by hand in the EcoFlow app can still lift the pool tonight; switch it off again by ~5:00 AM\.$/);
    assert.deepEqual(writes(r, from).map((l) => l.slice(10)), THE_DAY.slice(0, -1).map((l) => l.slice(10)), 'nothing is written in the night');
    await r.run(at(22, 21, 35));
    assert.deepEqual(story(r.at(from)).filter((l) => /card gone: night_charge_stood_down_need/.test(l)), ['Tue 05:00 card gone: night_charge_stood_down_need'], 'it stood beside a full battery until half past nine');
    r.end();
  });

  test('a smaller fall, with enough for a few hours at five but not for the day the evening spoke of: said, and marked on the card', async () => {
    const r = await start();
    await r.run(at(21, 21, 40));
    assert.match(pushes(r, 0)[0], / Even if the grid were lost overnight, the battery is projected to stay at or above ~32% until Tuesday night; /);
    await r.run(at(21, 22, 40));
    r.world.pool = 45; // the car took twenty points
    const from = r.now();
    await r.run(at(21, 23, 40));
    assert.equal((await r.status()).plan.requiredExtraKwh, 0, 'the plan of the night itself needs nothing: it asks for a few hours at five');
    await r.run(at(22, 9, 59));
    const said = story(r.at(from));
    assert.deepEqual(said.slice(1), ['Tue 05:00 card gone: night_charge_stood_down_need'], said.map((l) => l.slice(0, 90)).join(' / '));
    assert.match(said[0], /^Mon 23:0\d push\+card: Night-charge: the outage backup has run short .* until Tuesday night if the grid were lost: its lowest is projected at ~1\d%, and the line is ~27%\. No charge runs tonight: /);
    r.end();
  });

  test('Home Assistant or the phone away in the minute it goes: said by the plan worked out next, once', async () => {
    for (const away of [['push', 'card'], ['push']] as const) {
      const r = await start();
      await r.run(at(21, 23, 20));
      r.world.pool = 45;
      const from = r.now();
      for (const c of away) r.channels[c] = false;
      await r.run(at(21, 23, 50));
      assert.deepEqual(pushes(r, from), [], away.join());
      for (const c of away) r.channels[c] = true;
      await r.run(at(22, 9, 59));
      const said = pushes(r, from).filter((l) => / the outage backup has run short /.test(l));
      assert.deepEqual(said.map((l) => l.slice(0, 9)), ['Tue 00:05'], away.join());
      await r.run(at(22, 21, 35));
      assert.deepEqual(story(r.at(from)).filter((l) => /card gone: night_charge_stood_down_need/.test(l)).map((l) => l.slice(0, 9)), ['Tue 05:00'], away.join());
      r.end();
    }
  });

  test('the phone away all night: tried with every plan of the night, and its card goes with it all the same', async () => {
    const r = await start();
    await r.run(at(21, 23, 20));
    r.world.pool = 45;
    const from = r.now();
    r.channels.push = false;
    await r.run(at(22, 4, 40)); r.world.answers = 'offline'; // and no plan is worked out any more
    await r.run(at(22, 21, 35));
    const lines = story(r.at(from));
    const tried = lines.filter((l) => / card: .* the outage backup has run short /.test(l)).map((l) => l.slice(4, 9));
    assert.ok(tried.length > 8 && tried[0] === '23:35' && tried[1] === '00:05' && tried.at(-1)! < '05:00', tried.join());
    assert.deepEqual(lines.filter((l) => /card gone: night_charge_stood_down_need/.test(l)).map((l) => l.slice(0, 9)), ['Tue 05:00']);
    r.end();
  });

  test('the option is taken away after it was said, with the evening still open: its card goes, since tonight is planned again', async () => {
    for (const reached of [true, false]) {
      const r = await start();
      await r.run(at(21, 21, 40));
      r.world.pool = 45;
      r.channels.push = reached; // not reached, the card stands all the same
      await r.run(at(21, 22, 20));
      r.channels.push = true;
      const from = r.now();
      await r.restart(undefined, {});
      await r.run(at(21, 22, 40));
      const told = story(r.at(from));
      assert.equal(told.filter((l) => /card gone: night_charge_stood_down_need$/.test(l)).length, 1, `${reached}: ${told.map((l) => l.slice(0, 80)).join(' / ')}`);
      assert.equal(r.mem.nightActuationMem.windowKind, 'overnight', `${reached}: tonight's charge is planned`);
      r.end();
    }
  });

  const NEED = / the outage backup has run short on a night without a charge \| /;
  const GONE = /^\S+ \S+ card gone: night_charge_stood_down_need$/;
  /** The night has run short at a quarter to eleven, and that was said at five past. */
  const short = async (): Promise<Rig> => {
    const r = await start();
    await r.run(at(21, 22, 40)); r.world.pool = 45;
    await r.run(at(21, 23, 20));
    assert.equal(pushes(r, at(21, 22)).filter((l) => NEED.test(l)).length, 1, 'premise');
    assert.match(pushes(r, at(21, 22))[0], / No charge runs tonight: the Tuesday 10am–3pm charge is planned in its place\. /);
    return r;
  };

  test('★ the charge it names is called off after that, by Cancel or with the option: the card goes, and the next plan says it again with what is true now', async () => {
    for (const how of ['cancel', 'option'] as const) {
      const r = await short();
      const from = r.now();
      if (how === 'cancel') await r.cancel(); else await r.restart(undefined, {});
      await r.run(at(21, 23, 30));
      assert.equal(story(r.at(from)).filter((l) => GONE.test(l)).length, 1, `${how}: "planned in its place" stood to the next evening`);
      await r.run(at(22, 9, 59));
      const again = pushes(r, from).filter((l) => NEED.test(l));
      assert.equal(again.length, 1, `${how}: ${pushes(r, from).map((l) => l.slice(0, 90)).join(' / ')}`);
      assert.match(again[0], /^Mon 23:(2[1-9]|[34]\d) push\+card: .* No charge runs tonight: the Tuesday 10am–3pm charge planned in its place is cancelled\. /, how);
      assert.equal(r.world.reserve, 16);
      r.end();
    }
  });

  test('★ night charging is switched off after that: no evening plan comes that takes the card down, so it goes at once', async () => {
    const r = await short();
    const from = r.now();
    await r.restart(undefined, { ...DAYTIME, NIGHT_CHARGE_ADVISOR_ENABLED: 'false' });
    await r.run(at(22, 22));
    assert.deepEqual(story(r.at(from)).filter((l) => /card gone/.test(l)).map((l) => l.slice(10)), ['card gone: night_charge_stood_down_need']);
    r.end();
    // …and there is none to take down where nothing had been said.
    const quiet = await start();
    await quiet.run(at(21, 23, 20));
    const then = quiet.now();
    await quiet.restart(undefined, { ...DAYTIME, NIGHT_CHARGE_ADVISOR_ENABLED: 'false' });
    await quiet.run(at(22, 22));
    assert.deepEqual(story(quiet.at(then)).filter((l) => /card gone/.test(l)), []);
    quiet.end();
  });

  test('★ and switched on again in the same night, still short: said again, by the first plan after that', async () => {
    const r = await short();
    await r.restart(undefined, { ...DAYTIME, NIGHT_CHARGE_ADVISOR_ENABLED: 'false' });
    await r.run(at(21, 23, 30));
    const from = r.now();
    await r.restart(); // with the options of before
    await r.run(at(22, 9, 59));
    const again = pushes(r, from).filter((l) => NEED.test(l));
    assert.equal(again.length, 1, pushes(r, from).map((l) => l.slice(0, 90)).join(' / '));
    assert.match(again[0], /^Mon 23:3\d push\+card: .* No charge runs tonight: the Tuesday 10am–3pm charge is planned in its place\. /);
    r.end();
  });

  test('★ the car took less than was laid down for it: the card goes with the plan that finds the night in order, and a new fall is said again', async () => {
    const r = await short();
    const from = r.now();
    r.world.pool = 66;
    await r.run(at(22, 0, 20));
    assert.deepEqual(story(r.at(from)).filter((l) => GONE.test(l)).map((l) => l.slice(0, 9)), ['Mon 23:35']);
    assert.deepEqual(pushes(r, from), [], 'and nothing is pushed for it');
    assert.equal(r.logs.filter((l) => /the battery carries an outage again \(lowest \d+(\.\d)?%, line \d+(\.\d+)?%\): the warning is taken down/.test(l.msg)).length, 1);
    r.world.pool = 44;
    await r.run(at(22, 9, 59));
    assert.equal(pushes(r, from).filter((l) => NEED.test(l)).length, 1);
    r.end();
  });

  test('a restart in that night says it no second time, and a night that needs nothing says nothing', async () => {
    const r = await start();
    await r.run(at(21, 23, 20));
    r.world.pool = 32;
    await r.run(at(21, 23, 40));
    const from = r.now();
    await r.restart();
    await r.run(at(22, 6));
    assert.deepEqual(pushes(r, from), []);
    r.end();
    const quiet = await start();
    await quiet.run(at(21, 21, 40));
    const after = quiet.now();
    await quiet.run(at(22, 9, 59));
    assert.deepEqual(story(quiet.at(after)), []);
    quiet.end();
  });
});

describe('an announcement only some of whose channels arrive', () => {
  test('the phone or the speakers are enough, and the push still owed goes once; a spoken notice nobody confirms is not', async () => {
    for (const [push, speakers, armed] of [[false, true, true], [true, 'unconfirmed', true], [true, false, true], [false, 'unconfirmed', false]] as const) {
      const name = `push ${push}, speakers ${speakers}`;
      const r = await start();
      r.channels.push = push;
      r.channels.speakers = speakers;
      await r.run(at(21, 21, 45));
      assert.equal(r.mem.nightActuationMem.windowKind === 'super_off_peak', armed, name);
      r.channels.push = true;
      await r.run(at(21, 23, 10));
      const plan = pushes(r, 0).filter((l) => /: Charge plan: charging to ~88% Tuesday/.test(l));
      assert.equal(plan.length, 1, `${name}: ${plan.map((l) => l.slice(0, 40)).join(' / ')}`);
      const from = r.now();
      await r.run(at(22, 15, 5));
      assert.deepEqual(bare(story(r.at(from))), THE_DAY, `${name}: announced in the end, so it runs`);
      asKept(r);
      r.end();
    }
  });
});
