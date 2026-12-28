/**
 * v1.219.0 — the panel-slot battery temperature alarm (panelSlotTemp.ts) on device maps from a REAL SnapshotStore fed
 * REST bodies, across a restart: the cloud-replay latch (contentStaleSinceMs), the baseline rule and what tells a new report
 * (its circuit and grid watts and its slot data) decide what is counted.
 *
 * THE SCENARIO. Before a restart the alarm stands at warning on 38 °C. The cloud then serves, after the restart, a body
 * that reads 25 °C and repeats it (a replayed shadow). Without the baseline rule that first body would be counted and the
 * alarm cleared from a value nobody re-measured; the control without a restart shows the same body IS counted when it is
 * new content to a process that already holds a baseline.
 *
 * Bodies are the pool-out fixture builder's (synthetic; placeholder serials; a moving circuit vector per `seq`).
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-slot-temp-store-'));
process.env.DB_PATH = resolve(ROOT, 'ecoflow.db');
process.env.SITE_TIMEZONE = 'America/Phoenix';
process.env.SHADOW_WITNESS_PATH = join(ROOT, 'shadow-witness.json');
process.env.POOL_UNKNOWN_PATH = '';
process.env.GRID_READING_PATH = join(ROOT, 'grid-reading.json');
process.env.HOUSE_PANEL_PATH = join(ROOT, 'house-panel.json');

const { computeAlerts } = await import('../src/alerts.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { translateDpuMqtt } = await import('../src/ecoflow/mqttTranslate.js');
const S = await import('../src/panelSlotTemp.js');
const fx = await import('./fixtures/poolOutFixtures.js');
const { PANEL_SN, CORE_SNS, MIN, synthBody } = fx;

after(() => rmSync(ROOT, { recursive: true, force: true }));

const T0 = Date.UTC(2026, 6, 15, 20, 0, 0); // 13:00 at the site
let clock = T0;
const realNow = Date.now.bind(Date);
Date.now = () => clock;
after(() => { Date.now = realNow; });

const LISTED = [
  { sn: PANEL_SN, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: 1 },
  ...CORE_SNS.map((sn, i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online: 0 })),
] as any[];
const body = (seq: number, temp1: number) => synthBody({ seq, slots: [{ temp: temp1 }, { temp: 25 }, { temp: 25 }] });

function newStore() {
  const store = new SnapshotStore({ poolOutPath: null, poolEventsDir: null });
  store.setClock(() => clock);
  return {
    store,
    /** One poll a minute on: the device list, then the panel's body. */
    feed: (b: Record<string, unknown>) => { clock += MIN; store.setDeviceList(LISTED); store.setDeviceQuota(PANEL_SN, b); },
    alerts: () => computeAlerts(store.get().devices).filter((a) => S.isPanelSlotTempId(a.id)),
    panel: () => store.get().devices[PANEL_SN] as any,
  };
}
const ID = `temp-slot-${CORE_SNS[0]}-warning`;
const PACK = 'hs_yj751_bms_slave_addr.';
/** A Core's own REST body, its two packs at `hot` °C; another `k` is another report of its cells, and of its inverter. */
const coreBody = (k: number, hot = 30): Record<string, unknown> => ({
  'hs_yj751_pd_appshow_addr.soc': 60, 'hs_yj751_pd_appshow_addr.bpNum': 2, 'hs_yj751_pd_appshow_addr.outAc5p8Pwr': 900 + k, 'hs_yj751_pd_backend_addr.batVol': 51 + k / 10,
  ...Object.fromEntries([1, 2].flatMap((n) => Object.entries({
    packSn: `PACKXXX00XXX000${n}`, soc: 60, temp: 29, inputWatts: 0, outputWatts: 450, maxCellTemp: hot, minCellTemp: 28, cellTemp: [28, 29, 30],
    minCellVol: 3290, maxCellVol: 3300, cellVol: [3290, 3300, 3291 + (k % 9)],
  }).map(([key, v]) => [`${PACK}${n}.${key}`, v]))),
});
/** One MQTT message of a Core, translated and merged as the client does it (ecoflow/mqtt.ts). */
const message = (store: InstanceType<typeof SnapshotStore>, sn: string, cmdId: number, param: Record<string, unknown>): void =>
  store.setMqttMessage(sn, cmdId, param, translateDpuMqtt(cmdId, param, store.getRaw(sn)));
const online = (sn: string): any[] => LISTED.map((d) => (d.sn === sn ? { ...d, online: 1 } : d));

/** Process 1: baseline, then two counted 38 °C bodies: warning. */
function warmUp(file: string) {
  S.restorePanelSlotTemp(file, clock, () => {});
  const p = newStore();
  p.feed(body(1, 38));
  assert.deepEqual(p.alerts(), [], 'the first body: baseline');
  p.feed(body(2, 38));
  assert.equal(p.alerts()[0]?.severity, 'info');
  p.feed(body(3, 38));
  assert.deepEqual(p.alerts().map((a) => a.id), [ID]);
  S.persistPanelSlotTemp(file, clock);
  return p;
}

