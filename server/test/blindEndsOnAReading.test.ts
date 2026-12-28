/**
 * v1.223.0 — A STANDING "RESERVE ALARM BLIND" ENDS WHEN THE POOL IS READ, AND ON NOTHING ELSE.
 *
 * It ended on any new body of the panel, with a pool figure in it or not. A body the cloud serves again keeps the store's
 * three-minute hold of the last percent fresh, so the next body WITHOUT a pool figure was published with the percent of before
 * the outage, and that read as a value: the phone said "Resolved: Reserve alarm blind — off-grid" with the pool still unread,
 * the speakers said "All clear" three minutes later where the Cores report, and the critical was back an hour after that.
 * The pool's own clock (DeviceSnapshot.poolRead: when the newest body arrived whose own pool figure the store took) is the
 * reading. It also tells an OLDER copy served once from a new one, and a body whose figure the store refuses.
 *
 * The figure's words follow the same clock: "not confirmed as live" is said only of a percent that is the newest body's own.
 *
 * First the store and the alert computation, state by state (helpers/ladderOutageRig.ts); then whole nights, with what was
 * pushed and what the house heard (helpers/wholeHouse.ts). With the Cores reporting and with none.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rig, core, PANEL, GARAGE, CORE9, MIN, type PanelAnswer } from './helpers/ladderOutageRig.js';
import { night, type Evening, type NightStep } from './helpers/wholeHouse.js';
const { newHeldVerdicts, standingReserveBlindSince } = await import('../src/alerts.js');

type Rig = ReturnType<typeof rig>;
const NOT_LIVE = (pct: number) => `is reading the panel's last pool figure (${pct}%), which is not live, so it is not following the pool.`;
const UNCONFIRMED = (pct: number) => `is reading the panel's last pool figure (${pct}%), which is not confirmed as live.`;
const shown = (r: Rig, sn = PANEL): number | null | undefined => (r.device(sn) as any)?.projection?.backupBatPercent;
const latched = (r: Rig, sn = PANEL): boolean => ((r.device(sn) as any)?.contentStaleSinceMs ?? null) != null;
/** For how many minutes the alarm says the pool has been unread; null: it does not stand. */
const blindMin = (r: Rig, sn?: string): number | null => {
  const age = r.blind(sn)?.facts?.find((f) => f.label === 'Blind for')?.value;
  return age == null ? null : Number(/^(\d+) min$/.exec(age)![1]);
};
/** The panel read at 80 % for six minutes, then dark for twenty: the alarm stands. */
async function outage(r: Rig, cores: number | 'offline'): Promise<void> {
  await r.polls(6, { panel: 80, cores: core(cores) });
  await r.polls(20, { panel: 'offline' });
  assert.ok(blindMin(r)! >= 15, 'premise: the alarm stands');
}
/** Each poll of `answers`: the alarm stands, on the same clock (one minute more at each). */
async function standsThrough(r: Rig, answers: PanelAnswer[], says: string): Promise<void> {
  for (const [i, panel] of answers.entries()) {
    const before = blindMin(r)!;
    await r.poll({ panel });
    assert.equal(blindMin(r), before + 1, `${says}: poll ${i + 1} of ${answers.length} (${JSON.stringify(panel)}), the store shows ${shown(r)} %`);
  }
}
const times = (n: number, a: PanelAnswer): PanelAnswer[] => Array.from({ length: n }, () => a);

/* ══ (1) WHAT IS A READING OF THE POOL ═════════════════════════════════════════════════════════════════ */

