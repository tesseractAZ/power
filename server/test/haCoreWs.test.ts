/**
 * The read-only Home Assistant websocket client (server/src/haCoreWs.ts). Through the Supervisor's proxy the add-on is
 * an administrator, so this client's allowlist is the one guard against a write: the fake answers EVERY command type
 * (a write would be answered as done), and the tests read the frames it was sent.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { openHaWs, READ_ONLY_WS_TYPES, SESSION_TIMEOUT_MS, HA_WS_URL, type WsLike } from '../src/haCoreWs.js';
import { fakeWs } from './helpers/energySettingsFixtures.js';

/** Every test ends within 10 s: a call that is never answered fails its test instead of holding the run. */
const BOUNDED = { timeout: 10_000 };

test('★★★ the allowlist is exactly the two reads, and frozen', BOUNDED, () => {
  assert.deepEqual([...READ_ONLY_WS_TYPES], ['energy/get_prefs', 'config/entity_registry/get_entries']);
  assert.ok(Object.isFrozen(READ_ONLY_WS_TYPES));
  assert.equal(HA_WS_URL, 'ws://supervisor/core/websocket');
  assert.equal(SESSION_TIMEOUT_MS, 20_000);
});

test('★★★ a write is refused before a frame is built: only the auth frame leaves', BOUNDED, async () => {
  const { w, factory } = fakeWs({});
  const s = await openHaWs({ token: 't0k', factory });
  for (const type of ['call_service', 'energy/save_prefs', 'config/entity_registry/update', 'persistent_notification/create', 'recorder/import_statistics', 'energy/get_prefs ']) {
    const r = await s.call(type, { domain: 'x' });
    assert.deepEqual(r.error?.code, 'refused', type);
    assert.equal(r.success, false);
  }
  assert.deepEqual(w.sent, [{ type: 'auth', access_token: 't0k' }]);
  s.close();
  assert.ok(w.closed);
});

test('★★ reads go out with ids, answers are matched by id, the version comes from auth_ok', BOUNDED, async () => {
  const { w, factory } = fakeWs({ version: '2026.12.2', prefs: { energy_sources: [] }, registry: { 'sensor.a': null } });
  const s = await openHaWs({ token: 't', factory, timeoutMs: 2_000 });
  assert.equal(s.haVersion, '2026.12.2');
  const [p, e] = await Promise.all([s.call('energy/get_prefs'), s.call('config/entity_registry/get_entries', { entity_ids: ['sensor.a'] })]);
  assert.deepEqual(p, { success: true, result: { energy_sources: [] }, error: undefined });
  assert.deepEqual(e.result, { 'sensor.a': null });
  assert.deepEqual(w.sent.slice(1), [{ id: 1, type: 'energy/get_prefs' }, { entity_ids: ['sensor.a'], id: 2, type: 'config/entity_registry/get_entries' }]);
  s.close();
  assert.deepEqual((await s.call('energy/get_prefs')).error?.code, 'closed', 'a closed session sends nothing');
  assert.equal(w.sent.length, 3);
});

test('auth_ok without a version reads null', BOUNDED, async () => {
  const { factory } = fakeWs({ version: null });
  const s = await openHaWs({ token: 't', factory });
  assert.equal(s.haVersion, null);
  s.close();
});

test('★★ auth_invalid, a socket error and an early close each reject', BOUNDED, async () => {
  await assert.rejects(openHaWs({ token: 't', factory: fakeWs({ invalid: true }).factory }), /refused the add-on token/);
  const err = new EventEmitter() as WsLike;
  Object.assign(err, { send() {}, close() {} });
  setImmediate(() => err.emit('error', new Error('ECONNREFUSED')));
  await assert.rejects(openHaWs({ token: 't', factory: () => err }), /ECONNREFUSED/);
  const early = new EventEmitter() as WsLike;
  Object.assign(early, { send() {}, close() {} });
  setImmediate(() => early.emit('close'));
  await assert.rejects(openHaWs({ token: 't', factory: () => early }), /closed before Home Assistant accepted/);
});

test('★★★ the session timer ends a session that never answers, and fails a pending call as closed', BOUNDED, async () => {
  const silentAuth = new EventEmitter() as WsLike & { ended?: boolean };
  Object.assign(silentAuth, { send() {}, close() {}, terminate() { silentAuth.ended = true; } });
  await assert.rejects(openHaWs({ token: 't', factory: () => silentAuth, timeoutMs: 30 }), /within 0.03 s/);
  assert.ok(silentAuth.ended);
  const { w, factory } = fakeWs({ silent: true });
  const s = await openHaWs({ token: 't', factory, timeoutMs: 60 });
  const r = await s.call('energy/get_prefs');
  assert.deepEqual([r.success, r.error?.code, r.error?.message], [false, 'closed', 'timeout']);
  assert.ok(w.closed);
});

test('★★ out-of-order answers reach the right call; an unknown id and non-JSON are ignored', BOUNDED, async () => {
  const ws = new EventEmitter() as WsLike & { sent: any[] };
  ws.sent = [];
  Object.assign(ws, {
    send(d: string) {
      const m = JSON.parse(d); ws.sent.push(m);
      if (m.type === 'auth') setImmediate(() => ws.emit('message', JSON.stringify({ type: 'auth_ok', ha_version: '2026.12.2' })));
      if (m.id === 2) setImmediate(() => {
        ws.emit('message', 'not json');
        ws.emit('message', JSON.stringify({ id: 99, type: 'result', success: true, result: 'stray' }));
        ws.emit('message', JSON.stringify({ id: 2, type: 'result', success: true, result: 'second' }));
        ws.emit('message', JSON.stringify({ id: 1, type: 'result', success: true, result: 'first' }));
      });
    },
    close() {},
  });
  setImmediate(() => ws.emit('message', JSON.stringify({ type: 'auth_required' })));
  const s = await openHaWs({ token: 't', factory: () => ws, timeoutMs: 2_000 });
  const [a, b] = await Promise.all([s.call('energy/get_prefs'), s.call('energy/get_prefs')]);
  assert.deepEqual([a.result, b.result], ['first', 'second']);
  s.close();
});
