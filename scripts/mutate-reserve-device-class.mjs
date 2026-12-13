#!/usr/bin/env node
/**
 * mutate-reserve-device-class.mjs — committed harness for v1.213.4: device_class 'battery' on the
 * backup pool's state of charge only (server/src/mqttDiscovery.ts SENSORS).
 *
 * WHY COMMITTED: Home Assistant reads device_class 'battery' as the charge left in a battery. On the
 * reserve floor (a SETTING; the add-on writes 10-50 %) it listed a battery that never recharges in the
 * Maintenance dashboard, counted as a low one on the Home dashboard at 20 % or below, and fed the battery
 * triggers a second battery. One table cell puts it back, and nothing
 * else in the add-on reads the class.
 *
 *   node scripts/mutate-reserve-device-class.mjs
 *
 * ★ Anchor-asserted; a red subset baseline aborts; restores in a finally block and on
 *   SIGINT/SIGTERM/SIGHUP; refuses to start over a leftover mutant marker.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const MQ = resolve(SERVER, 'src/mqttDiscovery.ts');

const SUBSET = ['test/batteryDeviceClass.test.ts', 'test/discoveryInvariants.test.ts', 'test/mqttDiscovery.test.ts', 'test/nightChargeMqtt.test.ts'];

const FLOOR = "  { unique_id: 'ecoflow_backup_reserve_percent', name: 'Backup Reserve Floor', state_class: 'measurement', unit_of_measurement: '%', icon: 'mdi:battery-lock', entity_category: 'diagnostic', value_template: '{{ value_json.backup_reserve_percent }}' },";

const MUTANTS = [
  {
    id: 'RF-1. ★★★ the battery class is back on the reserve floor',
    file: MQ,
    find: FLOOR,
    to: FLOOR.replace("state_class: 'measurement'", "device_class: 'battery', state_class: 'measurement'") + ' /* MUTANT */',
    why: 'The floor lists in the Maintenance dashboard as a battery (a low one on the Home dashboard at 20 % or below), and the battery triggers aimed at the Power device read it as a second battery.',
  },
  {
    id: 'RF-2. ★★ a target in % is published as a battery level',
    file: MQ,
    find: "  { unique_id: 'ecoflow_night_charge_target_soc', name: 'Night-Charge Target SoC', state_class: 'measurement',",
    to: "  { unique_id: 'ecoflow_night_charge_target_soc', name: 'Night-Charge Target SoC', device_class: 'battery', state_class: 'measurement', /* MUTANT */",
    why: 'The same fault on another setting: a planned level read as the charge left.',
  },
  {
    id: 'RF-3. ★★★ the backup pool loses its battery class',
    file: MQ,
    find: "  { unique_id: 'ecoflow_backup_pool', name: 'Backup Pool', device_class: 'battery',",
    to: "  { unique_id: 'ecoflow_backup_pool', name: 'Backup Pool', /* MUTANT */",
    why: "The one real state of charge drops out of the Energy dashboard's state-of-charge picker, the Maintenance dashboard and the device page's battery.",
  },
  {
    id: 'RF-4. ★ the floor loses its icon',
    file: MQ,
    find: FLOOR,
    to: FLOOR.replace(" icon: 'mdi:battery-lock',", '') + ' /* MUTANT */',
    why: 'Without the class, Home Assistant would show a generic icon: the explicit one is what keeps it a battery lock.',
  },
  {
    id: 'RF-5. ★★ the floor loses its state class',
    file: MQ,
    find: FLOOR,
    to: FLOOR.replace(" state_class: 'measurement',", '') + ' /* MUTANT */',
    why: "The floor's long-term statistics stop: they follow the state class, not the device class.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-reserve-device-class', mutants: MUTANTS, subset: SUBSET, root: REPO });
