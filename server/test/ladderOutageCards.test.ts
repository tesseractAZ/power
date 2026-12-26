/**
 * v1.221.0 — WHAT THE DASHBOARD SAYS OF AN OUTAGE WHILE THE LADDER READS THE POOL'S CORES: one account, the voice's.
 *
 * The ladder speaks on the Cores' word ("Critical alarm. Backup pool at 10 percent"), and the dashboard goes on showing the
 * panel's kept figure. So the alarm that stands meanwhile has to say what the ladder reads, and nothing against it:
 *   - the panel listed offline: "Reserve alarm blind" is judged by the grid verdict the LADDER goes by (alerts.ts
 *     ConnectivityContext.ladderGridOf). By the panel's kept 60 % the pool was far from its reserve, a grid only declared was
 *     trusted, and the card said "The grid is available as backup" beside a spoken "Restore charge immediately". Critical by
 *     that verdict alone it is loud on the card and in the push, and for the VOICE the warning it was (Alert.voiceSeverity):
 *     a red of its own took the place of "Alarm system is blind", and refused the ladder's own next level;
 *   - the panel listed online, its quota failing or its body served again: no "Reserve alarm blind" stands there, and "Panel
 *     is not answering" / "Panel data is stale" ends with what each pool's ladder reads (alerts.ts ladderOnCores).
 *
 * On the real store, ladders and grid resolver, the alert context built as the monitor builds it (helpers/ladderOutageRig.ts);
 * the monitor's own wiring: test/ladderFeedSourceMonitor.test.ts. Serials are made up.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CoreAnswer, PanelAnswer, PollStep } from './helpers/ladderOutageRig.js';
import { PLANTS, plantOf } from './helpers/ladderPlants.js';
import type { LadderFeed } from '../src/ladderFeed.js';
import type { Alert } from '../src/alerts.js';

const { ladderOnCores } = await import('../src/alerts.js');
const { setReserveArbitrageRaised, resetReserveArbitrageRaised, setOwnerReserveFloorPct, resetOwnerReserveFloorPct } = await import('../src/nightChargeActuator.js');
const { speakableAlerts, conditionFromAlerts, conditionNamePool } = await import('../src/broadcast.js');
const { pickPrimaryAlert } = await import('../src/ttsService.js');
const carries = (soc: number): CoreAnswer => ({ soc, inW: 0, outW: 700 });
/** What the voice makes of these alerts, as its tick does (broadcast.ts): the level, the one alert named, the warnings counted. */
const voice = (alerts: Alert[]) => {
  const speakable = speakableAlerts(alerts, Date.now(), () => undefined);
  const { level, warningFingerprints } = conditionFromAlerts(speakable);
  return { level, names: level === 'green' ? null : pickPrimaryAlert(conditionNamePool(speakable), level)?.id ?? null, warningFingerprints };
};
const NO_TELEMETRY: Alert = { id: 'telemetry-blind', severity: 'critical', category: 'Connectivity', device: 'Power add-on', title: 'Alarm system is blind — no telemetry', detail: 'No telemetry for 10 minutes.' };
const NOT_COUNTED_ON = ' A setting or a grid sensor says the grid is there. With the pool at its reserve by its Cores and no import measured, the ladder does not count on it. If this persists';

