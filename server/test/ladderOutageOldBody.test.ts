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
  for (const [what, body] of [
    ['one old body, again and again', () => 'A'],
    ['two old bodies in turn', (m: number) => (m % 2 ? 'A' : 'B')],
    ['one for four minutes, once the other', (m: number) => (m % 5 ? 'A' : 'B')],
  ] as Array<[string, (m: number) => string]>) {
    test(`★★★ ${which}: the grid gone, the panel's feed stopped at 80 %, the cloud serving ${what}: from ten minutes on the ladder reads the Cores, and each rung is spoken as they pass it`, async (t) => {
      const p = plant(t, which, 'off');
      await p.r.polls(3, p.at({ pool: 81, gridSta: 0 }, 81));
      await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'B' }, 80));
      await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'A' }, 80));
      const said: Array<[number, string]> = [];
      for (let m = 1; m <= 71; m++) {
        await p.r.poll(p.at({ again: body(m) }, 80 - m));
        if (m <= 8) assert.equal(p.reads(), 'panel', `minute ${m}: both bodies are under ten minutes old, and are read as before`);
        for (const line of p.fresh()) said.push([80 - m, line]);
      }
      assert.deepEqual(said.map(([, line]) => line), [50, 40, 30, 20, 15, 10].map(p.say));
      for (const [i, pct] of [50, 40, 30, 20, 15, 10].entries()) assert.ok(pct - said[i][0] <= 2, `${pct} % is spoken with the Cores at ${said[i][0]} %`);
    });
  }

  test(`★★ ${which}: two old bodies in turn for fourteen minutes, then a new one: it is read at once, alone, and the old ones after it are old`, async (t) => {
    const p = plant(t, which, 'off');
    await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'B' }, 80));
    await p.r.poll(p.at({ pool: 80, gridSta: 0, as: 'A' }, 80));
    for (let m = 1; m <= 14; m++) await p.r.poll(p.at({ again: m % 2 ? 'A' : 'B' }, 80 - m));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.kept], ['cores-below', 80]);
    await p.r.poll(p.at({ pool: 66, gridSta: 0 }, 66));
    assert.deepEqual([p.reads(), p.r.feed(p.sn)!.soc], ['panel', 66]);
    await p.r.poll(p.at({ again: 'A' }, 65));
    assert.notEqual(p.reads(), 'panel', 'a body that first arrived a quarter of an hour ago');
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
    assert.deepEqual([v.backstopping, v.knownGone, v.oldWord], [false, false, true], 'the old body vetoes the declared grid as before, and is no knowledge');
    const plantWide = liveGridBackstop(p.r.store.get().devices);
    assert.deepEqual([plantWide.backstopping, plantWide.knownGone, plantWide.oldWord], [false, false, true], 'and the plant\'s verdict says so of that pool');
    // The grid is lost for good, by a body the cloud has not served before.
    ha.state = 'off';
    await p.r.poll(p.at({ pool: 10, gridSta: 0 }, 10));
    assert.deepEqual([p.fresh(), p.owed()], [[p.say(10)], []]);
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

test('★★★ the memory of bodies: each keeps its first arrival; an older one is one that another has followed, by the order of arrival whatever the clock does; the last sixty-four served are kept', () => {
  let bodies: ReturnType<typeof advanceBodies>['bodies'] | undefined;
  const serve = (witness: string, nowMs: number): [number, boolean] => {
    const r = advanceBodies(bodies, witness, nowMs);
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
  // Sixty-two more: B, not served for the longest time, is the one that goes. A, the first to arrive, was served since, and stays.
  for (let i = 0; i < SHP2_BODIES_KEPT - 2; i++) serve(`n${i}`, 10_000 + i);
  assert.equal(bodies!.size, SHP2_BODIES_KEPT);
  assert.deepEqual([bodies!.has('A'), bodies!.has('B')], [true, false]);
  const before = new Map(bodies);
  advanceBodies(bodies, 'one more', 99_000);
  assert.deepEqual([...bodies!], [...before], 'the memory handed in is not changed');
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
