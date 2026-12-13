#!/usr/bin/env node
/**
 * mutate-ingress-marker.mjs — committed harness for v1.213.4: the write gate's ingress bypass
 * (server/src/auth.ts requireWriteAuth gate 1, hasIngressHeader).
 *
 * WHY COMMITTED: Home Assistant Core sets X-Forwarded-Prefix on every ingress request since
 * 2026.12 and marks X-Ingress-Path deprecated. A gate that reads one header only refuses every write
 * from the sidebar on a Core without it; a gate that drops either half of the pair (an ingress header
 * AND the Supervisor's own address) lets any LAN client write by sending the header, and a pin widened
 * to the hassio network lets a reverse proxy there (which adds X-Forwarded-Prefix itself) write.
 *
 *   node scripts/mutate-ingress-marker.mjs
 *
 * ★ Anchor-asserted; a red subset baseline aborts; restores in a finally block and on
 *   SIGINT/SIGTERM/SIGHUP; refuses to start over a leftover mutant marker. backupWindow.test.ts
 *   listens on a port: run it outside a sandbox that forbids that.
 */
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const AU = resolve(SERVER, 'src/auth.ts');

const SUBSET = ['test/auth.test.ts', 'test/backupWindow.test.ts'];

const HEADER = "  return Boolean(headers['x-forwarded-prefix'] || headers['x-ingress-path']);";
const GATE = '    if (hasIngressHeader(req.headers) && isSupervisorSource(req.ip)) return done();';

const MUTANTS = [
  {
    id: 'IM-1. ★★★ X-Forwarded-Prefix is not read (X-Ingress-Path only, as before v1.213.4)',
    file: AU,
    find: HEADER,
    to: "  return Boolean(headers['x-ingress-path']); /* MUTANT */",
    why: 'On a Core that sends X-Forwarded-Prefix alone, every write and admin read from the sidebar is refused (401).',
  },
  {
    id: 'IM-2. ★★★ X-Ingress-Path is not read',
    file: AU,
    find: HEADER,
    to: "  return Boolean(headers['x-forwarded-prefix']); /* MUTANT */",
    why: 'On a Core before 2026.12 (X-Ingress-Path only) every write from the sidebar is refused.',
  },
  {
    id: 'IM-3. ★★★ the Supervisor source is not required',
    file: AU,
    find: GATE,
    to: '    if (hasIngressHeader(req.headers)) return done(); /* MUTANT */',
    why: 'Any client that reaches the published port writes by sending either header.',
  },
  {
    id: 'IM-4. ★★★ the ingress header is not required',
    file: AU,
    find: GATE,
    to: '    if (isSupervisorSource(req.ip)) return done(); /* MUTANT */',
    why: "Every request from the Supervisor network passes the gate, not only the ingress requests Home Assistant authenticated.",
  },
  {
    id: 'IM-5. ★★★ either half is enough',
    file: AU,
    find: GATE,
    to: '    if (hasIngressHeader(req.headers) || isSupervisorSource(req.ip)) return done(); /* MUTANT */',
    why: 'A forged header from the LAN writes, and so does any request from the Supervisor network.',
  },
  {
    id: 'IM-6. ★★★ the source pin is the whole hassio network again',
    file: AU,
    find: '  return v4 === SUPERVISOR_IPV4;',
    to: '  return /^172\\.30\\.3[23]\\.\\d{1,3}$/.test(v4); /* MUTANT */',
    why: 'A reverse proxy running as an add-on or on the host network adds X-Forwarded-Prefix itself: every request it forwards writes with no token, a cross-site simple POST included.',
  },
  {
    id: 'IM-7. ★★ the IPv4-mapped form is not normalized',
    file: AU,
    find: "  const v4 = ip.startsWith('::ffff:') ? ip.slice('::ffff:'.length) : ip;",
    to: '  const v4 = ip; /* MUTANT */',
    why: 'The add-on listens dual-stack, so the Supervisor arrives as ::ffff:172.30.32.2: every sidebar write is refused.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs).
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-ingress-marker', mutants: MUTANTS, subset: SUBSET, root: REPO });
