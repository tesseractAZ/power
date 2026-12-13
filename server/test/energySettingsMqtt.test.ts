/**
 * Home Assistant: the binary sensor `ecoflow_energy_settings_problem` ("Energy Settings Problem"), its discovery config
 * and its four attributes, and its state in BOTH payload builders (the MQTT state publish and GET /api/ha-state).
 *
 * The REAL buildState runs with the broker absent (no listener on the port) and the analytics worker stubbed; the
 * check's view is wired in as index.ts wires it.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AnalyticsClient } from '../src/analyticsClient.js';
import type { FleetSnapshot, SnapshotStore } from '../src/snapshot.js';
import type { View } from '../src/energySettingsCheck.js';
import { makeRecorderStub } from './helpers/recorderStub.js';

const TMP = mkdtempSync(join(tmpdir(), 'ef-energy-settings-mqtt-'));
process.env.LIGHTING_POSTURE_STATE_PATH = join(TMP, 'lighting-posture.json');
process.env.DATA_DIR = TMP;
process.env.MQTT_DISCOVERY_ENABLED = '1';
process.env.MQTT_DISCOVERY_HOST = '127.0.0.1';
process.env.MQTT_DISCOVERY_PORT = '9'; // no listener: the client never connects

const mqttDiscovery = await import('../src/mqttDiscovery.js');
const { BINARY_SENSORS, SENSORS, auditDiscoveryTables, binaryDiscoveryConfig, discoveryUniqueIds, ENERGY_SETTINGS_ATTRIBUTES_TEMPLATE } = mqttDiscovery;
const { setAnalyticsClientForTesting } = await import('../src/analyticsClient.js');
const { run, P } = await import('./helpers/energySettingsFixtures.js');

after(() => { setAnalyticsClientForTesting(null); try { rmSync(TMP, { recursive: true, force: true }); } catch { /* */ } });

const UID = 'ecoflow_energy_settings_problem';

test('★★★ the entity: a diagnostic problem-class binary sensor with exactly four attributes', () => {
  const b = BINARY_SENSORS.find((x) => x.unique_id === UID);
  assert.deepEqual(b, {
    unique_id: UID,
    name: 'Energy Settings Problem',
    device_class: 'problem',
    icon: 'mdi:home-lightning-bolt-outline',
    entity_category: 'diagnostic',
    value_template: '{{ value_json.energy_settings_problem }}',
    json_attributes_template: ENERGY_SETTINGS_ATTRIBUTES_TEMPLATE,
  });
  assert.equal(ENERGY_SETTINGS_ATTRIBUTES_TEMPLATE, '{{ {"reason": value_json.energy_settings_reason | default(none), "problems": value_json.energy_settings_problems | default(none), "problem_count": value_json.energy_settings_problem_count | default(none), "checked_at": value_json.energy_settings_checked_at | default(none)} | tojson }}',
    'a key the payload lacks reads null: no default fabricates 0 problems');
  assert.equal(/default\((?!none\))/.test(ENERGY_SETTINGS_ATTRIBUTES_TEMPLATE), false, 'every default is none');
  const cfg = binaryDiscoveryConfig(b!) as Record<string, unknown>;
  assert.equal(cfg.json_attributes_topic, 'ecoflow_panel/state', 'the template reads the state topic');
  assert.equal(cfg.expire_after, 120, 'the live default: a dead add-on reads unavailable');
  assert.equal(discoveryUniqueIds([]).includes(UID), true);
  assert.deepEqual(auditDiscoveryTables(SENSORS, BINARY_SENSORS), []);
  // json_attributes_topic only where a template asks for it: every other binary is published as before
  for (const o of BINARY_SENSORS.filter((x) => x.unique_id !== UID)) {
    assert.equal('json_attributes_topic' in binaryDiscoveryConfig(o), false, o.unique_id);
    assert.equal('json_attributes_template' in o, false, o.unique_id);
  }
  assert.equal(BINARY_SENSORS.length, 14);
});

function stubAnalytics(): AnalyticsClient {
  return {
    report: async <T = any>(): Promise<T> => null as T,
    query: async () => [], listMetrics: async () => [], pushSnapshot: () => {}, flushSnapshot: () => {},
    pushOwnerFloor: () => {}, stop: () => {},
  };
}

