/**
 * nightFaultsEndToEnd.test.ts — v1.227.0: whole nights through index.ts itself (helpers/nightIndexRig.ts: its start-up block, its timers and its two
 * routes, on a made-up panel, cloud, phone and set of speakers, with the clock set by hand). What the release changes, seen from outside, and what it
 * must leave as it was:
 *   · night charging switched off during a charge: the reserve, Charge Now and the panel's own Charge Now limit all go back, with one message;
 *   · a value a person has set since is never written over by a restore that comes late, or with night charging off, nor taken for one of ours;
 *   · a charge that never starts is said once, with what is known of why;
 *   · a write whose confirmation was lost is told by the panel's own reading, on the way up and on the way down.
 * The decisions one by one: reserveUndoFeatureOff.test.ts, chargeCycle.test.ts, ownerFloorAttribution.test.ts, and below for the two rules that have no
 * other home. Mutants: scripts/mutate-hold-faults.mjs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { HOUR, MIN, OPTIONS, hm, rig, settle, story } from './helpers/nightIndexRig.js';

const { armOpenItem, coerceActuationState, decideActuation, emptyActuationState, nightUndone, restoreTaken } = await import('../src/nightChargeActuator.js');
const { ceilingUndoDue } = await import('../src/chargeCycle.js');
const { classifyChange } = await import('../src/settingsDrift.js');
const { actuationBannerState, neverHeldLead } = await import('../../web/src/cards/nightChargeText.js');
type BannerTextActuation = import('../../web/src/cards/nightChargeText.js').BannerTextActuation;

const START = Date.UTC(2026, 11, 22, 4, 5, 17); // Monday 2026-12-21 21:05:17 in Phoenix
/** A clock time of that night: from noon on the Monday, before it the Tuesday. */
const at = (h: number, m = 0, s = 0): number => Date.UTC(2026, 11, 22, (h >= 12 ? h - 24 : h) + 7, m, s);
const DAY = 24 * HOUR;
const SWITCHED_OFF = { ...OPTIONS, NIGHT_CHARGE_ADVISOR_ENABLED: 'false' };
type Rig = Awaited<ReturnType<typeof rig>>;

/** One night on a pool of 20 %: charged to about 71 % by an ordinary run. What happened after the evening's notice, up to 09:30. */
async function night(walk: (r: Rig) => Promise<void>, look: (r: Rig, happened: string[]) => void, o: { pool?: number; reserve?: number } = {}): Promise<void> {
  const r = await rig({ startMs: START, pool: 20, ...o });
  try {
    await walk(r);
    await r.run(at(9, 30));
    look(r, story(r.effects).filter((l) => !l.startsWith('Mon 21:30')));
  } finally { r.end(); await settle(); }
}
/** Nothing of ours is left on the panel, and nothing is published as if it were. */
function back(r: Rig): void {
  assert.deepEqual([r.world.reserve, r.world.ceiling, r.world.chargeNow], [16, 100, [false, false, false]]);
  assert.deepEqual(r.published(), { raised: false, floor: 16, hold: null });
}
const device = (l: string): boolean => /(?:reserve|ceiling) \d+$|Charge Now (?:on|off) /.test(l);
const said = (happened: string[]): string[] => happened.filter((l) => !device(l));

test('★★★ an ordinary night, for comparison: up at the open, charged to the target, everything back at the close, one message', async () => {
  let during: unknown = null;
  await night(async (r) => { await r.run(at(2)); during = r.published(); }, (r, happened) => {
    assert.deepEqual(happened.filter(device), [
      'Mon 23:00 reserve 50', 'Mon 23:01 ceiling 80', 'Tue 03:18 Charge Now on 1,2,3', 'Tue 04:28 Charge Now off 1,2,3', 'Tue 04:30 ceiling 100', 'Tue 05:00 reserve 16',
    ]);
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.match(said(happened)[0]!, /^Tue 05:01 push\+card: Night-charge: reserve restored to 16% \| /);
    back(r);
  });
  const p = during as { raised: boolean; floor: number; hold: { targetPct: number; priorPct: number } };
  assert.deepEqual([p.raised, p.floor, p.hold.targetPct, p.hold.priorPct], [true, 16, 50, 16], 'the raise is ours, and the owner\'s floor is the one before it');
});

test('★★★ switched off under the raise, before the force charge: the reserve and the panel\'s Charge Now limit go back on the first tick, one message', async () => {
  await night(async (r) => { await r.run(at(23, 20)); await r.restart(45_000, SWITCHED_OFF); }, (r, happened) => {
    assert.deepEqual(happened.filter(device), ['Mon 23:00 reserve 50', 'Mon 23:01 ceiling 80', 'Mon 23:21 reserve 16', 'Mon 23:21 ceiling 100']);
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.match(said(happened)[0]!, /^Mon 23:23 push\+card: Night-charge: cancelled — reserve restored to 16% \| .* the reserve, raised to 50%, is restored to 16% and nothing more is charged tonight\.$/);
    back(r);
  });
});

test('★★★ switched off while the force charge runs: Charge Now off, the reserve back, then the limit, one message', async () => {
  await night(async (r) => { await r.run(at(3, 40)); await r.restart(45_000, SWITCHED_OFF); }, (r, happened) => {
    assert.deepEqual(happened.filter(device).slice(2), [
      'Tue 03:18 Charge Now on 1,2,3', 'Tue 03:41 Charge Now off 1,2,3', 'Tue 03:41 reserve 16', 'Tue 03:43 ceiling 100',
    ]);
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    back(r);
  });
});

test('★★ switched off after an abort has set the reserve back, before the panel has shown it: the night ended by the outage, not by the switch', async () => {
  await night(async (r) => { await r.run(at(1)); r.world.grid = false; await r.run(at(1, 2)); await r.restart(45_000, SWITCHED_OFF); }, (r, happened) => {
    assert.deepEqual(happened.filter(device), ['Mon 23:00 reserve 50', 'Mon 23:01 ceiling 80', 'Tue 01:01 reserve 16', 'Tue 01:01 ceiling 100']);
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.match(said(happened)[0]!, /grid/i);
    assert.deepEqual(r.logs.filter((l) => /switched off \(NIGHT/.test(l.msg)), [], 'nothing was left to take back');
    assert.equal((r.mem.nightActuationMem as { cancelled: boolean }).cancelled, false);
    back(r);
  });
});

test('★★★ switched off, and the host down over the close: taken back when it is up again; more than a day later nothing is touched', async () => {
  await night(async (r) => { await r.run(at(2)); await r.restart(6 * HOUR, SWITCHED_OFF); }, (r, happened) => {
    assert.deepEqual(happened.filter(device).slice(2), ['Tue 08:01 reserve 16', 'Tue 08:01 ceiling 100']);
    back(r);
  });
  await night(async (r) => { await r.run(at(2)); await r.restart(28 * HOUR, SWITCHED_OFF); await r.run(at(2) + 31 * HOUR); }, (r, happened) => {
    assert.deepEqual(happened.filter(device).slice(2), [], 'whose 50 and 80 these are is not known after a day');
    assert.deepEqual([r.world.reserve, r.world.ceiling], [50, 80]);
    // ★ And nothing is said of the reserve but what the panel reads: the runway would else count on a floor of 16 for good, no tick ever ending the record.
    assert.deepEqual(r.published(), { raised: false, floor: 50, hold: null });
    assert.equal(r.logs.filter((l) => /within a day of its window's close: with night charging switched off nothing more is written to the reserve, which reads 50%/.test(l.msg)).length, 1, 'said in the log, once');
    assert.deepEqual(said(happened).map((l) => l.split(' | ')[0]!.slice(10)), ['push+card: Night-charge: reserve not restored'], 'and as a notification: it used to be the log alone');
  });
});

/** The restore orders sent from `from` on, "HH:MM". */
const restores = (happened: string[]): string[] => happened.filter((l) => / reserve 16$/.test(l)).map((l) => l.slice(4, 9));
const left = (pct: number): RegExp => new RegExp(`push\\+card: Night-charge: reserve set to ${pct}% outside the add-on \\| .* leaves it at ${pct}% and writes nothing more to it for this charge\\.$`);

test('★★★ a reserve a person has set is not written over: not with night charging switched off, not by a restore that comes late', async () => {
  let stuckScenes = 0;
  for (const [what, theirs, orders, walk] of [
    ['off; set before the switch-off', 20, [], async (r) => { await r.run(at(23, 18, 30)); r.world.reserve = 20; await r.run(at(23, 20)); await r.restart(45_000, SWITCHED_OFF); }],
    ['off; set while the cloud refuses the restore', 30, ['23:20', '23:25', '23:30'], async (r) => {
      await r.run(at(23, 19)); r.channels.panel = 'refuses'; await r.restart(45_000, SWITCHED_OFF);
      await r.run(at(23, 31)); r.world.reserve = 30; await r.run(at(0, 5)); r.channels.panel = 'does';
    }],
    ['off; set while the host was down over the close', 30, [], async (r) => { await r.run(at(2)); r.world.reserve = 30; await r.restart(6 * HOUR, SWITCHED_OFF); }],
    ['off; the cloud repeats the answer of before the switch-off for three minutes', 20, [], async (r) => {
      await r.run(at(1)); r.world.reserve = 20; r.world.answers = 'replay'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 4)); r.world.answers = 'new';
    }],
    // The undo waits for a reading; switched on again before one came, the night it had ended was restored blind.
    ['off, and on again before the panel could be read; set in between', 30, [], async (r) => {
      await r.run(at(0, 59)); r.world.answers = 'offline'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 30)); r.world.reserve = 30;
      await r.run(at(2)); await r.restart(45_000, OPTIONS); await r.run(at(3)); r.world.answers = 'new';
    }],
    ['off, and on again within the pause after the raise; set in between', 30, [], async (r) => {
      await r.run(at(23, 2)); await r.restart(30_000, SWITCHED_OFF); await r.run(at(23, 4)); r.world.reserve = 30; await r.run(at(23, 4, 10)); await r.restart(30_000, OPTIONS);
    }],
    ['on; set while the host was down over the close', 30, [], async (r) => { await r.run(at(4, 40)); r.world.reserve = 30; await r.restart(3 * HOUR); }],
    ['on; set while the cloud refuses the restore', 30, ['05:00', '05:05', '05:10', '05:15', '05:20'], async (r) => {
      await r.run(at(4, 55)); r.channels.panel = 'refuses'; await r.run(at(5, 20, 30)); r.world.reserve = 30; await r.run(at(5, 45)); r.channels.panel = 'does';
    }],
  ] as Array<[string, number, string[], (r: Rig) => Promise<void>]>) {
    await night(walk, (r, happened) => {
      assert.deepEqual(restores(happened), orders, `${what}: none over theirs`);
      assert.equal(r.world.reserve, theirs, what);
      assert.match(said(happened).at(-1)!, left(theirs), `${what}: said once it has stood for five minutes`);
      assert.deepEqual(r.published(), { raised: false, floor: theirs, hold: null }, `${what}: and theirs is the floor`);
      assert.equal(r.world.ceiling, 100, `${what}: the panel's Charge Now limit was ours all the same`);
      // "The write retries every few minutes", critical, beside the message that nothing more is written.
      const stuck = happened.some((l) => l.includes('Night-charge: reserve revert FAILING'));
      assert.equal(happened.filter((l) => l.endsWith('card gone: night_charge_revert_failure')).length, stuck ? 1 : 0, `${what}: the critical card about it goes`);
      stuckScenes += stuck ? 1 : 0;
    });
  }
  assert.equal(stuckScenes, 2, 'the two scenes in which the cloud refuses the restore three times');
  // The control: with nobody there, the late restore goes on the first tick.
  await night(async (r) => { await r.run(at(4, 40)); await r.restart(3 * HOUR); }, (r, happened) => { assert.deepEqual(restores(happened), ['07:41']); back(r); });
});

