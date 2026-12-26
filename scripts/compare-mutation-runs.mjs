#!/usr/bin/env node
/**
 * compare-mutation-runs.mjs <run A> <run B> — two runs of ONE mutation harness, compared mutant by mutant: the verdict, and WHICH tests
 * killed it. A test that kills a mutant in one run and not in the other did so by luck (a wait tested at its exact bound on a clock that
 * runs, an order two timers happen to fire in): the kill is not evidence, and the same test can fail the unmutated tree under load.
 * One harness lived one run in three on such a kill before v1.220.3, and its baseline aborted in one copy of seven.
 *
 *   MUTATE_NAME_ALL=1 node scripts/mutate-<x>.mjs > a.txt; MUTATE_NAME_ALL=1 node scripts/mutate-<x>.mjs > b.txt
 *   node scripts/compare-mutation-runs.mjs a.txt b.txt
 *
 * MUTATE_NAME_ALL prints every killer (the first four otherwise). Exit 0: the same; 1: they differ; 2: a run cannot be read whole.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/** The mutants of a run's output: id → { verdict, by, cut }. `cut`: the run named only the first of its killers. PURE. */
export function parseRun(text) {
  const run = new Map();
  let at = null;
  for (const line of text.split('\n')) {
    const v = /^  (KILLED|SURVIVED|INVALID)\s+(\S.*)$/.exec(line);
    if (v) { at = { verdict: v[1], by: [], cut: false }; run.set(v[2].trim(), at); continue; }
    if (at == null) continue;
    const k = /^\s+✖ (.+)$/.exec(line);
    if (k) at.by.push(k[1]);
    else if (/^\s+… and \d+ more$/.test(line)) at.cut = true;
    else if (/^\d+\/\d+ mutants killed/.test(line)) at = null;
  }
  return run;
}

/** The differences of two runs, a line each; `cut`: the mutants one of the runs did not name every killer of. PURE. */
export function compareRuns(a, b) {
  const lines = [];
  const cut = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id), y = b.get(id);
    if (x == null || y == null) { lines.push(`${id}: only in run ${x == null ? 'B' : 'A'}`); continue; }
    if (x.verdict !== y.verdict) { lines.push(`${id}: ${x.verdict} in run A, ${y.verdict} in run B`); continue; }
    if (x.cut || y.cut) { cut.push(id); continue; }
    const onlyA = x.by.filter((t) => !y.by.includes(t)), onlyB = y.by.filter((t) => !x.by.includes(t));
    for (const t of onlyA) lines.push(`${id}: killed by "${t}" in run A only`);
    for (const t of onlyB) lines.push(`${id}: killed by "${t}" in run B only`);
  }
  return { lines, cut };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [fa, fb] = process.argv.slice(2);
  if (!fa || !fb) { console.error('usage: compare-mutation-runs.mjs <run A> <run B>'); process.exit(2); }
  const [a, b] = [fa, fb].map((f) => parseRun(readFileSync(f, 'utf8')));
  if (a.size === 0 || b.size === 0) { console.error(`no mutant in ${a.size === 0 ? fa : fb}`); process.exit(2); }
  const { lines, cut } = compareRuns(a, b);
  for (const l of lines) console.log(l);
  if (cut.length) console.error(`${cut.length} mutant(s) not compared: not every killer is named (run the harness with MUTATE_NAME_ALL=1): ${cut.slice(0, 5).join(', ')}${cut.length > 5 ? ', …' : ''}`);
  console.log(`${a.size} mutants in run A, ${b.size} in run B: ${lines.length} difference(s)`);
  process.exit(lines.length ? 1 : cut.length ? 2 : 0);
}
