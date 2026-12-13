/**
 * The Energy-settings check's one-time card and its ledger (energySettingsCheck.ts planNotices / cardBody,
 * energySettingsHa.ts applyNotices / loadLedger / saveLedgerSafe).
 *
 * A problem is announced once: its row is written only after Home Assistant took the card, it is marked fixed only by
 * a check that judged everything, and a card is dismissed only once every problem on it is verified fixed, and only
 * after Home Assistant took the dismissal. Never the card the same run creates (a pending dismissal plus a recurrence
 * must not create the card and remove it in one run).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, chmodSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { planNotices, cardBody, cardIdFor, emptyLedger, openRefs, openProblems, CARD_PREFIX, type CheckOutput, type Ledger, type RegEntry } from '../src/energySettingsCheck.js';
import { applyNotices, loadLedger, saveLedgerSafe, PRUNE_AFTER_MS, CARD_TITLE, type CallService } from '../src/energySettingsHa.js';
import { P, run } from './helpers/energySettingsFixtures.js';

const REG: Record<string, RegEntry | null> = {
  'sensor.bin': P('ecoflow_battery_charge_lifetime_kwh'), 'sensor.bout': P('ecoflow_battery_discharge_lifetime_kwh'),
  'sensor.pool': P('ecoflow_backup_pool'), 'sensor.floor': P('ecoflow_backup_reserve_percent'), 'sensor.bn': P('ecoflow_fleet_battery_net_watts'),
  'sensor.g2b': P('ecoflow_grid_import_lifetime_kwh'), 'sensor.gi': P('ecoflow_grid_to_home_lifetime_kwh'),
};
for (const c of [1, 2, 3, 4]) { REG[`sensor.c${c}e`] = P(`ecoflow_circuit_${c}_lifetime_kwh`); REG[`sensor.c${c}p`] = P(`ecoflow_circuit_${c}_watts`); }
const bat = (soc: string, extra: Record<string, unknown> = {}) => ({ type: 'battery', stat_energy_to: 'sensor.bin', stat_energy_from: 'sensor.bout', stat_soc: soc, ...extra });
const devs = (pairs: Array<[number, number]>) => pairs.map(([e, p]) => ({ stat_consumption: `sensor.c${e}e`, stat_rate: `sensor.c${p}p` }));
const BAD = run({ energy_sources: [bat('sensor.floor')], device_consumption: devs([[1, 2], [2, 1], [3, 3]]) }, REG); // 3 problems
const PARTIAL = run({ energy_sources: [bat('sensor.pool')], device_consumption: devs([[1, 2], [2, 1], [3, 3]]) }, REG); // the floor fixed
const CLEAN = run({ energy_sources: [bat('sensor.pool')], device_consumption: devs([[1, 1], [2, 2], [3, 3]]) }, REG);
const FLOOR = run({ energy_sources: [bat('sensor.floor')] }, REG);
const POOL = run({ energy_sources: [bat('sensor.pool')] }, REG);

function recorder(results: { create?: boolean[]; dismiss?: boolean[] } = {}) {
  const calls: Array<{ service: string; data: Record<string, unknown> }> = [];
  const call: CallService = async (_d, service, data) => {
    calls.push({ service, data });
    const q = service === 'create' ? results.create : results.dismiss;
    const ok = q && q.length ? q.shift()! : true;
    return ok ? { ok: true } : { ok: false, error: 'HA returned 500' };
  };
  return { calls, call, logs: [] as string[] };
}
const apply = async (L: Ledger, out: CheckOutput, now: number, r: ReturnType<typeof recorder>, sensorPublished = true) =>
  applyNotices(L, out, now, r.call, (m) => r.logs.push(m), { sensorPublished });

test('★★★ one card per check names every new instance; its id is the sha256 of the sorted fingerprints', async () => {
  const two = run({ energy_sources: [bat('sensor.floor'), bat('sensor.floor', { stat_energy_to: 'sensor.x1', stat_energy_from: 'sensor.x2' })] }, { ...REG, 'sensor.x1': null, 'sensor.x2': null });
  const L = emptyLedger();
  const r = recorder();
  const res = await apply(L, two, 1, r);
  assert.equal(r.calls.length, 1);
  const { service, data } = r.calls[0]!;
  assert.equal(service, 'create');
  const fp = 'w|battery.stat_soc|ecoflow_backup_reserve_percent';
  assert.equal(data.notification_id, CARD_PREFIX + createHash('sha256').update(fp).digest('hex').slice(0, 12));
  assert.equal(data.title, CARD_TITLE);
  assert.equal(data.message, [
    'Power checked Home Assistant\'s Energy settings and found 2 problems with its entities:',
    '- Home battery storage #1: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.',
    '- Home battery storage #2: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.',
    '',
    'The settings are under Settings, Dashboards, Energy. The Energy Settings Problem sensor lists what is still open.',
  ].join('\n'));
  assert.equal(res.created, data.notification_id);
  assert.deepEqual(L.fps[fp], { cardId: res.created, code: 'wrong-entity', raisedAtMs: 1, fixedAtMs: null, refs: ['sensor.floor'], texts: two.findings.map((f) => f.text) },
    'each instance\'s text is kept: the sensor lists them while it reads unknown');
  assert.equal(cardIdFor(['b', 'a']), cardIdFor(['a', 'b']), 'order-independent');
  assert.equal(CARD_PREFIX, 'ecoflow_panel_energy_settings_');
});

test('★★ with MQTT discovery off the card points to the add-on\'s API, not to a sensor that does not exist', () => {
  const f = FLOOR.findings;
  assert.ok(cardBody(f, { sensorPublished: false }).endsWith('The settings are under Settings, Dashboards, Energy. The add-on\'s /api/energy-settings-check lists what is still open.'));
  assert.ok(!cardBody(f, { sensorPublished: false }).includes('sensor lists'));
  assert.ok(cardBody(f, { sensorPublished: true }).endsWith('The Energy Settings Problem sensor lists what is still open.'));
  assert.ok(cardBody(f, { sensorPublished: true }).startsWith('Power checked Home Assistant\'s Energy settings and found a problem with its entities:\n- '));
});

test('★★★ an open problem is never carded again: a second run, a restart, a renamed rule code', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'esn-'));
  const path = join(dir, 'energy-settings-check.json');
  const L = emptyLedger();
  const r = recorder();
  const first = await apply(L, BAD, 1, r);
  assert.ok(first.created);
  assert.equal((await apply(L, BAD, 2, r)).created, null);
  saveLedgerSafe(path, L, (m) => r.logs.push(m));
  const L2 = loadLedger(path, (m) => r.logs.push(m));
  assert.deepEqual(L2, L, 'the ledger survives a restart');
  assert.equal((await apply(L2, BAD, 3, r)).created, null);
  for (const row of Object.values(L2.fps)) row.code = 'some-older-code';
  assert.equal((await apply(L2, BAD, 4, r)).created, null, 'a code renamed by a later release is not a new problem');
  assert.equal(r.calls.filter((c) => c.service === 'create').length, 1);
  rmSync(dir, { recursive: true, force: true });
});

test('★★★ fixes need a check that judged everything; an unsupported check fixes nothing', async () => {
  const L = emptyLedger();
  const r = recorder();
  await apply(L, FLOOR, 1, r);
  const unj: CheckOutput = { ...POOL, unjudged: [{ why: 'unrecognised', ref: 'sensor.x', path: 'p' }] };
  const p = planNotices(L, unj);
  assert.deepEqual([p.fixFps, p.dismissCards], [[], []]);
  const res = await apply(L, unj, 2, r);
  assert.deepEqual(res.dismissed, []);
  assert.equal(Object.values(L.fps)[0]!.fixedAtMs, null);
  const unsupported = run({ energy_sources: [] }, {}, '2026.2.9');
  assert.deepEqual(planNotices(L, unsupported), { newFindings: [], cardId: null, fixFps: [], dismissCards: [] });
});

test('★★★ a partial fix keeps the card; it is dismissed on the run its last problem is verified fixed', async () => {
  const L = emptyLedger();
  const r = recorder();
  const card = (await apply(L, BAD, 1, r)).created!;
  const partial = await apply(L, PARTIAL, 2, r);
  assert.deepEqual([partial.plan.fixFps, partial.dismissed], [['w|battery.stat_soc|ecoflow_backup_reserve_percent'], []]);
  assert.equal(partial.created, null);
  assert.equal(partial.changed, true, 'a verified fix alone is a change: the runner saves the ledger on it');
  assert.equal(L.fps['w|battery.stat_soc|ecoflow_backup_reserve_percent']!.fixedAtMs, 2);
  const clean = await apply(L, CLEAN, 3, r);
  assert.deepEqual(clean.dismissed, [card], 'dismissed in the same run as the last fix');
  assert.deepEqual(r.calls.at(-1), { service: 'dismiss', data: { notification_id: card } });
  assert.equal(L.cards[card]!.dismissedAtMs, 3);
  assert.deepEqual([...openRefs(L)], [], 'a fixed problem\'s ids are not watched');
  assert.ok(r.logs.some((m) => m === `energy-settings: every problem on ${card} is fixed; its notification is dismissed`));
});

test('★★★ a failed create writes no problem row and is tried again; a failed dismissal is not recorded and is tried again', async () => {
  const L = emptyLedger();
  const r = recorder({ create: [false, true], dismiss: [false, true] });
  const a = await apply(L, FLOOR, 1, r);
  assert.equal(a.created, null);
  assert.deepEqual(L.fps, {}, 'no problem row: the problem is announced again');
  assert.deepEqual(L.cards, { [a.plan.cardId!]: { createdAtMs: 1, dismissedAtMs: null } }, 'the id sent is recorded: Home Assistant may have taken it');
  assert.equal(a.changed, true);
  assert.ok(r.logs.some((m) => m.includes('the notification was not created (HA returned 500)')));
  const b = await apply(L, FLOOR, 2, r);
  assert.ok(b.created);
  const c = await apply(L, POOL, 3, r);
  assert.deepEqual(c.dismissed, []);
  assert.equal(L.cards[b.created!]!.dismissedAtMs, null, 'the failed dismissal is not recorded');
  assert.equal(Object.values(L.fps)[0]!.fixedAtMs, 3, 'the fix is');
  const d = await apply(L, POOL, 4, r);
  assert.deepEqual(d.dismissed, [b.created]);
  assert.equal(L.cards[b.created!]!.dismissedAtMs, 4);
  assert.deepEqual(r.calls.map((x) => x.service), ['create', 'create', 'dismiss', 'dismiss']);
});

test('★★★ a create Home Assistant took but answered too late for leaves no card behind once its problems change and are fixed', async () => {
  // Home Assistant's drawer: a create adds the card even when its answer does not arrive in time; a dismissal of an id
  // it does not hold does nothing
  const drawer = new Set<string>();
  let late = 1;
  const calls: string[] = [];
  const call: CallService = async (_d, service, data) => {
    const id = String(data.notification_id);
    calls.push(`${service} ${id}`);
    if (service === 'create') { drawer.add(id); if (late > 0) { late--; return { ok: false, error: 'headers timeout' }; } }
    else drawer.delete(id);
    return { ok: true };
  };
  const L = emptyLedger();
  const A_B = run({ energy_sources: [bat('sensor.floor')], device_consumption: devs([[1, 2]]) }, REG);
  const A = run({ energy_sources: [bat('sensor.pool')], device_consumption: devs([[1, 2]]) }, REG); // the floor fixed
  const none = run({ energy_sources: [bat('sensor.pool')], device_consumption: devs([[1, 1]]) }, REG);
  const r1 = await applyNotices(L, A_B, 1, call, () => {}, { sensorPublished: true });
  const first = r1.plan.cardId!;
  assert.deepEqual([r1.created, [...drawer]], [null, [first]], 'Home Assistant shows the card the add-on saw fail');
  const r2 = await applyNotices(L, A, 2, call, () => {}, { sensorPublished: true });
  assert.notEqual(r2.created, first, 'a new set of problems: a new card');
  assert.deepEqual(r2.dismissed, [first], 'the first card names nothing open on the record: dismissed');
  assert.deepEqual([...drawer], [r2.created], 'one card in the drawer, not two naming the same problem');
  await applyNotices(L, none, 3, call, () => {}, { sensorPublished: true });
  assert.deepEqual([...drawer], [], 'every problem fixed: no card left');
  assert.deepEqual(calls, [`create ${first}`, `create ${r2.created}`, `dismiss ${first}`, `dismiss ${r2.created}`]);
  // the same set again after a create that did not come back is created again in place, and not dismissed
  const L2 = emptyLedger();
  late = 1;
  drawer.clear();
  const s1 = await applyNotices(L2, FLOOR, 1, call, () => {}, { sensorPublished: true });
  const s2 = await applyNotices(L2, FLOOR, 2, call, () => {}, { sensorPublished: true });
  assert.deepEqual([s1.created, s2.created, s2.dismissed, [...drawer]], [null, s1.plan.cardId, [], [s1.plan.cardId]]);
});

test('★★★ a pending dismissal never removes the card the same run creates (a recurrence is shown, not lost)', async () => {
  const L = emptyLedger();
  const r = recorder({ dismiss: [false] });
  const card = (await apply(L, FLOOR, 1, r)).created!;
  await apply(L, POOL, 2, r); // fixed; the dismissal fails
  r.calls.length = 0;
  const again = await apply(L, FLOOR, 3, r); // the same mistake is back: the same card id
  assert.equal(again.created, card);
  assert.deepEqual(r.calls.map((c) => c.service), ['create'], 'created, and not dismissed');
  assert.deepEqual(again.dismissed, []);
  assert.equal(L.cards[card]!.dismissedAtMs, null);
  assert.equal(Object.values(L.fps)[0]!.fixedAtMs, null, 'the problem is open again');
  // a different card still pending dismissal is dismissed in the same run
  const L2: Ledger = { v: 1, fps: { 'w|x|y': { cardId: 'old', code: 'wrong-entity', raisedAtMs: 1, fixedAtMs: 1, refs: [], texts: [] } }, cards: { old: { createdAtMs: 1, dismissedAtMs: null } } };
  const p = planNotices(L2, FLOOR);
  assert.deepEqual(p.dismissCards, ['old']);
});

test('★★ a recurrence after a verified fix is a new card; a dismissed card is not dismissed again', async () => {
  const L = emptyLedger();
  const r = recorder();
  await apply(L, FLOOR, 1, r);
  await apply(L, POOL, 2, r);
  await apply(L, POOL, 3, r);
  assert.deepEqual(r.calls.map((c) => c.service), ['create', 'dismiss']);
  const back = await apply(L, FLOOR, 4, r);
  assert.ok(back.created);
  assert.deepEqual(r.calls.map((c) => c.service), ['create', 'dismiss', 'create']);
});

test('★★★ the card is created whatever NOTIFY_CHANNEL is set to', async () => {
  const saved = process.env.NOTIFY_CHANNEL;
  try {
    for (const v of [undefined, 'none', 'ha']) {
      if (v === undefined) delete process.env.NOTIFY_CHANNEL; else process.env.NOTIFY_CHANNEL = v;
      const r = recorder();
      const res = await apply(emptyLedger(), FLOOR, 1, r);
      assert.ok(res.created, `NOTIFY_CHANNEL=${v}`);
      assert.deepEqual(r.calls.map((c) => c.service), ['create']);
    }
  } finally {
    if (saved === undefined) delete process.env.NOTIFY_CHANNEL; else process.env.NOTIFY_CHANNEL = saved;
  }
});

test('★★ the card text masks device serials', async () => {
  const serial = 'HD31XXX00XXX0001'; // a placeholder in the shape of a serial, not a device's
  const out = run({ energy_sources: [bat(`sensor.floor_${serial.toLowerCase()}`)] }, { ...REG, [`sensor.floor_${serial.toLowerCase()}`]: P('ecoflow_backup_reserve_percent') });
  const shouted: CheckOutput = { ...out, findings: out.findings.map((f) => ({ ...f, text: `${f.text} (${serial})` })) };
  const r = recorder();
  await apply(emptyLedger(), shouted, 1, r);
  const msg = String(r.calls[0]!.data.message);
  assert.ok(!msg.includes(serial), msg);
  assert.ok(msg.includes('XX0001'), 'the tail stays');
});

test('★★★ a transient removal from the registry is not a fix (the open problem names the entity)', async () => {
  const L = emptyLedger();
  const r = recorder();
  const prefs = { energy_sources: [bat('sensor.floor')] };
  await apply(L, run(prefs, REG), 1, r);
  assert.deepEqual([...openRefs(L)], ['sensor.floor']);
  const out2 = run(prefs, { ...REG, 'sensor.floor': null }, '2026.12.2', openRefs(L));
  assert.deepEqual(out2.unjudged.map((u) => u.why), ['gone']);
  const r2 = await apply(L, out2, 2, r);
  assert.deepEqual([r2.plan.fixFps, r2.dismissed], [[], []]);
  const r3 = await apply(L, run(prefs, REG, '2026.12.2', openRefs(L)), 3, r);
  assert.equal(r3.created, null, 'back in the registry: no second card');
  assert.deepEqual(r.calls.map((c) => c.service), ['create']);
});

test('★★ an open problem\'s ids and texts follow a rename (saved): the hold watches the entity in use now, and the sensor names it', async () => {
  const L = emptyLedger();
  const r = recorder();
  await apply(L, FLOOR, 1, r);
  const renamed = run({ energy_sources: [bat('sensor.floor2')] }, { ...REG, 'sensor.floor2': P('ecoflow_backup_reserve_percent', 'sensor.floor2') });
  const res = await apply(L, renamed, 2, r);
  assert.equal(res.created, null);
  assert.equal(res.changed, true);
  assert.deepEqual(Object.values(L.fps)[0]!.refs, ['sensor.floor2']);
  assert.deepEqual(Object.values(L.fps)[0]!.texts, ['Home battery storage: state of charge is Backup Reserve Floor (sensor.floor2). Power\'s entity for it is Backup Pool.']);
  assert.deepEqual(openProblems(L), [{ code: 'wrong-entity', text: Object.values(L.fps)[0]!.texts[0]! }]);
  assert.equal((await apply(L, renamed, 3, r)).changed, false, 'unchanged ids and texts are not a change');
});

test('★★ openProblems: the record\'s open problems, one per instance as last found, in the order raised; fixed ones are not listed', async () => {
  const L = emptyLedger();
  const r = recorder();
  await apply(L, run({ energy_sources: [bat('sensor.pool')], device_consumption: devs([[1, 2]]) }, REG), 1, r);
  const two = run({ energy_sources: [bat('sensor.floor'), bat('sensor.floor', { stat_energy_to: 'sensor.x1', stat_energy_from: 'sensor.x2' })], device_consumption: devs([[1, 2]]) }, { ...REG, 'sensor.x1': null, 'sensor.x2': null });
  await apply(L, two, 2, r);
  assert.deepEqual(openProblems(L).map((p) => p.text), [
    'Individual devices, circuit 1 (sensor.c1e): power sensor is circuit 2 power (sensor.c2p). Power\'s entity for it is circuit 1 power.',
    'Home battery storage #1: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.',
    'Home battery storage #2: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.',
  ], 'raised first, listed first; both instances under one fingerprint');
  await apply(L, run({ energy_sources: [bat('sensor.floor')], device_consumption: devs([[1, 1]]) }, REG), 3, r);
  assert.deepEqual(openProblems(L), [{ code: 'wrong-entity', text: 'Home battery storage: state of charge is Backup Reserve Floor (sensor.floor). Power\'s entity for it is Backup Pool.' }],
    'the circuit fixed: not listed; the floor\'s text follows what the check reads now');
});

test('★★★ ledger persistence: atomic, survives a reload; corrupt or other-version files are kept as .bad; old rows pruned', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'esn-'));
  const path = join(dir, 'energy-settings-check.json');
  const logs: string[] = [];
  const log = (m: string) => logs.push(m);
  assert.deepEqual(loadLedger(path, log), emptyLedger(), 'no file: empty, nothing logged');
  assert.equal(logs.length, 0);
  const L = emptyLedger();
  const r = recorder();
  const card = (await apply(L, FLOOR, 1, r)).created!;
  await apply(L, POOL, 2, r);
  saveLedgerSafe(path, L, log);
  const back = loadLedger(path, log);
  assert.equal(back.cards[card]!.dismissedAtMs, 2);
  assert.equal(Object.values(back.fps)[0]!.fixedAtMs, 2);
  for (const bad of ['{nope', '{"v":2,"fps":{},"cards":{}}', '{"v":1,"fps":{"a":{"cardId":"c","code":"x","raisedAtMs":1,"fixedAtMs":null,"texts":[]}},"cards":{}}',
    '{"v":1,"fps":{"a":{"cardId":"c","code":"x","raisedAtMs":1,"fixedAtMs":null,"refs":[]}},"cards":{}}']) {
    writeFileSync(path, bad);
    assert.deepEqual(loadLedger(path, log), emptyLedger(), bad);
    assert.equal(readFileSync(`${path}.bad`, 'utf8'), bad, 'kept as .bad');
    assert.equal(existsSync(path), false);
  }
  assert.ok(logs.some((m) => m.includes('kept as .bad')));
  // pruning: a row fixed and a card dismissed more than 30 days ago go; younger ones stay
  const old = (await apply(back, POOL, 2 + PRUNE_AFTER_MS + 1, recorder()));
  assert.equal(old.changed, true);
  assert.deepEqual(back, emptyLedger());
  const young = emptyLedger();
  await apply(young, FLOOR, 1, recorder());
  await apply(young, POOL, 2, recorder());
  await apply(young, POOL, 2 + PRUNE_AFTER_MS - 1, recorder());
  assert.equal(Object.keys(young.fps).length, 1);
  assert.equal(PRUNE_AFTER_MS, 30 * 86_400_000);
  // a save that fails is logged, not thrown
  const ro = join(dir, 'ro');
  mkdirSync(ro);
  chmodSync(ro, 0o500);
  const before = logs.length;
  assert.doesNotThrow(() => saveLedgerSafe(join(ro, 'x', 'energy-settings-check.json'), L, log));
  assert.ok(logs.slice(before).some((m) => m.startsWith('energy-settings: the record of announced problems was not saved')));
  chmodSync(ro, 0o700);
  rmSync(dir, { recursive: true, force: true });
});