test('★★★ switched off, the cloud refusing: the panel\'s Charge Now limit is sent until it is back, or until it reads a value that is not ours', async () => {
  const refusedFor = (minutes: number, meanwhile: (r: Rig) => void = () => {}) => async (r: Rig) => {
    await r.run(at(1)); r.channels.panel = 'refuses'; await r.restart(45_000, SWITCHED_OFF);
    await r.run(at(1, 10)); meanwhile(r); await r.run(at(1, minutes)); r.channels.panel = 'does';
  };
  const limits = (happened: string[]): string[] => happened.slice(2).filter((l) => / ceiling \d+$/.test(l)).map((l) => l.slice(4));
  await night(refusedFor(30), (r, happened) => {
    assert.deepEqual(limits(happened), ['01:01 ceiling 100', '01:07 ceiling 100', '01:22 ceiling 100', '01:37 ceiling 100'], 'the two tries of a night, then every quarter of an hour');
    back(r);
  });
  await night(refusedFor(30, (r) => { r.world.ceiling = 95; }), (r, happened) => {
    assert.deepEqual(limits(happened), ['01:01 ceiling 100', '01:07 ceiling 100'], '★ a limit set by hand since');
    assert.deepEqual([r.world.reserve, r.world.ceiling], [16, 95]);
  });
});

test('★★★ orders that never landed, and the same reserve set by a person the next noon: theirs, with night charging on and off', async () => {
  const noon = at(5) + 7 * HOUR;
  for (const off of [false, true]) {
    await night(async (r) => {
      await r.run(at(22, 50)); r.channels.panel = 'refuses'; await r.run(at(2));
      if (off) await r.restart(45_000, SWITCHED_OFF);
      await r.run(noon); r.channels.panel = 'does'; r.world.reserve = 50;
      await r.run(noon + 4 * HOUR);
    }, (r, happened) => {
      assert.deepEqual(happened.filter(device), ['Mon 23:00 reserve 50', 'Mon 23:05 reserve 50', 'Mon 23:10 reserve 50', 'Mon 23:15 reserve 50', 'Mon 23:20 reserve 50', 'Mon 23:25 reserve 50'], `off ${off}`);
      assert.equal(r.world.reserve, 50, '★ taken for the night\'s write, it was set back to 16 within two minutes');
      assert.deepEqual(r.published(), { raised: false, floor: 50, hold: null }, '★ and the runway counts on it');
    });
  }
});

test('★★★ the grid back before the abort\'s order was confirmed: the night goes on, whatever became of that order', async () => {
  for (const [what, walk] of [
    ['refused', async (r) => { r.channels.panel = 'refuses'; r.world.grid = false; await r.run(at(1, 7)); r.world.grid = true; r.channels.panel = 'does'; }],
    ['done, its answer lost', async (r) => { r.channels.panel = 'answerLost'; r.world.grid = false; await r.run(at(1, 1, 30)); r.world.grid = true; r.channels.panel = 'does'; }],
    ['refused, and a person at the old value an hour later', async (r) => {
      r.channels.panel = 'refuses'; r.world.grid = false; await r.run(at(1, 7)); r.world.grid = true; r.channels.panel = 'does'; await r.run(at(2)); r.world.reserve = 16;
    }],
  ] as Array<[string, (r: Rig) => Promise<void>]>) {
    await night(async (r) => { await r.run(at(1)); await walk(r); }, (r, happened) => {
      assert.ok(restores(happened)[0]!.startsWith('01:0') && restores(happened).at(-1) === '05:00', `${what}: the abort's, then the close's own: ${restores(happened)}`);
      assert.equal(happened.filter((l) => /Charge Now on 1,2,3$/.test(l)).length, 1, `${what}: and the force charge between them`);
      assert.match(said(happened).at(-1)!, /^Tue 05:01 push\+card: Night-charge: reserve restored to 16% \| .* force-charge reached ~70\.6%/, what);
      back(r);
    });
  }
});

test('★★ switched off in the evening, before anything was written: nothing is written, nothing is said, and the card shows no write armed', async () => {
  const days: unknown[] = [];
  const day = async (r: Rig): Promise<void> => { days.push(((await r.status()) as { actuation: { day: string | null } }).actuation.day); };
  await night(async (r) => { await r.run(at(22)); await day(r); await r.restart(45_000, SWITCHED_OFF); await day(r); await r.run(at(23, 10)); await day(r); }, (r, happened) => {
    assert.deepEqual(happened, []);
    back(r);
  });
  assert.deepEqual(days, ['2026-12-21', null, null], '"Supervised write armed" stood there until half past eleven');
});

test('★★ switched off within seconds of the raise: the restore keeps the write path\'s five minutes from the raise, which the restart had made it forget', async () => {
  await night(async (r) => { await r.run(at(23, 0, 30)); await r.restart(45_000, SWITCHED_OFF); }, (r, happened) => {
    assert.deepEqual(happened.filter(device), ['Mon 23:00 reserve 50', 'Mon 23:06 reserve 16'], 'sent a minute behind the raise, it could have been carried out ahead of it');
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.deepEqual(r.logs.filter((l) => /switched off \(NIGHT|REVERTED/.test(l.msg)).map((l) => l.msg), [
      'night-charge: switched off (NIGHT_CHARGE_ADVISOR_ENABLED) with the 2026-12-21 reserve write on record: it is taken back once the panel reads 50%.',
      'night-charge: reserve REVERTED to 16% for 2026-12-21 (night charging is switched off).',
    ], 'nobody pressed Cancel');
    back(r);
  });
});

test('★★★ the cloud refuses the start: said once, half an hour after the open, and nothing more all night', async () => {
  await night(async (r) => { await r.run(at(22, 50)); r.channels.panel = 'refuses'; }, (r, happened) => {
    assert.deepEqual(happened.filter(device), ['Mon 23:00 reserve 50', 'Mon 23:05 reserve 50', 'Mon 23:10 reserve 50', 'Mon 23:15 reserve 50', 'Mon 23:20 reserve 50', 'Mon 23:25 reserve 50'], 'for the half hour');
    assert.deepEqual(said(happened), [
      'Mon 23:34 push+card: Charge plan: tonight\'s charge has not started | Tonight\'s 11pm–5am charge has not started: the EcoFlow cloud did not confirm the reserve write, and the panel '
      + 'reads 16%. If the panel comes to read 50% after all, the charge goes ahead until 5:00 AM, and then the reserve is taken back. If this repeats, check the SHP2 cloud link.',
    ]);
    back(r);
  });
});

test('★★★ a charge that starts after all: the card that said it had not is taken down, and the night is told as any other', async () => {
  let shown: unknown[] = [];
  await night(async (r) => {
    await r.run(at(22, 50)); r.channels.panel = 'refuses'; await r.run(at(23, 40, 30));
    const s = (await r.status()) as { mode: string; plan: { window: { endMs: number } }; actuation: BannerTextActuation };
    shown = [neverHeldLead(s.actuation, s.mode, r.now(), s.plan.window.endMs)?.headline];
    r.channels.panel = 'does'; r.world.reserve = 50; // carried out late
    await r.run(at(23, 45));
    const t = (await r.status()) as typeof s;
    shown.push(neverHeldLead(t.actuation, t.mode, r.now(), t.plan.window.endMs), r.row('2026-12-21').arm_disposition);
  }, (r, happened) => {
    assert.deepEqual(happened.slice(6).map((l) => l.split(' | ')[0]), [
      "Mon 23:34 push+card: Charge plan: tonight's charge has not started", 'Mon 23:41 card gone: night_charge_missed_apply_cost', 'Mon 23:42 ceiling 80',
      'Tue 03:18 Charge Now on 1,2,3', 'Tue 04:28 Charge Now off 1,2,3', 'Tue 04:30 ceiling 100', 'Tue 05:00 reserve 16', 'Tue 05:01 push+card: Night-charge: reserve restored to 16%',
    ]);
    back(r);
  });
  assert.deepEqual(shown, ['The charge has not started.', null, 'read back late — the EcoFlow cloud had not confirmed the reserve write'], 'and the web card leads with the plan again');
});

test('★★★ off and on again before the panel could be read: the restore waits for a reading, but no longer than to the close', async () => {
  await night(async (r) => {
    await r.run(at(0, 59)); r.world.answers = 'replay'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(2)); await r.restart(45_000, OPTIONS);
    await r.run(at(4, 59)); assert.equal(r.world.reserve, 50, 'nobody can say whose it is'); await r.run(at(5, 2)); assert.equal(r.world.reserve, 16, 'as on any night');
    await r.run(at(8)); r.world.answers = 'new';
  }, (r, happened) => { assert.deepEqual(happened.filter((l) => l.includes('reserve ') && device(l)), ['Mon 23:00 reserve 50', 'Tue 05:00 reserve 16']); back(r); });
  const s = { switchedOffAtMs: at(1), windowEndMs: at(5), nextOnPeakStartMs: null };
  assert.deepEqual([nightUndone(s, at(5) - 1, true), nightUndone(s, at(5), true), nightUndone({ ...s, switchedOffAtMs: null }, at(2), true), nightUndone({ ...s, windowEndMs: null }, at(2), true)],
    [true, false, false, false]);
  assert.deepEqual([nightUndone(s, at(9), false), nightUndone({ ...s, switchedOffAtMs: null, windowEndMs: null }, at(9), false)], [true, true], 'switched off, always');
});