test('control: without a restart, a new 25 °C body is counted and ends the warning', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'control.json'));
  p.feed(body(99, 25));
  assert.equal(p.panel().contentNewAtMs, clock, 'new content');
  assert.deepEqual(p.alerts(), [], 'counted: ended');
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'cleared');
});

test('★★★ after a restart, the same 25 °C body served and replayed by the cloud is never counted: the warning holds until a body with new content', () => {
  clock = T0;
  const file = join(ROOT, 'restart.json');
  warmUp(file);
  clock += 3 * MIN; // the restart
  const logs: string[] = [];
  S.restorePanelSlotTemp(file, clock, (m) => logs.push(m));
  const p = newStore();
  const replayed = body(99, 25);
  p.feed(replayed);
  assert.equal(p.panel().contentNewAtMs, clock, 'control: to the new store the first body IS new content');
  let a = p.alerts();
  assert.deepEqual(a.map((x) => x.id), [ID], 'held at warning: the same id, so nothing is pushed again');
  assert.ok(a[0].detail.includes('no report from Smart Home Panel 2 has been counted since the add-on started at 13:06'), a[0].detail);
  for (let i = 0; i < 6; i++) {
    p.feed(replayed);
    a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [ID], `replay ${i + 1}: still held`);
  }
  assert.notEqual(p.panel().contentStaleSinceMs ?? null, null, 'control: the store latched the replay');
  assert.ok(a[0].detail.includes("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their circuit, grid and pool readings first stopped moving at or before 13:07"), a[0].detail);
  assert.deepEqual(S.panelSlotTempRecords().filter((r) => r.kind !== 'up'), [], 'no end recorded while held');
  p.feed(body(100, 25));
  assert.notEqual(p.panel().contentStaleSinceMs ?? null, null, 'control: the first new body after a latch does not yet release it');
  assert.deepEqual(p.alerts().map((x) => x.id), [ID], 'so it is still held');
  p.feed(body(101, 25));
  assert.equal(p.panel().contentStaleSinceMs ?? null, null, 'control: released');
  assert.deepEqual(p.alerts(), [], 'new content from a current panel: counted, ended');
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'cleared');
});

test('★★★ an older body the cloud serves again with no replay latch set is not counted: the critical stands, and is said to be held', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'older.json'), clock, () => {});
  const p = newStore();
  const old = body(301, 25);
  p.feed(body(300, 25)); // the baseline
  assert.deepEqual(p.alerts(), []);
  p.feed(old);
  assert.deepEqual(p.alerts(), []);
  p.feed(body(302, 48));
  p.alerts();
  p.feed(body(303, 48));
  const crit = `temp-slot-${CORE_SNS[0]}-critical`;
  assert.deepEqual(p.alerts().map((a) => a.id), [crit]);
  for (let i = 0; i < 7; i++) {
    p.feed(old);
    if (i === 0) {
      assert.equal(p.panel().contentNewAtMs, clock, 'control: to the store it is new content');
      assert.equal(p.panel().contentStaleSinceMs ?? null, null, 'control: no latch');
    }
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [crit], `served again ${i + 1}`);
    assert.ok(a[0].detail.includes('at 13:04, was 118°F (48 °C)') && a[0].detail.includes('The alarm is held, not cleared.'), a[0].detail);
  }
  p.feed(body(304, 48));
  p.feed(body(305, 25));
  assert.deepEqual(p.alerts(), [], 'new content from a current panel ends it');
});

test('★★★ v1.225.0 — the same with the panel\'s own upload mark: nothing of an older body is shown, the critical stands on the newest one, and is said to be held once that is no reading of now', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'older-marked.json'), clock, () => {});
  const p = newStore();
  /** The upload of the minute it is made in; fed again, it is that upload again. */
  const sent = (seq: number, temp: number) => ({ ...body(seq, temp), 'pd303_mc.uploadMark.index': 5_000_000 + 27 * seq, 'pd303_mc.uploadMark.time': Math.floor((clock + MIN) / 1000) - 20 });
  const first = sent(300, 25);
  p.feed(first); // the baseline
  assert.deepEqual(p.alerts(), []);
  const second = sent(301, 25);
  p.feed(second);
  assert.deepEqual(p.alerts(), []);
  p.feed(sent(302, 48));
  p.alerts();
  p.feed(sent(303, 48));
  const crit = `temp-slot-${CORE_SNS[0]}-critical`;
  assert.deepEqual(p.alerts().map((a) => a.id), [crit]);
  const held: number[] = [];
  for (let i = 1; i <= 7; i++) {
    p.feed(i % 2 ? second : first);
    assert.deepEqual([p.panel().contentStaleSinceMs != null, p.panel().projection.sources[0].emsBatTemp], [i > 4, 48], `served again ${i}: not shown, and a replay from the fifth on`);
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [crit], `served again ${i}`);
    assert.ok(a[0].detail.includes('at 13:04, was 118°F (48 °C)'), a[0].detail);
    if (a[0].detail.includes('The alarm is held, not cleared.')) held.push(i);
  }
  assert.deepEqual(held, [5, 6, 7]);
  p.feed(sent(304, 48));
  p.feed(sent(305, 25));
  assert.deepEqual(p.alerts(), [], 'new content from a current panel ends it');
});

