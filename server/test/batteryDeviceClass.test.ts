import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SENSORS, BINARY_SENSORS, sensorDiscoveryConfig, auditDiscoveryTables } from '../src/mqttDiscovery.js';

/**
 * The reserve floor is a setting, not a charge level. Home Assistant reads device_class 'battery' as
 * "percentage of battery that is left" (core sensor/const.py SensorDeviceClass.BATTERY, 2026.12.2), and
 * three consumers act on that class alone, diagnostics included:
 *   - the Maintenance dashboard lists every battery-class sensor, and the Home dashboard's maintenance
 *     summary counts one at or below 20 % as a low battery (frontend 20261125.5, LOW_BATTERY_THRESHOLD);
 *   - the battery triggers and condition (level_changed, level_crossed_threshold, is_level) take every
 *     battery-class sensor a device, area or label target expands to (core battery/trigger.py,
 *     primary_entities_only=False), and one whose target is the floor itself no longer reads it;
 *   - the device page shows the first battery-class sensor by name as the device's battery
 *     (findBatteryEntity): Backup Pool sorts first unless it is renamed.
 * So only a state of charge carries the class. Statistics do not depend on it: they follow state_class
 * and unit (mean_type ARITHMETIC, unit_class 'unitless' for '%' with or without the class), so the floor
 * keeps both and its long-term statistics continue.
 */
const FLOOR = 'ecoflow_backup_reserve_percent';

test('★★ device_class battery is on the backup pool\'s state of charge only', () => {
  const battery = SENSORS.filter((s) => s.device_class === 'battery').map((s) => s.unique_id);
  assert.deepEqual(battery, ['ecoflow_backup_pool'], 'a reserve, target or limit in % is not a charge level');
  assert.deepEqual(BINARY_SENSORS.filter((b) => b.device_class === 'battery' || b.device_class === 'battery_charging').map((b) => b.unique_id), []);
});

test('★★ the reserve floor: no device_class, the same icon, unit, state_class and category (statistics continue)', () => {
  const floor = SENSORS.find((s) => s.unique_id === FLOOR);
  assert.ok(floor, FLOOR);
  assert.equal(floor.device_class, undefined);
  assert.equal(floor.icon, 'mdi:battery-lock', 'the icon stays: without the class HA would show a generic one');
  assert.equal(floor.unit_of_measurement, '%');
  assert.equal(floor.state_class, 'measurement');
  assert.equal(floor.entity_category, 'diagnostic');
  assert.equal(floor.value_template, '{{ value_json.backup_reserve_percent }}');
  const cfg = sensorDiscoveryConfig(floor);
  assert.ok(!('device_class' in cfg), 'the published config carries no device_class key');
  assert.ok(!JSON.stringify(cfg).includes('"device_class"'));
  assert.deepEqual(auditDiscoveryTables([floor], [], {}), [], 'a % measurement with no class is coherent');
});
