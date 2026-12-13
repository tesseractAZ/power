/**
 * The Energy-settings check at run time (server/src/energySettingsHa.ts): what it sends to Home Assistant, the cadence,
 * the Supervisor gate, and the view the sensor reads. Home Assistant is the fake websocket of the shared fixtures,
 * which answers every command type; the tests read the frames it was sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openHaWs } from '../src/haCoreWs.js';
import {
  readAndCheck, createEnergySettingsCheck, nextDelayMs, FIRST_RUN_MS, EVERY_MS, BACKOFF_MS, NO_SUPERVISOR, type Schedule, type CallService,
} from '../src/energySettingsHa.js';
import { energySettingsStateFields, GET_ENTRIES_CHUNK } from '../src/energySettingsCheck.js';
import { fakeWs, catalog, liveFixture, P, FakeWs } from './helpers/energySettingsFixtures.js';

/** Every test ends within 10 s: a call that is never answered fails its test instead of holding the run. */
const BOUNDED = { timeout: 10_000 };

const tmp = () => mkdtempSync(join(tmpdir(), 'esh-'));
const session = (script: ConstructorParameters<typeof FakeWs>[0]) => { const { w, factory } = fakeWs(script); return { w, open: () => openHaWs({ token: 't', factory }) }; };

test('★★★ an older Home Assistant gets the auth frame and nothing else', BOUNDED, async () => {
  const { w, open } = session({ version: '2026.2.9' });
  const s = await open();
  const out = await readAndCheck(s, catalog);
  assert.equal(out.status, 'unsupported');
  assert.deepEqual(w.sent.map((m) => m.type), ['auth']);
  s.close();
});

test('★★★ the live settings over the wire: get_prefs, one get_entries with the 33 ids, OFF', BOUNDED, async () => {
  const L = liveFixture();
  const { w, open } = session({ prefs: L.prefs, registry: L.registry });
  const s = await open();
  const out = await readAndCheck(s, catalog);
  assert.deepEqual([out.status, out.findings.length, out.unjudged.length, out.judged], ['ok', 0, 0, 32]);
  assert.deepEqual(w.sent.map((m) => m.type), ['auth', 'energy/get_prefs', 'config/entity_registry/get_entries']);
  assert.equal(w.sent[2]!.entity_ids.length, 33);
  s.close();
});