test('★★★ the first body after a start, back after a report has been counted: the hold does not say that none has been', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'first-again.json'), clock, () => {}); // the start, at 13:00
  const p = newStore();
  const first = body(310, 25);
  p.feed(first);
  p.alerts();
  p.feed(first);
  assert.deepEqual(p.alerts(), []);
  p.feed(body(311, 38));
  assert.equal(p.alerts()[0]?.severity, 'info', 'counted at 13:03');
  p.feed(first);
  const a = p.alerts();
  assert.equal(a.length, 1, 'held');
  assert.ok(a[0].detail.includes("at 13:03, was 100°F (38 °C)"), a[0].detail);
  assert.ok(a[0].detail.includes("No reading has been counted since then: Smart Home Panel 2's latest report has the same circuit and grid watts and slot data as an earlier one, so it is not taken as a new report."), a[0].detail);
  assert.ok(!JSON.stringify(a[0]).includes('since the add-on started'), 'nothing in it says that no report was counted since the start');
});

test('★★★ a partial body (no slot table) through the store ends nothing and raises nothing', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'partial.json'));
  const partial = body(200, 25);
  for (const k of Object.keys(partial)) if (k.startsWith('pd303_mc.backupIncreInfo.Energy')) delete partial[k];
  p.feed(partial);
  const a = p.alerts();
  assert.deepEqual(a.map((x) => x.id), [ID], 'held at warning');
  assert.ok(/No reading has been counted since then: .*\. The alarm is held, not cleared\./.test(a[0].detail), a[0].detail);
  assert.deepEqual(S.panelSlotTempRecords().filter((r) => r.kind !== 'up'), []);
});

test('★★★ a replay that latches again on a refreshed body: the hold does not say the content has been the same since the first latch', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'relatch.json')); // the last body at 13:03
  const a0 = body(300, 25);
  for (let i = 0; i < 6; i++) p.feed(a0); // first seen at 13:04, latched
  p.feed(body(301, 25)); // the cloud serves a refreshed body at 13:10, and replays that
  const held = (what: string) => {
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [ID], what);
    assert.ok(a[0].detail.includes("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their circuit, grid and pool readings first stopped moving at or before 13:04."), a[0].detail);
  };
  held('the latch holds through one refreshed body');
  for (let i = 0; i < 6; i++) p.feed(body(301, 25));
  held('latched again on it');
});

test('★★★ a Core the cloud lists online and answers with a cached body does not end the alarm; telemetry of its own that keeps changing does', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'core-replay.json'));
  const CORE = CORE_SNS[0];
  let seq = 400;
  const poll = (k: number) => {
    clock += MIN;
    p.store.setDeviceList(online(CORE));
    p.store.setDeviceQuota(PANEL_SN, body(seq++, 38));
    p.store.setDeviceQuota(CORE, coreBody(k, 42));
    return p.alerts();
  };
  for (let i = 0; i < 4; i++) {
    const a = poll(1);
    assert.deepEqual(a.map((x) => x.id), [ID], `cached body ${i + 1}: the alarm stands`);
    assert.match(a[0].detail, /Core 1 is listed online, but the add-on does not take its own cell temperatures as current: its telemetry last arrived at 13:0\d, and its cell readings have not been seen to change since the add-on started\.$/);
  }
  assert.equal((p.store.get().devices[CORE] as any).lastTelemetryAtMs, clock, 'control: the cached body did arrive');
  for (let i = 0; i < 3; i++) assert.deepEqual(poll(2).map((x) => x.id), [ID], 'one other cached body, repeated: the alarm stands');
  for (let i = 0; i < 12; i++) assert.deepEqual(poll(1 + (i % 2)).map((x) => x.id), [ID], `cached bodies served in turn ${i + 1}: the alarm stands`);
  assert.match(p.alerts()[0].detail, /not take its own cell temperatures as current: its telemetry last arrived at 13:22, and last carried new cell readings at 13:08\.$/);
  assert.ok((p.store.get().devices[CORE] as any).contentChangedAtMs === clock, 'control: to the store its content changed on every poll');
  // Two cached bodies this process had not seen, served in turn, are not enough either.
  for (let i = 0; i < 4; i++) assert.deepEqual(poll(3 + (i % 2)).map((x) => x.id), [ID], `two unseen ones in turn ${i + 1}`);
  assert.deepEqual(poll(5), [], 'a third new report: telemetry of its own');
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'own-cells');
});

test('★★★ with no alarm standing, a Core answered with two cached bodies in turn does not keep the alarm from being raised', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'core-turns.json'), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  let raisedAt: number | null = null;
  for (let i = 0; i < 16; i++) {
    clock += MIN;
    p.store.setDeviceList(online(CORE));
    p.store.setDeviceQuota(PANEL_SN, body(700 + i, 60));
    p.store.setDeviceQuota(CORE, coreBody(i % 2));
    const a = p.alerts();
    if (a[0]?.severity === 'critical') raisedAt ??= clock;
  }
  assert.equal(raisedAt, T0 + 14 * MIN, 'critical two readings after the second body, seen at 13:02, is over 10 minutes old');
});

