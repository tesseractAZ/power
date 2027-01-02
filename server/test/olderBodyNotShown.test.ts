/**
 * v1.225.0 — NOTHING OF AN OLDER BODY IS SHOWN, and what stays on show has the age of the body it is of.
 *
 * The cloud answers a poll with what it has, a panel's body of an hour ago among it. The store kept the pool percent of the newest body over
 * such an answer and showed the rest of the old one beside it: its reserve, its grid word, its watts, its slots. That is a state the panel
 * never was in. A pool at its floor on the grid, with 900 W coming in, was "Backup at or below reserve", critical, for the minute in which an
 * old copy without the import was served, and the critical that the alarm ladder still owed for the 10 % was announced with it.
 *
 * So the newest body stays on show whole. But then it could stand for hours, and count as a reading of now at every answer: the replay latch
 * compares each answer with the one before, and two old ones in turn always differ. What is on show is therefore as old as its own body:
 * past five minutes no reading of now, and after four without a new one a replay, as where ONE body is served over and over (snapshot.ts
 * setDeviceQuota; shp2Membership.ts shp2ReadbackFresh).
 *
 * Which body it is, its upload mark says, not its figures (shp2Shadow.ts shp2BodyKey): a panel with few loads sends the same ones again and
 * again, and each of those is a reading of its own.
 *
 * On the real store, ladders and grid resolver (helpers/ladderOutageRig.ts), one poll a minute; no Core of the pool reports. Serials
 * are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { PANEL } from './helpers/ladderOutageRig.js';
import type { PanelAnswer, PanelBody, RigOptions } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';
import type { Which } from './helpers/ladderPlants.js';

const { shp2ReadbackFresh, nightPlanPanelVerdict } = await import('../src/shp2Membership.js');
const { projectionRecordable } = await import('../src/heldSamples.js');
const { poolReadAtMs } = await import('../src/shp2Shadow.js');

const MIN = 60_000;
const IMPORT = { gridSta: 1, gridWatt: 900 } as const;
const STILL = { gridSta: 1, gridWatt: 0 } as const;

/** What these tests read of the store's device. */
interface Panel {
  projection: { backupBatPercent: number | null; backupReserveSoc: number | null; gridWatt: number | null; gridConnected: boolean | null };
  shownBodySinceMs?: number; contentStaleSinceMs?: number | null; contentNewAtMs?: number; bodyOlder?: true; olderBodyPct?: number;
  lastGridReading?: { connected: boolean; atMs: number };
}

function plant(t: TestContext, which: Which, o: RigOptions = {}) {
  const p = plantOf(t, which, { reserve: 10, realGrid: true, pinOnFile: true, ...o });
  const panel = (): Panel => p.r.device(p.sn) as unknown as Panel;
  const id = p.sn === PANEL ? 'shp2-below-reserve' : `shp2-below-reserve-${p.sn}`;
  return {
    ...p, panel,
    poll: (a: PanelAnswer): Promise<void> => p.r.poll(p.step(a, 'offline')),
    card: (): string | undefined => p.r.alerts().find((a) => a.id === id)?.severity,
    isNow: (): boolean => shp2ReadbackFresh(panel(), Date.now()), // the rig's clock
    onTheGrid: (): boolean => p.r.verdict(p.sn).backstopping,
    /** How many minutes ago, by the rig's clock. */
    ago: (ms: number | null | undefined): number | null => (ms == null ? null : Math.round((Date.now() - ms) / MIN)),
  };
}

/** Two bodies without any import, then the pool at its floor on the grid with 900 W coming in: the newest, `N`. The 10 % is said as the
 *  advisory, and its critical is owed. */
async function atTheFloor(p: ReturnType<typeof plant>, A: Partial<PanelBody> = {}): Promise<void> {
  await p.poll({ pool: 14, ...IMPORT });
  await p.poll({ pool: 13, ...STILL, ...A, as: 'A' });
  await p.poll({ pool: 12, ...STILL, as: 'B' });
  await p.poll({ pool: 11, ...IMPORT });
  p.fresh();
  await p.poll({ pool: 10, ...IMPORT, as: 'N' });
  assert.deepEqual([p.fresh(), p.owed(), p.card()], [[p.advisory(10)], [10], 'warning'], 'on the grid');
}

