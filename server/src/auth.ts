/**
 * v0.9.60 — Write-auth gate, extracted from index.ts.
 *
 * Background:
 *   The defense-in-depth audit in v0.9.62 added `requireWriteAuth` to
 *   protect POST/PUT/DELETE routes and admin GETs. The gate accepts a
 *   request when ANY of three conditions hold:
 *
 *     1. Home Assistant Ingress — an ingress header (`X-Forwarded-Prefix`,
 *        or the deprecated `X-Ingress-Path`) AND a TCP peer that is the
 *        Supervisor itself (SUPERVISOR_IPV4, 172.30.32.2). Home Assistant Core
 *        sets the headers on every ingress request and the Supervisor passes
 *        them on after checking the ingress session; the headers alone are
 *        forgeable on the published port, by another add-on, and by any reverse
 *        proxy that adds X-Forwarded-Prefix itself, so the source address is
 *        what authenticates (see isSupervisorSource, hasIngressHeader).
 *     2. Same-origin: the `Origin` header matches a dashboard URL we
 *        served (the React UI fetching its own backend).
 *     3. Explicit token: the `X-Panel-Write-Token` header equals the
 *        bootstrap token (constant-time compare).
 *
 *   Originally inlined into index.ts so the surface stayed small. This
 *   extraction lets the helpers be unit-tested with Fastify `inject()`
 *   without booting the whole add-on. Production behavior is unchanged
 *   — index.ts now constructs an `Auth` via `createAuth(...)` and uses
 *   the returned helpers and preHandler identically.
 *
 * The module is side-effect-free at import. Token bootstrap only runs
 * when `createAuth` is called.
 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { IncomingHttpHeaders } from 'node:http';
import type { FastifyRequest, FastifyReply } from 'fastify';

/**
 * Build the panel's same-origin allow-list from host + port: the configured
 * host, homeassistant.local, localhost, 127.0.0.1 and [::1], each on http and
 * https at `port` only. createAuth adds TUI_TRUSTED_ORIGINS entries verbatim.
 * Read by requireWriteAuth (exact match) and by isAllowedOrigin (CORS, /ws,
 * /console/ws).
 */
export function buildSameOrigins(host: string, port: number): Set<string> {
  return new Set<string>([
    `http://${host}:${port}`,
    `https://${host}:${port}`,
    `http://homeassistant.local:${port}`,
    `https://homeassistant.local:${port}`,
    `http://localhost:${port}`,
    `https://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `https://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
    `https://[::1]:${port}`,
  ]);
}

/** HA dashboard origins we expect Lovelace cards / browsers to come from. */
export const HA_DASHBOARD_ORIGINS = new Set<string>([
  'http://homeassistant.local:8123',
  'https://homeassistant.local:8123',
  'http://homeassistant:8123',
  'https://homeassistant:8123',
  'http://homeassistant.local:8787',
  'https://homeassistant.local:8787',
]);

/**
 * Matches a cross-origin `Origin` from a LAN-style host, on ANY port or none:
 *   scheme  `http` or `https` (lower-case, as browsers serialize it);
 *   host    an IPv4 literal in 10/8, 127/8 (loopback), 192.168/16 or
 *           172.16/12, or a single-label mDNS name `<label>.local`
 *           (one [A-Za-z0-9-]+ label, so `a.b.local` does NOT match);
 *   port    optional `:` + 1–5 digits (octets and port are not range-checked).
 * NOT matched: public IPs and domains (including `*.ui.nabu.casa`), bare
 * names (`homeassistant`, `localhost`), IPv6 literals (`[::1]`), 169.254/16,
 * 100.64/10, other suffixes (`.lan`, `.home.arpa`), `null`, or any value with
 * a path or trailing slash. Those pass only via HA_DASHBOARD_ORIGINS or the
 * exact same-origin set (buildSameOrigins + TUI_TRUSTED_ORIGINS).
 * Read only by isAllowedOrigin (CORS and the /ws and /console/ws upgrade
 * checks); requireWriteAuth never consults it, so a LAN match never
 * authorizes a write.
 */
// v1.47.2/v1.47.3 — the port suffix is optional (HA behind a reverse proxy or
// the companion app arrives on the default http/https port, no explicit
// :port), which fixes the /console websocket for those LAN paths. v1.47.3
// REMOVED the blanket `*.ui.nabu.casa` alternative added in v1.47.2: a
// WebSocket upgrade is not subject to SOP, so the server-side Origin check is
// the only CSWSH defense, and matching the ENTIRE Nabu Casa namespace let any
// tenant's page (including an attacker's own <id>.ui.nabu.casa) pass the gate.
// Remote access to /console is via HA ingress (auth-gated by HA, not by this
// Origin check); a specific remote origin can be allow-listed explicitly with
// the TUI_TRUSTED_ORIGINS option. The host must be a private-range IP or
// *.local — arbitrary internet origins do not match.
export const LAN_ORIGIN_RE =
  /^https?:\/\/(?:(?:10|127)\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|[a-zA-Z0-9-]+\.local)(?::\d{1,5})?$/;

