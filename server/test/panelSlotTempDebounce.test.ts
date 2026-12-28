/**
 * v1.219.0 — the panel-slot temperature alarm across a restart with the push debounce as it ships (60 s): the episode is
 * saved at the raise, and a warning's push waits out the debounce, so a restart can fall between the two. The alarm then
 * stands at the first pass of the new process without ever having been pushed (alertMonitor.ts bootSeedNotified).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { slotTempMonitorRig } from './helpers/panelSlotTempRig.js';

const { MIN, idOf, DAY, SLOT_FILE, stops, storeWith, alertRig, slotAlerts } = await slotTempMonitorRig('60000');
const WARN_TITLE = 'Power · [High] Battery running hot (panel slot reading) — Core 1';

test('★★★ a warning restarted between its raise and its push is pushed once after the restart; restarted after the push, it is not pushed again', async () => {
  const s = storeWith('one');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'debounce' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('warning')], 'raised');
  assert.deepEqual(r.slotPushes(), [], 'its push waits out the debounce');
  for (const stop of stops.splice(0)) stop();

  const s2 = storeWith('two');
  s2.at(s.now() + MIN);
  const r2 = alertRig(s2.store, { name: 'debounce' });
  s2.feed(38);
  await r2.morePasses(3);
  assert.deepEqual(slotAlerts(s2.store).map((a) => a.id), [idOf('warning')], 'restored');
  assert.deepEqual(r2.slotPushes(), []);
  for (let i = 0; i < 4; i++) { s2.feed(38); await r2.morePasses(3); }
  assert.deepEqual(r2.slotPushes().map((p) => p.title), [WARN_TITLE], 'pushed once');
  for (const stop of stops.splice(0)) stop();

  const s3 = storeWith('three');
  s3.at(s2.now() + MIN);
  const r3 = alertRig(s3.store, { name: 'debounce' });
  for (let i = 0; i < 5; i++) { s3.feed(38); await r3.morePasses(3); }
  assert.deepEqual(slotAlerts(s3.store).map((a) => a.id), [idOf('warning')], 'control: it still stands');
  assert.deepEqual(r3.slotPushes(), [], 'not pushed again');
});

test('★★ …and so where the file of what was still to be pushed is gone (v1.220.2): the restored warning is then pushed on the want of a record alone', async () => {
  const s = storeWith('lost-one');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'lost' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual([slotAlerts(s.store).length, r.slotPushes().length], [1, 0], 'control: raised, and its push waits out the debounce');
  for (const stop of stops.splice(0)) stop();
  rmSync(join(dirname(SLOT_FILE), 'lost-notify-state-pending.json')); // it was there

  const s2 = storeWith('lost-two');
  s2.at(s.now() + MIN);
  const r2 = alertRig(s2.store, { name: 'lost' });
  for (let i = 0; i < 5; i++) { s2.feed(38); await r2.morePasses(3); }
  assert.deepEqual(r2.slotPushes().map((p) => p.title), [WARN_TITLE], 'pushed once');
});
