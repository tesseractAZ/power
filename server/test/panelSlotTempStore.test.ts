/**
 * v1.217.0 — the panel-slot battery temperature alarm (panelSlotTemp.ts) on device maps from a REAL SnapshotStore fed
 * REST bodies, across a restart: what the store calls a new body (contentNewAtMs), the cloud-replay latch
 * (contentStaleSinceMs) and the baseline rule decide what is counted.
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
  assert.ok(a[0].detail.includes("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their content first stopped moving at or before 13:07"), a[0].detail);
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
  assert.ok(a[0].detail.includes("No reading has been counted since then: Smart Home Panel 2's latest report has the same circuit and pool readings as an earlier one, so it is not taken as a new report."), a[0].detail);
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
    assert.ok(a[0].detail.includes("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their content first stopped moving at or before 13:04."), a[0].detail);
  };
  held('the latch holds through one refreshed body');
  for (let i = 0; i < 6; i++) p.feed(body(301, 25));
  held('latched again on it');
});

test('★★★ a Core the cloud lists online and answers with a cached body does not end the alarm; telemetry of its own that keeps changing does', () => {
  clock = T0;
  const p = warmUp(join(ROOT, 'core-replay.json'));
  const CORE = CORE_SNS[0];
  const online = LISTED.map((d) => (d.sn === CORE ? { ...d, online: 1 } : d));
  const coreBody = (k: number) => ({
    'hs_yj751_pd_appshow_addr.soc': 60, 'hs_yj751_pd_appshow_addr.wattsOutSum': 900 + k, 'hs_yj751_pd_backend_addr.batVol': 51 + k / 10,
    'hs_yj751_bms_slave_addr.1.soc': 60, 'hs_yj751_bms_slave_addr.1.maxCellTemp': 30, 'hs_yj751_bms_slave_addr.1.minCellTemp': 28,
  });
  let seq = 400;
  const poll = (k: number) => {
    clock += MIN;
    p.store.setDeviceList(online as any[]);
    p.store.setDeviceQuota(PANEL_SN, body(seq++, 38));
    p.store.setDeviceQuota(CORE, coreBody(k));
    return p.alerts();
  };
  for (let i = 0; i < 4; i++) {
    const a = poll(1);
    assert.deepEqual(a.map((x) => x.id), [ID], `cached body ${i + 1}: the alarm stands`);
    assert.match(a[0].detail, /Core 1 is listed online, but its own telemetry is not current: it last arrived at 13:0\d, and its readings have not been seen to change since the add-on started\.$/);
  }
  assert.equal((p.store.get().devices[CORE] as any).lastTelemetryAtMs, clock, 'control: the cached body did arrive');
  for (let i = 0; i < 3; i++) assert.deepEqual(poll(2).map((x) => x.id), [ID], 'one other cached body, repeated: the alarm stands');
  assert.deepEqual(poll(3), [], 'a second change: telemetry of its own');
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'own-cells');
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
  const out = (i: number) => synthBody({ seq: 520 + i, slots: [{ temp: 25, isConnect: 0 }, { temp: 25 }, { temp: 25 }] });
  p.feed(out(0));
  assert.ok(p.alerts()[0].detail.includes('shows Core 1 gone from slot 1; this alarm ends after 2 such reports in a row (1 so far)'));
  p.feed(out(1));
  assert.deepEqual(p.alerts(), []);
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'unlisted');
});
