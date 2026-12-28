/**
 * v1.221.0 — THE CLOUD ANSWERS WITH WHAT IT HAS: a body of the panel served again AFTER ANOTHER ONE is not a new reading.
 *
 * The store told a repeat by the body of the poll before alone. So two old bodies served in turn were a new reading each
 * minute: the kept 80 % never grew old, and the ladder said nothing while the pool ran from 80 to 1 % on its Cores' own
 * streams. A body without circuit readings in between (it cannot be judged) had the same effect: the old body after it
 * counted as just arrived. And the body of an outage, served again after the panel had reported the grid back, was taken for
 * knowledge that the grid is gone: a critical that waits for that knowledge was announced on it, with the grid there.
 *
 * Now each body keeps the time it FIRST arrived, and what an older one says of the grid is what the panel saw then
 * (shp2Shadow.ts advanceBodies; snapshot.ts poolRead, bodyOlder; gridState.ts oldWord). Each case below has its control: a
 * new body is read at once, and a grid that is really lost is announced.
 *
 * On the real store, ladders and grid resolver (helpers/ladderOutageRig.ts), every reply an event of its own where the grid is
 * judged. Serials are made up.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { ha, GRID_ENTITY } from './helpers/ladderOutageRig.js';
import type { PanelAnswer, PollStep } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';
import type { Which } from './helpers/ladderPlants.js';

const { advanceBodies, SHP2_BODIES_KEPT } = await import('../src/shp2Shadow.js');
const { resolveGridBackstop, liveGridBackstop } = await import('../src/gridState.js');
const { gridWord } = await import('../src/socGridDispatch.js');

const gives = (soc: number, outW = 700) => ({ soc, inW: 0, outW });

/** The plant, with a grid sensor in Home Assistant, and one poll's answers with each reply an event of its own. */
function plant(t: TestContext, which: Which, sensor: 'on' | 'off') {
  process.env.GRID_PRESENCE_ENTITY = GRID_ENTITY;
  ha.state = sensor;
  t.after(() => { delete process.env.GRID_PRESENCE_ENTITY; ha.state = null; });
  const p = plantOf(t, which, { reserve: 5, realGrid: true });
  const at = (panel: PanelAnswer, soc: number, outW = 700): PollStep => ({ ...p.step(panel, gives(soc, outW), gives(soc, outW)), order: [p.sn] });
  return { ...p, at, reads: () => p.r.feed(p.sn)!.reads };
}

