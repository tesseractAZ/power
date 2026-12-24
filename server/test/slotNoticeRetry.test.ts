/**
 * v1.220.2 — a panel-slot battery temperature notice whose send fails, with its Core DARK (the install's normal state),
 * is tried again: at the alert's end, and at the boot sweep's notice of an end on record. The evidence gate of the owed
 * "Resolved" asks for a fresh reading of the alert's Core; this alert is read off the PANEL, so it is exempt from it.
 * Runs on the slot-temperature rig (the Cores are listed offline).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotTempMonitorRig } from './helpers/panelSlotTempRig.js';

const { S, MIN, DAY, SLOT_FILE, stops, until, storeWith, alertRig, slotAlerts } = await slotTempMonitorRig('0');
const END_TITLE = /^Power · Resolved: Battery temperature under the line \(panel slot reading\)/;

test('★★★ an end whose notice could not be sent is sent once the channel is back, with the Core still dark', async () => {
  const s = storeWith('notice-retry');
  s.at(DAY);
  let down = false;
  const r = alertRig(s.store, { name: 'notice-retry', fails: (m) => down && m.severity === 'resolved' });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  down = true;
  s.feed(25);
  await r.morePasses(3);
  assert.deepEqual([slotAlerts(s.store).length, r.slotPushes().length], [0, 1], 'control: ended, and its notice did not go out');
  assert.ok(r.logs.some((l) => l.includes('send failed for "Resolved: Battery temperature under the line')), 'control: it was tried');
  down = false;
  s.feed(25);
  await until(() => r.slotPushes().length === 2, 'the notice, tried again', r.logs, 4_000);
  assert.match(r.slotPushes()[1].title, END_TITLE);
  await r.morePasses(4);
  assert.equal(r.slotPushes().length, 2, 'once');
});

test('★★★ boot orphan: the sweep\'s notice of an end on record fails once and is tried again, with the Core still dark', async () => {
  const s = storeWith('orphan-retry');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'orphan-retry' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  for (const stop of stops.splice(0)) stop();
  const { computeAlerts } = await import('../src/alerts.js');
  s.feed(25);
  computeAlerts(s.store.get().devices);
  S.persistPanelSlotTemp(SLOT_FILE, Date.now());
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'cleared', 'control: the end is on record');

  const s2 = storeWith('orphan-retry-2');
  s2.at(s.now() + MIN);
  let down = true;
  const r2 = alertRig(s2.store, { name: 'orphan-retry', fails: (m) => down && m.severity === 'resolved' });
  s2.feed(25);
  await r2.morePasses(3);
  s2.at(s2.now() + 11 * MIN);
  s2.feed(25);
  await until(() => r2.logs.some((l) => l.includes('orphan resolve failed')), 'the sweep, and its failed send', r2.logs);
  assert.deepEqual(r2.slotPushes(), [], 'control: nothing went out');
  down = false;
  s2.feed(25);
  await until(() => r2.slotPushes().length === 1, 'the notice, tried again', r2.logs, 4_000);
  assert.match(r2.slotPushes()[0].title, END_TITLE);
  await r2.morePasses(4);
  assert.equal(r2.slotPushes().length, 1, 'once');
});
