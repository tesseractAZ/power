/**
 * v1.221.0 — WHAT THE HOUSE HEARS OF A PANEL OUTAGE, through the ladders, the alert monitor and the broadcast engine together
 * (helpers/wholeHouse.ts: the add-on's own parts, one set clock, the words read out of the clip a speaker has played).
 *
 * The ladder follows the pool down on its Cores, and "Reserve alarm blind" goes by the ladder's grid verdict: with a grid that
 * is only declared and the pool at its reserve it is a critical card, and pushed. Each part was right by itself, and what the
 * house heard was not: a red condition names ONE alarm, refuses a second line of its level for two minutes, and is what the
 * add-on takes for "already announced" after a restart. For the voice that card is therefore the warning it was before
 * (alerts.ts Alert.voiceSeverity), and here each of the three is a night that is played to its end.
 *
 * What each part does in each of its states has tests of its own: ladderStandInOutage, ladderOutageCards, ladderOutageMonitor.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { night, type Evening, type NightStep } from './helpers/wholeHouse.js';

const { socAlarmMessage, socAlarmAdvisory, BATTERY_SOC_THRESHOLDS } = await import('../src/batterySocAlarm.js');
const { verbalizeForTts } = await import('../src/ttsService.js');
const say = (pct: number): string => verbalizeForTts(socAlarmMessage(BATTERY_SOC_THRESHOLDS.find((t) => t.pct === pct)!));

const DECLARED = { GRID_AVAILABLE: 'true' };
/** A folder for the state files, gone with the test. */
const folder = (t: TestContext): string => {
  const dir = mkdtempSync(join(tmpdir(), 'whole-house-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
/** What was heard of the pool, and of the alarms by their names. */
const NAMES: Array<[RegExp, string]> = [
  [/Panel is offline to the cloud/, 'the panel is offline'], [/Panel is not answering/, 'the panel is not answering'],
  [/Panel data is stale/, 'the panel\'s data is stale'], [/Alarm system is blind/, 'the alarm system is blind'], [/Reserve alarm blind/i, 'the reserve alarm is blind'],
];
const heard = (e: Evening): string[] => e.heard.map((h) => NAMES.find(([re]) => re.test(h.words))?.[1] ?? h.words);
const sound = (e: Evening): void => {
  assert.deepEqual(e.unhandled, []);
  assert.deepEqual(e.asked.filter((a) => a.result !== 'played'), [], 'the ladder\'s lines the broadcast refused');
};
const card = (e: Evening, step: number, id: string): string | undefined => e.cards[step].find((a) => a.id === id)?.severity;

/** The panel dark from the sixth minute, its pool at 30 %, and the Cores down to 9 % beside a reserve of 10. An hour blind, the card is critical. */
const HOUR_BLIND: NightStep[] = [{ min: 6, pool: 30 }, { panel: 'offline', to: 9, min: 55 }, { min: 5.4 }];
const LEVELS_TO_NINE = ['the panel is offline', say(20), say(15), say(10)];

for (const [outage, name] of [['offline', 'the panel is offline'], ['fails', 'the panel is not answering'], ['replay', 'the panel\'s data is stale']] as const) {
  test(`★★★ ${name} for three hours and a half, a grid only DECLARED: every level its Cores fall through is heard, once, in its order`, (t) => {
    const e = night({ dir: folder(t), reserve: 10, env: DECLARED, steps: [{ min: 6, pool: 62 }, { panel: outage, to: 7, min: 200 }, { min: 5 }] });
    sound(e);
    assert.deepEqual(heard(e), [name, ...[50, 40, 30, 20, 15, 10, 8].map(say)]);
  });
}

test('★★★ the panel is back a minute after the card turned critical, at 8 % and with no grid: that critical is heard', (t) => {
  const e = night({ dir: folder(t), reserve: 10, env: DECLARED, steps: [...HOUR_BLIND, { panel: 'ok', gridSta: 0, pool: 8, min: 10 }] });
  assert.equal(card(e, 2, 'reserve-alarm-blind'), 'critical');
  assert.equal(e.pushed.filter((p) => p.severity === 'critical' && /Reserve alarm blind/.test(p.title)).length, 1, 'and it is pushed');
  sound(e); // "refused: same level within 120 s" for good, while the card was a red condition of the voice
  assert.deepEqual(heard(e), [...LEVELS_TO_NINE, say(8)]);
});

test('★★★ the house\'s internet line drops with that card standing: "Alarm system is blind" is heard by its name', (t) => {
  const e = night({ dir: folder(t), reserve: 10, env: DECLARED, steps: [...HOUR_BLIND, { line: 'down', min: 30 }] });
  sound(e);
  assert.deepEqual([card(e, 2, 'reserve-alarm-blind'), card(e, 3, 'telemetry-blind')], ['critical', 'critical']);
  assert.deepEqual(heard(e), [...LEVELS_TO_NINE, 'the alarm system is blind'], 'a red condition names one alarm: the card about the reserve stands before it in the list');
});

test('★★★ the add-on restarts with that card standing: the alarm about the panel is not announced again', (t) => {
  const dir = folder(t);
  const before = night({ dir, reserve: 10, env: DECLARED, steps: [...HOUR_BLIND, { min: 4 }] });
  assert.deepEqual(heard(before), LEVELS_TO_NINE);
  const e = night({ dir, reserve: 10, env: DECLARED, steps: [{ min: 20 }] });
  sound(e);
  assert.equal(card(e, 0, 'telemetry-blind'), 'critical', 'it stands');
  // With no body of the panel in this process there is no figure of its own and no reserve to judge a floor by: the ladder
  // reads the Cores listed online, as the version before does, and that version says this line at the same minute.
  assert.deepEqual(heard(e), [verbalizeForTts(socAlarmAdvisory(10, undefined, false))]);
});

test('★★★ the night-charge plan holds the reserve raised at 50 % over the owner\'s 10, and the pool rests there for an hour and a half with the panel dark: nothing critical is heard or pushed of the reserve; the pool then falls, and at 11 % the card is critical and pushed', (t) => {
  const e = night({ dir: folder(t), reserve: 50, env: DECLARED, steps: [
    { min: 6, pool: 60, raisedOver: 10 }, { panel: 'offline', to: 50, min: 20 }, { outW: 0, min: 90 }, { outW: 1_500, to: 11, min: 80 }, { min: 5 },
  ] });
  sound(e);
  const critical = e.pushed.filter((p) => p.severity === 'critical' && /Reserve alarm blind/.test(p.title));
  assert.deepEqual([card(e, 2, 'reserve-alarm-blind'), card(e, 4, 'reserve-alarm-blind'), critical.length], ['warning', 'critical', 1]);
  assert.ok(critical[0].min > 190, `pushed at minute ${critical[0].min}: the pool is at 11 % from minute 194`);
  assert.deepEqual(heard(e), ['the panel is offline', ...[50, 40, 30, 20, 15].map(say)]);
});