for (const which of PLANTS) {
  // The same outage, the cloud with one old body and with two: what it serves is no difference to the pool behind it.
  for (const [what, body, until] of [
    ['the last body, again and again', () => 'A', 9],
    ['that one and the one before it in turn', (m: number) => (m % 2 ? 'A' : 'B'), 2],
    ['that one for four minutes, once the one before it', (m: number) => (m % 5 ? 'A' : 'B'), 5],
  ] as Array<[string, (m: number) => string, number]>) {
    test(`★★★ ${which}: the grid gone, the panel's feed stopped at 80 %, the cloud serving ${what}: the ladder reads the Cores from the first older one on, or from ten minutes, and each rung is spoken as they pass it`, async (t) => {
      const p = plant(t, which, 'off');
      await p.r.polls(3, p.at({ pool: 81, gridSta: 0 }, 81));
      await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'B' }, 80));
      await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'A' }, 80));
      const said: Array<[number, string]> = [];
      for (let m = 1; m <= 71; m++) {
        await p.r.poll(p.at({ again: body(m) }, 80 - m));
        if (m !== 9 || until !== 9) assert.equal(p.reads(), m < until ? 'panel' : 'cores-below', `minute ${m}`);
        for (const line of p.fresh()) said.push([80 - m, line]);
      }
      assert.deepEqual(said.map(([, line]) => line), [50, 40, 30, 20, 15, 10].map(p.say));
      for (const [i, pct] of [50, 40, 30, 20, 15, 10].entries()) assert.ok(pct - said[i][0] <= 2, `${pct} % is spoken with the Cores at ${said[i][0]} %`);
    });
  }

  test(`★★★ ${which}: the pool at 22 % and falling, and the cloud goes back to older bodies with the Cores streaming: 20 and 15 % are said as the Cores pass them, not ten minutes after the panel's last word`, async (t) => {
    const p = plant(t, which, 'off');
    for (const [soc, as] of [[26, 'C'], [25, 'B'], [24, 'A'], [23, 'last'], [22, 'end']] as Array<[number, string]>) await p.r.poll(p.at({ pool: soc, gridSta: 0, as }, soc));
    p.fresh();
    const said: Array<[number, string]> = [];
    for (let m = 1; m <= 9; m++) {
      await p.r.poll(p.at({ again: ['A', 'B', 'C'][m % 3]! }, 22 - m));
      for (const line of p.fresh()) said.push([22 - m, line]);
    }
    assert.deepEqual(said.map(([, line]) => line), [20, 15].map(p.say));
    for (const [i, pct] of [20, 15].entries()) assert.ok(pct - said[i][0] <= 2, `${pct} % is spoken with the Cores at ${said[i][0]} %`);
  });

  test(`★★ ${which}: two old bodies in turn for fourteen minutes, then a new one: it is read at once, alone, and the old ones after it are old`, async (t) => {
    const p = plant(t, which, 'off');
    await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'B' }, 80));
    await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'A' }, 80));
    for (let m = 1; m <= 14; m++) await p.r.poll(p.at({ again: m % 2 ? 'A' : 'B' }, 80 - m));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.kept], ['cores-below', 80]);
    await p.r.poll(p.at({ pool: 66, gridSta: 0 }, 66));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.soc], ['panel', 66]);
    await p.r.poll(p.at({ again: 'A' }, 65));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.soc], ['kept', 66], 'a body that first arrived a quarter of an hour ago does not take the place of the newer figure, a minute old (v1.225.0), which is only a kept one from here on');
    await p.r.poll(p.at({ pool: 64, gridSta: 0 }, 64));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.soc], ['panel', 64]);
  });

  test(`★★★ ${which}: the panel's old body with, every four minutes, one that carries no circuit reading and no pool figure: the old one after it has not just arrived`, async (t) => {
    const p = plant(t, which, 'off');
    await p.r.polls(3, p.at({ pool: 80, gridSta: 0, as: 'old' }, 80));
    for (let m = 1; m <= 32; m++) {
      await p.r.poll(p.at({ again: 'old' }, 80 - m));
      if (m % 4 === 0) p.r.store.setDeviceQuota(p.sn, { 'wattInfo.gridWatt': 0, backupReserveSoc: 5, 'pd303_mc.masterIncreInfo.gridSta': 0 } as never);
    }
    assert.deepEqual(p.fresh(), [p.say(50)]);
  });

  test(`★★★ ${which}: a critical is owed at 10 %; the grid is back, a new body says so, and the cloud serves the body of the outage once more: silent. A new body that says the grid is gone is announced`, async (t) => {
    const p = plant(t, which, 'on');
    await p.r.polls(3, p.at({ pool: 12, gridSta: 1, gridWatt: 900 }, 12, 0));
    ha.state = 'off';
    await p.r.poll(p.at({ pool: 11, gridSta: 0, as: 'outage' }, 11));
    await p.r.polls(9, p.at({ again: 'outage' }, 11));
    assert.equal(p.r.verdict(p.sn).knownGone, true, 'the panel\'s last body, though it is served again: the grid is gone');
    ha.state = 'on';
    await p.r.polls(3, p.at({ again: 'outage' }, 10, 0));
    p.fresh();
    await p.r.polls(2, p.at({ pool: 10, gridSta: 1, gridWatt: 900 }, 10, 0));
    assert.deepEqual([p.fresh(), p.owed()], [[p.advisory(10, false)], [10]], '10 % on the grid: an advisory, and its critical is owed');
    await p.r.polls(12, p.at({ again: 'outage' }, 10, 0));
    assert.deepEqual([p.fresh(), p.owed()], [[], [10]], 'the grid sensor says it is there, and so did the panel\'s last word');
    const v = p.r.verdict(p.sn);
    assert.deepEqual([v.backstopping, v.knownGone, v.oldWord], [true, false, false], 'nothing of the old body is shown (v1.225.0): the panel\'s last word is Grid OK, and the declared grid counts');
    const plantWide = liveGridBackstop(p.r.store.get().devices);
    assert.deepEqual([plantWide.backstopping, plantWide.knownGone, plantWide.oldWord], [true, false, false], 'and so says the plant\'s verdict of that pool');
    // The grid is lost for good, by a body the cloud has not served before.
    ha.state = 'off';
    await p.r.poll(p.at({ pool: 10, gridSta: 0 }, 10));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []]);
  });

  test(`★★★ ${which}: the same, and the add-on restarts: the body of the outage is the FIRST answer after it. It is shown as it came (there is nothing newer to show), it vetoes the declared grid, and it is no knowledge that the grid is gone: the critical waits`, async (t) => {
    const p = plant(t, which, 'off');
    await p.r.polls(3, p.at({ pool: 11, gridSta: 0 }, 11));
    await p.r.poll(p.at({ pool: 11, gridSta: 0, as: 'outage' }, 11));
    ha.state = 'on';
    await p.r.polls(2, p.at({ pool: 10, gridSta: 1, gridWatt: 900 }, 10, 0));
    assert.deepEqual([p.fresh(), p.owed()], [[p.advisory(10, true)], [10]], 'premise: 10 % on the grid, its critical owed');
    p.r.advance(59_000);
    p.r.restart();
    for (let n = 1; n <= 12; n++) {
      await p.r.poll(p.at({ again: 'outage' }, 10, 0));
      const d = p.r.device(p.sn) as { bodyOlder?: boolean; projection?: { gridConnected?: boolean | null } }, v = p.r.verdict(p.sn);
      assert.deepEqual([d.bodyOlder, d.projection?.gridConnected], [true, false], `answer ${n}: shown, and known to be an older one`);
      assert.deepEqual([v.backstopping, v.knownGone, v.oldWord], [false, false, true], `answer ${n}`);
      const plantWide = liveGridBackstop(p.r.store.get().devices);
      assert.deepEqual([plantWide.backstopping, plantWide.knownGone, plantWide.oldWord], [false, false, true], `answer ${n}: and so says the plant's verdict of that pool`);
      assert.deepEqual([p.fresh(), p.owed()], [[], [10]], `answer ${n}: silent, and still owed`);
    }
    ha.state = 'off';
    await p.r.poll(p.at({ pool: 10, gridSta: 0 }, 10));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []], 'a new body and the sensor say that it is gone: announced');
  });

  test(`★★★ ${which}: a rung crossed on the CORES' word alone, the grid there; the body of an earlier outage served again is no word that it is gone: its critical waits, and is announced when the grid sensor says so`, async (t) => {
    const p = plant(t, which, 'on');
    ha.state = 'off';
    await p.r.poll(p.at({ pool: 13, gridSta: 0, as: 'outage' }, 13));
    ha.state = 'on';
    await p.r.polls(2, p.at({ pool: 12, gridSta: 1, gridWatt: 900 }, 12, 0));
    await p.r.polls(12, p.at('offline', 12, 0));
    await p.r.polls(3, p.at('offline', 11, 0));
    await p.r.polls(4, p.at('offline', 10, 0));
    assert.deepEqual([p.fresh(), p.owed()], [[p.advisory(10, false)], [10]], 'the Cores at 10 %, the grid declared by its sensor: an advisory');
    await p.r.polls(3, p.at({ again: 'outage' }, 10, 0));
    assert.deepEqual([p.fresh(), p.owed()], [[], [10]]);
    ha.state = 'off';
    await p.r.polls(2, p.at({ again: 'outage' }, 10));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []]);
  });
}

