/**
 * v1.230.1 — since when an error code is read: the recorder's answer (recorder.runSince). Against a real database: the query is the rule.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { EventEmitter } from 'node:events';

const tmp = mkdtempSync(join(tmpdir(), 'code-run-'));
process.env.DB_PATH = join(tmp, 'ecoflow.db');
const { createRecorder } = await import('../src/recorder.js');

const MIN = 60_000, DAY = 24 * 60 * MIN;
const PANEL = 'PANEXXX00XXX0001', OTHER = 'PANEXXX00XXX0002';

test('★★★ runSince: the first sample after the newest one with another value, in that series alone', () => {
  const store = Object.assign(new EventEmitter(), { snap: { generatedAt: 0, devices: {} }, get() { return this.snap; } });
  const rec = createRecorder(store as never, () => {});
  const now = Date.now();
  const at = (min: number) => now - min * MIN;
  const db = new DatabaseSync(process.env.DB_PATH!);
  const ins = db.prepare('INSERT INTO samples (ts, sn, metric, value) VALUES (?, ?, ?, ?)');
  const put = (sn: string, metric: string, ...rows: Array<[min: number, value: number]>) => { for (const [min, v] of rows) ins.run(at(min), sn, metric, v); };
  // 63 once before, for a while; then nothing; then 63 to this day, with a gap in the readings.
  put(PANEL, 'src3_err', [500, 0], [400, 63], [300, 63], [200, 0], [190, 0], [185, 63], [180, 63], [60, 63], [5, 63]);
  put(PANEL, 'src2_err', [500, 0], [100, 63], [50, 0]);
  put(PANEL, 'src1_err', [300, 7], [200, 7]);
  put(OTHER, 'src3_err', [500, 63], [30, 0], [20, 63]);
  db.close();
  const since = (sn: string, metric: string, code: number, back = 30 * DAY) => rec.runSince!(sn, metric, code, now - back);
  assert.equal(since(PANEL, 'src3_err', 63), at(185), 'not the earlier run, and a gap in the readings is no end');
  assert.equal(since(PANEL, 'src3_err', 0), null, 'the newest reading is another one');
  assert.equal(since(PANEL, 'src2_err', 63), null, 'over');
  assert.equal(since(PANEL, 'src1_err', 7), at(300), 'from the first reading there is');
  assert.equal(since(PANEL, 'src3_err', 63, 100 * MIN), at(60), 'not further back than it is asked to look');
  assert.equal(since(OTHER, 'src3_err', 63), at(20), 'another panel has its own');
  assert.equal(since(PANEL, 'src4_err', 63), null, 'nothing recorded');
  rec.close();
});
