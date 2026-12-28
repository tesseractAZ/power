/**
 * alertHistoryWorst.test.ts — v1.227.0: a row of the alert history says in what words, and when, the episode reached the level the row shows.
 *
 * The body of a row belongs to its first reading (v1.123.0) and its level to its worst (v1.14.0). Nothing said that these are two readings. On
 * 2026-11-16 a night's pool alarm opened at 00:01 as the notice of a charge that was going well, and turned critical at 04:22 for five minutes, on a
 * cloud that repeated one answer: on record it was a critical of 00:01 in the words of the notice. And the ISA priority of the first reading won over
 * the level on the page: an episode that opened Medium and turned critical was listed as Medium, and left out under "Critical + High".
 *
 * The real monitor (helpers/monitorStoreRig.ts); the first scene with the real store and generator too. Serials are made up. Mutants:
 * scripts/mutate-hold-faults.mjs.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { startRig, closeRig, at, setClock, PANEL, listed, panelQuota, MIN, monitorMod, type Rig } from './helpers/monitorStoreRig.js';
import type { Alert } from '../src/alerts.js';
import type { ClearedAlert } from '../src/alertMonitor.js';
import { isSevere, peakLine } from '../../web/src/pages/clearedHistoryModel.js';
import { priorityOf } from '../../web/src/alertPriority.js';

const { clearedHistoryPage } = await import('../src/clearedHistory.js');
const { setReserveArbitrageRaised, setOwnerReserveFloorPct } = await import('../src/nightChargeActuator.js');
const T = { timeout: 120_000 };
let rig: Rig | null = null;
const stop = (): void => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });
const wipe = (): void => {
  for (const k of ['NOTIFY_STATE_PATH', 'DIGEST_STATE_PATH', 'CLEARED_LOG_PATH', 'ALERT_ONSET_PATH', 'SHADOW_WITNESS_PATH']) {
    const f = process.env[k]!; if (existsSync(f)) unlinkSync(f);
  }
};
const ledger = (): ClearedAlert[] => (existsSync(process.env.CLEARED_LOG_PATH!) ? JSON.parse(readFileSync(process.env.CLEARED_LOG_PATH!, 'utf8')) as ClearedAlert[] : []);

type Reading = Pick<Alert, 'severity' | 'title' | 'detail'> & Partial<Pick<Alert, 'priority' | 'source'>>;
/** One made-up alert through the real monitor: each reading from its minute (after 23:00) on, null = gone. Returns its ledger row. */
async function episode(script: Array<[number, Reading | null]>): Promise<ClearedAlert> {
  stop(); wipe();
  const t0 = at(23);
  let now: Alert | null = null;
  setClock(t0 - 5 * MIN);
  rig = startRig({ analytics: async (n) => (n === 'alarmForecast' ? null : n === 'curtailmentAlerts' && now != null ? [now] : []) });
  rig.store.markFirstPollSettled();
  await rig.passes(2);
  for (const [min, r] of script) {
    setClock(t0 + min * MIN);
    now = r == null ? null : { id: 'made-up-one', category: 'Battery', device: 'Smart Home Panel 2', source: 'threshold', ...r } as Alert;
    await rig.passes(3);
  }
  const rows = ledger().filter((e) => e.alert.id === 'made-up-one');
  assert.equal(rows.length, 1, `one row: ${rows.length}`);
  return rows[0];
}
const page = (e: ClearedAlert) => clearedHistoryPage([e], { all: '1' }, e.clearedAt).cleared[0];

const A: Reading = { severity: 'info', title: 'Backup filling to arbitrage reserve', detail: 'The grid is importing 9.1 kW.' };
const B: Reading = { severity: 'critical', title: 'Backup at or below reserve', detail: 'Backup pool 49% is at or under the 50% reserve floor.' };
const C: Reading = { severity: 'info', title: 'Backup filling to arbitrage reserve', detail: 'The grid is importing 2.0 kW.' };

test('★★★ the night of 2026-11-16 from the panel\'s readings on: a row that opened as the charge\'s notice says when it turned critical, and in what words', T, async () => {
  stop(); wipe();
  const t0 = at(23);
  setClock(t0 - 5 * MIN);
  rig = startRig({ analytics: async (n) => (n === 'alarmForecast' ? null : []) });
  setReserveArbitrageRaised(true); setOwnerReserveFloorPct(16);
  try {
    let first = true;
    const poll = async (min: number, q: { pool: number; reserve: number; watts: number; gridSta?: number }): Promise<void> => {
      setClock(t0 + min * MIN);
      rig!.store.setDeviceList(listed([]));
      rig!.store.setDeviceQuota(PANEL, panelQuota({ pool: [q.pool, 92_160], reserve: q.reserve, gridWatt: q.watts, gridSta: q.gridSta }), 'rest');
      if (first) { rig!.store.markFirstPollSettled(); first = false; }
      await rig!.passes(3);
    };
    await poll(-4, { pool: 40, reserve: 16, watts: 0 });
    await poll(1, { pool: 40, reserve: 50, watts: 18_000 });
    await poll(60, { pool: 48, reserve: 50, watts: 9_000 });
    await poll(322, { pool: 49, reserve: 50, watts: 0, gridSta: 0 });
    await poll(327, { pool: 49, reserve: 50, watts: 2_000 });
    await poll(361, { pool: 49, reserve: 16, watts: 0 });
  } finally { setReserveArbitrageRaised(false); setOwnerReserveFloorPct(null); }
  const rows = ledger().filter((e) => e.alert.id.startsWith('shp2-below-reserve'));
  assert.equal(rows.length, 1);
  const r = page(rows[0]);
  assert.equal(r.title, 'Backup filling to arbitrage reserve', 'the first reading\'s words, as since v1.123.0');
  assert.equal(r.severity, 'critical', 'the worst level, as since v1.14.0');
  assert.ok(Math.abs(r.raisedAt - (t0 + MIN)) < MIN, 'raised at the first');
  assert.equal(r.peakAs?.title, 'Backup at or below reserve', '★ and the words of the critical');
  assert.match(r.peakAs!.detail, /49%/);
  assert.ok(Math.abs(r.peakAs!.atMs - (t0 + 322 * MIN)) < MIN, '★ at its own time');
  assert.match(peakLine(r, 'Critical', '39m ago')!, /^Reached Critical 39m ago: Backup at or below reserve — .*49%/);
});