test('★★★ off and on again before anything was raised: the night goes on, or it is said why it did not', async () => {
  const banner = async (r: Rig) => { const a = ((await r.status()) as { actuation: BannerTextActuation & { day: string | null } }).actuation; return a.day == null ? null : actuationBannerState(a, '23:00'); };
  const seen: unknown[] = [];
  // The raise refused, off for four minutes, the cloud well two minutes later.
  await night(async (r) => {
    r.channels.panel = 'refuses'; await r.run(at(23, 3)); await r.restart(20_000, SWITCHED_OFF); await r.run(at(23, 7)); seen.push(await banner(r));
    await r.restart(20_000, OPTIONS); await r.run(at(23, 9)); seen.push(await banner(r)); r.channels.panel = 'does';
  }, (r, happened) => {
    assert.deepEqual(happened.filter((l) => /reserve \d+$|Charge Now on/.test(l)).filter((l) => !/refused/.test(l)).slice(-3).map((l) => l.replace(/ \d\d:\d\d /, ' ')), ['Mon reserve 50', 'Tue Charge Now on 1,2,3', 'Tue reserve 16'], happened.join('\n'));
    assert.deepEqual(said(happened).map((l) => l.split(' | ')[0]!.slice(4)), ['05:01 push+card: Night-charge: reserve restored to 16%'], 'told as an ordinary night');
    assert.equal((r.mem.nightActuationMem as { switchedOffAtMs: number | null }).switchedOffAtMs, null, 'nothing of the switch stays on it');
    back(r);
  });
  assert.deepEqual(seen, [
    { text: 'Cancelled — the EcoFlow cloud did not confirm the reserve write; if the panel reads it after all, it is taken back within a minute.', settled: true, cancel: null },
    { text: 'Supervised write armed — reserve → 50% at 23:00.', settled: false, cancel: 'Cancel tonight' },
  ]);
  // What the log says of a raise that was not confirmed: taken back if it landed, unless the panel has shown by then that it did not.
  for (const [off, logged] of [[at(23, 12), 1], [at(23, 40), 0]] as const) await night(async (r) => { r.channels.panel = 'refuses'; await r.run(off); await r.restart(45_000, SWITCHED_OFF); }, (r) => {
    assert.equal(r.logs.filter((l) => l.msg.includes('not confirmed: it is taken back if the panel shows that it landed')).length, logged, hm(off));
  });
  // The cloud not well before the half hour is over: said as after any other start.
  await night(async (r) => { r.channels.panel = 'refuses'; await r.run(at(23, 3)); await r.restart(20_000, SWITCHED_OFF); await r.run(at(23, 7)); await r.restart(20_000, OPTIONS); }, (r, happened) => {
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.match(said(happened)[0]!, /^Mon 23:3\d push\+card: Charge plan: tonight's charge has not started \| .* has not started: the EcoFlow cloud did not confirm the reserve write, and the panel reads 16%\. /);
    back({ ...r, world: { ...r.world, ceiling: 100 } } as Rig);
  });
  // Switched on again when it is too late: the switch is the reason, not a stop of the add-on, which ran all the time; and not one of an hour before.
  const DID = 'did not start — ';
  for (const [what, walk, when, reason] of [
    ['until the next noon', async (r) => { await r.run(at(21, 45)); await r.restart(45_000, SWITCHED_OFF); await r.run(at(11, 30)); await r.restart(45_000, OPTIONS); await r.run(at(11, 45)); }, 'Tue 11:3', 'night charging was switched off until 11:30 AM'],
    ['until a quarter to midnight', async (r) => { await r.run(at(21, 45)); await r.restart(45_000, SWITCHED_OFF); await r.run(at(23, 45)); await r.restart(45_000, OPTIONS); }, 'Mon 23:4', 'night charging was switched off until 11:45 PM'],
    ['for five minutes, and the host down over the open', async (r) => { await r.run(at(21, 45)); await r.restart(45_000, SWITCHED_OFF); await r.run(at(21, 50)); await r.restart(45_000, OPTIONS); await r.run(at(22)); await r.restart(100 * MIN, OPTIONS); }, 'Mon 23:4', 'no write was issued in the 30 minutes after the window opened, and the add-on has been running only since 11:40 PM'],
  ] as Array<[string, (r: Rig) => Promise<void>, string, string]>) await night(walk, (r, happened) => {
    assert.equal(said(happened).length, 1, `${what}: ${said(happened).join('\n')}`);
    assert.ok(said(happened)[0]!.startsWith(when) && said(happened)[0]!.includes(DID + reason + '. Nothing was written'), `${what}: ${said(happened)[0]}`);
    assert.deepEqual(happened.filter(device), [], what);
    back(r);
  });
  // On again before the open: an ordinary night.
  await night(async (r) => { await r.run(at(21, 45)); await r.restart(45_000, SWITCHED_OFF); await r.run(at(22, 40)); await r.restart(45_000, OPTIONS); }, (r, happened) => {
    assert.deepEqual([restores(happened), said(happened).length], [['05:00'], 1]); back(r);
  });
});

test('★★★ a restore that the panel never took is sent every quarter of an hour, and quicker again at the close: after a cancel and with night charging off too', async () => {
  for (const [what, walk] of [
    ['off, and on again', async (r) => { await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 30)); r.channels.panel = 'does'; await r.run(at(2)); await r.restart(45_000, OPTIONS); }],
    ['off', async (r) => { await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 30)); r.channels.panel = 'does'; }],
    ['a cancel', async (r) => { await r.cancel(); await r.run(at(1, 30)); r.channels.panel = 'does'; }],
  ] as Array<[string, (r: Rig) => Promise<void>]>) await night(async (r) => { await r.run(at(1)); r.channels.panel = 'ignores'; await walk(r); }, (r, happened) => {
    const orders = r.effects.filter((e) => /reserve 16/.test(JSON.stringify(e))).length;
    assert.equal(r.world.reserve, 16, `${what}: ${orders} ${happened.join('\n')}`);
    // The panel does what it is told again from 01:30: the next order comes within a quarter of an hour (v1.228.0; it was five o'clock).
    assert.match(restores(happened).at(-1)!, /^01:(3\d|4[0-6])$/, `${what}\n${happened.join('\n')}`);
    assert.deepEqual(happened.filter((l) => /card gone: night_charge_revert/.test(l)).map((l) => l.replace(/:\d\d /, ': ')), ['Tue 01: card gone: night_charge_revert_readback_failure'], `${what}: back, and no card says that it is stuck`);
  });
  // Not taken at the close either: three orders there within ten minutes, and it is said by the page of half an hour later. A day after the close nothing is sent.
  await night(async (r) => { await r.run(at(1)); r.channels.panel = 'ignores'; await r.cancel(); }, (r, happened) => {
    assert.equal(r.world.reserve, 50); assert.ok(said(happened).some((l) => /^Tue 05:3\d .*reserve still raised/.test(l)), said(happened).join('\n'));
    const sent = r.logs.filter((l) => l.msg.includes('re-issuing 16%')).map((l) => `${hm(l.at).slice(4, 9)} ${/\(([^)]*)\)\.$/.exec(l.msg)?.[1]}`);
    assert.deepEqual(sent.filter((l) => !/every quarter of an hour/.test(l)), ['01:05 retry 1/2', '01:10 retry 2/2', '05:00 again, at the close of the window', '05:05 retry 1/2', '05:10 retry 2/2']);
    const slow = sent.filter((l) => /every quarter of an hour/.test(l)).map((l) => l.slice(0, 5));
    assert.deepEqual([slow.slice(0, 3), slow.filter((t) => t > '05').slice(0, 3)], [['01:25', '01:40', '01:55'], ['05:25', '05:40', '05:55']], sent.join('\n'));
    assert.equal(said(happened).filter((l) => /reserve stuck raised/.test(l)).length, 1, 'that it is stuck is said once, and the page of 05:30 follows');
  });
  // The page of 05:30 says what follows: the add-on back at 05:24, or the panel not read since two o'clock.
  for (const [what, walk, words] of [
    ['down over the close', async (r) => { await r.restart(204 * MIN, OPTIONS); await r.run(at(5, 32)); r.channels.panel = 'does'; }, 'The add-on keeps retrying the restore.'],
    ['no reading over the close', async (r) => { r.world.answers = 'offline'; await r.run(at(6)); r.world.answers = 'new'; r.channels.panel = 'does'; }, 'The add-on sends the restore if the panel still reads the raised reserve once it reports again.'],
  ] as Array<[string, (r: Rig) => Promise<void>, string]>) await night(async (r) => { await r.run(at(1)); r.channels.panel = 'ignores'; await r.cancel(); await r.run(at(2)); await walk(r); }, (r, happened) => {
    const page = said(happened).filter((l) => /^Tue 05:3\d push/.test(l));
    assert.ok(page.length === 1 && page[0]!.includes(words), `${what}\n${said(happened).join('\n')}`);
    assert.equal(r.world.reserve, 16, what);
  });
  const s = { ...emptyActuationState(), day: '2026-12-21', targetPct: 50, priorReservePct: 16, windowStartMs: at(23), windowEndMs: at(5), appliedAtMs: at(23), applyVerifiedAtMs: at(23, 1), cancelled: true, revertedAtMs: at(1), revertRetries: 2, revertReadbackEscalated: true, revertLastAttemptMs: at(4, 50) };
  const o = (reads: number) => ({ mode: 'auto', writeReady: true, vitalsRed: false, socCoherent: true, currentReservePct: reads, gridPresent: true, reserveReadAtMs: null }) as unknown as Parameters<typeof decideActuation>[2];
  assert.deepEqual([at(4, 59), at(5), at(5) + DAY, at(5) + DAY + 1].map((t) => decideActuation(s, t, o(50)).kind), ['none', 'retryRevert', 'retryRevert', 'none']);
  assert.notEqual(decideActuation(s, at(5), o(30)).kind, 'retryRevert', 'over our own value only');
});

