/**
 * v1.220.2 — AN ALERT WHOSE INPUT CANNOT BE READ IS NOT "RESOLVED". Four alerts through the REAL alert monitor, on a real
 * SnapshotStore and a clock the test sets; Home Assistant mocked at the HTTP layer.
 *
 *  (a) reserve-alarm-blind: the panel's online flag comes back with no data (a bare /status flip), the panel comes back
 *      with a body that has no readable pool, or the cloud replays the body of before the outage (the same twelve circuit
 *      watts). None is a reading of the pool.
 *  (b) shp2-src-hw-<slot>: a REST body that does not list the source slots, in a running process and at the boot sweep
 *      after a restart.
 *  (c) host-temp-crit / -warn: no thermal zone readable.
 *  (d) host-power-undervoltage: the HA entity unavailable, or Home Assistant not answering.
 * In each, the alert must stand (one push, no "Resolved"), and a READING that shows the condition gone must still end it.
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';


/* ── environment: BEFORE any src module is loaded ── */
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-unread-input-'));
Object.assign(process.env, {
  DB_PATH: join(ROOT, 'ecoflow.db'), ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '300', ALERT_DEBOUNCE_MS: '0', NOTIFY_QUIET_HOURS: '',
  SUPERVISOR_TOKEN: 'test-token', HOST_POWER_ENTITY: 'binary_sensor.host_power_test', HA_STATE_CACHE_TTL_MS: '0',
  ALERT_ONSET_PATH: join(ROOT, 'alert-onset.json'), IDLE_POOL_STATE_PATH: join(ROOT, 'idle-pool.json'),
  VDIFF_KNEE_STATE_PATH: join(ROOT, 'knee.json'), DEFECTIVE_PACK_LATCH_PATH: join(ROOT, 'latch.json'),
});
for (const k of ['NOTIFY_CHANNEL', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorMod = await import('../src/alertMonitor.js');
const { startAlertMonitor } = monitorMod;
const { SnapshotStore } = await import('../src/snapshot.js');
const alertsMod = await import('../src/alerts.js');
const { sampleHostTemp, _resetHostTempForTest } = await import('../src/hostThermal.js');
const haStateCache = await import('../src/haStateCache.js');
const { notePollOk } = await import('../src/telemetryBlind.js');

const MIN = 60_000;
const PANEL = 'PANEXXX00XXX0001';
const CORE = 'COREXXX00XXX0001';
const POOL = { 'backupIncreInfo.backupBatPer': 80, 'backupIncreInfo.backupFullCap': 61_440, 'backupIncreInfo.backupDischargeRmainBatCap': 49_152 };
const NO_POOL = { 'backupIncreInfo.backupFullCap': 61_440 };
const slot = (i: number, isConnect: number, hw: number) => {
  const b = `pd303_mc.backupIncreInfo.Energy${i}Info.`;
  return { [`${b}devInfo.modelInfo.sn`]: `COREXXX00XXX000${i}`, [`${b}devInfo.fullCap`]: 20_480, [`${b}batteryPercentage`]: 80, [`${b}isConnect`]: isConnect, [`${b}hwConnect`]: hw };
};
const SLOTS = (slot1: Record<string, unknown>) => ({ ...POOL, ...slot1, ...slot(2, 1, 1), ...slot(3, 1, 1) });
const listed = (panelOnline: 0 | 1) => [
  { sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: panelOnline },
  { sn: CORE, deviceName: 'Core 1', productName: 'DELTA Pro Ultra', online: 0 }, // the Cores are dark
] as any[];

/* ── clock ── */
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;

/* ── Home Assistant: the host-power entity's state, and whether HA answers at all ── */
let haState: string | null = 'off';
let haStatus = 200;
const agent = new MockAgent();
agent.disableNetConnect();
const prevDispatcher = getGlobalDispatcher();
setGlobalDispatcher(agent);
const ha = agent.get('http://supervisor');
ha.intercept({ path: '/core/api/states', method: 'GET' }).reply(() => ({
  statusCode: haStatus,
  data: JSON.stringify(haState == null ? [] : [{ entity_id: 'binary_sensor.host_power_test', state: haState, attributes: { device_class: 'problem' } }]),
})).persist();
ha.intercept({ path: (p: string) => p.startsWith('/'), method: () => true }).reply(200, '{}').persist();

/* ── rig ── */
type Store = InstanceType<typeof SnapshotStore>;
const stops: Array<() => void> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let seq = 0;
function newStore(): Store {
  process.env.HOUSE_PANEL_PATH = join(ROOT, `house-panel-${++seq}.json`);
  writeFileSync(process.env.HOUSE_PANEL_PATH, JSON.stringify({ sn: PANEL, rosters: {} }));
  process.env.POOL_UNKNOWN_PATH = join(ROOT, `pool-unknown-${seq}.json`);
  try { return new SnapshotStore(); } finally { delete process.env.HOUSE_PANEL_PATH; delete process.env.POOL_UNKNOWN_PATH; }
}
function rig(store: Store, notifyState?: Record<string, unknown>) {
  const name = `m${++seq}`;
  process.env.NOTIFY_STATE_PATH = join(ROOT, `${name}-notify.json`);
  if (notifyState) writeFileSync(process.env.NOTIFY_STATE_PATH, JSON.stringify(notifyState));
  process.env.DIGEST_STATE_PATH = join(ROOT, `${name}-digest.json`);
  process.env.CLEARED_LOG_PATH = join(ROOT, `${name}-cleared.json`);
  const logs: string[] = [];
  const pushes: string[] = [];
  const bodies: string[] = [];
  const channel = { failing: false };
  const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => logs.push(m), (m: string) => logs.push(m), {
    analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as any,
    stormPrep: async () => [],
    captureLrFeatures: (async () => null) as any,
    send: async (_cfg: unknown, msg: { title: string; body: string }) => {
      if (channel.failing) throw new Error('HTTP 502');
      pushes.push(msg.title.replace('Power · ', '')); bodies.push(msg.body);
    },
  });
  stops.push(() => mon.stop());
  /** `n` more full passes of the monitor (bounded). */
  const passes = async (n = 3) => {
    notePollOk(Date.now());
    const from = mon.stats().evalPasses;
    const start = realNow();
    while (mon.stats().evalPasses < from + n) {
      if (realNow() - start > 8000) throw new Error(`timed out waiting for ${n} passes\n${logs.slice(-20).join('\n')}`);
      await sleep(5);
    }
  };
  const set = (re: RegExp) => (store.get().alerts ?? []).filter((a: any) => re.test(a.id)).map((a: any) => `${a.id} ${a.severity}`);
  const detail = (id: string) => (store.get().alerts ?? []).find((a: any) => a.id === id)?.detail ?? '';
  return { mon, pushes, bodies, channel, logs, passes, set, detail, of: (re: RegExp) => pushes.filter((p) => re.test(p)) };
}
/** A store with the panel online and its pool read, hydrated. */
function plant(body: Record<string, unknown> = POOL): Store {
  const store = newStore();
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, body);
  store.markFirstPollSettled();
  return store;
}

