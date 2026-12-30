/**
 * v1.229.0 — THE OUTAGE CUSHION AT 0 HOURS, PLAYED THROUGH index.ts ITSELF: a pool that the outage rule would have charged overnight waits for the
 * daytime window, one that reaches the reserve before it as well; nothing is written and nothing warned of in the night, and the day runs as any other.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { story } from './helpers/nightIndexRig.js';
import { at, DAYTIME, start, bare, asKept } from './helpers/middayDay.js';

const NONE = { ...DAYTIME, ARB_OUTAGE_CUSHION_HOURS: '0' };

for (const pool of [45, 30]) {
  test(`★★★ ${pool} % in the pool on Monday evening: nothing overnight, the charge from ten, all of it set back at three`, async () => {
    const r = await start({ pool, env: NONE });
    await r.run(at(22, 10) - 60_000);
    const night = story(r.effects);
    assert.deepEqual(bare(night), ['Mon 21:30 push+card', 'Mon 21:30 spoken'], 'one notice, no write, no warning');
    assert.match(night[0], /charging to ~88% Tuesday 10am–3pm.*Nothing above that reserve is held for an outage \(Outage Cushion Hours is 0\)\./);
    assert.doesNotMatch(night.join(' '), /Even if the grid were lost|run short/);
    assert.deepEqual(r.logs.filter((l) => l.level !== 'info' && l.level !== 'debug'), [], 'no warning');
    assert.ok(r.logs.some((l) => /is charged in place of tonight .*; nothing above the reserve is kept for an outage\.$/.test(l.msg)));
    await r.run(at(22, 15, 5));
    const day = bare(story(r.effects)).slice(2);
    assert.match(day[0], /^Tue 10:00 reserve (39|4\d|50)$/);
    assert.deepEqual(day.filter((l) => /Charge Now/.test(l)).map((l) => l.replace(/^\S+ \S+ /, '')), ['Charge Now on 1,2,3', 'Charge Now off 1,2,3']);
    assert.deepEqual(day.slice(-2), ['Tue 15:00 reserve 16', 'Tue 15:01 push+card']);
    asKept(r);
    const row = r.row('2026-12-21');
    assert.deepEqual([row.window_kind, row.actuated, row.backup_cushion_trough_soc_pct, row.backup_cushion_line_soc_pct], ['super_off_peak', 1, null, null]);
    assert.match(row.backup_arm_disposition, /^not asked/);
    r.end();
  });
}

test('the same evenings with the cushion as shipped keep the charge tonight', async () => {
  const r = await start({ pool: 45 });
  await r.run(at(22, 5, 30));
  assert.ok(story(r.effects).some((l) => /^Mon 23:00 reserve 50$/.test(l)));
  assert.match(story(r.effects)[0], /No daytime charge is planned for Tuesday/);
  r.end();
});
