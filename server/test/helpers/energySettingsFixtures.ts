/**
 * Shared fixtures for the Energy-settings check tests: the catalog of Power's ids, registry entries, the masked live
 * capture (fixtures/energyPrefsLive.json) and a fake Home Assistant websocket that answers every command type it is
 * sent (so a refused-command test fails on the frames it sees, not on a call left unanswered).
 */
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SENSORS } from '../../src/mqttDiscovery.js';
import { buildPowerCatalog } from '../../src/energySettingsHa.js';
import { checkEnergyPrefs, energySettingsStateFields, CIRCUIT_E, CIRCUIT_P, type CheckOutput, type RegEntry } from '../../src/energySettingsCheck.js';
import type { WsLike } from '../../src/haCoreWs.js';

export const catalog = buildPowerCatalog();
export const POWER_DEVICE = 'dev-power';

/** The device class Power publishes for a unique_id (the registry's original_device_class). */
export function clsOf(uid: string): string | null {
  if (CIRCUIT_E.test(uid)) return 'energy';
  if (CIRCUIT_P.test(uid)) return 'power';
  return SENSORS.find((s) => s.unique_id === uid)?.device_class ?? null;
}
/** A registry entry of one of Power's entities. */
export const P = (uid: string, eid = `sensor.p_${uid}`, device_id: string | null = POWER_DEVICE): RegEntry =>
  ({ entity_id: eid, platform: 'mqtt', unique_id: uid, device_id, device_class: null, original_device_class: clsOf(uid) });
/** A registry entry of another integration's entity. */
export const F = (eid: string, cls: string | null, platform = 'shelly'): RegEntry =>
  ({ entity_id: eid, platform, unique_id: `${platform}-${eid}`, device_id: 'dev-other', device_class: null, original_device_class: cls });

export const V12 = '2026.12.2';
export const run = (prefs: unknown, registry: Record<string, RegEntry | null>, haVersion: string | null = V12, watchRefs?: ReadonlySet<string>): CheckOutput =>
  checkEnergyPrefs({ prefs, registry, haVersion, catalog, watchRefs });
export const stateOf = (out: CheckOutput, atMs = 0, nowMs = 1000) =>
  energySettingsStateFields({ lastSuccess: { atMs, out }, lastAttempt: { atMs, ok: true, failure: null } }, nowMs);

const HERE = dirname(fileURLToPath(import.meta.url));
export interface LiveFixture { ha_version: string; prefs: Record<string, unknown>; registry: Record<string, RegEntry | null> }
/** The masked live capture; device classes derived from the discovery tables (they were not captured live). */
export function liveFixture(): LiveFixture {
  const j = JSON.parse(readFileSync(resolve(HERE, '../fixtures/energyPrefsLive.json'), 'utf8')) as LiveFixture;
  for (const e of Object.values(j.registry)) if (e) { e.device_class = null; e.original_device_class = clsOf(e.unique_id ?? ''); }
  return j;
}

/** A fake Home Assistant websocket: auth, then an answer to every command type (unknown types get an error). */
export class FakeWs extends EventEmitter implements WsLike {
  sent: Array<Record<string, any>> = [];
  closed = false;
  constructor(private script: {
    version?: string | null; prefs?: unknown; prefsErr?: string; registry?: Record<string, RegEntry | null>;
    invalid?: boolean; entriesErr?: string; silent?: boolean;
  }) {
    super();
    setImmediate(() => this.emit('message', JSON.stringify({ type: 'auth_required', ha_version: script.version ?? V12 })));
  }
  send(d: string) {
    const m = JSON.parse(d); this.sent.push(m);
    if (this.script.silent && m.type !== 'auth') return;
    setImmediate(() => {
      if (m.type === 'auth') {
        this.emit('message', JSON.stringify(this.script.invalid ? { type: 'auth_invalid' } : { type: 'auth_ok', ...(this.script.version === null ? {} : { ha_version: this.script.version ?? V12 }) }));
      } else if (m.type === 'energy/get_prefs') {
        this.emit('message', JSON.stringify(this.script.prefsErr
          ? { id: m.id, type: 'result', success: false, error: { code: this.script.prefsErr, message: 'x' } }
          : { id: m.id, type: 'result', success: true, result: this.script.prefs }));
      } else if (m.type === 'config/entity_registry/get_entries') {
        this.emit('message', JSON.stringify(this.script.entriesErr
          ? { id: m.id, type: 'result', success: false, error: { code: this.script.entriesErr } }
          : { id: m.id, type: 'result', success: true, result: Object.fromEntries((m.entity_ids as string[]).map((e) => [e, this.script.registry?.[e] ?? null])) }));
      } else {
        // a write would be answered as done: the client must never have sent it
        this.emit('message', JSON.stringify({ id: m.id, type: 'result', success: true, result: null }));
      }
    });
  }
  close() { this.closed = true; }
  terminate() { this.closed = true; }
}
export const fakeWs = (script: ConstructorParameters<typeof FakeWs>[0]) => { const w = new FakeWs(script); return { w, factory: () => w }; };