beforeEach(async () => {
  for (const s of stops.splice(0)) s();
  offset = 0;
  haState = 'off';
  haStatus = 200;
  _resetHostTempForTest();
  alertsMod._resetHostHeldVerdictsForTest?.(); // the two host verdicts computeAlerts holds across evaluations
  // Forced: the cache dates its last fetch on the test clock, and a test that moved the clock forward leaves that date in
  // the future of the next one, where a plain refreshIfStale() takes the cache as fresh and keeps the old state.
  await haStateCache.refreshIfStale(Infinity);
});
after(async () => {
  for (const s of stops.splice(0)) s();
  setGlobalDispatcher(prevDispatcher);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
});

/* ══ (a) reserve-alarm-blind ═══════════════════════════════════════════════════════════════════════════ */
const BLIND = /^reserve-alarm-blind/;
const BLIND_PUSH = /Reserve alarm blind/;

/** The panel offline for `min` minutes with its last percent frozen: the blind alarm stands and was pushed. `body`: the
 *  panel's one body before the outage. */
async function blindFor(min: number, body: Record<string, unknown> = POOL) {
  const store = plant(body);
  const r = rig(store);
  await r.passes();
  store.setDeviceOnline(PANEL, false); // MQTT /status: offline
  await r.passes();
  offset += min * MIN;
  store.setDeviceList(listed(0));
  await r.passes(4);
  return { store, r };
}

test('★★★ (a) a bare /status flip of the panel\'s online flag (no data) does not end a standing "Reserve alarm blind": no "Resolved", the alarm stays critical through the flip and after the flag drops again, and a READING of the pool ends it', async () => {
  const { store, r } = await blindFor(61);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], 'premise: blind for 61 min off-grid');
  assert.deepEqual(r.of(BLIND_PUSH), ['[Critical] Reserve alarm blind — off-grid — Smart Home Panel 2'], 'premise: pushed once');

  store.setDeviceOnline(PANEL, true); // the flag comes back; nothing was read (the projection is the one of 61 min ago)
  assert.equal((store.get().devices[PANEL].projection as any).backupBatPercent, 80, 'premise: the frozen percent reads as a value');
  await r.passes(4);
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), [], '★ no "Resolved": the pool has not been read');
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ the alarm stands through the flip');

  store.setDeviceOnline(PANEL, false); // …and drops again
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ still critical: the flip restarted no clock (it was absent 15 min, then a warning for 60)');
  offset += 10 * MIN;
  store.setDeviceList(listed(0));
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical']);
  assert.equal(r.of(BLIND_PUSH).length, 1, '★ one push for one episode');

  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, POOL); // a body with the pool: a reading
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), [], 'read: the alarm ends');
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2'], 'and "Resolved" is sent, once');
});

test('★★★ (a) the panel back online with a body that has NO readable pool does not end the alarm either (the store dates the pool unknown from that body): no "Resolved", still critical; the first readable body ends it', async () => {
  const { store, r } = await blindFor(61);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical']);
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, NO_POOL);
  assert.equal((store.get().devices[PANEL].projection as any).backupBatPercent, null, 'premise: the pool is unknown (the grace hold expired long ago)');
  await r.passes(4);
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), [], '★ no "Resolved" with the pool unknown');
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ and no 15 minutes without the alarm');
  offset += 14 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, NO_POOL);
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical']);
  assert.equal(r.of(BLIND_PUSH).length, 1);
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, POOL);
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), []);
  assert.equal(r.of(/Resolved: Reserve alarm blind/).length, 1, 'read: resolved once');
});

/* ── (a) a body the cloud REPLAYS ── */
/** A body with the pool and the twelve per-circuit watts. With them the store can tell a body that repeats the one before
 *  from new content (shp2Shadow.ts: the content witness). Each test takes its own seeds: a new store starts from the last
 *  witness an earlier one saved (shadow-witness.json, beside the database). */