for (const which of PLANTS) {
  test(`★★★ ${which}: at its floor on the grid, 900 W coming in; the cloud serves two bodies of minutes ago, without the import, one with a reserve of 50 %: nothing of them is shown, raised or said`, async (t) => {
    const p = plant(t, which);
    await atTheFloor(p, { reserve: 50 });
    const { projection, contentNewAtMs, lastGridReading } = p.panel();
    for (const [name, pct] of [['A', 13], ['B', 12], ['A', 13]] as const) {
      await p.poll({ again: name });
      const x = p.panel();
      assert.deepEqual(x.projection, projection, `${name}: the newest body stays on show, whole`);
      assert.deepEqual([x.olderBodyPct, x.bodyOlder], [pct, undefined], 'its own percent is kept apart, and what is on show is not marked as old');
      assert.deepEqual([x.contentNewAtMs, x.lastGridReading], [contentNewAtMs, lastGridReading], 'no new content, and no reading of the grid');
      assert.equal(p.card(), 'warning', `★ ${name}: "Backup at or below reserve", critical, before`);
      assert.deepEqual([p.fresh(), p.owed()], [[], [10]], '★ and "Backup pool at 10 percent. Restore charge immediately." with it');
    }
    await p.poll({ pool: 9, gridSta: 0, gridWatt: 0 });
    assert.deepEqual([p.panel().projection.backupBatPercent, p.card(), p.fresh()], [9, 'critical', [p.say(10)]], 'control: a NEW body without the grid is judged at once, and the critical is said');
  });

  test(`★★★ ${which}: two old bodies in turn for forty minutes: the newest one's import counts for four minutes, not longer; from then on the panel counts as replayed, as where one body is served over and over, until a new one comes`, async (t) => {
    const p = plant(t, which);
    await atTheFloor(p);
    for (let m = 1; m <= 40; m++) { // minutes since N came
      await p.poll({ again: m % 2 ? 'A' : 'B' });
      const x = p.panel();
      const counts = m <= 4;
      assert.deepEqual([p.ago(x.shownBodySinceMs), x.projection.gridWatt], [m, 900], 'what is on show is N, and as old as it');
      assert.deepEqual([p.isNow(), p.onTheGrid(), p.card()], counts ? [true, true, 'warning'] : [false, false, 'critical'], `${m} minutes`);
      const { why, ageMs, use } = nightPlanPanelVerdict(p.r.device(p.sn), Date.now(), false);
      assert.deepEqual([why, ageMs, use], [counts ? 'fresh' : 'replay', m * MIN, counts], 'and the night charge plan is told so');
      assert.equal(p.ago(x.contentStaleSinceMs), counts ? null : m - 1, `${m} minutes: since the first of them`);
      assert.equal(p.ago(p.r.store.panelContentSinceMs([p.sn])), counts ? 0 : m - 1, '★ and the clock of the telemetry-blind alarm with it, not before');
    }
    // Three different ones in a row are no movement, the newest one served again is none, and a poll without a body changes nothing.
    for (const a of [{ again: 'N' }, { again: 'A' }, { again: 'B' }, 'flag'] as PanelAnswer[]) {
      await p.poll(a);
      assert.deepEqual([p.isNow(), p.ago(p.panel().contentStaleSinceMs) != null, p.card()], [false, true, 'critical'], JSON.stringify(a));
      if (a !== 'flag') assert.equal(projectionRecordable(p.r.device(p.sn), Date.now()), false, 'and the recorder writes no row of it');
    }
    await p.poll({ pool: 10, ...IMPORT });
    const x = p.panel();
    assert.deepEqual([x.shownBodySinceMs, x.contentStaleSinceMs, p.isNow(), p.onTheGrid(), p.card()], [undefined, null, true, true, 'warning'], '★ the first new body ends it');
    assert.equal(projectionRecordable(p.r.device(p.sn), Date.now()), true);
  });

  test(`★★★ ${which}: one older body among the panel's own takes nothing away from the critical that is owed at its floor: it is said when the import ends or the panel goes dark, as if that body had not come. It waits only while such a body is served`, async (t) => {
    const mine = { pool: 10, ...IMPORT }, noImport = { pool: 10, ...STILL };
    const A = { again: 'A' }, times = (n: number, a: PanelAnswer): PanelAnswer[] => Array(n).fill(a);
    for (const old of [{}, { pool: 11 }]) { // 13 %: the version before crosses the rung anew at the next own body; 11: the rung stays disarmed
      for (const [what, answers, then, after] of [
        ['none of it', times(3, mine), 'offline', 1],
        ['one, and the panel goes dark', [A, ...times(3, mine)], 'offline', 1],
        ['one, and the import ends', [A, ...times(3, mine)], noImport, 1],
        ['one an hour ago', [A, ...times(60, mine)], 'offline', 1],
        ['nine in a row, and the panel answers itself, without an import', times(9, A), noImport, 1],
        ['one, the last answer before it is listed offline', [A], 'offline', 1],
        ['one, the last answer before its quota fails', [A], 'fails', 6], // five minutes after the last answer
      ] as Array<[string, PanelAnswer[], PanelAnswer, number]>) {
        const p = plant(t, which);
        await atTheFloor(p, old);
        for (const a of answers) await p.poll(a);
        assert.deepEqual([p.fresh(), p.owed()], [[], [10]], `${what}: premise: the grid is there, and nothing is said`);
        let first = 0;
        for (let m = 1; m <= 8 && first === 0; m++) {
          await p.poll(then);
          if (p.fresh().includes(p.say(10))) first = m;
        }
        assert.deepEqual([first, p.owed()], [after, []], `★ ${what} (${old.pool ?? 13} %): "Backup pool at 10 percent. Restore charge immediately."`);
      }
    }
  });

  test(`★★ ${which}: the panel is replayed already, and the cloud goes on with three older bodies in a row: it stays replayed, from when it began`, async (t) => {
    const p = plant(t, which);
    await atTheFloor(p);
    for (let m = 1; m <= 6; m++) await p.poll('replay');
    assert.equal(p.ago(p.panel().contentStaleSinceMs), 6, 'one body for six minutes: the latch');
    for (const [i, name] of ['A', 'B', 'A', 'B'].entries()) {
      await p.poll({ again: name });
      assert.deepEqual([p.ago(p.panel().contentStaleSinceMs), p.isNow()], [7 + i, false], `${name}: each differs from the one before, and none is a reading`);
    }
    await p.poll({ pool: 10, ...IMPORT });
    assert.deepEqual([p.panel().contentStaleSinceMs, p.isNow()], [null, true]);
  });
}

test('★★★ a panel with few loads sends the same four sets of figures in turn, each in an upload of its own: every one is shown as it comes and is a reading of now, from the first on, after a restart and after a pause as well; it never counts as replayed. With a pool and without one', async (t) => {
  for (const pool of [40, null]) {
    const p = plant(t, 'one panel');
    for (let i = 0; i < 4; i++) await p.poll({ pool, gridSta: 1, gridWatt: i * 100, as: `r${i}` });
    for (let m = 1; m <= 90; m++) {
      if (m === 30) p.r.restart();
      if (m === 60) for (let i = 0; i < 10; i++) await p.poll('offline');
      await p.poll({ same: `r${m % 4}` });
      const x = p.panel(), readAtMs = poolReadAtMs(p.r.device(p.sn));
      assert.deepEqual([x.projection.gridWatt, x.shownBodySinceMs, x.contentStaleSinceMs, x.bodyOlder, x.olderBodyPct, p.isNow(), p.ago(x.contentNewAtMs), pool == null ? readAtMs : p.ago(readAtMs)],
        [(m % 4) * 100, undefined, null, undefined, undefined, true, 0, 0], `pool ${pool}, minute ${m}: told by its figures alone it was an old one, and the pool unread (v1.221.0)`);
    }
    assert.equal(p.r.store.poolsUnread(5 * MIN).length, pool == null ? 1 : 0, 'its pool is read (the words "All clear" ask for that); one that says nothing of a pool has none read, however often');
  }
});