for (const cores of [60, 'offline'] as const) {
  for (const [replays, latch] of [[10, true], [2, false]] as const) {
    test(`★★★ (Cores ${cores}) ${replays} repeated bodies after an outage (the replay latch ${latch ? 'set' : 'not set'}), then new bodies with NO pool figure: the alarm stands on its own clock through all of them, and ends at the first that carries one`, async (t) => {
      const r = rig(t);
      await outage(r, cores);
      await standsThrough(r, times(replays, 'replay'), 'a repeated body');
      assert.equal(latched(r), latch, 'premise');
      await r.poll({ panel: { pool: null } });
      assert.equal(shown(r), 80, 'premise: the store shows the percent of before the outage over a body that carries none (its three-minute hold, kept fresh by the repeated bodies)');
      await standsThrough(r, times(25, { pool: null }), 'a body with no pool figure');
      assert.equal(latched(r), false, 'premise: by then new content has released the latch');
      await r.poll({ panel: 72 });
      assert.equal(blindMin(r), null, 'read: it ends, at that body');
    });
  }

  test(`★★ (Cores ${cores}) an OLDER copy of the panel's body, served once after an outage, is no reading, and nothing of it is shown (v1.225.0): it differs from the body before it, and it is older than the outage`, async (t) => {
    const r = rig(t);
    await r.polls(3, { panel: 80, cores: core(cores) });
    await r.poll({ panel: { pool: 79, as: 'old' } });
    await r.polls(3, { panel: 78 });
    await r.polls(20, { panel: 'offline' });
    assert.ok(blindMin(r)! >= 15, 'premise: the alarm stands');
    await standsThrough(r, [{ again: 'old' }], 'the older copy');
    const d = r.device(PANEL) as any;
    assert.deepEqual([shown(r), latched(r), d.contentNewAtMs === d.lastQuotaAtMs], [78, false, false], 'the percent of the newest body, no latch, and nothing new');
    assert.ok(r.blind()!.detail.includes(NOT_LIVE(78)), `★ and that percent is not called a possible reading — ${r.blind()!.detail}`);
    await standsThrough(r, times(4, 'offline'), 'dark again');
    await r.poll({ panel: 74 });
    assert.equal(blindMin(r), null, 'a new body with its pool figure: it ends');
  });
}

test('controls: an outage that ends with bodies that carry the pool ends the alarm at the first of them; after a replay that set the latch, at the second (v1.220.2)', async (t) => {
  const r = rig(t);
  await outage(r, 'offline');
  await r.poll({ panel: 74 });
  assert.equal(blindMin(r), null, 'the first body with a pool figure');
  const s = rig(t);
  await outage(s, 'offline');
  await s.polls(10, { panel: 'replay' });
  await standsThrough(s, [74], 'the latch is still set at the first new body');
  await s.poll({ panel: 73 });
  assert.equal(blindMin(s), null, 'the second');
});

test('control: a body that cannot be judged a repeat (no circuit watts) is believed, as before: with a pool figure it ends the alarm', async (t) => {
  const r = rig(t);
  await outage(r, 'offline');
  r.advance(60_000);
  r.store.setDeviceList([{ sn: PANEL, deviceName: 'House Panel', productName: 'Smart Home Panel 2', online: 1 }] as any[]);
  r.store.setDeviceQuota(PANEL, { 'backupIncreInfo.backupBatPer': 75, 'backupIncreInfo.backupFullCap': 92_160, 'backupIncreInfo.backupDischargeRmainBatCap': 69_120, backupReserveSoc: 5 });
  assert.equal(shown(r), 75, 'premise');
  assert.equal(r.blind(), undefined);
});

test('★★ an outage too short for the alarm leaves nothing standing: eight minutes dark, then the body of before it served for twenty more: this alarm is not raised over a panel that answers (the telemetry-blind alarm is the one for that)', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: 80, cores: core('offline') });
  for (const panel of [...times(8, 'offline'), ...times(20, 'replay')]) {
    await r.poll({ panel });
    assert.equal(r.blind(), undefined, `${JSON.stringify(panel)}, minute ${r.minute()}`);
  }
});

test('★★★ the host clock is set back an hour while the alarm stands: it stands on, for no less than its fifteen minutes, and ends when the pool is read', async (t) => {
  for (const [name, dark] of [['listed offline', 'offline'], ['no pool figure', { pool: null }]] as Array<[string, PanelAnswer]>) {
    const r = rig(t);
    await r.polls(6, { panel: 80, cores: core('offline') });
    await r.polls(25, { panel: dark });
    assert.ok(blindMin(r)! >= 15, `premise, ${name}: the alarm stands`);
    r.advance(-60 * MIN);
    for (let i = 1; i <= 20; i++) {
      await r.poll({ panel: dark });
      assert.ok((blindMin(r) ?? 0) >= 15, `★ ${name}, ${i} min after: it had left the list as "Resolved", its onset an hour in the future`);
    }
    await r.polls(2, { panel: 72 });
    assert.equal(blindMin(r), null, `${name}: read`);
  }
});