let wattSeed = 0;
const witnessed = (seed: number) => ({ ...POOL, 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => 100 + seed * 7 + i * 13) });
const panelDev = (store: Store) => store.get().devices[PANEL] as { lastTelemetryAtMs?: number; contentNewAtMs?: number; contentStaleSinceMs?: number | null; projection?: any };
const blindFact = (store: Store) => ((store.get().alerts ?? []) as any[]).find((a) => a.id === 'reserve-alarm-blind')?.facts?.find((f: any) => f.label === 'Blind for')?.value;

test('★★★ (a) the cloud REPLAYING the body of before the outage (the panel listed online for one poll, the same twelve circuit watts) does not end a standing "Reserve alarm blind": no "Resolved", still critical, its onset kept when the panel is dark again; the first body with NEW content ends it', async () => {
  const seed = (wattSeed += 10);
  const { store, r } = await blindFor(61, witnessed(seed));
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], 'premise: blind for 61 min off-grid');
  assert.deepEqual(r.of(BLIND_PUSH), ['[Critical] Reserve alarm blind — off-grid — Smart Home Panel 2'], 'premise: pushed once');
  const contentAt = panelDev(store).contentNewAtMs;
  assert.equal(typeof contentAt, 'number', 'premise: the body before the outage carried a witness');

  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, witnessed(seed)); // byte-identical to the body of 62 min ago
  const d = panelDev(store);
  assert.equal(d.projection.backupBatPercent, 80, 'premise: the replayed percent reads as a value');
  assert.ok(d.lastTelemetryAtMs! > contentAt!, 'premise: a body landed');
  assert.equal(d.contentNewAtMs, contentAt, 'premise: with no new content in it');
  assert.equal(d.contentStaleSinceMs ?? null, null, 'premise: one replay does not set the replay latch');
  await r.passes(4);
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), [], '★ no "Resolved": the pool has not been read');
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ the alarm stands through the replayed body');
  assert.equal(blindFact(store), '62 min', '★ counted from the start of the outage');

  offset += 1 * MIN;
  store.setDeviceList(listed(0)); // dark again
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ still critical: the replay restarted no clock (it was absent 15 min, then a warning for 60)');
  assert.equal(blindFact(store), '63 min');
  offset += 10 * MIN;
  store.setDeviceList(listed(0));
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical']);
  assert.equal(blindFact(store), '73 min');
  assert.equal(r.of(BLIND_PUSH).length, 1, '★ one push for one episode');

  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, witnessed(seed + 1)); // other circuit watts: a reading
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), [], 'read: the alarm ends');
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2'], 'and "Resolved" is sent, once');
});

test('(a) control: the first body after the outage carries NEW circuit watts: a reading, and the alarm ends with one "Resolved"', async () => {
  const seed = (wattSeed += 10);
  const { store, r } = await blindFor(61, witnessed(seed));
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], 'premise');
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, witnessed(seed + 1));
  await r.passes(4);
  assert.deepEqual(r.set(BLIND), []);
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2']);
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, witnessed(seed + 2));
  await r.passes(4);
  assert.equal(r.of(/Resolved: Reserve alarm blind/).length, 1, 'once');
});

test('★★ (a) while the replay latch is set (the same body five times in a row) the first body that differs does not end "Reserve alarm blind": the latch has not released on it; the second new body releases the latch and ends the alarm, with one "Resolved"', async () => {
  const seed = (wattSeed += 10);
  const { store, r } = await blindFor(61, witnessed(seed));
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], 'premise');
  const poll = async (body: Record<string, unknown>) => { offset += 1 * MIN; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, body); await r.passes(4); };
  for (let i = 0; i < 4; i++) await poll(witnessed(seed)); // with the one before the outage: five identical bodies in a row
  assert.equal(typeof panelDev(store).contentStaleSinceMs, 'number', 'premise: the replay latch is set');
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), [], 'no "Resolved" on the replays');
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical']);
  assert.equal(blindFact(store), '65 min', 'counted from the start of the outage');

  const before = panelDev(store).contentNewAtMs;
  await poll(witnessed(seed + 1)); // the first body that differs
  assert.equal(typeof panelDev(store).contentStaleSinceMs, 'number', 'premise: the latch holds through one new body (it releases on the second)');
  assert.ok(panelDev(store).contentNewAtMs! > before!, 'premise: and that body is new content');
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), [], '★ no "Resolved" while the panel\'s content is still judged a replay');
  assert.deepEqual(r.set(BLIND), ['reserve-alarm-blind critical'], '★ the alarm stands');
  assert.equal(blindFact(store), '66 min');

  await poll(witnessed(seed + 2)); // the second: the latch releases
  assert.equal(panelDev(store).contentStaleSinceMs ?? null, null, 'premise: the latch released');
  assert.deepEqual(r.set(BLIND), [], 'read: the alarm ends');
  assert.deepEqual(r.of(/Resolved: Reserve alarm blind/), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2'], 'and "Resolved" is sent, once');
  assert.equal(r.of(BLIND_PUSH).filter((p) => !p.startsWith('Resolved')).length, 1, 'one push for one episode');
});

/* ══ (b) shp2-src-hw-<slot> ════════════════════════════════════════════════════════════════════════════ */
const HW = /^shp2-src-hw/;

