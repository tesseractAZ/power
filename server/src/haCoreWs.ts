/**
 * haCoreWs.ts — a read-only Home Assistant websocket session for the Energy-settings check.
 *
 * The add-on reaches Core's websocket API through the Supervisor's proxy (ws://supervisor/core/websocket) with
 * its SUPERVISOR_TOKEN, as haStatistics.ts does for the statistics import. Through that proxy the add-on acts as
 * the Supervisor's user, an administrator, and the proxy itself refuses only `supervisor/` and `hassio/` commands.
 * So the one guard against a write is here: `call()` sends nothing but the two reads in READ_ONLY_WS_TYPES, and
 * refuses every other type before a frame is built. The private `send` is reached only from the auth answer and
 * from `call()`.
 *
 * Protocol: auth_required → {type: 'auth'} → auth_ok (which carries `ha_version`) or auth_invalid; then
 * {id, type, …} commands answered by {id, type: 'result', success, result | error}, matched by id. One session
 * timer covers the whole session; when it fires the socket is ended and any pending call answers 'closed'. Every
 * path through a session ends in close() or that timer, so no call waits longer than the session's timeout.
 */
import { EventEmitter } from 'node:events';

/** The only commands this client sends: both are reads (energy/websocket_api.py, config/entity_registry.py). */
export const READ_ONLY_WS_TYPES: readonly string[] = Object.freeze(['energy/get_prefs', 'config/entity_registry/get_entries']);
export const HA_WS_URL = 'ws://supervisor/core/websocket';
export const SESSION_TIMEOUT_MS = 20_000;

export interface WsLike extends EventEmitter { send(data: string): void; close(): void; terminate?(): void }
export type WsFactory = (url: string) => WsLike;
export interface WsResult { success: boolean; result?: unknown; error?: { code?: string; message?: string } }
export interface HaWsSession {
  /** Home Assistant's version, from auth_ok (null when it named none) */
  readonly haVersion: string | null;
  call(type: string, body?: Record<string, unknown>): Promise<WsResult>;
  close(): void;
}

export function openHaWs(opts: { token: string; factory: WsFactory; url?: string; timeoutMs?: number }): Promise<HaWsSession> {
  const ws = opts.factory(opts.url ?? HA_WS_URL);
  const timeoutMs = opts.timeoutMs ?? SESSION_TIMEOUT_MS;
  const pending = new Map<number, (r: WsResult) => void>();
  let nextId = 0;
  let closed = false;
  let haVersion: string | null = null;
  const end = (why: string) => {
    if (closed) return;
    closed = true;
    try { if (ws.terminate) ws.terminate(); else ws.close(); } catch { /* already gone */ }
    for (const done of pending.values()) done({ success: false, error: { code: 'closed', message: why } });
    pending.clear();
  };
  /** The one place a frame leaves this module. */
  const send = (frame: { type: string; [k: string]: unknown }): void => { ws.send(JSON.stringify(frame)); };
  return new Promise((resolve, reject) => {
    // Not unref'd: the timer is what bounds a session, so it must fire even when nothing else is pending. close() clears it.
    const timer = setTimeout(() => { end('timeout'); reject(new Error(`no answer from Home Assistant within ${timeoutMs / 1000} s`)); }, timeoutMs);
    const session: HaWsSession = {
      get haVersion() { return haVersion; },
      call(type, body = {}) {
        if (!READ_ONLY_WS_TYPES.includes(type)) return Promise.resolve({ success: false, error: { code: 'refused', message: `${type} is not a read this client sends` } });
        if (closed) return Promise.resolve({ success: false, error: { code: 'closed', message: 'session closed' } });
        nextId += 1;
        const id = nextId;
        return new Promise<WsResult>((done) => { pending.set(id, done); send({ ...body, id, type }); });
      },
      close() { clearTimeout(timer); end('closed'); },
    };
    ws.on('error', (e: Error) => { clearTimeout(timer); end(e?.message ?? 'socket error'); reject(e instanceof Error ? e : new Error(String(e))); });
    ws.on('close', () => { clearTimeout(timer); end('socket closed'); reject(new Error('the socket closed before Home Assistant accepted the token')); });
    ws.on('message', (raw: unknown) => {
      let m: { type?: unknown; id?: unknown; success?: unknown; result?: unknown; error?: WsResult['error']; ha_version?: unknown };
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m?.type === 'auth_required') send({ type: 'auth', access_token: opts.token });
      else if (m?.type === 'auth_ok') { haVersion = typeof m.ha_version === 'string' ? m.ha_version : null; resolve(session); }
      else if (m?.type === 'auth_invalid') { clearTimeout(timer); end('auth_invalid'); reject(new Error('Home Assistant refused the add-on token')); }
      else if (m?.type === 'result' && typeof m.id === 'number') {
        const done = pending.get(m.id);
        if (!done) return;
        pending.delete(m.id);
        done({ success: m.success === true, result: m.result, error: m.error });
      }
    });
  });
}