test('★★★ v1.228.0 a restore the panel never carries out, and its Charge Now limit neither: ordered for a day, the last order and the end said, no night armed over it; back, the cards go', async () => {
  const r = await rig({ startMs: START, pool: 20 });
  try {
    await r.run(at(4)); r.channels.limit = 'ignores';
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 20) + DAY);
    const orders = (what: string): string[] => story(r.effects).filter((l) => l.endsWith(what)).map((l) => l.slice(0, 9));
    for (const what of [' reserve 16', ' ceiling 100']) {
      const all = orders(what);
      assert.ok(all.length > 95 && all.at(-1)! >= 'Wed 04:45' && all.at(-1)! <= 'Wed 05:00', `${what}: ${all.length} orders, ${all.slice(0, 5)} … ${all.slice(-3)}`);
    }
    // In the log: that it goes on, at the second order; and which one is the last.
    const warned = r.logs.filter((l) => l.level === 'warn' && /force-charge ceiling/.test(l.msg)).map((l) => [hm(l.at).slice(0, 9), /— LAST attempt/.test(l.msg)]);
    assert.deepEqual(warned, [[orders(' ceiling 100')[1], false], [orders(' ceiling 100').at(-1), true]]);
    const after = story(r.effects).filter((l) => l.startsWith('Wed 05') && !device(l));
    assert.deepEqual(after.filter((l) => l.includes('card gone')).map((l) => l.slice(10)).sort(), ['card gone: night_charge_revert_deadline', 'card gone: night_charge_revert_readback_failure'], 'no card goes on saying that it is sent');
    const push = after.filter((l) => l.includes('push'));
    assert.equal(push.length, 1, after.join('\n'));
    const ordered = r.effects.filter((e) => e.kind === 'reserve').at(-1)!.at, ended = r.effects.filter((e) => e.kind === 'push' && e.at > at(5) + DAY).at(-1)!.at;
    assert.ok(ended - ordered >= 5 * MIN && ended - at(5) - DAY <= 6 * MIN, `the last order goes ${hm(ordered)}, and has its time to be read back: ${hm(ended)}`);
    assert.match(push[0]!, /^Wed 05:0[0-5] push\+card: Night-charge: reserve not restored \| .* the restore is not sent again, and the add-on starts no charge while the panel shows 50%\. If the EcoFlow app still shows 50%, set it to 16% there\. /);
    assert.equal(story(r.effects).filter((l) => /^Tue 21:30 push\+card: Night-charge: planned reserve hold NOT armed tonight \| .*the panel still reads 50%/.test(l)).length, 1);
    const banner = async () => actuationBannerState(((await r.status()) as { actuation: BannerTextActuation }).actuation, null).text;
    assert.match(await banner(), /^Not restored — .* and a day after its window nothing more is written to it\. Set it in the EcoFlow app if it still reads 50%\.$/);
    assert.notEqual(armOpenItem(r.mem.nightActuationMem, 50), null);
    // Set back in the EcoFlow app: nothing is ordered, the last card goes, and the next evening is free.
    const from = r.now();
    r.channels.panel = 'does'; r.channels.limit = null; r.world.reserve = 16;
    await r.run(at(6) + DAY);
    const then = story(r.at(from)).map((l) => l.slice(10));
    assert.ok(then.includes('card gone: night_charge_undo_ended') && then.every((l) => l.startsWith('card gone: ')), then.join());
    assert.equal(armOpenItem(r.mem.nightActuationMem, 16), null);
    assert.doesNotMatch(await banner(), /Not restored/);
  } finally { r.end(); await settle(); }
});

const changed = (key: string, from: string | number, to: string | number) => ({ key: `Smart Home Panel 2 · ${key}`, from, to });
test('★★★ v1.228.0 the settings watch on a day of repeated orders: the add-on\'s restore is its own at whatever hour the panel carries it out, and a change somebody makes is reported', async () => {
  const says = (r: Rig, ...c: Parameters<typeof changed>) => classifyChange(changed(...c), r.mem.driftActuatorContext(r.now()));
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(8, 5)); r.channels.panel = 'does';
    await r.run(at(8, 14));
    assert.equal(r.world.reserve, 16);
    assert.equal(says(r, 'backupReserveSoc', 50, 16), 'own-write', 'three hours after the first order, a minute or three after the last');
    await r.run(at(8, 40));
    assert.equal(says(r, 'backupReserveSoc', 16, 50), 'external');
  }, (r) => back(r));
  const ON = ['ch1ForceCharge', 'FORCE_CHARGE_OFF', 'FORCE_CHARGE_ON'] as const;
  await night(async (r) => {
    await r.run(at(22, 50)); r.channels.limit = 'ignores';
    await r.run(at(23, 5));
    assert.deepEqual([says(r, ...ON), says(r, 'foceChargeHight', 100, 80)], ['panel-side', 'own-write'], 'after the orders of an ordinary night: as ever');
    await r.run(at(1, 30));
    assert.deepEqual([says(r, ...ON), says(r, 'foceChargeHight', 100, 60), says(r, 'foceChargeHight', 100, 80)], ['external', 'external', 'own-write']);
  }, (r) => back(r));
});

test('★★★ v1.228.0 a limit somebody sets after the panel had taken the night\'s is written over once, as before, and not every quarter of an hour', async () => {
  await night(async (r) => {
    await r.run(at(0)); assert.equal(r.world.ceiling, 80); r.world.ceiling = 100;
    await r.run(at(0, 20)); assert.equal(r.world.ceiling, 80); r.world.ceiling = 100;
  }, (r, happened) => {
    assert.deepEqual(happened.filter((l) => l.endsWith(' ceiling 80')).map((l) => l.slice(0, 9)), ['Mon 23:01', 'Tue 00:01'], happened.join('\n'));
    assert.ok(!happened.some((l) => l.includes('Charge Now on')), 'and Charge Now never runs past a level nobody announced');
    back(r);
  });
});

test('★★★ v1.228.0 a reserve the owner sets through the add-on while a restore is still being sent: that value is the one restored, the raised one too', async () => {
  const sent = (r: Rig): string[] => story(r.at(at(7, 5))).filter((l) => / reserve \d+$/.test(l)).map((l) => l.slice(4));
  for (const pct of [50, 40]) await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(7, 2)); r.channels.panel = 'does';
    await r.run(at(7, 6)); assert.equal((await r.setReserve(pct)).status, 200);
  }, (r) => {
    assert.deepEqual([r.world.reserve, sent(r)], [pct, [`07:06 reserve ${pct}`]], 'it was ordered back to 16 at ten past seven');
    assert.deepEqual(r.published(), { raised: false, floor: pct, hold: null });
  });
  // Not carried out either: it is that value that is sent again.
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(7, 6)); assert.equal((await r.setReserve(40)).status, 200);
    await r.run(at(8)); r.channels.panel = 'does';
  }, (r) => { assert.equal(r.world.reserve, 40); assert.ok(sent(r).length > 3 && sent(r).every((l) => l.endsWith(' reserve 40')), sent(r).join()); });
  // An ordinary morning: the record of the night is closed, and stays as it was.
  await night(async (r) => { await r.run(at(7)); assert.equal((await r.setReserve(30)).status, 200); }, (r) => {
    assert.equal(r.world.reserve, 30); assert.equal(r.mem.nightActuationMem.priorReservePct, 16);
  });
});

test('★★★ v1.228.0 a reserve somebody sets while the cloud does not answer, minutes before one of the orders of that day: the order waits for an answer, and what they set stays', async () => {
  for (const [answers, from, set] of [['fails', at(5, 36, 10), at(5, 36, 40)], ['replay', at(5, 37, 10), at(5, 37, 40)]] as const) await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(from); r.world.answers = answers;
    await r.run(set); r.world.reserve = 30; r.channels.panel = 'does';
    await r.run(at(5, 44)); r.world.answers = 'new';
  }, (r, happened) => {
    assert.deepEqual([r.world.reserve, restores(happened)], [30, ['05:00', '05:05', '05:10', '05:25']], `${answers}\n${happened.join('\n')}`);
  });
});

test('★★ a value set by hand in the last minutes before a restore is overwritten, as before, but nobody is told that it stays', async () => {
  await night(async (r) => { await r.run(at(4, 55, 30)); r.world.reserve = 30; }, (r, happened) => {
    assert.ok(said(happened).length === 1 && /^Tue 05:0[12] push\+card: Night-charge: reserve restored to 16%/.test(said(happened)[0]!), said(happened).join('\n'));
    assert.deepEqual(restores(happened), ['05:00']);
    back(r);
  });
  // A panel that takes more than a minute over the order: at 05:01 it still reads the 30 % first seen at 04:56, and that is no second sighting.
  await night(async (r) => {
    await r.run(at(4, 55, 30)); r.world.reserve = 30;
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 1, 40)); r.channels.panel = 'does'; r.world.reserve = 16;
  }, (r, happened) => {
    assert.ok(said(happened).length === 1 && /^Tue 05:0[234] push\+card: Night-charge: reserve restored to 16%/.test(said(happened)[0]!), said(happened).join('\n'));
    assert.deepEqual(restores(happened), ['05:00']);
    back(r);
  });
});