/** Slot 1 connected with no hardware link, risen after the start (so it was pushed). */
async function linkIssue() {
  const store = plant(SLOTS(slot(1, 1, 1)));
  const r = rig(store);
  await r.passes();
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, SLOTS(slot(1, 1, 0)));
  await r.passes(4);
  assert.deepEqual(r.set(HW), ['shp2-src-hw-1 warning'], 'premise');
  assert.deepEqual(r.of(/Source link issue/), ['[High] Source link issue — Smart Home Panel 2'], 'premise: pushed');
  return { store, r };
}

test('★★★ (b) a REST body that does not list the source slots does not end "Source link issue": no "Resolved", no second push when the next full body lists the slot as before; a slot that reports its link ends it', async () => {
  const { store, r } = await linkIssue();
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, POOL); // the pool figures, no pd303_mc source subtree
  const s1 = (store.get().devices[PANEL].projection as any).sources[0];
  assert.equal(s1.isConnected === false && s1.disconnectReported !== true, true, 'premise: slot 1 is not listed (neither connected nor reported disconnected)');
  await r.passes(4);
  assert.deepEqual(r.of(/Resolved: Source link issue/), [], '★ no "Resolved": nothing was read of the slot');
  assert.deepEqual(r.set(HW), ['shp2-src-hw-1 warning'], '★ the alert stands on its last reading');
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, SLOTS(slot(1, 1, 0)));
  await r.passes(4);
  assert.equal(r.of(/Source link issue/).length, 1, '★ one push for one episode');
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, SLOTS(slot(1, 1, 1))); // the link is back: a reading
  await r.passes(4);
  assert.deepEqual(r.set(HW), []);
  assert.deepEqual(r.of(/Resolved: Source link issue/), ['Resolved: Source link issue — Smart Home Panel 2']);
});

test('(b) control: a slot the panel REPORTS as disconnected (isConnect 0) is a reading, and ends the alert', async () => {
  const { store, r } = await linkIssue();
  offset += 1 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, SLOTS(slot(1, 0, 0)));
  await r.passes(4);
  assert.deepEqual(r.set(HW), []);
  assert.equal(r.of(/Resolved: Source link issue/).length, 1);
});

/* ── (b) across a restart: the boot sweep ── */
const HW_PUSH = /Source link issue/;
const notifyFile = () => JSON.parse(readFileSync(process.env.NOTIFY_STATE_PATH!, 'utf8')) as Record<string, { sent?: boolean; sourceSn?: string; title?: string }>;

/** "Source link issue" pushed for slot 1, then the add-on restarted: a new store and a new monitor that start from the
 *  notify state the first monitor left on file. `body`: the panel's body at the start (null: the panel is listed offline
 *  and has sent none). `minute` is one poll a minute later (null: the panel listed offline). */
async function linkIssueThenRestart(body: Record<string, unknown> | null) {
  await linkIssue();
  const delivered = notifyFile();
  assert.equal(delivered['shp2-src-hw-1']?.sent, true, 'premise: the push is on file as delivered');
  assert.equal(delivered['shp2-src-hw-1']?.sourceSn, PANEL, 'premise: with its panel');
  for (const s of stops.splice(0)) s(); // the add-on stops
  offset += 1 * MIN;
  const store = body == null ? newStore() : plant(body);
  if (body == null) { store.setDeviceList(listed(0)); store.markFirstPollSettled(); }
  const r = rig(store, delivered);
  await r.passes();
  const minute = async (b: Record<string, unknown> | null) => {
    offset += 1 * MIN;
    store.setDeviceList(listed(b == null ? 0 : 1));
    if (b != null) store.setDeviceQuota(PANEL, b);
    await r.passes(2);
  };
  return { store, r, minute, held: () => r.logs.filter((l) => l.includes('orphan resolve HELD')) };
}

test('★★★ (b) after a restart, a delivered "Source link issue" whose panel answers without LISTING the slot is held by the boot sweep: no "Resolved … cleared while the add-on was restarting", the log says the slot is not listed, and the next full body that lists it as before re-tracks the alert with no second push; its link back ends it', async () => {
  const { store, r, minute, held } = await linkIssueThenRestart(POOL); // the pool figures, no pd303_mc source subtree
  for (let i = 0; i < 12; i++) await minute(POOL); // past the 10-minute warm-up: the sweep runs
  assert.ok(r.logs.some((l) => l.includes('boot reconcile')), `the sweep ran\n${r.logs.slice(-8).join('\n')}`);
  const s1 = (store.get().devices[PANEL].projection as any).sources[0];
  assert.equal(s1.isConnected === false && s1.disconnectReported !== true, true, 'premise: slot 1 is not listed (neither connected nor reported disconnected)');
  assert.deepEqual(r.set(HW), [], 'premise: the alert is not in the set of the new process');
  assert.deepEqual(r.of(HW_PUSH), [], '★ no "Resolved": no body since the start says anything of the link');
  assert.deepEqual(held(), [`notify: orphan resolve HELD — "Source link issue" (${PANEL} answers without listing its slot; not a recovery)`], '★ held, and the log says why');
  assert.deepEqual(Object.keys(notifyFile()), ['shp2-src-hw-1'], 'the record stays on file');

  await minute(SLOTS(slot(1, 1, 0))); // a full body: connected, no hardware link, as before the restart
  assert.deepEqual(r.set(HW), ['shp2-src-hw-1 warning'], 'the alert is back in the set');
  await minute(SLOTS(slot(1, 1, 0)));
  assert.deepEqual(r.of(HW_PUSH), [], '★ no second push: it is the alert that was pushed before the restart');
  assert.ok(r.logs.some((l) => l.includes('"Source link issue" already has a notification on record')), 're-tracked on its record');

  await minute(SLOTS(slot(1, 1, 1))); // the link is back: a reading
  assert.deepEqual(r.set(HW), []);
  assert.deepEqual(r.of(HW_PUSH), ['Resolved: Source link issue — Smart Home Panel 2'], 'read: resolved, once');
  assert.deepEqual(Object.keys(notifyFile()), [], 'and the record goes with it');
});

