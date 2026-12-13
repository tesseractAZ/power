import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  SENSORS,
  BINARY_SENSORS,
  legacyUniqueIdsFor,
  MQTT_DISCOVERY_DEDUP_VERSION,
  planCircuitDiscovery,
  commandTopicToPriority,
  parseAlertSwitchCommand,
  alertSwitchCommandTopic,
  alertSwitchStateTopic,
  sensorDiscoveryConfig,
  MIDDAY_CHARGE_ATTRIBUTES_TEMPLATE,
  DEVICE_INFO,
  MAINTENANCE_ATTRIBUTES_TEMPLATE,
  MAINTENANCE_END_ALL_TOPIC,
  isMaintenanceEndAllCommand,
  maintenanceStateFields,
} from '../src/mqttDiscovery.js';
import { middayChargeStateFields } from '../src/middayShadow.js';
import { ALARM_PRIORITY_ORDER } from '../src/alertPriority.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * Regression tests for the MQTT-discovery unique_id catalog
 * (`mqttDiscovery.ts`).
 *
 * Background: HA's MQTT discovery is keyed entirely on `unique_id`. A
 * duplicate in our SENSORS list silently publishes one entity twice
 * (last write wins on retained config but the registry stays
 * inconsistent). A unique_id that collides between a sensor and a
 * binary_sensor creates an even messier registry entry. These tests
 * pin both invariants so a future refactor can't reintroduce the
 * `ecoflow_panel_ecoflow_*` duplicate cascade that landed in HA via
 * the legacy scheme.
 */

test('mqtt-discovery: every SENSORS unique_id is unique', () => {
  const seen = new Set<string>();
  for (const s of SENSORS) {
    assert.ok(
      !seen.has(s.unique_id),
      `duplicate sensor unique_id: ${s.unique_id} (each metric must publish exactly one entity)`,
    );
    seen.add(s.unique_id);
  }
  assert.equal(seen.size, SENSORS.length);
});

test('mqtt-discovery: every BINARY_SENSORS unique_id is unique', () => {
  const seen = new Set<string>();
  for (const s of BINARY_SENSORS) {
    assert.ok(!seen.has(s.unique_id), `duplicate binary_sensor unique_id: ${s.unique_id}`);
    seen.add(s.unique_id);
  }
  assert.equal(seen.size, BINARY_SENSORS.length);
});

test('mqtt-discovery: no unique_id appears in BOTH SENSORS and BINARY_SENSORS', () => {
  const sensorIds = new Set(SENSORS.map((s) => s.unique_id));
  for (const b of BINARY_SENSORS) {
    assert.ok(
      !sensorIds.has(b.unique_id),
      `unique_id "${b.unique_id}" is registered as both sensor and binary_sensor — HA will reject one`,
    );
  }
});

test('mqtt-discovery: every SENSORS unique_id is the canonical ecoflow_* scheme (no double prefix)', () => {
  for (const s of SENSORS) {
    assert.ok(
      s.unique_id.startsWith('ecoflow_'),
      `unique_id "${s.unique_id}" does not start with the canonical ecoflow_ prefix`,
    );
    assert.ok(
      !s.unique_id.startsWith('ecoflow_panel_ecoflow_'),
      `unique_id "${s.unique_id}" uses the deprecated double-prefix scheme — keep only "ecoflow_*"`,
    );
  }
});

test('mqtt-discovery: every value_template references a value_json field name', () => {
  // Indirect duplicate guard — if two sensors point at the same JSON
  // field via different unique_ids, that's the same flavor of bug
  // (two entities echoing one metric). Allow one explicit boolean
  // wrapper for off_grid; everything else must be a 1:1 mapping.
  const fields = new Set<string>();
  for (const s of SENSORS) {
    const m = s.value_template.match(/value_json\.(\w+)/);
    assert.ok(m, `sensor ${s.unique_id} has no value_json.<field> reference`);
    const field = m[1];
    assert.ok(
      !fields.has(field),
      `sensor ${s.unique_id} reads value_json.${field} which is already wired to another sensor — duplicate metric`,
    );
    fields.add(field);
  }
});

test('legacyUniqueIdsFor: generates the double-prefix form for a canonical uid', () => {
  assert.deepEqual(legacyUniqueIdsFor('ecoflow_pv_lifetime_kwh'), [
    'ecoflow_panel_ecoflow_pv_lifetime_kwh',
  ]);
  assert.deepEqual(legacyUniqueIdsFor('ecoflow_off_grid'), [
    'ecoflow_panel_ecoflow_off_grid',
  ]);
});

test('legacyUniqueIdsFor: never returns the input uid (would clear the live entity)', () => {
  for (const s of SENSORS) {
    const legacy = legacyUniqueIdsFor(s.unique_id);
    assert.ok(
      !legacy.includes(s.unique_id),
      `legacyUniqueIdsFor returned the current uid "${s.unique_id}" — would self-clear`,
    );
  }
  for (const s of BINARY_SENSORS) {
    const legacy = legacyUniqueIdsFor(s.unique_id);
    assert.ok(
      !legacy.includes(s.unique_id),
      `legacyUniqueIdsFor returned the current uid "${s.unique_id}" — would self-clear`,
    );
  }
});

test('legacyUniqueIdsFor: also handles uids that already start with ecoflow_panel_ safely', () => {
  // `ecoflow_panel_load_watts` is a real current uid in SENSORS; its
  // legacy form is `ecoflow_panel_ecoflow_panel_load_watts`. The
  // prepended form is strictly longer than the input, so this can
  // never collide with the live entity.
  assert.deepEqual(legacyUniqueIdsFor('ecoflow_panel_load_watts'), [
    'ecoflow_panel_ecoflow_panel_load_watts',
  ]);
});

test('mqtt-discovery: dedup version is exposed for the once-only gate', () => {
  assert.equal(typeof MQTT_DISCOVERY_DEDUP_VERSION, 'number');
  assert.ok(MQTT_DISCOVERY_DEDUP_VERSION >= 1);
});

/**
 * v0.9.69 — Pin MQTT v5 on every mqtt.connect() call in the codebase.
 *
 * HA Core 2026.x deprecates v3.1.1 to its broker and will drop support
 * in 2027.1.0. The npm `mqtt` library defaults to v3.1.1 when
 * `protocolVersion` is unset, which means a silent regression to v3.1.1
 * is a one-deletion-away failure mode. These tests source-grep every
 * file that calls `mqtt.connect` and assert the explicit v5 opt-in is
 * present.
 *
 * Source-grep style (not a runtime mock) is deliberate: it tests the
 * one thing that matters (the wire-level protocol we send to the
 * broker) without coupling to the connection-options shape or
 * requiring an mqtt-mocking layer. If you add a new `mqtt.connect`
 * call, add the file to MQTT_SOURCE_FILES below — the test will fail
 * fast if you forget the protocolVersion.
 */