test('★★★ an add-on started shortly before the evening job lets last night close first: a plan made at once could arm nothing', async () => {
  const evening = async (upAt: number, walk: (r: Rig) => void, until = at(23, 5) + DAY): Promise<{ told: string[]; writes: string[]; deferred: number; r: Rig }> => {
    const r = await rig({ startMs: START, pool: 20 });
    try {
      await r.run(at(4, 40)); walk(r); await r.restart(upAt - r.now()); await r.run(until);
      const tue = story(r.effects).filter((l) => /^Tue 2[123]/.test(l));
      return { told: said(tue).filter((l) => l.includes('push')).map((l) => l.split(' | ')[0]!), writes: tue.filter(device), deferred: r.logs.filter((l) => l.msg.includes('the add-on has just started; retrying')).length, r };
    } finally { r.end(); await settle(); }
  };
  // A person's 30, which the late restore leaves alone after five minutes; and our own raise, whose restore has to go and be read back.
  const theirs = await evening(at(21, 27) + DAY, (r) => { r.world.reserve = 30; });
  assert.deepEqual([theirs.told, theirs.writes, theirs.deferred], [
    ['Tue 21:33 push+card: Night-charge: reserve set to 30% outside the add-on', 'Tue 21:34 push+card: Night-charge: charging to ~70.6% tonight (~34.6 kWh)'],
    ['Tue 23:00 reserve 50', 'Tue 23:01 ceiling 80'], 1,
  ], 'settled, then announced and armed');
  const ours = await evening(at(21, 29, 40) + DAY, () => {});
  assert.deepEqual([ours.told, ours.writes, ours.deferred], [
    ['Tue 21:31 push+card: Night-charge: charging to ~70.6% tonight (~12.2 kWh)'], ['Tue 21:30 reserve 16', 'Tue 23:00 reserve 50', 'Tue 23:01 ceiling 80'], 1,
  ]);
  const later = await evening(at(21, 41) + DAY, () => {});
  assert.deepEqual([later.told, later.writes], [['Tue 21:43 push+card: Night-charge: charging to ~70.6% tonight (~11.8 kWh)'], ['Tue 21:42 reserve 16', 'Tue 23:00 reserve 50', 'Tue 23:01 ceiling 80']]);
  // One that does not close: the evening says so ten minutes after the start, and at once on an add-on that has been running.
  const refusing = (r: Rig): void => { r.channels.panel = 'refuses'; };
  for (const [upAt, saidAt, deferred] of [[at(21, 25) + DAY, 'Tue 21:35', 1], [at(12) + DAY, 'Tue 21:30', 0], [at(22, 25) + DAY, 'Tue 22:30', 1]] as const) {
    const stuck = await evening(upAt, refusing);
    assert.deepEqual([stuck.told.filter((l) => l.includes('charge NOT armed')), stuck.deferred], [[`${saidAt} push+card: Night-charge: planned charge NOT armed tonight`], deferred]);
    assert.ok(stuck.writes.every((l) => l.endsWith(' reserve 16')), stuck.writes.join());
  }
});

test('★★ the card of a charge that did not start goes with the next evening\'s plan, not before', async () => {
  const r = await rig({ startMs: START, pool: 20 });
  try {
    await r.run(at(22, 50)); r.channels.panel = 'refuses';
    await r.run(at(21, 29) + 24 * HOUR);
    const gone = () => story(r.effects).filter((l) => l.includes('card gone'));
    assert.deepEqual(gone(), []);
    r.channels.panel = 'does';
    await r.run(at(22) + 24 * HOUR);
    assert.deepEqual(gone(), ['Tue 21:30 card gone: night_charge_missed_apply_cost'], 'it said "tonight\'s" through every night after it');
    await r.run(at(22) + 48 * HOUR);
    assert.equal(gone().length, 1, 'once');
  } finally { r.end(); await settle(); }
});

test('★★ it goes with a cancel, and with night charging switched off: it says that the charge can still go ahead', async () => {
  for (const [what, walk] of [
    ['cancelled', async (r) => { await r.run(at(23, 40)); assert.equal((await r.cancel()).status, 200); }],
    ['switched off', async (r) => { await r.run(at(23, 40)); await r.restart(45_000, SWITCHED_OFF); }],
    ['switched off the next morning', async (r) => { await r.run(at(8)); await r.restart(45_000, SWITCHED_OFF); }],
  ] as Array<[string, (r: Rig) => Promise<void>]>) {
    await night(async (r) => { await r.run(at(22, 50)); r.channels.panel = 'refuses'; await walk(r); }, (r, happened) => {
      assert.equal(happened.filter((l) => l.endsWith('card gone: night_charge_missed_apply_cost')).length, 1, `${what}: once\n${happened.join('\n')}`);
      back(r);
    });
  }
  // The next evening ends it however it ends: a hold nobody is told of, a plan that could not be made, a cancel before the charge was announced.
  for (const [what, env, walk] of [
    ['a hold, not said', { ...OPTIONS, NIGHT_CHARGE_NOTIFY_ON_HOLD: 'false' }, async (r) => { r.world.pool = 100; }],
    ['no plan', OPTIONS, async (r) => { r.hooks.plan = () => null; }],
    ['cancelled between two attempts to announce it', OPTIONS, async (r) => {
      r.channels.push = false; r.channels.speakers = false; await r.run(at(21, 32) + 24 * HOUR); assert.equal((await r.cancel()).status, 200); r.channels.push = true;
    }],
  ] as Array<[string, Record<string, string>, (r: Rig) => Promise<void>]>) {
    const r = await rig({ startMs: START, pool: 20, env });
    try {
      await r.run(at(22, 50)); r.channels.panel = 'refuses'; await r.run(at(5, 10)); r.channels.panel = 'does'; await r.run(at(21, 29) + 24 * HOUR);
      const gone = () => story(r.effects).filter((l) => l.endsWith('card gone: night_charge_missed_apply_cost')).length;
      assert.equal(gone(), 0, what); await walk(r); await r.run(at(22, 45) + 24 * HOUR); assert.equal(gone(), 1, `${what}\n${story(r.effects).join('\n')}`);
    } finally { r.end(); await settle(); }
  }
  // Where none was put up, none is taken down.
  await night(async (r) => { await r.run(at(22, 50)); await r.cancel(); await r.restart(45_000, SWITCHED_OFF); }, (_r, happened) => { assert.deepEqual(happened, []); });
});

test('★★ off and on again with the cloud refusing: the panel\'s Charge Now limit is sent on until it is back, but not over one set by hand', async () => {
  const limits = (happened: string[]): string[] => happened.filter((l) => l.includes('ceiling 100')).map((l) => l.slice(4, 9));
  const offAndOn = async (r: Rig): Promise<void> => { await r.run(at(1)); r.channels.panel = 'refuses'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 20)); await r.restart(45_000, OPTIONS); };
  await night(async (r) => { await offAndOn(r); await r.run(at(2)); r.channels.panel = 'does'; }, (r, happened) => { assert.deepEqual(limits(happened), ['01:01', '01:07', '01:22', '01:37', '01:52', '02:07']); back(r); });
  // Of this night only the limit was outstanding: refused at the end of the charge, and the reserve went back at the close.
  await night(async (r) => {
    await r.run(at(4, 29)); r.channels.panel = 'refuses'; await r.run(at(4, 50)); r.channels.panel = 'does'; await r.run(at(6)); r.channels.panel = 'refuses';
    await r.restart(45_000, SWITCHED_OFF); await r.run(at(6, 5)); await r.restart(45_000, OPTIONS); await r.run(at(6, 30)); r.channels.panel = 'does';
  }, (r) => back(r));
  await night(async (r) => { await offAndOn(r); await r.run(at(1, 50)); r.world.ceiling = 95; r.channels.panel = 'does'; }, (r) => { assert.deepEqual([r.world.reserve, r.world.ceiling], [16, 95]); });
});

test('★★ the card of a cancelled charge whose restore waits says for what: for a reading, or for the pause after the raise', async () => {
  const seen: unknown[] = [];
  const text = async (r: Rig) => { seen.push(actuationBannerState(((await r.status()) as { actuation: BannerTextActuation }).actuation, null).text); };
  await night(async (r) => {
    await r.run(at(0, 59)); r.world.answers = 'offline'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(1, 20)); await text(r);
    r.world.answers = 'new'; await r.run(at(1, 30)); await text(r);
  }, (r) => back(r));
  await night(async (r) => { // over a value it does not write over: seen for less than five minutes, then for longer
    await r.run(at(0, 59)); await r.restart(45_000, SWITCHED_OFF); r.world.reserve = 30; await r.run(at(1, 3)); await text(r); await r.run(at(1, 12)); await text(r);
  }, (r) => { assert.equal(r.world.reserve, 30); });
  await night(async (r) => { await r.run(at(23, 2)); await r.cancel(); await text(r); await r.run(at(23, 5, 30)); await r.run(at(23, 10)); await text(r); }, (r) => back(r));
  await night(async (r) => { await r.run(at(2)); await r.cancel(); await text(r); }, (r) => back(r));
  assert.deepEqual(seen, [
    'Cancelled — the reserve goes back to 16% once the panel can be read.', 'Completed — reserve restored to 16%.',
    'Cancelled — the reserve reads 30%, which this charge did not set: it is left alone once it has stood for 5 minutes.',
    "The reserve was set to 30% outside the add-on — tonight's write no longer holds it.",
    'Cancelled — the reserve goes back to 16% within about 5 minutes.', 'Completed — reserve restored to 16%.',
    'Cancelled — the applied write reverts within a minute.',
  ]);
});

