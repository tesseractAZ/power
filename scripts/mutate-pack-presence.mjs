#!/usr/bin/env node
/**
 * mutate-pack-presence.mjs — committed harness for the v1.172.0 ghost-pack-slot rule
 * (server/src/packPresence.ts, wired in server/src/snapshot.ts).
 *
 * WHY COMMITTED: hiding a pack is a life-safety decision in both directions. Too eager and
 * a live pack vanishes from the alarms; too timid and a pulled pack's frozen readings feed
 * alerts, the recorder and analytics forever (Core 4, 2026-09-20). Each rail is one
 * comparison wide.
 *
 *   node scripts/mutate-pack-presence.mjs
 *
 * ★ Anchor-asserted; a red subset baseline aborts; restores in a finally block and on
 *   SIGINT/SIGTERM/SIGHUP; refuses to start over a leftover mutant marker.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const PP = resolve(SERVER, 'src/packPresence.ts');
const SNAP = resolve(SERVER, 'src/snapshot.ts');

const SUBSET = ['test/packPresence.test.ts'];

const MUTANTS = [
  {
    id: 'i. ★★★ the count rule hides without the Core giving a positive count',
    file: PP,
    find: '  if (packCount != null && Number.isInteger(packCount) && packCount >= 1 && packs.length > packCount) {',
    to: '  if (packs.length > (packCount ?? 0)) { /* MUTANT */',
    why: 'A transient bpNum of 0 (the reconnect-zero trap) or a missing one hides live packs from every alarm.',
  },
  {
    id: 'ii. ★★★ a slot is hidden without being clearly behind the others',
    file: PP,
    find: '      if (keptFloor - since(c) >= PACK_STALE_MS) hideSet.set(c.num, c);',
    to: '      if (true) hideSet.set(c.num, c); /* MUTANT */',
    why: 'Right after a restart every slot is first-seen at once; a quiet night then hides a live pack at random.',
  },
  {
    id: 'iii. ★★ a repeated serial hides a slot that is still MOVING',
    file: PP,
    find: '      if (newest - since(g) >= PACK_STALE_MS) { hideSet.set(g.num, g); byRule2.add(g.num); }',
    to: '      if (true) { hideSet.set(g.num, g); byRule2.add(g.num); } /* MUTANT */',
    why: 'Two live slots that report one serial (a vendor glitch) lose one of them from every alarm.',
  },
  {
    id: 'iv. ★★★ the repeated-serial rule is removed',
    file: PP,
    find: '    if (group.length < 2) continue;',
    to: '    continue; /* MUTANT */',
    why: 'With no pack count, a renumbered pack’s old slot lingers forever at frozen readings.',
  },
  {
    id: 'v. ★★★ the REST refresh path skips the rule',
    file: SNAP,
    find: '    if (cur.projection?.kind === \'dpu\') cur.stream = streamAfterBody(cur.stream, cur.projection.soc, this.dpuBodyIsNew(sn, cur.projection)); // v1.221.0 — a body can bear out a percent the stream carried, or deny it\n    this.hidePhantomPacks(sn, cur);',
    to: '    if (cur.projection?.kind === \'dpu\') cur.stream = streamAfterBody(cur.stream, cur.projection.soc, this.dpuBodyIsNew(sn, cur.projection)); // v1.221.0 — a body can bear out a percent the stream carried, or deny it /* MUTANT */',
    why: 'Every five-minute REST refresh brings the ghost slot back until the next MQTT delta.',
  },
  {
    id: 'vi. ★★★ the MQTT merge path skips the rule',
    file: SNAP,
    find: '    cur.projection = projectByProduct(cur.productName, merged);\n    this.hidePhantomPacks(sn, cur);',
    to: '    cur.projection = projectByProduct(cur.productName, merged); /* MUTANT */',
    why: 'The ~1 Hz MQTT deltas re-project with the ghost slot — the panel flickers it back every second.',
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant (subset, then the full suite on a subset pass) is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-pack-presence', mutants: MUTANTS, subset: SUBSET, root: REPO });
