/**
 * v1.224.0 — "ALL CLEAR. ALL STATIONS REPORT NORMAL." IS NOT SAID WHILE THE POOL IS NOT BEING READ AND NO ALARM SAYS SO.
 *
 * A panel listed online that brings nothing for an hour has the telemetry alarm, not "Reserve alarm blind". That alarm ends
 * with the panel's first new body, whatever is in it. Where the body carries no pool figure, "Reserve alarm blind" stands only
 * fifteen minutes later, and in between, with the Cores reporting, the speakers said "All clear. All stations report normal."
 * with the pool unread for 79 minutes. The same after a restart while the cloud served an old body.
 *
 * The words are held back and owed, not the level: green commits as before, so a second outage is a new red and is spoken (held
 * at red, its clearing was a flicker, and the second critical was never heard). They are said once the pool has been read.
 *
 * Here the store's own answer (SnapshotStore.poolsUnread) and whole nights with what the house heard (helpers/wholeHouse.ts).
 * Every place that can say an all-clear is in maintenanceOwedAllClear.test.ts, beside the critical a window holds.
 */
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ALL_CLEAR_POOL_READ_MS } from '../src/broadcast.js';
import { rig, core, PANEL, GARAGE, CORE9 } from './helpers/ladderOutageRig.js';
import { night, type Evening, type NightStep } from './helpers/wholeHouse.js';

type Rig = ReturnType<typeof rig>;
const unread = (r: Rig): string[] => r.store.poolsUnread(ALL_CLEAR_POOL_READ_MS).map((p) => p.sn);

/* ══ (1) WHICH POOLS ARE UNREAD ════════════════════════════════════════════════════════════════════════ */

test('★★★ a pool is unread once five minutes have gone by without a reading of it, and until the next one: whatever the panel answers', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 80, cores: core(60) });
  assert.deepEqual(unread(r), []);
  for (const [i, panel] of (['fails', 'replay', 'offline', { pool: null }, 'flag'] as const).entries()) {
    await r.poll({ panel });
    assert.deepEqual(unread(r), [], `${i + 1} minutes`);
  }
  await r.poll({ panel: { pool: null } });
  assert.deepEqual(unread(r), [PANEL], '★ six minutes: a kept percent, a body served again and one without a pool figure are no reading');
  assert.deepEqual(r.store.poolsUnread(ALL_CLEAR_POOL_READ_MS), [{ sn: PANEL, name: 'House Panel' }], 'by its serial, for the alarms, and its name, for the log');
  await r.poll({ panel: 74 });
  assert.deepEqual(unread(r), [], 'read');
});

test('★★ the host\'s clock is set back an hour while the panel is dark: the last reading, now "in fifty minutes", is none of now; the next one is', async (t) => {
  const r = rig(t);
  await r.polls(3, { panel: 80, cores: core(60) });
  await r.polls(9, { panel: 'offline' });
  assert.deepEqual(unread(r), [PANEL]);
  r.advance(-60 * 60_000);
  await r.polls(2, { panel: 'offline' });
  assert.deepEqual(unread(r), [PANEL], '★ still not read');
  await r.poll({ panel: 74 });
  assert.deepEqual(unread(r), []);
});

test('★★ after a restart no pool has been read: the body of before it, served again, does not change that; the first new one does', async (t) => {
  const r = rig(t, { pinOnFile: true });
  await r.polls(3, { panel: 80, cores: core(60) });
  r.advance(59_000);
  r.restart();
  assert.deepEqual(r.store.poolsUnread(ALL_CLEAR_POOL_READ_MS), [], 'no panel is listed yet');
  await r.poll({ panel: 'replay' });
  assert.deepEqual(unread(r), [PANEL]);
  await r.poll({ panel: 79 });
  assert.deepEqual(unread(r), []);
});

test('★★ each panel by itself; one that has left the account (three lists without it) holds nothing back', async (t) => {
  const r = rig(t, { garage: true });
  const cores = { ...core(60), [CORE9]: 60 };
  await r.polls(3, { panel: 80, garage: 70, cores });
  for (let i = 0; i < 6; i++) await r.poll({ panel: 80 - i, garage: 'fails' });
  assert.deepEqual(unread(r), [GARAGE]);
  await r.polls(2, { panel: 74, garage: 'unlisted' });
  assert.deepEqual(unread(r), [GARAGE], 'one partial list, or two, is no evidence that it is gone');
  await r.polls(2, { panel: 73, garage: 'unlisted' });
  assert.deepEqual(unread(r), []);
});

/* ══ (2) WHOLE NIGHTS: WHAT THE HOUSE HEARD ════════════════════════════════════════════════════════════ */