test('★★★ after forty minutes of new bodies the cloud goes round THREE old ones, or four, or twenty-five, or three and the newest itself: nothing of them is shown, however long it lasts, the grid they still had is not counted on, and the newest is no reading of now each time it comes', async (t) => {
  for (const [what, names] of [['three', ['m37', 'm38', 'm39']], ['four', ['m36', 'm37', 'm38', 'm39']], ['twenty-five', Array.from({ length: 25 }, (_, i) => `m${15 + i}`)], ['three and the newest', ['m37', 'm38', 'm39', 'lost']]] as const) {
    const p = plant(t, 'one panel');
    for (let i = 0; i < 40; i++) await p.poll({ pool: 40, ...IMPORT, as: `m${i}` });
    for (const as of ['first', 'lost']) await p.poll({ pool: 40, gridSta: 0, gridWatt: 0, as }); // the grid is lost
    for (let m = 1; m <= 90; m++) {
      await p.poll({ again: names[m % names.length]! });
      const x = p.panel();
      assert.deepEqual([x.projection.gridConnected, x.projection.gridWatt, x.lastGridReading?.connected, p.ago(x.shownBodySinceMs), p.isNow()], [false, 0, false, m, m <= 4], `${what}, minute ${m}: "Grid OK" with 900 W coming in, from the fourth of them on`);
      assert.equal(p.ago(x.contentStaleSinceMs), m <= 4 ? null : m - 1, `${what}, minute ${m}: a replay after the four minutes`);
    }
  }
});

test('★★★ the same where nothing but a setting tells the old ones from the new: the reserve that a write or the owner has just made is not taken back, however long they are served', async (t) => {
  const p = plant(t, 'one panel');
  for (let i = 0; i < 40; i++) await p.poll({ pool: 40, ...IMPORT, reserve: 16, as: `m${i}` });
  for (let i = 0; i < 2; i++) await p.poll({ pool: 40, ...IMPORT, reserve: 25 });
  const logs: string[] = [];
  p.r.store.setLogger((m: string) => logs.push(m));
  for (let m = 1; m <= 90; m++) {
    await p.poll({ again: `m${37 + (m % 3)}` });
    assert.deepEqual([p.panel().projection.backupReserveSoc, p.isNow(), p.panel().contentStaleSinceMs != null], [25, m <= 4, m > 4], `minute ${m}: the night charge restores the reserve it reads`);
  }
  await p.poll({ pool: 40, ...IMPORT, reserve: 16 });
  assert.deepEqual([p.panel().projection.backupReserveSoc, p.isNow(), p.panel().contentStaleSinceMs], [16, true, null], 'control: a new body says that it was set back since');
  assert.deepEqual([/no new payload for 4 min — the cloud answers with older ones, a STALE SHADOW/, /a new payload has come/].map((re) => logs.filter((l) => re.test(l)).length), [1, 1]);
});

/** A panel with few loads for forty minutes: the same four sets of figures in turn, each in an upload of its own; r0 to r3 are the last of each. */
async function fewLoads(p: ReturnType<typeof plant>): Promise<void> {
  for (let i = 0; i < 4; i++) await p.poll({ pool: 40, gridSta: 1, gridWatt: i * 100, as: `r${i}` });
  for (let m = 1; m <= 40; m++) await p.poll({ same: `r${m % 4}`, as: `r${m % 4}` });
  assert.deepEqual([p.panel().projection.gridWatt, p.panel().shownBodySinceMs, p.isNow()], [0, undefined, true], 'premise: r0 on show');
}

test('★★★ the grid of a panel with few loads is lost, a Core leaves its pool or a slot reports an error, and the cloud goes back to the bodies of before: none of them takes it back, for an hour', async (t) => {
  const slot = 'pd303_mc.backupIncreInfo.Energy1Info.';
  const NEW: Array<[string, Record<string, unknown>, (x: Panel) => unknown, unknown]> = [
    ['the grid', { 'pd303_mc.masterIncreInfo.gridSta': 0 }, (x) => [x.projection.gridConnected, x.lastGridReading?.connected], [false, false]],
    ['the pool\'s capacity (a Core has left it)', { 'backupIncreInfo.backupFullCap': 61_440, 'backupIncreInfo.backupDischargeRmainBatCap': 24_576 }, (x) => (x.projection as unknown as { backupFullCapWh: number }).backupFullCapWh, 61_440],
    ['the slot', { [`${slot}errorCodeNum`]: 63 }, (x) => (x.projection as unknown as { sources: Array<{ errorCodeNum: number }> }).sources[0]!.errorCodeNum, 63],
  ];
  for (const [what, raw, read, says] of NEW) {
    const p = plant(t, 'one panel');
    await fewLoads(p);
    await p.poll({ same: 'r1', with: raw });
    assert.deepEqual([read(p.panel()), p.isNow(), p.panel().shownBodySinceMs], [says, true, undefined], `premise: ${what}, shown at once`);
    for (let m = 1; m <= 60; m++) {
      await p.poll({ again: `r${m % 4}` });
      assert.deepEqual([read(p.panel()), p.ago(p.panel().shownBodySinceMs), p.isNow()], [says, m, m <= 4], `${what}, minute ${m}`);
    }
  }
});

