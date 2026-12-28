import type { DeviceSnapshot } from './types';
import { shp2ConnectedDpuSns, isShp2Connected } from './shp2Membership';

/**
 * v1.176.0 — how old is the data on screen? Pure, so the server suite runs it
 * (server/test/dashboardFreshness.test.ts), the same way it runs shp2Membership.
 *
 * The dashboard used to answer from two signals that cannot see stale data:
 *   - "updated Ns ago" printed `snapshot.generatedAt`, which the server bumps on every
 *     poll FAILURE (snapshot.ts setDeviceError) — so the harder the cloud fails, the
 *     fresher the header looked. Per-device `lastUpdated` is the clock that is NOT
 *     bumped by a failure (v0.97.0), so freshness is read from it instead.
 *   - the LIVE pill was the WebSocket's readyState alone. A socket stays open while the
 *     server has nothing new to send (the 2026-09-22 03:17-03:28 cloud outage), so the
 *     pill stayed green over data eleven minutes old.
 * And the relative time only re-rendered when a snapshot arrived, so a silent pipe froze
 * the header at whatever age it last printed.
 */

/** Mirrors the server's "Telemetry stale" alarm (alerts.ts STALE_MS): the age at which the
 *  alarm engine itself stops trusting a device's reading. */
export const TELEMETRY_STALE_MS = 3 * 60_000;

/** A polled card's payload is stale once it has missed this many of its own polls. */
export const POLL_STALE_MISSES = 2.5;

/**
 * v1.216.7 — the header pill's tooltip: the rule linkState applies, in words. It said "every
 * panel/Core reading is under 3 minutes old", but homeDevices leaves out every Core the EcoFlow
 * cloud lists offline, every Core with no projection yet, and bench spares, so with all three wired
 * Cores dark for weeks the pill read LIVE on the panel's reading alone beside a sentence vouching
 * for the Cores. The text names the set the check covers; it is true whether or not the Cores report.
 * v1.217.0 — and the server's own verdict on each panel's reading (readbackFresh) is part of the rule: the
 * pill read LIVE above a panel the server counted not fresh for as long as that panel's last reading stayed under
 * 3 minutes old. A
 * change of that verdict younger than one frame interval (PANEL_VERDICT_GRACE_MS) is not yet counted, so a
 * 6-second /status blip does not flip the pill; both sentences say so.
 */
export const LINK_PILL_TITLE =
  'LIVE = linked to the server; the latest reading from each panel and from each online Core wired to a panel ' +
  '(every online Core, before a panel has listed its slots) is under 3 minutes old; and no panel\'s reading has been counted not fresh ' +
  'by the server for 30 seconds or more. ' +
  'A Core the EcoFlow cloud lists offline, or one the add-on has no reading of at all, is not part of this check. ' +
  'STALE = linked, but one of those readings is older than that or has not arrived since the add-on started, ' +
  'or the server has counted a panel\'s reading not fresh for 30 seconds or more (the panel last known offline in the EcoFlow cloud, a replayed cloud copy, ' +
  'or no new reading within the server\'s 5-minute window); figures on screen may be out of date. ' +
  'LINKING = (re)connecting. OFFLINE = no link to the server.';

/** v1.217.0 — the server's window for a panel reading to count as fresh (shp2Membership.ts SHP2_READBACK_STALE_MS;
 *  server/test/shp2CardStaleCue.test.ts holds the two equal). */
export const PANEL_READBACK_WINDOW_MS = 5 * 60_000;

/** v1.217.0 — one frame interval: the server rebuilds the dashboard frame when none has gone out for this long
 *  (server/src/wsFrameCache.ts WS_FRAME_MAX_AGE_MS; the test holds the two equal). A not-fresh verdict younger than this
 *  does not turn the pill STALE. */
export const PANEL_VERDICT_GRACE_MS = 30_000;

const validMs = (t: unknown): number | null => (typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : null);

/**
 * v1.217.0 — since when the server has NOT counted this panel's reading as fresh, as far as the frame tells; null while it
 * does (or from a server that sends no verdict). The earliest onset among the causes in force: listed offline
 * (onlineChangedAtMs), a replayed cloud copy (contentStaleSinceMs, the payload's freeze; the latch sets minutes later, so
 * this only ages it), a reading on screen older than the window (v1.225.0, shownBodySinceMs + PANEL_READBACK_WINDOW_MS), no quota
 * inside the window (the last quota + PANEL_READBACK_WINDOW_MS, once that is past). A cause
 * with no known onset — offline since the add-on started, no quota at all — counts as long ago (0), and so does a
 * not-fresh verdict none of the fields explains.
 */