test('★★★ a Core listed online whose inverter alone sends (no pack report, its quota not read): the critical stands, however long; it ends once each pack has sent its cells three times', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'inverter-only.json'), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  const crit = `temp-slot-${CORE}-critical`;
  let seq = 900;
  /** One minute: the panel's poll with slot 1 at 52 °C, then `send`, three times 20 s apart, each judged. */
  const minute = (send?: (k: number) => void): string[][] => {
    p.store.setDeviceList(send ? online(CORE) : LISTED);
    p.store.setDeviceQuota(PANEL_SN, body(seq++, 52));
    if (send) p.store.setDeviceError(CORE, 'EcoFlow API error 1020');
    return [0, 1, 2].map((k) => { send?.(seq * 3 + k); const a = p.alerts().map((x) => x.id); clock += 20_000; return a; });
  };
  p.store.setDeviceList(LISTED);
  p.store.setDeviceQuota(CORE, coreBody(1)); // what the cloud last held of it, its cells at 30 °C
  for (let i = 0; i < 4; i++) minute();
  assert.deepEqual(p.alerts().map((x) => x.id), [crit]);
  const inverter = (k: number): void => {
    message(p.store, CORE, 1, { outAc5p8Pwr: 300 + k, soc: 60 - (k % 7) });
    message(p.store, CORE, 2, { batVol: 51 + (k % 50) / 100, bmsOutputWatts: 300 + k });
    message(p.store, CORE, 4, { bpInfo: [1, 2].map((n) => ({ bpNo: n, bpSoc: 60 - (k % 7), bpTemp: 29 + (k % 3), bpPwr: -150 - k })) });
  };
  for (let i = 0; i < 40; i++) for (const a of minute(inverter)) assert.deepEqual(a, [crit], `minute ${i + 1}`);
  const core = p.store.get().devices[CORE] as any;
  assert.deepEqual([core.projection.acOutWatts > 400, clock - core.lastTelemetryAtMs <= 20_000, core.projection.packs[0].maxCellTemp], [true, true, 30], 'control: its messages arrive, and the store still holds the cells from before');
  assert.match(p.alerts()[0].detail, /its cell readings have not been seen to change since the add-on started\.$/);

  // Pack 1 reports its cells again, then pack 2.
  const pack = (n: number, k: number): void => message(p.store, CORE, 28, { packSn: `PACKXXX00XXX000${n}`, maxCellTemp: 61, minCellTemp: 58, cellTemp: [58, 60, 61], cellVol: [3290, 3300, 3280 + k] });
  for (let i = 0; i < 5; i++) for (const a of minute((k) => { inverter(k); pack(1, k); })) assert.deepEqual(a, [crit], 'pack 1 alone');
  assert.deepEqual(minute((k) => { inverter(k); pack(2, k); }), [[crit], [crit], []], 'the third report of pack 2 ends it');
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'own-cells');
  assert.ok(computeAlerts(p.store.get().devices).some((a) => a.id.startsWith(`temp-cell-${CORE}-`)), "the Core's own cell alarm stands");
});

/** Core 1 dark, slot 1 at 52 °C and its critical standing; `up`, `poll`: the Core is back, listed online. */
function darkCore(file: string, first?: Record<string, unknown>) {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, file), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  const crit = `temp-slot-${CORE}-critical`;
  let seq = 4000;
  /** The poll on the minute: the panel's body, and the Core's when it is given. */
  const poll = (listed: any[], own?: Record<string, unknown>): void => {
    p.store.setDeviceList(listed);
    p.store.setDeviceQuota(PANEL_SN, body(seq++, 52));
    if (own) p.store.setDeviceQuota(CORE, own);
  };
  if (first) { p.store.setDeviceList(LISTED); p.store.setDeviceQuota(CORE, first); }
  for (let i = 0; i < 4; i++) { poll(LISTED); p.alerts(); clock += MIN; }
  assert.deepEqual(p.alerts().map((x) => x.id), [crit], 'control: the critical stands');
  let sent = 0;
  return {
    up: () => p.store.setDeviceOnline(CORE, true),
    poll: (own?: Record<string, unknown>) => poll(online(CORE), own),
    send: (cmdId: number, param: Record<string, unknown>) => message(p.store, CORE, cmdId, param),
    /** Pack `n` sends its cells, read otherwise than before. */
    cells: (n: number) => message(p.store, CORE, 28, { packSn: `PACKXXX00XXX000${n}`, maxCellTemp: n === 2 ? 61 : 40, minCellTemp: 38, cellTemp: [38, 39, 40], cellVol: [3290, 3300, 3100 + sent++] }),
    /** `s` seconds on, the critical judged to stand; its detail. */
    stands: (what: string, s = 20): string => { clock += s * 1000; const a = p.alerts(); assert.deepEqual(a.map((x) => x.id), [crit], what); return a[0].detail; },
    ended: (s = 20): void => { clock += s * 1000; assert.deepEqual(p.alerts(), []); assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'own-cells'); },
    notice: () => S.panelSlotTempNotice(crit, clock)!.body,
    packs: (): number[] => (p.store.get().devices[CORE] as any).projection.packs.map((k: any) => k.num),
  };
}
const bpInfo = (temp: number) => ({ bpInfo: [1, 2].map((n) => ({ bpNo: n, bpSoc: 60, bpTemp: temp, bpPwr: -150 })) });