test('★★★ the night charge sets a panel with few loads and sets it back, an hour or six later: each answer is shown as it comes, settings and all, also where the panel has sent every one of them before', async (t) => {
  const p = plant(t, 'one panel');
  await fewLoads(p);
  let m = 0;
  /** Its four sets of figures in turn with these settings, for `n` minutes: what each shows. */
  const turn = async (n: number, set: Record<string, unknown>, says: unknown[]): Promise<void> => {
    for (let i = 0; i < n; i++) {
      m += 1;
      await p.poll({ same: `r${m % 4}`, with: set });
      const x = p.panel();
      const slot = (x.projection as unknown as { sources: Array<{ forceCharge: string }> }).sources[0]!;
      assert.deepEqual([x.projection.backupReserveSoc, slot.forceCharge, x.projection.gridWatt], [...says, (m % 4) * 100], `minute ${m}`);
      assert.deepEqual([p.isNow(), x.shownBodySinceMs, x.contentStaleSinceMs, p.ago(poolReadAtMs(p.r.device(p.sn))), p.ago(p.r.store.settingsReadAtMs(p.sn))], [true, undefined, null, 0, 0], `minute ${m}: a reading of now`);
    }
  };
  const plain = { backupReserveSoc: 10, ch1ForceCharge: 'FORCE_CHARGE_OFF' };
  await turn(8, plain, [10, 'FORCE_CHARGE_OFF']);
  await turn(20, { ...plain, backupReserveSoc: 50 }, [50, 'FORCE_CHARGE_OFF']);
  await turn(20, plain, [10, 'FORCE_CHARGE_OFF']); // set back by hand within the hour: each of these has been said before
  await turn(240, { ...plain, backupReserveSoc: 50 }, [50, 'FORCE_CHARGE_OFF']);
  await turn(120, { backupReserveSoc: 50, ch1ForceCharge: 'FORCE_CHARGE_ON' }, [50, 'FORCE_CHARGE_ON']);
  await turn(60, plain, [10, 'FORCE_CHARGE_OFF']);
  await turn(10, { ...plain, backupReserveSoc: 50 }, [50, 'FORCE_CHARGE_OFF']);
  for (let i = 0; i < 10; i++) await p.poll('offline');
  await turn(5, plain, [10, 'FORCE_CHARGE_OFF']); // ★ set back during ten minutes without an answer: read with the first after them
});

test('★★★ one answer of HOURS AGO, and then the last true one again and again: nothing of the old one is ever shown, not the grid it still had, nor the settings of before the night charge', async (t) => {
  const p = plant(t, 'one panel');
  const night = { backupReserveSoc: 50, foceChargeHight: 80, ch1ForceCharge: 'FORCE_CHARGE_ON' };
  await p.poll({ pool: 40, ...IMPORT, reserve: 16, as: 'evening' });
  for (let i = 0; i < 600; i++) await p.poll({ pool: 40, ...IMPORT });
  // The switch is on, and the grid is gone since: two bodies of its own say so.
  for (const n of [1, 2]) await p.poll({ same: 'evening', with: { ...night, 'pd303_mc.masterIncreInfo.gridSta': 0, 'wattInfo.gridWatt': n }, as: `own ${n}` });
  const shows = (): unknown[] => {
    const j = p.panel().projection as unknown as { gridConnected: boolean; backupReserveSoc: number; forceChargeCeilingSoc: number; sources: Array<{ forceCharge: string }> };
    return [j.gridConnected, j.backupReserveSoc, j.forceChargeCeilingSoc, j.sources[0]!.forceCharge];
  };
  const now = shows();
  assert.deepEqual(now, [false, 50, 80, 'FORCE_CHARGE_ON'], 'premise');
  await p.poll({ again: 'evening' });
  assert.deepEqual([shows(), p.ago(p.panel().shownBodySinceMs), p.isNow()], [now, 1, true], '★ "off" and "restored" of before anything was written');
  for (let m = 2; m <= 40; m++) {
    await p.poll({ again: 'own 2' });
    assert.deepEqual([shows(), p.isNow()], [now, m <= 4], `minute ${m}: ★ nor with the last true one behind it`);
  }
});

test('★★★ now and then one OLD answer of another percent between those of a panel with few loads: it is not shown and no reading, and the next one of its own is', async (t) => {
  const p = plant(t, 'one panel');
  for (const as of ['b0', 'b1']) await p.poll({ pool: 60, gridSta: 1, gridWatt: 0, as });
  await fewLoads(p);
  for (let m = 1; m <= 360; m++) {
    const stray = m % 25 === 0;
    await p.poll(stray ? { again: `b${m % 2}` } : { same: `r${m % 4}` });
    const x = p.panel();
    assert.deepEqual([x.projection.backupBatPercent, p.ago(x.shownBodySinceMs), p.isNow(), x.contentStaleSinceMs, p.ago(poolReadAtMs(p.r.device(p.sn)))], [40, stray ? 1 : null, true, null, stray ? 1 : 0], `minute ${m}`);
  }
  for (let m = 1; m <= 7; m++) {
    await p.poll({ again: `b${m % 2}` });
    const x = p.panel();
    assert.deepEqual([x.projection.backupBatPercent, p.ago(x.shownBodySinceMs), p.isNow()], [40, m, m <= 4], `the old ones alone, minute ${m}`);
    assert.deepEqual([p.ago(poolReadAtMs(p.r.device(p.sn))), p.r.store.poolsUnread(5 * MIN).length], [m, 1], `★ minute ${m}: nor is the 60 % a reading of the pool, and from the first of them on it is not being read (the words "All clear" ask for that)`);
  }
});

test('★★ ONE body of a panel with few loads stands for ten minutes: a replay from the fifth answer on, as on any panel; it ends with the second upload after it, whose figures have all been sent before', async (t) => {
  const p = plant(t, 'one panel');
  await fewLoads(p);
  const shown: Array<[boolean, boolean]> = [], read: Array<number | null> = [];
  for (let m = 0; m <= 16; m++) {
    await p.poll(m < 10 ? 'replay' : { same: `r${1 + (m % 3)}` });
    shown.push([p.panel().contentStaleSinceMs != null, p.isNow()]);
    read.push(p.ago(poolReadAtMs(p.r.device(p.sn))));
  }
  assert.deepEqual(shown, Array.from({ length: 17 }, (_, m) => (m >= 3 && m < 11 ? [true, false] : [false, true])), 'from the fifth of them (the first was on show already) to the second of the others');
  assert.deepEqual(read, [...Array.from({ length: 10 }, (_, m) => m + 1), 0, 0, 0, 0, 0, 0, 0], 'its pool is read with the first of them');
});