for (const which of PLANTS) {
  const other = which === 'the other panel of two';
  test(`★★★ ${which}: dark at 60 %, a grid that is only DECLARED, the Cores inside the reserve floor: the card says of the grid what the voice says`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plantOf(t, which, { realGrid: true, reserve: 10 });
    const at = (soc: number, panel: PanelAnswer): PollStep => ({ ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    const card = () => p.r.blind(other ? p.sn : undefined)!;
    const escalates = (): string | undefined => card().facts?.find((f) => f.label === 'Escalates')?.value;
    await p.r.polls(6, at(60, { pool: 60 }));
    for (const soc of [49, 39, 29, 19, 14]) await p.r.polls(soc === 49 ? 12 : 4, at(soc, 'offline'));
    // Above the floor both verdicts trust the declared grid, as before.
    assert.equal(card().severity, 'warning');
    assert.match(card().detail, /The grid is available as backup, so a low pool would transfer to mains\./);
    assert.equal(escalates(), 'suppressed while the grid is available as backup');
    const heard = voice([card()]);
    assert.deepEqual([heard.level, heard.names, heard.warningFingerprints.length], ['yellow', card().id, 1]);
    p.fresh();
    await p.r.polls(12, at(9, 'offline'));
    assert.deepEqual(p.fresh(), [p.say(10)], 'the voice: restore charge immediately');
    assert.equal(p.r.verdict(p.sn).backstopping, true, 'by the panel\'s kept 60 % the grid is trusted');
    assert.equal(card().severity, 'warning');
    assert.doesNotMatch(card().detail, /grid is available/);
    assert.match(card().detail, /reading the mean of (the pool's|its) Cores \(9%\)/);
    assert.ok(card().detail.includes(NOT_COUNTED_ON), card().detail);
    assert.equal(escalates(), 'critical after 60 min blind');
    assert.equal(card().voiceSeverity, undefined);
    await p.r.polls(22, at(9, 'offline'));
    assert.equal(card().severity, 'critical', 'an hour blind with no grid the ladder counts on');
    assert.equal(card().title, other ? 'Garage Panel: reserve alarm blind' : 'Reserve alarm blind', 'not "off-grid": the add-on publishes that grid as present');
    assert.ok(card().detail.includes(NOT_COUNTED_ON), 'and it says why it is critical');
    // The voice: the warning it was, word for word the same one, so nothing is announced anew; and another critical is the one named.
    assert.deepEqual(voice([card()]), heard);
    assert.deepEqual(voice([card(), NO_TELEMETRY]), { level: 'red', names: 'telemetry-blind', warningFingerprints: heard.warningFingerprints });
    // The Cores back above the floor: the ladder trusts the declared grid again, and so does the card.
    await p.r.polls(3, at(13, 'offline'));
    assert.equal(card().severity, 'warning');
    assert.match(card().detail, /The grid is available as backup/);
  });

  test(`★★★ ${which}: a reserve of 50 % with the pool resting on it, the panel dark at 60 % and a grid only DECLARED. Held RAISED by the night-charge plan over the owner's 10 %, it is no floor: a warning, as the version before; critical once the pool is at the 10 %. The owner's own 50 %: critical`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; resetReserveArbitrageRaised(); resetOwnerReserveFloorPct(); });
    const p = plantOf(t, which, { realGrid: true, reserve: 50 });
    const at = (soc: number, panel: PanelAnswer, outW = 0): PollStep => ({ ...p.step(panel, { soc, inW: 0, outW }, soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    const card = () => p.r.blind(other ? p.sn : undefined)!;
    await p.r.polls(6, at(60, { pool: 60 }));
    await p.r.polls(12, at(55, 'offline'));
    await p.r.polls(60, at(50, 'offline'));
    assert.deepEqual([p.r.feed(p.sn)?.reads, p.r.feed(p.sn)?.soc], ['cores-below', 50]);
    const title = other ? 'Garage Panel: reserve alarm blind' : 'Reserve alarm blind';
    const now = () => [card().severity, card().title, /The grid is available as backup/.test(card().detail)];
    const WARNS = ['warning', title, true];
    const LOUD = ['critical', title, false];
    assert.deepEqual(now(), LOUD, 'no plan at work: a reserve of 50 % is the owner\'s');
    setReserveArbitrageRaised(true);
    assert.deepEqual(now(), LOUD, 'the owner\'s reserve is not known');
    setOwnerReserveFloorPct(10);
    // The plan writes to the house panel alone.
    assert.deepEqual(now(), other ? LOUD : WARNS, 'pushed as a critical on every night the cloud lost the panel in the charge window');
    setOwnerReserveFloorPct(49);
    assert.deepEqual(now(), LOUD, 'the owner\'s reserve is as good as reached');
    setOwnerReserveFloorPct(10);
    setReserveArbitrageRaised(false);
    assert.deepEqual(now(), LOUD, 'no write of the plan stands: the owner has raised it since the plan last read theirs');
    setReserveArbitrageRaised(true);
    for (const soc of [40, 30, 20, 12]) await p.r.polls(3, at(soc, 'offline', 700));
    assert.deepEqual(now(), other ? LOUD : WARNS, 'at 12 %');
    await p.r.polls(3, at(11, 'offline', 700));
    assert.deepEqual(now(), LOUD, 'at 11 % the pool is inside the floor of the owner\'s 10');
    resetReserveArbitrageRaised();
    assert.deepEqual(now(), LOUD);
  });

  test(`★★★ ${which}: the same with NOTHING declared for the grid: "off-grid", and critical for the voice too, as the version before`, async (t) => {
    const p = plantOf(t, which, { realGrid: true, reserve: 10 });
    const at = (soc: number, panel: PanelAnswer): PollStep => ({ ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    const card = () => p.r.blind(other ? p.sn : undefined)!;
    await p.r.polls(6, at(60, { pool: 60 }));
    for (const soc of [49, 39, 29, 19, 14]) await p.r.polls(soc === 49 ? 12 : 4, at(soc, 'offline'));
    await p.r.polls(34, at(9, 'offline'));
    assert.deepEqual([card().severity, card().voiceSeverity, card().title], ['critical', undefined, other ? 'Garage Panel: reserve alarm blind — off-grid' : 'Reserve alarm blind — off-grid']);
    assert.doesNotMatch(card().detail, /grid is available|A setting or a grid sensor/);
    assert.deepEqual(voice([card()]), { level: 'red', names: card().id, warningFingerprints: [] });
  });

  test(`★★★ ${which}: the whole cloud goes out, so nothing ticks the ladder any more: half an hour after it last read its Cores the card no longer says it holds their mean, nor judges the grid by it; the next tick finds the same`, async (t) => {
    process.env.GRID_AVAILABLE = 'true';
    t.after(() => { delete process.env.GRID_AVAILABLE; });
    const p = plantOf(t, which, { realGrid: true, reserve: 10 });
    const at = (soc: number, panel: PanelAnswer): PollStep => ({ ...p.step(panel, carries(soc), soc), ...(which === 'one panel' ? {} : { [p.key(p.other)]: { pool: 60 } }) });
    const card = () => p.r.blind(other ? p.sn : undefined)!;
    await p.r.polls(6, at(60, { pool: 60 }));
    for (const soc of [49, 39, 29, 19, 14]) await p.r.polls(soc === 49 ? 12 : 4, at(soc, 'offline'));
    await p.r.polls(4, at(9, 'offline'));
    const { reads, soc, standIn } = p.r.feed(p.sn)!;
    assert.deepEqual([reads, soc], ['cores-below', 9]);
    // Thirty minutes to the millisecond: held. One more: not.
    p.r.advance(standIn!.atMs + 30 * 60_000 - Date.now());
    assert.equal(p.r.feed(p.sn)!.standIn, standIn);
    assert.match(card().detail, /is holding the last mean it read of (the pool's|its) Cores \(9%, 30 min ago\)/);
    assert.ok(card().detail.includes(NOT_COUNTED_ON), card().detail);
    p.r.advance(1);
    assert.deepEqual(p.r.feed(p.sn), { soc: 60, reads: 'kept', kept: 60, standIn: null, restored: false });
    assert.match(card().detail, /SoC alarm ladder is reading the panel's last pool figure \(60%\), which is not live, so it is not following the pool\./);
    assert.match(card().detail, /The grid is available as backup/);
    // What a tick makes of it, the Cores' streams still silent.
    await p.r.poll({ ...at(9, 'offline'), streams: Object.fromEntries(p.own.map((c) => [c, 'silent' as const])) });
    assert.deepEqual([p.r.feed(p.sn)!.reads, p.r.feed(p.sn)!.soc, p.r.feed(p.sn)!.standIn], ['kept', 60, null]);
  });

  for (const how of ['replay', 'fails'] as const) {
    test(`★★★ ${which}, listed online while ${how === 'replay' ? 'the cloud serves one body again' : 'its quota fails'}: what its ladder reads, for the alarm that stands there; nothing where the ladder is on the panel's figure`, async (t) => {
      const p = plantOf(t, which);
      const reads = (feed: LadderFeed | null = p.r.feed(p.sn)) => ladderOnCores(p.r.device(p.sn), feed, !other, Date.now());
      const [who, of] = other ? ['Garage Panel\'s', 'its Cores'] : ['The', 'the pool\'s Cores'];
      const fact = other ? 'Garage Panel: ' : '';
      await p.r.polls(6, p.step(80, 80, 80));
      assert.equal(reads(), null, 'the panel reports');
      await p.r.polls(9, p.step(how, 39, 39));
      assert.equal(reads(), null, 'its figure is under ten minutes old, and is read alone');
      await p.r.polls(11);
      assert.equal(p.r.blind(other ? p.sn : undefined), undefined, 'no "Reserve alarm blind" for a panel listed online');
      assert.deepEqual(reads(), {
        says: `${who} SoC alarm ladder is reading the mean of ${of} (39%), which is below the panel's last pool figure (80%, not live).`,
        fact: `${fact}39% (the mean of ${of}; the panel's last figure is 80%, not live)`,
        reading: true,
      });
      await p.r.polls(12, p.step(how, 39, 'silent'));
      assert.deepEqual(reads(), {
        says: `${who} SoC alarm ladder is holding the last mean it read of ${of} (39%, 8 min ago), which is below the panel's last pool figure (80%, not live): it is not following the pool.`,
        fact: `${fact}39% (the last mean of ${of}, read 8 min ago; the panel's last figure is 80%, not live)`,
        reading: false,
      });
      // Not a stand-in in the kept figure's place: that alarm's text stays as it was.
      const feed = p.r.feed(p.sn)!;
      for (const read of ['panel', 'kept', 'cores', 'nothing'] as const) assert.equal(reads({ ...feed, reads: read }), null, read);
      assert.equal(reads(null), null, 'a ladder not fed in this process');
      assert.equal(ladderOnCores(undefined, feed, true, Date.now()), null, 'no such panel');
      const bare = { ...p.r.device(p.sn), projection: undefined } as unknown as Parameters<typeof ladderOnCores>[0];
      assert.equal(ladderOnCores(bare, feed, true, Date.now()), null, 'a panel that shows no figure for the mean to stand beside');
    });
  }
}