test('★★★ the clock is set back FURTHER than the panel has been dark: its last reading of before the outage then lies ahead of the clock, and is no reading of now; a true one ends the alarm at once', async (t) => {
  for (const [name, dark] of [
    ['listed offline', () => 'offline'], ['the repeated body', () => 'replay'], ['two old bodies in turn', (i: number) => ({ again: i % 2 ? 'first' : 'last' })],
    ['no pool figure', () => ({ pool: null })],
  ] as Array<[string, (i: number) => PanelAnswer]>) {
    const r = rig(t);
    await r.polls(6, { panel: 80, cores: core('offline') });
    await r.poll({ panel: { pool: 80, as: 'first' } });
    await r.poll({ panel: { pool: 80, as: 'last' } });
    await r.polls(25, { panel: 'offline' });
    const age = blindMin(r)!;
    assert.ok(age >= 15, `premise, ${name}: the alarm stands`);
    r.advance(-40 * MIN);
    for (let i = 1; i <= 12; i++) {
      await r.poll({ panel: dark(i) });
      assert.equal(blindMin(r), age + i - 1, `★ ${name}, ${i} min after: "Resolved" had been pushed with the pool unread; its age goes on (without the minute of the step)`);
    }
    await r.poll({ panel: 72 });
    if (dark(1) === 'replay') await r.poll({ panel: 71 }); // the replay latch was set: it releases at the second new body
    assert.equal(blindMin(r), null, `★ ${name}: the pool is read at 72 %, a quarter of an hour before the clock is back where it was`);
  }
  // The step and the panel's first body fall between the same two evaluations: that body is the reading, not the one after it.
  const r = rig(t);
  await outage(r, 'offline');
  r.advance(-40 * MIN);
  await r.poll({ panel: 72 });
  assert.equal(blindMin(r), null, '★ the first body after the step ends it');
  // On its way back the clock passes the instant of the last reading: a new body without a pool figure can bear that very time.
  const s = rig(t);
  await outage(s, 'offline');
  s.advance(-40 * MIN);
  await s.poll({ panel: { pool: null } });
  await standsThrough(s, Array.from({ length: 30 }, () => ({ pool: null })), 'one time on two marks is not a reading');
});

test('★★ and a critical one stays a critical: its age goes back with the clock', async (t) => {
  const r = rig(t);
  await r.polls(6, { panel: { pool: 80, gridSta: 0 }, cores: core('offline') });
  await r.polls(75, { panel: 'offline' });
  assert.equal(r.blind()?.severity, 'critical', 'premise: an hour blind with no grid');
  r.advance(-60 * MIN);
  for (let i = 1; i <= 5; i++) {
    await r.poll({ panel: 'offline' });
    assert.equal(r.blind()?.severity, 'critical', `★ ${i} min after: it had fallen to a warning, and its rise an hour later was a second critical push`);
  }
});

/* ══ (1b) THE SAME FIGURES AGAIN ═══════════════════════════════════════════════════════════════════════ */

/** The bodies `names`, each served before, in turn for `n` polls. */
const inTurn = (names: string[], n: number): PanelAnswer[] => Array.from({ length: n }, (_, i) => ({ again: names[i % names.length]! }));
/** A panel whose pool stands still at 80 % and whose few loads give it these bodies; then dark for twenty minutes. */
async function fewLoadsOutage(r: Rig, names: string[], who: 'panel' | 'garage' = 'panel'): Promise<void> {
  await r.poll({ panel: 80, cores: { ...core('offline'), ...(who === 'garage' ? { [CORE9]: 'offline' as const } : {}) }, ...(who === 'garage' ? { garage: 80 } : {}) });
  for (const name of names) await r.poll({ [who]: { pool: 80, as: name } });
  await r.polls(20, { [who]: 'offline' });
  assert.ok(blindMin(r, who === 'garage' ? GARAGE : undefined)! >= 15, 'premise: the alarm stands');
}