test('★★★ ONE body gives an error code of a slot and the cloud goes back to the ones before it, alone or in turn with it: a blip, and no alarm; three minutes of it before that are a fault, and it stands', async (t) => {
  /** The polls (0: the first body with the code) after which the slot's alarm is on the list; `restartAt`: the add-on restarts before that one. */
  const listed = async (answers: PanelAnswer[], restartAt = -1): Promise<number[]> => {
    const p = plant(t, 'one panel');
    for (const as of ['A', 'B']) await p.poll({ pool: 40, gridSta: 1, gridWatt: 500, as });
    const on: number[] = [];
    for (const [m, a] of answers.entries()) {
      if (m === restartAt) p.r.restart();
      await p.poll(a);
      if (p.r.alerts().some((x) => x.id === 'shp2-src-err-1')) on.push(m);
    }
    return on;
  };
  /** The n-th upload with the code. Served again: `C(n)`. */
  const code = (n: number): PanelAnswer => ({ same: 'A', with: { 'pd303_mc.backupIncreInfo.Energy1Info.errorCodeNum': 63, 'wattInfo.gridWatt': n }, as: `C${n}` });
  const C = (n: number): PanelAnswer => ({ again: `C${n}` });
  const old = (n: number, ...bodies: PanelAnswer[]): PanelAnswer[] => Array.from({ length: n }, (_, k) => bodies[k % bodies.length]!);
  const [A, B]: PanelAnswer[] = [{ again: 'A' }, { again: 'B' }];
  assert.deepEqual(await listed([code(1), ...old(40, A, B)]), [], '★ older ones after it: a critical three minutes later, before');
  assert.deepEqual(await listed([code(1), ...old(40, A, C(1))]), [], '★ in turn with it');
  assert.deepEqual(await listed([code(1), code(2), code(3), code(4), ...old(40, A, B)]), Array.from({ length: 41 }, (_, k) => 3 + k), 'control: a fault of three minutes stands through them');
  assert.deepEqual(await listed([code(1), A, B, code(2), code(3), code(4), code(5)]), [5, 6], 'read again after two of them: those two minutes are not counted');
  assert.deepEqual(await listed([code(1), code(2), ...old(10, C(1), C(2))]), Array.from({ length: 9 }, (_, k) => 3 + k), '★ a fault in TWO bodies, and those two in turn: no answer is without it, and it is alarmed after its three minutes');
  assert.deepEqual(await listed([code(1), code(2), A, ...old(10, C(1), C(2))]), [], 'one answer without it among them: the two with it are no newer than before');
  assert.deepEqual(await listed([code(1), 'replay', 'replay', 'replay', 'replay']), [3, 4], 'control: the same body again and again is alarmed, as before');
  assert.deepEqual(await listed([code(1), { pool: 40, gridSta: 1 }, ...old(5, C(1))], 2), [5, 6], 'control: after a restart an older body is all there is, and its code runs its three minutes, as before');
  assert.deepEqual(await listed([code(1), { pool: 40, gridSta: 1 }, ...old(12, C(1), A)], 2), [], 'and in turn with one that does not have it, it does not');
});

test('★★ when what the panel is SET to was read (a write is confirmed by a body that was sent after it): when the panel sent the body on show, and nothing while an older one is all that is known', async (t) => {
  const p = plant(t, 'one panel');
  const age = (): number | null => { const at = p.r.store.settingsReadAtMs(p.sn); return at == null ? null : p.ago(at); };
  const now = async (...answers: PanelAnswer[]): Promise<Array<number | null>> => { const out: Array<number | null> = []; for (const a of answers) { await p.poll(a); out.push(age()); } return out; };
  const [A, B]: PanelAnswer[] = [{ again: 'A' }, { again: 'B' }];
  assert.equal(p.r.store.settingsReadAtMs('NONE'), null);
  assert.deepEqual(await now({ pool: 40, ...STILL, as: 'A' }, { pool: 40, ...STILL, as: 'B' }), [0, 0]);
  assert.deepEqual(await now('replay', 'offline', A, B), [1, 2, 3, 4], 'the same body, none, and older ones');
  assert.deepEqual(await now({ same: 'B' }, { same: 'B', with: { ch1ForceCharge: 'FORCE_CHARGE_ON' } }, 'replay'), [0, 0, 1], '★ an upload with the same figures is one of its own, with another switch or without');
  assert.deepEqual(await now(...Array<PanelAnswer>(5).fill('offline'), { pool: 40, ...STILL, uploadedMinAgo: 4 }, 'replay'), [2, 3, 4, 5, 6, 4, 5], '★★ it has just come, and was sent four minutes ago: an OFF written two minutes ago is not in it');
  p.r.restart();
  assert.deepEqual(await now(A, B), [null, null], 'after a restart: of before it');
  assert.deepEqual(await now({ pool: 40, ...STILL }), [0]);
});

test('★★★ v1.231.0 — a panel\'s own last word on its reserve (what "Refresh cloud" goes by): that of the newest body known of it and as old as that is, whatever is on show, and over a restart', async (t) => {
  const p = plant(t, 'one panel');
  const word = (): [number, number | null] | null => { const w = p.r.store.reserveWord(p.sn); return w == null ? null : [w.pct, p.ago(w.atMs)]; };
  const after = async (...answers: PanelAnswer[]): Promise<Array<ReturnType<typeof word>>> => { const out: Array<ReturnType<typeof word>> = []; for (const a of answers) { await p.poll(a); out.push(word()); } return out; };
  assert.equal(word(), null);
  assert.deepEqual(await after({ pool: 40, ...STILL, reserve: 30, as: 'A' }, { pool: 40, ...STILL, reserve: 15, as: 'B' }, 'replay', 'fails', { again: 'A' }), [[30, 0], [15, 0], [15, 1], [15, 2], [15, 3]], 'an older body says nothing');
  for (let i = 0; i < 20; i++) await p.poll('offline');
  assert.deepEqual(await after({ pool: 29, ...STILL, reserve: 16, uploadedMinAgo: 19, as: 'left' }, 'replay'), [[16, 19], [16, 20]], '★ the one that the cloud was left with is late, and no reading of now: it is the last word all the same');
  assert.equal(p.r.store.settingsReadAtMs(p.sn), null);
  p.r.restart();
  assert.deepEqual(word(), [16, 20], '★★★ before the panel has answered, too');
  assert.deepEqual(await after('fails', { again: 'A' }, { again: 'left' }, { pool: 29, ...STILL, reserve: 25 }), [[16, 20], [16, 21], [16, 22], [25, 0]], '★★★ and while an older one is all there is');
});

