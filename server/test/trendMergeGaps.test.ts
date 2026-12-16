/**
 * v1.188.1 (review) — the Overview trend charts show a held device's gap as a break, not as its
 * last reading painted flat.
 *
 * The history endpoint omits a bucket with no sample, and since the freshness gate a device the
 * EcoFlow cloud lists offline has no rows at all. TrendChart merged its series onto the union of
 * their timestamps carrying each series' last value forward without bound, and drew `connectNulls`:
 * a held Core sat flat at its last value across the gap while a sibling reported, and a one-device
 * chart drew one straight segment across it. The merge is now web/src/charts/trendMerge.ts (pure),
 * tested here; the chart's wiring is pinned at the end.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { mergeTrendSeries, trendGapMs, TREND_GAP_MS, clipToWindow, clipSeriesToWindow, type TrendPoint } from '../../web/src/charts/trendMerge.js';

const MIN = 60_000;
const H = 60 * MIN;
const A = { key: 'COREXXX00XXX0001|pv_total', label: 'Core 1 PV' };
const B = { key: 'COREXXX00XXX0002|pv_total', label: 'Core 2 PV' };
const every = (from: number, to: number, stepMs: number, v: (ts: number) => number): TrendPoint[] => {
  const out: TrendPoint[] = [];
  for (let ts = from; ts <= to; ts += stepMs) out.push({ ts, value: v(ts) });
  return out;
};

/** v0.22.0's merge, verbatim in effect: the last value carried forward without bound. */
function legacyMerge(series: Array<{ key: string; label: string }>, data: Record<string, TrendPoint[]>) {
  const all = new Set<number>();
  const idx: Record<string, Map<number, number>> = {};
  for (const s of series) {
    const m = new Map<number, number>();
    for (const p of data[s.key] ?? []) { all.add(p.ts); if (!m.has(p.ts)) m.set(p.ts, p.value); }
    idx[s.key] = m;
  }
  const last: Record<string, number | null> = {};
  for (const s of series) last[s.key] = null;
  return [...all].sort((a, b) => a - b).map((ts) => {
    const row: Record<string, number | null> = { ts };
    for (const s of series) { if (idx[s.key].has(ts)) last[s.key] = idx[s.key].get(ts)!; row[s.label] = last[s.key]; }
    return row;
  });
}

test('trendGapMs — two heartbeats, or two buckets when the buckets are longer', () => {
  assert.equal(TREND_GAP_MS, 10 * MIN);
  assert.equal(trendGapMs(), 10 * MIN);
  assert.equal(trendGapMs(60), 10 * MIN, 'the Overview charts (60 s buckets)');
  assert.equal(trendGapMs(900), 30 * MIN);
});

test('★★★ a Core held for 2 h while its sibling reports: null across the gap, not its last value', () => {
  const data = {
    [A.key]: [...every(0, 2 * H, MIN, (t) => 2000 + (t / MIN) % 300), ...every(4 * H, 5 * H, MIN, (t) => 2500 + (t / MIN) % 7)],
    [B.key]: every(0, 5 * H, MIN, (t) => 2300 + (t / MIN) % 500),
  };
  const rows = mergeTrendSeries([A, B], data, trendGapMs(60));
  const inGap = rows.filter((r) => r.ts! > 2 * H && r.ts! < 4 * H);
  assert.ok(inGap.length >= 119);
  assert.ok(inGap.every((r) => r[A.label] === null), '★★★ no value is drawn for the held Core');
  assert.ok(inGap.every((r) => typeof r[B.label] === 'number'), 'the sibling is unchanged');
  const legacy = legacyMerge([A, B], data).filter((r) => r.ts! > 2 * H && r.ts! < 4 * H);
  assert.equal(new Set(legacy.map((r) => r[A.label])).size, 1, 'v0.22.0 painted the last pre-hold value flat across it');
});