test('★★★ switched off and never set back: a day after the close that is said once, the cards that promise another try go, and so does the promise on the page', async () => {
  const banner = async (r: Rig) => { const a = ((await r.status()) as { actuation: BannerTextActuation & { day: string | null } }).actuation; return a.day == null ? null : actuationBannerState(a, null); };
  const ENDED = { text: 'Not restored — the panel has not read the reserve back at 16%, and with night charging switched off nothing more is written to it. Set it in the EcoFlow app if it still reads 50%.', settled: false, cancel: null };
  const seen: unknown[] = [];
  await night(async (r) => { // the cloud takes no order for a day
    await r.run(at(1)); r.channels.panel = 'refuses'; await r.restart(45_000, SWITCHED_OFF); await r.run(at(4, 58) + DAY); seen.push((await banner(r))?.text);
    await r.run(at(5, 5) + DAY); seen.push(await banner(r)); await r.restart(45_000, SWITCHED_OFF); await r.run(at(7) + DAY); seen.push(await banner(r));
    r.world.reserve = 16; await r.run(at(7, 5) + DAY); seen.push(await banner(r));
  }, (_r, happened) => {
    const last = said(happened).filter((l) => l.startsWith('Wed'));
    assert.deepEqual(last.map((l) => l.split(' | ')[0]!.slice(10)).sort(), ['card gone: night_charge_revert_deadline', 'card gone: night_charge_revert_failure', 'push+card: Night-charge: reserve not restored'], last.join('\n'));
    assert.match(last.find((l) => l.includes('push+card'))!, /^Wed 05:0[01] push\+card: [^|]+ \| The backup reserve was raised to 50% for the 2026-12-21 night charge and has not been read back at 16% since\. Its window ended more than a day ago: as long as night charging stays switched off, nothing more is written to the reserve\. If the EcoFlow app still shows 50%, set it to 16% there\. /);
  });
  assert.deepEqual(seen, ['Cancelled — the EcoFlow cloud has not confirmed the restore of the reserve to 16%.', ENDED, ENDED, null]);
  // The add-on down for a day, and what the panel reads by then: a value set since is not reported, and what is not read at once is given ten minutes.
  for (const [what, during, when] of [
    ['set back by hand meanwhile', (r) => { r.world.reserve = 16; }, null],
    ['the panel not read for five minutes, then at 16', (r) => { r.world.reserve = 16; r.world.answers = 'offline'; }, null],
    ['the panel not read at all', (r) => { r.world.answers = 'offline'; }, /^Wed 06:1[01] push\+card: Night-charge: reserve not restored \| /],
  ] as Array<[string, (r: Rig) => void, RegExp | null]>) {
    await night(async (r) => {
      await r.run(at(2)); during(r); await r.restart(28 * HOUR, SWITCHED_OFF); await r.run(at(6, 6) + DAY);
      if (when == null) r.world.answers = 'new';
      await r.run(at(7) + DAY);
    }, (_r, happened) => {
      const last = said(happened);
      if (when == null) assert.deepEqual(last, [], what); else { assert.equal(last.length, 1, what); assert.match(last[0]!, when, what); }
    });
  }
});

test('★★★ v1.228.0 the add-on is down from the night to a day after its close: the restore goes out then, and its end is said only once none of its orders is left', async () => {
  const over = (l: string): boolean => /reserve not restored/.test(l);
  // The panel does what it is told: one order, one message.
  await night(async (r) => { await r.run(at(2)); await r.restart(28 * HOUR); await r.run(at(7) + DAY); }, (r, happened) => {
    assert.deepEqual(happened.filter((l) => l.startsWith('Wed') && device(l)).filter((l) => /reserve/.test(l)).map((l) => l.slice(10)), ['reserve 16']);
    const pushes = said(happened).filter((l) => l.includes('push'));
    assert.equal(pushes.length, 1, `"not restored, and the restore is not sent again" went out a minute before it: ${pushes.join('\n')}`);
    assert.match(pushes[0]!, /^Wed 06:0\d push\+card: Night-charge: .*reserve restored to 16% \| /);
    back(r);
  });
  // It takes the orders and does nothing: three of them, the last with its five minutes, then the alarm that says so, and that it was the last. One message, not two.
  const stuck = (l: string): boolean => /reserve stuck raised/.test(l);
  let page = '';
  await night(async (r) => {
    await r.run(at(2)); r.channels.panel = 'ignores'; await r.restart(28 * HOUR);
    await r.run(at(12) + 2 * DAY);
    page = actuationBannerState(((await r.status()) as { actuation: BannerTextActuation }).actuation, null).text;
  }, (r, happened) => {
    const orders = r.effects.filter((e) => e.kind === 'reserve' && e.at > at(6) + DAY).map((e) => e.at);
    const alarms = r.effects.flatMap((e) => (e.kind === 'push' && stuck(e.msg.title) ? [{ at: e.at, body: e.msg.body }] : []));
    assert.deepEqual([orders.length, alarms.length, happened.filter((l) => l.includes('push') && over(l)).length], [3, 1, 0], happened.join('\n'));
    const [alarm] = alarms;
    assert.ok(alarm!.at - orders[2]! >= 5 * MIN && alarm!.at - orders[2]! <= 7 * MIN, `${orders.map(hm)} / ${hm(alarm!.at)}`);
    assert.match(alarm!.body, /after 2 re-issues\. .* The restore is not sent again, and the add-on starts no charge while the panel shows 50%\.$/);
    assert.equal(happened.filter((l) => /spoken: .*stuck at 50 percent/.test(l)).length, 1);
    assert.match(page, /^Not restored — .*nothing more is written to it/);
    const later = story(r.effects.filter((e) => e.at > alarm!.at)).filter((l) => l.startsWith('Wed'));
    assert.ok(later.every((l) => /card gone|Charge plan|Night-charge: planned/.test(l)), `nothing is ordered after it: ${later.join('\n')}`);
  });
  // The same with nobody to be reached in that minute: the end is said on its own then, by the quarter of an hour after they are back.
  await night(async (r) => {
    await r.run(at(2)); r.channels.panel = 'ignores'; await r.restart(28 * HOUR);
    await r.run(at(6, 10) + DAY); r.channels.card = false; r.channels.push = false;
    await r.run(at(7) + DAY); r.channels.card = true; r.channels.push = true;
    await r.run(at(11) + DAY);
  }, (_r, happened) => {
    assert.deepEqual(happened.filter((l) => l.startsWith('Wed') && l.includes('push') && (over(l) || stuck(l))).map((l) => [l.slice(0, 7), over(l)]), [['Wed 07:', true]], happened.join('\n'));
  });
});

test('★★ v1.228.0 the end was said with the panel not read, and it reads again after that, still raised: the alarm that the restore does not take says it all, on the one card left', async () => {
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 10, 30)); r.world.answers = 'offline';
    await r.run(at(6) + DAY); r.world.answers = 'new';
    await r.run(at(8) + DAY);
  }, (_r, happened) => {
    const wed = happened.filter((l) => l.startsWith('Wed') && !device(l)).map((l) => l.slice(0, l.includes(' | ') ? l.indexOf(' | ') : 90));
    assert.deepEqual(wed.filter((l) => l.includes('push')).map((l) => l.replace(/\d push/, '# push')), ['Wed 05:0# push+card: Night-charge: reserve not restored', 'Wed 06:0# push+card: Night-charge: reserve stuck raised'], happened.join('\n'));
    assert.equal(wed.filter((l) => /^Wed 06:0\d card gone: night_charge_undo_ended$/.test(l)).length, 1, wed.join('\n'));
  });
  // The phone is away at that alarm: that nothing more is sent is said once more, when it is back.
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 10, 30)); r.world.answers = 'offline';
    await r.run(at(6) + DAY); r.world.answers = 'new'; r.channels.push = false;
    await r.run(at(6, 40) + DAY); r.channels.push = true;
    await r.run(at(8) + DAY);
  }, (r, happened) => {
    const heard = r.effects.filter((e) => e.kind === 'push' && e.at > at(4) + DAY).map((e) => (e.kind === 'push' ? `${hm(e.at).slice(0, 8)} ${e.msg.title}` : ''));
    assert.deepEqual(heard, ['Wed 05:0 Night-charge: reserve not restored', 'Wed 06:4 Night-charge: reserve not restored'], happened.join('\n'));
  });
});

test('★ v1.228.0 the reserve is moved and put back in the very minutes in which the restore is given up: that is said once', async () => {
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(4, 59, 10) + DAY); r.world.reserve = 30;
    await r.run(at(5, 1, 10) + DAY); r.world.reserve = 50;
    await r.run(at(7) + DAY);
  }, (_r, happened) => {
    assert.deepEqual(happened.filter((l) => l.startsWith('Wed') && l.includes('push')).map((l) => l.slice(0, 55)), ['Wed 05:02 push+card: Night-charge: reserve not restored'], happened.join('\n'));
  });
});

test('★★★ v1.228.0 the end of a restore is told once somebody can be reached, and until then no card goes on saying that it is sent', async () => {
  for (const [what, away] of [['Home Assistant away', ['card', 'push']], ['the phone away', ['push']]] as Array<[string, Array<'card' | 'push'>]>) {
    const r = await rig({ startMs: START, pool: 20 });
    try {
      await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
      await r.run(at(4, 58) + DAY);
      for (const c of away) r.channels[c] = false;
      await r.run(at(6, 10) + DAY);
      const heard = () => r.effects.filter((e) => e.kind === 'push' && /reserve not restored/.test(e.msg.title)).map((e) => hm(e.at).slice(0, 9));
      assert.deepEqual(heard(), [], what);
      const banner = actuationBannerState(((await r.status()) as { actuation: BannerTextActuation }).actuation, null).text;
      assert.match(banner, /^Not restored — /, `${what}: the page says it all the same`);
      for (const c of away) r.channels[c] = true;
      await r.run(at(11) + DAY);
      assert.equal(heard().length, 1, `${what}: ${heard()}`);
      assert.ok(heard()[0]! >= 'Wed 06:10' && heard()[0]! <= 'Wed 06:26', `${what}: with the next quarter of an hour: ${heard()}`);
      const gone = story(r.effects.filter((e) => e.at > at(5) + DAY)).filter((l) => /card gone: night_charge_revert_(deadline|readback_failure)$/.test(l)).map((l) => l.slice(10));
      assert.deepEqual([...new Set(gone)].sort(), ['card gone: night_charge_revert_deadline', 'card gone: night_charge_revert_readback_failure'], `${what}: the cards that promise another order are gone`);
      // Set back in the EcoFlow app: its own card goes too.
      const from = r.now(); r.world.reserve = 16;
      await r.run(from + 10 * MIN);
      assert.ok(story(r.at(from)).some((l) => l.endsWith('card gone: night_charge_undo_ended')), `${what}: ${story(r.at(from)).join('\n')}`);
    } finally { r.end(); await settle(); }
  }
  // Nobody reached for a day: it is left at that.
  const r = await rig({ startMs: START, pool: 20 });
  try {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(4, 58) + DAY); r.channels.push = false;
    await r.run(at(8) + 2 * DAY);
    const tries = r.logs.filter((l) => /the notification that the restore was given up could not be sent/.test(l.msg));
    assert.ok(tries.length >= 90 && tries.length <= 98, String(tries.length));
    assert.deepEqual([/goes again in a quarter of an hour/.test(tries.at(-2)!.msg), /goes again/.test(tries.at(-1)!.msg)], [true, false]);
  } finally { r.end(); await settle(); }
  // Home Assistant has its card and the phone has nothing, so it counts as not said; the reserve is put right before the next try: the card goes all the same.
  await night(async (n) => {
    await n.run(at(4, 59, 50)); n.channels.panel = 'ignores';
    await n.run(at(4, 58) + DAY); n.channels.push = false;
    await n.run(at(5, 7) + DAY); n.world.reserve = 16; n.channels.push = true;
    await n.run(at(8) + DAY);
  }, (_n, happened) => {
    const its = happened.filter((l) => l.startsWith('Wed') && /reserve not restored|night_charge_undo_ended/.test(l)).map((l) => l.replace(/ \| .*/, '').slice(4));
    assert.deepEqual(its.map((l) => l.slice(6)), ['card: Night-charge: reserve not restored', 'card gone: night_charge_undo_ended'], happened.join('\n'));
  });
});

