/**
 * v1.216.7 (F14) — the Strategy tab's "Charge schedule (time-of-use)" card.
 *
 * Live 2026-12-15 the task was DISABLED with its time-range gate on, and the caption read "Active windows: 10:40a–2:40p,
 * 3:40p–4:00p · 10-min resolution · task currently disabled, so this window is not being acted on": "Active" on the gate
 * alone, "this window" for two, and the timeline at full emphasis (only the gate dimmed it). And taskLabel tested
 * /charge/ before /discharge/, so a DISCHARGE_TIME_TASK would have read "Scheduled charge".
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fmtClock, scheduleActing, scheduleCaption, taskLabel } from '../../web/src/pages/strategyText.js';

const W2 = [{ startMinute: 640, endMinute: 880 }, { startMinute: 940, endMinute: 960 }];
const W1 = [{ startMinute: 1380, endMinute: 1440 }];
const task = (isEnabled: boolean, rangeEnabled: boolean, windows = W2) => ({ isEnabled, rangeEnabled, windows, slotMinutes: 10 });
const panel = readFileSync(new URL('../../web/src/pages/StrategyPanel.tsx', import.meta.url), 'utf8');

test('★★★ a disabled task\'s windows are "Configured", plural for two, and not acted on', () => {
  assert.equal(
    scheduleCaption(task(false, true)),
    'Configured windows: 10:40a–2:40p, 3:40p–4:00p · 10-min resolution · task disabled, so these windows are not acted on.',
  );
  assert.equal(
    scheduleCaption(task(false, true, W1)),
    'Configured window: 11:00p–12:00a · 10-min resolution · task disabled, so this window is not acted on.',
  );
});

test('★★ "Active" only with the task enabled and its gate on; the gate off (or both off) says so', () => {
  assert.equal(scheduleCaption(task(true, true)), 'Active windows: 10:40a–2:40p, 3:40p–4:00p · 10-min resolution');
  assert.equal(scheduleCaption(task(true, true, W1)), 'Active window: 11:00p–12:00a · 10-min resolution');
  assert.equal(
    scheduleCaption(task(true, false)),
    'Configured windows: 10:40a–2:40p, 3:40p–4:00p · 10-min resolution · time-range gate disabled, so these windows are not acted on.',
  );
  assert.equal(
    scheduleCaption(task(false, false, W1)),
    'Configured window: 11:00p–12:00a · 10-min resolution · task disabled and time-range gate disabled, so this window is not acted on.',
  );
  assert.equal(scheduleCaption(task(true, true, [])), 'No window set in the schedule bitmap.');
});

test('★★★ the timeline is dimmed whenever the panel is not acting on it — a disabled task too', () => {
  assert.equal(scheduleActing({ isEnabled: true, rangeEnabled: true }), true);
  assert.equal(scheduleActing({ isEnabled: false, rangeEnabled: true }), false);
  assert.equal(scheduleActing({ isEnabled: true, rangeEnabled: false }), false);
  assert.match(panel, /<div className=\{scheduleActing\(s\.timeTask\) \? '' : 'opacity-50'\}>/);
  assert.match(panel, /<div className="text-\[11px\] text-muted mt-2">\{scheduleCaption\(s\.timeTask\)\}<\/div>/);
  assert.doesNotMatch(panel, /so this window is not being acted on/);
  assert.doesNotMatch(panel, /s\.timeTask\.rangeEnabled \? '' : 'opacity-50'/);
});

test('★★★ taskLabel: a DISCHARGE task reads "Scheduled discharge", not "Scheduled charge"', () => {
  assert.equal(taskLabel('DISCHARGE_TIME_TASK'), 'Scheduled discharge');
  assert.equal(taskLabel('CHARGE_TIME_TASK'), 'Scheduled charge');
  assert.equal(taskLabel('OTHER_TASK'), 'OTHER_TASK');
  assert.equal(taskLabel(null), '—');
  assert.match(panel, /<Tile label="Task type" value=\{taskLabel\(s\.timeTask\.type\)\} \/>/);
  assert.doesNotMatch(panel, /function taskLabel\(/, 'one definition, in strategyText.ts');
});

test('★★ v1.231.0 the night-charge card, and with it the Cancel of a charge that is armed or under way, is on the tab while the panel is offline, too', () => {
  const offline = panel.slice(panel.indexOf('  if (!p) {'), panel.indexOf('  const s = p.strategy;'));
  assert.match(offline, /SHP2 not available/);
  assert.match(offline, /^ +<NightChargeCard \/>$/m);
  assert.equal(panel.match(/^ +<NightChargeCard \/>$/gm)?.length, 2, 'and once in the other case');
});

test('fmtClock: a minute of the day on a 12-hour clock', () => {
  assert.equal(fmtClock(0), '12:00a');
  assert.equal(fmtClock(640), '10:40a');
  assert.equal(fmtClock(720), '12:00p');
  assert.equal(fmtClock(1440), '12:00a');
});
