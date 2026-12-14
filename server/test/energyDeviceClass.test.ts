import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SENSORS, BINARY_SENSORS, sensorDiscoveryConfig, auditDiscoveryTables, planCircuitDiscovery } from '../src/mqttDiscovery.js';

/**
 * Device class 'energy' is for the add-on's meters. Home Assistant 2026.12 lists, at the top of Settings >
 * Energy, every statistic that has a sum, whose state carries device_class 'energy' and whose unit class is
 * 'energy', and that the energy settings do not use yet (frontend 20261125.5, src/data/energy_suggestions.ts
 * computeEnergySuggestions: `deviceClass === "energy" && meta.unit_class === "energy"`), and offers each one as
 * a grid, solar, battery, home or device meter. PV Clipped Today and PV Curtailed Today are ESTIMATES of
 * energy the array did not deliver: added as solar they would count energy never produced. So they carry
 * no device class. Their statistics do not depend on it: the unit class comes from the unit alone when
 * there is no class (core 2026.12.2 sensor/recorder.py _get_unit_class: kWh -> EnergyConverter, 'energy'), the
 * sum from state_class 'total' (DEFAULT_STATISTICS), and the statistics metadata holds no device class, so
 * the existing rows continue and no repair is raised (_update_issues: state class kept, kWh convertible,
 * mean type NONE on both sides).
 */

/** The meters: counters that only rise. A literal: derived from SENSORS it would pass for any table. */
const METERS = [
  'ecoflow_pv_lifetime_kwh',
  'ecoflow_load_lifetime_kwh',
  'ecoflow_grid_import_lifetime_kwh',
  'ecoflow_grid_to_home_lifetime_kwh',
  'ecoflow_battery_charge_lifetime_kwh',
  'ecoflow_battery_discharge_lifetime_kwh',
  // v1.216.0 — the batteries' charge by source: counters that only rise, offered by Home Assistant as meters like the rest.
  'ecoflow_battery_from_grid_lifetime_kwh',
  'ecoflow_battery_from_solar_lifetime_kwh',
];
const ESTIMATES = [
  ['ecoflow_pv_clipped_kwh_today', 'pv_clipped_kwh_today'],
  ['ecoflow_pv_curtailment_kwh_today', 'pv_curtailment_kwh_today'],
] as const;
const ENERGY_UNITS = ['Wh', 'kWh', 'MWh'];

const circuits = [{ ch: 1, name: 'East Wing', linkCh: 3, linkMark: true }, { ch: 3, name: null, linkCh: 1, linkMark: true }, { ch: 7, name: 'Well Pump' }];

test('★★★ device_class energy is on the meters only: the lifetime counters, each a counter that only rises', () => {
  assert.deepEqual(SENSORS.filter((s) => s.device_class === 'energy').map((s) => s.unique_id), METERS);
  for (const id of METERS) {
    const s = SENSORS.find((x) => x.unique_id === id);
    assert.ok(s, id);
    assert.equal(s.state_class, 'total_increasing', id);
    assert.equal(s.unit_of_measurement, 'kWh', id);
    assert.equal(s.last_reset_value_template, undefined, `${id}: a meter has no cycle to reset`);
    assert.equal('expire_after' in sensorDiscoveryConfig(s), false, `${id}: an expiring meter gaps its statistics`);
    assert.deepEqual(auditDiscoveryTables([s], [], {}), [], `${id}: the energy-class rule (and every other) passes`);
  }
  assert.deepEqual(BINARY_SENSORS.filter((b) => b.device_class === 'energy').map((b) => b.unique_id), []);
});

test('★★★ PV Clipped Today and PV Curtailed Today: no device_class; kWh, total with a last_reset on their own day, the same icon (statistics continue)', () => {
  for (const [uid, key] of ESTIMATES) {
    const s = SENSORS.find((x) => x.unique_id === uid);
    assert.ok(s, uid);
    assert.equal(s.device_class, undefined, `${uid}: an estimate is not offered as an Energy dashboard meter`);
    assert.equal(s.unit_of_measurement, 'kWh', `${uid}: the unit gives the statistics their unit class; a unit outside the energy units raises units_changed`);
    assert.equal(s.state_class, 'total', `${uid}: the sum statistics continue; a measurement would change their mean type`);
    assert.equal(s.value_template, `{{ value_json.${key} }}`);
    assert.equal(s.last_reset_value_template, `{{ value_json.${key}_since }}`);
    assert.equal(s.icon, 'mdi:solar-power-variant-outline', `${uid}: the icon stays: without a class Home Assistant would show a generic one`);
    assert.equal(s.entity_category, undefined);
    const cfg = sensorDiscoveryConfig(s);
    assert.ok(!('device_class' in cfg), `${uid}: the published config carries no device_class key`);
    assert.ok(!JSON.stringify(cfg).includes('"device_class"'));
    assert.equal('expire_after' in cfg, false, `${uid}: an accumulating statistic does not expire`);
    assert.deepEqual(auditDiscoveryTables([s], [], {}), [], `${uid}: a kWh total with no class is coherent`);
  }
});

test('★★ the per-circuit energy counters stay energy-class meters; their power sensors carry no energy class', () => {
  const plan = planCircuitDiscovery('homeassistant', [], circuits);
  const energy = plan.publish.filter((p) => String(p.cfg.unique_id).endsWith('_lifetime_kwh'));
  assert.equal(energy.length, 3);
  for (const { cfg } of energy) {
    assert.equal(cfg.device_class, 'energy', String(cfg.unique_id));
    assert.equal(cfg.state_class, 'total_increasing', String(cfg.unique_id));
    assert.equal(cfg.unit_of_measurement, 'kWh', String(cfg.unique_id));
  }
  const power = plan.publish.filter((p) => String(p.cfg.unique_id).endsWith('_watts'));
  assert.equal(power.length, 3);
  for (const { cfg } of power) assert.equal(cfg.device_class, 'power', String(cfg.unique_id));
});

test('★★ Home Assistant\'s suggestion rule over every published config: exactly the meters, never the estimates', () => {
  // The Electricity half of computeEnergySuggestions (frontend 20261125.5) on what recorder/list_statistic_ids
  // reports for an MQTT sensor (core 2026.12.2 sensor/recorder.py): has_sum for total and total_increasing;
  // unit_class 'energy' for an energy unit, with or without a device class.
  const cfgs = [...SENSORS.map((s) => sensorDiscoveryConfig(s)), ...planCircuitDiscovery('homeassistant', [], circuits).publish.map((p) => p.cfg)];
  const hasSum = (c: Record<string, unknown>) => c.state_class === 'total' || c.state_class === 'total_increasing';
  const unitClass = (c: Record<string, unknown>) => (ENERGY_UNITS.includes(String(c.unit_of_measurement)) ? 'energy' : null);
  const suggested = cfgs.filter((c) => hasSum(c) && c.device_class === 'energy' && unitClass(c) === 'energy').map((c) => String(c.unique_id));
  assert.deepEqual(suggested.sort(), [...METERS, 'ecoflow_circuit_1_lifetime_kwh', 'ecoflow_circuit_3_lifetime_kwh', 'ecoflow_circuit_7_lifetime_kwh'].sort());
  for (const [uid] of ESTIMATES) {
    const c = cfgs.find((x) => x.unique_id === uid);
    assert.ok(c, uid);
    assert.ok(hasSum(c) && unitClass(c) === 'energy', `${uid}: still a kWh sum statistic`);
    assert.ok(!suggested.includes(uid), `${uid}: not offered as a meter`);
  }
});
