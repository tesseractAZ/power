/**
 * THE RESERVE-ALARM-BLIND ALARM AND A REPLAYED PANEL BODY, ACROSS A RESTART. Through the REAL alert monitor on a REAL
 * SnapshotStore, on a clock the test sets; a "restart" is a new store and a new monitor that start from the files the ones
 * before them left (notify-state.json, shadow-witness.json, pool-unknown.json, house-panel.json), as the add-on does.
 *
 * v1.220.2 keeps a standing "Reserve alarm blind" through a body the cloud REPLAYS (the panel's body of before the outage,
 * served again while the panel is dark): such a body is not a reading of the pool. The memory of the bodies already seen
 * lived in the process only, so the FIRST body after a restart was new content whatever it held, and a replayed one ended
 * the alarm with "Resolved". Two paths, both here:
 *   (A) the panel is dark at the restart, the alarm stands again in the new process, and then the replayed body arrives:
 *       the alarm left the set and "Resolved: Reserve alarm blind" was pushed by the falling edge;
 *   (B) the panel answers the new process with the replayed body before the alarm stands in it (at the first poll, or by the
 *       boot sweep ten minutes in): the alarm is not computed, and the sweep pushed "Resolved: Reserve alarm blind
 *       (condition cleared while the add-on was restarting)".
 * The fix: the store's body memory starts from the witness the process before it saved (shadow-witness.json), and the boot
 * sweep holds a delivered "Reserve alarm blind" while its panel has answered only with a body it had sent before.
 *
 * The opposite error is tested as well: a first body with NEW content after a restart is new at once (the alarm ends as
 * before, the sweep resolves as before), the recorder's gate is as before for a healthy restart and for a replay, and a
 * witness file that is missing, corrupt, in another shape or days old never makes a new body look like a replay.
 * Every monitor case runs with the Cores dark and with a Core reporting. Serials are made-up shapes.
 */
import { test, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';


/* ── environment: BEFORE any src module is loaded ── */
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-blind-replay-restart-'));
Object.assign(process.env, {
  DB_PATH: join(ROOT, 'ecoflow.db'), ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '300', ALERT_DEBOUNCE_MS: '0', NOTIFY_QUIET_HOURS: '',
  SUPERVISOR_TOKEN: 'test-token', HA_STATE_CACHE_TTL_MS: '0',
  ALERT_ONSET_PATH: join(ROOT, 'alert-onset.json'), IDLE_POOL_STATE_PATH: join(ROOT, 'idle-pool.json'),
  VDIFF_KNEE_STATE_PATH: join(ROOT, 'knee.json'), DEFECTIVE_PACK_LATCH_PATH: join(ROOT, 'latch.json'),
});
for (const k of ['NOTIFY_CHANNEL', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'GRID_PRESENCE_ENTITY', 'HOST_POWER_ENTITY']) delete process.env[k];

const { makeRecorderStub } = await import('./helpers/recorderStub.js');
const monitorMod = await import('../src/alertMonitor.js');
const { startAlertMonitor, orphanedNotifiedIds } = monitorMod;
const { SnapshotStore } = await import('../src/snapshot.js');
const { shp2ContentWitness, advanceBodySeen } = await import('../src/shp2Shadow.js');
const { projectionRecordable, latchedBodyNew, heldSinceMs } = await import('../src/heldSamples.js');
const { notePollOk } = await import('../src/telemetryBlind.js');
const { resetAlertOnsetCacheForTests } = await import('../src/alertOnset.js');

const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const PANEL = 'PANEXXX00XXX0001';
const CORE = 'COREXXX00XXX0001';
const POOL = { 'backupIncreInfo.backupBatPer': 80, 'backupIncreInfo.backupFullCap': 61_440, 'backupIncreInfo.backupDischargeRmainBatCap': 49_152 };
/** A panel body with the pool and the twelve per-circuit watts: the content witness (shp2Shadow.ts) tells a body that
 *  repeats another from new content. Each test takes its own seeds. */
const witnessed = (seed: number) => ({ ...POOL, 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => 100 + seed * 7 + i * 13) });
/** The same pool with no circuit watts: a body that cannot be judged a replay (no witness). */
const UNWITNESSED = { ...POOL };
let wattSeed = 0;
const nextSeed = () => (wattSeed += 10);

type Cores = 'dark' | 'reporting';
const CORES: Cores[] = ['dark', 'reporting'];
const listed = (panelOnline: 0 | 1, cores: Cores) => [
  { sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: panelOnline },
  { sn: CORE, deviceName: 'Core 1', productName: 'DELTA Pro Ultra', online: cores === 'reporting' ? 1 : 0 },
] as any[];

/* ── clock ── */
const realNow = Date.now.bind(Date);
/** The clock is SET, it does not run on: evaluations follow one another within milliseconds of real time, and a wait tested at its exact bound was
 *  otherwise decided by how busy the machine is. */
const T0 = realNow();
let offset = 0;
Date.now = () => T0 + offset;

/* ── Home Assistant: nothing configured; every request is answered ── */
const agent = new MockAgent();
agent.disableNetConnect();
const prevDispatcher = getGlobalDispatcher();
setGlobalDispatcher(agent);
agent.get('http://supervisor').intercept({ path: (p: string) => p.startsWith('/'), method: () => true }).reply(200, '[]').persist();

