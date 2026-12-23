/**
 * v1.187.18 — every module-level result cache in analytics.ts is either reset when the worker's
 * device basis changes (resetWorkerReportCaches) or listed here with the reason it need not be.
 *
 * The reset is only as good as its list: a cache added later and left out of it would latch a
 * boot-time partial basis for its whole TTL again (2026-10-11 12:23: the degradation report served
 * 4 packs of 24 for 30 min; 13 of 25 worker reports could do the same). This test reads the source,
 * so a new `let xCache` / `const xCache = new Map` fails here until it is placed in one list.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/analytics.ts'), 'utf8');

/** Caches the basis reset deliberately leaves alone, each with its reason. */
const NOT_RESET: Record<string, string> = {
  stormPrepCache: 'the NWS feed only (no device input), and read on the main thread by the alert monitor',
  dailyEnergyWhCache: 'closed-day energy integrals keyed by (day, SN, metrics): immutable once the day has ended, unless rows leave samples (v1.188.1: resetWorkerSampleCaches clears it then)',
  eqSeriesCache: 'bucketed recorder series keyed by (SN, metrics), topped up by tail: raw history, not a result (cleared by resetWorkerSampleCaches when rows leave samples)',
  dispatchCache: 'main thread (index.ts /api/dispatch-plan): keyed on the forecast\'s generatedAt instead',
  panelSolarBasisCache: 'v1.220.0 — the panel solar basis reads no Core record a device arrival changes, and dropping it took the runway to no solar and back: the reset marks it due instead (panelSolarBasisDue; resetWorkerSampleCaches drops it when rows leave samples)',
  riskCache: 'main thread (index.ts /api/pack-risk): keyed on the generatedAt of its four input reports instead',
};

function moduleCaches(): string[] {
  const names = new Set<string>();
  for (const m of SRC.matchAll(/^let\s+(\w+Cache)\b/gm)) names.add(m[1]);
  for (const m of SRC.matchAll(/^const\s+(\w+Cache)\s*=\s*new Map\b/gm)) names.add(m[1]);
  return [...names].sort();
}

function resetBody(): string {
  const at = SRC.indexOf('export function resetWorkerReportCaches(): void {');
  assert.ok(at >= 0, 'resetWorkerReportCaches exists');
  return SRC.slice(at, SRC.indexOf('\n}\n', at));
}

const resetsIt = (body: string, name: string) =>
  new RegExp(`^\\s*${name}\\s*=\\s*null;`, 'm').test(body) || new RegExp(`^\\s*${name}\\.clear\\(\\);`, 'm').test(body);

test('★★★ every module-level analytics cache is reset on a basis change, or allowlisted with a reason', () => {
  const caches = moduleCaches();
  assert.ok(caches.length >= 25, `the scan found the caches (${caches.length})`);
  const body = resetBody();
  const missing = caches.filter((c) => !resetsIt(body, c) && !(c in NOT_RESET));
  assert.deepEqual(missing, [], 'add each to resetWorkerReportCaches, or to NOT_RESET with the reason');
});

test('★★ the allowlist is not stale, and nothing is both reset and exempt', () => {
  const caches = new Set(moduleCaches());
  const body = resetBody();
  for (const [name, why] of Object.entries(NOT_RESET)) {
    assert.ok(caches.has(name), `${name} is allowlisted but no longer exists`);
    assert.ok(why.length > 20, `${name}: a reason`);
    assert.ok(!resetsIt(body, name), `${name} is allowlisted AND reset — pick one`);
  }
});

test('the reset names only caches that exist (a typo there resets nothing)', () => {
  const caches = new Set(moduleCaches());
  for (const m of resetBody().matchAll(/^\s*(\w+)(?:\s*=\s*null|\.clear\(\));/gm)) {
    assert.ok(caches.has(m[1]), `${m[1]} is reset but is not a module cache`);
  }
});

// v1.204.0 — 27: the planning layer's three (planningForecastCache, planningProbabilisticCache,
// planningMultiDayCache), keyed by the evening E and reset with the rest.
// v1.218.0 — 29: the forecast cards' panel display basis (panelSolarBasisCache) and its walk on one forecast
// (panelSolarCache), reset with the rest and written only under cacheWritable().
// v1.220.0 — 28 and 6: the basis stands through a device arrival, marked due; its walk is still reset.
test('the inventory as of v1.220.0: 28 reset, 6 exempt', () => {
  const body = resetBody();
  const caches = moduleCaches();
  assert.equal(caches.filter((c) => resetsIt(body, c)).length, 28);
  // By name: the scan sees both (a `let …Cache` at the top level); the walk is reset, the basis marked due.
  for (const c of ['panelSolarBasisCache', 'panelSolarCache']) assert.ok(caches.includes(c), `${c} is a module cache the scan sees`);
  assert.ok(resetsIt(body, 'panelSolarCache'), 'the walk is reset on a basis change');
  assert.match(body, /^\s*panelSolarBasisDue = true;/m, 'the basis is marked due on a basis change');
  assert.equal(caches.filter((c) => c in NOT_RESET).length, 6);
  // Dropped, with the last accepted one and the wait, when rows leave samples; and written only by a flight on the current basis.
  const at = SRC.indexOf('export function resetWorkerSampleCaches(): void {');
  const sample = SRC.slice(at, SRC.indexOf('\n}\n', at));
  for (const v of ['panelSolarBasisCache', 'panelSolarAccepted', 'panelBasisWait']) assert.match(sample, new RegExp(`^\\s*${v} = null;`, 'm'), v);
  assert.match(SRC, /if \(cacheWritable\(\)\) \{\n\s*panelSolarBasisCache = \{ asOfDay:/);
  assert.equal([...SRC.matchAll(/panelSolarBasisCache = \{/g)].length, 1);
});

test('★★★ every write to a reset cache is gated on cacheWritable (a superseded flight writes none of them)', () => {
  // A flight still running on the old basis after the reset must not leave its result behind:
  // flights on two bases can resume from one shared promise (the weather fetch), so a write and
  // a read on the other basis fall in the same microtask drain (analytics/flightBasis.ts).
  const body = resetBody();
  const reset = moduleCaches().filter((c) => resetsIt(body, c));
  const lines = SRC.split('\n');
  const writes: string[] = [];
  const ungated: string[] = [];
  const pats = reset.map((c) => ({ c, re: new RegExp(`\\b${c}\\s*=\\s*\\{|\\b${c}\\.set\\(`) }));
  lines.forEach((line, i) => {
    for (const { c, re } of pats) {
      if (re.test(line)) {
        writes.push(`${i + 1}: ${c}`);
        if (!line.includes('cacheWritable()')) ungated.push(`${i + 1}: ${line.trim()}`);
      }
    }
  });
  assert.ok(writes.length >= 24, `the scan found the writes (${writes.length})`);
  assert.deepEqual(ungated, [], 'gate each write on cacheWritable()');
});