test('★★★ the reading that first reached the worst level is the one on record: its words, its time; the closing one stays beside it', T, async () => {
  const e = await episode([[0, A], [120, { ...B, severity: 'warning', title: 'W' }], [322, B], [323, { ...B, detail: 'Backup pool 48%.' }],
    [324, { ...C, detail: 'again' }], [325, { ...B, severity: 'warning', title: 'W' }], [327, C], [361, null]]);
  assert.deepEqual([e.alert.title, e.alert.detail, e.alert.severity], [A.title, A.detail, 'critical']);
  assert.deepEqual([e.peakAs?.title, e.peakAs?.detail], [B.title, B.detail], 'the first critical reading, not the warning before it, the second critical, nor a warning that is worse than the notice before it');
  assert.ok(Math.abs(e.peakAs!.atMs - (at(23) + 322 * MIN)) < MIN);
  assert.deepEqual([e.closedAs?.detail, e.closedAs?.severity], [C.detail, 'info']);
});

test('★★★ a row whose first reading was the worst has nothing to add, and keeps its own priority', T, async () => {
  const e = await episode([[0, { ...B, priority: 'critical' }], [5, C], [30, null]]);
  assert.equal(Object.hasOwn(e, 'peakAs'), false);
  assert.deepEqual([e.alert.title, e.alert.severity, e.alert.priority], [B.title, 'critical', 'critical']);
  assert.equal(peakLine(page(e), 'Critical', 'x'), null);
  const same = await episode([[0, { ...B, severity: 'warning', priority: 'medium' }], [5, { ...B, severity: 'warning', priority: 'medium', detail: 'other words' }], [30, null]]);
  assert.equal(Object.hasOwn(same, 'peakAs'), false, 'the same level again is not worse');
  assert.equal(same.alert.priority, 'medium');
});

test('★★★ the ISA priority goes with the level: an episode that opened Medium and turned critical is listed as Critical', T, async () => {
  const e = await episode([[0, { ...B, severity: 'warning', priority: 'medium', title: 'Backup approaching reserve' }], [10, B], [30, null]]);
  const r = page(e);
  assert.equal(priorityOf(r), 'critical', '★ the release before: Medium');
  assert.equal(isSevere(r), true, '★ and it was left out under "Critical + High"');
  // The same level at a higher priority is worse too: a warning beside a backstopping grid is Medium, and High once that grid is gone.
  const high = page(await episode([[0, { ...B, severity: 'warning', priority: 'medium' }], [10, { ...B, severity: 'warning', detail: 'no grid' }], [20, { ...B, severity: 'warning', priority: 'medium' }], [30, null]]));
  assert.deepEqual([priorityOf(high), high.peakAs?.detail], ['high', 'no grid']);
});

test('★★ which of two readings is worse: the level first, then the ISA priority; equal is not worse', () => {
  const { worseReading } = monitorMod;
  const a = (severity: Alert['severity'], priority?: Alert['priority'], source: Alert['source'] = 'threshold') => ({ severity, priority, source }) as Alert;
  const ladder = [a('info'), a('warning', 'low'), a('warning', 'medium'), a('warning'), a('critical')];
  for (let i = 0; i < ladder.length; i++) for (let j = 0; j < ladder.length; j++) assert.equal(worseReading(ladder[i], ladder[j]), i > j, `${i} against ${j}`);
  assert.equal(worseReading(a('warning', undefined, 'learned'), a('warning', 'medium')), false, 'a learned warning is Medium');
});

test('★★ the line under the row: the words where they differ from the first reading\'s, else the time alone', () => {
  const row = { title: 'T', detail: 'D' };
  assert.equal(peakLine(row, 'Critical', '9h ago'), null);
  assert.equal(peakLine({ ...row, peakAs: { title: 'T', detail: 'D', atMs: 1 } }, 'Critical', '9h ago'), 'Reached Critical 9h ago');
  assert.equal(peakLine({ ...row, peakAs: { title: 'T', detail: 'E', atMs: 1 } }, 'High', '9h ago'), 'Reached High 9h ago: T — E');
  assert.equal(peakLine({ ...row, peakAs: { title: 'U', detail: '', atMs: 1 } }, 'High', '9h ago'), 'Reached High 9h ago: U');
  // SOURCE PIN: the page draws it, under the row's own words, with the level the row is marked with and the time of the worst reading.
  const page = readFileSync(new URL('../../web/src/pages/AlertsPanel.tsx', import.meta.url), 'utf8');
  assert.ok(page.includes("  const peak = peakLine(row, meta.label, row.peakAs != null ? fmtRel(row.peakAs.atMs) : '');\n"));
  assert.match(page, /\{row\.detail && <div [^>]*>\{row\.detail\}<\/div>\}\n\s+\{peak && <div [^>]*>\{peak\}<\/div>\}\n\s+<\/td>/);
});
