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
 * WHAT. The body is rebuilt on a new store change (as before), or when it is WS_FRAME_MAX_AGE_MS old;
 * a refresh tick resends it to every open socket once it is due. Nothing here touches the store: no
 * 'change' is emitted, so the recorder, the analytics and the alarms are untouched by construction.
 */

/** One frame interval: a body this old is rebuilt, and a refreshed frame goes out to every open socket. */
export const WS_FRAME_MAX_AGE_MS = 30_000;

/** How often the refresh checks whether a frame is due. A due frame goes out within this of falling due. */
export const WS_FRAME_REFRESH_TICK_MS = 5_000;

/** Is a body built at `builtAtMs` due for a rebuild at `nowMs`? Never built: due. */
export function frameDue(builtAtMs: number, nowMs: number, maxAgeMs: number = WS_FRAME_MAX_AGE_MS): boolean {
  return !(builtAtMs > 0) || nowMs - builtAtMs >= maxAgeMs;
}

export interface FrameCache {
  /** The cached body: rebuilt on a new store change, or once it is due. */
  body(): string;
  /** A rebuilt frame is due (the body is WS_FRAME_MAX_AGE_MS old, or was never built). */
  due(): boolean;
}

/**
 * `build` serializes the snapshot (snapshotForClient); `seq` is the store's frame sequence (bumped once
 * per 'change' emit), so one body is shared by every client per emit, exactly as before.
 */
export function createFrameCache(
  build: () => string,
  seq: () => number,
  now: () => number = Date.now,
  maxAgeMs: number = WS_FRAME_MAX_AGE_MS,
): FrameCache {
  let builtSeq = -1;
  let builtAtMs = 0;
  let body = '';
  return {
    body(): string {
      const t = now();
      const s = seq();
      if (s !== builtSeq || frameDue(builtAtMs, t, maxAgeMs)) {
        body = build();
        builtSeq = s;
        builtAtMs = t;
      }
      return body;
    },
    due(): boolean {
      return frameDue(builtAtMs, now(), maxAgeMs);
    },
  };
}

/**
 * Every `tickMs`, when the cached body is due, `sendAll` resends a frame (which rebuilds the body) to every
 * open socket. Returns the stop function. The timer is unref'd: it never keeps the process alive.
 */
export function startFrameRefresh(
  cache: Pick<FrameCache, 'due'>,
  sendAll: () => void,
  tickMs: number = WS_FRAME_REFRESH_TICK_MS,
): () => void {
  const t = setInterval(() => {
    if (cache.due()) sendAll();
  }, tickMs);
  t.unref?.();
  return () => clearInterval(t);
}