export function panelNotFreshSinceMs(
  d: Pick<DeviceSnapshot, 'readbackFresh' | 'online' | 'onlineChangedAtMs' | 'contentStaleSinceMs' | 'shownBodySinceMs' | 'lastQuotaAtMs' | 'lastTelemetryAtMs'>,
  serverNowMs: number,
): number | null {
  if (d.readbackFresh !== false) return null;
  const onsets: number[] = [];
  if (d.online !== true) onsets.push(validMs(d.onlineChangedAtMs) ?? 0);
  if (d.contentStaleSinceMs != null) onsets.push(validMs(d.contentStaleSinceMs) ?? 0);
  const shown = validMs(d.shownBodySinceMs);
  if (shown != null && shown + PANEL_READBACK_WINDOW_MS <= serverNowMs) onsets.push(shown + PANEL_READBACK_WINDOW_MS);
  const q = validMs(d.lastQuotaAtMs) ?? validMs(d.lastTelemetryAtMs);
  if (q == null) onsets.push(0);
  else if (q + PANEL_READBACK_WINDOW_MS <= serverNowMs) onsets.push(q + PANEL_READBACK_WINDOW_MS);
  return onsets.length > 0 ? Math.min(...onsets) : 0;
}

/** v1.217.0 — does this panel's not-fresh verdict turn the pill STALE? Only once it is PANEL_VERDICT_GRACE_MS old. */
export function panelVerdictStale(
  d: Pick<DeviceSnapshot, 'readbackFresh' | 'online' | 'onlineChangedAtMs' | 'contentStaleSinceMs' | 'shownBodySinceMs' | 'lastQuotaAtMs' | 'lastTelemetryAtMs'>,
  serverNowMs: number,
): boolean {
  const since = panelNotFreshSinceMs(d, serverNowMs);
  return since != null && serverNowMs - since >= PANEL_VERDICT_GRACE_MS;
}

/** The WebSocket's state. Defined here (and re-exported by useSnapshot) so this module stays
 *  free of browser-only imports — the server's non-DOM test build type-checks it. */
export type ConnState = 'connecting' | 'open' | 'closed';
export type LinkState = 'live' | 'stale' | 'linking' | 'offline';

/** Is this device a Smart Home Panel? By PROJECTION when there is one, else by IDENTITY
 *  (productName). After a restart while the panel is dark, it is listed by /device/list but
 *  has no projection yet — a projection-keyed test dropped it from the home set, and the
 *  pill then read LIVE on the Cores alone while the panel had no reading at all (the same
 *  restart door the server closed in v1.140.0 by keying panels on identity). */
export function isPanel(d: DeviceSnapshot): boolean {
  if (d.projection?.kind === 'shp2') return true;
  if (d.projection) return false;
  return /smart\s*home\s*panel/i.test(d.productName ?? '');
}

/** The devices whose readings the dashboard's headline figures are made of: every panel
 *  (by identity), and the Cores wired to one that are ONLINE. An offline Core is out of
 *  every headline figure (the Energy flow card counts online Cores only) and has its own
 *  alarm; letting its frozen clock drive the pill turned it amber for the whole outage —
 *  days, for a Core that has been dark that long — and trained the operator to ignore it.
 *  Bench spares and accessory devices are excluded. On a cold boot with no connection table
 *  observed, every online DPU stands in, the same fallback the Energy flow card uses. */
export function homeDevices(devices: Record<string, DeviceSnapshot>): DeviceSnapshot[] {
  const list = Object.values(devices);
  const connected = shp2ConnectedDpuSns(devices);
  return list.filter((d) => {
    if (isPanel(d)) return true;
    if (d.projection?.kind !== 'dpu' || !d.online) return false;
    return connected.size > 0 ? isShp2Connected(d.sn, connected) : true;
  });
}

/** When this device's figures on screen were last TRUE, on the server clock.
 *  - `lastTelemetryAtMs`: bumped only when telemetry content lands (not by a /status flip,
 *    not by a failed poll). Absent = no content since the add-on started. There is NO
 *    fallback to `lastUpdated`: after a restart, a panel whose quota keeps failing while its
 *    /status topic flips gets `lastUpdated` stamped by each flip, and a fallback read that as
 *    a fresh reading — LIVE over a panel with blank figures. The web bundle ships in the same
 *    image as the server, so there is no older server to fall back for.
 *  - A panel replaying a cloud shadow (`contentStaleSinceMs`) keeps answering every poll
 *    with 200 OK and a replayed body, so its telemetry clock stays fresh while its figures
 *    are frozen — the server raises "Panel data is stale" for exactly this (21 episodes
 *    2026-09-13..21, 2-18 min each). Its figures are as old as the shadow.
 *  - v1.225.0 — one whose cloud goes back to readings it had served before (`shownBodySinceMs`): its figures are as old as the
 *    first arrival of the reading on screen, hours at times, and that is before the replay began.
 *  0 = never reported. */