test('★★★ a Core never read since the start whose messages arrive before its first poll: that poll may repeat readings from before its outage, and the critical stands until each pack has sent its cells three times', () => {
  for (const messages of ['the inverter alone', 'the packs\' charge and temperature too']) {
    const w = darkCore('messages-first.json');
    w.up();
    w.send(1, { outAc5p8Pwr: 300, soc: 60, bpNum: 2 });
    assert.match(w.stands(messages), /Core 1's own telemetry carries no cell temperature\.$/);
    if (messages !== 'the inverter alone') for (const t of [29, 30, 31, 32, 33]) { w.send(4, bpInfo(t)); assert.match(w.stands(`${messages}, ${t} °C`), /its cell readings have not been seen to change since the add-on started\.$/); }
    w.poll(coreBody(1)); // the cloud's copy, its cells from before the outage
    assert.match(w.stands('the first poll'), /its cell readings have not been seen to change since the add-on started\.$/);
    for (let i = 0; i < 5; i++) { w.cells(1); assert.match(w.stands(`pack 1 alone, ${i + 1}`), /\(fewest from one pack so far: 0\)/); }
    w.cells(2); // the hot one, at 61 °C
    w.stands('its first report');
    w.cells(2);
    w.stands('its second');
    w.cells(2);
    w.ended();
  }
});

test('★★ a pack whose charge and pack temperature alone have been read is waited for: the critical stands however many reports the other pack sends', () => {
  const w = darkCore('pack-without-cells.json');
  w.up();
  w.poll(Object.fromEntries(Object.entries(coreBody(1)).filter(([k]) => !k.startsWith(`${PACK}2.`))));
  w.stands('the first poll, with nothing of pack 2');
  for (let i = 0; i < 6; i++) { w.send(4, bpInfo(30 + i)); w.cells(1); assert.match(w.stands(`pack 1, ${i + 1}`), /\(fewest from one pack so far: 0\)/); }
  w.poll(coreBody(2)); // the first reading of pack 2's cells
  for (let i = 0; i < 3; i++) { assert.match(w.stands(`pack 2, ${i}`), new RegExp(`\\(fewest from one pack so far: ${i}\\)`)); w.cells(2); }
  w.ended();
});

test('★★★ a Core read before its outage and answered with bodies this process had not read: two of them, and one pack alone after them, do not end the critical', () => {
  for (const bodies of [1, 2]) {
    const w = darkCore('unseen-body.json', coreBody(1));
    for (let i = 0; i < bodies; i++) { w.poll(coreBody(2 + i)); w.stands(`body ${i + 1} of ${bodies}`, 60); }
    for (let i = 0; i < 6; i++) { w.cells(1); assert.ok(w.stands(`${bodies}, then pack 1 alone, ${i + 1}`).includes(`(fewest from one pack so far: ${bodies})`)); }
    for (let i = bodies; i < 3; i++) { if (i > bodies) w.stands('pack 2 has not sent three'); w.cells(2); }
    // The notice gives when the cells were last read, not when the alarm was judged.
    const at = clock;
    w.ended(60);
    const hm = (ms: number) => new Date(ms - 7 * 3600_000).toISOString().slice(11, 16);
    assert.ok(w.notice().startsWith(`At ${hm(at + MIN)} Core 1 was reporting its own cell temperatures again (its own telemetry last carried new cell readings at ${hm(at)}, its hottest temperature 142°F (61 °C)), and Smart Home Panel 2's last counted reading for slot 1, 126°F (52 °C) at `), w.notice());
  }
});

test('★★★ a hot pack gone from the telemetry of a Core that is back (its pack count lower and the pack hidden, or a polled body without it): the critical stands while the panel reads the slot hotter than the packs that report', () => {
  const only1 = (k: number): Record<string, unknown> => ({ ...Object.fromEntries(Object.entries(coreBody(k, 40)).filter(([key]) => !key.startsWith(`${PACK}2.`))), 'hs_yj751_pd_appshow_addr.bpNum': 1 });
  // Hidden by the store: the Core counts one pack, and pack 1 alone sends.
  let w = darkCore('pack-hidden.json', coreBody(1, 61));
  w.up();
  w.send(1, { outAc5p8Pwr: 300, soc: 60, bpNum: 1 });
  for (let i = 0; i < 45; i++) { if (i % 3 === 0) w.poll(); w.cells(1); w.stands(`hidden, ${i + 1}`); }
  assert.deepEqual(w.packs(), [1], 'control: pack 2 is hidden');
  assert.match(w.stands('pack 1 has sent more than three'), /, its hottest temperature 104°F \(40 °C\); this alarm ends on it when .* \(fewest from one pack so far: \d{2}\) and no counted panel reading of the last 10 min is above its hottest temperature \(one is: a pack may be missing from that telemetry\)\.$/);
  // Left out of the polled body.
  w = darkCore('pack-left-out.json', coreBody(1, 61));
  for (let i = 0; i < 30; i++) { w.poll(only1(2 + i)); w.stands(`left out, ${i + 1}`, 60); }
  assert.deepEqual(w.packs(), [1], 'control: pack 2 is not in it');
});

test('★★★ after an outage shorter than ten minutes, bodies read before it and served again in turn are not new: the critical stands', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'short-outage.json'), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  let seq = 6000;
  const poll = (k: number | null): any[] => {
    clock += MIN;
    p.store.setDeviceList(k == null ? LISTED : online(CORE));
    p.store.setDeviceQuota(PANEL_SN, body(seq++, 52));
    if (k != null) p.store.setDeviceQuota(CORE, coreBody(k, 55));
    return p.alerts();
  };
  for (let k = 0; k < 6; k++) assert.deepEqual(poll(k), [], 'reporting: not covered');
  for (let i = 0; i < 4; i++) poll(null);
  assert.equal(p.alerts()[0]?.severity, 'critical');
  for (let i = 0; i < 5; i++) assert.match(poll(3 + (i % 3))[0].detail, /\(fewest from one pack so far: 0\)/, `body ${i + 1} read again`);
  for (let i = 0; i < 12; i++) assert.equal(poll(3 + ((i + 5) % 3))[0]?.severity, 'critical');
  assert.match(p.alerts()[0].detail, /does not take its own cell temperatures as current/);
});