/**
 * Cross-origin allow-list: an exact same-origin member, an exact
 * HA_DASHBOARD_ORIGINS member, or a LAN_ORIGIN_RE match. Used by the
 * @fastify/cors origin callback and by the /ws and /console/ws upgrade Origin
 * checks (index.ts). requireWriteAuth does NOT use it.
 */
export function isAllowedOrigin(origin: string, sameOrigins: Set<string>): boolean {
  if (sameOrigins.has(origin)) return true;
  if (HA_DASHBOARD_ORIGINS.has(origin)) return true;
  if (LAN_ORIGIN_RE.test(origin)) return true;
  return false;
}

/**
 * v1.213.4 — the Supervisor's own address on the hassio network: the Supervisor attaches itself at
 * DOCKER_IPV4_NETWORK_MASK[2] of the fixed 172.30.32.0/23 (supervisor/docker/network.py), and its
 * ingress proxy connects to the add-on from there (verified live: ingress → 172.30.32.2).
 */
export const SUPERVISOR_IPV4 = '172.30.32.2';

/**
 * True when the request's TCP peer is the HA Supervisor itself (SUPERVISOR_IPV4). Genuine Ingress
 * traffic ALWAYS originates from the Supervisor; a request arriving on the directly-published :8787
 * LAN port presents the real client IP instead (direct-LAN → the client's 192.168.x address).
 * v1.213.4: the address itself, no longer the whole 172.30.32.0/23 — that network also holds every
 * add-on (172.30.33.0/24) and the gateway 172.30.32.1 that host-network processes connect from, and
 * a reverse proxy among them adds X-Forwarded-Prefix on its own.
 *
 * Because the Fastify server runs with trustProxy OFF, `req.ip` is the raw,
 * unspoofable socket peer — not a client-supplied X-Forwarded-For. So this lets
 * `requireWriteAuth` honor the (otherwise trivially forgeable) ingress headers
 * (hasIngressHeader: X-Forwarded-Prefix or X-Ingress-Path) ONLY when the request
 * genuinely came through the Supervisor, closing the LAN-forge bypass.
 */
export function isSupervisorSource(ip: string | undefined | null): boolean {
  if (!ip) return false;
  // Node reports IPv4-mapped IPv6 as ::ffff:172.30.32.2 — normalize it.
  const v4 = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;
  return v4 === SUPERVISOR_IPV4;
}

/**
 * True when the request carries a header Home Assistant Core sets on every ingress request
 * (homeassistant/components/hassio/ingress.py `_init_header`, passed on unchanged by the
 * Supervisor): `X-Forwarded-Prefix`, sent since Core 2026.12.0, or `X-Ingress-Path`, deprecated in
 * 2026.12.0 (hassio/const.py names 2027.12 for its removal). Either one marks the request as
 * ingress, so the gate holds on Core before 2026.12 (X-Ingress-Path only), 2026.12 to the removal
 * (both) and after it (X-Forwarded-Prefix only). Only presence is read, never the value: Core before
 * 2026.12 passes a client's X-Forwarded-Prefix on unchanged, which matters only to an app that reads
 * the value (the add-on's web client takes its prefix from the page's own path). A marker, not a credential: anything that
 * reaches the port can send either header, so requireWriteAuth honours it only together with
 * isSupervisorSource.
 */
export function hasIngressHeader(headers: IncomingHttpHeaders): boolean {
  return Boolean(headers['x-forwarded-prefix'] || headers['x-ingress-path']);
}

/* ─── token bootstrap ─────────────────────────────────────────────── */

export interface TokenLogger {
  info: (msg: string) => void;
  warn: (msg: string) => void;
}

/**
 * Read PANEL_WRITE_TOKEN from env; auto-generate + persist if missing.
 * Stored mode-0600 at the supplied path so it survives restarts and is
 * readable only by the add-on user.
 *
 * Returns the resolved token. Logger is optional — when omitted (e.g.
 * from tests) we silently swallow log messages.
 */
export function loadOrCreateWriteToken(
  writeTokenPath: string,
  log: TokenLogger = { info: () => {}, warn: () => {} },
): string {
  const envTok = process.env.PANEL_WRITE_TOKEN;
  if (envTok && envTok.length >= 16) return envTok;
  // TOCTOU hardening (CodeQL js/file-system-race): read directly instead of
  // exists→read→write — ENOENT lands in the same catch the old existsSync
  // false-branch skipped to, so absent/unreadable/too-short all regenerate.
  try {
    const t = readFileSync(writeTokenPath, 'utf8').trim();
    if (t.length >= 16) return t;
  } catch { /* fall through to regenerate */ }
  const fresh = randomUUID();
  try {
    mkdirSync(dirname(writeTokenPath), { recursive: true });
    writeFileSync(writeTokenPath, fresh + '\n', { mode: 0o600 });
    try { chmodSync(writeTokenPath, 0o600); } catch { /* best-effort */ }
    log.info(
      `panel: write-token auto-generated and saved to ${writeTokenPath} — ` +
      `required for write endpoints from cross-origin clients`,
    );
  } catch (e: any) {
    log.warn(
      `panel: could not persist write-token to ${writeTokenPath}: ` +
      `${e?.message ?? e}. Token still active in memory for this run.`,
    );
  }
  return fresh;
}