test('★★ (b) after a restart with the panel listed offline, its first body is the shape without the source slots: the held "Source link issue" stays held on it (no "Resolved"), and the full body after it re-tracks the alert with no second push', async () => {
  const { r, minute, held } = await linkIssueThenRestart(null);
  for (let i = 0; i < 12; i++) await minute(null);
  assert.deepEqual(held(), [`notify: orphan resolve HELD — "Source link issue" (${PANEL} offline/stale; not a recovery)`], 'premise: held while the panel is dark');
  await minute(POOL); // the panel answers: the pool figures, no slot
  await minute(POOL);
  assert.deepEqual(r.of(HW_PUSH), [], '★ no "Resolved" on a body that does not list the slot');
  assert.deepEqual(Object.keys(notifyFile()), ['shp2-src-hw-1'], '★ the record stays on file');
  await minute(SLOTS(slot(1, 1, 0)));
  await minute(SLOTS(slot(1, 1, 0)));
  assert.deepEqual(r.set(HW), ['shp2-src-hw-1 warning']);
  assert.deepEqual(r.of(HW_PUSH), [], '★ no second push');
});

test('(b) control: after a restart, the held "Source link issue" ends on the first full body that lists the slot with its link back: one "Resolved"', async () => {
  const { r, minute, held } = await linkIssueThenRestart(POOL);
  for (let i = 0; i < 12; i++) await minute(POOL);
  assert.equal(held().length, 1, 'premise: held');
  assert.deepEqual(r.of(HW_PUSH), [], 'premise: nothing said');
  await minute(SLOTS(slot(1, 1, 1))); // listed, connected, the link good
  assert.deepEqual(r.of(HW_PUSH), ['Resolved: Source link issue'], 'read: resolved');
  assert.deepEqual(Object.keys(notifyFile()), []);
  await minute(SLOTS(slot(1, 1, 1)));
  assert.equal(r.of(HW_PUSH).length, 1, 'once');
});

test('(b) a slot no body lists through the WHOLE hold after a restart: at the deadline its card is closed with "Ended" (v1.220.3; the record was dropped, and its card stood); never "Resolved"', async () => {
  const { r, minute, held } = await linkIssueThenRestart(POOL);
  for (let i = 0; i < 12; i++) await minute(POOL);
  assert.equal(held().length, 1, 'premise: held');
  offset += monitorMod.ORPHAN_HOLD_MAX_MS as number; // the hold deadline: 10 min warm-up + ORPHAN_HOLD_MAX_MS after the start
  await minute(POOL);
  await minute(POOL);
  assert.deepEqual(r.of(HW_PUSH), ['Ended: Source link issue'], 'the card is closed, once, and not as "Resolved": the link was not read');
  assert.match(r.bodies.at(-1)!, /the panel now answers without listing slot 1 \(neither as connected nor as disconnected\), so the link of that slot is not read\. This alert ended on that, not on a reading that shows the link restored/);
  assert.deepEqual(r.logs.filter((l) => l.includes('DROPPED at the hold deadline')), [], 'not dropped');
  assert.deepEqual(Object.keys(notifyFile()), [], 'and the record is off the file');
});

test('★★ (b) after a restart, a slot the panel REPORTS as disconnected (isConnect 0) is a reading, not an unlisted slot: the sweep resolves "Source link issue", once, and holds nothing', async () => {
  const unplugged = SLOTS(slot(1, 0, 0));
  const { store, r, minute, held } = await linkIssueThenRestart(unplugged);
  for (let i = 0; i < 12; i++) await minute(unplugged);
  assert.ok(r.logs.some((l) => l.includes('boot reconcile')), `the sweep ran\n${r.logs.slice(-8).join('\n')}`);
  assert.equal((store.get().devices[PANEL].projection as any).sources[0].disconnectReported, true, 'premise: slot 1 is reported disconnected');
  assert.deepEqual(held(), [], '★ not held: the panel has said the Core is disconnected');
  assert.deepEqual(r.of(HW_PUSH), ['Resolved: Source link issue'], '★ resolved');
  await minute(unplugged);
  assert.equal(r.of(HW_PUSH).length, 1, 'once');
  assert.deepEqual(Object.keys(notifyFile()), []);
});

