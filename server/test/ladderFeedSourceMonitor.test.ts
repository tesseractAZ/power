/**
 * v1.221.0 — THE ALERT MONITOR HANDS THE LADDERS' OWN ACCOUNT TO "RESERVE ALARM BLIND".
 *
 * The alarm says which figure a pool's SoC ladder reads. Since v1.221.0 that can be the mean of the pool's Cores, and
 * only the ladders know (socLadders.ts feedOf): the snapshot shows the panel's kept figure either way. The monitor is
 * told where to ask (AlertMonitor.setLadderFeedSource; index.ts binds it once the ladders exist, which is after the
 * monitor) and passes the source into every evaluation's connectivity context (ConnectivityContext.ladderFeedOf). From the
 * same source it derives two things more: the grid verdict that ladder goes by where it reads the Cores (ladderGridOf),
 * which that alarm is judged by; and, where the panel is listed online and brings nothing new, what the ladder reads, at
 * the end of the alarm that stands there ("Panel is not answering", "Panel data is stale": telemetryBlind.ts).
 *
 * Through the REAL alert monitor on a REAL SnapshotStore (helpers/monitorStoreRig.ts), on a clock the test sets and
 * that runs on from there (the monitor's own timers need it), so nothing here may be stamped by it. What
 * the words are in each state of the ladder: test/ladderStandInOutage.test.ts and test/ladderOutageCards.test.ts. Serials
 * are made up.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { startRig, closeRig, at, setClock, PANEL, CORE, CORE2, listed, panelQuota, coreQuota, MIN, type Rig } from './helpers/monitorStoreRig.js';
import type { LadderFeed } from '../src/ladderFeed.js';

const { notePollFailed } = await import('../src/telemetryBlind.js');
const { setReserveArbitrageRaised, resetReserveArbitrageRaised, setOwnerReserveFloorPct, resetOwnerReserveFloorPct } = await import('../src/nightChargeActuator.js');

const GARAGE = 'PANEXXX00XXX0002';
let rig: Rig | null = null;
after(() => { rig?.stop(); closeRig(); });

const READS_KEPT = /The SoC alarm ladder is reading the panel's last pool figure \(80%\), which is not live, so it is not following the pool\. The pool's Cores listed online read a mean of 19%\./;
const READS_CORES = /The SoC alarm ladder is reading the mean of the pool's Cores \(19%\), which is below the panel's last pool figure \(80%, not live\)\./;

test('★★★ the monitor asks the source it was given what the panel\'s ladder reads, on every evaluation, and words the alarm by the snapshot alone when it has none', async () => {
  const t0 = at(12);
  setClock(t0);
  rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
  const { store, mon } = rig;
  store.setDeviceList(listed([[CORE, 1]]));
  store.setDeviceQuota(PANEL, panelQuota({ pool: [80, 61_440], cores: [CORE], gridSta: 0 }));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 80 }));
  store.markFirstPollSettled();
  await rig.passes(3);
  assert.deepEqual(rig.ids(/^reserve-alarm-blind/), []);

  // The panel is listed offline; twenty minutes on its pool has been unread long enough for the alarm.
  setClock(t0 + 20 * MIN);
  store.setDeviceList(listed([[CORE, 1]], 0));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 19 }));
  await rig.passes(3);
  const blind = () => (store.get().alerts ?? []).find((a: any) => a.id === 'reserve-alarm-blind');
  assert.ok(blind(), `no blind alarm: ${rig.ids().join(', ')}`);
  // No source yet (the ladders are not started): the sentence of before.
  assert.match(blind().detail, READS_KEPT);

  // The ladders' account: the house panel's ladder is on the mean of its Cores, read as the panel's outage reached
  // twenty minutes. Stamped with the time the clock was SET to, never with Date.now() here: the rig's clock goes on
  // running, the source is asked inside an evaluation that has already read its own clock, and a stamp a millisecond
  // later is one AHEAD of the clock, which the alarm words as a held figure. A ladder stamps on its own tick, before.
  const asked: string[] = [];
  const readAt = t0 + 20 * MIN;
  const feed = (): LadderFeed => ({ soc: 19, reads: 'cores-below', kept: 80, standIn: { pct: 19, atMs: readAt, beside: 80, of: PANEL }, restored: false });
  mon.setLadderFeedSource((sn: string) => { asked.push(sn); return sn === PANEL ? feed() : null; });
  await rig.passes(3);
  assert.match(blind().detail, READS_CORES);
  assert.ok(asked.length > 0 && asked.every((sn) => sn === PANEL), 'asked for the panel whose alarm it words');
  assert.equal(blind().facts.find((f: any) => f.label === 'Alarm ladder reads').value, '19% (the mean of the pool\'s Cores; the panel\'s last figure is 80%, not live)');

  // Asked again on each evaluation: the ladder back on the kept figure alone is worded so on the next pass.
  mon.setLadderFeedSource((sn: string) => (sn === PANEL ? { soc: 80, reads: 'kept', kept: 80, standIn: null, restored: false } : null));
  await rig.passes(3);
  assert.match(blind().detail, READS_KEPT);
  mon.setLadderFeedSource((sn: string) => (sn === PANEL ? feed() : null));
  await rig.passes(3);
  assert.match(blind().detail, READS_CORES);
  // The source taken away.
  mon.setLadderFeedSource(null);
  await rig.passes(3);
  assert.match(blind().detail, READS_KEPT);
});

test('★★★ the monitor judges the alarm by the grid verdict the ladder goes by: the panel dark at 80 %, a grid only DECLARED, the Cores under the reserve', async (t) => {
  process.env.GRID_AVAILABLE = 'true';
  t.after(() => { delete process.env.GRID_AVAILABLE; });
  const t0 = at(12, 0, 1);
  setClock(t0);
  rig?.stop();
  rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
  const { store, mon } = rig;
  store.setDeviceList(listed([[CORE, 1]]));
  store.setDeviceQuota(PANEL, panelQuota({ pool: [80, 61_440], cores: [CORE], reserve: 20 }));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 80 }));
  store.markFirstPollSettled();
  await rig.passes(3);
  setClock(t0 + 20 * MIN);
  store.setDeviceList(listed([[CORE, 1]], 0));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 19 }));
  const blind = () => (store.get().alerts ?? []).find((a: any) => a.id === 'reserve-alarm-blind');
  const escalates = (): string => blind().facts.find((f: any) => f.label === 'Escalates').value;
  const at19 = (reads: LadderFeed['reads']): LadderFeed => ({ soc: reads === 'kept' ? 80 : 19, reads, kept: 80, standIn: { pct: 19, atMs: t0 + 20 * MIN, beside: 80, of: PANEL }, restored: false });
  mon.setLadderFeedSource((sn: string) => (sn === PANEL ? at19('kept') : null));
  await rig.passes(3);
  assert.equal(escalates(), 'suppressed while the grid is available as backup', 'the ladder on the kept 80 %, far from the reserve: a declared grid is trusted, as before');
  for (const reads of ['cores-below', 'held-below'] as const) {
    mon.setLadderFeedSource((sn: string) => (sn === PANEL ? at19(reads) : null));
    await rig.passes(3);
    assert.equal(escalates(), 'critical after 60 min blind', `${reads}: at 19 % the pool is at its reserve floor, and the ladder does not trust that grid`);
    assert.doesNotMatch(blind().detail, /grid is available/);
  }
  // Those 20 % are a reserve the night-charge plan holds raised over the owner's 10: the pool is not at a floor of theirs.
  t.after(() => { resetReserveArbitrageRaised(); resetOwnerReserveFloorPct(); });
  setReserveArbitrageRaised(true);
  setOwnerReserveFloorPct(10);
  await rig.passes(3);
  assert.equal(escalates(), 'suppressed while the grid is available as backup');
  setOwnerReserveFloorPct(18);
  await rig.passes(3);
  assert.equal(escalates(), 'critical after 60 min blind', 'at the owner\'s own');
  resetReserveArbitrageRaised();
  mon.setLadderFeedSource(null);
  await rig.passes(3);
  assert.match(blind().detail, /The grid is available as backup/);
});

test('★★★ a panel listed online whose body is served again, or whose quota fails: the alarm that stands says what the ladder reads, once, and is as before where the ladder is on the panel\'s figure', async () => {
  const t0 = at(12, 0, 2);
  setClock(t0);
  rig?.stop();
  rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
  const { store, mon } = rig;
  store.setDeviceList(listed([[CORE, 1]]));
  store.setDeviceQuota(PANEL, panelQuota({ pool: [80, 61_440], cores: [CORE] }));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 80 }));
  store.markFirstPollSettled();
  await rig.passes(3);
  const card = () => (store.get().alerts ?? []).find((a: any) => a.id === 'telemetry-blind');
  assert.equal(card(), undefined);
  setClock(t0 + 20 * MIN);
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 19 })); // a device that still reports: it is the panel that is stale
  const feed: LadderFeed = { soc: 19, reads: 'cores-below', kept: 80, standIn: { pct: 19, atMs: t0 + 20 * MIN, beside: 80, of: PANEL }, restored: false };
  for (const [cause, title] of [['shp2-content-frozen', /^Panel data is stale/], ['shp2-fetch-failed', /^Panel is not answering/]] as const) {
    notePollFailed(`the panel's poll failed (${PANEL})`, { cause, sns: [PANEL] }, t0); // as the poll loop reports it (snapshot.ts)
    mon.setLadderFeedSource(null);
    await rig.passes(3);
    assert.match(card()?.title ?? 'no such alarm', title);
    const before = card();
    assert.doesNotMatch(before.detail, /ladder/);
    mon.setLadderFeedSource((sn: string) => (sn === PANEL ? feed : null));
    await rig.passes(3);
    assert.equal(card().detail, `${before.detail} The SoC alarm ladder is reading the mean of the pool's Cores (19%), which is below the panel's last pool figure (80%, not live).`);
    assert.deepEqual(card().facts.filter((f: any) => f.label === 'Alarm ladder reads'), [{ label: 'Alarm ladder reads', value: '19% (the mean of the pool\'s Cores; the panel\'s last figure is 80%, not live)' }]);
    mon.setLadderFeedSource((sn: string) => (sn === PANEL ? { ...feed, soc: 80, reads: 'kept' } : null));
    await rig.passes(3);
    assert.equal(card().detail, before.detail);
    assert.equal(card().facts.some((f: any) => f.label === 'Alarm ladder reads'), false);
  }
});

test('★★★ every poll failing, the Cores\' streams going on: the alarm says that no other one can fire, and names the one that can, where the ladder reads those streams; a ladder that only holds their last mean cannot', async () => {
  const t0 = at(12, 0, 3);
  setClock(t0);
  rig?.stop();
  rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
  const { store, mon } = rig;
  store.setDeviceList(listed([[CORE, 1]]));
  store.setDeviceQuota(PANEL, panelQuota({ pool: [80, 61_440], cores: [CORE] }));
  store.setDeviceQuota(CORE, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 80 }));
  store.markFirstPollSettled();
  await rig.passes(3);
  setClock(t0 + 20 * MIN);
  notePollFailed('no device list', null, t0); // the poll itself threw: no panel to name (snapshot.ts startPollLoop)
  const card = () => (store.get().alerts ?? []).find((a: any) => a.id === 'telemetry-blind');
  await rig.passes(3);
  assert.equal(card()?.title, 'Alarm system is blind — no telemetry');
  const before = card().detail;
  assert.match(before, /Every other alarm in this system depends on that data, so they cannot fire while this is true — a quiet system right now does NOT mean a safe one\.$/);
  const reads = (reading: boolean): LadderFeed => ({ soc: 19, reads: reading ? 'cores-below' : 'held-below', kept: 80, standIn: { pct: 19, atMs: t0 + (reading ? 20 : 8) * MIN, beside: 80, of: PANEL }, restored: false });
  mon.setLadderFeedSource((sn: string) => (sn === PANEL ? reads(true) : null));
  await rig.passes(3);
  assert.equal(card().detail, `${before} One alarm can still fire: the SoC alarm ladder is reading the mean of the pool's Cores (19%), which is below the panel's last pool figure (80%, not live).`);
  mon.setLadderFeedSource((sn: string) => (sn === PANEL ? reads(false) : null));
  await rig.passes(3);
  assert.equal(card().detail, `${before} The SoC alarm ladder is holding the last mean it read of the pool's Cores (19%, 12 min ago), which is below the panel's last pool figure (80%, not live): it is not following the pool.`);
});

test('★★ on a plant with two panels that alarm says it of each ladder that reads its Cores: the house panel\'s is "the" ladder, the other\'s goes by its panel\'s name', async () => {
  const t0 = at(12, 0, 4);
  setClock(t0);
  rig?.stop();
  rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) });
  const { store, mon } = rig;
  store.setDeviceList([...listed([[CORE, 1], [CORE2, 1]]), { sn: GARAGE, deviceName: 'Garage Panel', productName: 'Smart Home Panel 2', online: 1 }]);
  store.pinHousePanel(PANEL);
  store.setDeviceQuota(PANEL, panelQuota({ pool: [80, 61_440], cores: [CORE] }));
  store.setDeviceQuota(GARAGE, panelQuota({ pool: [70, 61_440], cores: [CORE2] }));
  for (const sn of [CORE, CORE2]) store.setDeviceQuota(sn, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 70 }));
  store.markFirstPollSettled();
  await rig.passes(3);
  setClock(t0 + 20 * MIN);
  for (const sn of [CORE, CORE2]) store.setDeviceQuota(sn, coreQuota({ hvW: 0, hvA: 0, hvErr: 0, soc: 19 }));
  notePollFailed('the panels\' polls failed', { cause: 'shp2-fetch-failed', sns: [PANEL, GARAGE] }, t0);
  const card = () => (store.get().alerts ?? []).find((a: any) => a.id === 'telemetry-blind');
  await rig.passes(3);
  assert.ok(card(), `no such alarm: ${rig.ids().join(', ')}`);
  const before = card();
  assert.doesNotMatch(before.detail, /ladder/);
  const feed = (sn: string, kept: number): LadderFeed => ({ soc: 19, reads: 'cores-below', kept, standIn: { pct: 19, atMs: t0 + 20 * MIN, beside: kept, of: sn }, restored: false });
  const theirs = 'Garage Panel\'s SoC alarm ladder is reading the mean of its Cores (19%), which is below the panel\'s last pool figure (70%, not live).';
  const house = 'The SoC alarm ladder is reading the mean of the pool\'s Cores (19%), which is below the panel\'s last pool figure (80%, not live).';
  mon.setLadderFeedSource((sn: string) => (sn === GARAGE ? feed(GARAGE, 70) : null));
  await rig.passes(3);
  assert.equal(card().detail, `${before.detail} ${theirs}`);
  mon.setLadderFeedSource((sn: string) => feed(sn, sn === GARAGE ? 70 : 80));
  await rig.passes(3);
  assert.equal(card().detail, `${before.detail} ${house} ${theirs}`);
  assert.deepEqual(card().facts.filter((f: any) => f.label === 'Alarm ladder reads').map((f: any) => f.value), [
    '19% (the mean of the pool\'s Cores; the panel\'s last figure is 80%, not live)',
    'Garage Panel: 19% (the mean of its Cores; the panel\'s last figure is 70%, not live)',
  ]);
  // Every poll failing: no other alarm can fire, and these two can.
  notePollFailed('no device list', null, t0);
  await rig.passes(3);
  assert.equal(card().title, 'Alarm system is blind — no telemetry');
  assert.ok(card().detail.endsWith(` does NOT mean a safe one. One alarm can still fire: ${house.replace(/^The/, 'the')} And one more: ${theirs}`), card().detail);
});

test('★★ index.ts binds the monitor\'s source to the ladders it starts, and the ladders\' grid verdict is the resolver\'s own', () => {
  const index = readFileSync(resolve(import.meta.dirname, '../src/index.ts'), 'utf8');
  const start = index.indexOf('const socLadders = startSocLadders(store, {');
  assert.ok(start > 0);
  const bound = index.indexOf('monitor.setLadderFeedSource((panelSn) => socLadders.feedOf(panelSn));', start);
  assert.ok(bound > start, 'bound after the ladders exist');
  // A record restored from the state file waits on a verdict that says "nothing is known" (presenceUnknown): the ladders
  // must be given the resolver's whole verdict, not a narrowed copy of it.
  assert.match(index.slice(start, bound), /\n  poolGrid: livePoolGridBackstop,\n/);
});
