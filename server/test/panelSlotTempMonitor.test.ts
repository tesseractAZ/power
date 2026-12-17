/**
 * v1.217.0 — the panel-slot battery temperature alarm (panelSlotTemp.ts) through the REAL store and the REAL alert monitor,
 * with Home Assistant mocked at the HTTP layer and the push channel replaced by a recorder of what was sent.
 *
 * What is pinned here: the pushes of a raise, of each change of level (the id carries the level, so a change is a new
 * alert and a "Replaced:" notice for the one it replaces), of the end; the quiet hours as the Cores' own cell temperature
 * alarms have them (no push in the quiet hours unless criticals are set to break through); a restart that neither drops a
 * standing alarm nor pushes it again; an id that vanishes with no transition on record is frozen, never resolved; the
 * boot orphan sweep resolves a pushed id only on a transition on file, with its notice.
 *
 * Bodies are the pool-out fixture builder's (synthetic; placeholder serials; a moving circuit vector per `seq`).
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

/* ── environment: set BEFORE any src module is loaded ── */
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-slot-temp-mon-'));
process.env.DB_PATH = resolve(ROOT, 'ecoflow.db');
process.env.ALERT_EVAL_MS = '100';
process.env.ALERT_FEED_BUDGET_MS = '300';
process.env.ALERT_DEBOUNCE_MS = '0';
process.env.SITE_TIMEZONE = 'America/Phoenix';
process.env.SUPERVISOR_TOKEN = 'test-token';
process.env.NOTIFY_DIGEST_HOUR = '7';
delete process.env.NOTIFY_CHANNEL;
delete process.env.NOTIFY_RESOLVED;
delete process.env.CRITICAL_BREAKS_QUIET_HOURS;
delete process.env.GRID_PRESENCE_ENTITY;
delete process.env.GRID_AVAILABLE;
delete process.env.NOTIFY_MIN_SEVERITY;
process.env.ALERT_ONSET_PATH = join(ROOT, 'alert-onset.json');
process.env.IDLE_POOL_STATE_PATH = join(ROOT, 'idle-pool.json');
process.env.VDIFF_KNEE_STATE_PATH = join(ROOT, 'knee.json');
process.env.DEFECTIVE_PACK_LATCH_PATH = join(ROOT, 'latch.json');
process.env.HOST_PRESSURE_STATE_PATH = join(ROOT, 'host-pressure.json');
process.env.SHADOW_WITNESS_PATH = join(ROOT, 'shadow-witness.json');

/* ── clock: real time flows from whatever instant `setNow` last named ── */
const realNow = Date.now.bind(Date);
let offset = 0;
Date.now = () => realNow() + offset;
const setNow = (ms: number): void => { offset = ms - realNow(); };

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const { startAlertMonitor } = await import('../src/alertMonitor.js');
const { SnapshotStore } = await import('../src/snapshot.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');
const S = await import('../src/panelSlotTemp.js');
const fx = await import('./fixtures/poolOutFixtures.js');
const { PANEL_SN, CORE_SNS, MIN, synthBody } = fx;

const LISTED = [
  { sn: PANEL_SN, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: 1 },
  ...CORE_SNS.map((sn, i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online: 0 })),
] as any[];
const CORE1 = CORE_SNS[0];
const idOf = (lvl: string) => `temp-slot-${CORE1}-${lvl}`;
/** 13:00 and 23:00 at the site, 2026-07-15 (America/Phoenix, UTC−7). */
const DAY = Date.UTC(2026, 6, 15, 20, 0, 0);
const NIGHT = Date.UTC(2026, 6, 16, 6, 0, 0);

/* ── Home Assistant, mocked at the HTTP layer: nothing here may reach a real host ── */
const agent = new MockAgent();
agent.disableNetConnect();
const prevDispatcher = getGlobalDispatcher();
setGlobalDispatcher(agent);
const ha = agent.get('http://supervisor');
ha.intercept({ path: '/core/api/states', method: 'GET' }).reply(200, '[]').persist();
ha.intercept({ path: (p: string) => p.startsWith('/core/api/'), method: () => true }).reply(200, '{}').persist();