test('★★ a constant metric restated every 5 min is carried between its heartbeats, exactly as before', () => {
  const data = {
    [A.key]: every(0, 2 * H, 5 * MIN, () => 0),
    [B.key]: every(0, 2 * H, MIN, (t) => 900 + (t / MIN) % 13),
  };
  const rows = mergeTrendSeries([A, B], data, trendGapMs(60));
  assert.ok(rows.every((r) => r[A.label] === 0), 'no break between two heartbeats');
  assert.deepEqual(rows, legacyMerge([A, B], data), '★★ gap-free data merges byte for byte as before');
});

test('★★ a one-series chart breaks across a gap: a null row is placed just inside it', () => {
  const data = { [A.key]: [...every(0, H, MIN, (t) => t / MIN), ...every(3 * H, 4 * H, MIN, (t) => t / MIN)] };
  const rows = mergeTrendSeries([A], data, trendGapMs(60));
  const brk = rows.filter((r) => r.ts! > H && r.ts! < 3 * H);
  assert.deepEqual(brk, [{ ts: H + 1, [A.label]: null }], 'one break row, so the line does not run straight across');
  assert.equal(rows.length, data[A.key].length + 1);
});

test('★★ a hold still running: carried for at most the gap after its newest point, then null', () => {
  const data = {
    [A.key]: every(0, H, MIN, (t) => 2000 + (t / MIN) % 50),
    [B.key]: every(0, 3 * H, MIN, (t) => 2300 + (t / MIN) % 50),
  };
  const rows = mergeTrendSeries([A, B], data, trendGapMs(60));
  const lastA = data[A.key][data[A.key].length - 1];
  for (const r of rows.filter((x) => x.ts! > H)) {
    assert.equal(r[A.label], r.ts! - H <= 10 * MIN ? lastA.value : null, `ts +${(r.ts! - H) / MIN} min`);
  }
});

test('before a series\' first point it is null; a duplicated ts keeps its first value', () => {
  const data = { [A.key]: [{ ts: 5 * MIN, value: 1 }, { ts: 5 * MIN, value: 9 }, { ts: 6 * MIN, value: 2 }], [B.key]: every(0, 6 * MIN, MIN, () => 7) };
  const rows = mergeTrendSeries([A, B], data);
  assert.equal(rows[0][A.label], null);
  assert.equal(rows.find((r) => r.ts === 5 * MIN)![A.label], 1);
});

/* ── v1.216.7 — the window's left edge ───────────────────────────────────────────────────────── */

// The 24 h chart of 2026-12-15: Backup % (restated every 5 min) first at window + 4 min, panel load at
// window + 0. /api/history returns only points at or after `since`, so Backup % started 4 min late.
const W = 20 * H;
const BACKUP = { key: 'TESTSN0000000009|backup_pct', label: 'Backup %' };
const LOAD = { key: 'TESTSN0000000009|panel_load', label: 'Panel W' };

test('★★★ the value before the window is carried onto its start; nothing before the start is kept', () => {
  const pts = [{ ts: W - 9 * MIN, value: 39 }, { ts: W - 4 * MIN, value: 38 }, ...every(W + MIN, W + 2 * H, 5 * MIN, () => 38)];
  const clipped = clipToWindow(pts, W, trendGapMs(60));
  assert.deepEqual(clipped[0], { ts: W, value: 38 }, 'the last value before the window, on the window start');
  assert.ok(clipped.every((p) => p.ts >= W), 'clipped to the window');
  assert.equal(clipped.length, pts.length - 2 + 1);
  // Through the merge: Backup % has a value on the first row, as panel load does.
  const data = { [BACKUP.key]: pts, [LOAD.key]: every(W, W + 2 * H, MIN, (t) => 1100 + (t / MIN) % 40) };
  const rows = mergeTrendSeries([BACKUP, LOAD], clipSeriesToWindow(data, W, trendGapMs(60)), trendGapMs(60));
  assert.equal(rows[0].ts, W);
  assert.equal(rows[0][BACKUP.label], 38, 'the line starts at the window start (it started 4 min in)');
  assert.ok(rows.every((r) => r.ts! >= W), 'no row before the window');
  const unclipped = mergeTrendSeries([BACKUP, LOAD], data, trendGapMs(60));
  assert.equal(unclipped[0].ts, W - 9 * MIN, 'without the clip the lead would show as data before the window');
});