test('srcHwSlotUnlisted (pure): true only for a source-link id whose slot the panel\'s body does not list', () => {
  const f = monitorMod.srcHwSlotUnlisted as (id: string, dev: { projection?: unknown } | undefined) => boolean;
  const panel = (sources: unknown) => ({ projection: { kind: 'shp2', sources } });
  const connected = { slot: 1, isConnected: true }, unplugged = { slot: 1, isConnected: false, disconnectReported: true }, unlisted = { slot: 1, isConnected: false };
  assert.equal(f('shp2-src-hw-1', panel([connected])), false, 'listed as connected: a reading of the slot');
  assert.equal(f('shp2-src-hw-1', panel([unplugged])), false, '★ reported disconnected: a reading too');
  assert.equal(f('shp2-src-hw-1', panel([unlisted])), true, '★ neither: the body says nothing of the slot');
  assert.equal(f('shp2-src-hw-1', panel([{ slot: 2, isConnected: true }])), true, 'the slot is not in the table at all');
  assert.equal(f('shp2-src-hw-2', panel([unlisted, { slot: 2, isConnected: true }])), false, 'each id reads its own slot');
  assert.equal(f('shp2-src-hw-2', panel([connected, { slot: 2, isConnected: false }])), true);
  assert.equal(f(`shp2-src-hw-2-${PANEL}`, panel([connected, { slot: 2, isConnected: false }])), true, 'a secondary panel\'s id (the serial after the slot) reads slot 2');
  assert.equal(f(`shp2-src-hw-2-${PANEL}`, panel([unlisted, { slot: 2, isConnected: false, disconnectReported: true }])), false);
  assert.equal(f('shp2-src-err-1', panel([unlisted])), false, 'another id: the energy-source error has its own rule');
  assert.equal(f('reserve-alarm-blind', panel([unlisted])), false);
  assert.equal(f('shp2-src-hw-1', undefined), false, 'no device: no slot table to read');
  assert.equal(f('shp2-src-hw-1', {}), false, 'no projection');
  assert.equal(f('shp2-src-hw-1', { projection: { kind: 'shp2' } }), false, 'no slot table');
  assert.equal(f('shp2-src-hw-1', { projection: { kind: 'dpu', sources: [unlisted] } }), false, 'not a panel');
});

/* ══ (c) host temperature ══════════════════════════════════════════════════════════════════════════════ */
const HOT = /^host-temp/;

test('★★★ (c) a thermal zone that cannot be read does not end "Alarm host overheating": no "Resolved" when the last sample goes stale, the text says the temperature cannot be read, no second push when it reads hot again; a cool READING ends it', async () => {
  const store = plant();
  sampleHostTemp(Date.now(), () => [55]);
  const r = rig(store);
  await r.passes();
  const minute = async (read: () => number[]) => { offset += 1 * MIN; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); sampleHostTemp(Date.now(), read); await r.passes(); };
  await minute(() => [86]);
  assert.deepEqual(r.set(HOT), ['host-temp-crit critical'], 'premise');
  assert.deepEqual(r.of(/Alarm host/), ['[Critical] Alarm host overheating'], 'premise: pushed');
  for (let i = 0; i < 7; i++) await minute(() => { throw new Error('EIO'); }); // past HOST_TEMP_MAX_AGE_MS (5 min)
  assert.deepEqual(r.of(/Resolved: Alarm host/), [], '★ no "Resolved": nothing was read');
  assert.deepEqual(r.set(HOT), ['host-temp-crit critical'], '★ the level last read stands');
  assert.match(r.detail('host-temp-crit'), /cannot be read/, '★ and the text says the reading is lost');
  assert.match(r.detail('host-temp-crit'), /86°C/, 'with the last reading');
  assert.ok(r.detail('host-temp-crit').includes(' This alert is kept until a reading shows the host has cooled or this add-on restarts; after a restart it is raised again only on a reading that hot. '),
    `★ and what ends it, a restart included\n${r.detail('host-temp-crit')}`);
  assert.doesNotMatch(r.detail('host-temp-crit'), /stands until/, '★ no promise that it stands until a cool reading: a restart drops it');
  await minute(() => [86]);
  assert.equal(r.of(/Alarm host overheating/).length, 1, '★ one push for one episode (it was pushed again)');
  assert.doesNotMatch(r.detail('host-temp-crit'), /cannot be read/, 'read again: the usual text');
  await minute(() => [60]); // a cool reading
  assert.deepEqual(r.set(HOT), []);
  assert.deepEqual(r.of(/Resolved: Alarm host/), ['Resolved: Alarm host overheating']);
});

test('(c) control: a host whose zone was never readable raises nothing', async () => {
  const store = plant();
  const r = rig(store);
  await r.passes();
  offset += 10 * MIN;
  store.setDeviceList(listed(1));
  store.setDeviceQuota(PANEL, POOL);
  await r.passes();
  assert.deepEqual(r.set(HOT), []);
});

/* ══ (d) host power ════════════════════════════════════════════════════════════════════════════════════ */
const PWR = /^host-power/;