test('★ v1.228.0 two such ends in one week, nobody to be reached at either: each is tried for a day of its own', async () => {
  const WEEK = 7 * DAY;
  const r = await rig({ startMs: START - WEEK, pool: 20 });
  try {
    for (const [nights, day] of [[0, '2026-12-14'], [2, '2026-12-16']] as const) {
      const on = (h: number, m = 0): number => at(h, m) - WEEK + nights * DAY;
      r.world.pool = 20; r.channels.panel = 'does';
      await r.run(on(4, 59)); r.channels.panel = 'ignores';
      assert.deepEqual([r.world.reserve, r.mem.nightActuationMem.day], [50, day], 'premise: that night has its charge');
      await r.run(on(4, 58) + DAY); r.channels.push = false;
      await r.run(on(5, 40) + DAY);
      const tries = r.logs.filter((l) => l.at > on(4) + DAY && /the notification that the restore was given up could not be sent/.test(l.msg)).map((l) => /goes again in a quarter of an hour$/.test(l.msg));
      assert.deepEqual(tries, [true, true, true], day);
      r.channels.push = true; r.world.reserve = 16;
      await r.run(on(12) + 2 * DAY); // noon of the same day
    }
  } finally { r.end(); await settle(); }
});

test('★★ v1.228.0 the panel cannot be read from the close to noon of the next day, still raised then: ordered again as any restore is that has not taken, and one alarm says that and that nothing follows', async () => {
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 1)); r.world.answers = 'offline';
    await r.run(at(12) + 2 * DAY); r.world.answers = 'new'; // at() of noon is the Monday's
    await r.run(at(16) + 2 * DAY);
  }, (_r, happened) => {
    const wed = happened.filter((l) => l.startsWith('Wed'));
    assert.deepEqual(wed.filter((l) => device(l)).map((l) => l.slice(4)), ['12:01 reserve 16', '12:06 reserve 16'], happened.join('\n'));
    assert.deepEqual(wed.filter((l) => /push|card gone/.test(l)).map((l) => l.replace(/ \| .*/, '').slice(10)), ['push+card: Night-charge: reserve stuck raised', 'card gone: night_charge_revert_deadline'], happened.join('\n'));
  });
});

test('★ v1.228.0 night charging off, and the cloud takes the restore only in the last minutes of the day: the end waits until that order could have been read back', async () => {
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'refuses';
    await r.run(at(6)); await r.restart(45_000, SWITCHED_OFF);
    await r.run(at(4, 55, 30) + DAY); r.channels.panel = 'ignores';
    await r.run(at(7) + DAY);
  }, (r, happened) => {
    const taken = r.effects.filter((e) => e.kind === 'reserve' && e.at > at(4, 55, 30) + DAY).map((e) => e.at);
    const end = r.effects.filter((e) => e.kind === 'push' && /reserve not restored/.test(e.msg.title)).map((e) => e.at);
    assert.ok(taken.length === 1 && end.length === 1 && end[0]! - taken[0]! >= 5 * MIN && end[0]! - taken[0]! <= 7 * MIN, `${taken.map(hm)} / ${end.map(hm)}\n${happened.slice(-12).join('\n')}`);
  });
});

test('★★★ v1.228.0 the restore was set right while the add-on was down and the panel is not read at once after it: nobody is told that it is not restored', async () => {
  for (const env of [OPTIONS, SWITCHED_OFF]) await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 14)); // ordered three times: no order is left once the day is over
    r.world.reserve = 16; r.world.answers = 'offline';
    await r.restart(25 * HOUR, env);
    await r.run(at(6, 18) + DAY); r.world.answers = 'new';
    await r.run(at(8) + DAY);
  }, (r, happened) => {
    assert.deepEqual(said(happened).filter((l) => l.startsWith('Wed') && l.includes('push')), []);
    assert.equal(r.world.reserve, 16);
  });
});

test('★★ v1.228.0 a value set by hand has settled the night: the owner\'s next one, set through the add-on, is not taken for the value to restore', async () => {
  await night(async (r) => {
    await r.run(at(4, 59, 50)); r.channels.panel = 'ignores';
    await r.run(at(5, 2)); r.world.reserve = 30;
    await r.run(at(5, 20)); assert.notEqual(r.mem.nightActuationMem.foreignSettledAtMs, null, 'premise: settled');
    r.channels.panel = 'does'; assert.equal((await r.setReserve(40)).status, 200);
  }, (r) => { assert.equal(r.world.reserve, 40); assert.equal(r.mem.nightActuationMem.priorReservePct, 16); });
});

test('★★★ the panel cannot be read over the open: nothing is written, and that is said once', async () => {
  await night(async (r) => { await r.run(at(22, 50)); r.world.answers = 'offline'; }, (r, happened) => {
    assert.deepEqual(happened, ['Mon 23:30 push+card: Charge plan: tonight\'s charge did not start | Tonight\'s 11pm–5am charge did not start — the panel could not be read. '
      + 'Nothing was written; the reserve was not changed.']);
    assert.deepEqual([r.world.reserve, r.world.ceiling], [16, 100]);
  });
});

test('★★★ v1.228.0 an outage before the open: one that lasts gets no raise; one that is over gets its charge, though the panel\'s word on the grid stands still', async () => {
  const outage = (word: Rig['world']['gridWord'], over: boolean) => async (r: Rig): Promise<void> => {
    await r.run(at(22, 40)); r.world.grid = false;
    await r.run(at(22, 45)); r.world.gridWord = word;
    await r.run(at(22, 50)); if (over) r.world.grid = true;
  };
  await night(outage('moves', false), (r, happened) => {
    assert.deepEqual(happened, ["Mon 23:30 push+card: Charge plan: tonight's charge did not start | Tonight's 11pm–5am charge did not start — the grid reads as lost. Nothing was written; the reserve stays at 16%."]);
    assert.equal(r.world.reserve, 16);
  });
  // At 23:00 the battery carries the house, above its own reserve: no import says that the grid is there, only the old word that it is not. Raised, the panel charges
  // the pool from the grid, and that import is the reading that says it.
  for (const word of ['stands', 'leftOut'] as const) {
    let atOpen: unknown = null, atFour = 0;
    await night(async (r) => {
      await outage(word, true)(r); await r.run(at(23, 5)); atOpen = [r.world.battery, r.world.gridW, r.world.reserve];
      await r.run(at(4, 50)); atFour = r.world.pool;
    }, (r, happened) => {
      assert.deepEqual(atOpen, [true, 0, 16], word);
      assert.match(happened[0]!, /^Mon 23:1[01] reserve 50$/, `${word}: once the word is 25 minutes old`);
      assert.ok(!happened.some((l) => /did not start|grid lost/.test(l)), happened.join('\n'));
      assert.ok(atFour > 48, `${word}: the pool is charged: ${atFour}`);
      back(r);
    }, { pool: 40 });
  }
});

test('★★★ v1.228.0 an outage before the open, its word left out of the answers from eight past eleven on: it goes on ageing, and the night gets its charge', async () => {
  let atFour = 0;
  await night(async (r) => {
    await r.run(at(22, 45)); r.world.grid = false;
    await r.run(at(22, 47, 30)); r.world.gridWord = 'stands';
    await r.run(at(22, 55)); r.world.grid = true;
    await r.run(at(23, 8)); r.world.gridWord = 'leftOut';
    await r.run(at(4, 50)); atFour = r.world.pool;
  }, (r, happened) => {
    assert.match(happened[0]!, /^Mon 23:1[2-4] reserve 50$/, `25 minutes after the panel sent it, and not after the last answer that bore it: ${happened.join('\n')}`);
    assert.ok(!happened.some((l) => /did not start|grid lost/.test(l)), happened.join('\n'));
    assert.ok(atFour > 48, String(atFour));
    back(r);
  }, { pool: 40 });
});

test('★★★ v1.228.0 an outage over the open of which the panel has sent one word: the raise waits for it, and the grid that is back gets its charge', async () => {
  // The panel's message with the grid word comes in bursts, twenty minutes and more apart: here at the start of the outage, and at its end.
  // And the add-on may start anew in between, with answers since that leave the word out.
  for (const [then, anew] of [['stands', false], ['stands', true], ['leftOut', false], ['leftOut', true]] as const) {
    let atFour = 0;
    const what = `${then}${anew ? ', and a new start' : ''}`;
    await night(async (r) => {
      await r.run(at(22, 50)); r.world.grid = false;
      await r.run(at(22, 53)); r.world.gridWord = then;
      await r.run(at(22, 56)); if (anew) await r.restart();
      await r.run(at(23, 12)); r.world.grid = true; r.world.gridWord = 'moves';
      await r.run(at(4, 50)); atFour = r.world.pool;
    }, (r, happened) => {
      assert.match(happened[0]!, /^Mon 23:1[23] reserve 50$/, `${what}: not at 23:00, to be taken back five minutes later with the charge of the night`);
      assert.ok(!happened.some((l) => /did not start|grid lost/.test(l)), `${what}\n${happened.join('\n')}`);
      assert.ok(atFour > 48, `${what}: the pool is charged: ${atFour}`);
      back(r);
    });
  }
});