test('★★★ the memory of bodies: each keeps its first arrival; an older one is one that another has followed, by the order of arrival whatever the clock does; each is kept for an hour of answers after it was last served, and the newest for good', () => {
  let bodies: ReturnType<typeof advanceBodies>['bodies'] | undefined;
  /** A body by its name: each is an upload of its own (the keys are shp2BodyKey's: count, time, digest; late ones: uploadMark.test.ts). */
  const key = (name: string): string => `${name}.0.x`;
  const serve = (name: string, nowMs: number): [number, boolean] => {
    const r = advanceBodies(bodies, key(name), nowMs);
    bodies = r.bodies;
    return [r.sinceMs, r.older];
  };
  assert.deepEqual(serve('A', 1000), [1000, false], 'the first');
  assert.deepEqual(serve('A', 2000), [1000, false], 'served again, nothing newer: the panel\'s last word still');
  assert.deepEqual(serve('B', 3000), [3000, false]);
  assert.deepEqual(serve('A', 4000), [1000, true], 'followed by B');
  assert.deepEqual(serve('A', 5000), [1000, true]);
  assert.deepEqual(serve('B', 6000), [3000, false], 'the newest, served again');
  // The host clock is set back an hour: a body that has not been served is the newest all the same.
  assert.deepEqual(serve('C', 500), [500, false]);
  assert.deepEqual(serve('B', 600), [3000, true]);
  assert.deepEqual(serve('C', 700), [500, false]);
  assert.deepEqual(serve('A', 800), [1000, true]);
  // An hour of others. B was served last at the eighth answer, C at the ninth, A at the tenth: A, the first to arrive, is the last to go.
  const KEPT = 64;
  assert.equal(SHP2_BODIES_KEPT, KEPT);
  for (let i = 11; i < 8 + KEPT; i++) serve(`n${i}`, 10_000 + i);
  const known = (): string => ['A', 'B', 'C'].filter((k) => bodies!.has(key(k))).join('');
  assert.equal(known(), 'ABC', '63 answers after it');
  const left = [serve('one', 98_000), known(), serve('two', 98_001), known(), serve('three', 98_002), known()].filter((x) => typeof x === 'string');
  assert.deepEqual(left, ['AC', 'A', ''], 'each at the 64th after its own last');
  const before = new Map(bodies);
  advanceBodies(bodies, key('one more'), 99_000);
  assert.deepEqual([...bodies!], [...before], 'the memory handed in is not changed');
  // ★ The newest is not forgotten, however long old ones are served behind it: forgotten, it would come back as one that has never been
  // seen, and the last of the old ones would be the newest until then, its figures those of now.
  bodies = undefined;
  serve('old', 1); serve('older', 2); serve('the newest', 3);
  for (let i = 0; i < 2 * KEPT; i++) assert.deepEqual(serve(i % 2 ? 'old' : 'older', 10 + i), [i % 2 ? 1 : 2, true]);
  assert.deepEqual(serve('the newest', 99_000), [3, false]);
});