test('★★★ (d) an under-voltage entity that reads unavailable, or a Home Assistant that stops answering, does not end "Alarm host power — under-voltage": no "Resolved", no second push; an OK reading ends it', async () => {
  const store = plant();
  const r = rig(store);
  await r.passes();
  // index.ts keeps the HA state cache warm from its own ticks when HOST_POWER_ENTITY is set; here the test does.
  const minute = async () => { offset += 1 * MIN; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); await haStateCache.refreshIfStale(); await r.passes(); };
  haState = 'on';
  await minute();
  assert.deepEqual(r.set(PWR), ['host-power-undervoltage warning'], 'premise');
  assert.deepEqual(r.of(/under-voltage/), ['[High] Alarm host power — under-voltage'], 'premise: pushed');

  haState = 'unavailable';
  await minute();
  await minute();
  assert.deepEqual(r.of(/Resolved: Alarm host power/), [], '★ unavailable is not OK: no "Resolved"');
  assert.deepEqual(r.set(PWR), ['host-power-undervoltage warning'], '★ the verdict last read stands');
  assert.match(r.detail('host-power-undervoltage'), /cannot be read/, '★ and the text says so');
  const KEPT = ' This alert is kept until the sensor reads OK again or this add-on restarts; after a restart it is raised again only when the sensor reports under-voltage. ';
  assert.ok(r.detail('host-power-undervoltage').includes(`cannot be read now (the entity is unavailable).${KEPT}`), `★ and what ends it, a restart included\n${r.detail('host-power-undervoltage')}`);
  assert.doesNotMatch(r.detail('host-power-undervoltage'), /stands until/, '★ no promise that it stands until the sensor reads OK: a restart drops it');

  haState = 'on';
  haStatus = 502; // Home Assistant restarting: no answer for 3 min (the cache is stale past 2)
  await minute(); await minute(); await minute();
  assert.deepEqual(r.of(/Resolved: Alarm host power/), [], '★ no answer is not OK either');
  assert.deepEqual(r.set(PWR), ['host-power-undervoltage warning']);
  assert.ok(r.detail('host-power-undervoltage').includes(`cannot be read now (Home Assistant is not answering).${KEPT}`), r.detail('host-power-undervoltage'));
  assert.doesNotMatch(r.detail('host-power-undervoltage'), /stands until/);
  haStatus = 200;
  await minute();
  assert.equal(r.of(/\] Alarm host power/).length, 1, '★ one push for one episode');

  haState = 'off'; // read: OK
  await minute();
  assert.deepEqual(r.set(PWR), []);
  assert.deepEqual(r.of(/Resolved: Alarm host power/), ['Resolved: Alarm host power — under-voltage']);
});

test('(d) control: an entity that was never read as under-voltage raises nothing while unavailable', async () => {
  const store = plant();
  const r = rig(store);
  await r.passes();
  haState = 'unavailable';
  offset += 1 * MIN; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); await haStateCache.refreshIfStale(); await r.passes();
  assert.deepEqual(r.set(PWR), []);
  assert.deepEqual(r.of(/under-voltage/), []);
});

/* ══ (c)(d) across a restart: the boot sweep ═══════════════════════════════════════════════════════════ */

test('★★ (c)(d) after a restart, a pushed host alert whose input cannot be read at the boot sweep is HELD, not "Resolved … cleared while the add-on was restarting"; the under-voltage one resolves once its entity reads OK', async () => {
  haState = 'unavailable';
  await haStateCache.refreshIfStale();
  const store = plant();
  const r = rig(store, {
    'host-power-undervoltage': { ts: Date.now() - 30 * MIN, sent: true, sev: 'warning', title: 'Alarm host power — under-voltage' },
    'host-temp-crit': { ts: Date.now() - 30 * MIN, sent: true, sev: 'critical', title: 'Alarm host overheating' },
  });
  await r.passes();
  const minute = async () => { offset += 1 * MIN; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); await haStateCache.refreshIfStale(); await r.passes(2); };
  for (let i = 0; i < 12; i++) await minute(); // past the 10-minute warm-up: the sweep runs
  assert.ok(r.logs.some((l) => l.includes('boot reconcile')), `the sweep ran\n${r.logs.slice(-8).join('\n')}`);
  assert.deepEqual(r.of(/Resolved/), [], '★ nothing read since the start: no "Resolved"');
  assert.ok(r.logs.some((l) => /orphan resolve HELD — "Alarm host power — under-voltage"/.test(l)), 'held, and logged');
  assert.ok(r.logs.some((l) => /orphan resolve HELD — "Alarm host overheating"/.test(l)));
  haState = 'off'; // the entity reads OK
  await minute();
  await minute();
  assert.deepEqual(r.of(/Resolved/), ['Resolved: Alarm host power — under-voltage'], 'read: resolved; the temperature is still unread and still held');
});

test('★★★ (c)(d) unread through the WHOLE hold after a restart: the card is closed with "Ended: …" that says the reading was lost, never "Resolved"; any other held orphan is dropped as before', async () => {
  haState = 'unavailable';
  await haStateCache.refreshIfStale();
  const store = plant();
  const r = rig(store, {
    'host-power-undervoltage': { ts: Date.now() - 30 * MIN, sent: true, sev: 'warning', title: 'Alarm host power — under-voltage' },
    'host-temp-crit': { ts: Date.now() - 30 * MIN, sent: true, sev: 'critical', title: 'Alarm host overheating' },
    // Control: an alert read off a Core that is dark. Unevaluable too, but not one of the kinds that say what was lost.
    [`dpu-err-${CORE}`]: { ts: Date.now() - 30 * MIN, sent: true, sev: 'critical', title: 'Inverter error code', sourceSn: CORE },
  });
  await r.passes();
  const step = async (ms: number) => { offset += ms; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); await haStateCache.refreshIfStale(); await r.passes(2); };
  for (let i = 0; i < 12; i++) await step(1 * MIN);
  assert.equal(r.logs.filter((l) => l.includes('orphan resolve HELD')).length, 3, r.logs.slice(-8).join('\n'));
  assert.deepEqual(r.pushes, [], 'control: held, nothing said yet');
  await step(monitorMod.ORPHAN_HOLD_MAX_MS as number); // the hold deadline: 10 min warm-up + ORPHAN_HOLD_MAX_MS after the start
  await step(1 * MIN);
  assert.deepEqual([...r.pushes].sort(), ['Ended: Alarm host overheating', 'Ended: Alarm host power — under-voltage'], '★ the two cards are closed, and not as "Resolved"');
  for (const b of r.bodies) assert.match(b, /has not been readable since the add-on restarted at \d{1,2}:\d\d [AP]M, so whether .* is unknown\. Not a recovery/, b);
  assert.equal(r.logs.filter((l) => /retired orphaned "Alarm host .*" at the hold deadline — Ended: /.test(l)).length, 2);
  assert.deepEqual(r.logs.filter((l) => l.includes('DROPPED at the hold deadline')).map((l) => /"([^"]+)"/.exec(l)![1]), ['Inverter error code'],
    'control: the dark Core\'s record is dropped with its warning, as before');
  await step(1 * MIN);
  assert.equal(r.pushes.length, 2, 'once');
});