/** A Core at rest, streaming: no flow, its charge steady. Twelve of its cells sit on an edge between two millivolts. */
function restingCore(seed: number) {
  let x = seed;
  const rnd = (): number => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  const cells = [1, 2].map(() => Array.from({ length: 32 }, () => 3335));
  return () => {
    for (const pack of cells) for (const i of [3, 7, 11, 15, 19, 23]) pack[i] = 3335 + (rnd() < 0.5 ? 1 : 0);
    const b = coreBody(0);
    b['hs_yj751_pd_appshow_addr.outAc5p8Pwr'] = 0;
    cells.forEach((v, i) => Object.assign(b, { [`${PACK}${i + 1}.outputWatts`]: 0, [`${PACK}${i + 1}.cellVol`]: [...v], [`${PACK}${i + 1}.minCellVol`]: Math.min(...v), [`${PACK}${i + 1}.maxCellVol`]: Math.max(...v) }));
    return b;
  };
}

test('★★★ a Core at rest whose telemetry arrives, the lowest and highest cell voltage of each pack recurring among a few values: no alarm on a hot slot for six hours', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'at-rest.json'), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  const next = restingCore(7);
  const ends = new Set<string>();
  let b = next();
  for (let i = 0; i < 6 * 60; i++) {
    clock += MIN;
    if (i % 3 === 0) b = next(); // its BMS, about every three minutes
    p.store.setDeviceList(online(CORE));
    p.store.setDeviceQuota(PANEL_SN, body(2000 + i, 38));
    p.store.setDeviceQuota(CORE, { ...b });
    ends.add(JSON.stringify([1, 2].flatMap((n) => [b[`${PACK}${n}.minCellVol`], b[`${PACK}${n}.maxCellVol`]])));
    assert.deepEqual(p.alerts(), [], `minute ${i + 1}`);
  }
  assert.ok(ends.size <= 16, `control: ${ends.size} lowest-and-highest readings in 120 reports`);
});

test('★★★ a Core whose quota is not read but whose cells arrive over MQTT is taken as reporting them, by when they arrived and not by its last poll', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'mqtt-cells.json'), clock, () => {});
  const p = newStore();
  const CORE = CORE_SNS[0];
  p.store.setDeviceList(online(CORE));
  p.store.setDeviceQuota(CORE, coreBody(1));
  for (let i = 0; i < 25; i++) {
    clock += MIN;
    p.store.setDeviceList(online(CORE));
    p.store.setDeviceQuota(PANEL_SN, body(3000 + i, 38));
    p.store.setDeviceError(CORE, 'EcoFlow API error 1020');
    p.store.mergeDeviceQuota(CORE, { [`${PACK}1.cellVol`]: [3290, 3300, 3200 + i] });
    assert.deepEqual(p.alerts(), [], `minute ${i + 1}`);
  }
  assert.equal((p.store.get().devices[CORE] as any).lastQuotaAtMs, T0, 'control: its last poll was at 13:00');
});

