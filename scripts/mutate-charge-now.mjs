#!/usr/bin/env node
/**
 * mutate-charge-now.mjs — committed mutation harness for the v1.84.0 Charge
 * Now responder (server/src/chargeNowResponder.ts, pure decision core).
 *
 * WHY COMMITTED: this module WRITES to a device in response to an inference
 * chain. Every rail that keeps it bounded — the storm hold, the episode
 * latch, the daily cap, the readback loop — fails SILENT-DANGEROUS: without
 * them it fights the operator, writes unbounded, or trusts a cloud ACK the
 * way the night-charge actuator did on 2026-08-16.
 *
 *   node scripts/mutate-charge-now.mjs
 *
 * ★ Anchor-asserted; mutates in place, restores in finally.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = resolve(REPO, 'server');
const MOD = resolve(SERVER, 'src/chargeNowResponder.ts');
const IX = resolve(SERVER, 'src/index.ts'); // v1.231.0

const SUBSET = ['test/chargeNowResponder.test.ts'];

const MUTANTS = [
  {
    id: 'i. ★★★ the storm hold is gone — the responder overrides a pre-storm pre-charge',
    find: "  if (i.stormPrepActive) {",
    to: "  if (false as boolean) {",
    why: 'An operator deliberately buying on-peak ahead of a storm would have force-charge silently turned off under them.',
  },
  {
    id: 'ii. ★★ the episode latch is gone — it responds every tick of a continuous episode',
    find: "  if (state.episodeLatched) return { kind: 'none' };",
    to: "  /* MUTANT */",
    why: 'A standing episode would push/write every 60 seconds until the condition cleared.',
  },
  {
    id: 'iii. ★★ the daily cap is gone — unbounded writes against a determined operator',
    find: "  if (state.actionsToday >= CHARGE_NOW_DAILY_CAP) {",
    to: "  if (false as boolean) {",
    why: 'The operator re-enabling Charge Now on purpose would be fought forever, two writes per episode.',
  },
  {
    id: 'iv. ★ readback success inverts — still-ON verifies as OFF',
    find: "    if (open.length === 0) {",
    to: "    if (i.slots != null) {",
    why: 'The v1.79.0 phantom, reborn: a write that never took effect would be declared verified.',
  },
  {
    id: 'v. ★ advisory mode writes — the default configuration is no longer read-only',
    find: "  if (i.mode === 'advisory') {\n    state.episodeLatched = true;\n    return { kind: 'advise', on: named };\n  }",
    to: "  /* MUTANT */",
    why: 'Every installation on the default option would start issuing device writes.',
  },
  {
    id: 'vi. ★★★ the readback takes a body of before the write',
    find: "(readAfterMs > 0 ? i.slots",
    to: "((true as boolean) ? i.slots",
    why: 'An OFF that landed "did not take effect" while the cloud serves older bodies, and one of before Charge Now was on confirms a lost one.',
  },
  {
    id: 'vii. ★★ the retry goes out inside the write path\'s own cooldown',
    find: "export const FORCE_OFF_RETRY_AFTER_MS = 6 * 60_000;",
    to: "export const FORCE_OFF_RETRY_AFTER_MS = 3 * 60_000;",
    why: 'It is refused every time, and the push says that there was one.',
  },
  {
    id: 'viii. ★★ the retry goes out with the draw over',
    find: "sinceMs >= FORCE_OFF_RETRY_AFTER_MS && i.verdictActive && ",
    to: "sinceMs >= FORCE_OFF_RETRY_AFTER_MS && ",
    why: 'Charge Now that was switched on again after the peak is switched off.',
  },
  {
    id: 'ix. ★★★ the night\'s own force charge is switched off by a late retry',
    find: "    if (i.nightCharging) {",
    to: "    if (false as boolean) {",
    why: 'Its slots read ON after an OFF of ours, and are written OFF inside the charge window.',
  },
  {
    id: 'x. ★ a body seconds after the write says that it did not take',
    find: "readAfterMs >= FORCE_OFF_VERIFY_AFTER_MS ? open",
    to: "readAfterMs > 0 ? open",
    why: 'The panel had not had its three minutes: the push says something nobody has read.',
  },
  {
    id: 'xi. ★ a slot the body says nothing of counts as OFF',
    find: "pv.slots.filter((n) => reads(n) !== false);",
    to: "pv.slots.filter((n) => reads(n) === true);",
    why: 'An absence confirms the write.',
  },
  {
    id: 'xii. ★ the retry is of every slot, the confirmed one too',
    find: "state.pendingVerify = { ...pv, slots: open, off };",
    to: "/* MUTANT */",
    why: 'A slot that was read OFF, and that someone has switched ON again since, is switched off by the retry of the other.',
  },
  {
    id: 'xiii. ★ with the draw over it is given up after six minutes',
    find: "(pv.retries > 0 ? 1 : 2) * FORCE_OFF_RETRY_AFTER_MS",
    to: "FORCE_OFF_RETRY_AFTER_MS",
    why: 'The new body two minutes later would have confirmed it.',
  },
  {
    id: 'xiv. ★★★ the retry goes out ahead of a storm',
    find: "i.verdictActive && !i.stormPrepActive && pv.retries",
    to: "i.verdictActive && pv.retries",
    why: 'A storm advisory comes up a minute after the first write: someone who charges ahead of it is switched off.',
  },
  {
    id: 'xv. ★ what the first try had confirmed is forgotten with the second',
    find: "state.pendingVerify = { slots: open, off, writtenAtMs",
    to: "state.pendingVerify = { slots: open, off: [], writtenAtMs",
    why: 'The log names one slot of two as switched off.',
  },
  {
    id: "xvi. ★★ slots that are not read end the episode (v1.231.0)",
    find: "  if (i.verdictUnread === true) return { kind: 'none' };\n",
    to: "  /* MUTANT */\n",
    why: "The same charging is advised against a second time.",
  },
  {
    id: "xvii. ★★ …because the tick does not say so",
    file: IX,
    find: "      verdictUnread: obs.verdict.unread != null,\n",
    to: "      /* MUTANT */\n",
    why: "The rule stands, and is not fed.",
  },
];

// Mutants run in parallel, each in its own copy of the tree (scripts/lib/mutateParallel.mjs);
// the verdict procedure per mutant is unchanged.
import { runMutantsParallel } from './lib/mutateParallel.mjs';
await runMutantsParallel({ name: 'mutate-charge-now', mutants: MUTANTS.map((m) => ({ file: MOD, ...m })), subset: SUBSET, root: REPO });