test('★★★ a panel whose pool stands still and whose few loads give it the same figures again and again: the first upload after the outage reads the pool and ends the alarm, though it says nothing that was not said before; told by its figures it was an old body for half an hour (v1.223.0)', async (t) => {
  for (const [who, sn, stepMin] of [['panel', PANEL, 0], ['garage', GARAGE, 0], ['panel', PANEL, -60]] as const) {
    const r = rig(t, { garage: who === 'garage' });
    await fewLoadsOutage(r, ['a', 'b', 'c'], who);
    if (stepMin) r.advance(stepMin * MIN); // the host clock is set back an hour
    for (const [i, name] of [...'bcabcab'].entries()) {
      await r.poll({ [who]: { same: name } });
      const { poolRead } = r.device(sn) as { poolRead?: { pct: number; atMs: number } };
      assert.deepEqual([blindMin(r, who === 'garage' ? GARAGE : undefined), poolRead?.pct, Date.now() - poolRead!.atMs, r.feed(sn)?.reads], [null, 80, 0, 'panel'], `${who}, clock ${stepMin} min, answer ${i + 1}`);
    }
  }
});

test('★★★ two old bodies served in turn are what a replaying cloud does: for two hours they do not end it, and a new body does', async (t) => {
  const r = rig(t);
  await fewLoadsOutage(r, ['a', 'b', 'c']);
  for (const panel of inTurn(['a', 'b'], 120)) {
    await r.poll({ panel });
    assert.ok(r.blind(), `minute ${r.minute()}`);
  }
  await r.poll({ panel: 79 });
  assert.equal(blindMin(r), null);
});

test('★★ two bodies between two evaluations: the first of them read the pool, and that counts though the second did not', () => {
  const T = 1_800_000_000_000;
  const held = newHeldVerdicts();
  const dark = { sn: PANEL, poolRead: { pct: 80, atMs: T - 30 * MIN }, contentNewAtMs: T - 30 * MIN, contentStaleSinceMs: null };
  assert.equal(standingReserveBlindSince(held, dark, T - 30 * MIN, T), T - 30 * MIN, 'premise: it stands');
  assert.equal(standingReserveBlindSince(held, { ...dark, poolRead: { pct: 79, atMs: T + MIN }, contentNewAtMs: T + 2 * MIN }, null, T + 3 * MIN), null);
});

/* ══ (2) A FIGURE THE STORE REFUSES, AND WHAT IT IS CALLED ═════════════════════════════════════════════ */

test('★★★ the panel is back at 20 % after an outage at 80: while the store holds the 80 (a drop of more than 25 points, until three bodies in a row bear it out) the alarm stands and calls it "not live"; it ends at the poll that shows the 20', async (t) => {
  const r = rig(t);
  await outage(r, 'offline');
  await r.polls(10, { panel: 'replay' });
  let held = 0;
  for (let i = 0; i < 15; i++) {
    const before = blindMin(r)!;
    await r.poll({ panel: 20 });
    if (shown(r) !== 80) break;
    held++;
    assert.equal(blindMin(r), before + 1, `poll ${i + 1}: the pool's own figure is refused, so the pool is not read`);
    assert.ok(r.blind()!.detail.includes(NOT_LIVE(80)), `★ poll ${i + 1}: 80 % is not that body's own figure — ${r.blind()!.detail}`);
    assert.equal(r.blind()!.facts!.find((f) => f.label === 'Alarm ladder reads')?.value, "80% (the panel's last figure, not live)");
  }
  assert.equal(held, 2, 'the third body in a row that says 20 is believed (v1.225.0, project.ts poolFallBorneOut)');
  assert.equal(shown(r), 20);
  assert.equal(blindMin(r), null, 'shown: read, and the alarm ends at that very poll');
});