test('★★ no Energy settings (not_found) is not set up; any other error fails the check', BOUNDED, async () => {
  const a = session({ prefsErr: 'not_found' });
  const s = await a.open();
  const out = await readAndCheck(s, catalog);
  assert.deepEqual([out.status, out.configured], ['ok', false]);
  assert.deepEqual(a.w.sent.map((m) => m.type), ['auth', 'energy/get_prefs'], 'no ids, no registry read');
  s.close();
  const b = session({ prefsErr: 'unauthorized' });
  const s2 = await b.open();
  await assert.rejects(readAndCheck(s2, catalog), /energy\/get_prefs failed: unauthorized/);
  s2.close();
  const c = session({ prefs: { energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.a' }] }, entriesErr: 'unknown_command' });
  const s3 = await c.open();
  await assert.rejects(readAndCheck(s3, catalog), /get_entries failed: unknown_command/);
  s3.close();
});

test('★★ more than 300 ids are asked in parts; every part is at most 300', BOUNDED, async () => {
  const ids = Array.from({ length: 640 }, (_, i) => `sensor.d${String(i).padStart(3, '0')}`);
  const prefs = { device_consumption: ids.map((id) => ({ stat_consumption: id })) };
  const registry = Object.fromEntries(ids.map((id) => [id, P('ecoflow_circuit_1_lifetime_kwh', id, 'dev-x')]));
  const { w, open } = session({ prefs, registry });
  const s = await open();
  const out = await readAndCheck(s, catalog);
  const parts = w.sent.filter((m) => m.type === 'config/entity_registry/get_entries').map((m) => m.entity_ids.length);
  assert.deepEqual(parts, [300, 300, 40]);
  assert.ok(parts.every((n) => n <= GET_ENTRIES_CHUNK));
  assert.deepEqual(out.unjudged, [], 'every id answered');
  s.close();
});

/* ── the runner ─────────────────────────────────────────────────────────────────────────────────── */
function harness(o: { script?: ConstructorParameters<typeof FakeWs>[0]; supervised?: boolean; failOpen?: number; failOn?: number[]; failWhen?: () => boolean; sensorPublished?: boolean; call?: CallService } = {}) {
  const dir = tmp();
  const dataPath = join(dir, 'energy-settings-check.json');
  const timers: Array<{ ms: number; fn: () => void; cancelled: boolean }> = [];
  const schedule: Schedule = (fn, ms) => { const t = { ms, fn, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; };
  const logs: string[] = [];
  const calls: Array<{ service: string; data: Record<string, unknown> }> = [];
  let clock = 1_000_000;
  let opens = 0;
  let fails = o.failOpen ?? 0;
  const sockets: FakeWs[] = [];
  const check = createEnergySettingsCheck({
    log: (m) => logs.push(m), dataPath, now: () => clock, schedule, supervised: () => o.supervised ?? true, sensorPublished: o.sensorPublished ?? true,
    callService: o.call ?? (async (_d, service, data) => { calls.push({ service, data }); return { ok: true }; }),
    openSession: async () => {
      opens++;
      if (fails > 0 || o.failOn?.includes(opens) || o.failWhen?.()) { fails = Math.max(0, fails - 1); throw new Error('connect ECONNREFUSED'); }
      const { w, factory } = fakeWs(o.script ?? { prefs: liveFixture().prefs, registry: liveFixture().registry });
      sockets.push(w);
      return openHaWs({ token: 't', factory });
    },
  });
  // Fires the armed timer and waits for the run to end: the runner arms its next timer as its last step.
  const fire = async () => {
    const t = timers.filter((x) => !x.cancelled).at(-1)!;
    const before = timers.length;
    t.cancelled = true;
    t.fn();
    for (let i = 0; i < 1000 && timers.length === before; i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(timers.length > before, 'the run ended and armed the next check');
  };
  return { check, timers, logs, calls, dataPath, dir, fire, sockets, get opens() { return opens; }, tick: (ms: number) => { clock += ms; } };
}
const live = () => ({ prefs: liveFixture().prefs, registry: liveFixture().registry });
const floorPrefs = { energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] };
const floorReg = { 'sensor.bin': P('ecoflow_battery_charge_lifetime_kwh'), 'sensor.bout': P('ecoflow_battery_discharge_lifetime_kwh'), 'sensor.floor': P('ecoflow_backup_reserve_percent') };
const FLOOR_TEXT = 'Home battery storage: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.';

test('★★★ cadence: 90 s after start, then every 6 h; after failures 5, 15, 45 min, then 6 h', BOUNDED, async () => {
  assert.deepEqual([FIRST_RUN_MS, EVERY_MS, [...BACKOFF_MS]], [90_000, 6 * 3600_000, [300_000, 900_000, 2_700_000]]);
  assert.deepEqual([0, 1, 2, 3, 4, 9].map(nextDelayMs), [EVERY_MS, 300_000, 900_000, 2_700_000, EVERY_MS, EVERY_MS]);
  const h = harness({ failOpen: 4 });
  h.check.start();
  assert.deepEqual(h.timers.map((t) => t.ms), [FIRST_RUN_MS]);
  for (let i = 0; i < 5; i++) await h.fire();
  assert.deepEqual(h.timers.map((t) => t.ms), [FIRST_RUN_MS, 300_000, 900_000, 2_700_000, EVERY_MS, EVERY_MS]);
  assert.equal(h.opens, 5);
  assert.equal(h.logs.filter((m) => m.includes('could not read Home Assistant')).length, 2, 'the failure once, then its state line once');
  assert.equal(h.check.view().lastAttempt?.ok, true);
  h.check.stop();
  assert.ok(h.timers.every((t) => t.cancelled));
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★★ without the Supervisor token the check never runs, and the sensor says why (unknown, not OFF)', BOUNDED, async () => {
  const h = harness({ supervised: false });
  h.check.start();
  assert.deepEqual(h.timers, []);
  assert.equal(h.check.view().blocked, NO_SUPERVISOR);
  const st = energySettingsStateFields(h.check.view(), 0);
  assert.deepEqual([st.energy_settings_problem, st.energy_settings_reason], [null, 'This check needs the add-on\'s Supervisor access']);
  const rep = await h.check.runNow();
  assert.equal(h.opens, 0, 'runNow does not run it either');
  assert.equal(rep.energy_settings_reason, NO_SUPERVISOR);
  assert.ok(h.logs.some((m) => m.startsWith('energy-settings: not running')));
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★★ a finding raises the card once, saves the ledger, and the sensor reads ON; a restart reads the ledger back', BOUNDED, async () => {
  const h = harness({ script: { prefs: floorPrefs, registry: floorReg } });
  h.check.start();
  await h.fire();
  assert.equal(energySettingsStateFields(h.check.view(), 1_000_000).energy_settings_problem, 'ON');
  assert.deepEqual(h.calls.map((c) => c.service), ['create']);
  assert.ok(existsSync(h.dataPath));
  const saved = JSON.parse(readFileSync(h.dataPath, 'utf8'));
  assert.deepEqual(Object.keys(saved.fps), ['w|battery.stat_soc|ecoflow_backup_reserve_percent']);
  await h.fire();
  assert.deepEqual(h.calls.map((c) => c.service), ['create'], 'not carded again');
  for (const s of h.sockets) assert.ok(s.closed, 'every session is closed');
  const rep = h.check.report();
  assert.deepEqual([rep.open_problems, rep.open_cards, rep.judged], [1, 1, 3]);
  assert.ok(h.logs.some((m) => m.startsWith('energy-settings: a Home Assistant notification names 1 new problem (ecoflow_panel_energy_settings_')));
  assert.ok(h.logs.some((m) => m === 'energy-settings: ON — 1 problem with Power\'s entities in Home Assistant\'s Energy settings'));
  // the ledger is read back after a restart: no second card
  const again = createEnergySettingsCheck({ log: () => {}, dataPath: h.dataPath, now: () => 2_000_000, schedule: () => ({ cancel() {} }), supervised: () => true,
    callService: async (_d, s) => { h.calls.push({ service: `restart:${s}`, data: {} }); return { ok: true }; },
    openSession: () => openHaWs({ token: 't', factory: fakeWs({ prefs: floorPrefs, registry: floorReg }).factory }) });
  const before = again.report();
  assert.deepEqual([before.energy_settings_problem, before.energy_settings_problems, before.energy_settings_problem_count], [null, [{ code: 'wrong-entity', text: FLOOR_TEXT }], 1],
    'before the first check after a restart: unknown, listing the record\'s open problem');
  await again.runNow();
  assert.deepEqual(h.calls.map((c) => c.service), ['create']);
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★★ a run whose only change is a verified fix saves the ledger: after a restart the fix stands', BOUNDED, async () => {
  // two problems on one card; the floor is then fixed and the mispaired circuit is not, so the card stays and the
  // fix is the run's only change
  const reg = { ...floorReg, 'sensor.pool': P('ecoflow_backup_pool'), 'sensor.c1e': P('ecoflow_circuit_1_lifetime_kwh'), 'sensor.c2p': P('ecoflow_circuit_2_watts') };
  const prefs = (soc: string) => ({ energy_sources: [{ ...floorPrefs.energy_sources[0]!, stat_soc: soc }], device_consumption: [{ stat_consumption: 'sensor.c1e', stat_rate: 'sensor.c2p' }] });
  const script: ConstructorParameters<typeof FakeWs>[0] = { prefs: prefs('sensor.floor'), registry: reg };
  const h = harness({ script });
  assert.equal((await h.check.runNow()).open_problems, 2);
  assert.deepEqual(h.calls.map((c) => c.service), ['create']);
  const floorFp = 'w|battery.stat_soc|ecoflow_backup_reserve_percent';
  assert.equal(JSON.parse(readFileSync(h.dataPath, 'utf8')).fps[floorFp].fixedAtMs, null);
  script.prefs = prefs('sensor.pool');
  h.tick(60_000);
  const rep = await h.check.runNow();
  assert.deepEqual([rep.energy_settings_problem, rep.open_problems, rep.open_cards], ['ON', 1, 1]);
  assert.deepEqual(h.calls.map((c) => c.service), ['create'], 'nothing created or dismissed: the fix is the only change');
  assert.equal(JSON.parse(readFileSync(h.dataPath, 'utf8')).fps[floorFp].fixedAtMs, 1_060_000, 'the fix is on disk');
  // a restart reads the fix back: one problem open, not two
  const again = createEnergySettingsCheck({ log: () => {}, dataPath: h.dataPath, now: () => 2_000_000, schedule: () => ({ cancel() {} }), supervised: () => true,
    callService: async () => ({ ok: true }), openSession: () => openHaWs({ token: 't', factory: fakeWs(script).factory }) });
  assert.equal(again.report().open_problems, 1);
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ the live settings: OFF, nothing created, nothing saved', BOUNDED, async () => {
  const h = harness({ script: live() });
  const rep = await h.check.runNow();
  assert.deepEqual([rep.energy_settings_problem, rep.judged, rep.uses_power], ['OFF', 32, true]);
  assert.deepEqual(h.calls, []);
  assert.equal(existsSync(h.dataPath), false, 'an unchanged ledger is not written');
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ runs with MQTT discovery off; the card then points to the API', BOUNDED, async () => {
  const h = harness({ script: { prefs: floorPrefs, registry: floorReg }, sensorPublished: false });
  await h.check.runNow();
  assert.ok(String(h.calls[0]!.data.message).endsWith('The add-on\'s /api/energy-settings-check lists what is still open.'));
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ one check at a time: a manual run during a scheduled one shares it', BOUNDED, async () => {
  const h = harness({ script: live() });
  h.check.start();
  const t = h.timers[0]!;
  t.cancelled = true;
  t.fn();
  const rep = await h.check.runNow();
  assert.equal(h.opens, 1, 'shared, not a second session');
  assert.equal(rep.energy_settings_problem, 'OFF');
  for (let i = 0; i < 1000 && h.timers.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(h.timers.filter((x) => !x.cancelled).map((x) => x.ms), [EVERY_MS], 'both arm; one timer is left');
  h.check.stop();
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ a failure after a clean check reads unknown, never OFF; the reason names the failure', BOUNDED, async () => {
  const h = harness({ script: live(), failOn: [2] });
  await h.check.runNow();
  assert.equal(h.check.report().energy_settings_problem, 'OFF');
  const rep = await h.check.runNow();
  assert.deepEqual([rep.energy_settings_problem, rep.energy_settings_reason], [null, 'The last check could not read Home Assistant (connect ECONNREFUSED)']);
  assert.equal(rep.judged, 32, 'the last completed check is still reported');
  assert.ok(h.logs.includes('energy-settings: unknown — The last check could not read Home Assistant (connect ECONNREFUSED)'));
  assert.equal((await h.check.runNow()).energy_settings_problem, 'OFF');
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★★ the runner watches the ids of open problems: an entity that leaves the registry holds the check, nothing is dismissed', BOUNDED, async () => {
  let registry: Record<string, any> = floorReg;
  const dir = tmp();
  const calls: string[] = [];
  const check = createEnergySettingsCheck({
    log: () => {}, dataPath: join(dir, 'l.json'), now: () => 5_000, schedule: () => ({ cancel() {} }), supervised: () => true,
    callService: async (_d, s) => { calls.push(s); return { ok: true }; },
    openSession: () => openHaWs({ token: 't', factory: fakeWs({ prefs: floorPrefs, registry }).factory }),
  });
  assert.equal((await check.runNow()).energy_settings_problem, 'ON');
  registry = { ...floorReg, 'sensor.floor': null };
  const rep = await check.runNow();
  assert.deepEqual([rep.energy_settings_problem, rep.energy_settings_reason], [null, 'sensor.floor, named in an open problem, is not in Home Assistant\'s entity registry now']);
  assert.deepEqual(calls, ['create'], 'not dismissed');
  assert.equal(rep.open_problems, 1);
  assert.deepEqual([rep.energy_settings_problems, rep.energy_settings_problem_count], [[{ code: 'wrong-entity', text: FLOOR_TEXT }], 1],
    'unknown, and the sensor still lists the open problem: not 0');
  rmSync(dir, { recursive: true, force: true });
});

test('★★ without Supervisor access runNow does nothing, even before start()', BOUNDED, async () => {
  const h = harness({ supervised: false });
  await h.check.runNow();
  assert.equal(h.opens, 0);
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★★ a manual run re-arms the schedule from the shared failure count: 5, 15, 45 min after failures, 6 h after a success', BOUNDED, async () => {
  let failing = false;
  const h = harness({ script: live(), failWhen: () => failing });
  const armed = () => h.timers.filter((t) => !t.cancelled).map((t) => t.ms);
  const nextInMs = (rep: Record<string, unknown>) => Date.parse(String(rep.next_run_at)) - 1_000_000;
  await h.check.runNow();
  assert.deepEqual(armed(), [], 'before start() a manual run arms nothing: start() owns the first arm');
  h.check.start();
  await h.fire();
  assert.deepEqual(armed(), [EVERY_MS], 'the scheduled success arms 6 h');
  failing = true;
  let rep = await h.check.runNow();
  assert.deepEqual([rep.energy_settings_problem, armed(), nextInMs(rep)], [null, [300_000], 300_000], 'a manual failure retries in 5 min, not 6 h');
  rep = await h.check.runNow();
  assert.deepEqual([armed(), nextInMs(rep)], [[900_000], 900_000]);
  rep = await h.check.runNow();
  assert.deepEqual([armed(), nextInMs(rep)], [[2_700_000], 2_700_000]);
  failing = false;
  rep = await h.check.runNow();
  assert.deepEqual([rep.energy_settings_problem, armed(), nextInMs(rep)], ['OFF', [EVERY_MS], EVERY_MS], 'a manual success arms 6 h');
  h.check.stop();
  await h.check.runNow();
  assert.deepEqual(armed(), [], 'after stop() a manual run arms nothing');
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ manual failures during an outage count with the scheduled ones: the next scheduled failure waits the next step', BOUNDED, async () => {
  // a scheduled failure (5 min), two manual failures (15, 45 min), then the scheduled failure: 6 h, the step after 45
  const h = harness({ script: live(), failOpen: 4 });
  h.check.start();
  await h.fire();
  await h.check.runNow();
  await h.check.runNow();
  assert.deepEqual(h.timers.filter((t) => !t.cancelled).map((t) => t.ms), [2_700_000]);
  await h.fire();
  assert.deepEqual(h.timers.map((t) => t.ms), [FIRST_RUN_MS, 300_000, 900_000, 2_700_000, EVERY_MS]);
  h.check.stop();
  rmSync(h.dir, { recursive: true, force: true });
});

test('★★ a success resets the backoff: fail, fail, succeed, fail waits 5 minutes again', BOUNDED, async () => {
  const h = harness({ script: live(), failOn: [1, 2, 4] });
  h.check.start();
  for (let i = 0; i < 4; i++) await h.fire();
  assert.deepEqual(h.timers.map((t) => t.ms), [FIRST_RUN_MS, 300_000, 900_000, EVERY_MS, 300_000]);
  h.check.stop();
  rmSync(h.dir, { recursive: true, force: true });
});