test('★★★ buildState publishes the wired view: unknown unwired, ON with its problems, OFF on a clean check', async () => {
  setAnalyticsClientForTesting(stubAnalytics());
  const snap: FleetSnapshot = { generatedAt: Date.now(), devices: {} };
  const store = { get: () => snap, on: () => {} } as unknown as SnapshotStore;
  let view: View | null = null;
  const bare = await mqttDiscovery.startMqttDiscovery(store, makeRecorderStub(), () => {});
  const wired = await mqttDiscovery.startMqttDiscovery(store, makeRecorderStub(), () => {}, undefined, { energySettings: () => view });
  try {
    const s0 = await bare.buildState!(snap);
    assert.deepEqual([s0.energy_settings_problem, s0.energy_settings_reason, s0.energy_settings_problems, s0.energy_settings_problem_count, s0.energy_settings_checked_at],
      [null, 'Not checked since the add-on started', null, null, null], 'unknown: no problem list and no count, never 0');
    assert.equal('energy_settings_problem' in s0, true, 'the key is always in the payload (null renders "None": unknown)');
    const now = Date.now();
    const bad = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] },
      { 'sensor.bin': P('ecoflow_battery_charge_lifetime_kwh'), 'sensor.bout': P('ecoflow_battery_discharge_lifetime_kwh'), 'sensor.floor': P('ecoflow_backup_reserve_percent') });
    view = { lastSuccess: { atMs: now, out: bad }, lastAttempt: { atMs: now, ok: true, failure: null } };
    const s1 = await wired.buildState!(snap);
    assert.equal(s1.energy_settings_problem, 'ON');
    assert.equal(s1.energy_settings_problem_count, 1);
    assert.deepEqual(s1.energy_settings_problems, [{ code: 'wrong-entity', text: 'Home battery storage: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.' }]);
    const clean = run({ energy_sources: [] }, {});
    view = { lastSuccess: { atMs: now, out: clean }, lastAttempt: { atMs: now, ok: true, failure: null } };
    const s2 = await wired.buildState!(snap);
    assert.deepEqual([s2.energy_settings_problem, s2.energy_settings_problems, s2.energy_settings_problem_count], ['OFF', [], 0]);
    // unknown with a problem open on the record (after a restart, before the first check): the record's problem, not 0
    view = { lastSuccess: null, lastAttempt: null, open: [{ code: 'wrong-entity', text: 'an open problem' }] };
    const s3 = await wired.buildState!(snap);
    assert.deepEqual([s3.energy_settings_problem, s3.energy_settings_problems, s3.energy_settings_problem_count], [null, [{ code: 'wrong-entity', text: 'an open problem' }], 1]);
  } finally {
    bare.stop();
    wired.stop();
    setAnalyticsClientForTesting(null);
  }
});

test('★★★ index.ts: both builders use the same function and the same view; the routes; start and stop', () => {
  const mqtt = readFileSync(new URL('../src/mqttDiscovery.ts', import.meta.url), 'utf8');
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
  const buildState = mqtt.slice(mqtt.indexOf('const buildState = async'));
  assert.equal(buildState.includes('      ...energySettingsStateFields(extra?.energySettings?.() ?? null, Date.now()),'), true, 'buildState');
  const haState = index.slice(index.indexOf("app.get('/api/ha-state'"), index.indexOf("app.post('/api/notify/test'"));
  assert.equal(haState.includes('    ...energySettingsStateFields(energySettings.view(), Date.now()),'), true, '/api/ha-state');
  assert.ok(index.includes('  }, { energySettings: () => energySettings.view() });\n  stopMqttDiscovery = discoveryHandle.stop;'), 'the MQTT state reads the same view');
  assert.ok(index.includes("dataPath: config.dataFile('energy-settings-check.json'),"));
  assert.ok(index.includes('sensorPublished: isMqttDiscoveryEnabled(),'));
  assert.ok(index.includes("app.get('/api/energy-settings-check', async () => energySettings.report());"));
  assert.ok(index.includes("app.post('/api/energy-settings-check/run', { preHandler: [requireWriteAuth, energySettingsRunRateLimit] }, async () => energySettings.runNow());"));
  // started outside the discovery try (it runs with discovery off), stopped at shutdown
  const start = index.indexOf('\nenergySettings.start();');
  assert.ok(start > index.indexOf("app.log.error(`mqtt-discovery: failed to start"), 'after the discovery try/catch');
  assert.ok(index.includes('  stopMqttDiscovery?.();\n  energySettings.stop();'));
  // the keys are written in one place only: the shared function
  assert.equal(index.includes('energy_settings_problem'), false, 'index.ts never names the keys itself');
});