/* ── rigs ── */
type Store = InstanceType<typeof SnapshotStore>;
interface Push { title: string; body: string; severity: string }
const stops: Array<() => void> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(pred: () => boolean, what: string, logs: string[] = [], ms = 10_000): Promise<void> {
  const start = realNow();
  while (!pred()) {
    if (realNow() - start > ms) throw new Error(`timed out waiting for ${what}\n${logs.filter((l) => /slot|notify|orphan|alerts:/.test(l)).slice(-40).join('\n')}`);
    await sleep(5);
  }
}
let seq = 0;
let bodySeq = 0;
function storeWith(name: string) {
  const n = ++seq;
  process.env.HOUSE_PANEL_PATH = join(ROOT, `${name}-${n}-house-panel.json`);
  writeFileSync(process.env.HOUSE_PANEL_PATH, JSON.stringify({ sn: PANEL_SN, rosters: {} }));
  process.env.POOL_UNKNOWN_PATH = join(ROOT, `${name}-${n}-pool-unknown.json`);
  process.env.GRID_READING_PATH = join(ROOT, `${name}-${n}-grid-reading.json`);
  let store: Store;
  try {
    store = new SnapshotStore({ poolOutPath: join(ROOT, `${name}-${n}-pool-out.json`), poolEventsDir: join(ROOT, `${name}-${n}-events`) });
  } finally {
    delete process.env.HOUSE_PANEL_PATH; delete process.env.POOL_UNKNOWN_PATH; delete process.env.GRID_READING_PATH;
  }
  let dataMs = Date.now();
  store.setClock(() => dataMs);
  return {
    store,
    /** One poll a minute after the last: the device list, then a NEW panel body with slot 1 at `temp`. */
    feed: (temp: number, opts: { same?: Record<string, unknown> } = {}) => {
      dataMs += MIN;
      setNow(dataMs);
      store.setDeviceList(LISTED);
      const b = opts.same ?? synthBody({ seq: ++bodySeq, slots: [{ temp }, { temp: 25 }, { temp: 25 }] });
      store.setDeviceQuota(PANEL_SN, b);
      return b;
    },
    at: (ms: number) => { dataMs = ms; setNow(ms); },
    now: () => dataMs,
  };
}
const SLOT_FILE = join(ROOT, 'panel-slot-temp.json');
const rigNames = new Set<string>();
function alertRig(store: Store, opts: { name: string; quietHours?: string; criticalBreaks?: boolean }) {
  process.env.NOTIFY_STATE_PATH = join(ROOT, `${opts.name}-notify-state.json`);
  process.env.DIGEST_STATE_PATH = join(ROOT, `${opts.name}-digest.json`);
  process.env.CLEARED_LOG_PATH = join(ROOT, `${opts.name}-cleared.json`);
  // The state file sits beside the DB with no override (DB_PATH is ROOT/ecoflow.db): a scenario's first start begins with
  // none; a later start under the same name is a restart and reads what the last one wrote.
  if (!rigNames.has(opts.name)) { rigNames.add(opts.name); if (existsSync(SLOT_FILE)) unlinkSync(SLOT_FILE); }
  process.env.NOTIFY_QUIET_HOURS = opts.quietHours ?? '22-06';
  if (opts.criticalBreaks) process.env.CRITICAL_BREAKS_QUIET_HOURS = 'true';
  else delete process.env.CRITICAL_BREAKS_QUIET_HOURS;
  const logs: string[] = [];
  const pushes: Push[] = [];
  const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m) => logs.push(m), (m) => logs.push(m), {
    analytics: { report: async (n: string) => (n === 'forecast' ? null : []) } as any,
    stormPrep: async () => [],
    captureLrFeatures: (async () => null) as any,
    send: async (_cfg: unknown, msg: Push) => { pushes.push({ title: msg.title, body: msg.body, severity: msg.severity }); },
  });
  stops.push(() => mon.stop());
  const passes = () => mon.stats().evalPasses;
  return {
    mon, logs, pushes,
    /** Every push about this alarm. */
    slotPushes: () => pushes.filter((p) => /panel slot reading|own cells again/.test(p.title)),
    morePasses: async (k: number) => { const from = passes(); await until(() => passes() >= from + k, `${k} more passes`, logs); },
  };
}
const slotAlerts = (store: Store) => (store.get().alerts ?? []).filter((a) => S.isPanelSlotTempId(a.id));

