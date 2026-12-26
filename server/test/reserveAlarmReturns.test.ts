/**
 * v1.223.0 — THE GRID FAILS IN THE NIGHT, COMES BACK, AND FAILS AGAIN AFTER THE DIGEST, WITH THE POOL AT ITS RESERVE. The reserve
 * alarm is one alert: a warning while the grid carries the house, a critical when it does not. The critical of the night is held for
 * the digest, and the digest settled the alert at that level though the grid was back by then: the second failure was no rise any
 * more, and nothing was pushed. Without the first one the same failure was pushed at once.
 *
 * The whole house on one set clock (helpers/wholeHouse.ts): the panel's bodies through the real poll loop, store, alert engine and
 * monitor. It starts at 10:00 at the site; the quiet hours are 11 to 12 here, and the digest goes out at 12.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { night, type NightStep } from './helpers/wholeHouse.js';

const ON = { gridSta: 1, importW: 1_200 } as const, OFF = { gridSta: 0, importW: 0 } as const;
const steps = (cores: 'ok' | 'dark', failsInTheNight: boolean): NightStep[] => [
  { ...ON, cores, pool: 60, min: 10 }, { to: 14, min: 23 }, { min: 37 },   // to 11:10: at 14 % of a 15 % reserve from 10:33
  { ...(failsInTheNight ? OFF : ON), min: 20 }, { ...ON, min: 50 },       // to 12:20: the digest at 12:00
  { ...OFF, min: 15 },
];

for (const cores of ['dark', 'ok'] as const) {
  test(`★★★ the grid fails at 11:10 and again at 12:20, the pool at its reserve: the second failure is pushed as critical, as it is without the first (${cores === 'dark' ? 'no Core reporting' : 'the Cores reporting'})`, { timeout: 200_000 }, (t) => {
    const env = { NOTIFY_QUIET_HOURS: '11-12', NOTIFY_DIGEST_HOUR: '12' };
    const run = (failsInTheNight: boolean) => {
      const dir = mkdtempSync(join(tmpdir(), 'ef-reserve-returns-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
      return night({ dir, reserve: 15, env, steps: steps(cores, failsInTheNight) });
    };
    const reserve = (e: ReturnType<typeof run>, from: number) => e.pushed.filter((p) => p.min >= from && /reserve/i.test(p.title) && !/digest/i.test(p.title)).map((p) => `${p.severity} ${p.title}`);
    const twice = run(true), once = run(false);
    assert.deepEqual(twice.unhandled, []);
    assert.equal(reserve(twice, 0).filter((x) => x.startsWith('warning')).length, 1, `premise: the warning of the evening is pushed — ${JSON.stringify(twice.pushed)}`);
    assert.deepEqual(twice.pushed.filter((p) => /digest/i.test(p.title)).map((p) => Math.floor(p.min)), [120], 'premise: the digest goes out at 12:00, for the critical held at 11:1x');
    assert.deepEqual(once.pushed.filter((p) => /digest/i.test(p.title)), [], 'premise: with no failure in the night there is nothing to hold');
    assert.equal(reserve(once, 140).filter((x) => x.startsWith('critical')).length, 1, JSON.stringify(once.pushed));
    assert.deepEqual(reserve(twice, 140), reserve(once, 140), '★ the same pushes from 12:20 on');
  });
}