/* ── rig ── */
type Store = InstanceType<typeof SnapshotStore>;
type PanelDev = { online?: boolean; lastTelemetryAtMs?: number; contentNewAtMs?: number; contentStaleSinceMs?: number | null; projection?: any };
const stops: Array<() => void> = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let siteSeq = 0;
/** One install: a folder that holds every state file, shared by the processes that run in it one after another. */
function newSite(): string {
  const dir = join(ROOT, `site-${++siteSeq}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'house-panel.json'), JSON.stringify({ sn: PANEL, rosters: {} }));
  return dir;
}
const witnessPath = (dir: string) => join(dir, 'shadow-witness.json');
const witnessOnFile = (dir: string): string | undefined => (JSON.parse(readFileSync(witnessPath(dir), 'utf8')) as Record<string, { witness?: string }>)[PANEL]?.witness;
const notifyFile = (dir: string) => JSON.parse(readFileSync(join(dir, 'notify-state.json'), 'utf8')) as Record<string, { sent?: boolean; sourceSn?: string; title?: string; sev?: string }>;

/** One process of the add-on in `dir`: a new store, and (after `start`) a new monitor, on the files found there. */
function boot(dir: string, cores: Cores = 'dark') {
  Object.assign(process.env, {
    HOUSE_PANEL_PATH: join(dir, 'house-panel.json'), POOL_UNKNOWN_PATH: join(dir, 'pool-unknown.json'), SHADOW_WITNESS_PATH: witnessPath(dir),
    GRID_READING_PATH: join(dir, 'grid-reading.json'), NOTIFY_STATE_PATH: join(dir, 'notify-state.json'), DIGEST_STATE_PATH: join(dir, 'digest-queue.json'),
    CLEARED_LOG_PATH: join(dir, 'cleared-alerts.json'),
  });
  const store: Store = new SnapshotStore({ poolOutPath: join(dir, 'pool-out.json'), poolEventsDir: join(dir, 'pool-events') });
  const logs: string[] = [];
  const pushes: string[] = [];
  const bodies: string[] = [];
  let mon: ReturnType<typeof startAlertMonitor> | null = null;
  let coreSoc = 60;
  /** One poll: the device list, then the quota of every device listed online. `panel` null: the panel is listed offline. */
  const poll = (panel: Record<string, unknown> | null) => {
    store.setDeviceList(listed(panel == null ? 0 : 1, cores));
    if (cores === 'reporting') store.setDeviceQuota(CORE, { 'hs_yj751_pd_appshow_addr.soc': (coreSoc = coreSoc >= 70 ? 60 : coreSoc + 1) });
    if (panel != null) store.setDeviceQuota(PANEL, panel);
  };
  const start = () => {
    store.markFirstPollSettled();
    mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m: string) => logs.push(m), (m: string) => logs.push(m), {
      analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as any,
      stormPrep: async () => [],
      captureLrFeatures: (async () => null) as any,
      send: async (_cfg: unknown, msg: { title: string; body: string }) => { pushes.push(msg.title.replace('Power · ', '')); bodies.push(msg.body); },
    });
    stops.push(() => mon!.stop());
  };
  /** `n` more full passes of the monitor (bounded). */
  const passes = async (n = 3) => {
    notePollOk(Date.now());
    const from = mon!.stats().evalPasses;
    const startAt = realNow();
    while (mon!.stats().evalPasses < from + n) {
      if (realNow() - startAt > 8000) throw new Error(`timed out waiting for ${n} passes\n${logs.slice(-20).join('\n')}`);
      await sleep(5);
    }
  };
  /** `n` minutes, one poll each. */
  const minute = async (panel: Record<string, unknown> | null, n = 1) => {
    for (let i = 0; i < n; i++) { offset += 1 * MIN; poll(panel); await passes(2); }
  };
  const set = (re: RegExp) => (store.get().alerts ?? []).filter((a: any) => re.test(a.id)).map((a: any) => `${a.id} ${a.severity}`);
  const blindFor = () => ((store.get().alerts ?? []) as any[]).find((a) => a.id === 'reserve-alarm-blind')?.facts?.find((f: any) => f.label === 'Blind for')?.value;
  return {
    store, poll, start, passes, minute, set, blindFor, logs, pushes, bodies,
    panel: () => store.get().devices[PANEL] as PanelDev,
    of: (re: RegExp) => pushes.filter((p) => re.test(p)),
    held: () => logs.filter((l) => l.includes('orphan resolve HELD') && l.includes('Reserve alarm blind')),
  };
}

beforeEach(() => {
  for (const s of stops.splice(0)) s();
  offset = 0;
  resetAlertOnsetCacheForTests();
  if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
});
after(async () => {
  for (const s of stops.splice(0)) s();
  setGlobalDispatcher(prevDispatcher);
  await agent.close();
  rmSync(ROOT, { recursive: true, force: true });
});

const BLIND = /^reserve-alarm-blind/;
const BLIND_PUSH = /Reserve alarm blind/;
const RESOLVED = /Resolved: Reserve alarm blind/;

/* ══ (1) THE STORE: what the first body after a restart is ═════════════════════════════════════════════ */

/** A process that reads one panel body (`seed`) and stops. Returns the folder and the witness of that body. */
function oneBodyThenStop(seed: number): { dir: string; witness: string } {
  const dir = newSite();
  const p1 = boot(dir);
  p1.poll(witnessed(seed));
  const d = p1.panel();
  assert.equal(d.contentNewAtMs, d.lastTelemetryAtMs, 'premise: the first body a cold install reads is new content');
  const witness = shp2ContentWitness(d.projection);
  assert.equal(typeof witness, 'string', 'premise: the body carries a witness');
  assert.equal(witnessOnFile(dir), witness, 'premise: and the store saved it (shadow-witness.json): the witness string of the last body, per panel, no time');
  return { dir, witness: witness as string };
}

test('★★★ (store) after a restart the first body the cloud returns is the body of before it (its witness is on file): it is NOT new content, contentNewAtMs is not stamped; the next body with other circuit watts is new at once', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 62 * MIN;
  const p2 = boot(dir); // the restart
  p2.poll(witnessed(seed)); // byte-identical to the last body the process before it read
  const d = p2.panel();
  assert.equal(d.projection.backupBatPercent, 80, 'premise: the replayed percent reads as a value');
  assert.equal(typeof d.lastTelemetryAtMs, 'number', 'premise: a body landed');
  assert.equal(d.contentStaleSinceMs ?? null, null, 'premise: one replay does not set the replay latch');
  assert.equal(d.contentNewAtMs, undefined, '★ no new content has landed in this process: the body repeats the one on file');
  offset += 1 * MIN;
  p2.poll(witnessed(seed)); // and again
  assert.equal(p2.panel().contentNewAtMs, undefined, '★ still none');
  offset += 1 * MIN;
  p2.poll(witnessed(seed + 1)); // other circuit watts
  assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'a body that differs is new content, stamped with its arrival');
  assert.equal(witnessOnFile(dir), shp2ContentWitness(p2.panel().projection), 'and the file follows it');
});

test('(store) control: a healthy restart: the first body after it differs from the one on file, and is new content AT ONCE (no poll is lost to the seed)', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 1 * MIN;
  const p2 = boot(dir);
  p2.poll(witnessed(seed + 1));
  const d = p2.panel();
  assert.equal(typeof d.contentNewAtMs, 'number');
  assert.equal(d.contentNewAtMs, d.lastTelemetryAtMs, 'new at the first body');
});

test('★★ (store) the seed is taken whichever device\'s reading opens the witness file: with a Core reporting (its quota is folded first) the replayed panel body is still not new, and a new one still is', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 5 * MIN;
  const p2 = boot(dir, 'reporting');
  p2.poll(witnessed(seed));
  assert.equal((p2.store.get().devices[CORE].projection as any)?.kind, 'dpu', 'premise: the Core is projected');
  assert.equal(p2.panel().contentNewAtMs, undefined, '★ replayed: not new');
  offset += 1 * MIN;
  p2.poll(witnessed(seed + 1));
  assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'new: stamped');
});

test('(store) control: a witness file that is missing, corrupt, in another shape, of another panel or of another body never makes the first body look like a replay: it is new content at once, as before', () => {
  const cases: Array<[string, (dir: string, witness: string) => void]> = [
    ['missing', (dir) => unlinkSync(witnessPath(dir))],
    ['corrupt', (dir) => writeFileSync(witnessPath(dir), '{"PANEXXX00XXX0001":{"witn')],
    ['empty object', (dir) => writeFileSync(witnessPath(dir), '{}')],
    ['a bare string for the panel (not this version\'s shape)', (dir, w) => writeFileSync(witnessPath(dir), JSON.stringify({ [PANEL]: w }))],
    ['a number for the witness', (dir) => writeFileSync(witnessPath(dir), JSON.stringify({ [PANEL]: { witness: 12345 } }))],
    ['an empty witness', (dir) => writeFileSync(witnessPath(dir), JSON.stringify({ [PANEL]: { witness: '' } }))],
    ['an array', (dir, w) => writeFileSync(witnessPath(dir), JSON.stringify([{ witness: w }]))],
    ['the witness under another panel\'s serial', (dir, w) => writeFileSync(witnessPath(dir), JSON.stringify({ PANEXXX00XXX0002: { witness: w } }))],
    ['a witness built another way (an older build\'s string)', (dir, w) => writeFileSync(witnessPath(dir), JSON.stringify({ [PANEL]: { witness: w.split('|')[0] } }))],
  ];
  for (const [name, spoil] of cases) {
    const seed = nextSeed();
    const { dir, witness } = oneBodyThenStop(seed);
    spoil(dir, witness);
    offset += 1 * MIN;
    const p2 = boot(dir);
    p2.poll(witnessed(seed)); // the same body as before the restart
    const d = p2.panel();
    assert.equal(d.contentNewAtMs, d.lastTelemetryAtMs, `${name}: nothing usable on file, so the first body is new content (the behaviour before the seed)`);
    assert.equal(typeof d.contentNewAtMs, 'number', name);
  }
});

test('★ (store) a witness file DAYS old: a first body that differs from it is new at once; one that is the very same body is still the cloud replaying it (twelve circuit watts, grid watts and pool figures do not come back identical)', () => {
  const seed = nextSeed();
  const a = oneBodyThenStop(seed);
  offset += 3 * DAY;
  const p2 = boot(a.dir);
  p2.poll(witnessed(seed + 1));
  assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'a new body after three days is new at once');

  const seedB = nextSeed();
  const b = oneBodyThenStop(seedB);
  offset += 3 * DAY;
  const p3 = boot(b.dir);
  p3.poll(witnessed(seedB));
  assert.equal(p3.panel().contentNewAtMs, undefined, 'the same body after three days is a replay: the file has no date, and needs none');
});

test('(store) control: a first body with NO witness (no circuit watts) cannot be judged a replay and is never new content, with or without a witness on file, as before; the first witnessed body after it is judged against the file', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 1 * MIN;
  const p2 = boot(dir);
  p2.poll(UNWITNESSED);
  assert.equal(shp2ContentWitness(p2.panel().projection), null, 'premise: no witness');
  assert.equal(p2.panel().contentNewAtMs, undefined, 'an unmeasurable body is not new content (advanceBodySeen)');
  offset += 1 * MIN;
  p2.poll(witnessed(seed + 1));
  assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'a witnessed body that differs from the file: new');
});

test('(unit) advanceBodySeen from a seeded memory (the witness on file as the body before): the same witness is not new, another is, unlatched and with no latch set carried', () => {
  const seeded = { last: 'W', sinceLatch: null };
  assert.deepEqual(advanceBodySeen(seeded, 'W', false), { seen: { last: 'W', sinceLatch: null }, isNew: false });
  assert.deepEqual(advanceBodySeen(seeded, 'V', false), { seen: { last: 'V', sinceLatch: null }, isNew: true });
  assert.equal(advanceBodySeen(undefined, 'W', false).isNew, true, 'control: with no memory the first body is new (no file)');
});

/* ══ (2) THE RECORDER'S GATE (heldSamples.ts) reads the same clock ═════════════════════════════════════ */

test('(recorder gate) control: a healthy restart: the first body is a reading the recorder writes, and so is every new body after it; no latch, nothing held', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 1 * MIN;
  const p2 = boot(dir);
  for (let i = 1; i <= 6; i++) {
    p2.poll(witnessed(seed + i));
    const d = p2.panel();
    assert.equal(projectionRecordable(d, Date.now()), true, `body ${i} is written`);
    assert.equal(d.contentStaleSinceMs ?? null, null, `body ${i}: no latch`);
    assert.equal(d.contentNewAtMs, d.lastTelemetryAtMs, `body ${i} is new content`);
    offset += 1 * MIN;
  }
});

test('(recorder gate) control: a replay after a restart is gated as before: written while the latch is clear (the gate reads the content clock only under the latch), held once the latch sets, and the first NEW body under the latch is written at once', () => {
  const seed = nextSeed();
  const { dir } = oneBodyThenStop(seed);
  offset += 1 * MIN;
  const p2 = boot(dir);
  p2.poll(witnessed(seed)); // the replay, first body of the process
  assert.equal(p2.panel().contentStaleSinceMs ?? null, null, 'premise: no latch on the first body');
  assert.equal(projectionRecordable(p2.panel(), Date.now()), true, 'written, as before: an arrival with the latch clear');
  for (let i = 0; i < 3; i++) { offset += 1 * MIN; p2.poll(witnessed(seed)); assert.equal(projectionRecordable(p2.panel(), Date.now()), true, 'still no latch: written'); }
  offset += 1 * MIN;
  p2.poll(witnessed(seed)); // with the witness on file: five in a row over four minutes
  const latched = p2.panel();
  assert.equal(typeof latched.contentStaleSinceMs, 'number', 'premise: the replay latch set, armed from the witness on file as before');
  assert.equal(projectionRecordable(latched, Date.now()), false, 'held: a replay under the latch is not a reading');
  assert.equal(latchedBodyNew(latched), false);
  assert.equal(heldSinceMs(latched), latched.contentStaleSinceMs, 'held since the latch\'s own start');
  offset += 1 * MIN;
  p2.poll(witnessed(seed + 1)); // the first body that differs
  const fresh = p2.panel();
  assert.equal(typeof fresh.contentStaleSinceMs, 'number', 'premise: the latch holds through one new body');
  assert.equal(fresh.contentNewAtMs, fresh.lastTelemetryAtMs, 'new content, stamped with its arrival');
  assert.equal(latchedBodyNew(fresh), true);
  assert.equal(projectionRecordable(fresh, Date.now()), true, 'and written at once: the recorder is not held back');
});

/* ══ (3) THE MONITOR ═══════════════════════════════════════════════════════════════════════════════════ */

/** Process 1: the panel offline for 61 minutes with its last body (`seed`) frozen: "Reserve alarm blind" stands critical and
 *  was pushed. Then the add-on stops. */
async function blindThenStop(seed: number, cores: Cores): Promise<string> {
  const dir = newSite();
  const p1 = boot(dir, cores);
  p1.poll(witnessed(seed));
  p1.start();
  await p1.passes();
  p1.store.setDeviceOnline(PANEL, false); // MQTT /status: offline
  await p1.passes();
  offset += 61 * MIN;
  p1.poll(null);
  await p1.passes(4);
  assert.deepEqual(p1.set(BLIND), ['reserve-alarm-blind critical'], 'premise: blind for 61 min off-grid');
  assert.deepEqual(p1.of(BLIND_PUSH), ['[Critical] Reserve alarm blind — off-grid — Smart Home Panel 2'], 'premise: pushed once');
  const rec = notifyFile(dir)['reserve-alarm-blind'];
  assert.equal(rec?.sent, true, 'premise: the push is on file as delivered');
  assert.equal(rec?.sourceSn, PANEL, 'premise: with its panel');
  assert.equal(witnessOnFile(dir), shp2ContentWitness(p1.panel().projection), 'premise: the witness of the panel\'s last body is on file');
  for (const s of stops.splice(0)) s(); // the add-on stops
  offset += 1 * MIN;
  return dir;
}

/** (A) The restart finds the panel dark. 61 minutes on, the alarm stands critical again in the new process, on its record
 *  (no second push). */
async function restartedDark(seed: number, cores: Cores) {
  const dir = await blindThenStop(seed, cores);
  const p2 = boot(dir, cores);
  p2.poll(null);
  p2.start();
  await p2.passes();
  offset += 61 * MIN;
  p2.poll(null);
  await p2.passes(4);
  assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind critical'], 'premise: dark since the restart, the alarm stands again');
  assert.equal(p2.blindFor(), '61 min', 'premise: counted from the first listing of the new process');
  assert.deepEqual(p2.of(BLIND_PUSH), [], 'premise: on its record of before the restart: no second push');
  assert.equal(p2.panel().projection, undefined, 'premise: no body of the panel has landed in this process');
  return { dir, p2 };
}

for (const cores of CORES) {
  test(`★★★ (A, Cores ${cores}) after a restart, with the alarm standing again, the FIRST body the cloud returns is the replayed body of before the outage: "Reserve alarm blind" stays (no "Resolved"), critical, its onset kept when the panel is dark again; the first body with NEW content ends it with one "Resolved"`, async () => {
    const seed = nextSeed();
    const { p2 } = await restartedDark(seed, cores);

    await p2.minute(witnessed(seed)); // the panel listed online for one poll; the cloud serves the body of before the outage
    const d = p2.panel();
    assert.equal(d.projection.backupBatPercent, 80, 'premise: the replayed percent reads as a value');
    assert.equal(d.online, true, 'premise: the panel is listed online');
    assert.equal(typeof d.lastTelemetryAtMs, 'number', 'premise: a body landed');
    assert.deepEqual(p2.of(RESOLVED), [], '★ no "Resolved": the pool has not been read');
    assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind critical'], '★ the alarm stands through the replayed body');
    assert.equal(d.contentNewAtMs, undefined, '★ the body is not new content: the store knows it from the witness on file');
    assert.equal(p2.blindFor(), '62 min', '★ on the same clock');

    await p2.minute(null); // dark again
    assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind critical'], '★ still critical: the replay restarted no clock');
    assert.equal(p2.blindFor(), '63 min');
    await p2.minute(witnessed(seed), 2); // and replayed twice more
    assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind critical']);
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ nothing said: neither "Resolved" nor a second push');

    await p2.minute(witnessed(seed + 1)); // other circuit watts: a reading
    assert.deepEqual(p2.set(BLIND), [], 'read: the alarm ends');
    assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2'], 'and "Resolved" is sent, once');
    await p2.minute(witnessed(seed + 2));
    assert.equal(p2.of(RESOLVED).length, 1, 'once');
  });

  test(`(A, Cores ${cores}) control: after a restart, with the alarm standing again, the first body the cloud returns has NEW content: a reading, and the alarm ends at once with one "Resolved", as before`, async () => {
    const seed = nextSeed();
    const { p2 } = await restartedDark(seed, cores);
    await p2.minute(witnessed(seed + 1));
    assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'premise: new content at the first body');
    assert.deepEqual(p2.set(BLIND), [], 'the alarm ends on it');
    assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid — Smart Home Panel 2']);
    await p2.minute(witnessed(seed + 2));
    assert.equal(p2.of(RESOLVED).length, 1, 'once');
  });

  test(`★★★ (B, Cores ${cores}) the restart finds the panel ANSWERING with the replayed body of before the outage, poll after poll: the boot sweep does not send "Resolved: Reserve alarm blind (condition cleared while the add-on was restarting)"; it holds the record and logs why; the first new body does not end the hold while the replay latch is set, the second does, with one "Resolved"`, async () => {
    const seed = nextSeed();
    const dir = await blindThenStop(seed, cores);
    const p2 = boot(dir, cores);
    p2.poll(witnessed(seed)); // the first body after the restart: the one of before the outage
    p2.start();
    await p2.passes();
    assert.deepEqual(p2.set(BLIND), [], 'premise: the alarm is not computed in the new process (the panel answers, the percent reads 80)');
    await p2.minute(witnessed(seed), 12); // past the 10-minute warm-up: the sweep runs
    assert.ok(p2.logs.some((l) => l.includes('boot reconcile')), `premise: the sweep ran\n${p2.logs.slice(-8).join('\n')}`);
    assert.equal(typeof p2.panel().contentStaleSinceMs, 'number', 'premise: by then the replay latch is set');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ no "Resolved": the pool has not been read since the alarm was pushed');
    assert.deepEqual(p2.held(), [`notify: orphan resolve HELD — "Reserve alarm blind — off-grid" (${PANEL} answers with a reading the cloud is replaying: its replay latch is set; not a recovery)`], '★ held, and the log says why');
    assert.equal(notifyFile(dir)['reserve-alarm-blind']?.sent, true, '★ the record stays on file');
    assert.equal(p2.panel().contentNewAtMs, undefined, '★ no new content has landed in this process');

    await p2.minute(witnessed(seed + 1)); // the first body that differs
    assert.equal(typeof p2.panel().contentStaleSinceMs, 'number', 'premise: the latch holds through one new body');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ no "Resolved" while the panel\'s content is still judged a replay');
    await p2.minute(witnessed(seed + 2)); // the second: the latch releases
    assert.equal(p2.panel().contentStaleSinceMs ?? null, null, 'premise: the latch released');
    assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid'], 'read: resolved, once');
    assert.equal(notifyFile(dir)['reserve-alarm-blind'], undefined, 'and the record goes with it');
    await p2.minute(witnessed(seed + 3));
    assert.equal(p2.of(RESOLVED).length, 1, 'once');
  });

  test(`★★★ (B, Cores ${cores}) the restart finds the panel dark, and the replayed body arrives just as the boot sweep runs (listed online for two polls: no latch yet): no "Resolved"; the record is held; dark again, the alarm returns on its record with no second push; new content ends it with one "Resolved"`, async () => {
    const seed = nextSeed();
    const dir = await blindThenStop(seed, cores);
    const p2 = boot(dir, cores);
    p2.poll(null);
    p2.start();
    await p2.passes();
    await p2.minute(null, 9);
    await p2.minute(witnessed(seed), 2); // minutes 10 and 11: the panel listed online, the body of before the outage
    assert.ok(p2.logs.some((l) => l.includes('boot reconcile')), `premise: the sweep ran\n${p2.logs.slice(-8).join('\n')}`);
    assert.equal(p2.panel().contentStaleSinceMs ?? null, null, 'premise: two replays do not set the replay latch');
    assert.equal(p2.panel().online, true, 'premise: the panel is listed online, its last arrival seconds old');
    assert.deepEqual(p2.set(BLIND), [], 'premise: the alarm is not in the set of the new process yet');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ no "Resolved": the body is the one of before the outage');
    assert.equal(notifyFile(dir)['reserve-alarm-blind']?.sent, true, '★ the record stays on file');
    assert.deepEqual(p2.held(), [`notify: orphan resolve HELD — "Reserve alarm blind — off-grid" (${PANEL} has answered since the restart only with the reading it had sent before it; not a recovery)`], '★ held, and the log says why');
    assert.equal(p2.panel().contentNewAtMs, undefined, '★ no new content has landed in this process');

    await p2.minute(null, 16); // dark again: 15 minutes on, the alarm is back in the set
    assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind warning'], 'the alarm is in the set again');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ no second push: it is the alarm that was pushed before the restart');

    await p2.minute(witnessed(seed + 1)); // a reading
    assert.deepEqual(p2.set(BLIND), []);
    assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — Smart Home Panel 2'], 'read: resolved, once');
  });

  test(`(B, Cores ${cores}) control: the restart finds the panel answering with NEW content: the boot sweep resolves the alarm of before the restart as before, once`, async () => {
    const seed = nextSeed();
    const dir = await blindThenStop(seed, cores);
    const p2 = boot(dir, cores);
    p2.poll(witnessed(seed + 1));
    p2.start();
    await p2.passes();
    assert.equal(p2.panel().contentNewAtMs, p2.panel().lastTelemetryAtMs, 'premise: new content at the first body');
    for (let i = 2; i <= 13; i++) await p2.minute(witnessed(seed + i));
    assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid'], 'resolved by the sweep');
    assert.equal(p2.bodies[p2.pushes.indexOf('Resolved: Reserve alarm blind — off-grid')], 'Reserve alarm blind — off-grid\n\n(condition cleared while the add-on was restarting)');
    assert.deepEqual(p2.held(), [], 'never held');
    assert.equal(notifyFile(dir)['reserve-alarm-blind'], undefined);
  });
}

test('(B) control, a known limit: with NO witness on file (lost with the restart) the replayed body cannot be told from a reading; unlatched, the boot sweep resolves on it as before', async () => {
  const seed = nextSeed();
  const dir = await blindThenStop(seed, 'dark');
  unlinkSync(witnessPath(dir));
  const p2 = boot(dir);
  p2.poll(null);
  p2.start();
  await p2.passes();
  await p2.minute(null, 9);
  await p2.minute(witnessed(seed), 2);
  assert.equal(p2.panel().contentStaleSinceMs ?? null, null, 'premise: no latch');
  assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid'], 'as before: nothing on file says the body is old');
});

test('(B) control: the restart finds the panel answering with bodies that carry NO witness (no circuit watts): they cannot be judged a replay and are believed, so the boot sweep resolves as before', async () => {
  const seed = nextSeed();
  const dir = await blindThenStop(seed, 'dark');
  const p2 = boot(dir);
  p2.poll(UNWITNESSED);
  p2.start();
  await p2.passes();
  await p2.minute(UNWITNESSED, 12);
  assert.equal(shp2ContentWitness(p2.panel().projection), null, 'premise: no witness');
  assert.equal(p2.panel().contentNewAtMs, undefined, 'premise: and so no new content was ever stamped');
  assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid'], 'as before: the hold needs a body it can judge');
  assert.deepEqual(p2.held(), [], 'never held');
});

test('(B) control: a "Resolved" that was already OWED at the restart (the end was read by the process before it) is not held by a panel that replays afterwards: it is sent, with "(condition cleared)"', async () => {
  const seed = nextSeed();
  const dir = await blindThenStop(seed, 'dark');
  const file = notifyFile(dir);
  writeFileSync(join(dir, 'notify-state.json'), JSON.stringify({ ...file, 'reserve-alarm-blind': { ...file['reserve-alarm-blind'], sent: false, owed: true } }));
  const p2 = boot(dir);
  p2.poll(witnessed(seed));
  p2.start();
  await p2.passes();
  await p2.minute(witnessed(seed), 12);
  assert.equal(typeof p2.panel().contentStaleSinceMs, 'number', 'premise: the panel has only replayed: its replay latch is set');
  assert.deepEqual(p2.of(BLIND_PUSH), ['Resolved: Reserve alarm blind — off-grid'], 'the owed end is sent');
  assert.equal(p2.bodies[p2.pushes.indexOf('Resolved: Reserve alarm blind — off-grid')], 'Reserve alarm blind — off-grid\n\n(condition cleared)');
  assert.deepEqual(p2.held(), [], 'never held');
});

test('★ (B) the end of the hold: a panel that replays through the WHOLE hold after a restart: the record is dropped at the deadline with the warning that its card stands; neither "Resolved" nor "Ended" is sent (as for every held record)', async () => {
  const seed = nextSeed();
  const dir = await blindThenStop(seed, 'dark');
  const p2 = boot(dir);
  p2.poll(witnessed(seed));
  p2.start();
  await p2.passes();
  await p2.minute(witnessed(seed), 12);
  assert.equal(p2.held().length, 1, 'premise: held');
  offset += monitorMod.ORPHAN_HOLD_MAX_MS as number; // the deadline: 10 min warm-up + ORPHAN_HOLD_MAX_MS after the start
  await p2.minute(witnessed(seed));
  assert.deepEqual(p2.of(BLIND_PUSH), [], 'nothing is sent');
  assert.ok(p2.logs.some((l) => l === 'notify: WARNING — orphan resolve DROPPED at the hold deadline — "Reserve alarm blind — off-grid" was never observable; no "Resolved:" sent, its card stands'), `the drop is logged\n${p2.logs.slice(-6).join('\n')}`);
  assert.equal(notifyFile(dir)['reserve-alarm-blind'], undefined, 'and the record is gone: the alarm is pushed anew if it rises again');
});

/* ══ (3b) A SECOND PANEL (its alarm carries the panel's serial) ═══════════════════════════════════════ */

const GARAGE = 'PANEXXX00XXX0002';
const GARAGE_BLIND = /^reserve-alarm-blind-PANEXXX00XXX0002/;
const GARAGE_PUSH = /Garage Panel: reserve alarm blind/;
let houseSeed = 5_000;
/** One poll of a two-panel plant: the house panel answers with new content every time; `garage` null: listed offline. */
const pollTwo = (p: ReturnType<typeof boot>, garage: Record<string, unknown> | null) => {
  p.store.setDeviceList([
    { sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: 1 },
    { sn: GARAGE, deviceName: 'Garage Panel', productName: 'Smart Home Panel 2', online: garage == null ? 0 : 1 },
    { sn: CORE, deviceName: 'Core 1', productName: 'DELTA Pro Ultra', online: 0 },
  ] as any[]);
  p.store.setDeviceQuota(PANEL, witnessed(++houseSeed));
  if (garage != null) p.store.setDeviceQuota(GARAGE, garage);
};
const garageDev = (p: ReturnType<typeof boot>) => p.store.get().devices[GARAGE] as PanelDev;
const minuteTwo = async (p: ReturnType<typeof boot>, garage: Record<string, unknown> | null, n = 1) => {
  for (let i = 0; i < n; i++) { offset += 1 * MIN; pollTwo(p, garage); await p.passes(2); }
};

/** The garage panel offline for 61 minutes (its alarm critical and pushed), the add-on stopped and started again, the
 *  panel still dark 61 minutes on: its alarm stands again in the new process, on its record. */
async function garageDarkAcrossRestart(seed: number) {
  const dir = newSite();
  const p1 = boot(dir);
  pollTwo(p1, witnessed(seed));
  p1.start();
  await p1.passes();
  p1.store.setDeviceOnline(GARAGE, false);
  await p1.passes();
  offset += 61 * MIN;
  pollTwo(p1, null);
  await p1.passes(4);
  assert.deepEqual(p1.set(BLIND), [`reserve-alarm-blind-${GARAGE} critical`], 'premise: the second panel\'s alarm, and no alarm of the house panel');
  assert.deepEqual(p1.of(GARAGE_PUSH), ['[Critical] Garage Panel: reserve alarm blind — off-grid — Garage Panel'], 'premise: pushed once');
  for (const s of stops.splice(0)) s();
  offset += 1 * MIN;
  const p2 = boot(dir);
  pollTwo(p2, null);
  p2.start();
  await p2.passes();
  offset += 61 * MIN;
  pollTwo(p2, null);
  await p2.passes(4);
  assert.deepEqual(p2.set(GARAGE_BLIND), [`reserve-alarm-blind-${GARAGE} critical`], 'premise: dark since the restart, the alarm stands again');
  assert.deepEqual(p2.of(GARAGE_PUSH), [], 'premise: on its record: no second push');
  return { dir, p2 };
}

test('★★ (A, a second panel) after a restart, with its alarm standing again, the first body the cloud returns for the second panel is its replayed body of before the outage: no "Resolved", the alarm stays critical; new content ends it with one "Resolved"', async () => {
  const seed = nextSeed();
  const { p2 } = await garageDarkAcrossRestart(seed);
  await minuteTwo(p2, witnessed(seed)); // listed online for one poll, the body of before the outage
  assert.equal(garageDev(p2).projection.backupBatPercent, 80, 'premise: the replayed percent reads as a value');
  assert.deepEqual(p2.of(GARAGE_PUSH), [], '★ no "Resolved": the pool has not been read');
  assert.deepEqual(p2.set(GARAGE_BLIND), [`reserve-alarm-blind-${GARAGE} critical`], '★ the alarm stands through the replayed body');
  assert.equal(garageDev(p2).contentNewAtMs, undefined, '★ the body is not new content');
  await minuteTwo(p2, null); // dark again
  assert.deepEqual(p2.set(GARAGE_BLIND), [`reserve-alarm-blind-${GARAGE} critical`], '★ still critical: the replay restarted no clock');
  await minuteTwo(p2, witnessed(seed + 1)); // a reading
  assert.deepEqual(p2.set(GARAGE_BLIND), [], 'read: the alarm ends');
  assert.deepEqual(p2.of(GARAGE_PUSH), ['Resolved: Garage Panel: reserve alarm blind — off-grid — Garage Panel'], 'and "Resolved" is sent, once');
  assert.deepEqual(p2.set(/^reserve-alarm-blind$/), [], 'the house panel, read throughout, never had the alarm');
});

test('(A, a second panel) control: the first body the cloud returns for the second panel after the restart has NEW content: its alarm ends at once with one "Resolved", as before', async () => {
  const seed = nextSeed();
  const { p2 } = await garageDarkAcrossRestart(seed);
  await minuteTwo(p2, witnessed(seed + 1));
  assert.deepEqual(p2.set(GARAGE_BLIND), []);
  assert.deepEqual(p2.of(GARAGE_PUSH), ['Resolved: Garage Panel: reserve alarm blind — off-grid — Garage Panel']);
  await minuteTwo(p2, witnessed(seed + 2));
  assert.equal(p2.of(GARAGE_PUSH).length, 1, 'once');
});

test('★★ (B, a second panel) the restart finds the second panel answering with its replayed body: the boot sweep holds its "reserve alarm blind" (no "Resolved"), and resolves it once new content has landed and the replay latch has released', async () => {
  const seed = nextSeed();
  const dir = newSite();
  const p1 = boot(dir);
  pollTwo(p1, witnessed(seed));
  p1.start();
  await p1.passes();
  p1.store.setDeviceOnline(GARAGE, false);
  await p1.passes();
  offset += 61 * MIN;
  pollTwo(p1, null);
  await p1.passes(4);
  assert.deepEqual(p1.of(GARAGE_PUSH), ['[Critical] Garage Panel: reserve alarm blind — off-grid — Garage Panel'], 'premise: pushed');
  assert.equal(notifyFile(dir)[`reserve-alarm-blind-${GARAGE}`]?.sourceSn, GARAGE, 'premise: on file with its panel');
  for (const s of stops.splice(0)) s();
  offset += 1 * MIN;
  const p2 = boot(dir);
  pollTwo(p2, witnessed(seed));
  p2.start();
  await p2.passes();
  await minuteTwo(p2, witnessed(seed), 12);
  assert.ok(p2.logs.some((l) => l.includes('boot reconcile')), 'premise: the sweep ran');
  assert.deepEqual(p2.of(GARAGE_PUSH), [], '★ no "Resolved"');
  assert.deepEqual(p2.logs.filter((l) => l.includes('orphan resolve HELD')), [`notify: orphan resolve HELD — "Garage Panel: reserve alarm blind — off-grid" (${GARAGE} answers with a reading the cloud is replaying: its replay latch is set; not a recovery)`], '★ held, and the log says why');
  await minuteTwo(p2, witnessed(seed + 1));
  assert.deepEqual(p2.of(GARAGE_PUSH), [], 'held through the first new body: the latch has not released');
  await minuteTwo(p2, witnessed(seed + 2));
  assert.deepEqual(p2.of(GARAGE_PUSH), ['Resolved: Garage Panel: reserve alarm blind — off-grid'], 'read: resolved, once');
});

/* ══ (4) THE BOOT SWEEP'S RULE, PURE ═══════════════════════════════════════════════════════════════════ */

const projectionOf = (body: Record<string, unknown>) => {
  const dir = newSite();
  const p = boot(dir);
  p.poll(body);
  return p.panel().projection;
};

test('(unit) reserveBlindOrphanReplayed: a delivered "Reserve alarm blind" is held while its panel\'s body is a replay (no new content in this process, or the latch set); not when new content landed, the body has no witness, the panel has no projection, the end is owed, or the id is another alert\'s', () => {
  const replayed = monitorMod.reserveBlindOrphanReplayed;
  const witnessedProjection = projectionOf(witnessed(nextSeed()));
  const bare = projectionOf(UNWITNESSED);
  const rec = { ts: 1_000, sent: true };
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: witnessedProjection }), true, 'a witnessed body, nothing new in this process');
  assert.equal(replayed(`reserve-alarm-blind-${PANEL}`, rec, { projection: witnessedProjection }), true, 'a secondary panel\'s id too');
  const poolRead = { pct: 80, atMs: 5_000 }; // the store's own clock of the pool (DeviceSnapshot.poolRead)
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: witnessedProjection, contentNewAtMs: 5_000, poolRead, contentStaleSinceMs: 4_000 }), true, 'the latch is set');
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: witnessedProjection, contentNewAtMs: 5_000, poolRead }), false, 'the pool was read in this process');
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: witnessedProjection, contentNewAtMs: 5_000, poolRead, contentStaleSinceMs: null }), false);
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: witnessedProjection, contentNewAtMs: 5_000 }), true, '★ v1.223.0: new content, but no body whose own pool figure the store took: the percent shown is a held one');
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: bare }), false, 'no witness: cannot be judged a replay, believed as before');
  assert.equal(replayed('reserve-alarm-blind', rec, { projection: undefined }), false, 'no projection: the evidence gate decides, as before');
  assert.equal(replayed('reserve-alarm-blind', rec, undefined), false, 'no such device');
  assert.equal(replayed('reserve-alarm-blind', { ts: 1_000, sent: false, owed: true }, { projection: witnessedProjection }), false, 'an owed end was read before the restart');
  for (const id of ['shp2-near-reserve', 'backup-soc-20', `offline-${PANEL}`, 'reserve-alarm-blindness', 'telemetry-blind']) {
    assert.equal(replayed(id, rec, { projection: witnessedProjection }), false, `${id} is not this alarm`);
  }
});

test('(unit) orphanedNotifiedIds: a record the caller reports as replayed is HELD before the deadline and DROPPED (never resolved) after it; without that report it resolves as before', () => {
  const base = () => ({
    persisted: new Map([['reserve-alarm-blind', { ts: 1_000, sent: true, sev: 'critical' as const, title: 'Reserve alarm blind — off-grid', sourceSn: PANEL }]]),
    currentIds: new Set<string>(), trackedIds: new Set<string>(), notifyResolved: true, minSeverity: 'warning' as const,
    unevaluable: () => false,
  });
  assert.deepEqual(orphanedNotifiedIds({ ...base(), nowMs: 10, holdUntilMs: 20 }).resolve, ['reserve-alarm-blind'], 'control: resolved');
  const seen: Array<[string, number]> = [];
  const held = orphanedNotifiedIds({ ...base(), nowMs: 10, holdUntilMs: 20, replayed: (id, r) => { seen.push([id, r.ts]); return true; } });
  assert.deepEqual([held.resolve, held.hold, held.drop], [[], ['reserve-alarm-blind'], []], '★ held');
  assert.deepEqual(seen, [['reserve-alarm-blind', 1_000]], 'asked with the id and its record');
  const late = orphanedNotifiedIds({ ...base(), nowMs: 20, holdUntilMs: 20, replayed: () => true });
  assert.deepEqual([late.resolve, late.hold, late.drop], [[], [], ['reserve-alarm-blind']], 'dropped at the deadline, never resolved');
  assert.deepEqual(orphanedNotifiedIds({ ...base(), nowMs: 10, holdUntilMs: 20, replayed: () => false }).resolve, ['reserve-alarm-blind'], 'control: not replayed: resolved');
  const unsent = orphanedNotifiedIds({ ...base(), persisted: new Map([['reserve-alarm-blind', { ts: 1_000, sent: false }]]), nowMs: 10, holdUntilMs: 20, replayed: () => true });
  assert.deepEqual(unsent.drop, ['reserve-alarm-blind'], 'control: a record never pushed is dropped before the question is asked');
});

/* ══ (5) THE SAME HOLD WHILE THE PANEL ANSWERS WITH NO POOL PERCENT ════════════════════════════════════ */

/** A NEW body (other circuit watts every poll) whose pool figures are missing: the pool is as unread as before. */
const noPool = (seed: number) => ({ 'loadInfo.hall1Watt': Array.from({ length: 12 }, (_, i) => 100 + seed * 7 + i * 13) });

for (const cores of CORES) {
  test(`★★★ (C, Cores ${cores}) the restart finds the panel answering with NEW bodies that carry no pool percent: the boot sweep does not push "Resolved: Reserve alarm blind"; the alarm is back on its record 15 min in (no second push), and ONE "Resolved" follows the first reading of the pool`, async () => {
    const seed = nextSeed();
    const dir = await blindThenStop(seed, cores);
    const p2 = boot(dir, cores);
    p2.poll(noPool(seed + 1));
    p2.start();
    await p2.passes();
    for (let i = 2; i <= 12; i++) await p2.minute(noPool(seed + i)); // 11 min: past the boot sweep
    assert.equal(p2.panel().projection.backupBatPercent, null, 'premise: the panel answers, its pool percent is not readable');
    assert.equal(typeof p2.panel().contentNewAtMs, 'number', 'premise: its bodies are new content (no replay)');
    assert.deepEqual(p2.set(BLIND), [], 'premise: the alarm is not in the set yet (the pool\'s unknown clock restarted)');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ the sweep has run and said nothing of the blind alarm');
    assert.equal(p2.held().length, 1, 'one HELD line');
    assert.match(p2.held()[0], /answers without a pool percent: the pool cannot be read now; not a recovery/, 'which names the reason that is true');
    assert.equal(notifyFile(dir)['reserve-alarm-blind']?.sent, true, 'the record stays on file');
    for (let i = 13; i <= 18; i++) await p2.minute(noPool(seed + i));
    assert.deepEqual(p2.set(BLIND), ['reserve-alarm-blind warning'], 'the alarm stands again');
    assert.deepEqual(p2.of(BLIND_PUSH), [], '★ on its record: no "Resolved", and no second push');
    await p2.minute(witnessed(seed + 40));
    await p2.minute(witnessed(seed + 41));
    assert.deepEqual(p2.set(BLIND), [], 'the pool is read');
    assert.equal(p2.of(RESOLVED).length, 1, '★ one "Resolved", at the reading');
  });

  test(`(C, Cores ${cores}) control: the pool is read before the alarm is back: the held record is resolved then, once, in the words of a record that could not be judged earlier`, async () => {
    const seed = nextSeed();
    const dir = await blindThenStop(seed, cores);
    const p2 = boot(dir, cores);
    p2.poll(noPool(seed + 1));
    p2.start();
    await p2.passes();
    for (let i = 2; i <= 12; i++) await p2.minute(noPool(seed + i));
    assert.deepEqual(p2.of(BLIND_PUSH), [], 'held at the sweep');
    await p2.minute(witnessed(seed + 40));
    await p2.minute(witnessed(seed + 41));
    assert.equal(p2.of(RESOLVED).length, 1, 'resolved once the pool is read');
    assert.match(p2.bodies.at(-1)!, /it could not be judged until now/);
  });
}

test('(unit) reserveBlindOrphanReplayed: held as well while the panel\'s projection carries no pool percent, whatever its content clock; not for an owed end, another id, or a pool that reads', () => {
  const held = monitorMod.reserveBlindOrphanReplayed;
  const rec = { ts: 1_000, sent: true, sev: 'critical' as const, sourceSn: PANEL };
  const unreadPool = { kind: 'shp2', backupBatPercent: null, circuits: [{ ch: 1, watts: 120 }] };
  const readPool = { kind: 'shp2', backupBatPercent: 80, circuits: [{ ch: 1, watts: 120 }] };
  assert.equal(held('reserve-alarm-blind', rec, { projection: unreadPool, contentNewAtMs: 5_000 }), true, '★ new content, and no pool percent in it');
  assert.equal(held(`reserve-alarm-blind-${PANEL}`, rec, { projection: unreadPool, contentNewAtMs: 5_000 }), true, 'a secondary panel\'s id too');
  assert.equal(held('reserve-alarm-blind', rec, { projection: readPool, contentNewAtMs: 5_000, poolRead: { pct: 80, atMs: 5_000 } }), false, 'control: the pool reads: resolved as before');
  // v1.223.0 — each half of the rule alone. No percent NOW, though the pool was read earlier in this process; and no percent in a body that no witness can judge.
  assert.equal(held('reserve-alarm-blind', rec, { projection: unreadPool, contentNewAtMs: 5_000, poolRead: { pct: 80, atMs: 5_000 } }), true, '★ read once since the restart, and unread again');
  assert.equal(held('reserve-alarm-blind', rec, { projection: { kind: 'shp2', backupBatPercent: null, circuits: [] }, contentNewAtMs: 5_000 }), true, '★ a body with neither circuit watts nor a pool percent');
  // …and the other half: a percent is shown and the pool was not read in this process, unless the panel is at rest and a body of it came round.
  assert.equal(held('reserve-alarm-blind', rec, { projection: readPool, contentNewAtMs: 5_000 }), true, '★ the percent of before the restart');
  assert.equal(held('reserve-alarm-blind', rec, { projection: readPool, contentNewAtMs: 5_000, poolAtRestAtMs: 5_000 }), false, 'a panel at rest: its pool is read');
  assert.equal(held('reserve-alarm-blind', { ts: 1_000, sent: false, owed: true }, { projection: unreadPool, contentNewAtMs: 5_000 }), false, 'an owed end was read before the restart');
  assert.equal(held('shp2-near-reserve', rec, { projection: unreadPool, contentNewAtMs: 5_000 }), false, 'not this alarm (the evidence gate holds that one)');
});