beforeEach(() => {
  for (const s of stops.splice(0)) s();
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
});
after(async () => {
  for (const s of stops.splice(0)) s();
  setGlobalDispatcher(prevDispatcher);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
});

const WARN_TITLE = 'Power · [High] Battery running hot (panel slot reading) — Core 1';
const CRIT_TITLE = 'Power · [Critical] Battery overheating (panel slot reading) — Core 1';

test('★★★ by day: warning pushed on the second counted reading, critical with a "Replaced:" for the warning, a "Replaced:" and a new warning on the way down, "Resolved:" at the end', async () => {
  const s = storeWith('day');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'day' });
  s.feed(38);
  await r.morePasses(3);
  assert.deepEqual(slotAlerts(s.store), [], 'the first body: baseline');
  s.feed(38);
  await r.morePasses(3);
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('info')]);
  assert.deepEqual(r.slotPushes(), [], 'info is not pushed (the notify minimum is warning)');
  s.feed(38);
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  const warn = slotAlerts(s.store)[0];
  assert.equal(warn.id, idOf('warning'));
  assert.equal(warn.pushInQuietHours, undefined, 'the quiet hours as the cell alarms have them');
  assert.deepEqual(r.slotPushes()[0], { title: WARN_TITLE, body: warn.detail, severity: 'warning' });
  assert.match(warn.detail, /^Smart Home Panel 2's last counted reading for slot 1 \(Core 1\), at 13:03, was 100°F \(38 °C\), at or above the 99°F warning line\. That is the one battery temperature the panel reports for that slot, not Core 1's hottest cell\. EcoFlow lists Core 1 offline, so its own cell temperatures are not evaluated\.$/);

  s.feed(48);
  await r.morePasses(3);
  assert.equal(r.slotPushes().length, 1, 'one reading at the critical line: nothing new');
  s.feed(48);
  await until(() => r.slotPushes().length === 3, 'the critical push and the warning\'s notice', r.logs);
  const pushes3 = r.slotPushes().slice(1, 3);
  const critPush = pushes3.find((p) => p.severity === 'critical')!;
  const replacedPush = pushes3.find((p) => p.severity === 'resolved')!;
  assert.equal(critPush.title, CRIT_TITLE);
  assert.equal(replacedPush.title, 'Power · Replaced: Battery temperature alarm raised to critical (panel slot reading) — Core 1');
  assert.match(replacedPush.body, /^At 13:05 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 118°F \(48 °C\): 2 counted readings in a row had reached the 117°F critical line, so this warning alarm was replaced by the critical one\./);
  assert.ok(!replacedPush.body.includes('(condition cleared)'), 'not a clear');

  s.feed(40);
  await until(() => r.slotPushes().length === 5, 'the critical\'s notice and the warning again', r.logs);
  const pushes5 = r.slotPushes().slice(3, 5);
  assert.deepEqual(pushes5.map((p) => p.title).sort(), [
    'Power · Replaced: Battery temperature alarm lowered to warning (panel slot reading) — Core 1',
    WARN_TITLE,
  ].sort());
  s.feed(25);
  await until(() => r.slotPushes().length === 6, 'the end', r.logs);
  const end = r.slotPushes()[5];
  assert.equal(end.title, 'Power · Resolved: Battery temperature under the line (panel slot reading) — Core 1');
  assert.match(end.body, /^At 13:07 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 77°F \(25 °C\), under the 90°F info line, so the alarm on the panel's reading ended; it had reached 118°F \(48 °C\) at 13:04\./);
  assert.deepEqual(slotAlerts(s.store), []);
  await r.morePasses(3);
  assert.equal(r.slotPushes().length, 6, 'nothing more');
  assert.ok(existsSync(SLOT_FILE), 'the state file is written beside the DB');
});