const dirOf = (t: TestContext): string => { const d = mkdtempSync(join(tmpdir(), 'ef-all-clear-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const at = (e: Evening[], re: RegExp): number[] => e.flatMap((x) => x.heard).filter((h) => re.test(h.words)).map((h) => Math.floor(h.min));
const ALL_CLEAR = /All clear/, CRITICAL = /Critical alarm/;
const before: NightStep = { cores: 'ok', gridSta: 1, pool: 60, panel: 'ok', min: 20 };

test('★★★ the panel brings nothing for 75 minutes, then bodies without a pool figure for twelve: the all-clear waits for the reading, and is then said once', { timeout: 200_000 }, (t) => {
  const e = night({ dir: dirOf(t), reserve: 15, steps: [before, { panel: 'fails', min: 75 }, { panel: 'no-pool', min: 12 }, { panel: 'ok', min: 12 }] });
  assert.deepEqual(e.unhandled, []);
  assert.equal(at([e], CRITICAL).length, 1, 'premise: the telemetry alarm was heard, ten minutes in');
  assert.deepEqual(e.cards[2], [], 'premise: at minute 107 no alarm stands, and the pool has been unread for 87 minutes');
  const said = at([e], ALL_CLEAR);
  assert.equal(said.length, 1, `${said}`);
  assert.ok(said[0] >= 110 && said[0] <= 112, `★ three minutes after the pool was read at 107, not at 98: ${said}`);
  assert.ok(e.log.some((l) => /green adopted silently — the pool of House Panel is not being read \(nothing new for over 5 minutes, or older answers from the cloud\) \(all-clear speech gated\)/.test(l)), 'and the log says why');
});

test('★★★ two such outages with four minutes of bodies without a pool figure between them: the second critical is SPOKEN, and nothing calls the first one over', { timeout: 200_000 }, (t) => {
  const e = night({ dir: dirOf(t), reserve: 15, steps: [before, { panel: 'fails', min: 30 }, { panel: 'no-pool', min: 4 }, { panel: 'fails', min: 20 }, { panel: 'ok', min: 12 }] });
  assert.deepEqual(e.unhandled, []);
  const critical = at([e], CRITICAL), said = at([e], ALL_CLEAR);
  assert.equal(critical.length, 2, `★ each outage's own: ${critical}`);
  assert.ok(critical[1] > 54, `the second in the second outage: ${critical}`);
  assert.ok(said.length === 1 && said[0] >= 77, `★ one all-clear, after the reading at minute 74: ${said}`);
});

test('★★★ the add-on restarts while the cloud serves the panel\'s old body, and new ones then come without a pool figure: no all-clear until the pool is read', { timeout: 200_000 }, (t) => {
  const dir = dirOf(t);
  const p1 = night({ dir, reserve: 15, steps: [before, { panel: 'replay', min: 20 }] });
  const p2 = night({ dir, reserve: 15, steps: [{ min: 30 }, { panel: 'no-pool', min: 10 }, { panel: 'ok', min: 12 }] });
  assert.deepEqual([p1, p2].flatMap((e) => e.unhandled), []);
  const said = at([p1, p2], ALL_CLEAR);
  assert.ok(said.length === 1 && said[0] >= 83, `the pool is read at minute 80: ${said}`);
});

test('★★★ v1.225.0 — off the grid, the pool at 13 % under a reserve of 15, the panel back after nine minutes offline: one false answer says 30, and the cloud goes back to the last true one. No "All clear" over it; where the panel itself goes on at 30 it is said', { timeout: 200_000 }, (t) => {
  // The panel's absence holds the voice up; what ends that is the all-clear's turn. (v1.230.0: until then the Cores' absence did, an advisory since.)
  const evening = (then: NightStep[]): Evening => night({ dir: dirOf(t), reserve: 15, steps: [
    { cores: 'ok', gridSta: 0, pool: 30, panel: 'ok', min: 15 }, { to: 13, min: 17 }, { pool: 13, min: 4 }, { panel: 'offline', min: 9 }, { panel: 'ok', pool: 30, min: 1 }, ...then] });
  const back = evening([{ panel: 'older', pool: 13, min: 8 }, { panel: 'ok', pool: 13, min: 12 }]), on = evening([{ min: 12 }]);
  assert.deepEqual([...back.unhandled, ...on.unhandled], []);
  for (const e of [back, on]) assert.ok(e.pushed.some((p) => Math.floor(p.min) === 45 && /Resolved: Backup at or below reserve/.test(p.title)), 'premise: the 30 % is shown at once and ends the critical');
  assert.deepEqual(at([back], ALL_CLEAR), [], '★ said at minute 48, the pool at 13 %, right after "Backup pool at 15 percent"');
  assert.ok(back.log.some((l) => /green adopted silently — the all-clear is owed, not dropped: the pool of House Panel is not being read/.test(l)), 'its turn had come');
  assert.equal(back.pushed.filter((p) => p.severity === 'critical' && /Backup at or below reserve/.test(p.title) && !/Resolved/.test(p.title)).length, 2, 'the critical is back with the panel\'s own next answer');
  const said = at([on], ALL_CLEAR);
  assert.ok(said.length === 1 && said[0] >= 47 && said[0] <= 50, `control: ${said}`);
});

test('control: a panel that comes back with its pool figure has its all-clear at once (after the three minutes a green must stand), with the Cores reporting or not', { timeout: 200_000 }, (t) => {
  const steps = (cores: 'ok' | 'dark'): NightStep[] => [{ ...before, cores }, { panel: 'fails', min: 30 }, { panel: 'ok', min: 12 }];
  const said = at([night({ dir: dirOf(t), reserve: 15, steps: steps('ok') })], ALL_CLEAR);
  assert.ok(said.length === 1 && said[0] >= 53 && said[0] <= 55, `${said}`);
  const dark = at([night({ dir: dirOf(t), reserve: 15, steps: steps('dark') })], ALL_CLEAR);
  assert.ok(dark.length === 1 && dark[0] >= 53 && dark[0] <= 55, `v1.230.0 — the same with no Core reporting: each is an advisory, and the panel reads the pool: ${dark}`);
});
