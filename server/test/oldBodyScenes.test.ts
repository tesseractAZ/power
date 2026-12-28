/**
 * v1.225.0 — TRUE BODIES, FALSE ONES AND OLD ONES, IN THE ORDERS A CLOUD THAT LOSES A PANEL CAN SERVE THEM IN: minute by minute,
 * what the screen shows and what the house hears.
 *
 * The store cannot tell a false body from a true one by looking at it. It goes by what else was said: which bodies agree, how long ago
 * the pool was last read, and which body came first (ecoflow/project.ts backupPoolWithGraceHold and PoolRun, snapshot.ts takePanelBody);
 * and by the panel's upload mark: whether a body has been served before, and how long ago the panel sent one that has not. Each of its
 * rules is right for one order of events and has a neighbour in which it would be wrong, so they are tested as a TABLE
 * (helpers/oldBodyScenes.ts): a change that mends one row and spoils another shows.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { play, FALSE_LOW, FALSE_HIGH, UNKNOWN, TRUE_ONCE, LATE } from './helpers/oldBodyScenes.js';

for (const [title, scenes] of [
  ['★★★ a FALSE LOW body beside old ones is neither shown nor said', FALSE_LOW],
  ['★★★ a FALSE HIGH body, or a forgotten one, does not stay over the panel\'s own low one', FALSE_HIGH],
  ['★★★ a pool that has gone UNKNOWN stays unknown over older bodies', UNKNOWN],
  ['★★★ the panel\'s own body, sent ONCE between old ones', TRUE_ONCE],
  ['★★★ an upload that no poll has seen, older than it looks', LATE],
] as const) {
  test(title, async (t) => {
    for (const s of scenes) await t.test(s.what, async (u) => {
      const { shows, says } = await play(u, s);
      assert.deepEqual({ shows, says }, { shows: s.shows, says: s.says });
    });
  });
}