test('★★ v1.231.0 — …of answers without an upload mark: as old as its figures are, unless the reserve is another', async (t) => {
  const p = plant(t, 'one panel', { unmarked: true });
  const out: Array<[number, number | null]> = [];
  for (const a of [{ pool: 40, ...STILL, reserve: 30 }, 'replay', 'replay', { pool: 39, ...STILL, reserve: 30, as: 'B' }, 'replay', { same: 'B', with: { backupReserveSoc: 15 } }, 'replay'] as PanelAnswer[]) {
    await p.poll(a); const w = p.r.store.reserveWord(p.sn)!; out.push([w.pct, p.ago(w.atMs)]);
  }
  assert.deepEqual(out, [[30, 0], [30, 1], [30, 2], [30, 0], [30, 1], [15, 0], [15, 1]]);
});

test('★★★ the older body is the LIKELIER one (what is on show is one body that nothing bore out in ten minutes, and it says more): it is shown whole, as it came, and as old as it is', async (t) => {
  const p = plant(t, 'one panel');
  for (const pool of [24, 24, 23]) await p.poll({ pool, ...STILL });
  await p.poll({ pool: 22, ...STILL, reserve: 30, as: 'last' });
  await p.poll({ pool: 60, ...STILL, reserve: 50, as: 'far off' });
  for (let i = 0; i < 20; i++) await p.poll('offline');
  await p.poll({ pool: 57, ...IMPORT });
  const logs: string[] = [];
  p.r.store.setLogger((m: string) => logs.push(m));
  const shows = (): unknown[] => {
    const { projection: j, bodyOlder, olderBodyPct, shownBodySinceMs } = p.panel();
    return [j.backupBatPercent, j.backupReserveSoc, j.gridWatt, bodyOlder, olderBodyPct, p.ago(shownBodySinceMs)];
  };
  for (let m = 1; m <= 10; m++) {
    await p.poll({ again: 'last' });
    assert.deepEqual(shows(), [57, 10, 900, undefined, 22, m], `${m} minutes: the newest`);
  }
  await p.poll({ again: 'last' });
  assert.deepEqual(shows(), [22, 30, 0, true, 22, 33], '★ then the other, with its own reserve and no import, not its 22 % beside the 900 W of the false one');
  for (let m = 0; m < 35; m++) await p.poll({ again: 'last' });
  assert.deepEqual([shows(), logs.filter((l) => /older body/.test(l)).length], [[22, 30, 0, true, 22, 68], 1], 'served on and on, it is the one on show: the log does not say once more that nothing of it is');
  await p.poll({ again: 'far off' });
  assert.deepEqual(shows(), [22, 30, 0, true, 60, 69], 'one less old than it, of 60 %: a rise too far to be true. The 22 stays, and so does the body it is of, not the reserve of 50 beside it');
});

test('★★ an old body WITHOUT the pool\'s figures, again and again: the newest one\'s percent stays for the three minutes it would over a new body like it, and is unknown then; the rest of the newest stays on show', async (t) => {
  const p = plant(t, 'one panel');
  await p.poll({ pool: null, ...STILL, reserve: 50, as: 'bare' });
  await p.poll({ pool: 40, ...STILL });
  await p.poll({ pool: 40, ...IMPORT, as: 'N' });
  const shows = (): unknown[] => { const j = p.panel().projection; return [j.backupBatPercent, j.backupReserveSoc, j.gridWatt]; };
  for (let m = 1; m <= 6; m++) {
    await p.poll({ again: 'bare' });
    assert.deepEqual(shows(), [m <= 3 ? 40 : null, 10, 900], `${m} minutes`);
  }
  await p.poll({ again: 'N' });
  assert.deepEqual(shows(), [40, 10, 900], 'and it is back with a body that has one');
});

test('★★ three minutes of old bodies, then its quota FAILS: past the five minutes the device list alone makes what is on show no reading of now, by its age', async (t) => {
  const p = plant(t, 'one panel');
  await atTheFloor(p);
  for (let m = 1; m <= 3; m++) await p.poll({ again: m % 2 ? 'A' : 'B' });
  for (let m = 4; m <= 8; m++) {
    await p.poll('fails');
    const counts = m <= 5;
    assert.deepEqual([p.isNow(), p.onTheGrid(), p.card(), p.ago(p.panel().shownBodySinceMs), p.panel().contentStaleSinceMs], [counts, counts, counts ? 'warning' : 'critical', m, null], `${m} minutes`);
  }
});

test('★★ the host clock is set back an hour while two old bodies come in turn: the four minutes are counted again from there, not an hour later', async (t) => {
  const p = plant(t, 'one panel');
  await atTheFloor(p);
  for (let m = 1; m <= 3; m++) await p.poll({ again: m % 2 ? 'A' : 'B' });
  p.r.advance(-60 * MIN);
  for (let m = 0; m <= 20; m++) {
    await p.poll({ again: m % 2 ? 'A' : 'B' });
    assert.equal(p.isNow(), false, 'N lies ahead of the clock now, and is no reading of now');
    assert.equal(p.ago(p.panel().contentStaleSinceMs), m < 4 ? null : m, `${m} minutes after the step`);
  }
});