test('★★ control: a new body whose figure the store TAKES, with the latch still set, is "not confirmed as live" as before', async (t) => {
  const r = rig(t);
  await outage(r, 'offline');
  await r.polls(10, { panel: 'replay' });
  await r.poll({ panel: 70 });
  assert.equal(latched(r), true, 'premise: the latch releases at the second new body');
  assert.ok(r.blind()!.detail.includes(UNCONFIRMED(70)), r.blind()!.detail);
});

test('★★ the cloud alternates a true body at 20 % and the copy of before the outage: at every one of ten polls the alarm stands (the latch is set); the 80 % is "not live", and the 20 %, once three bodies have borne it out, "not confirmed as live" at its own bodies alone', async (t) => {
  const r = rig(t);
  await r.polls(5, { panel: 80, cores: core('offline') });
  await r.poll({ panel: { pool: 80, as: 'old' } });
  await r.polls(20, { panel: 'offline' });
  await r.polls(10, { panel: 'replay' });
  for (let i = 0; i < 5; i++) {
    for (const panel of [20, { again: 'old' }] as PanelAnswer[]) {
      await standsThrough(r, [panel], 'alternating');
      const pct = i < 2 ? 80 : 20; // the third true body bears the fall out, and the copy never takes its place (v1.225.0)
      assert.equal(shown(r), pct, `round ${i + 1}, ${JSON.stringify(panel)}`);
      assert.ok(r.blind()!.detail.includes(pct === 20 && panel === 20 ? UNCONFIRMED(20) : NOT_LIVE(pct)), `round ${i + 1}, ${JSON.stringify(panel)} — ${r.blind()!.detail}`);
    }
  }
});

test('★★★ the body the cloud had frozen on, ONE new body of a lower percent, the frozen one again and again: the replay goes on; two new bodies in a row end it (v1.225.0: with the new percent shown over it the frozen body had passed for a second new one)', async (t) => {
  const r = rig(t);
  const logs: string[] = [];
  r.store.setLogger((m: string) => logs.push(m));
  await r.polls(4, { panel: 45, cores: core('offline') });
  await r.poll({ panel: { pool: 45, as: 'frozen' } });
  await r.polls(6, { panel: { again: 'frozen' } });
  assert.equal(latched(r), true, 'premise: seven polls of one body');
  await r.poll({ panel: 24 });
  assert.deepEqual([latched(r), shown(r)], [true, 24], 'premise: one new body does not end it, and its percent is shown');
  for (let i = 1; i <= 6; i++) {
    await r.poll({ panel: { again: 'frozen' } });
    assert.deepEqual([latched(r), shown(r)], [true, 24], `the frozen body again, ${i}`);
  }
  assert.equal(logs.filter((l) => /the frozen payload reappeared/.test(l)).length, 1, 'and it is known for what it is');
  assert.equal(logs.filter((l) => /payload is moving again/.test(l)).length, 0);
  await r.polls(2, { panel: 23 });
  assert.deepEqual([latched(r), shown(r)], [false, 23]);
});

test('★★ one true body at 20 % and then only repeats of it: when the store\'s hold runs out on a repeat, the 20 % is ten minutes old, and is not called a possible reading; the alarm stands until a newer body', async (t) => {
  const r = rig(t);
  await outage(r, 'offline');
  await r.polls(10, { panel: 'replay' });
  await standsThrough(r, [20], 'the true body, refused');
  let own = 0;
  for (let i = 0; i < 14; i++) {
    await standsThrough(r, ['replay'], 'a repeat of it');
    const pct = shown(r)!;
    if (pct === 20) own++;
    assert.ok(r.blind()!.detail.includes(NOT_LIVE(pct)), `repeat ${i + 1}, ${pct} % — ${r.blind()!.detail}`);
  }
  assert.ok(own >= 2, 'premise: the hold ran out on a repeat, and the body\'s own 20 % is shown');
  await r.polls(2, { panel: 19 });
  assert.equal(blindMin(r), null, 'newer bodies: read');
});