export function readingAt(d: DeviceSnapshot): number {
  const t = d.lastTelemetryAtMs ?? 0;
  if (!(t > 0)) return 0;
  return Math.min(t, d.shownBodySinceMs ?? d.contentStaleSinceMs ?? t);
}

/** The OLDEST home reading — the device whose figures on screen are most out of date. Null
 *  when a home device has never reported: it is on screen as blanks, not as fresh data. */
export function oldestHomeTelemetryAt(devices: Record<string, DeviceSnapshot>): number | null {
  const home = homeDevices(devices);
  if (home.length === 0) return null;
  let oldest = Infinity;
  for (const d of home) {
    const t = readingAt(d);
    if (!(t > 0)) return null;
    if (t < oldest) oldest = t;
  }
  return Number.isFinite(oldest) ? oldest : null;
}

/** What the header pill says. An open socket is necessary for LIVE, not sufficient: the
 *  oldest home reading must also be inside TELEMETRY_STALE_MS, and (v1.217.0) no panel's not-fresh
 *  verdict may be PANEL_VERDICT_GRACE_MS old (panelVerdictStale). `serverNowMs` is "now" on the
 *  SERVER's clock (browser now − the offset useSnapshot measures), because every reading
 *  time it is compared against is server-stamped. */
export function linkState(conn: ConnState, devices: Record<string, DeviceSnapshot> | null, serverNowMs: number): LinkState {
  if (conn === 'closed') return 'offline';
  if (conn === 'connecting') return 'linking';
  if (!devices) return 'linking';
  const oldest = oldestHomeTelemetryAt(devices);
  if (oldest == null || serverNowMs - oldest > TELEMETRY_STALE_MS) return 'stale';
  // v1.217.0 — and the server's own verdict on each panel's reading, once it is a frame interval old.
  if (homeDevices(devices).some((d) => isPanel(d) && panelVerdictStale(d, serverNowMs))) return 'stale';
  return 'live';
}

/** Is a polled card's last good payload too old to present as current? Null lastOkAt =
 *  never fetched successfully. */
export function pollStale(lastOkAt: number | null, nowMs: number, intervalMs: number): boolean {
  return lastOkAt == null || nowMs - lastOkAt > POLL_STALE_MISSES * intervalMs;
}

/** A day-window payload whose day is over. Rendering it would present yesterday's totals
 *  under "since 12:00 AM" — the label reads identically for either midnight. The server
 *  sends `dayEndMs` (the local midnight that ends the payload's day), which is exact across
 *  daylight-saving changes; a fixed 24 h blanked a fall-back day's last hour (25 h day).
 *  Without it (an older server) the payload's `sinceMs` + 24 h is the estimate. Both are
 *  server-clock times, so `serverNowMs` must be too. */
export function dayWindowExpired(
  win: { sinceMs?: number | null; dayEndMs?: number | null } | null | undefined,
  serverNowMs: number,
): boolean {
  if (!win) return false;
  if (win.dayEndMs != null) return serverNowMs >= win.dayEndMs;
  return win.sinceMs != null && serverNowMs - win.sinceMs >= 24 * 3_600_000;
}

/** The "as of" text for a stale polled card. A time of day alone reads as TODAY — "as of
 *  3:00 PM" at 4 PM looked an hour old when it could be 25 — so anything not from today
 *  names its day. Both arguments are the browser's clock (the fetch completed here). */
export function staleAsOf(lastOkAt: number | null, nowMs: number): string | null {
  if (lastOkAt == null) return null;
  const d = new Date(lastOkAt);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === new Date(nowMs).toDateString()) return time;
  return `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

/** The browser-minus-server clock offset after one more frame: the MINIMUM sample since the
 *  socket opened (NTP-style). A sample is skew + that frame's transport delay; a client
 *  falling behind a backlog of queued frames sees the delay grow, and taking the latest
 *  sample absorbed the growing lag as "skew" — the header kept reading ~20 s while the
 *  figures on screen were minutes old. The minimum is skew plus the least delay seen. */
export function nextClockOffset(prevMin: number | null, sample: number): number {
  return prevMin == null || sample < prevMin ? sample : prevMin;
}