test('★★★ a body whose watts have all been sent before is no old one where ANYTHING ELSE in it is new: the setting a write has just made, a new grid word, the state, the temperature or the flow of a slot show at that poll', async (t) => {
  const slot = 'pd303_mc.backupIncreInfo.Energy1Info.';
  const ofSlot = (x: Panel) => (x.projection as unknown as { sources: Array<Record<string, unknown>> }).sources[0]!;
  const NEW: Array<[string, Record<string, unknown>, (x: Panel) => unknown, unknown]> = [
    ['the reserve', { backupReserveSoc: 20 }, (x) => x.projection.backupReserveSoc, 20],
    ['the grid word', { 'pd303_mc.masterIncreInfo.gridSta': 0 }, (x) => [x.projection.gridConnected, x.lastGridReading?.connected], [false, false]],
    ['the force charge', { ch1ForceCharge: 'FORCE_CHARGE_ON' }, (x) => ofSlot(x).forceCharge, 'FORCE_CHARGE_ON'],
    ['a slot\'s error code', { [`${slot}errorCodeNum`]: 63 }, (x) => ofSlot(x).errorCodeNum, 63],
    ['a slot that has let go of its Core', { [`${slot}isConnect`]: 0 }, (x) => ofSlot(x).isConnected, false],
    ['a battery that is hot now', { [`${slot}emsBatTemp`]: 57 }, (x) => ofSlot(x).emsBatTemp, 57],
    ['a slot that has begun to give', { [`${slot}outputPower`]: 1130 }, (x) => ofSlot(x).outputWatts, 1130],
  ];
  for (const [what, raw, read, says] of NEW) {
    const p = plant(t, 'one panel');
    await p.poll({ pool: 40, gridSta: 1, as: 'a' });
    await p.poll({ pool: 40, gridSta: 1 });
    await p.poll({ same: 'a', with: raw });
    assert.deepEqual([read(p.panel()), p.panel().shownBodySinceMs, p.panel().olderBodyPct], [says, undefined, undefined], `${what}: shown, and no old body`);
    await p.poll({ again: 'a' });
    assert.deepEqual([read(p.panel()), p.ago(p.panel().shownBodySinceMs), p.panel().olderBodyPct], [says, 1, 40], `${what}: the one without it is older, and does not take it back`);
  }
});

test('★★ a body whose pool and watts have stopped while the temperature of a slot moves on: its pool was read when it first came, not at the last of them', async (t) => {
  const p = plant(t, 'one panel');
  await p.poll({ pool: 80, ...STILL });
  await p.poll({ pool: 40, ...STILL, as: 'x' }); // forty points at once: refused over the 80, for ten minutes
  let m = 0;
  while (m < 20 && p.panel().projection.backupBatPercent === 80) await p.poll({ again: 'x', with: { 'pd303_mc.backupIncreInfo.Energy1Info.emsBatTemp': 30 + (m += 1) } });
  const { poolRead } = p.r.device(p.sn);
  assert.deepEqual([poolRead?.pct, p.ago(poolRead?.atMs)], [40, m], `shown ${m} minutes after it came`);
});

test('★★ a body in which only a setting changed is on file as well: after a restart the one of before the write is an older one', async (t) => {
  const p = plant(t, 'one panel');
  await p.poll({ pool: 40, gridSta: 1, as: 'a' });
  await p.poll({ same: 'a', with: { backupReserveSoc: 20 } });
  p.r.restart();
  await p.poll({ again: 'a' });
  assert.deepEqual([p.panel().bodyOlder, p.ago(p.panel().shownBodySinceMs)], [true, 1], 'its reserve of 10 is no answer to the write');
});

test('★★★ the add-on restarts, and the first answer is an OLDER body: there is nothing else to show, but its pool is not shown, and it is as old as its first arrival, on file: no reading of now, and the clock of the telemetry-blind alarm begins in this process', async (t) => {
  const p = plant(t, 'one panel');
  await atTheFloor(p);
  for (let i = 0; i < 90; i++) await p.poll('offline');
  p.r.restart();
  for (let m = 0; m <= 3; m++) {
    await p.poll({ again: 'A' });
    const x = p.panel();
    assert.deepEqual([x.projection.backupBatPercent, x.bodyOlder, p.ago(x.shownBodySinceMs), p.isNow()], [null, true, 93 + m, false], 'A came three minutes before N, which said less: its 13 % are not what the pool holds');
    assert.equal(p.ago(p.r.store.panelContentSinceMs([p.sn])), m, 'not an hour and a half: a failed quota would be a critical at once');
    assert.equal(nightPlanPanelVerdict(p.r.device(p.sn), Date.now(), true).ageMs, Date.now() - p.panel().shownBodySinceMs!, 'the plan is told the age of the figures');
  }
  await p.poll({ pool: 9, ...STILL });
  assert.deepEqual([p.panel().projection.backupBatPercent, p.panel().bodyOlder, p.panel().shownBodySinceMs, p.isNow()], [9, undefined, undefined, true]);
});

test('★★★ after a restart the one on show can itself be an old one: it gives way to one less old, and not to one older still', async (t) => {
  const p = plant(t, 'one panel');
  for (const [i, as] of ['a', 'b', 'c'].entries()) await p.poll({ pool: 43 - i, gridSta: 1, reserve: 20 + i, as });
  await p.poll({ pool: 40, gridSta: 1, reserve: 30 });
  p.r.restart();
  const seen: unknown[] = [];
  for (const again of ['b', 'a', 'c', 'b', 'a']) {
    await p.poll({ again });
    seen.push([p.panel().projection.backupReserveSoc, p.panel().projection.backupBatPercent, p.panel().bodyOlder, p.ago(p.panel().shownBodySinceMs)]);
  }
  assert.deepEqual(seen, [[21, null, true, 2], [21, null, true, 3], [22, null, true, 3], [22, null, true, 4], [22, null, true, 5]]);
});

test('★★★ the watchdog of changed settings goes by the body on show: an older copy with another reserve, minute after minute, is no change of it, nor is the next new body one back, before or after a restart', async (t) => {
  const { evaluateDrift, extractSettingsSurface, freshDriftState } = await import('../src/settingsDrift.js');
  const p = plant(t, 'one panel');
  const drift = freshDriftState(); // on file in the add-on: it outlives a restart
  const changes = async (...answers: PanelAnswer[]): Promise<string[]> => {
    const said: string[] = [];
    for (const a of answers) {
      await p.poll(a); // one tick of the watchdog a minute, as the polls
      const surface = extractSettingsSurface([{ sn: p.sn, label: 'Panel', kind: 'shp2', raw: p.r.store.getSettingsRaw(p.sn) }]);
      said.push(...evaluateDrift(drift, surface, Date.now()).confirmedChanges.map((c) => `${c.key}: ${c.from} to ${c.to}`));
    }
    return said;
  };
  const now: PanelAnswer = { pool: 40, gridSta: 1, reserve: 20 };
  const OLD: PanelAnswer = { again: 'old' };
  assert.deepEqual(await changes({ pool: 41, gridSta: 1, reserve: 50, as: 'old' }, now, now), ['Panel · backupReserveSoc: 50 to 20'], 'control: a write, read twice');
  assert.deepEqual(await changes(OLD, OLD, OLD, now, now), [], 'the cloud goes back for three minutes');
  p.r.restart();
  assert.deepEqual(await changes(OLD, OLD, OLD, now, now), [], 'and again as the first answers after a restart');
});