test('★★★ a real gap across the window start still breaks the line: no value is carried over it', () => {
  // The last point 4 min before the window, the next 9 min into it: 13 min apart, more than the 10 min gap.
  const pts = [{ ts: W - 4 * MIN, value: 38 }, ...every(W + 9 * MIN, W + H, 5 * MIN, () => 41)];
  const clipped = clipToWindow(pts, W, trendGapMs(60));
  assert.equal(clipped[0].ts, W + 9 * MIN, 'the series starts at its own first point inside the window');
  const data = { [BACKUP.key]: pts, [LOAD.key]: every(W, W + H, MIN, () => 900) };
  const rows = mergeTrendSeries([BACKUP, LOAD], clipSeriesToWindow(data, W, trendGapMs(60)), trendGapMs(60));
  assert.ok(rows.filter((r) => r.ts! < W + 9 * MIN).every((r) => r[BACKUP.label] === null), 'null up to its first point');
});

test('★★ a point on the window start is kept as is; a series with no point inside the window gets none', () => {
  const on = [{ ts: W - 3 * MIN, value: 1 }, { ts: W, value: 2 }, { ts: W + 5 * MIN, value: 3 }];
  assert.deepEqual(clipToWindow(on, W), [{ ts: W, value: 2 }, { ts: W + 5 * MIN, value: 3 }]);
  assert.deepEqual(clipToWindow([{ ts: W - 3 * MIN, value: 1 }], W), [], 'only a lead point: nothing is drawn');
  assert.deepEqual(clipToWindow([], W), []);
  assert.deepEqual(clipSeriesToWindow({ a: on }, null), { a: on }, 'no window yet: nothing clipped');
});

test('★★ the gap rule inside the window is unchanged by the clip', () => {
  const data = {
    [A.key]: [{ ts: W - 2 * MIN, value: 5 }, ...every(W + MIN, W + 2 * H, MIN, () => 2000), ...every(W + 4 * H, W + 5 * H, MIN, () => 2500)],
    [B.key]: every(W, W + 5 * H, MIN, () => 2300),
  };
  const rows = mergeTrendSeries([A, B], clipSeriesToWindow(data, W, trendGapMs(60)), trendGapMs(60));
  assert.ok(rows.filter((r) => r.ts! > W + 2 * H && r.ts! < W + 4 * H).every((r) => r[A.label] === null), 'the 2 h hold is still a break');
  assert.equal(rows[0][A.label], 5, 'and the start is carried in');
});

test('SOURCE PIN: TrendChart asks for a lead of one gap before the window', () => {
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../web/src/charts/TrendChart.tsx'), 'utf8');
  assert.ok(src.includes('const windowStart = Date.now() - windowMs;') && src.includes('const since = windowStart - trendGapMs(bucketSec);'));
  assert.ok(src.includes('setFetched({ windowStart, data: results })'));
});

test('SOURCE PIN: TrendChart merges with trendMerge and draws nulls as breaks', () => {
  const src = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../../web/src/charts/TrendChart.tsx'), 'utf8');
  // v1.216.7 — the series are clipped to the window (its start carried in from the lead) before the merge.
  assert.ok(src.includes('series.map((s) => ({ key: `${s.sn}|${s.metric}`, label: s.label })),\n      clipSeriesToWindow(fetched.data, fetched.windowStart, trendGapMs(bucketSec)),\n      trendGapMs(bucketSec),'));
  assert.ok(!/connectNulls/.test(src.replace(/\/\/.*$/gm, '')), 'no connectNulls on the Areas');
  assert.ok(!src.includes('lastBy['), 'the unbounded carry-forward is gone');
});