test('★★★ what is said of a charge that did not start is what is known of it, and once', async () => {
  const card = async (r: Rig) => ((await r.status()) as { actuation: { writeNeverHeld?: { text: string; cancel: boolean; lead: string } } }).actuation.writeNeverHeld;
  const darkAfterTheOrder = async (r: Rig) => { await r.run(at(22, 59)); r.channels.panel = 'answerLost'; await r.run(at(23, 0, 30)); r.world.answers = 'offline'; };
  const lit = (r: Rig) => { r.world.answers = 'new'; r.channels.panel = 'does'; };
  let unread: unknown = null;
  let logged = '';
  for (const [what, when, words, walk, o] of [
    // ★ The order was carried out, the battery charges at 18 kW, and nothing is read: "has not started" was said, on the phone and on the card.
    ['done, and the panel dark from then on', 'Mon 23:30', "Charge plan: tonight's charge is not confirmed | Tonight's 11pm–5am charge is not confirmed: the EcoFlow cloud did not confirm the reserve write, and the panel is "
      + "not reporting its reserve, so whether it started is not known. If the panel reads 50% once it reports, the charge goes ahead until 5:00 AM, and then the reserve is taken back. If this repeats, check the SHP2 cloud link.",
    async (r) => { await darkAfterTheOrder(r); await r.run(at(0, 30)); unread = await card(r); logged = r.logs.find((l) => l.msg.includes('leg for 2026-12-21'))?.msg ?? ''; lit(r); }],
    ['refused, and the host down from 23:10 to 05:02', 'Tue 05:03', "Charge plan: Monday's charge did not start | Monday's 11pm–5am charge did not start: the EcoFlow cloud did not confirm the reserve write, and the panel "
      + 'reads 16%. If this repeats, check the SHP2 cloud link.', async (r) => { await r.run(at(22, 59)); r.channels.panel = 'refuses'; await r.run(at(23, 10)); await r.restart(5 * HOUR + 52 * MIN); }],
    ['a start at 23:31', 'Mon 23:32', "Charge plan: tonight's charge did not start | Tonight's 11pm–5am charge did not start — no write was issued in the 30 minutes after the window opened, and the add-on has been running only "
      + 'since 11:31 PM. Nothing was written; the reserve stays at 16%.', async (r) => { await r.run(at(22, 45)); await r.restart(46 * MIN); }],
    ['up again the next morning', 'Tue 08:16', "Charge plan: Monday's charge did not start | Monday's 11pm–5am charge did not start — no write was issued in the 30 minutes after the window opened, and the add-on has been running "
      + 'only since 8:15 AM. Nothing was written; the reserve stays at 16%.', async (r) => { await r.run(at(22, 45)); await r.restart(9.5 * HOUR); }],
    ['a reserve that stands at 50 already', 'Mon 23:30', "Charge plan: tonight's charge had nothing to raise | The backup reserve reads 50%, at or above the 50% tonight's 11pm–5am charge sets, so there was nothing to raise: "
      + 'nothing was written, and neither a force-charge nor a restore of the reserve follows.', async () => {}, { reserve: 50, pool: 49 }],
  ] as Array<[string, string, string, (r: Rig) => Promise<void>, { pool?: number; reserve?: number }?]>) {
    await night(walk, (r, happened) => {
      const told = said(happened).filter((l) => l.includes('Charge plan:'));
      assert.deepEqual(told, [`${when} push+card: ${words}`], what);
      assert.deepEqual([r.world.reserve, r.world.ceiling], [o?.reserve ?? 16, 100], what);
    }, o);
  }
  assert.match(logged, /^night-charge: the cost leg for 2026-12-21 \([^)]+\) is not confirmed — [^.]+\. The write was sent and never confirmed; the reserve reads unknown%/, 'nor does the log know more');
  assert.deepEqual(unread, { text: 'The charge is not confirmed: the EcoFlow cloud did not confirm the reserve write, and the panel is not reporting its reserve.',
    cancel: true, lead: 'The charge is not confirmed' }, 'and on the card');
  // The card and the status give the reason the push gave: over a restart as well, and whatever the reserve reads by then.
  const nothing: unknown[] = [];
  await night(async (r) => { await r.run(at(23, 40)); nothing.push(await card(r)); r.world.reserve = 20; await r.restart(45_000); await r.run(at(0, 10)); nothing.push(await card(r)); }, () => {}, { reserve: 50, pool: 49 });
  assert.deepEqual(nothing, [0, 1].map(() => ({ text: 'There was nothing to raise: the backup reserve already read 50%, at or above the 50% this charge sets.', cancel: false, lead: 'There was nothing to raise' })));
  // 50% set by a person once the night is over is not "a reserve write the cloud did not confirm": the panel has shown that it took none.
  let theirs: unknown = null;
  await night(async (r) => { await r.run(at(22, 50)); r.channels.panel = 'refuses'; await r.run(at(5, 10)); r.world.reserve = 50; await r.run(at(5, 25)); theirs = await card(r); }, (r) => { assert.equal(r.world.reserve, 50); });
  assert.deepEqual(theirs, { text: 'The charge did not start: the EcoFlow cloud did not confirm the reserve write, and the panel did not take it.', cancel: false, lead: 'The charge did not start' });
});

test('★★★ every answer of the cloud lost, every order carried out: the night runs as an ordinary one, told by the panel\'s readings', async () => {
  let between: unknown = null;
  await night(async (r) => {
    r.channels.panel = 'answerLost';
    // The panel's reading of 23:01:05 shows the raise; the tick that books it comes at 23:01:17. An alert in between must not take it for the owner's floor.
    await r.run(at(23, 1, 10));
    assert.equal((r.mem.nightActuationMem as { appliedAtMs: number | null }).appliedAtMs, null);
    between = r.published();
  }, (r, happened) => {
    assert.deepEqual(happened.filter(device), [
      'Mon 23:00 reserve 50', 'Mon 23:02 ceiling 80', 'Tue 03:18 Charge Now on 1,2,3', 'Tue 04:28 Charge Now off 1,2,3', 'Tue 04:30 ceiling 100', 'Tue 05:00 reserve 16',
    ], 'one order each: the restore is not sent again once the panel reads it');
    assert.equal(said(happened).length, 1, said(happened).join('\n'));
    assert.match(said(happened)[0]!, /^Tue 05:02 push\+card: Night-charge: reserve restored to 16% \| /);
    assert.equal(r.logs.filter((l) => l.msg.includes('16%: the reserve is back for 2026-12-21, although the cloud never confirmed a restore')).length, 1);
    assert.equal(hm(Number(r.row('2026-12-21').actuation_reverted_at_ms)), 'Tue 05:01:17', 'and the ledger holds where the raise ended, for the energy it is credited with');
    back(r);
  });
  const p = between as { raised: boolean; floor: number; hold: { targetPct: number } | null };
  assert.deepEqual([p.raised, p.floor, p.hold?.targetPct], [true, 16, 50]);
});

test('★★★ a restore the panel really did not take is still paged at the third try, and still sent', async () => {
  let tried: unknown = null;
  await night(async (r) => {
    await r.run(at(4, 55)); r.channels.panel = 'refuses'; await r.run(at(5, 12));
    tried = ((await r.status()) as { actuation: { revertTriedAtMs: number | null } }).actuation.revertTriedAtMs; // the card's words (chargeCardCancel.test.ts)
    await r.run(at(5, 20)); r.channels.panel = 'does';
  }, (r, happened) => {
    const after = said(happened);
    assert.equal(tried, at(5, 0, 17), 'served with the first order that the cloud did not confirm');
    assert.deepEqual(restores(happened), ['05:00', '05:05', '05:10', '05:15', '05:20'], 'every five minutes until it is taken');
    assert.ok(after.some((l) => /^Tue 05:10 spoken: Critical\. .* stuck at 50 percent/.test(l)), after.join('\n'));
    assert.ok(after.some((l) => /^Tue 05:10 push\+card: Night-charge: reserve revert FAILING/.test(l)));
    assert.match(after.at(-1)!, /restored to 16%/);
    back(r);
  });
});

test('★★★ the restore taken by the panel\'s reading: only its own value, only from an answer sent after the first order', () => {
  const T = at(5);
  const s = { revertTriedAtMs: T, priorReservePct: 16, targetPct: 50 };
  for (const [what, rec, live, readAt, want] of [
    ['read after the order', s, 16, T + 1, true],
    ['sent at the very time of the order', s, 16, T, false],
    ['an answer of before the raise, on show again', s, 16, T - 6 * HOUR, false],
    ['the panel does not say when it sent it', s, 16, null, false],
    ['the caller does not say', s, 16, undefined, false],
    ['still raised', s, 50, T + MIN, false],
    ['a third value', s, 30, T + MIN, false],
    ['no reading', s, null, T + MIN, false],
    ['no order has gone out', { ...s, revertTriedAtMs: null }, 16, T + MIN, false],
    ['nothing was raised', { ...s, targetPct: 16 }, 16, T + MIN, false],
  ] as Array<[string, typeof s, number | null, number | null | undefined, boolean]>) assert.equal(restoreTaken(rec, live, readAt), want, what);
  assert.equal(coerceActuationState({ ...emptyActuationState(), day: '2026-12-21', revertTriedAtMs: T }).revertTriedAtMs, T, 'kept over a restart');
});

test('★★★ the panel\'s own limit with night charging off: while it is owed, for a day after the close', () => {
  const s = { ...emptyActuationState(), day: '2026-12-21', windowStartMs: at(23), windowEndMs: at(5), forceChargeCeilingPriorPct: 100 };
  assert.equal(ceilingUndoDue(s, at(1)), true);
  assert.equal(ceilingUndoDue(s, at(5) + 24 * HOUR), true);
  assert.equal(ceilingUndoDue(s, at(5) + 24 * HOUR + 1), false);
  assert.equal(ceilingUndoDue({ ...s, forceChargeCeilingRestoredAtMs: at(1) }, at(1)), false, 'read back');
  assert.equal(ceilingUndoDue({ ...s, forceChargeCeilingPriorPct: null }, at(1)), false, 'never lowered');
});

test('SOURCE PIN: a leg behind the active one is driven by the switched-off tick for its limit too', () => {
  const idx = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  assert.ok(idx.includes('if (nightCycleTrailing != null && (forceChargeInFlight(nightCycleTrailing) || ceilingUndoDue(nightCycleTrailing, Date.now()))) {\n      try { await runTrailingLegTick(true); }'));
});
