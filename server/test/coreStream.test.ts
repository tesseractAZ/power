/**
 * v1.221.0 — A CORE'S PERCENT AS ITS OWN STREAM CARRIES IT (src/coreStream.ts): what makes it a reading, bound by bound.
 *
 * A percent a message carried stands until the next one, and the projection it would be compared with is written by that
 * same message: one wrong message drove a rung of the SoC ladder, or re-armed one. Pure functions: no clock here. The
 * same on the real store and the real ladders: test/ladderStandInOutage.test.ts.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { CORE_PERCENT_AGREE_PCT, STREAM_STEP_PCT, streamAfterBody, streamAfterMessage } from '../src/coreStream.js';
import type { DeviceStream } from '../src/coreStream.js';
import { SHP2_READBACK_STALE_MS } from '../src/shp2Membership.js';

const T = Date.UTC(2026, 11, 25, 12, 0, 0);
const SEC = 1000;
/** A run whose newest message is ten seconds old, its percent taken a minute ago. */
const run = (soc?: number, odd?: number, denied = false): DeviceStream => ({
  lastAtMs: T - 10 * SEC,
  ...(soc != null ? { soc: { pct: soc, atMs: T - 60 * SEC } } : {}), ...(odd != null ? { odd: { pct: odd, atMs: T - 10 * SEC, ...(denied ? { denied: true as const } : {}) } } : {}),
});

test('★★★ a percent within two points of the one last taken in the run is taken by itself; further than that it is kept apart, and not read', () => {
  assert.equal(STREAM_STEP_PCT, 2);
  for (const pct of [58, 59, 60, 61, 62]) {
    // `shownBefore` says nothing here (a body of another time): the step alone decides.
    assert.deepEqual(streamAfterMessage(run(60), T, pct, 90), { lastAtMs: T, soc: { pct, atMs: T } }, `60 to ${pct}`);
  }
  for (const pct of [57.99, 62.01, 0, 100]) {
    assert.deepEqual(streamAfterMessage(run(60), T, pct, 60), { lastAtMs: T, soc: { pct: 60, atMs: T - 60 * SEC }, odd: { pct, atMs: T } }, `60 to ${pct}`);
  }
});

test('★★★ ...unless the message before it said the same, within two points: the stream has said it twice, whether or not a body denied the first', () => {
  for (const denied of [false, true]) {
    for (const pct of [43, 44, 45, 46, 47]) assert.deepEqual(streamAfterMessage(run(60, 45, denied), T, pct, 60), { lastAtMs: T, soc: { pct, atMs: T } }, `45, then ${pct}`);
    for (const pct of [42.99, 47.01]) assert.deepEqual(streamAfterMessage(run(60, 45, denied), T, pct, 60), { lastAtMs: T, soc: { pct: 60, atMs: T - 60 * SEC }, odd: { pct, atMs: T } }, `45, then ${pct}`);
  }
  // In a run whose first percent nothing has borne out.
  assert.deepEqual(streamAfterMessage(run(undefined, 45), T, 44, null), { lastAtMs: T, soc: { pct: 44, atMs: T } });
});

test('★★★ ...unless the Core SHOWED it within a point just before the message: a REST body, or a message before it, says the same', () => {
  assert.equal(CORE_PERCENT_AGREE_PCT, 1);
  for (const shown of [44, 45, 46]) assert.deepEqual(streamAfterMessage(run(60), T, 45, shown).soc, { pct: 45, atMs: T }, `shown ${shown}`);
  for (const shown of [43.99, 46.01, null]) assert.deepEqual(streamAfterMessage(run(60), T, 45, shown).odd, { pct: 45, atMs: T }, `shown ${shown}`);
  // The first percent of a run has nothing before it in the run.
  assert.deepEqual(streamAfterMessage(undefined, T, 45, 45), { lastAtMs: T, soc: { pct: 45, atMs: T } });
  assert.deepEqual(streamAfterMessage(undefined, T, 45, null), { lastAtMs: T, odd: { pct: 45, atMs: T } });
  assert.deepEqual(streamAfterMessage(undefined, T, 45, 60), { lastAtMs: T, odd: { pct: 45, atMs: T } });
});