test('★★★ in the quiet hours: a warning and a critical are held for the digest by default; with criticals set to break through, the critical is pushed', async () => {
  const s = storeWith('night');
  s.at(NIGHT);
  const r = alertRig(s.store, { name: 'night' });
  for (const t of [38, 38, 38, 48, 48]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('critical')], 'control: critical stands');
  assert.deepEqual(r.slotPushes(), [], 'nothing pushed in the quiet hours');
  // The morning digest: the critical still stands; the warning it replaced is listed as replaced, never "self-resolved".
  s.at(Date.UTC(2026, 6, 16, 14, 0, 0)); // 07:00 at the site
  s.feed(48);
  await until(() => r.pushes.some((p) => p.title.startsWith('Power · Morning digest')), 'the morning digest', r.logs);
  const digest = r.pushes.find((p) => p.title.startsWith('Power · Morning digest'))!;
  assert.equal(digest.title, 'Power · Morning digest (1 alert + 1 changed or ended overnight)');
  assert.ok(digest.body.includes('Fired overnight and then replaced or ended (informational):\n\n• [High] Battery running hot (panel slot reading) (Core 1) — fired 23:03, then at 23:05 Replaced: Battery temperature alarm raised to critical (panel slot reading) (2m)'), digest.body);
  assert.ok(!digest.body.includes('self-resolved'), digest.body);
  for (const stop of stops.splice(0)) stop();

  const s2 = storeWith('night-crit');
  s2.at(NIGHT);
  const r2 = alertRig(s2.store, { name: 'night-crit', criticalBreaks: true });
  for (const t of [38, 38, 38]) { s2.feed(t); await r2.morePasses(3); }
  assert.deepEqual(r2.slotPushes(), [], 'the warning is held');
  s2.feed(48); await r2.morePasses(3);
  s2.feed(48);
  await until(() => r2.slotPushes().length === 1, 'the critical push through the quiet hours', r2.logs);
  assert.equal(r2.slotPushes()[0].title, CRIT_TITLE);
  assert.equal(r2.slotPushes()[0].severity, 'critical');

  // Lowered to warning: the critical's "Replaced:" waits for the end of the quiet hours. Raised to critical again before
  // then: the same id stands again, and it is a NEW alarm (the transition on record is after the push), so it is pushed.
  s2.feed(40);
  await r2.morePasses(3);
  assert.deepEqual(slotAlerts(s2.store).map((a) => a.id), [idOf('warning')]);
  assert.equal(r2.slotPushes().length, 1, 'the notice waits for the end of the quiet hours');
  s2.feed(48); await r2.morePasses(3);
  s2.feed(48);
  await until(() => r2.slotPushes().length === 2, 'the second critical push', r2.logs);
  assert.equal(r2.slotPushes()[1].title, CRIT_TITLE);
  assert.ok(r2.logs.some((l) => l.includes('notify: "Battery overheating (panel slot reading)" is a new alarm — the one on record ended at')), r2.logs.filter((l) => /notify/.test(l)).join('\n'));
});

test('★★★ a restart neither drops the standing warning nor pushes it again; it holds on the baseline body and resolves on a counted reading under the line', async () => {
  const s = storeWith('restart');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'restart' });
  for (const t of [38, 38]) { s.feed(t); await r.morePasses(3); }
  const last = s.feed(38);
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  await r.morePasses(3);
  for (const stop of stops.splice(0)) stop();
  const onDisk = JSON.parse(readFileSync(SLOT_FILE, 'utf8'));
  assert.deepEqual(onDisk.episodes.map((e: any) => [e.coreSn, e.level]), [[CORE1, 'warning']], 'on file before the restart');

  const s2 = storeWith('restart-2');
  s2.at(s.now() + 2 * MIN);
  const r2 = alertRig(s2.store, { name: 'restart' });
  s2.feed(25, { same: last });
  await r2.morePasses(5);
  assert.deepEqual(slotAlerts(s2.store).map((a) => a.id), [idOf('warning')], 'held at warning');
  assert.ok(slotAlerts(s2.store)[0].detail.includes('with new content has been read since the add-on started'), slotAlerts(s2.store)[0].detail);
  assert.deepEqual(r2.slotPushes(), [], 'not pushed again');
  assert.ok(r2.logs.some((l) => /panel-slot-temp: 1 episode\(s\) carried across the restart \(Core 1 warning since 13:03\)/.test(l)), r2.logs.filter((l) => /slot/.test(l)).join('\n'));
  s2.feed(25);
  await until(() => r2.slotPushes().length === 1, 'the end', r2.logs);
  assert.equal(r2.slotPushes()[0].title, 'Power · Resolved: Battery temperature under the line (panel slot reading) — Core 1');
});

