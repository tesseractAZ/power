/**
 * v1.225.0 — THE ADD-ON RESTARTS WHILE THE CLOUD SERVES A PANEL'S OLD BODIES: the next body is judged as if it had not.
 *
 * Which body came after which outlived a restart (shadow-witness.json). What the next one is judged by did not: the last percent and when it was
 * read, what had been refused beside it, how many bodies agree. So the first answer after a restart was believed whatever it said, and
 * became what the next ones were judged by: 29 % read a minute before, the 54 % body of the evening as the first answer, and the panel's
 * own 28 were refused for ten minutes as a fall too far to be true; a false zero as the first answer was an alarm.
 *
 * Now all of that is on file (ecoflow/project.ts holdFromFile). Only the figures of before the restart are not SHOWN again: the body they
 * are of is gone, and the pool reads unknown until one comes that says what it holds now.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { play, times, each, as, again, DARK, NONE, RESTART, lastKnown, FALSE_LOW, FALSE_HIGH, UNKNOWN, TRUE_ONCE, LATE } from './helpers/oldBodyScenes.js';
import type { Scene, Step } from './helpers/oldBodyScenes.js';

/** 54 % in the evening, `evening`, and down a point a minute to `pct`. */
const downTo = (pct: number): Scene['before'] => [as(54, 'evening'), ...each(54 - pct, (i) => 53 - i)];

const ROWS: Scene[] = [
  { what: '29 % read a minute before the restart; the first answers are the 54 % body of the evening, then the panel itself: its own at once',
    before: downTo(29), then: [RESTART, again('evening'), again('evening'), 28, 27], shows: '0:- 2:28 3:27', says: '' },
  { what: 'the panel dark at 32 % for forty minutes, a restart, the evening\'s body, and its own 19: shown at once, and said with the next',
    before: [...downTo(32), ...times(40, DARK)], then: [RESTART, again('evening'), 19, 19, 18], shows: '0:- 1:19 3:18', says: '1 medium 20' },
  { what: '80 % read a minute before the restart, and the first answer is a false zero: not shown, and no alarm',
    before: times(6, 80), then: [RESTART, 0, 79, 79], shows: '0:- 1:79', says: '' },
  { what: 'the same after twelve minutes of the last body served again: what is held is as fresh as the last of them',
    before: [...times(5, 80), as(80, 'last')], then: [...times(12, again('last')), RESTART, 0, 79], shows: '0:80 12:- 13:79', says: '' },
  { what: 'but where nothing has come for an hour before the restart, the first one is believed, as it is without one',
    before: [...times(6, 80), ...times(60, DARK)], then: [RESTART, 9, 9, 8], shows: '0:9 2:8', says: '2 critical 8' },
  { what: 'an hour dark from 80 %: two of the three bodies that bear a fall out come before the restart, and the third after it',
    before: lastKnown, then: [again('last'), 9, 9, RESTART, 9, 9], shows: '0:80 3:9', says: '3 critical 10' },
  { what: 'a false 57 % over the true 9, refused; a restart; and the cloud serves the two in turn for half an hour: said again, it is no truer',
    before: [...times(5, 9), as(9, 'true')], then: [as(57, 'false'), RESTART, ...each(30, (i) => again(i % 2 ? 'false' : 'true')), 8], shows: '0:9 1:- 31:8', says: '31 critical 8' },
  { what: 'a restart, and for a quarter of an hour the panel\'s own bodies come without the pool\'s figures: what is held is no older for it than the last one read, and then it is',
    before: times(6, 80), then: [RESTART, ...times(5, NONE), 9, ...times(5, NONE), 9, 9], shows: '0:- 11:9', says: '11 critical 10' },
];

test('★★★ the add-on restarts among old bodies and false ones', async (t) => {
  for (const s of ROWS) await t.test(s.what, async (u) => {
    const { shows, says } = await play(u, s);
    assert.deepEqual({ shows, says }, { shows: s.shows, says: s.says });
  });
});

/** The percents that a scene's bodies have said before its answer `k`. */
const saidBefore = (s: Scene, k: number): Set<number> =>
  new Set([...s.before, ...s.then.slice(0, k)].flatMap((a: Step) => (typeof a === 'number' ? [a] : typeof a === 'object' && 'pool' in a && a.pool != null ? [a.pool] : [])));

for (const [title, scenes] of [['a false low body', FALSE_LOW], ['a false high one', FALSE_HIGH], ['a pool gone unknown', UNKNOWN], ['one of its own', TRUE_ONCE], ['an upload no poll had seen', LATE]] as const) {
  test(`★★★ EVERY SCENE of oldBodyScenes (${title}) once more, the add-on restarted before one of its answers: no other percent than without the restart, "unknown" only in the place of one of before it, and nothing said that is not said without it, or lost`, async (t) => {
    for (const s of scenes) await t.test(s.what, async (u) => {
      const calm = await play(u, s);
      const turns = calm.pcts.flatMap((pct, i) => (i > 0 && pct !== calm.pcts[i - 1] ? [i, i + 1] : []));
      for (const k of [...new Set([0, 1, 2, ...turns])].filter((i) => i < s.then.length)) {
        const now = await play(u, s, k);
        const old = saidBefore(s, k);
        for (const [i, pct] of now.pcts.entries()) {
          if (pct !== calm.pcts[i]) assert.deepEqual([pct, i >= k, old.has(calm.pcts[i]!)], [null, true, true], `restart before ${k}, minute ${i}: ${pct ?? 'unknown'} for ${calm.pcts[i] ?? 'unknown'}`);
        }
        const words = now.said.map((a) => a.words), without = calm.said.map((a) => a.words);
        assert.deepEqual(words.filter((w, i) => !without.includes(w) || words.indexOf(w) !== i), [], `restart before ${k}: said, and not without it (or twice)`);
        assert.deepEqual(now.said.filter((a) => a.min < k), calm.said.filter((a) => a.min < k), `restart before ${k}: up to then the same`);
        // Said at the same minute, or as soon as the pool is known to stand there again: that rung, or a lower one that it has reached by then.
        const rung = (a: { words: string }) => Number(a.words.split(' ')[1]);
        for (const a of calm.said.filter((x) => x.min >= k)) {
          const seen = now.pcts.findIndex((pct, i) => i >= k && pct != null && pct <= rung(a));
          const at = now.said.find((x) => x.min >= k && rung(x) <= rung(a))?.min;
          if (seen >= 0 && Math.max(a.min, seen) + 1 < now.pcts.length) assert.ok(at != null && at <= Math.max(a.min, seen) + 1, `restart before ${k}: ${a.words} at minute ${at ?? '-'}, without it at ${a.min}, on show from minute ${seen}`);
        }
      }
    });
  });
}