const MQTT_SOURCE_FILES = [
  '../src/mqttDiscovery.ts',  // HA Discovery → core-mosquitto
  '../src/ecoflow/mqtt.ts',   // EcoFlow Cloud → mqtt-e.ecoflow.com
];

for (const relPath of MQTT_SOURCE_FILES) {
  test(`mqtt v5: ${relPath} sets protocolVersion: 5 on mqtt.connect`, () => {
    const src = readFileSync(resolve(__dirname, relPath), 'utf8');
    // Confirm there's actually an mqtt.connect call we'd care about.
    assert.ok(
      /mqtt\.connect\(/.test(src),
      `${relPath} has no mqtt.connect() — remove it from MQTT_SOURCE_FILES or restore the call`,
    );
    // Confirm protocolVersion: 5 is present. Whitespace-tolerant regex
    // so we don't break on Prettier reformat.
    assert.ok(
      /protocolVersion\s*:\s*5\b/.test(src),
      `${relPath} calls mqtt.connect but does not set protocolVersion: 5 — npm 'mqtt' defaults to v3.1.1 which HA deprecates in 2027.1.0`,
    );
    // Belt-and-suspenders: explicitly reject any protocolVersion that
    // isn't 5. Catches typos like `protocolVersion: 4`.
    const allMatches = [...src.matchAll(/protocolVersion\s*:\s*(\d+)/g)];
    for (const m of allMatches) {
      assert.equal(
        m[1],
        '5',
        `${relPath} sets protocolVersion: ${m[1]} — only v5 is allowed`,
      );
    }
  });
}

/**
 * v0.15.1 — Per-SHP2-circuit discovery planner (`planCircuitDiscovery`).
 *
 * Background: the per-circuit Energy-Dashboard sensors used to be published
 * exactly once, inside the MQTT `connect` handler, gated on the SHP2 circuit
 * list already being present in the in-memory snapshot at that instant. Because
 * the first device poll is fire-and-forget, a boot where the broker connect won
 * the race against the first poll published ZERO of the 12 per-circuit configs
 * and never retried (observed on the post-migration boot). The publish/skip/
 * clear decision now lives in this pure function, driven by the recurring state
 * loop. These tests pin: (1) a fresh set publishes everything, (2) an unchanged
 * set yields a stable signature so the caller can no-op, (3) a changed set gets
 * a new signature and clears configs for circuits that disappeared.
 */

const PREFIX = 'homeassistant';

/**
 * v1.141.0 — `publish` now carries TWO configs per channel (energy + power), so
 * these assertions select by kind rather than by index. Indexing into a mixed
 * list would silently assert about the wrong entity the next time the order or
 * the count changes.
 */
type CircuitCfg = { topic: string; cfg: Record<string, unknown> };
const energyCfgs = (plan: { publish: CircuitCfg[] }) =>
  plan.publish.filter((p) => String(p.cfg.unique_id).endsWith('_lifetime_kwh'));
const powerCfgs = (plan: { publish: CircuitCfg[] }) =>
  plan.publish.filter((p) => String(p.cfg.unique_id).endsWith('_watts'));

test('planCircuitDiscovery: fresh set publishes one well-formed config per circuit, clears none', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'Kitchen' },
    { ch: 2, name: 'EVSE' },
  ]);
  assert.equal(plan.clear.length, 0, 'nothing to clear on a fresh publish');
  assert.equal(energyCfgs(plan).length, 2, 'one energy config per circuit');
  assert.equal(powerCfgs(plan).length, 2, 'and one power config per circuit');
  const first = energyCfgs(plan)[0];
  assert.equal(first.topic, 'homeassistant/sensor/ecoflow_circuit_1_lifetime_kwh/config');
  assert.equal(first.cfg.unique_id, 'ecoflow_circuit_1_lifetime_kwh');
  assert.equal(first.cfg.name, 'Kitchen Energy');
  assert.equal(first.cfg.device_class, 'energy');
  assert.equal(first.cfg.state_class, 'total_increasing'); // → no expire_after, never goes unavailable
  assert.equal(first.cfg.value_template, '{{ value_json.circuit_1_lifetime_kwh }}');
  assert.ok(first.cfg.device, 'every config carries the shared device block so entities group together');
  // v0.52.0 — guard the shared AVAILABILITY_BASE triple so a future drop of a base
  // key fails CI (the circuit site is one of the four ...AVAILABILITY_BASE spreads).
  assert.equal(first.cfg.availability_topic, 'ecoflow_panel/availability');
  assert.equal(first.cfg.payload_available, 'online');
  assert.equal(first.cfg.payload_not_available, 'offline');
});

test('planCircuitDiscovery: unnamed circuit falls back to "Circuit N"', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [{ ch: 7 }]);
  assert.equal(energyCfgs(plan)[0].cfg.name, 'Circuit 7 Energy');
});

test('planCircuitDiscovery: identical circuit set → identical signature (caller no-ops, no churn)', () => {
  const circuits = [{ ch: 1, name: 'A' }, { ch: 2, name: 'B' }];
  const a = planCircuitDiscovery(PREFIX, [], circuits);
  const b = planCircuitDiscovery(PREFIX, [1, 2], circuits);
  assert.equal(a.sig, b.sig, 'same channels+names produce the same change-latch key');
  assert.equal(b.clear.length, 0, 'no orphans when the set is unchanged');
});

test('planCircuitDiscovery: a renamed circuit changes the signature (re-publishes the friendly name)', () => {
  const before = planCircuitDiscovery(PREFIX, [], [{ ch: 1, name: 'Old Name' }]);
  const after = planCircuitDiscovery(PREFIX, [1], [{ ch: 1, name: 'New Name' }]);
  assert.notEqual(before.sig, after.sig, 'a rename must re-assert the config');
  assert.equal(energyCfgs(after)[0].cfg.name, 'New Name Energy');
});