test('★★★ an older body\'s word on the grid is no reading of it, in either direction, in memory or on file', async (t) => {
  for (const [what, was, is] of [['the grid was there then, and is gone now', 1, 0], ['it was gone then, and is there now', 0, 1]] as const) {
    const p = plant(t, 'one panel');
    const file = process.env.GRID_READING_PATH!;
    await p.poll({ pool: 40, gridSta: was, as: 'then' });
    await p.poll({ pool: 40, gridSta: is, as: 'now' });
    const [reading, onFile] = [p.panel().lastGridReading, existsSync(file) ? readFileSync(file, 'utf8') : null];
    assert.deepEqual([reading?.connected, onFile != null], [is === 1, true]);
    await p.poll({ again: 'then' });
    assert.deepEqual([p.panel().lastGridReading, readFileSync(file, 'utf8')], [reading, onFile], what);
    p.r.restart();
    for (let i = 0; i < 2; i++) await p.poll({ again: 'then' });
    assert.deepEqual([p.panel().projection.gridConnected, p.panel().bodyOlder], [was === 1, true], 'premise: after a restart it is all there is to show');
    assert.deepEqual([p.panel().lastGridReading?.connected, readFileSync(file, 'utf8')], [is === 1 ? undefined : false, onFile], `★ ${what}: nor is it one then; a grid that is lost stays lost`);
    await p.poll({ pool: 40, gridSta: was });
    assert.equal(p.panel().lastGridReading?.connected, was === 1, 'control: a new body\'s is');
  }
});

test('★★★ the power fails and takes the internet along. Both are back, and the cloud still answers with the "grid not detected" of the cut: to the night charge the grid is unknown until the panel itself answers', async (t) => {
  const { resolveGridBackstop } = await import('../src/gridState.js');
  const CUT = { pool: 60, gridSta: 0, gridWatt: 0 } as const;
  for (const [what, before, then] of [
    ['an upload that no poll had seen', [], { ...CUT, uploadedMinAgo: 24 }],
    ['the last answer before the line went', [{ ...CUT, as: 'cut' }], { again: 'cut' }],
  ] as Array<[string, PanelAnswer[], PanelAnswer]>) {
    const p = plant(t, 'one panel');
    /** What both deciders of the night are given (index.ts gridPresent), with the grid declared as here. */
    const night = (): boolean | null => {
      const g = resolveGridBackstop({ devices: p.r.store.get().devices, gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: true, nowMs: Date.now() });
      return g.present ? true : g.presenceUnknown || g.staleWord ? null : false;
    };
    const go = async (a: PanelAnswer): Promise<boolean | null> => { await p.poll(a); return night(); };
    for (let i = 0; i < 3; i++) assert.equal(await go({ pool: 60, ...IMPORT }), true);
    for (const a of before) assert.equal(await go(a), false, `${what}: read as it was so, it is a loss`);
    for (let i = 1; i <= 25; i++) assert.equal(await go('offline'), before.length > 0 ? null : true, `${what}: dark for ${i} minutes`);
    for (let i = 1; i <= 13; i++) {
      assert.equal(await go(i === 1 ? then : 'replay'), null, `★ ${what}: served for ${i} minutes, "gone" before`);
      assert.equal(p.panel().projection.gridConnected, false, 'premise: that is what is on show');
    }
    assert.equal(await go({ pool: 60, ...IMPORT }), true, `${what}: the panel itself`);
    assert.equal(await go({ pool: 60, gridSta: 0, gridWatt: 0 }), false, `${what}: and a loss that is read is one at once`);
  }
});

test('★ after a restart the old body is itself the one on show, but for its pool: the log says that, and not that none of it is', async (t) => {
  const p = plant(t, 'one panel');
  await atTheFloor(p);
  p.r.restart();
  const logs: string[] = [];
  p.r.store.setLogger((m: string) => logs.push(m));
  const said = (): string[] => logs.filter((l) => /older body/.test(l)).map((l) => l.replace(/ \(its pool.*?\)|,? ?sn=\w+/g, ''));
  for (let m = 0; m < 4; m++) await p.poll({ again: 'A' });
  const shown = 'backup-pool: the cloud serves an older body of this panel — it is shown but for its pool, which reads unknown until a newer one comes (the pool\'s last figure: 10%)';
  assert.deepEqual([p.panel().projection.backupBatPercent, said()], [null, [shown]]);
  await p.poll({ again: 'N' });
  p.r.advance(30 * 60_000);
  await p.poll({ again: 'A' });
  assert.deepEqual([p.panel().projection.backupBatPercent, said()], [10, [shown, 'backup-pool: the cloud serves an older body of this panel — none of it is shown, the figures of a newer one stay (pool 10%)']], 'control: over a newer one it does');
});

test('★★ the log says it once in half an hour, with both percents, and says when a new body has come', async (t) => {
  const p = plant(t, 'one panel');
  const logs: string[] = [];
  p.r.store.setLogger((m: string) => logs.push(m));
  await atTheFloor(p);
  const said = (re: RegExp): number => logs.filter((l) => re.test(l)).length;
  for (let m = 1; m <= 29; m++) await p.poll({ again: m % 2 ? 'A' : 'B' });
  assert.equal(said(/serves an older body of this panel \(its pool: 13%\) — none of it is shown, the figures of a newer one stay \(pool 10%/), 1);
  assert.equal(said(/older body/), 1);
  assert.equal(said(/holding last-good/), 0, 'it is no reconnect blip');
  assert.equal(said(/no new payload for 4 min — the cloud answers with older ones/), 1);
  await p.poll({ again: 'A' });
  await p.poll({ again: 'B' });
  assert.deepEqual([said(/older body/), said(/no new payload/)], [2, 1]);
  assert.equal(said(/a new payload has come/), 0);
  await p.poll({ pool: 10, ...IMPORT });
  assert.equal(said(/a new payload has come/), 1);
});
