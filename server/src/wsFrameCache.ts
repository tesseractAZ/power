/**
 * v1.217.0 — the dashboard's snapshot frame body, cached per store change AND rebuilt once it is
 * WS_FRAME_MAX_AGE_MS old, so the verdicts stamped at build time age on the server's clock without a
 * store change.
 *
 * WHY. snapshotForClient stamps each panel's `readbackFresh` (shp2ReadbackFresh), its `backupTimers` and
 * the grid's `panelFresh` with the clock of the build, and the frame was built and sent only on a store
 * 'change'. In a full cloud or WAN outage nothing changes the store — the device-list poll throws before
 * setDeviceList, a failed poll only logs, an MQTT close only logs — so the last frame kept
 * `readbackFresh: true` indefinitely and a reconnecting client got that cached body: the panel card, the
 * Core cards, the Battery tab and the Energy flow card all showed the frozen panel as fresh while Home
 * Assistant, which judges freshness at request time, published its sensors as unknown.
 *
 * WHAT. The body is rebuilt on a new store change (as before), or when it is WS_FRAME_MAX_AGE_MS old. A
 * refresh tick rebuilds it and sends it to every open socket once none has gone to them all for that long.
 * Two clocks: a client that connects asks for the body too, and may rebuild it, but only that client is sent
 * it, so a connect must not hold off the refresh for the others. Nothing here touches the store: no 'change'
 * is emitted, so the recorder, the analytics and the alarms are untouched by construction.
 */

/** One frame interval: a body this old is rebuilt, and open sockets sent no frame for this long are sent one. */
export const WS_FRAME_MAX_AGE_MS = 30_000;

/** How often the refresh checks whether a frame is due. A due frame goes out within this of falling due. */
export const WS_FRAME_REFRESH_TICK_MS = 5_000;

/** Is a body built, or a frame sent to every open socket, at `atMs` a frame interval old at `nowMs`? Never: due. */
export function frameDue(atMs: number, nowMs: number, maxAgeMs: number = WS_FRAME_MAX_AGE_MS): boolean {
  return !(atMs > 0) || nowMs - atMs >= maxAgeMs;
}

export interface FrameCache {
  /** The cached body: rebuilt on a new store change, or once it is WS_FRAME_MAX_AGE_MS old. */
  body(): string;
  /** No frame has gone to every open socket for WS_FRAME_MAX_AGE_MS. */
  due(): boolean;
  /** A send to every open socket starts: the next body() is rebuilt, and due() counts from now. */
  startSendToAll(): void;
}

/**
 * `build` serializes the snapshot (snapshotForClient); `seq` is the store's frame sequence (bumped once
 * per 'change' emit), so one body is shared by every client per emit, exactly as before. The first body() after
 * a new `seq` is asked for by that change's own fan-out (one 'change' listener per open socket, run inside the
 * emit), or, with no socket open then, by the one client connecting: either way every open socket is sent it.
 */
export function createFrameCache(
  build: () => string,
  seq: () => number,
  now: () => number = Date.now,
  maxAgeMs: number = WS_FRAME_MAX_AGE_MS,
): FrameCache {
  let builtSeq = -1;
  let builtAtMs = 0;
  let sentToAllAtMs = 0;
  let body = '';
  return {
    body(): string {
      const t = now();
      const s = seq();
      if (s !== builtSeq || frameDue(builtAtMs, t, maxAgeMs)) {
        body = build();
        if (s !== builtSeq) sentToAllAtMs = t;
        builtSeq = s;
        builtAtMs = t;
      }
      return body;
    },
    due(): boolean {
      return frameDue(sentToAllAtMs, now(), maxAgeMs);
    },
    startSendToAll(): void {
      builtAtMs = 0;
      sentToAllAtMs = now();
    },
  };
}

/** One refresh tick: when a frame is due, `sendAll` sends every open socket a body rebuilt for this send. */
export function refreshTick(cache: Pick<FrameCache, 'due' | 'startSendToAll'>, sendAll: () => void): void {
  if (!cache.due()) return;
  cache.startSendToAll();
  sendAll();
}

/** refreshTick every `tickMs`. Returns the stop function. The timer is unref'd: it never keeps the process alive. */
export function startFrameRefresh(
  cache: Pick<FrameCache, 'due' | 'startSendToAll'>,
  sendAll: () => void,
  tickMs: number = WS_FRAME_REFRESH_TICK_MS,
): () => void {
  const t = setInterval(() => refreshTick(cache, sendAll), tickMs);
  t.unref?.();
  return () => clearInterval(t);
}