test('planCircuitDiscovery: a removed circuit is cleared and the signature changes', () => {
  const plan = planCircuitDiscovery(PREFIX, [1, 2, 3], [
    { ch: 1, name: 'A' },
    { ch: 2, name: 'B' },
  ]);
  assert.deepEqual(plan.clear, [
    'homeassistant/sensor/ecoflow_circuit_3_lifetime_kwh/config',
    'homeassistant/sensor/ecoflow_circuit_3_watts/config',
  ], 'BOTH topics — miss one and an orphaned retained config sits on the broker forever');
  assert.equal(energyCfgs(plan).length, 2, 'remaining circuits still published');
  const prev = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'A' }, { ch: 2, name: 'B' }, { ch: 3, name: 'C' },
  ]);
  assert.notEqual(plan.sig, prev.sig, 'dropping a circuit changes the latch key');
});

/* v1.65.0 — split-phase leg naming. The SHP2 stores the user-set name on the
 * PRIMARY (lower) channel only, so naming each leg from its own channel put
 * "EcoFlow Circuit 3 Energy" in the Energy Dashboard for every secondary. */

test('planCircuitDiscovery: a split-phase secondary is named from its PAIR, not its own blank channel', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'East Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: 'Circuit 3', linkCh: 1, linkMark: true },
  ]);
  const byCh = Object.fromEntries(energyCfgs(plan).map((p, i) => [i === 0 ? 1 : 3, p.cfg.name]));
  assert.equal(byCh[1], 'East Wing L1 Energy');
  assert.equal(byCh[3], 'East Wing L2 Energy', 'secondary inherits the primary name');
});

test('planCircuitDiscovery: leg suffix follows CHANNEL ORDER, not array order', () => {
  // Same pair, secondary listed first — L1/L2 must still track min/max channel.
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 8, name: 'Circuit 8', linkCh: 6, linkMark: true },
    { ch: 6, name: 'West Air conditioner', linkCh: 8, linkMark: true },
  ]);
  assert.equal(energyCfgs(plan)[0].cfg.name, 'West Air conditioner L2 Energy', 'ch8 is the higher leg');
  assert.equal(energyCfgs(plan)[1].cfg.name, 'West Air conditioner L1 Energy', 'ch6 is the primary');
});

test('planCircuitDiscovery: an UNPAIRED circuit keeps its own name with no leg suffix', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 5, name: 'Well Pump' },
    { ch: 9, name: 'Shed', linkCh: 11, linkMark: false }, // linkCh set but not marked → not a pair
  ]);
  assert.equal(energyCfgs(plan)[0].cfg.name, 'Well Pump Energy');
  assert.equal(energyCfgs(plan)[1].cfg.name, 'Shed Energy', 'linkMark false ⇒ not split-phase');
});

test('planCircuitDiscovery: an unnamed PRIMARY still yields a stable pair label', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 2, linkCh: 4, linkMark: true },
    { ch: 4, name: 'Circuit 4', linkCh: 2, linkMark: true },
  ]);
  assert.equal(energyCfgs(plan)[0].cfg.name, 'Circuit 2 L1 Energy');
  assert.equal(energyCfgs(plan)[1].cfg.name, 'Circuit 2 L2 Energy');
});

test('planCircuitDiscovery: the latch key is built from the DERIVED name, so the leg rename actually republishes', () => {
  // THE REGRESSION THIS GUARDS: a secondary's raw `chName` is "Circuit 3"
  // before AND after this feature. A sig over raw names would be byte-identical
  // across the change, the caller would no-op on the latch, and the rename would
  // never reach HA. Pairing the channels MUST move the signature.
  const unpaired = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'East Wing' },
    { ch: 3, name: 'Circuit 3' },
  ]);
  const paired = planCircuitDiscovery(PREFIX, [1, 3], [
    { ch: 1, name: 'East Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: 'Circuit 3', linkCh: 1, linkMark: true },
  ]);
  assert.notEqual(unpaired.sig, paired.sig, 'derived-name change must move the latch key');
  assert.ok(paired.sig.includes('East Wing L2'), 'sig carries the derived label');
});

test('planCircuitDiscovery: renaming the PRIMARY relabels BOTH legs and moves the latch key', () => {
  const before = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'East Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: 'Circuit 3', linkCh: 1, linkMark: true },
  ]);
  const after = planCircuitDiscovery(PREFIX, [1, 3], [
    { ch: 1, name: 'Guest Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: 'Circuit 3', linkCh: 1, linkMark: true },
  ]);
  assert.notEqual(before.sig, after.sig);
  assert.equal(energyCfgs(after)[0].cfg.name, 'Guest Wing L1 Energy');
  assert.equal(energyCfgs(after)[1].cfg.name, 'Guest Wing L2 Energy', 'secondary follows the rename');
});