test('★★★ a slot body with the connect flag but no serial does not end the alarm; one reported disconnected does, on the second report', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'slot-keys.json'));
  const E1 = 'pd303_mc.backupIncreInfo.Energy1Info.';
  for (let i = 0; i < 3; i++) {
    p.feed({ ...synthBody({ seq: 500 + i, slots: [{ temp: 25 }, { temp: 25 }, { temp: 25 }], set: { [`${E1}devInfo.modelInfo.sn`]: undefined } }) });
    assert.deepEqual(p.alerts().map((x) => x.id), [ID], 'no serial: held');
  }
  const noFlag = (i: number) => synthBody({ seq: 510 + i, slots: [{ temp: 25, isConnect: null }, { temp: 25 }, { temp: 25 }] });
  for (let i = 0; i < 3; i++) { p.feed(noFlag(i)); assert.deepEqual(p.alerts().map((x) => x.id), [ID], 'no connect flag: held'); }
  const out = (i: number, set: Record<string, unknown> = {}) => synthBody({ seq: 520 + i, slots: [{ temp: 36, isConnect: 0 }, { temp: 25 }, { temp: 25 }], set });
  for (let i = 0; i < 3; i++) {
    p.feed(out(i));
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [ID], 'not connected, its serial kept at 36 °C on its hardware link: held');
    assert.ok(a[0].detail.includes('lists slot 1 as not connected, and still gives a temperature for Core 1 there at or above the 90°F info line: 97°F (36 °C)'), a[0].detail);
  }
  const cleared = { [`${E1}devInfo.modelInfo.sn`]: undefined };
  p.feed(out(3, cleared));
  const one = p.alerts()[0].detail;
  assert.ok(one.includes("Smart Home Panel 2's latest report lists slot 1 as not connected; this alarm ends after 2 reports in a row that list the slot as not connected or with another battery in it (1 so far)"), one);
  p.feed(out(4, cleared));
  assert.deepEqual(p.alerts(), []);
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'unlisted');
  const notice = S.panelSlotTempNotice(ID, clock)!.body;
  assert.ok(notice.includes("Smart Home Panel 2's last 2 counted reports listed slot 1 as not connected or with another battery in it, and no panel whose reading was current listed Core 1 in a connected slot"), notice);
});

test('★★★ reports from before the battery was wired, served again by the cloud, do not end its critical', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'before-wired.json'), clock, () => {});
  const p = newStore();
  const before = [0, 1].map((i) => synthBody({ seq: 600 + i, slots: [{ temp: null, isConnect: 0, hwConnect: 0 }, { temp: 25 }, { temp: 25 }] }));
  p.feed(body(599, 25));
  p.alerts();
  for (const b of before) { p.feed(b); assert.deepEqual(p.alerts(), []); }
  for (let i = 0; i < 3; i++) { p.feed(body(610 + i, 48)); p.alerts(); }
  const crit = `temp-slot-${CORE_SNS[0]}-critical`;
  assert.deepEqual(p.alerts().map((a) => a.id), [crit], 'control');
  for (let i = 0; i < 4; i++) {
    p.feed(before[i % 2]);
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [crit], `served again ${i + 1}`);
    assert.ok(!a[0].detail.includes('so far)'), a[0].detail);
  }
});

/* ══ a panel whose readings recur: few loads, a full and steady pool ═══════════════════════════════ */

/** One poll a minute of a panel with one to four loads: `watts` on the first circuits and 0 W on the rest, the grid at `grid` W. */
function lightPanel(file: string) {
  S.restorePanelSlotTemp(join(ROOT, file), clock, () => {});
  const p = newStore();
  return (watts: number[], grid: number, temp: number): string | null => {
    p.feed(synthBody({ seq: 0, poolPct: 100, slots: [{ temp, pct: 100, w: 0 }, { temp: 25, pct: 100, w: 0 }, { temp: 25, pct: 100, w: 0 }],
      set: { 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => watts[i] ?? 0), 'wattInfo.gridWatt': grid } }));
    assert.equal(p.panel().contentStaleSinceMs ?? null, null, 'control: no replay latch');
    return p.alerts()[0]?.severity ?? null;
  };
}

test('★★★ a panel whose watts recur every few minutes: a battery that heats is alarmed on at every level, and the alarm ends when it cools; the next day again', () => {
  clock = T0;
  const poll = lightPanel('light.json');
  let m = 0;
  const minute = (temp: number) => { m += 1; return poll([50 + (m % 3)], 10 + (m % 2), temp); };
  for (let day = 1; day <= 2; day++) {
    for (let i = 0; i < 90; i++) assert.equal(minute(30), null);
    const rise: Array<string | null> = [];
    for (let t = 31; t <= 60; t++) rise.push(minute(t));
    assert.deepEqual([...new Set(rise)], [null, 'info', 'warning', 'critical'], `day ${day}`);
    assert.equal(rise.indexOf('critical'), 48 - 31, 'on the second report at or above 47 °C');
    for (let i = 0; i < 90; i++) assert.equal(minute(60), 'critical', 'stands');
    assert.equal(minute(30), null, 'the first report under the line ends it');
  }
});

test('★★ a report that is new by its slot temperature alone is dated by when it arrived', () => {
  clock = T0;
  const poll = lightPanel('dated.json');
  poll([50], 10, 30);
  poll([51], 10, 30);
  const watts = clock;
  assert.equal(poll([51], 10, 50), 'info');
  assert.deepEqual([S.panelSlotTempEpisodes()[0].last.atMs, clock - watts], [clock, MIN]);
});