test('★★ another panel\'s alarm by the same rule: bodies without a pool figure after a replay do not end it, a refused figure is "not live", a reading ends it', async (t) => {
  const r = rig(t, { garage: true });
  await r.polls(6, { panel: 60, garage: 80, cores: { ...core('offline'), [CORE9]: 'offline' } });
  await r.polls(20, { garage: 'offline' });
  await r.polls(2, { garage: 'replay' });
  for (let i = 0; i < 6; i++) {
    const before = blindMin(r, GARAGE)!;
    await r.poll({ garage: { pool: null } });
    assert.equal(blindMin(r, GARAGE), before + 1, `poll ${i + 1}`);
  }
  await r.polls(2, { garage: 'replay' }); // keeps the hold fresh once more
  await r.poll({ garage: 20 });
  if (shown(r, GARAGE) === 80) assert.ok(r.blind(GARAGE)!.detail.includes(NOT_LIVE(80)), r.blind(GARAGE)!.detail);
  await r.polls(12, { garage: 20 });
  assert.deepEqual([shown(r, GARAGE), blindMin(r, GARAGE)], [20, null]);
});

/* ══ (3) WHOLE NIGHTS: what the phone is sent, and what the house hears ════════════════════════════════ */

const folder = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'blind-ends-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const ofBlind = (e: Evening) => e.pushed.filter((p) => /reserve alarm blind/i.test(p.title));
const resolved = (e: Evening) => ofBlind(e).filter((p) => /Resolved/.test(p.title));
const allClear = (e: Evening) => e.heard.filter((h) => /all clear/i.test(h.words));
const card = (e: Evening, step: number): string | undefined => e.cards[step].find((a) => a.id === 'reserve-alarm-blind')?.severity;