test('★★★ an id that vanishes with no transition on record (its producer\'s state lost) is frozen, never resolved', async () => {
  const s = storeWith('vanish');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'vanish' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  S._resetPanelSlotTempForTest(); // the holder loses its state (as a lost file would at a restart)
  s.feed(25);
  await r.morePasses(3);
  s.feed(25);
  await r.morePasses(5);
  assert.deepEqual(slotAlerts(s.store), [], 'control: the id is gone from the set');
  assert.equal(r.slotPushes().length, 1, 'no "Resolved:" for it');
});

test('★★★ boot orphan: a pushed warning whose end was recorded while its resolve was owed is resolved at boot with the end\'s own notice; one with no end on file is held', async () => {
  // Process 1: the warning is pushed by day.
  const s = storeWith('orphan');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'orphan' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  for (const stop of stops.splice(0)) stop();
  // Its end is recorded and written, and the process stops before the monitor resolves it.
  const { computeAlerts } = await import('../src/alerts.js');
  s.feed(25);
  computeAlerts(s.store.get().devices);
  S.persistPanelSlotTemp(SLOT_FILE, Date.now());
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'cleared', 'control: the end is on record');

  // Process 2, eleven minutes on (the sweep waits for a warm engine): the notice is sent.
  const s2 = storeWith('orphan-2');
  s2.at(s.now() + MIN);
  const r2 = alertRig(s2.store, { name: 'orphan' });
  s2.feed(25);
  await r2.morePasses(3);
  assert.deepEqual(r2.slotPushes(), [], 'not before the engine is warm');
  s2.at(s2.now() + 11 * MIN);
  s2.feed(25);
  await until(() => r2.slotPushes().length === 1, 'the orphan notice', r2.logs);
  assert.equal(r2.slotPushes()[0].title, 'Power · Resolved: Battery temperature under the line (panel slot reading)');
  assert.match(r2.slotPushes()[0].body, /^At 13:04 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 77°F \(25 °C\), under the 90°F info line/);
  assert.ok(r2.logs.some((l) => l.includes('notify: retired orphaned') && l.includes('Resolved: Battery temperature under the line (panel slot reading) (recorded across a restart)')), r2.logs.filter((l) => /orphan/.test(l)).join('\n'));

  // The same, with no end on file: held, not resolved.
  for (const stop of stops.splice(0)) stop();
  const s3 = storeWith('orphan-3');
  s3.at(DAY);
  const r3 = alertRig(s3.store, { name: 'orphan-held' });
  for (const t of [38, 38, 38]) { s3.feed(t); await r3.morePasses(3); }
  await until(() => r3.slotPushes().length === 1, 'the warning push', r3.logs);
  for (const stop of stops.splice(0)) stop();
  unlinkSync(SLOT_FILE); // the state is lost
  const s4 = storeWith('orphan-4');
  s4.at(s3.now() + MIN);
  const r4 = alertRig(s4.store, { name: 'orphan-held' });
  s4.feed(25);
  await r4.morePasses(2);
  s4.at(s4.now() + 11 * MIN);
  s4.feed(25);
  await until(() => r4.logs.some((l) => l.includes('notify: orphan resolve HELD')), 'the hold', r4.logs);
  assert.ok(r4.logs.some((l) => l.includes('the panel-slot temperature alarm holds no end or change of level of this alarm on file since its push')), r4.logs.filter((l) => /orphan/.test(l)).join('\n'));
  await r4.morePasses(3);
  assert.deepEqual(r4.slotPushes(), [], 'no "Resolved:" on no evidence');
});