test('★★★ one circuit moving between 58 and 62 W; three circuits of three values each and fourteen hours at 30 °C: critical on the second hot report', () => {
  clock = T0;
  let poll = lightPanel('one-circuit.json');
  let m = 0;
  for (let i = 0; i < 60; i++) { m += 1; assert.equal(poll([58 + (m % 5)], 10, 30), null); }
  for (let t = 31; t <= 60; t++) { m += 1; poll([58 + (m % 5)], 10, t); }
  for (let i = 0; i < 40; i++) { m += 1; assert.equal(poll([58 + (m % 5)], 10, 60), 'critical'); }

  clock = T0;
  poll = lightPanel('three-circuits.json');
  const w = () => { m += 1; return [40 + (m % 3), 70 + (Math.floor(m / 3) % 3), 90 + (Math.floor(m / 9) % 3)]; };
  for (let i = 0; i < 14 * 60; i++) assert.equal(poll(w(), 10, 30), null);
  assert.equal(poll(w(), 10, 50), 'info');
  assert.equal(poll(w(), 10, 50), 'critical');
});

test('★★★ a battery steady at 50 °C on a panel where one figure alone moves (the grid watts, or another slot\'s power, charge or state): each report is a new one, critical on the second', () => {
  const still = { 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => (i === 0 ? 50 : 0)) };
  const S2 = (o: Record<string, unknown>) => synthBody({ seq: 0, poolPct: 100, slots: [{ temp: 50, pct: 100, w: 0 }, { temp: 25, pct: 100, w: 0, ...o }, { temp: 25, pct: 100, w: 0 }], set: { ...still, 'wattInfo.gridWatt': 10 } });
  const moves: Array<[string, (i: number) => Record<string, unknown>]> = [
    ['the grid watts', (i) => ({ ...S2({}), 'wattInfo.gridWatt': 10 + i })],
    ["another slot's power", (i) => S2({ w: 5 + i })],
    ["another slot's state of charge", (i) => S2({ pct: 90 - i })],
    ["another slot's temperature", (i) => S2({ temp: 20 + i })],
  ];
  for (const [what, make] of moves) {
    clock = T0;
    S.restorePanelSlotTemp(join(ROOT, 'one-figure.json'), clock, () => {});
    const p = newStore();
    const seen = [0, 1, 2, 3].map((i) => { p.feed(make(i)); return p.alerts()[0]?.severity ?? null; });
    assert.deepEqual(seen, [null, 'info', 'critical', 'critical'], what);
  }
});

test('★★★ a panel whose circuit, grid and pool readings do not move at all is latched as a cloud replay: a standing alarm is held at its level whatever its slot reads, and the hold says which readings stopped', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'still-panel.json')); // warning on 38 °C, the last body at 13:03
  const still = (temp: number) => { p.feed(body(4000, temp)); return p.alerts()[0]; };
  let a = still(39); // first seen at 13:04
  for (let t = 40; t < 46; t++) a = still(t);
  assert.notEqual(p.panel().contentStaleSinceMs ?? null, null, 'control: latched');
  const last = S.panelSlotTempEpisodes()[0].last;
  for (let t = 50; t < 60; t++) a = still(t);
  assert.deepEqual([a.severity, S.panelSlotTempEpisodes()[0].last], ['warning', last]);
  assert.ok(a.detail.includes("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their circuit, grid and pool readings first stopped moving at or before 13:04. The alarm is held, not cleared."), a.detail);
  for (let i = 0; i < 4; i++) { p.feed(body(4100 + i, 60)); a = p.alerts()[0]; }
  assert.equal(a.severity, 'critical', 'released: counted again');
});

test('★★★ one body with no pool reading, served again after the store\'s hold of the last one has run out, is not a second reading', () => {
  clock = T0;
  S.restorePanelSlotTemp(join(ROOT, 'pool-hold.json'), clock, () => {});
  const p = newStore();
  p.feed(body(800, 25));
  p.alerts();
  const b = synthBody({ seq: 801, poolPct: null, remainWh: null, capWh: null, slots: [{ temp: 48 }, { temp: 25 }, { temp: 25 }] });
  const pools: Array<number | null> = [];
  for (let i = 0; i < 6; i++) {
    p.feed(b);
    pools.push(p.panel().projection.backupBatPercent);
    assert.equal(p.alerts()[0]?.severity, 'info', `poll ${i + 1}: one report, one reading`);
  }
  assert.ok(pools[0] != null && pools.at(-1) == null, 'control: the pool figure was held, then not');
});

test('★★ a restored alarm whose panel is listed online and polled in vain, while its MQTT messages arrive: no polled report is said to have been read', () => {
  clock = T0;
  const file = join(ROOT, 'mqtt-only.json');
  warmUp(file);
  S.restorePanelSlotTemp(file, clock, () => {});
  const p = newStore();
  for (let i = 0; i < 4; i++) {
    clock += MIN;
    p.store.setDeviceList(LISTED);
    p.store.setDeviceError(PANEL_SN, 'getQuotaAll ETIMEDOUT');
    for (let k = 0; k < 9; k++) p.store.setMqttMessage(PANEL_SN, 32, { k });
    const a = p.alerts();
    assert.deepEqual(a.map((x) => x.id), [ID]);
    assert.ok(a[0].detail.includes('No reading has been counted since then: no polled report from Smart Home Panel 2 has been read since the add-on started.'), a[0].detail);
  }
});
