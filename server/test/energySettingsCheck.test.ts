/**
 * The Energy-settings check's rules (server/src/energySettingsCheck.ts): what it judges, what it leaves to Home
 * Assistant's own validate, what holds it at unknown, its fingerprints and the sensor's state.
 *
 * The live case is the reference install's Energy settings (Home Assistant 2026.12.2, 33 statistic ids, masked in
 * fixtures/energyPrefsLive.json): it must pass with every placement judged, so the check is shown to fire on a real
 * configuration and to find nothing wrong in a correct one.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SLOTS, NOT_IN_ENERGY, LEDGER, LEDGER_TWIN, PER_DIRECTION, GET_ENTRIES_CHUNK, PROBLEMS_ATTR_MAX, STALE_MAX_MS, MIN_HA, CLASS_SKIPPED_NAMED_MAX,
  haVersionAtLeast, collectStatIds, chunkIds, fpWrong, fpDouble, energySettingsStateFields, type CheckOutput, type RegEntry,
} from '../src/energySettingsCheck.js';
import { SENSORS, discoveryUniqueIds } from '../src/mqttDiscovery.js';
import { VENDOR_STAT_SERIES } from '../src/haStatistics.js';
import { SHP2_CIRCUIT_COUNT } from '../src/hwSpec.js';
import { catalog, P, F, run, stateOf, liveFixture, POWER_DEVICE } from './helpers/energySettingsFixtures.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const fps = (o: CheckOutput) => o.findings.map((f) => f.fp).sort();

const REG: Record<string, RegEntry | null> = {
  'sensor.gi': P('ecoflow_grid_to_home_lifetime_kwh'), 'sensor.gp': P('ecoflow_grid_home_watts'), 'sensor.g2b': P('ecoflow_grid_import_lifetime_kwh'),
  'sensor.pv': P('ecoflow_pv_lifetime_kwh'), 'sensor.pvp': P('ecoflow_fleet_pv_watts'), 'sensor.load': P('ecoflow_load_lifetime_kwh'), 'sensor.loadp': P('ecoflow_panel_load_watts'),
  'sensor.bin': P('ecoflow_battery_charge_lifetime_kwh'), 'sensor.bout': P('ecoflow_battery_discharge_lifetime_kwh'), 'sensor.bn': P('ecoflow_fleet_battery_net_watts'),
  'sensor.pool': P('ecoflow_backup_pool'), 'sensor.floor': P('ecoflow_backup_reserve_percent'), 'sensor.rem': P('ecoflow_backup_remaining_kwh'),
  'sensor.acin': P('ecoflow_ac_import_watts'), 'sensor.rate': P('ecoflow_grid_price_now'),
  'sensor.bfg': P('ecoflow_battery_from_grid_lifetime_kwh'), 'sensor.bfs': P('ecoflow_battery_from_solar_lifetime_kwh'),
  'sensor.zero': F('sensor.zero', 'power', 'template'), 'sensor.energy_grid_gen': F('sensor.energy_grid_gen', 'power', 'energy'),
  'sensor.plug_e': F('sensor.plug_e', 'energy'), 'sensor.plug_p': F('sensor.plug_p', 'power'),
};
for (const c of [1, 2, 3, 4]) { REG[`sensor.c${c}e`] = P(`ecoflow_circuit_${c}_lifetime_kwh`); REG[`sensor.c${c}p`] = P(`ecoflow_circuit_${c}_watts`); }
const battery = (extra: Record<string, unknown> = {}) => ({ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.pool', power_config: { stat_rate: 'sensor.bn' }, stat_rate: 'sensor.bn', ...extra });

test('★★★ the live Energy settings pass: every placement judged, nothing wrong, state OFF', () => {
  const L = liveFixture();
  assert.equal(Object.keys(L.registry).length, 33);
  const ids = collectStatIds(L.prefs);
  assert.equal(ids.length, 33, 'every statistic id of the live settings is asked about');
  for (const e of Object.values(L.registry)) assert.ok(e && e.platform === 'mqtt' && catalog.uids.has(e.unique_id!), 'each live id is one Power publishes');
  const o = run(L.prefs, L.registry, L.ha_version);
  assert.equal(o.status, 'ok');
  assert.equal(o.configured, true);
  assert.deepEqual(o.findings, []);
  assert.deepEqual(o.unjudged, []);
  assert.equal(o.judged, 32, '4 battery + 2 solar + 2 grid + 12 circuits × 2 (the price and the mirrored stat_rate are not judged)');
  assert.deepEqual(o.classSkipped, [], 'nothing is left to Home Assistant\'s class check');
  assert.equal(o.usesPower, true);
  const st = stateOf(o);
  assert.equal(st.energy_settings_problem, 'OFF');
  assert.equal(st.energy_settings_reason, '32 placements of Power\'s entities checked; none is in the wrong place or counted twice');
});

test('★★★ version gate: Home Assistant 2026.3 or later; none, an unparsable one or an older one is unsupported', () => {
  assert.deepEqual(MIN_HA, { major: 2026, minor: 3 });
  for (const [v, ok] of [['2026.2.9', false], ['2026.3.0', true], ['2027.1.0', true], ['2026.3.0.dev20260201', true], [null, false], ['garbage', false], ['2025.12.4', false]] as const) {
    assert.equal(haVersionAtLeast(v, 2026, 3), ok, String(v));
    assert.equal(run({ energy_sources: [] }, {}, v).status, ok ? 'ok' : 'unsupported', String(v));
  }
  const st = stateOf(run({ energy_sources: [] }, {}, '2026.2.9'));
  assert.equal(st.energy_settings_problem, null);
  assert.equal(st.energy_settings_reason, 'This Home Assistant version is older than 2026.3, the first one this check reads');
});

test('no Energy settings read not set up, then OFF', () => {
  const o = run(null, {});
  assert.equal(o.configured, false);
  assert.equal(stateOf(o).energy_settings_problem, 'OFF');
  assert.equal(stateOf(o).energy_settings_reason, 'Home Assistant\'s Energy settings are not set up');
});

test('★★★ an entity outside the registry (YAML, template, dangling) is never reported and never holds', () => {
  const a = run({ energy_sources: [battery({ power_config: { stat_rate: 'sensor.my_yaml_battery_power' }, stat_rate: 'sensor.my_yaml_battery_power' })] }, { ...REG, 'sensor.my_yaml_battery_power': null });
  assert.deepEqual([a.findings.length, a.unjudged.length], [0, 0]);
  const b = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.utility_meter_yaml', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.gp' }] }, { ...REG, 'sensor.utility_meter_yaml': null });
  assert.deepEqual([b.findings.length, b.unjudged.length], [0, 0]);
});

test('★★★ an id the get_entries reply leaves out holds the state at unknown (absence is not success)', () => {
  const o = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'sensor.pv', stat_rate: 'sensor.nothere' }] }, { 'sensor.pv': REG['sensor.pv']! });
  assert.deepEqual(o.unjudged, [{ why: 'registry-missing', ref: 'sensor.nothere', path: 'energy_sources[0].stat_rate' }]);
  const st = stateOf(o);
  assert.equal(st.energy_settings_problem, null);
  assert.equal(st.energy_settings_reason, 'Home Assistant did not report sensor.nothere');
});

test('★★ an ecoflow_ entity on Power\'s device that this version does not publish reads unknown; one elsewhere is not Power\'s', () => {
  const reg = { ...REG, 'sensor.a': P('ecoflow_panel_ecoflow_grid_import_lifetime_kwh'), 'sensor.b': P('ecoflow_panel_ecoflow_grid_home_watts') };
  const prefs = { energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.a', power_config: { stat_rate: 'sensor.b' }, stat_rate: 'sensor.b' }, battery()] };
  const o = run(prefs, reg);
  assert.deepEqual(o.unjudged.map((u) => u.why), ['unrecognised', 'unrecognised']);
  const st = stateOf(o);
  assert.equal(st.energy_settings_problem, null);
  assert.equal(st.energy_settings_reason, 'sensor.a is on Power\'s device but is not an entity this version of Power publishes');
  // The same unique_ids on another device (another EcoFlow bridge) are not Power's: outside, never held.
  const other = run(prefs, { ...reg, 'sensor.a': P('ecoflow_panel_ecoflow_grid_import_lifetime_kwh', 'sensor.a', 'dev-bridge'), 'sensor.b': P('ecoflow_panel_ecoflow_grid_home_watts', 'sensor.b', null) });
  assert.deepEqual(other.unjudged, []);
  assert.equal(stateOf(other).energy_settings_problem, 'OFF');
  // Only another bridge's entity in the settings: none of Power's.
  const q3 = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'sensor.o' }] }, { 'sensor.o': { entity_id: 'sensor.o', platform: 'mqtt', unique_id: 'ecoflow_x1_pv_energy', device_id: 'dev-bridge', device_class: 'energy', original_device_class: 'energy' } });
  assert.equal(stateOf(q3).energy_settings_problem, 'OFF');
  assert.equal(stateOf(q3).energy_settings_reason, 'Home Assistant\'s Energy settings use none of Power\'s entities');
});

test('★★ an ecoflow_panel: statistic this version does not know reads unknown, without calling it one of Power\'s entities', () => {
  const o = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'ecoflow_panel:vendor_generator_energy' }] }, {});
  assert.deepEqual(o.unjudged.map((u) => u.why), ['unknown-statistic']);
  assert.equal(stateOf(o).energy_settings_reason, 'ecoflow_panel:vendor_generator_energy is a statistic under Power\'s source that this version of Power does not know');
});

test('other integrations\' MQTT entities with no Power entity read OFF: none of Power\'s entities', () => {
  const o = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.z2m' }] }, { 'sensor.z2m': F('sensor.z2m', 'energy', 'mqtt') });
  assert.equal(o.usesPower, false);
  assert.equal(stateOf(o).energy_settings_reason, 'Home Assistant\'s Energy settings use none of Power\'s entities');
});

test('★★ a template entity carrying one of Power\'s unique_ids is not Power\'s', () => {
  const o = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.t' }] },
    { ...REG, 'sensor.t': { entity_id: 'sensor.t', platform: 'template', unique_id: 'ecoflow_backup_reserve_percent', device_id: null, device_class: null, original_device_class: null } });
  assert.deepEqual(o.findings, []);
});

test('★★★ Grid to Battery Charge as energy imported from the grid is the wrong entity', () => {
  const o = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.g2b', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.gp' }] }, REG);
  assert.deepEqual(fps(o), ['w|grid.stat_energy_from|ecoflow_grid_import_lifetime_kwh']);
  assert.equal(o.findings[0]!.code, 'wrong-entity');
  assert.equal(o.findings[0]!.text, 'Electricity grid: energy imported from the grid is Grid to Battery Charge (sensor.g2b). Power\'s entity for it is Grid Import (Home) or Grid import (EcoFlow ledger).');
  assert.deepEqual(o.findings[0]!.refs, ['sensor.g2b']);
});

test('★★ no-export grid power: Standard and two-sensor drawn are fine; Inverted, returned and an export counter are not', () => {
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.gp' }] }, REG)), []);
  // two sensors: Grid Power (Home) drawn, a template zero returned, Home Assistant's generated sensor as the mirror
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate_from: 'sensor.gp', stat_rate_to: 'sensor.zero' }, stat_rate: 'sensor.energy_grid_gen' }] }, REG)), []);
  const inv = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate_inverted: 'sensor.gp' }, stat_rate: 'sensor.energy_grid_gen' }] }, REG);
  assert.deepEqual(inv.findings.map((f) => f.text), ['Electricity grid: grid power (Inverted) is Grid Power (Home) (sensor.gp). It already uses Home Assistant\'s sign; set it as Standard.']);
  const ret = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate_from: 'sensor.plug_p', stat_rate_to: 'sensor.gp' } }] }, REG);
  assert.deepEqual(ret.findings.map((f) => f.text), ['Electricity grid: grid power returned (two sensors) is Grid Power (Home) (sensor.gp). Power publishes no separate grid-return power sensor; set Grid Power (Home) as Standard.']);
  const exp = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', stat_energy_to: 'sensor.pv' }] }, REG);
  assert.deepEqual(exp.findings.map((f) => f.text), ['Electricity grid: energy exported to the grid is PV Production (sensor.pv). Power publishes no export counter, so none of its entities belongs here.']);
});

test('★★★ a live counter and its ledger twin are one meter (grid, solar, battery)', () => {
  const twin = ' A counter and its (EcoFlow ledger) series measure the same energy. Keep one.';
  const g = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.gp' }, { type: 'grid', stat_energy_from: LEDGER.grid }] }, REG);
  assert.deepEqual(fps(g), ['d|ecoflow_grid_to_home_lifetime_kwh']);
  assert.ok(g.findings[0]!.text.endsWith(twin), g.findings[0]!.text);
  assert.ok(g.findings[0]!.text.startsWith('Grid Import (Home) is counted 2 times: Electricity grid #1, energy imported from the grid (Grid Import (Home) (sensor.gi)); Electricity grid #2'), g.findings[0]!.text);
  const s = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'sensor.pv', stat_rate: 'sensor.pvp' }, { type: 'solar', stat_energy_from: LEDGER.solar }] }, REG);
  assert.deepEqual(fps(s), ['d|ecoflow_pv_lifetime_kwh']);
  assert.ok(s.findings[0]!.text.endsWith(twin));
  const b = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout' }, { type: 'battery', stat_energy_to: 'sensor.bin2', stat_energy_from: LEDGER.batOut }] }, { ...REG, 'sensor.bin2': null });
  assert.deepEqual(fps(b), ['d|ecoflow_battery_discharge_lifetime_kwh']);
  assert.ok(b.findings[0]!.text.endsWith(twin));
  assert.deepEqual(LEDGER_TWIN, {
    [LEDGER.grid]: 'ecoflow_grid_to_home_lifetime_kwh', [LEDGER.solar]: 'ecoflow_pv_lifetime_kwh',
    [LEDGER.home]: 'ecoflow_load_lifetime_kwh', [LEDGER.batOut]: 'ecoflow_battery_discharge_lifetime_kwh',
  });
});

test('★★ a counter in two places, and a circuit listed twice under Individual devices, are counted twice', () => {
  const g = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi' }, { type: 'grid', stat_energy_from: 'sensor.gi2' }] }, { ...REG, 'sensor.gi2': P('ecoflow_grid_to_home_lifetime_kwh', 'sensor.gi2') });
  assert.deepEqual(fps(g), ['d|ecoflow_grid_to_home_lifetime_kwh']);
  assert.ok(!g.findings[0]!.text.includes('(EcoFlow ledger) series'), 'no ledger series: no twin sentence');
  assert.deepEqual(g.findings[0]!.refs, ['sensor.gi', 'sensor.gi2']);
  const d = run({ device_consumption: [{ stat_consumption: 'sensor.c3e' }, { stat_consumption: 'sensor.c3e' }] }, REG);
  assert.deepEqual(fps(d), ['d|ecoflow_circuit_3_lifetime_kwh']);
});

test('★★ gas and water devices: none of Power\'s entities measures gas; their lists are read', () => {
  const g = run({ device_consumption_gas: [{ stat_consumption: 'sensor.gi', stat_rate: 'sensor.gp' }] }, REG);
  assert.deepEqual(g.findings.map((f) => f.text), [
    'Gas devices: gas device is Grid Import (Home) (sensor.gi). None of Power\'s entities measures gas.',
    'Gas devices: gas device flow rate is Grid Power (Home) (sensor.gp). None of Power\'s entities measures gas.',
  ]);
  assert.equal(g.judged, 2);
});

test('★★ a power sensor in two sources is counted twice (Battery Net in two batteries; PV power in two solar sources)', () => {
  const b = run({ energy_sources: [battery(), { type: 'battery', stat_energy_to: 'sensor.plug_e', stat_energy_from: 'sensor.plug_e', power_config: { stat_rate: 'sensor.bn' }, stat_rate: 'sensor.bn' }] }, REG);
  assert.deepEqual(fps(b), ['d|ecoflow_fleet_battery_net_watts']);
  const s = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'sensor.pv', stat_rate: 'sensor.pvp' }, { type: 'solar', stat_energy_from: 'sensor.plug_e', stat_rate: 'sensor.pvp' }] }, REG);
  assert.deepEqual(fps(s), ['d|ecoflow_fleet_pv_watts']);
});

test('★★★ each mispaired circuit is its own finding; the same power sensor on a second circuit is a new fingerprint', () => {
  const q = run({ device_consumption: [{ stat_consumption: 'sensor.c1e', stat_rate: 'sensor.c2p' }, { stat_consumption: 'sensor.c2e', stat_rate: 'sensor.c1p' }, { stat_consumption: 'sensor.c3e', stat_rate: 'sensor.c4p' }, { stat_consumption: 'sensor.c4e', stat_rate: 'sensor.c3p' }] }, REG);
  assert.deepEqual(fps(q), [
    'w|device.stat_rate|ecoflow_circuit_1_watts|ecoflow_circuit_2_lifetime_kwh', 'w|device.stat_rate|ecoflow_circuit_2_watts|ecoflow_circuit_1_lifetime_kwh',
    'w|device.stat_rate|ecoflow_circuit_3_watts|ecoflow_circuit_4_lifetime_kwh', 'w|device.stat_rate|ecoflow_circuit_4_watts|ecoflow_circuit_3_lifetime_kwh',
  ]);
  const f = q.findings.find((x) => x.fp.startsWith('w|device.stat_rate|ecoflow_circuit_2_watts'))!;
  assert.equal(f.text, 'Individual devices, circuit 1 (sensor.c1e): power sensor is circuit 2 power (sensor.c2p). Power\'s entity for it is circuit 1 power.');
  assert.deepEqual(f.refs, ['sensor.c2p', 'sensor.c1e'], 'the counter it is paired with is named too');
  const b = run({ device_consumption: [{ stat_consumption: 'sensor.c1e', stat_rate: 'sensor.c2p' }, { stat_consumption: 'sensor.c3e', stat_rate: 'sensor.c2p' }] }, REG);
  assert.deepEqual(fps(b), ['w|device.stat_rate|ecoflow_circuit_2_watts|ecoflow_circuit_1_lifetime_kwh', 'w|device.stat_rate|ecoflow_circuit_2_watts|ecoflow_circuit_3_lifetime_kwh']);
  // beside a meter that is not Power's, a circuit's power sensor is not judged
  assert.deepEqual(fps(run({ device_consumption: [{ stat_consumption: 'sensor.plug_e', stat_rate: 'sensor.c2p' }] }, REG)), []);
});

test('★★★ Home Assistant\'s upstream device: Home Consumption over the circuits is valid; beside them it is not', () => {
  const kids = [1, 2, 3].map((c) => ({ stat_consumption: `sensor.c${c}e`, stat_rate: `sensor.c${c}p`, included_in_stat: 'sensor.load' }));
  const up = run({ energy_sources: [{ type: 'home', stat_energy_to: 'sensor.load', stat_rate: 'sensor.loadp' }], device_consumption: [{ stat_consumption: 'sensor.load', stat_rate: 'sensor.loadp' }, ...kids] }, REG);
  assert.deepEqual(up.findings, [], 'the home meter and the upstream device are not the same energy counted twice');
  assert.deepEqual(up.unjudged, [], 'included_in_stat is a known key, not judged');
  assert.equal(up.judged, 10);
  const flat = run({ device_consumption: [{ stat_consumption: 'sensor.load', stat_rate: 'sensor.loadp' }, ...kids.map(({ included_in_stat: _x, ...k }) => k)] }, REG);
  assert.deepEqual(flat.findings.map((f) => f.text), ['Individual devices: device energy is Home Consumption (sensor.load). Individual devices take the panel circuits\' energy counters; Home Consumption belongs here only as the upstream device of the circuits.']);
  // a device that names ITSELF as its upstream device is not an upstream device
  const self = run({ device_consumption: [{ stat_consumption: 'sensor.load', included_in_stat: 'sensor.load' }] }, REG);
  assert.deepEqual(fps(self), ['w|device.stat_consumption|ecoflow_load_lifetime_kwh']);
  // the upstream device's power sensor is Panel Load
  const wrongRate = run({ device_consumption: [{ stat_consumption: 'sensor.load', stat_rate: 'sensor.c1p' }, ...kids] }, REG);
  assert.deepEqual(wrongRate.findings.map((f) => f.text), ['Individual devices, upstream device (sensor.load): power sensor is circuit 1 power (sensor.c1p). Power\'s entity for it is Panel Load.']);
  assert.deepEqual(fps(wrongRate), ['w|device.stat_rate|ecoflow_circuit_1_watts|ecoflow_load_lifetime_kwh']);
  // the home ledger series as an upstream device beside the live one: one meter twice (LEDGER_TWIN's home entry)
  const twin = run({ device_consumption: [{ stat_consumption: 'sensor.load' }, { stat_consumption: LEDGER.home }, { stat_consumption: 'sensor.c1e', included_in_stat: 'sensor.load' }, { stat_consumption: 'sensor.c2e', included_in_stat: LEDGER.home }] }, REG);
  assert.deepEqual(fps(twin), ['d|ecoflow_load_lifetime_kwh']);
  assert.ok(twin.findings[0]!.text.includes('A counter and its (EcoFlow ledger) series measure the same energy.'));
});

test('★★★ Home Consumption as the upstream device covers only the circuits under it: one left beside it is counted twice', () => {
  // the reference install's 12 circuits, Home Consumption added as the upstream device of circuits 1-11; circuit 12
  // (added later) has no Upstream device, so its energy is in Home Consumption's bar and in its own
  const L = liveFixture();
  const reg: Record<string, RegEntry | null> = { ...L.registry, 'sensor.load': P('ecoflow_load_lifetime_kwh'), 'sensor.loadp': P('ecoflow_panel_load_watts') };
  const live = L.prefs.device_consumption as Array<Record<string, unknown>>;
  const c12 = 'ecoflow_circuit_12_lifetime_kwh';
  const uidOf = (d: Record<string, unknown>) => reg[d.stat_consumption as string]!.unique_id;
  const partial = run({ ...L.prefs, device_consumption: [{ stat_consumption: 'sensor.load', stat_rate: 'sensor.loadp' }, ...live.map((d) => uidOf(d) === c12 ? d : { ...d, included_in_stat: 'sensor.load' })] }, reg, L.ha_version);
  const c12ref = live.find((d) => uidOf(d) === c12)!.stat_consumption as string;
  assert.deepEqual(partial.findings, [{
    fp: `w|device.stat_consumption|${c12}|ecoflow_load_lifetime_kwh`, code: 'wrong-entity',
    text: `Individual devices, circuit 12 (${c12ref}): beside Home Consumption (sensor.load), which already counts it. Set its Upstream device to Home Consumption.`,
    refs: [c12ref, 'sensor.load'],
  }]);
  assert.deepEqual([partial.unjudged, partial.judged], [[], 34]);
  assert.equal(stateOf(partial).energy_settings_problem, 'ON', 'never "none is counted twice"');
  // every circuit under it: in place
  const all = run({ ...L.prefs, device_consumption: [{ stat_consumption: 'sensor.load', stat_rate: 'sensor.loadp' }, ...live.map((d) => ({ ...d, included_in_stat: 'sensor.load' }))] }, reg, L.ha_version);
  assert.deepEqual([all.findings, all.judged, stateOf(all).energy_settings_problem], [[], 34, 'OFF']);
  // only another integration's device under Home Consumption, the circuits flat: each circuit is counted twice
  const plugOnly = run({ device_consumption: [{ stat_consumption: 'sensor.load' }, { stat_consumption: 'sensor.plug_e', included_in_stat: 'sensor.load' }, ...[1, 2, 3, 4].map((c) => ({ stat_consumption: `sensor.c${c}e`, stat_rate: `sensor.c${c}p` }))] }, REG);
  assert.deepEqual(fps(plugOnly), [1, 2, 3, 4].map((c) => `w|device.stat_consumption|ecoflow_circuit_${c}_lifetime_kwh|ecoflow_load_lifetime_kwh`));
  assert.equal(stateOf(plugOnly).energy_settings_problem, 'ON');
});

test('★★ a circuit under Home Consumption through other devices is in place; a loop of Upstream devices reaches nothing and ends', () => {
  const chained = run({ device_consumption: [
    { stat_consumption: 'sensor.load' },
    { stat_consumption: 'sensor.c1e', included_in_stat: 'sensor.load' },
    { stat_consumption: 'sensor.c2e', included_in_stat: 'sensor.c1e' }, // under circuit 1
    { stat_consumption: 'sensor.plug_e', included_in_stat: 'sensor.load' },
    { stat_consumption: 'sensor.c3e', included_in_stat: 'sensor.plug_e' }, // under another integration's device
    { stat_consumption: 'sensor.c4e', included_in_stat: 'sensor.c3e' }, // two levels down
  ] }, REG);
  assert.deepEqual([chained.findings, chained.unjudged], [[], []]);
  // the ledger series as the upstream device: the circuits name it
  const ledger = run({ device_consumption: [{ stat_consumption: LEDGER.home }, { stat_consumption: 'sensor.c1e', included_in_stat: LEDGER.home }, { stat_consumption: 'sensor.c2e', included_in_stat: 'sensor.load' }] }, REG);
  assert.deepEqual(fps(ledger), ['w|device.stat_consumption|ecoflow_circuit_2_lifetime_kwh|ecoflow_load_lifetime_kwh'], 'naming the live counter does not put it under the ledger series');
  assert.ok(ledger.findings[0]!.text.endsWith(`Set its Upstream device to ${catalog.vendor.get(LEDGER.home)}.`));
  // circuits 1 and 2 name each other: neither reaches Home Consumption, and the walk ends
  const loop = run({ device_consumption: [{ stat_consumption: 'sensor.load' }, { stat_consumption: 'sensor.c3e', included_in_stat: 'sensor.load' }, { stat_consumption: 'sensor.c1e', included_in_stat: 'sensor.c2e' }, { stat_consumption: 'sensor.c2e', included_in_stat: 'sensor.c1e' }] }, REG);
  assert.deepEqual(fps(loop), [1, 2].map((c) => `w|device.stat_consumption|ecoflow_circuit_${c}_lifetime_kwh|ecoflow_load_lifetime_kwh`));
  // without Home Consumption as a device, flat circuits are in place (the reference install)
  assert.deepEqual(run({ device_consumption: [1, 2, 3, 4].map((c) => ({ stat_consumption: `sensor.c${c}e`, stat_rate: `sensor.c${c}p` })) }, REG).findings, []);
});

test('★★★ per-direction battery: the text says why (no power sensor per direction) and agrees with the Entities guide', () => {
  const o = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi' }, { type: 'battery', stat_energy_from_grid: 'sensor.g2b', stat_energy_to_home: 'sensor.bout', stat_soc: 'sensor.pool', power_config: { stat_rate_from_grid: 'sensor.acin' } }] }, REG);
  assert.deepEqual(fps(o), [
    'w|battery.power_config.stat_rate_from_grid|ecoflow_ac_import_watts',
    'w|battery.stat_energy_from_grid|ecoflow_grid_import_lifetime_kwh',
    'w|battery.stat_energy_to_home|ecoflow_battery_discharge_lifetime_kwh',
  ]);
  for (const f of o.findings) assert.ok(f.text.endsWith(` ${PER_DIRECTION}`), f.text);
  assert.equal(PER_DIRECTION, 'Power publishes no battery power sensor per direction, the only power a battery measured per direction takes (not Battery Net), so the battery would leave the Now tab. Measure it as Only total in and out with Battery Energy In and Battery Energy Out.');
  // Battery Energy from Grid and from Solar where a battery measured per direction takes them: wrong for the same reason
  const bySource = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi' }, { type: 'battery', stat_energy_from_grid: 'sensor.bfg', stat_energy_from_solar: 'sensor.bfs', stat_energy_to_home: 'sensor.bout', stat_soc: 'sensor.pool' }] }, REG);
  assert.deepEqual(fps(bySource), [
    'w|battery.stat_energy_from_grid|ecoflow_battery_from_grid_lifetime_kwh',
    'w|battery.stat_energy_from_solar|ecoflow_battery_from_solar_lifetime_kwh',
    'w|battery.stat_energy_to_home|ecoflow_battery_discharge_lifetime_kwh',
  ]);
  assert.equal(bySource.findings[0]!.text, `Home battery storage: energy charged from the grid is Battery Energy from Grid (sensor.bfg). ${PER_DIRECTION}`);
  for (const f of bySource.findings) assert.ok(f.text.endsWith(` ${PER_DIRECTION}`), f.text);
  // ... and anywhere else, as another meter's energy: a second battery (Add as, Battery charging), the grid, solar
  const elsewhere = run({ energy_sources: [battery(), { type: 'battery', stat_energy_to: 'sensor.bfg', stat_energy_from: 'sensor.bout' }, { type: 'grid', stat_energy_from: 'sensor.bfg' }, { type: 'solar', stat_energy_from: 'sensor.bfs' }] }, REG);
  assert.deepEqual(elsewhere.findings.filter((f) => f.code === 'wrong-entity').map((f) => f.text), [
    'Home battery storage #2: energy charged into the battery is Battery Energy from Grid (sensor.bfg). Power\'s entity for it is Battery Energy In.',
    'Electricity grid: energy imported from the grid is Battery Energy from Grid (sensor.bfg). Power\'s entity for it is Grid Import (Home) or Grid import (EcoFlow ledger).',
    'Solar panels: solar production is Battery Energy from Solar (sensor.bfs). Power\'s entity for it is PV Production or Solar production (EcoFlow ledger).',
  ]);
  // the ledger's battery grid-charge in a per-direction battery, and in a total battery's "in", is wrong too
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'battery', stat_energy_from_grid: LEDGER.batIn, stat_energy_to_home: 'sensor.bout' }] }, REG)).length, 2);
  assert.deepEqual(run({ energy_sources: [{ type: 'battery', stat_energy_to: LEDGER.batIn, stat_energy_from: LEDGER.batOut }] }, REG).findings.map((f) => f.text),
    ['Home battery storage: energy charged into the battery is Battery grid-charge (EcoFlow ledger). Power\'s entity for it is Battery Energy In.']);
  for (const k of ['from_grid', 'from_solar', 'to_home', 'to_grid']) {
    assert.deepEqual(SLOTS[`battery.stat_energy_${k}`]!.accepted, [], `nothing of Power's is accepted per direction (${k})`);
    assert.deepEqual(SLOTS[`battery.power_config.stat_rate_${k}`]!.accepted, []);
  }
  const guide = readFileSync(resolve(ROOT, 'docs/guide/entities.md'), 'utf8').replace(/\s+/g, ' ');
  assert.ok(guide.includes('Choose **Only total in and out** for the battery and keep it there. Power publishes the charge by source (Battery Energy from Grid and Battery Energy from Solar) but no power sensor per direction'), 'the guide says the same');
  assert.ok(guide.includes('Do not use **Add as** on them'), 'the guide says not to add the two counters');
});

test('★★ several findings under one fingerprint (two batteries with the floor as state of charge)', () => {
  const o = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }, { type: 'battery', stat_energy_to: 'sensor.x1', stat_energy_from: 'sensor.x2', stat_soc: 'sensor.floor' }] }, { ...REG, 'sensor.x1': null, 'sensor.x2': null });
  assert.equal(o.findings.length, 2);
  assert.deepEqual([...new Set(fps(o))], ['w|battery.stat_soc|ecoflow_backup_reserve_percent']);
  assert.deepEqual(o.findings.map((f) => f.text.split(':')[0]), ['Home battery storage #1', 'Home battery storage #2']);
  assert.equal(o.findings[0]!.text, 'Home battery storage #1: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.');
});

test('★★★ Home Assistant\'s own class check is not repeated; a ledger series is still judged', () => {
  // Backup Pool as grid import: Home Assistant reports the class
  const k = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.pool' }, { type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] }, REG);
  assert.deepEqual(fps(k), ['w|battery.stat_soc|ecoflow_backup_reserve_percent']);
  // the user's device-class override is what Home Assistant checks
  const ovr = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.g2b' }] }, { ...REG, 'sensor.g2b': { ...REG['sensor.g2b']!, device_class: 'power' } });
  assert.deepEqual(ovr.findings, []);
  // a ledger series has no registry class and is judged in a class-checked setting
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'grid', stat_energy_from: LEDGER.solar }] }, REG)), ['w|grid.stat_energy_from|ecoflow_panel:vendor_solar_energy']);
  // only class-skipped Power entities: OFF, and the reason says where they are and names them
  const only = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.pool' }] }, REG);
  assert.deepEqual([only.judged, only.usesPower], [0, true]);
  assert.deepEqual(only.classSkipped, [{ ref: 'sensor.pool', path: 'energy_sources[0].stat_energy_from', where: 'Electricity grid, energy imported from the grid (Backup Pool (sensor.pool))' }]);
  assert.equal(stateOf(only).energy_settings_problem, 'OFF');
  assert.equal(stateOf(only).energy_settings_reason, 'Power\'s entities are only in settings Home Assistant checks itself or this check does not judge. Left to Home Assistant\'s own check, which reports a device class it does not take there: Electricity grid, energy imported from the grid (Backup Pool (sensor.pool))');
});

test('★★★ a placement left to Home Assistant\'s class check is named in the OFF reason, not counted among those checked and in place', () => {
  // Backup Pool (a % sensor) as solar production, beside four placements that are in place
  const mixed = run({ energy_sources: [
    { type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.gp' },
    { type: 'solar', stat_energy_from: 'sensor.pool' },
    { type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout' },
  ] }, REG);
  assert.deepEqual([mixed.findings.length, mixed.unjudged.length, mixed.judged], [0, 0, 4]);
  assert.deepEqual(mixed.classSkipped, [{ ref: 'sensor.pool', path: 'energy_sources[1].stat_energy_from', where: 'Solar panels, solar production (Backup Pool (sensor.pool))' }]);
  const st = stateOf(mixed);
  assert.equal(st.energy_settings_problem, 'OFF');
  assert.equal(st.energy_settings_reason, '4 placements of Power\'s entities checked; none of those is in the wrong place or counted twice. Left to Home Assistant\'s own check, which reports a device class it does not take there: Solar panels, solar production (Backup Pool (sensor.pool))');
  // at most five are named; the rest are counted
  const skippedIds = ['sensor.c1p', 'sensor.c2p', 'sensor.c3p', 'sensor.c4p', 'sensor.gp', 'sensor.pvp', 'sensor.bn'];
  const many = run({ device_consumption: [{ stat_consumption: 'sensor.c1e' }, { stat_consumption: 'sensor.c2e' }, ...skippedIds.map((id) => ({ stat_consumption: id }))] }, REG);
  assert.deepEqual([many.findings.length, many.unjudged.length, many.judged], [0, 0, 2]);
  assert.deepEqual(many.classSkipped.map((c) => c.ref), skippedIds);
  assert.equal(CLASS_SKIPPED_NAMED_MAX, 5);
  assert.equal(stateOf(many).energy_settings_reason, '2 placements of Power\'s entities checked; none of those is in the wrong place or counted twice. Left to Home Assistant\'s own check, which reports a device class it does not take there: '
    + 'Individual devices, device energy (circuit 1 power (sensor.c1p)); Individual devices, device energy (circuit 2 power (sensor.c2p)); Individual devices, device energy (circuit 3 power (sensor.c3p)); '
    + 'Individual devices, device energy (circuit 4 power (sensor.c4p)); Individual devices, device energy (Grid Power (Home) (sensor.gp)); and 2 more');
});

test('★★ unknown settings hold; prices and capacity are not judged', () => {
  const lg = run({ energy_sources: [{ type: 'grid', flow_from: [{ stat_energy_from: 'sensor.gi' }], flow_to: [], power: [] }] }, REG);
  assert.deepEqual(lg.unjudged, [{ why: 'unknown-setting', ref: 'sensor.gi', path: 'energy_sources[0].flow_from[0].stat_energy_from' }]);
  assert.equal(stateOf(lg).energy_settings_reason, 'Power\'s sensor.gi is in an Energy setting this check does not know (energy_sources[0].flow_from[0].stat_energy_from)');
  assert.equal(lg.usesPower, true);
  assert.deepEqual(run({ energy_sources: [{ type: 'grid', flow_from: [{ stat_energy_from: 'sensor.plug_e' }] }] }, REG).unjudged, [], 'another integration\'s entity under an unknown key does not hold');
  const inv = run({ energy_sources: [battery({ stat_future_key: 'sensor.bn' })] }, REG);
  assert.deepEqual(inv.unjudged.map((u) => u.why), ['unknown-setting']);
  const pc = run({ energy_sources: [battery({ power_config: { stat_rate: 'sensor.bn', stat_rate_future: 'sensor.bout' } })] }, REG);
  assert.deepEqual(pc.unjudged, [{ why: 'unknown-setting', ref: 'sensor.bout', path: 'energy_sources[0].power_config.stat_rate_future' }]);
  const top = run({ energy_sources: [battery()], future_section: ['sensor.pv'] }, REG);
  assert.deepEqual(top.unjudged.map((u) => u.path), ['future_section[0]']);
  // a key this version does not know inside an individual, gas or water device entry holds too (beside a meter not
  // Power's, so the hold alone keeps the state from reading OFF)
  for (const list of ['device_consumption', 'device_consumption_gas', 'device_consumption_water']) {
    const dev = run({ [list]: [{ stat_consumption: 'sensor.plug_e', stat_future: 'sensor.bout' }] }, REG);
    assert.deepEqual(dev.unjudged, [{ why: 'unknown-setting', ref: 'sensor.bout', path: `${list}[0].stat_future` }], list);
    assert.deepEqual([stateOf(dev).energy_settings_problem, stateOf(dev).energy_settings_reason],
      [null, `Power's sensor.bout is in an Energy setting this check does not know (${list}[0].stat_future)`], list);
  }
  const price = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.plug_e', entity_energy_price: 'sensor.rate', stat_cost: 'sensor.bin' }, { type: 'battery', stat_energy_to: 'sensor.plug_e', stat_energy_from: 'sensor.plug_e', entity_capacity: 'sensor.rem' }] }, REG);
  assert.deepEqual([price.findings.length, price.unjudged.length, price.judged, price.usesPower], [0, 0, 0, true]);
  // an unknown entity in a not-judged key still holds
  assert.deepEqual(run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', entity_energy_price: 'sensor.gone' }] }, REG).unjudged.map((u) => u.why), ['registry-missing']);
});

test('★★ the top-level stat_rate beside power_config is Home Assistant\'s mirror: not judged; without power_config it is', () => {
  const mirror = run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.pvp' }] }, REG);
  assert.deepEqual(mirror.findings, []);
  assert.equal(mirror.judged, 2);
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', stat_rate: 'sensor.pvp' }] }, REG)), ['w|grid.stat_rate|ecoflow_fleet_pv_watts']);
  assert.deepEqual(fps(run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_rate: 'sensor.pvp' }] }, REG)), ['w|battery.stat_rate|ecoflow_fleet_pv_watts']);
  // the mirror still holds an id the registry did not report
  assert.deepEqual(run({ energy_sources: [{ type: 'grid', stat_energy_from: 'sensor.gi', power_config: { stat_rate: 'sensor.gp' }, stat_rate: 'sensor.nothere' }] }, REG).unjudged.map((u) => u.why), ['registry-missing']);
});

test('★★★ an entity named by an open problem that leaves the registry holds the check (a transient removal is not a fix)', () => {
  const prefs = { energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] };
  const gone = run(prefs, { ...REG, 'sensor.floor': null }, '2026.12.2', new Set(['sensor.floor']));
  assert.deepEqual(gone.unjudged, [{ why: 'gone', ref: 'sensor.floor', path: 'energy_sources[0].stat_soc' }]);
  assert.equal(stateOf(gone).energy_settings_problem, null);
  assert.equal(stateOf(gone).energy_settings_reason, 'sensor.floor, named in an open problem, is not in Home Assistant\'s entity registry now');
  assert.deepEqual(run(prefs, { ...REG, 'sensor.floor': null }, '2026.12.2', new Set(['sensor.other'])).unjudged, [], 'an entity no open problem names is outside');
});

test('★★★ pinned fingerprints: no rule code, no entity_id; an entity_id rename keeps every one', () => {
  assert.equal(fpWrong('battery.stat_soc', 'ecoflow_backup_reserve_percent'), 'w|battery.stat_soc|ecoflow_backup_reserve_percent');
  assert.equal(fpWrong('device.stat_rate', 'ecoflow_circuit_2_watts', 'ecoflow_circuit_1_lifetime_kwh'), 'w|device.stat_rate|ecoflow_circuit_2_watts|ecoflow_circuit_1_lifetime_kwh');
  assert.equal(fpDouble('ecoflow_pv_lifetime_kwh'), 'd|ecoflow_pv_lifetime_kwh');
  const prefs = (soc: string) => ({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: soc }], device_consumption: [{ stat_consumption: 'sensor.c1e', stat_rate: 'sensor.c2p' }] });
  const before = fps(run(prefs('sensor.floor'), REG));
  const after = fps(run(prefs('sensor.floor_renamed'), { ...REG, 'sensor.floor_renamed': P('ecoflow_backup_reserve_percent', 'sensor.floor_renamed') }));
  assert.deepEqual(after, before);
  for (const fp of before) assert.ok(!/wrong-entity|double-counted|sensor\./.test(fp), fp);
});

test('★★ catalog parity: every id Power publishes, the ledger series, and every accepted id is one of them', () => {
  const channels = Array.from({ length: SHP2_CIRCUIT_COUNT }, (_, i) => ({ ch: i + 1 }));
  assert.deepEqual([...catalog.uids], discoveryUniqueIds(channels));
  assert.ok(catalog.uids.has('ecoflow_circuit_12_watts') && catalog.uids.has('ecoflow_backup_pool'), 'every channel the panel can have, and the static tables');
  assert.deepEqual([...catalog.vendor.keys()], VENDOR_STAT_SERIES.map((s) => s.id));
  for (const [k, s] of Object.entries(SLOTS)) for (const a of s.accepted) assert.ok(catalog.uids.has(a) || catalog.vendor.has(a), `${k}: ${a}`);
  assert.equal(catalog.names.get('ecoflow_circuit_7_watts'), 'circuit 7 power');
});

test('★★ role coverage: every energy meter Power publishes is accepted somewhere, or listed as belonging nowhere', () => {
  const placed = new Set(Object.values(SLOTS).flatMap((s) => s.accepted));
  const meters = SENSORS.filter((s) => s.device_class === 'energy' && s.state_class === 'total_increasing').map((s) => s.unique_id);
  assert.deepEqual(meters.filter((u) => !placed.has(u)), [...NOT_IN_ENERGY]);
  assert.deepEqual(NOT_IN_ENERGY, ['ecoflow_grid_import_lifetime_kwh', 'ecoflow_battery_from_grid_lifetime_kwh', 'ecoflow_battery_from_solar_lifetime_kwh']);
  // the circuit counters are accepted per device entry
  const dev = run({ device_consumption: Array.from({ length: SHP2_CIRCUIT_COUNT }, (_, i) => ({ stat_consumption: `sensor.k${i + 1}` })) },
    Object.fromEntries(Array.from({ length: SHP2_CIRCUIT_COUNT }, (_, i) => [`sensor.k${i + 1}`, P(`ecoflow_circuit_${i + 1}_lifetime_kwh`)])));
  assert.deepEqual([dev.findings.length, dev.judged], [0, SHP2_CIRCUIT_COUNT]);
  for (const v of Object.values(LEDGER)) assert.ok(catalog.vendor.has(v));
});

test('★★ collectStatIds sends only valid entity ids, never a name, a type or an external statistic; sorted, each once', () => {
  const ids = collectStatIds({
    energy_sources: [{ type: 'grid', name: 'sensor.looks_like_one', stat_energy_from: 'sensor.b', stat_rate: 'sensor.a', entity_energy_price: 'sensor.b' }, { type: 'solar', stat_energy_from: LEDGER.solar, config_entry_solar_forecast: ['01JABCDEF'] }],
    device_consumption: [{ stat_consumption: 'sensor.c', included_in_stat: 'Sensor.Bad', name: 'x' }, { stat_consumption: 'sensor.bad__id' }],
  });
  assert.deepEqual(ids, ['sensor.a', 'sensor.b', 'sensor.c']);
});

test('★★ get_entries is asked in parts of at most 300 ids', () => {
  assert.equal(GET_ENTRIES_CHUNK, 300);
  const ids = Array.from({ length: 650 }, (_, i) => `sensor.d${String(i).padStart(3, '0')}`);
  const parts = chunkIds(ids);
  assert.deepEqual(parts.map((p) => p.length), [300, 300, 50]);
  assert.deepEqual(parts.flat(), ids);
  assert.deepEqual(chunkIds([]), []);
});

test('★★★ state matrix: ON stands through a failed attempt; OFF only fresh, latest ok, supported, all judged; else unknown', () => {
  const now = 100 * 3600_000;
  const bad = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] }, REG);
  const good = run({ energy_sources: [battery()] }, REG);
  const at = (ms: number, out: CheckOutput) => ({ atMs: ms, out });
  const S = (v: Parameters<typeof energySettingsStateFields>[0]) => energySettingsStateFields(v, now);
  assert.equal(S({ lastSuccess: at(now - 1000, bad), lastAttempt: { atMs: now, ok: false, failure: 'x' } }).energy_settings_problem, 'ON', 'findings stand through a failed attempt');
  const failed = S({ lastSuccess: at(now - 1000, good), lastAttempt: { atMs: now, ok: false, failure: 'The last check could not read Home Assistant (timeout)' } });
  assert.deepEqual([failed.energy_settings_problem, failed.energy_settings_reason], [null, 'The last check could not read Home Assistant (timeout)'], 'no OFF after a failed attempt');
  const stale = S({ lastSuccess: at(now - 14 * 3600_000, good), lastAttempt: { atMs: now - 14 * 3600_000, ok: true, failure: null } });
  assert.deepEqual([stale.energy_settings_problem, stale.energy_settings_reason], [null, 'The last completed check is more than 13 hours old']);
  assert.equal(S({ lastSuccess: at(now - 12.5 * 3600_000, good), lastAttempt: { atMs: now - 12.5 * 3600_000, ok: true, failure: null } }).energy_settings_problem, 'OFF', '12.5 h old is still fresh');
  assert.equal(STALE_MAX_MS, 13 * 3600_000);
  assert.equal(S({ lastSuccess: at(now - 14 * 3600_000, bad), lastAttempt: { atMs: now, ok: false, failure: 'x' } }).energy_settings_problem, null, 'stale findings do not stand');
  const before = S(null);
  assert.deepEqual([before.energy_settings_problem, before.energy_settings_reason, before.energy_settings_checked_at], [null, 'Not checked since the add-on started', null]);
  const blocked = S({ lastSuccess: null, lastAttempt: null, blocked: 'This check needs the add-on\'s Supervisor access' });
  assert.deepEqual([blocked.energy_settings_problem, blocked.energy_settings_reason], [null, 'This check needs the add-on\'s Supervisor access']);
  const on = S({ lastSuccess: at(now, bad), lastAttempt: { atMs: now, ok: true, failure: null } });
  assert.deepEqual(on, {
    energy_settings_problem: 'ON',
    energy_settings_reason: '1 problem with Power\'s entities in Home Assistant\'s Energy settings',
    energy_settings_problems: [{ code: 'wrong-entity', text: 'Home battery storage: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.' }],
    energy_settings_problem_count: 1,
    energy_settings_checked_at: new Date(now).toISOString(),
  });
  const many = { ...bad, findings: Array.from({ length: 30 }, (_, i) => ({ fp: `w|x|${i}`, code: 'wrong-entity' as const, text: `t${i}`, refs: [] })) };
  const st = S({ lastSuccess: at(now, many), lastAttempt: { atMs: now, ok: true, failure: null } });
  assert.equal(PROBLEMS_ATTR_MAX, 25);
  assert.equal(st.energy_settings_problems!.length, 25);
  assert.equal(st.energy_settings_problem_count, 30);
  assert.equal(st.energy_settings_reason, '30 problems with Power\'s entities in Home Assistant\'s Energy settings');
});

test('★★★ while the state is unknown the problems are the record\'s open ones, or null: never a fabricated 0 problems', () => {
  const now = 100 * 3600_000;
  const bad = run({ energy_sources: [{ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: 'sensor.floor' }] }, REG);
  const good = run({ energy_sources: [battery()] }, REG);
  const { 'sensor.pool': _pool, ...noPool } = REG;
  const held = run({ energy_sources: [battery()] }, noPool); // an id the reply left out
  assert.deepEqual(held.unjudged.map((u) => u.why), ['registry-missing']);
  const open = [{ code: 'wrong-entity', text: 'Home battery storage: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.' }];
  const P2 = (v: Parameters<typeof energySettingsStateFields>[0]) => { const f = energySettingsStateFields(v, now); return [f.energy_settings_problem, f.energy_settings_problems, f.energy_settings_problem_count]; };
  const ok = { atMs: now, ok: true, failure: null };
  const unknowns: Array<[string, Parameters<typeof energySettingsStateFields>[0]]> = [
    ['before the first check', { lastSuccess: null, lastAttempt: null }],
    ['a failed read after a clean check', { lastSuccess: { atMs: now - 1000, out: good }, lastAttempt: { atMs: now, ok: false, failure: 'x' } }],
    ['stale', { lastSuccess: { atMs: now - 14 * 3600_000, out: bad }, lastAttempt: { atMs: now - 14 * 3600_000, ok: true, failure: null } }],
    ['a hold', { lastSuccess: { atMs: now, out: held }, lastAttempt: ok }],
    ['outside the add-on', { lastSuccess: null, lastAttempt: null, blocked: 'This check needs the add-on\'s Supervisor access' }],
  ];
  for (const [why, v] of unknowns) {
    assert.deepEqual(P2(v), [null, null, null], `${why}, nothing open on the record: null, not 0`);
    assert.deepEqual(P2({ ...v!, open }), [null, open, 1], `${why}: the record's open problem is listed`);
  }
  assert.deepEqual(P2(null), [null, null, null]);
  // the record's list is capped like the check's, and counted whole
  const many = Array.from({ length: 30 }, (_, i) => ({ code: 'wrong-entity', text: `t${i}` }));
  const f = energySettingsStateFields({ lastSuccess: null, lastAttempt: null, open: many }, now);
  assert.deepEqual([f.energy_settings_problems!.length, f.energy_settings_problem_count], [25, 30]);
  // ON lists what the check found; OFF lists nothing (that check verified every open problem fixed)
  const other = [{ code: 'double-counted', text: 'from the record' }];
  assert.deepEqual(P2({ lastSuccess: { atMs: now, out: bad }, lastAttempt: ok, open: other }), ['ON', [{ code: bad.findings[0]!.code, text: bad.findings[0]!.text }], 1]);
  assert.deepEqual(P2({ lastSuccess: { atMs: now, out: good }, lastAttempt: ok, open: other }), ['OFF', [], 0]);
});

test('the Power device id comes only from the entities this reply shows are Power\'s', () => {
  // an ecoflow_ entity on a device no recognised Power entity shares is outside, even when it is the only reference
  const o = run({ energy_sources: [{ type: 'solar', stat_energy_from: 'sensor.old' }] }, { 'sensor.old': P('ecoflow_panel_ecoflow_pv_lifetime_kwh', 'sensor.old', POWER_DEVICE) });
  assert.deepEqual(o.unjudged, []);
});

test('★★★ the role table agrees with the Entities guide\'s wiring table, both ways', () => {
  const guide = readFileSync(resolve(ROOT, 'docs/guide/entities.md'), 'utf8');
  const start = guide.indexOf('| Section in Home Assistant |');
  assert.ok(start > 0, 'the wiring table');
  const rows = guide.slice(start, guide.indexOf('\n\n', start)).split('\n').slice(2);
  const SECTION: Array<[RegExp, string]> = [[/^\| Electricity grid/, 'grid'], [/^\| Solar panels/, 'solar'], [/^\| Home consumption/, 'home'], [/^\| Home battery storage/, 'battery'], [/^\| Individual electrical devices/, 'device']];
  const seen = new Set<string>();
  for (const row of rows) {
    const sec = SECTION.find(([re]) => re.test(row))?.[1];
    assert.ok(sec, `a wiring row this test knows: ${row.slice(0, 60)}`);
    seen.add(sec!);
    const ids = [...row.matchAll(/`(ecoflow_[a-z0-9_<>]+)`/g)].map((m) => m[1]!).filter((id) => id !== 'ecoflow_grid_price_now');
    const accepted = new Set(Object.entries(SLOTS).filter(([k]) => k.startsWith(`${sec}.`)).flatMap(([, s]) => s.accepted));
    if (sec === 'device') {
      assert.deepEqual(ids, ['ecoflow_circuit_<ch>_lifetime_kwh', 'ecoflow_circuit_<ch>_watts']);
      continue;
    }
    for (const id of ids) assert.ok(accepted.has(id), `the guide puts ${id} under ${sec}; the check accepts it there`);
    for (const id of accepted) if (!id.includes(':')) assert.ok(ids.includes(id), `the check accepts ${id} under ${sec}; the guide's row names it`);
  }
  assert.deepEqual([...seen].sort(), ['battery', 'device', 'grid', 'home', 'solar']);
  // the sensor's row, and the settings check paragraph
  assert.ok(guide.includes('| `binary_sensor.power_energy_settings_problem` | `ecoflow_energy_settings_problem` |'));
  assert.ok(guide.replace(/\s+/g, ' ').includes('New problems are named once in a notification, "Power: Energy settings", whatever `NOTIFY_CHANNEL` is set to.'));
});

test('★★ every NOTIFY_CHANNEL description says the check\'s card is created whatever it is set to', () => {
  const read = (p: string) => readFileSync(resolve(ROOT, p), 'utf8').replace(/\s+/g, ' ');
  assert.ok(read('ecoflow_panel/translations/en.yaml').includes('The Energy settings check\'\'s one-time card is created whatever this is set to.'));
  assert.ok(read('ecoflow_panel/translations/es.yaml').includes('La tarjeta única de la comprobación de los ajustes de Energía se crea con cualquier valor.'));
  assert.ok(read('docs/guide/options.md').includes('The Energy settings check\'s one-time notification is created whatever this is set to.'));
  assert.ok(read('ecoflow_panel/DOCS.md').includes('The Energy settings check\'s notification is not an alert and goes to the drawer whatever `NOTIFY_CHANNEL` is set to.'));
});