test('planCircuitDiscovery: leg naming does NOT touch unique_id or value_template (entity_id + statistics survive)', () => {
  const plan = planCircuitDiscovery(PREFIX, [], [
    { ch: 1, name: 'East Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: 'Circuit 3', linkCh: 1, linkMark: true },
  ]);
  const secondary = energyCfgs(plan)[1];
  assert.equal(secondary.cfg.unique_id, 'ecoflow_circuit_3_lifetime_kwh', 'unique_id stays keyed to the CHANNEL');
  assert.equal(secondary.topic, 'homeassistant/sensor/ecoflow_circuit_3_lifetime_kwh/config');
  assert.equal(secondary.cfg.value_template, '{{ value_json.circuit_3_lifetime_kwh }}');
});

test('planCircuitDiscovery: empty circuit list publishes nothing and clears all previously-published channels', () => {
  const plan = planCircuitDiscovery(PREFIX, [4, 5], []);
  assert.equal(plan.sig, '', 'no circuits → empty signature');
  assert.equal(plan.publish.length, 0);
  assert.deepEqual(plan.clear, [
    'homeassistant/sensor/ecoflow_circuit_4_lifetime_kwh/config',
    'homeassistant/sensor/ecoflow_circuit_4_watts/config',
    'homeassistant/sensor/ecoflow_circuit_5_lifetime_kwh/config',
    'homeassistant/sensor/ecoflow_circuit_5_watts/config',
  ], 'both topics per departed channel');
});

/**
 * v0.15.3 — buildState ↔ SENSORS contract guard.
 *
 * Background: HA's MQTT discovery is keyed on `value_template` strings, which are
 * opaque to the type system. The five pv_curtailment_* sensors (v0.9.77)
 * referenced `value_json.*` keys that buildState() never emitted — so they sat at
 * "unknown" for months and logged a template warning on every publish. This test
 * statically asserts every `value_json.X` a sensor references is actually a key
 * buildState (or the advisoryStateFields spread) returns, so the next forgotten
 * wiring fails CI instead of silently shipping a dead entity.
 */
test('mqtt-discovery: every value_json key a sensor references is emitted by buildState', () => {
  const __dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(__dir, '../src/mqttDiscovery.ts'), 'utf8');
  const advisorSrc = readFileSync(resolve(__dir, '../src/loadShedAdvisor.ts'), 'utf8');

  // Referenced keys, excluding the dynamically-published per-circuit family
  // (circuit_<n>_lifetime_kwh, emitted via an Object.fromEntries spread).
  const referenced = [...new Set([...src.matchAll(/value_json\.([a-z0-9_]+)/g)].map((m) => m[1]))]
    .filter((k) => !k.startsWith('circuit_'));

  // Emitted keys: property names inside buildState()'s state literal (v1.178.0: the literal
  // is bound to `state` and returned through withholdUnready, which only nulls values) …
  const bsStart = src.indexOf('const buildState');
  const retStart = src.indexOf('const state: Record<string, unknown> = {', bsStart);
  const retEnd = src.indexOf('\n    };', retStart);
  assert.ok(bsStart >= 0 && retStart > bsStart && retEnd > retStart, 'could not locate buildState return block');
  const emitted = new Set(
    [...src.slice(retStart, retEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)].map((m) => m[1]),
  );
  // … plus the keys spread in from advisoryStateFields().
  const advStart = advisorSrc.indexOf('return {', advisorSrc.indexOf('function advisoryStateFields'));
  const advEnd = advisorSrc.indexOf('};', advStart);
  for (const m of advisorSrc.slice(advStart, advEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
  // … plus the keys spread in from systemOutageFields() (alerts.ts, v1.14.0 —
  // the outage tiles are single-sourced with /api/ha-state).
  const alertsSrc = readFileSync(resolve(__dir, '../src/alerts.ts'), 'utf8');
  const sofStart = alertsSrc.indexOf('return {', alertsSrc.indexOf('export function systemOutageFields'));
  const sofEnd = alertsSrc.indexOf('};', sofStart);
  assert.ok(sofStart > 0 && sofEnd > sofStart, 'could not locate systemOutageFields return block');
  for (const m of alertsSrc.slice(sofStart, sofEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);

  // … plus the keys spread in from nightChargeStateFields() (nightChargeAdvisor.ts,
  // v1.38.0) and nightChargeGateFields() (nightChargeGate.ts) — the night-charge
  // advisory tiles, single-sourced with /api/ha-state exactly like the two above.
  const ncSrc = readFileSync(resolve(__dir, '../src/nightChargeAdvisor.ts'), 'utf8');
  const ncStart = ncSrc.indexOf('return {', ncSrc.indexOf('function nightChargeStateFields'));
  const ncEnd = ncSrc.indexOf('};', ncStart);
  assert.ok(ncStart > 0 && ncEnd > ncStart, 'could not locate nightChargeStateFields return block');
  for (const m of ncSrc.slice(ncStart, ncEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
  const gateSrc = readFileSync(resolve(__dir, '../src/nightChargeGate.ts'), 'utf8');
  // nightChargeGateFields has two return literals (null-guard + the live path);
  // harvest BOTH so a key emitted on only one branch still counts.
  let gStart = gateSrc.indexOf('return {', gateSrc.indexOf('function nightChargeGateFields'));
  assert.ok(gStart > 0, 'could not locate nightChargeGateFields return block');
  while (gStart > 0) {
    const gEnd = gateSrc.indexOf('};', gStart);
    for (const m of gateSrc.slice(gStart, gEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
    gStart = gateSrc.indexOf('return {', gEnd);
  }

  // v1.189.0 (R4) — … plus nightChargeRoleFields() (nightChargeAdvisor.ts) and
  // middayChargeStateFields() (middayShadow.ts): the overnight window's role and the winter mid-day
  // charge, spread in beside the night-charge fields and in /api/ha-state alike.
  const roleStart = ncSrc.indexOf('return {', ncSrc.indexOf('function nightChargeRoleFields'));
  assert.ok(roleStart > 0, 'could not locate nightChargeRoleFields return block');
  for (const m of ncSrc.slice(roleStart, ncSrc.indexOf('};', roleStart)).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
  assert.ok(src.includes('...nightChargeRoleFields(getLatestNightChargePlan()),'), 'buildState spreads the role field');
  const mdSrc = readFileSync(resolve(__dir, '../src/middayShadow.ts'), 'utf8');
  let mStart = mdSrc.indexOf('return {', mdSrc.indexOf('export function middayChargeStateFields'));
  assert.ok(mStart > 0, 'could not locate middayChargeStateFields return block');
  for (let i = 0; i < 2 && mStart > 0; i++) {
    const mEnd = mdSrc.indexOf('};', mStart);
    for (const m of mdSrc.slice(mStart, mEnd).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
    mStart = mdSrc.indexOf('return {', mEnd);
  }
  assert.ok(src.includes('...middayChargeStateFields(getMiddayShadow()),'), 'buildState spreads the mid-day fields');
  // v1.197.0 — … plus maintenanceStateFields() (this file): the maintenance windows in force, spread
  // into buildState and /api/ha-state alike.
  const mtStart = src.indexOf('return {', src.indexOf('export function maintenanceStateFields'));
  assert.ok(mtStart > 0, 'could not locate maintenanceStateFields return block');
  for (const m of src.slice(mtStart, src.indexOf('};', mtStart)).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
  assert.ok(src.includes('      ...maintenanceStateFields(maintenance?.active() ?? []'), 'buildState spreads the maintenance fields');
  // v1.208.0 — … plus poolCoreOutStateFields() (this file): whether a Core is out of a panel's backup pool,
  // spread into buildState and /api/ha-state alike.
  const poStart = src.indexOf('return {', src.indexOf('export function poolCoreOutStateFields'));
  assert.ok(poStart > 0, 'could not locate poolCoreOutStateFields return block');
  for (const m of src.slice(poStart, src.indexOf('};', poStart)).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)) emitted.add(m[1]);
  assert.ok(src.includes('      ...poolCoreOutStateFields(typeof store.poolOutSensorStates'), 'buildState spreads the pool-out field');
  // … plus energySettingsStateFields() (energySettingsCheck.ts): the Energy-settings check, spread into buildState and
  // /api/ha-state alike.
  const esSrc = readFileSync(resolve(__dir, '../src/energySettingsCheck.ts'), 'utf8');
  const esStart = esSrc.indexOf('return {', esSrc.indexOf('export function energySettingsStateFields'));
  assert.ok(esStart > 0, 'could not locate energySettingsStateFields return block');
  const esKeys = [...esSrc.slice(esStart, esSrc.indexOf('};', esStart)).matchAll(/^\s+([a-z][a-z0-9_]*):/gm)].map((m) => m[1]);
  assert.deepEqual(esKeys, ['energy_settings_problem', 'energy_settings_reason', 'energy_settings_problems', 'energy_settings_problem_count', 'energy_settings_checked_at']);
  for (const k of esKeys) emitted.add(k);
  assert.ok(src.includes('      ...energySettingsStateFields(extra?.energySettings?.() ?? null, Date.now()),'), 'buildState spreads the Energy-settings fields');

  const missing = referenced.filter((k) => !emitted.has(k)).sort();
  assert.deepEqual(missing, [], `Sensors reference value_json keys buildState never emits: ${missing.join(', ')}`);
});

/**
 * v0.44.0 — grid-import naming honesty for the HA Energy Dashboard.
 *
 * Two grid energy sensors exist and they measure DIFFERENT things:
 *   • grid_to_home_lifetime_kwh = SHP2-main meter (wattInfo.gridWatt) = the TRUE
 *     whole-home grid import → the sensor to wire into Energy → Grid consumption.
 *   • grid_import_lifetime_kwh  = DPU ac_in = grid energy that CHARGES the
 *     batteries — a near-zero diagnostic SUBSET on a solar-charged home.
 * Wiring the latter as grid consumption shows ~0 kWh (the v0.44.0 bug report).
 * Pin the semantics so a future edit can't silently swap them back.
 */
test('mqtt-discovery: grid_to_home is the canonical (non-diagnostic) Grid Import energy sensor', () => {
  const home = SENSORS.find((s) => s.unique_id === 'ecoflow_grid_to_home_lifetime_kwh');
  assert.ok(home, 'grid_to_home lifetime sensor must exist');
  assert.equal(home!.device_class, 'energy');
  assert.equal(home!.state_class, 'total_increasing');
  assert.equal(home!.entity_category, undefined, 'whole-home grid import must NOT be diagnostic (Energy Dashboard cannot pick diagnostic entities)');
  assert.match(home!.value_template, /grid_to_home_lifetime_kwh/);
});

test('mqtt-discovery: grid_import (DPU ac_in) is demoted to a diagnostic sub-metric', () => {
  const acIn = SENSORS.find((s) => s.unique_id === 'ecoflow_grid_import_lifetime_kwh');
  assert.ok(acIn, 'grid_import (ac_in) lifetime sensor must exist');
  assert.equal(acIn!.entity_category, 'diagnostic', 'ac_in is a charging subset, not whole-home grid — must be diagnostic so it is not mistaken for grid consumption');
  assert.match(acIn!.value_template, /grid_import_lifetime_kwh/);
});

/**
 * v0.76.0 — alarm-priority MQTT switch-command parse (`commandTopicToPriority`
 * + `parseAlertSwitchCommand`).
 *
 * This is the alarm-safety-relevant path: when HA toggles a per-priority switch
 * ON, the add-on must RE-ENABLE that ISA priority's annunciation. The logic used
 * to be inlined inside the un-exported startMqttDiscovery closure with no test;
 * a regression in topic-parse or ON/OFF mapping could silently fail to un-mute a
 * priority. These tests pin the pure decision the runtime handler now delegates
 * to (the handler calls parseAlertSwitchCommand and no-ops on null).
 *
 * Note: parseAlertSwitchCommand is intentionally side-effect-free — it does NOT
 * call updateAlertSettings. The runtime only invokes updateAlertSettings when
 * this returns non-null, so "no-op" cases below (unknown topic, bad payload,
 * state-topic echo) prove the runtime never mutates settings for them.
 */

test('mqtt switch: command topic resolves to the correct priority for each of critical/high/medium/low', () => {
  for (const p of ALARM_PRIORITY_ORDER) {
    assert.equal(
      commandTopicToPriority(alertSwitchCommandTopic(p)),
      p,
      `${p} command topic must resolve back to ${p}`,
    );
  }
  // All four priorities are covered (no missing/extra mapping).
  assert.deepEqual([...ALARM_PRIORITY_ORDER], ['critical', 'high', 'medium', 'low']);
});

test('mqtt switch: each command topic uses the exact wire string HA publishes to', () => {
  assert.equal(commandTopicToPriority('ecoflow_panel/alerts/critical/set'), 'critical');
  assert.equal(commandTopicToPriority('ecoflow_panel/alerts/high/set'), 'high');
  assert.equal(commandTopicToPriority('ecoflow_panel/alerts/medium/set'), 'medium');
  assert.equal(commandTopicToPriority('ecoflow_panel/alerts/low/set'), 'low');
});

test('mqtt switch: ON re-enables and OFF mutes — for every priority', () => {
  for (const p of ALARM_PRIORITY_ORDER) {
    const topic = alertSwitchCommandTopic(p);
    assert.deepEqual(parseAlertSwitchCommand(topic, 'ON'), { priority: p, enabled: true });
    assert.deepEqual(parseAlertSwitchCommand(topic, 'OFF'), { priority: p, enabled: false });
  }
});

test('mqtt switch: payload parsing trims whitespace and is case-insensitive (re-enable must be robust)', () => {
  const topic = alertSwitchCommandTopic('critical');
  // lowercase
  assert.deepEqual(parseAlertSwitchCommand(topic, 'on'), { priority: 'critical', enabled: true });
  assert.deepEqual(parseAlertSwitchCommand(topic, 'off'), { priority: 'critical', enabled: false });
  // mixed case
  assert.deepEqual(parseAlertSwitchCommand(topic, 'On'), { priority: 'critical', enabled: true });
  // surrounding whitespace + newline (retained payloads sometimes carry a trailing \n)
  assert.deepEqual(parseAlertSwitchCommand(topic, '  ON  '), { priority: 'critical', enabled: true });
  assert.deepEqual(parseAlertSwitchCommand(topic, '\tOFF\n'), { priority: 'critical', enabled: false });
});

test('mqtt switch: unknown payload is a safe no-op (never guesses a default that could silence an alarm)', () => {
  const topic = alertSwitchCommandTopic('critical');
  for (const bad of ['', ' ', 'TRUE', '1', 'enable', 'ONOFF', 'O N', 'toggle']) {
    assert.equal(parseAlertSwitchCommand(topic, bad), null, `payload ${JSON.stringify(bad)} must be a no-op`);
  }
});

test('mqtt switch: unrelated/unknown topic is a no-op (does NOT resolve a priority)', () => {
  for (const topic of [
    'ecoflow_panel/state',
    'ecoflow_panel/availability',
    'homeassistant/sensor/ecoflow_pv_lifetime_kwh/config',
    'ecoflow_panel/alerts/critical', // missing /set suffix
    'ecoflow_panel/alerts/bogus/set', // not a real priority
    'totally/unrelated/topic',
    '',
  ]) {
    assert.equal(commandTopicToPriority(topic), undefined, `${topic} must not resolve a priority`);
    // …and even with a valid ON payload, the parse is null → runtime no-op.
    assert.equal(parseAlertSwitchCommand(topic, 'ON'), null, `${topic} + ON must be a no-op`);
  }
});

test('mqtt switch: the STATE-topic echo never feeds back into a command (no feedback loop)', () => {
  // The runtime echoes the resolved state to alertSwitchStateTopic(p). If that
  // echo were ever re-ingested by the command handler it would loop. Pin that a
  // state topic resolves to NO priority and parses to null even with ON/OFF.
  for (const p of ALARM_PRIORITY_ORDER) {
    const stateTopic = alertSwitchStateTopic(p);
    // sanity: state and command topics are distinct strings
    assert.notEqual(stateTopic, alertSwitchCommandTopic(p));
    assert.equal(commandTopicToPriority(stateTopic), undefined, `${stateTopic} (state) must not be a command topic`);
    assert.equal(parseAlertSwitchCommand(stateTopic, 'ON'), null);
    assert.equal(parseAlertSwitchCommand(stateTopic, 'OFF'), null);
  }
});

/**
 * LIVE INCIDENT (2026-07-12): a ~95 s event-loop stall at 05:41 made the broker
 * time the session out, firing the LWT which RETAINS 'offline' on
 * ecoflow_panel/availability. The only 'online' publish lived inside
 * publishDiscovery(), which the connect handler gated behind `if (!published)`
 * (first connect only) — so every reconnect (logged 14:27/14:29) left the
 * retained 'offline' standing and HA held all 87 entities unavailable for
 * 9+ hours until an add-on restart.
 *
 * v1.137.0 — the ordering claim this test used to make by SOURCE INSPECTION
 * ("'online' appears before the `if (!published)` gate") is now made
 * behaviourally in discoveryInvariants.test.ts, which drives runBrokerConnect
 * over three connects and asserts what actually happens. That matters: this
 * test failed when B5 removed the one-time gate entirely — a change that
 * STRENGTHENS the property it was written to protect — because it was asserting
 * the shape of the repair rather than the repair.
 *
 * What genuinely still needs source inspection is the pairing that a
 * behavioural test cannot see, because it lives in the mqtt.connect() options
 * and in a closure this file cannot reach:
 *   (1) publishDiscovery() does not own the availability publish (single
 *       source — a refactor can't silently move it back);
 *   (2) publishState() re-asserts 'online' each cycle (belt-and-braces);
 *   (3) the LWT still retains 'offline' (the pairing that makes the
 *       every-connect republish load-bearing).
 */
test("mqtt availability: 'online' is single-sourced, re-asserted each cycle, and paired with a retained LWT", () => {
  const __dir = dirname(fileURLToPath(import.meta.url));
  const src = readFileSync(resolve(__dir, '../src/mqttDiscovery.ts'), 'utf8');
  const onlinePublish = "client.publish(AVAILABILITY_TOPIC, 'online', { retain: true, qos: 0 });";

  // (1) publishDiscovery does not publish availability. It is now called on
  // every connect, so this is no longer a gating bug — but keeping the publish
  // single-sourced is what lets the behavioural test in
  // discoveryInvariants.test.ts speak for the real handler.
  const pdStart = src.indexOf('const publishDiscovery = ');
  const pdEnd = src.indexOf('\n  };', pdStart);
  assert.ok(pdStart > 0 && pdEnd > pdStart, 'publishDiscovery located');
  assert.ok(
    !src.slice(pdStart, pdEnd).includes("AVAILABILITY_TOPIC, 'online'"),
    "publishDiscovery must NOT own the 'online' publish — availability is the connect sequence's job",
  );

  // (2) publishState re-asserts availability each cycle. v1.187.10 — through publishStateCycle,
  // which asserts it AFTER the state payload (and when the build fails): pinned behaviourally in
  // stateCycleOrder.test.ts; here, that the closure hands it the real 'online' publish.
  const psStart = src.indexOf('const publishState = ');
  const psEnd = src.indexOf('\n  };', psStart);
  assert.ok(psStart > 0 && psEnd > psStart, 'publishState located');
  const ps = src.slice(psStart, psEnd);
  assert.ok(ps.includes('await publishStateCycle({'), 'publishState runs the state cycle');
  assert.ok(
    ps.includes(`publishAvailability: () => ${onlinePublish.replace(/;$/, '')},`),
    "publishState must re-assert availability 'online' while connected (belt-and-braces against any future retained 'offline')",
  );

  // (3) the LWT pairing: broker retains 'offline' on session death.
  assert.match(
    src,
    /will:\s*\{\s*topic:\s*AVAILABILITY_TOPIC,\s*payload:\s*'offline',\s*retain:\s*true/,
    "the LWT must retain 'offline' — with the every-connect 'online' republish this pair is self-healing",
  );
});

test('no entity name repeats the device name — Home Assistant already prepends it', () => {
  // Home Assistant composes a friendly name as `${device.name} ${entity.name}`.
  // The device was "EcoFlow Panel", so an entity ALSO named "EcoFlow Foo"
  // rendered as "EcoFlow Panel EcoFlow Foo" — and that is what a voice assistant
  // had to be told, verbatim: "what is the ecoflow panel ecoflow home
  // consumption". 40 of the exposed entities read that way before this rule.
  // v1.191.4 — the device is "Power" (the add-on is not EcoFlow's), so the rule
  // reads the device name rather than a literal: "Power Outages 24h" would have
  // rendered "Power Power Outages 24h" and is now "Host Power Outages 24h".
  // Names may not start with "EcoFlow" either: the device page must not read as
  // EcoFlow's own.
  //
  // The alarm switches already got this right (`Alarms — Critical (P1)`), which
  // is what proves the mechanism rather than just asserting it: they render as
  // "Power Alarms — Critical (P1)", with exactly one "Power".
  //
  // Asserted over the whole set rather than per entity: the bug is one entry
  // disagreeing with its peers, which no single-entity check can express.
  const offenders = [...SENSORS, ...BINARY_SENSORS]
    .filter((s) => new RegExp(`^(?:${DEVICE_INFO.name}|EcoFlow)\\b`, 'i').test(s.name))
    .map((s) => `${s.unique_id} -> "${s.name}"`);
  assert.deepEqual(
    offenders,
    [],
    `entity names must not start with "${DEVICE_INFO.name}" (the device name) or "EcoFlow"`,
  );

  // And the dynamic circuit-energy names must follow the same rule.
  const src = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), '../src/mqttDiscovery.ts'),
    'utf8',
  );
  assert.ok(
    !new RegExp(`name:\\s*\`(?:${DEVICE_INFO.name}|EcoFlow)\\s`).test(src),
    'the templated circuit name must not re-prefix the device name or "EcoFlow" either',
  );
});

test('planCircuitDiscovery: the latch signature covers the PUBLISHED name, not an intermediate', () => {
  // v1.128.0 shipped a fix that changed only the TEMPLATE around the display
  // name (dropping a redundant "EcoFlow "). The signature was built from the
  // display name, which had not changed — so the caller skipped republishing
  // and twelve circuit sensors kept their old doubled names in Home Assistant
  // while all 84 other entities were correctly renamed. Live-confirmed before
  // this fix: 96 doubled names became 12, and the 12 were exactly these.
  //
  // The invariant that prevents the whole class: whatever string is published
  // as `name` must appear in the signature. Then ANY change to what is
  // published — template, suffix, or display name — necessarily changes the
  // signature and forces a republish.
  const plan = planCircuitDiscovery('ha', [], [
    { ch: 1, name: 'East Wing', linkCh: 3, linkMark: true },
    { ch: 3, name: null, linkCh: 1, linkMark: true },
    { ch: 7, name: 'Well Pump' },
  ]);
  for (const p of plan.publish) {
    assert.ok(
      plan.sig.includes(String(p.cfg.name)),
      `signature must contain the published name ${JSON.stringify(p.cfg.name)} — otherwise a change to it cannot trigger a republish (sig=${plan.sig})`,
    );
  }
  // And the names themselves still follow the device-prefix rule.
  for (const p of plan.publish) {
    assert.ok(!/^EcoFlow\b/i.test(String(p.cfg.name)), `circuit name must not re-prefix the device: ${p.cfg.name}`);
  }
});

/**
 * v1.189.0 — the mid-day figures say what they are. Until the mid-day switch they are a shadow
 * computation, and the HA surface — the one dashboards and automations read — carried no mark of
 * it: "Midday-Charge Target SoC 90 %" beside a "Window Start tomorrow 10:00" for a charge that will
 * not happen, and after the switch the same entities would carry live figures with nothing in the
 * recorder's history to tell the two apart. Each figure now carries a `basis` attribute, from the
 * state topic, with the unique_ids (and so the entity ids) unchanged; every other sensor's config is
 * byte-identical.
 */
test('★★★ mqtt-discovery: every mid-day figure carries a basis attribute; no other sensor changes', () => {
  const ids = ['ecoflow_midday_charge_target_soc', 'ecoflow_midday_charge_reserve_hold', 'ecoflow_midday_charge_expected_buy_kwh',
    'ecoflow_midday_charge_buy_kwh', 'ecoflow_midday_charge_window_start_at', 'ecoflow_midday_charge_window_end_at', 'ecoflow_midday_charge_refresh'];
  // v1.197.0 — and the maintenance sensor, whose one attribute (`cores`) lists the shelved Cores; it is
  // pinned in its own test below. Every OTHER sensor is still unchanged.
  const MAINT = 'ecoflow_maintenance_devices';
  // v1.204.0 — and the night-charge target, whose two attributes (pv_basis, pv_basis_refused_by) are pinned in panelPvSelection.test.ts.
  const NIGHT = 'ecoflow_night_charge_target_soc';
  const withAttrs = SENSORS.filter((x) => x.json_attributes_template != null && x.unique_id !== MAINT && x.unique_id !== NIGHT).map((x) => x.unique_id).sort();
  assert.deepEqual(withAttrs, [...ids].sort(), 'exactly the mid-day figures (the maintenance sensor and the night-charge target aside)');
  for (const id of ids) {
    const cfg = sensorDiscoveryConfig(SENSORS.find((x) => x.unique_id === id)!);
    assert.equal(cfg.json_attributes_topic, 'ecoflow_panel/state', `${id}: attributes from the state topic`);
    assert.equal(cfg.json_attributes_template, MIDDAY_CHARGE_ATTRIBUTES_TEMPLATE);
    assert.equal(cfg.unique_id, id, 'the unique_id is unchanged');
    assert.equal('object_id' in cfg, false, 'no object_id: HA keeps the entity id it minted');
  }
  assert.equal(MIDDAY_CHARGE_ATTRIBUTES_TEMPLATE, '{{ {"basis": value_json.midday_charge_basis | default(none)} | tojson }}');
  // Every other sensor's config is what it was: no attribute keys at all.
  for (const x of SENSORS.filter((y) => !ids.includes(y.unique_id) && y.unique_id !== MAINT && y.unique_id !== NIGHT)) {
    const cfg = sensorDiscoveryConfig(x);
    assert.equal('json_attributes_topic' in cfg, false, x.unique_id);
    assert.equal('json_attributes_template' in cfg, false, x.unique_id);
  }
  // The state publishes the basis whether or not a mid-day leg is current.
  assert.equal(middayChargeStateFields(null).midday_charge_basis, 'shadow');
  // The recommendation stays the live decision: no basis on it, and strictly off.
  const rec = BINARY_SENSORS.find((x) => x.unique_id === 'ecoflow_midday_charge_recommended')!;
  assert.equal('json_attributes_template' in rec, false);
  assert.equal(middayChargeStateFields(null).midday_charge_recommended, false);
});

/**
 * v1.189.0 (review) → v1.190.1 — a null these sensors publish reads unknown in Home Assistant, with
 * no warning. Jinja renders a JSON null as the string "None", and HA's MQTT sensor maps the "None"
 * payload to unknown for EVERY sensor type, ahead of any parsing and with no warning (core
 * mqtt/sensor.py, PAYLOAD_NONE, 2026.10). v1.189.0 made the mid-day window bounds text sensors on
 * the premise that a timestamp sensor parses that payload as a date and logs "Invalid state message"
 * on every 30 s publish; it does not, and the bounds then showed raw ISO 8601 strings. v1.190.1
 * restores device_class 'timestamp' on the two bounds, so HA shows them as times; their template
 * renders a null as "None", the one payload a timestamp sensor reads as unknown ("unknown" is no
 * datetime: a timestamp sensor warns on it). The refresh and the role stay text sensors and keep
 * rendering a null as "unknown" (the null pattern ecoflow_backup_reserve_enabled set), which a
 * text sensor shows as its state and HA reads as unknown.
 */
test('★★★ mqtt-discovery: the mid-day window bounds are timestamp sensors whose null is the "None" payload; the refresh and the role are text whose null reads "unknown"', () => {
  const bounds: Array<[string, string]> = [
    ['ecoflow_midday_charge_window_start_at', 'midday_charge_window_start_at'],
    ['ecoflow_midday_charge_window_end_at', 'midday_charge_window_end_at'],
  ];
  for (const [id, key] of bounds) {
    const s = SENSORS.find((x) => x.unique_id === id);
    assert.ok(s, id);
    assert.equal(s!.device_class, 'timestamp', `${id}: HA shows a time, not an ISO 8601 string`);
    assert.equal(s!.state_class, undefined, `${id}: not numeric`);
    assert.equal(s!.value_template, `{{ "None" if value_json.${key} is none else value_json.${key} }}`,
      `${id}: a null is the "None" payload, which every sensor type reads as unknown`);
    assert.doesNotMatch(s!.value_template!, /unknown/, `${id}: "unknown" is no datetime — a timestamp sensor would warn on it`);
    assert.equal(s!.json_attributes_template, MIDDAY_CHARGE_ATTRIBUTES_TEMPLATE, `${id}: keeps its basis`);
    assert.equal(s!.expire_after, SENSORS.find((x) => x.unique_id === 'ecoflow_night_charge_window_start')!.expire_after, `${id}: the night-charge entities' expiry`);
  }
  const text: Array<[string, string]> = [
    ['ecoflow_midday_charge_refresh', 'midday_charge_refresh'],
    ['ecoflow_night_charge_role', 'night_charge_role'],
  ];
  for (const [id, key] of text) {
    const s = SENSORS.find((x) => x.unique_id === id);
    assert.ok(s, id);
    assert.equal(s!.value_template, `{{ "unknown" if value_json.${key} is none else value_json.${key} }}`, `${id}: a null reads unknown`);
    assert.equal(s!.device_class, undefined, `${id}: a text sensor`);
    assert.equal(s!.state_class, undefined, `${id}: not numeric`);
  }
  // The established null pattern the text sensors follow.
  assert.match(SENSORS.find((x) => x.unique_id === 'ecoflow_backup_reserve_enabled')!.value_template, /^\{\{ "unknown" if value_json\.backup_reserve_enabled is none else /);
  // Every one of them is null with no current mid-day leg or plan.
  const empty = middayChargeStateFields(null);
  assert.equal(empty.midday_charge_window_start_at, null);
  assert.equal(empty.midday_charge_window_end_at, null);
  assert.equal(empty.midday_charge_refresh, null);
  // The window bounds are the only timestamp (or date) sensors; every other sensor is numeric or text.
  const dated = SENSORS.filter((x) => x.device_class === 'timestamp' || x.device_class === 'date').map((x) => x.unique_id).sort();
  assert.deepEqual(dated, ['ecoflow_midday_charge_window_end_at', 'ecoflow_midday_charge_window_start_at']);
});

test('★★ v1.197.0 maintenance: the state keys, the sensor and its attribute, the binary sensor, and an End-all press that only ENDS', () => {
  const hm = (ms: number) => new Date(ms).toISOString().slice(11, 16);
  assert.deepEqual(maintenanceStateFields([], hm), { maintenance_active: false, maintenance_count: 0, maintenance_summary: [] });
  assert.deepEqual(maintenanceStateFields([{ label: 'Core 3', untilMs: Date.UTC(2026, 9, 30, 14, 30) }], hm),
    { maintenance_active: true, maintenance_count: 1, maintenance_summary: ['Core 3 until 14:30'] });
  const sensor = SENSORS.find((x) => x.unique_id === 'ecoflow_maintenance_devices');
  assert.ok(sensor);
  assert.equal(sensor.value_template, '{{ value_json.maintenance_count }}');
  assert.equal(sensor.json_attributes_template, MAINTENANCE_ATTRIBUTES_TEMPLATE);
  assert.equal(MAINTENANCE_ATTRIBUTES_TEMPLATE, '{{ {"cores": value_json.maintenance_summary | default([])} | tojson }}',
    'the attribute HA keeps is `cores` (an attribute the template does not name never reaches /api/states)');
  assert.ok('json_attributes_topic' in sensorDiscoveryConfig(sensor), 'the attribute topic is set with the template');
  const bin = BINARY_SENSORS.find((x) => x.unique_id === 'ecoflow_maintenance_active');
  assert.equal(bin?.value_template, '{{ "ON" if value_json.maintenance_active else "OFF" }}');
  assert.equal(isMaintenanceEndAllCommand(MAINTENANCE_END_ALL_TOPIC, 'PRESS'), true);
  assert.equal(isMaintenanceEndAllCommand(MAINTENANCE_END_ALL_TOPIC, ' press '), true);
  assert.equal(isMaintenanceEndAllCommand(MAINTENANCE_END_ALL_TOPIC, 'ON'), false, 'an unknown payload is a no-op');
  assert.equal(isMaintenanceEndAllCommand(alertSwitchCommandTopic('critical'), 'PRESS'), false);
  // Nothing over MQTT can START a window: the only maintenance command topic is the end-all one.
  const src = readFileSync(resolve(__dirname, '../src/mqttDiscovery.ts'), 'utf8');
  assert.equal((src.match(/maintenance\/[a-z_]+\/set/g) ?? []).length, 1, 'one maintenance command topic');
  assert.ok(!/maintenance(?:\?\.|\.)start\(/.test(src), 'mqttDiscovery never starts a window');
});
