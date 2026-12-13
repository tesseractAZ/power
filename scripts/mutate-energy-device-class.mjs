#!/usr/bin/env node
/**
 * mutate-energy-device-class.mjs — committed harness: device_class 'energy' on the add-on's meters only
 * (server/src/mqttDiscovery.ts SENSORS, planCircuitDiscovery, auditDiscoveryTables).
 *
 * WHY COMMITTED: Home Assistant 2026.12 offers every sensor with device_class 'energy' and a sum statistic as
 * a meter to add to the Energy dashboard (Settings > Energy, for every admin user until each dismisses it).
 * PV Clipped Today and PV Curtailed Today are estimates of energy the array did not deliver; added as solar
 * they count energy never produced. One table cell puts the class back, and nothing else in the add-on reads
 * it. The fix must not overreach either: the class dropped from a real meter takes it out of the suggestions
 * and makes Home Assistant's energy check reject it where it is already wired; the unit or the state class
 * changed instead breaks the statistics the class never carried. The audit rule that holds the class to the
 * meters must fire on every revisable total, with or without a last_reset.
 *
 *   node scripts/mutate-energy-device-class.mjs
 *
 * ★ Anchor-asserted; each mutant must typecheck; a red subset baseline aborts; the real tree is never
 *   written (each mutant runs in its own copy, scripts/lib/mutateParallel.mjs).
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const MQ = resolve(SERVER, 'src/mqttDiscovery.ts');

const SUBSET = ['test/energyDeviceClass.test.ts', 'test/dailyFigureTotal.test.ts', 'test/discoveryInvariants.test.ts', 'test/mqttDiscovery.test.ts'];

const CLIPPED = "  { unique_id: 'ecoflow_pv_clipped_kwh_today', name: 'PV Clipped Today', state_class: 'total', unit_of_measurement: 'kWh', icon: 'mdi:solar-power-variant-outline',";
const CURTAILED = "  { unique_id: 'ecoflow_pv_curtailment_kwh_today', name: 'PV Curtailed Today', state_class: 'total', unit_of_measurement: 'kWh', icon: 'mdi:solar-power-variant-outline',";
const RULE = "    if (dc === 'energy' && sc !== 'total_increasing') {";
const RULE_ADD = "      add(unique_id, 'energy-class-needs-total-increasing', `device_class 'energy' makes Home Assistant offer the sensor as an Energy dashboard meter; only a counter that only rises (total_increasing) is one, got '${sc ?? 'none'}'`);";

const MUTANTS = [
  {
    id: 'EC-1. ★★★ PV Clipped Today is an energy-class sensor again',
    file: MQ,
    find: CLIPPED,
    to: CLIPPED.replace("name: 'PV Clipped Today', ", "name: 'PV Clipped Today', device_class: 'energy', ") + ' /* MUTANT */',
    why: 'Every admin user is offered an estimate as a meter in Settings > Energy; added as solar it counts energy never produced.',
  },
  {
    id: 'EC-2. ★★★ PV Curtailed Today is an energy-class sensor again',
    file: MQ,
    find: CURTAILED,
    to: CURTAILED.replace("name: 'PV Curtailed Today', ", "name: 'PV Curtailed Today', device_class: 'energy', ") + ' /* MUTANT */',
    why: 'The same fault on the other estimate.',
  },
  {
    id: 'EC-3. ★★★ the audit rule reports nothing (its violation is deleted)',
    file: MQ,
    find: RULE_ADD,
    to: '      /* MUTANT: no violation added */',
    why: 'The next estimate published with the class passes the table audit: the rule is the mechanism, the comment above it is not.',
  },
  {
    id: 'EC-4. ★★ the audit rule accepts a revisable total (the half-fix)',
    file: MQ,
    find: RULE,
    to: "    if (dc === 'energy' && sc !== 'total_increasing' && sc !== 'total') { /* MUTANT */",
    why: "device_class 'energy' is only allowed total or total_increasing, so excluding 'total' leaves a rule that never fires on a sensor the state-class table accepts.",
  },
  {
    id: 'EC-5. ★★ Home Consumption loses the class too (the fix overreaches)',
    file: MQ,
    find: "  { unique_id: 'ecoflow_load_lifetime_kwh', name: 'Home Consumption', device_class: 'energy',",
    to: "  { unique_id: 'ecoflow_load_lifetime_kwh', name: 'Home Consumption', /* MUTANT */",
    why: "A real meter leaves the suggestions, and Home Assistant's energy check rejects it as the home meter (entity_unexpected_device_class).",
  },
  {
    id: 'EC-6. ★★ the circuit energy counters lose the class',
    file: MQ,
    find: "          device_class: 'energy',\n          state_class: 'total_increasing',\n          unit_of_measurement: 'kWh',",
    to: "          state_class: 'total_increasing',\n          unit_of_measurement: 'kWh', /* MUTANT */",
    why: 'Every circuit wired as an individual device fails the energy check, and an unwired one is no longer suggested.',
  },
  {
    id: 'EC-7. ★★ PV Curtailed Today marks the estimate in its unit instead',
    file: MQ,
    find: CURTAILED,
    to: CURTAILED.replace("unit_of_measurement: 'kWh'", "unit_of_measurement: 'kWh (est.)'") + ' /* MUTANT */',
    why: 'A unit outside the energy units: Home Assistant raises units_changed and suppresses the statistics compiled in kWh.',
  },
  {
    id: 'EC-8. ★★ PV Clipped Today becomes a measurement instead',
    file: MQ,
    find: CLIPPED,
    to: CLIPPED.replace("state_class: 'total'", "state_class: 'measurement'") + ' /* MUTANT */',
    why: "Home Assistant's MQTT schema refuses a last_reset template on any state class but total: the update is rejected and an existing entity keeps its old config (energy class included); a fresh install never creates it. The class was never what made it a meter.",
  },
  {
    id: 'EC-9. ★ PV Clipped Today loses its icon',
    file: MQ,
    find: CLIPPED,
    to: CLIPPED.replace(" icon: 'mdi:solar-power-variant-outline',", '') + ' /* MUTANT */',
    why: 'With no class, Home Assistant would show a generic icon: the explicit one keeps it a solar figure.',
  },
  {
    id: 'EC-10. ★★ the audit rule fires only on a total with a last_reset',
    file: MQ,
    find: RULE,
    to: "    if (dc === 'energy' && sc !== 'total_increasing' && (s.last_reset_value_template ?? '').trim()) { /* MUTANT */",
    why: 'An energy-class total with no last_reset (a revisable estimate with no cycle) passes the audit and is offered as a meter.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-energy-device-class', mutants: MUTANTS, subset: SUBSET, root: REPO, typecheck: true });