/**
 * Constant-time string compare; safe for unequal lengths.
 *
 * When the lengths differ we still perform a same-length timingSafeEqual
 * against a zero scratch buffer so the function runs in
 * length-independent time — without that branch an attacker could probe
 * the token length by measuring response time.
 */
export function tokenEquals(provided: string, expectedBuf: Buffer): boolean {
  const b = Buffer.from(provided, 'utf8');
  if (b.length !== expectedBuf.length) {
    const scratch = Buffer.alloc(expectedBuf.length);
    timingSafeEqual(expectedBuf, scratch);
    return false;
  }
  return timingSafeEqual(expectedBuf, b);
}

/* ─── preHandler factory ──────────────────────────────────────────── */

export interface Auth {
  /** The resolved write token (env-provided or auto-generated). */
  token: string;
  /** Absolute path the token was persisted to. */
  tokenPath: string;
  /** Same-origin allow-list (panel host + port + localhost + HA). */
  sameOrigins: Set<string>;
  /** Pre-built buffer for constant-time compare. */
  tokenBuf: Buffer;
  /** The Fastify preHandler that enforces write auth. */
  requireWriteAuth: (
    req: FastifyRequest,
    reply: FastifyReply,
    done: (err?: Error) => void,
  ) => void;
  /** CORS origin callback for `@fastify/cors`. */
  corsOriginCallback: (
    origin: string | undefined,
    cb: (err: Error | null, allow: boolean) => void,
  ) => void;
}

export interface AuthOptions {
  /** Panel host (defaults to env HOST or "::"). */
  host: string;
  /** Panel port. */
  port: number;
  /** Directory to persist the auto-generated token under (default /data). */
  dataDir?: string;
  /** Optional logger (defaults to silent — tests skip the chatter). */
  log?: TokenLogger;
}

/**
 * Build the auth object — runs token bootstrap, prepares helpers, and
 * returns a ready-to-register preHandler. Side-effects (token file I/O)
 * happen only on this call, not at module import.
 */
export function createAuth(opts: AuthOptions): Auth {
  const dataDir = opts.dataDir ?? process.env.DATA_DIR ?? '/data';
  const tokenPath = resolve(dataDir, 'panel-write-token.txt');
  const sameOrigins = buildSameOrigins(opts.host, opts.port);
  // v1.47.3 — operator-declared trusted browser origins (comma-separated exact
  // origins, e.g. a specific Nabu Casa URL for direct remote /console access).
  // Empty by default; each entry is an EXACT match, never a wildcard, so it
  // cannot widen the gate to a whole namespace.
  for (const o of (process.env.TUI_TRUSTED_ORIGINS ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    sameOrigins.add(o);
  }
  const token = loadOrCreateWriteToken(tokenPath, opts.log);
  const tokenBuf = Buffer.from(token, 'utf8');

  const requireWriteAuth = (
    req: FastifyRequest,
    reply: FastifyReply,
    done: (err?: Error) => void,
  ): void => {
    // 1. HA Ingress — Core sets X-Forwarded-Prefix (since 2026.12) and the
    //    deprecated X-Ingress-Path; the Supervisor passes them on. Either header
    //    ALONE is forgeable by anything that can reach the directly-published
    //    :8787 LAN port, so we additionally pin the TCP source to the Supervisor
    //    network (req.ip is the unspoofable socket peer; trustProxy is off).
    //    Both must hold for the ingress bypass.
    if (hasIngressHeader(req.headers) && isSupervisorSource(req.ip)) return done();

    // 2. Same-origin: the dashboard fetching its own backend.
    const origin = req.headers.origin?.toString();
    if (origin && sameOrigins.has(origin)) return done();

    // 3. Explicit token.
    const provided = req.headers['x-panel-write-token']?.toString();
    if (provided && tokenEquals(provided, tokenBuf)) return done();

    reply.code(401).send({
      error: 'write-auth-required',
      hint: 'set X-Panel-Write-Token header or use HA ingress',
    });
  };

  const corsOriginCallback = (
    origin: string | undefined,
    cb: (err: Error | null, allow: boolean) => void,
  ): void => {
    if (!origin) return cb(null, true); // same-origin, curl, server-side
    if (isAllowedOrigin(origin, sameOrigins)) return cb(null, true);
    return cb(null, false);
  };

  return { token, tokenPath, sameOrigins, tokenBuf, requireWriteAuth, corsOriginCallback };
}