test('★★★ the resolver: only where every word that the grid is gone is an OLDER body\'s is it an old word; any other evidence, or another panel\'s own word, makes it known', () => {
  const NOW = 1_760_000_000_000;
  const panel = (sn: string, connected: boolean | null, bodyOlder?: true, gridWatt = 0) => ({
    sn, deviceName: sn, productName: 'Smart Home Panel 2', online: true, lastQuotaAtMs: NOW - 60_000, contentStaleSinceMs: null, bodyOlder,
    projection: { kind: 'shp2', gridConnected: connected, gridSta: connected == null ? null : connected ? 1 : 0, gridWatt, circuits: [], sources: [] },
  });
  const [P1, P2] = ['PANEXXX00XXX0001', 'PANEXXX00XXX0002'];
  const verdict = (panels: Array<ReturnType<typeof panel>>, more: { entity?: string | null; persisted?: boolean; declared?: boolean } = {}) => {
    const v = resolveGridBackstop({
      devices: Object.fromEntries(panels.map((p) => [p.sn, p])) as never,
      gridEntityConfigured: more.entity !== undefined,
      gridEntity: more.entity == null ? null : { state: more.entity } as never,
      gridEntityStale: false,
      gridAvailableFallback: more.declared ?? false,
      persistedGridAbsent: more.persisted ? { sta: 0, atMs: NOW - 3_600_000 } as never : null,
      nowMs: NOW,
    });
    const w = gridWord(v);
    return { backstopping: v.backstopping, gone: w.gone, unheard: w.unheard, oldWord: v.oldWord, presenceUnknown: v.presenceUnknown };
  };
  const known = { backstopping: false, gone: true, unheard: false, oldWord: false, presenceUnknown: false };
  const old = { backstopping: false, gone: false, unheard: true, oldWord: true, presenceUnknown: false };
  const unheard = { backstopping: false, gone: false, unheard: true, oldWord: false, presenceUnknown: true };
  assert.deepEqual(verdict([panel(P1, false)]), known, 'the panel\'s last body says so');
  assert.deepEqual(verdict([panel(P1, false, true)]), old, 'an older one does');
  assert.deepEqual(verdict([panel(P1, false, true)], { declared: true }), old, '… and vetoes a declared grid all the same');
  assert.deepEqual(verdict([panel(P1, false, true)], { entity: 'on' }), old);
  assert.deepEqual(verdict([panel(P1, false, true)], { entity: 'off' }), known, 'the grid sensor says so too');
  assert.deepEqual(verdict([panel(P1, false, true), panel(P2, false)]), known, 'another panel\'s last word');
  assert.deepEqual(verdict([panel(P1, false, true), panel(P2, false, true)]), old);
  assert.deepEqual(verdict([panel(P1, null, true)]), unheard, 'an older body that says nothing of the grid: nothing is heard');
  // The operator has just cleared the veto (POST /api/grid-veto/clear), so the panel is no vetoer; what it says is a word all the same.
  const cleared = (p: ReturnType<typeof panel>) => ({ ...p, gridVetoClearedAtMs: NOW });
  assert.deepEqual(verdict([cleared(panel(P1, false))]), known, 'the panel\'s last body');
  assert.deepEqual(verdict([cleared(panel(P1, false, true))]), old);
  // The word of a panel dark since a restart is the one kept from before it: its last.
  const dark = { ...panel(P1, null), projection: undefined, lastGridReading: { connected: false, sta: 0, atMs: NOW - 3_600_000 } } as unknown as ReturnType<typeof panel>;
  assert.deepEqual(verdict([dark]), known);
  assert.deepEqual(verdict([dark, panel(P2, false, true)]), known, '… beside another panel\'s older one');
  assert.deepEqual(verdict([], { persisted: true }), known, 'no panel in the list: its last word from before the restart, as before');
  const there = { backstopping: true, gone: false, unheard: false, oldWord: false, presenceUnknown: false };
  assert.deepEqual(verdict([panel(P1, false, true), panel(P2, true)]), old, 'another panel\'s Grid OK does not outweigh it, as before (any panel\'s "no grid" counts)');
  assert.deepEqual(verdict([panel(P1, false, true), panel(P2, true, undefined, 900)]), there, 'an import measured now does: nothing rests on the old word');
  assert.deepEqual(verdict([panel(P1, true, true)]), there, 'Grid OK from an older body is believed as before');
});