test('★★★ a REST body that comes after bears out the odd percent it agrees with, within a point, new or served again', () => {
  for (const isNew of [true, false]) for (const denied of [false, true]) {
    const odd = run(60, 45, denied);
    for (const shown of [44, 45, 46]) assert.deepEqual(streamAfterBody(odd, shown, isNew), { lastAtMs: odd.lastAtMs, soc: { pct: 45, atMs: T - 10 * SEC } }, `a body at ${shown}`);
  }
  assert.equal(streamAfterBody(undefined, 45, true), undefined);
  const plain = run(60);
  assert.equal(streamAfterBody(plain, 45, true), plain, 'nothing odd: a body is not a message');
});

test('★★★ a body with NEW content that shows the percent last taken denies the odd one; the same body served again denies nothing', () => {
  const odd = run(60, 45);
  for (const shown of [59, 60, 61]) {
    assert.deepEqual(streamAfterBody(odd, shown, true), run(60, 45, true), `a new body at ${shown}`);
    assert.equal(streamAfterBody(odd, shown, false), odd, `the body of before at ${shown}`);
  }
  for (const shown of [58.99, 61.01, 43.99, 46.01, 0, null, Number.NaN]) assert.equal(streamAfterBody(odd, shown, true), odd, `a body at ${shown}`);
  // Nothing was taken in this run: there is nothing to go back to.
  const first = run(undefined, 45);
  assert.equal(streamAfterBody(first, 60, true), first);
});

test('★★★ one wrong message, then the true one: the wrong one is forgotten, and what was taken before it never moved', () => {
  let s = streamAfterMessage(run(60), T, 0, 60);
  assert.deepEqual([s.soc?.pct, s.odd?.pct], [60, 0]);
  s = streamAfterMessage(s, T + 1 * SEC, 60, 0);
  assert.deepEqual(s, { lastAtMs: T + 1 * SEC, soc: { pct: 60, atMs: T + 1 * SEC } });
  // A message without a percent (pack power, PV) leaves both where they are.
  const both = streamAfterMessage(run(60, 0), T, null, null);
  assert.deepEqual(both, { lastAtMs: T, soc: { pct: 60, atMs: T - 60 * SEC }, odd: { pct: 0, atMs: T - 10 * SEC } });
});

test('★★ what is outside 0 to 100, or no number, is no percent', () => {
  for (const bad of [-1, 100.01, 255, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.deepEqual(streamAfterMessage(run(60), T, bad, bad), { lastAtMs: T, soc: { pct: 60, atMs: T - 60 * SEC } }, `${bad}`);
  }
  assert.equal(streamAfterMessage(run(1), T, 0, null).soc?.pct, 0);
  assert.equal(streamAfterMessage(run(99), T, 100, null).soc?.pct, 100);
});

test('★★★ a silence of more than five minutes, or a clock set back, begins a new run: nothing of the one before is carried over', () => {
  const at = (ms: number) => streamAfterMessage(run(60, 45), T - 10 * SEC + ms, null, null);
  assert.deepEqual(at(SHP2_READBACK_STALE_MS), { ...run(60, 45), lastAtMs: T - 10 * SEC + SHP2_READBACK_STALE_MS });
  const later = T - 10 * SEC + SHP2_READBACK_STALE_MS + 1;
  assert.deepEqual(at(SHP2_READBACK_STALE_MS + 1), { lastAtMs: later });
  assert.deepEqual(at(0), { ...run(60, 45) }, 'the same instant is the same run');
  assert.deepEqual(at(-1), { lastAtMs: T - 10 * SEC - 1 });
  // The first percent of the new run is not measured against the old run's.
  assert.deepEqual(streamAfterMessage(run(60), later, 60, null).odd, { pct: 60, atMs: later });
});