/** Why the boot sweep held the alarm's "Resolved", from the log. */
const whyHeld = (e: Evening) => e.log.filter((l) => /orphan resolve HELD — "Reserve alarm blind/.test(l)).map((l) => /\(\S+ (.*); not a recovery\)/.exec(l)?.[1]);

/** The file of the pools' onsets is gone at the restart (v1.224.0 keeps the outage there, and the alarm then stands from the start on: the sweep has
 *  nothing to hold). What it says without that file is the subject here. */
const loseOnsets = (dir: string): void => rmSync(join(dir, 'pool_unknown.json'));

test('★★ after a restart the sweep finds new bodies without a pool figure, the percent of before the outage still shown over them: it holds the "Resolved", and the log does not say that only the old reading came', (t) => {
  const dir = folder(t);
  night({ dir, reserve: 10, steps: [{ min: 6, pool: 80, gridSta: 0, cores: 'dark' }, { panel: 'offline', min: 20 }] });
  loseOnsets(dir);
  const e = night({ dir, reserve: 10, steps: [{ panel: 'offline', min: 7, cores: 'dark' }, { panel: 'replay', min: 1 }, { panel: 'no-pool', min: 22 }, { panel: 'ok', min: 6 }] });
  assert.deepEqual(e.unhandled, []);
  assert.deepEqual(whyHeld(e), ['has answered since the restart with no pool figure of its own that could be taken']);
  assert.equal(resolved(e).length, 1);
});

for (const cores of ['ok', 'dark'] as const) {
  const START: NightStep = { min: 6, pool: 80, gridSta: 0, cores };

  test(`★★★ (Cores ${cores}) no grid, the panel dark for seventy minutes, two repeated bodies, then eighty minutes of bodies without a pool figure: the critical stands, no "Resolved" is pushed and no "All clear" heard until the pool is read`, (t) => {
    const e = night({ dir: folder(t), reserve: 10, steps: [START, { panel: 'offline', min: 70 }, { panel: 'replay', min: 2 }, { panel: 'no-pool', min: 80 }, { panel: 'ok', min: 8 }] });
    assert.deepEqual(e.unhandled, []);
    assert.deepEqual([1, 2, 3, 4].map((s) => card(e, s)), ['critical', 'critical', 'critical', undefined]);
    const read = 6 + 70 + 2 + 80;
    assert.deepEqual(resolved(e).map((p) => p.min > read), [true], `one "Resolved", after minute ${read}: ${JSON.stringify(ofBlind(e))}`);
    assert.deepEqual(allClear(e).filter((h) => h.min < read), [], 'nobody is told that all is clear while the pool is unread');
    assert.equal(ofBlind(e).filter((p) => p.severity === 'critical').length, 1, 'and the critical is pushed once');
  });

  for (const onFile of [true, false]) test(`★★★ (Cores ${cores}) the same across a restart, the outage's onset ${onFile ? 'on file: the alarm stands from the start on, through a repeated body and bodies without a pool figure' : 'lost with its file: the boot sweep holds the "Resolved"'}`, (t) => {
    const dir = folder(t);
    const before = night({ dir, reserve: 10, steps: [START, { panel: 'offline', min: 20 }] });
    assert.deepEqual([card(before, 1), ofBlind(before).length], ['warning', 1], 'premise: pushed before the restart');
    if (!onFile) loseOnsets(dir);
    const e = night({ dir, reserve: 10, steps: [{ panel: 'offline', min: 9 }, { panel: 'replay', min: 1 }, { panel: 'no-pool', min: 22 }, { panel: 'ok', min: 6 }] });
    assert.deepEqual(e.unhandled, []);
    assert.ok(e.log.some((l) => l.includes('boot reconcile')), 'premise: the sweep ran');
    const read = 26 + 9 + 1 + 22;
    assert.deepEqual(resolved(e).map((p) => p.min > read), [true], `one "Resolved", once the pool is read (after minute ${read}): ${JSON.stringify(ofBlind(e))}`);
    assert.equal(ofBlind(e).length, 1, 'and no second push of the alarm');
    assert.deepEqual(whyHeld(e), onFile ? [] : ['has answered since the restart only with readings that were old when they came'], 'and the log says why, as it was when the sweep ran');
    if (onFile) assert.deepEqual([0, 1, 2, 3].map((s) => card(e, s) != null), [true, true, true, false], 'the alarm stands until the pool is read');
  });
}

test('★★★ the grid is lost at 45 %, and the cloud serves the body of before it (Grid OK) for ten minutes, one true body, and the old one again: no "Resolved", no "All clear", and nothing is raised twice', (t) => {
  const e = night({ dir: folder(t), reserve: 20, steps: [
    { min: 20, cores: 'ok', gridSta: 1, importW: 900, pool: 45, panel: 'ok' },
    { min: 10, panel: 'replay', gridSta: 0, importW: 0, pool: 24 },
    { min: 1, panel: 'ok' }, // the one true body: no grid, 24 %
    { min: 10, panel: 'older' },
  ] });
  assert.deepEqual(e.unhandled, []);
  assert.ok(e.pushed.some((p) => p.min <= 31), 'premise: the replay was raised before the true body');
  // "Backup approaching reserve" is left out: 24 % with a reserve of 20 is what the true body said.
  const after = [...e.pushed.filter((p) => !/approaching reserve/.test(p.title)).map((p) => ({ min: p.min, what: p.title })), ...e.heard.map((h) => ({ min: h.min, what: h.words }))];
  assert.deepEqual(after.filter((x) => x.min > 31 && x.min < 41), []);
});

test('★★ an older copy served once in the middle of a critical outage: the phone hears nothing of it', (t) => {
  const e = night({ dir: folder(t), reserve: 10, steps: [{ min: 6, pool: 80, gridSta: 0, cores: 'dark' }, { panel: 'offline', min: 70 }, { panel: 'older', min: 1 }, { panel: 'offline', min: 20 }, { panel: 'ok', min: 4 }] });
  assert.deepEqual(e.unhandled, []);
  assert.deepEqual([1, 2, 3, 4].map((s) => card(e, s)), ['critical', 'critical', 'critical', undefined]);
  assert.deepEqual(ofBlind(e).map((p) => p.title.replace('Power · ', '')),
    ['[High] Reserve alarm blind — House Panel', '[Critical] Reserve alarm blind — off-grid — House Panel', 'Resolved: Reserve alarm blind — off-grid — House Panel']);
  assert.ok(ofBlind(e)[2].min > 6 + 70 + 1 + 20, 'and that at the reading');
});