test('★★ (c) a hold-deadline notice whose send fails is not the end of it: each failed try is said, the record stays on file, and the notice goes out when the channel is back', async () => {
  const store = plant();
  const r = rig(store, { 'host-temp-warn': { ts: Date.now() - 30 * MIN, sent: true, sev: 'warning', title: 'Alarm host running hot' } });
  const onFile = () => Object.keys(JSON.parse(readFileSync(process.env.NOTIFY_STATE_PATH!, 'utf8')));
  await r.passes();
  const step = async (ms: number) => { offset += ms; store.setDeviceList(listed(1)); store.setDeviceQuota(PANEL, POOL); await haStateCache.refreshIfStale(); await r.passes(2); };
  for (let i = 0; i < 12; i++) await step(1 * MIN);
  r.channel.failing = true;
  await step(monitorMod.ORPHAN_HOLD_MAX_MS as number);
  for (let i = 0; i < 3; i++) await step(1 * MIN);
  assert.deepEqual(r.pushes, []);
  assert.equal(r.logs.filter((l) => l.includes('the end notice of orphaned "Alarm host running hot" failed — HTTP 502')).length, 1, `the first failure is said once\n${r.logs.slice(-8).join('\n')}`);
  // v1.220.3 — tried again at the waits of a failed push (20 s, 40 s, 80 s: the polls a minute apart make three tries, the
  // fourth poll is inside the 80 s), and each failed try has its line.
  assert.deepEqual(r.logs.filter((l) => l.includes('the end notice of orphaned')), [
    'notify: WARNING — the end notice of orphaned "Alarm host running hot" failed — HTTP 502; it is tried again while its record is held: after 20 s, then at doubling waits up to 10 min (not in the quiet hours)',
    'notify: WARNING — the end notice of orphaned "Alarm host running hot" failed again (2 sends so far) — HTTP 502; it is not tried again for 40 s',
    'notify: WARNING — the end notice of orphaned "Alarm host running hot" failed again (3 sends so far) — HTTP 502; it is not tried again for 80 s',
  ], '★ the first line says when the notice is tried again, a later one how long its wait is');
  assert.equal(r.logs.some((l) => l.includes('orphan resolve DROPPED at the hold deadline')), false, '★ not dropped: nothing else closes the card');
  assert.deepEqual(onFile(), ['host-temp-warn'], '★ the record stays on file while the notice is owed (a restart would send it)');
  r.channel.failing = false;
  await step(1 * MIN);
  assert.deepEqual(r.pushes, ['Ended: Alarm host running hot'], '★ the notice goes out when the channel is back');
  assert.deepEqual(onFile(), [], 'and the record goes with it');
  await step(1 * MIN);
  assert.deepEqual(r.pushes, ['Ended: Alarm host running hot'], 'once');
});

test('hostSelfAlertUnreadEnd (pure): what the notice says, and for which ids', () => {
  const f = monitorMod.hostSelfAlertUnreadEnd as (id: string, clock: string) => string | null;
  for (const id of ['host-temp-warn', 'host-temp-crit']) {
    assert.equal(f(id, '2:05 PM'), 'The temperature of the host running this monitor has not been readable since the add-on restarted at 2:05 PM, so whether it cooled is unknown. Not a recovery: it was not read as cooled. It is reported again if a reading shows it.');
  }
  assert.match(f('host-power-undervoltage', '2:05 PM')!, /^The under-voltage sensor of the host running this monitor has not been readable since the add-on restarted at 2:05 PM, so whether its supply recovered is unknown\. Not a recovery: it was not read as OK\./);
  assert.equal(f('host-pressure-crit', '2:05 PM'), null);
  assert.equal(f(`dpu-err-${CORE}`, '2:05 PM'), null);
});

test('hostSelfAlertUnread (pure): the two host families, and an under-voltage entity that is not configured is not "unread"', () => {
  const f = monitorMod.hostSelfAlertUnread as (id: string, t: boolean, p: { configured: boolean; underVoltage: boolean | null }) => boolean;
  const read = { configured: true, underVoltage: false }, unread = { configured: true, underVoltage: null }, off = { configured: false, underVoltage: null };
  assert.equal(f('host-temp-crit', false, read), true);
  assert.equal(f('host-temp-warn', false, read), true);
  assert.equal(f('host-temp-crit', true, unread), false);
  assert.equal(f('host-power-undervoltage', true, unread), true);
  assert.equal(f('host-power-undervoltage', false, read), false);
  assert.equal(f('host-power-undervoltage', false, off), false, '★ not configured: nothing monitors it, the record resolves (test/bootHydrationEdges (c))');
  assert.equal(f('host-pressure-crit', false, unread), false, 'its own episode logic covers it');
  assert.equal(f('offline-COREXXX00XXX0001', false, unread), false);
});
