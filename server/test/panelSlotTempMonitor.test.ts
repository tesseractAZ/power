/**
 * v1.217.0 — the panel-slot battery temperature alarm (panelSlotTemp.ts) through the REAL store and the REAL alert monitor,
 * with Home Assistant mocked at the HTTP layer and the push channel replaced by a recorder of what was sent.
 *
 * What is pinned here: the pushes of a raise, of each change of level (the id carries the level, so a change is a new
 * alert and a "Replaced:" notice for the one it replaces), of the end; the quiet hours as the Cores' own cell temperature
 * alarms have them (no push in the quiet hours unless criticals are set to break through); a restart that neither drops a
 * standing alarm nor pushes it again; an id that vanishes with no transition on record is frozen, never resolved; the
 * boot orphan sweep resolves a pushed id only on a transition on file, with its notice.
 *
 * Bodies are the pool-out fixture builder's (synthetic; placeholder serials; a moving circuit vector per `seq`).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unlinkSync, readFileSync, existsSync } from 'node:fs';
import { slotTempMonitorRig } from './helpers/panelSlotTempRig.js';

const { S, MIN, CORE1, idOf, DAY, NIGHT, SLOT_FILE, stops, until, storeWith, alertRig, slotAlerts } = await slotTempMonitorRig('0');

const WARN_TITLE = 'Power · [High] Battery running hot (panel slot reading) — Core 1';
const CRIT_TITLE = 'Power · [Critical] Battery overheating (panel slot reading) — Core 1';

test('★★★ by day: warning pushed on the second counted reading, critical with a "Replaced:" for the warning, a "Replaced:" and a new warning on the way down, "Resolved:" at the end', async () => {
  const s = storeWith('day');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'day' });
  s.feed(38);
  await r.morePasses(3);
  assert.deepEqual(slotAlerts(s.store), [], 'the first body: baseline');
  s.feed(38);
  await r.morePasses(3);
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('info')]);
  assert.deepEqual(r.slotPushes(), [], 'info is not pushed (the notify minimum is warning)');
  s.feed(38);
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  const warn = slotAlerts(s.store)[0];
  assert.equal(warn.id, idOf('warning'));
  assert.equal(warn.pushInQuietHours, undefined, 'the quiet hours as the cell alarms have them');
  assert.deepEqual(r.slotPushes()[0], { title: WARN_TITLE, body: warn.detail, severity: 'warning' });
  assert.match(warn.detail, /^Smart Home Panel 2's last counted reading for slot 1 \(Core 1\), at 13:03, was 100°F \(38 °C\), at or above the 99°F warning line\. That is the one battery temperature the panel reports for that slot, not Core 1's hottest cell\. EcoFlow lists Core 1 offline, so its own cell temperatures are not evaluated\.$/);

  s.feed(48);
  await r.morePasses(3);
  assert.equal(r.slotPushes().length, 1, 'one reading at the critical line: nothing new');
  s.feed(48);
  await until(() => r.slotPushes().length === 3, 'the critical push and the warning\'s notice', r.logs);
  const pushes3 = r.slotPushes().slice(1, 3);
  const critPush = pushes3.find((p) => p.severity === 'critical')!;
  const replacedPush = pushes3.find((p) => p.severity === 'resolved')!;
  assert.equal(critPush.title, CRIT_TITLE);
  assert.equal(replacedPush.title, 'Power · Replaced: Battery temperature alarm raised to critical (panel slot reading) — Core 1');
  assert.match(replacedPush.body, /^At 13:05 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 118°F \(48 °C\): 2 counted readings in a row had reached the 117°F critical line, so this warning alarm was replaced by the critical one\./);
  assert.ok(!replacedPush.body.includes('(condition cleared)'), 'not a clear');

  s.feed(40);
  await until(() => r.slotPushes().length === 5, 'the critical\'s notice and the warning again', r.logs);
  const pushes5 = r.slotPushes().slice(3, 5);
  assert.deepEqual(pushes5.map((p) => p.title).sort(), [
    'Power · Replaced: Battery temperature alarm lowered to warning (panel slot reading) — Core 1',
    WARN_TITLE,
  ].sort());
  s.feed(25);
  await until(() => r.slotPushes().length === 6, 'the end', r.logs);
  const end = r.slotPushes()[5];
  assert.equal(end.title, 'Power · Resolved: Battery temperature under the line (panel slot reading) — Core 1');
  assert.match(end.body, /^At 13:07 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 77°F \(25 °C\), under the 90°F info line, so the alarm on the panel's reading ended; it had reached 118°F \(48 °C\) at 13:04\./);
  assert.deepEqual(slotAlerts(s.store), []);
  await r.morePasses(3);
  assert.equal(r.slotPushes().length, 6, 'nothing more');
  assert.ok(existsSync(SLOT_FILE), 'the state file is written beside the DB');
});

test('★★★ in the quiet hours: a warning and a critical are held for the digest by default; with criticals set to break through, the critical is pushed', async () => {
  const s = storeWith('night');
  s.at(NIGHT);
  const r = alertRig(s.store, { name: 'night' });
  for (const t of [38, 38, 38, 48, 48]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('critical')], 'control: critical stands');
  assert.deepEqual(r.slotPushes(), [], 'nothing pushed in the quiet hours');
  // The morning digest: the critical still stands; the warning it replaced is listed as replaced, never "self-resolved".
  s.at(Date.UTC(2026, 6, 16, 14, 0, 0)); // 07:00 at the site
  s.feed(48);
  await until(() => r.pushes.some((p) => p.title.startsWith('Power · Morning digest')), 'the morning digest', r.logs);
  const digest = r.pushes.find((p) => p.title.startsWith('Power · Morning digest'))!;
  assert.equal(digest.title, 'Power · Morning digest (1 alert + 1 changed or ended overnight)');
  assert.ok(digest.body.includes('Fired overnight and then replaced or ended (informational):\n\n• [High] Battery running hot (panel slot reading) (Core 1) — fired 23:03, then at 23:05 Replaced: Battery temperature alarm raised to critical (panel slot reading) (2m)'), digest.body);
  assert.ok(!digest.body.includes('self-resolved'), digest.body);
  for (const stop of stops.splice(0)) stop();

  const s2 = storeWith('night-crit');
  s2.at(NIGHT);
  const r2 = alertRig(s2.store, { name: 'night-crit', criticalBreaks: true });
  for (const t of [38, 38, 38]) { s2.feed(t); await r2.morePasses(3); }
  assert.deepEqual(r2.slotPushes(), [], 'the warning is held');
  s2.feed(48); await r2.morePasses(3);
  s2.feed(48);
  await until(() => r2.slotPushes().length === 1, 'the critical push through the quiet hours', r2.logs);
  assert.equal(r2.slotPushes()[0].title, CRIT_TITLE);
  assert.equal(r2.slotPushes()[0].severity, 'critical');

  // Lowered to warning: the critical's "Replaced:" waits for the end of the quiet hours. Raised to critical again before
  // then: the same id stands again, and it is a NEW alarm (the transition on record is after the push), so it is pushed.
  s2.feed(40);
  await r2.morePasses(3);
  assert.deepEqual(slotAlerts(s2.store).map((a) => a.id), [idOf('warning')]);
  assert.equal(r2.slotPushes().length, 1, 'the notice waits for the end of the quiet hours');
  s2.feed(48); await r2.morePasses(3);
  s2.feed(48);
  await until(() => r2.slotPushes().length === 2, 'the second critical push', r2.logs);
  assert.equal(r2.slotPushes()[1].title, CRIT_TITLE);
  assert.ok(r2.logs.some((l) => l.includes('notify: "Battery overheating (panel slot reading)" is a new alarm — the one on record ended at')), r2.logs.filter((l) => /notify/.test(l)).join('\n'));
});

test('★★★ a restart neither drops the standing warning nor pushes it again; it holds on the baseline body and resolves on a counted reading under the line', async () => {
  const s = storeWith('restart');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'restart' });
  for (const t of [38, 38]) { s.feed(t); await r.morePasses(3); }
  const last = s.feed(38);
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  await r.morePasses(3);
  for (const stop of stops.splice(0)) stop();
  const onDisk = JSON.parse(readFileSync(SLOT_FILE, 'utf8'));
  assert.deepEqual(onDisk.episodes.map((e: any) => [e.coreSn, e.level]), [[CORE1, 'warning']], 'on file before the restart');

  const s2 = storeWith('restart-2');
  s2.at(s.now() + 2 * MIN);
  const r2 = alertRig(s2.store, { name: 'restart' });
  s2.feed(25, { same: last });
  await r2.morePasses(5);
  assert.deepEqual(slotAlerts(s2.store).map((a) => a.id), [idOf('warning')], 'held at warning');
  assert.ok(slotAlerts(s2.store)[0].detail.includes('has been counted since the add-on started'), slotAlerts(s2.store)[0].detail);
  assert.deepEqual(r2.slotPushes(), [], 'not pushed again');
  assert.ok(r2.logs.some((l) => /panel-slot-temp: 1 episode\(s\) carried across the restart \(Core 1 warning since 13:03\)/.test(l)), r2.logs.filter((l) => /slot/.test(l)).join('\n'));
  s2.feed(25);
  await until(() => r2.slotPushes().length === 1, 'the end', r2.logs);
  assert.equal(r2.slotPushes()[0].title, 'Power · Resolved: Battery temperature under the line (panel slot reading) — Core 1');
});

test('★★★ an id that vanishes with no transition on record (its producer\'s state lost) is frozen, never resolved', async () => {
  const s = storeWith('vanish');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'vanish' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  S._resetPanelSlotTempForTest(); // the holder loses its state (as a lost file would at a restart)
  s.feed(25);
  await r.morePasses(3);
  s.feed(25);
  await r.morePasses(5);
  assert.deepEqual(slotAlerts(s.store), [], 'control: the id is gone from the set');
  assert.equal(r.slotPushes().length, 1, 'no "Resolved:" for it');
});

test('★★★ boot orphan: a pushed warning whose end was recorded while its resolve was owed is resolved at boot with the end\'s own notice; one with no end on file is held', async () => {
  // Process 1: the warning is pushed by day.
  const s = storeWith('orphan');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'orphan' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  for (const stop of stops.splice(0)) stop();
  // Its end is recorded and written, and the process stops before the monitor resolves it.
  const { computeAlerts } = await import('../src/alerts.js');
  s.feed(25);
  computeAlerts(s.store.get().devices);
  S.persistPanelSlotTemp(SLOT_FILE, Date.now());
  assert.equal(S.panelSlotTempRecords().at(-1)?.kind, 'cleared', 'control: the end is on record');

  // Process 2, eleven minutes on (the sweep waits for a warm engine): the notice is sent.
  const s2 = storeWith('orphan-2');
  s2.at(s.now() + MIN);
  const r2 = alertRig(s2.store, { name: 'orphan' });
  s2.feed(25);
  await r2.morePasses(3);
  assert.deepEqual(r2.slotPushes(), [], 'not before the engine is warm');
  s2.at(s2.now() + 11 * MIN);
  s2.feed(25);
  await until(() => r2.slotPushes().length === 1, 'the orphan notice', r2.logs);
  assert.equal(r2.slotPushes()[0].title, 'Power · Resolved: Battery temperature under the line (panel slot reading)');
  assert.match(r2.slotPushes()[0].body, /^At 13:04 Smart Home Panel 2's counted reading for slot 1 \(Core 1\) was 77°F \(25 °C\), under the 90°F info line/);
  assert.ok(r2.logs.some((l) => l.includes('notify: retired orphaned') && l.includes('Resolved: Battery temperature under the line (panel slot reading) (recorded across a restart)')), r2.logs.filter((l) => /orphan/.test(l)).join('\n'));

  // The same, with no end on file: held, not resolved.
  for (const stop of stops.splice(0)) stop();
  const s3 = storeWith('orphan-3');
  s3.at(DAY);
  const r3 = alertRig(s3.store, { name: 'orphan-held' });
  for (const t of [38, 38, 38]) { s3.feed(t); await r3.morePasses(3); }
  await until(() => r3.slotPushes().length === 1, 'the warning push', r3.logs);
  for (const stop of stops.splice(0)) stop();
  unlinkSync(SLOT_FILE); // the state is lost
  const s4 = storeWith('orphan-4');
  s4.at(s3.now() + MIN);
  const r4 = alertRig(s4.store, { name: 'orphan-held' });
  s4.feed(25);
  await r4.morePasses(2);
  s4.at(s4.now() + 11 * MIN);
  s4.feed(25);
  await until(() => r4.logs.some((l) => l.includes('notify: orphan resolve HELD')), 'the hold', r4.logs);
  assert.ok(r4.logs.some((l) => l.includes('the panel-slot temperature alarm holds no end or change of level of this alarm on file since its push')), r4.logs.filter((l) => /orphan/.test(l)).join('\n'));
  await r4.morePasses(3);
  assert.deepEqual(r4.slotPushes(), [], 'no "Resolved:" on no evidence');
});

test('★★★ boot orphan: a pushed warning raised to critical in the quiet hours, then a restart: in the morning its notice says "Replaced:", not "Resolved:"', async () => {
  const s = storeWith('orphan-up');
  s.at(NIGHT - 75 * MIN); // 21:45
  const r = alertRig(s.store, { name: 'orphan-up' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push, before the quiet hours', r.logs);
  s.at(NIGHT);
  for (const t of [48, 48]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('critical')], 'control: raised');
  assert.equal(r.slotPushes().length, 1, 'control: the notice waits for the end of the quiet hours');
  for (const stop of stops.splice(0)) stop();

  const s2 = storeWith('orphan-up-2');
  s2.at(s.now() + 2 * MIN);
  const r2 = alertRig(s2.store, { name: 'orphan-up' });
  s2.feed(48);
  await r2.morePasses(3);
  s2.at(Date.UTC(2026, 6, 16, 13, 19, 0));
  s2.feed(48); // 06:20: the quiet hours are over, and the morning digest is not due
  await until(() => r2.slotPushes().length === 1, 'the notice', r2.logs);
  await r2.morePasses(5);
  assert.deepEqual(r2.slotPushes().filter((p) => p.severity === 'resolved').map((p) => p.title), ['Power · Replaced: Battery temperature alarm raised to critical (panel slot reading)']);
  assert.match(r2.slotPushes().find((p) => p.severity === 'resolved')!.body, /so this warning alarm was replaced by the critical one\./);
});

test('★★ a warning raised to critical in the quiet hours, and ended in them: the morning notice that the critical replaced it says that it ended', async () => {
  const s = storeWith('up-ended');
  s.at(NIGHT - 75 * MIN); // 21:45
  const r = alertRig(s.store, { name: 'up-ended' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push, before the quiet hours', r.logs);
  s.at(NIGHT);
  for (const t of [48, 48, 25]) { s.feed(t); await r.morePasses(3); }
  assert.deepEqual([slotAlerts(s.store).length, r.slotPushes().length], [0, 1], 'control: ended, and nothing pushed in the quiet hours');
  s.at(Date.UTC(2026, 6, 16, 13, 19, 0));
  s.feed(25); // 06:20: the quiet hours are over
  await until(() => r.slotPushes().length === 2, 'the notice', r.logs);
  await r.morePasses(5);
  assert.deepEqual(r.slotPushes().slice(1).map((p) => p.title), ['Power · Replaced: Battery temperature alarm raised to critical (panel slot reading) — Core 1']);
  assert.match(r.slotPushes()[1].body, /^At Wed 23:02 .* so this warning alarm was replaced by the critical one\..* Since then the alarm ended, at Wed 23:03, on a counted reading of 77°F \(25 °C\)\./);
});

test('★★★ the host clock set back in the quiet hours, while the notice of an ended critical waits: the next critical is pushed, once', async () => {
  const s = storeWith('clock-quiet');
  s.at(NIGHT);
  const r = alertRig(s.store, { name: 'clock-quiet', criticalBreaks: true });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  s.feed(25);
  await r.morePasses(3);
  assert.deepEqual(slotAlerts(s.store), [], 'control: ended');
  assert.equal(r.slotPushes().length, 1, 'control: the notice waits');
  s.at(s.now() - 15 * MIN); // the next alarm is raised, by the clock, before the push of the one that ended
  for (const t of [60, 60]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 2, 'the second critical push', r.logs);
  for (let i = 0; i < 3; i++) { s.feed(60); await r.morePasses(3); }
  assert.deepEqual(r.slotPushes().map((p) => p.title), [CRIT_TITLE, CRIT_TITLE], 'and not again');
  assert.equal(r.logs.filter((l) => l.includes('is a new alarm')).length, 1);
});

test('★★ the host clock set back between a raise and its push: pushed once, though an earlier end is dated after the push', async () => {
  const s = storeWith('clock-raise');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'clock-raise' });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  s.feed(25);
  await until(() => r.slotPushes().length === 2, 'its end', r.logs);
  s.feed(48);
  await r.morePasses(3);
  // The clock steps back inside the evaluation that raises it: its push, at the next one, is dated before the end above.
  let stepped = false;
  const add = r.logs.push.bind(r.logs);
  r.logs.push = (...m: string[]) => { if (!stepped && /info → critical/.test(m[0])) { stepped = true; s.at(s.now() - 15 * MIN); } return add(...m); };
  s.feed(48);
  await until(() => r.slotPushes().length === 3, 'the second critical push', r.logs);
  assert.equal(stepped, true, 'control: the clock was set back at the raise');
  await r.morePasses(6);
  assert.deepEqual(r.slotPushes().slice(2).map((p) => p.title), [CRIT_TITLE], 'once');
});

test('★★ an end whose notice could not be sent: the same alarm raised again is pushed as new', async () => {
  const s = storeWith('notice-fails');
  s.at(DAY);
  let down = false;
  const r = alertRig(s.store, { name: 'notice-fails', fails: (m) => down && m.severity === 'resolved' });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  down = true;
  s.feed(25);
  await r.morePasses(3);
  assert.deepEqual([slotAlerts(s.store).length, r.slotPushes().length], [0, 1], 'control: ended, and its notice did not go out');
  for (const t of [48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 2, 'the second critical push', r.logs);
  assert.equal(r.slotPushes()[1].title, CRIT_TITLE);
});

test('★★★ a restart with the notice of an ended critical still waiting and the critical raised again, not yet pushed: it is pushed as new', async () => {
  const s = storeWith('again');
  s.at(NIGHT);
  const r = alertRig(s.store, { name: 'again', criticalBreaks: true });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  s.feed(25);
  await r.morePasses(3);
  for (const stop of stops.splice(0)) stop();
  // Raised again and saved, and the process stops before the monitor pushes it.
  const { computeAlerts } = await import('../src/alerts.js');
  for (const t of [48, 48]) { s.feed(t); computeAlerts(s.store.get().devices); }
  S.persistPanelSlotTemp(SLOT_FILE, Date.now());
  assert.deepEqual(S.panelSlotTempEpisodes().map((e) => e.level), ['critical'], 'control');

  const s2 = storeWith('again-2');
  s2.at(s.now() + MIN);
  const r2 = alertRig(s2.store, { name: 'again', criticalBreaks: true });
  s2.feed(48);
  await until(() => r2.slotPushes().length === 1, 'the second critical push', r2.logs);
  await r2.morePasses(5);
  assert.deepEqual(r2.slotPushes().map((p) => p.title), [CRIT_TITLE], 'once');
  assert.equal(r2.logs.filter((l) => l.includes('is a new alarm')).length, 1);
});

test('★★★ the host clock set back after an end: the alarm raised next is pushed once, not as a new alarm at every second evaluation', async () => {
  const s = storeWith('clock-end');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'clock-end' });
  for (const t of [48, 48, 48]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the critical push', r.logs);
  s.feed(25);
  await until(() => r.slotPushes().length === 2, 'its end', r.logs);
  s.at(s.now() - 15 * MIN);
  for (let i = 0; i < 6; i++) { s.feed(48); await r.morePasses(4); }
  assert.deepEqual(slotAlerts(s.store).map((a) => a.id), [idOf('critical')], 'control: it stands, raised before the end on record is dated');
  assert.deepEqual(r.slotPushes().slice(2).map((p) => p.title), [CRIT_TITLE], 'pushed once');
  assert.deepEqual(r.logs.filter((l) => l.includes('is a new alarm')), []);
});

test('★★★ the host clock set back while an alarm stands: its change of level and its end are still sent, and the next one is pushed', async () => {
  const s = storeWith('clock-stand');
  s.at(DAY);
  const r = alertRig(s.store, { name: 'clock-stand' });
  for (const t of [38, 38, 38]) { s.feed(t); await r.morePasses(3); }
  await until(() => r.slotPushes().length === 1, 'the warning push', r.logs);
  s.at(s.now() - 15 * MIN);
  s.feed(48);
  await r.morePasses(3);
  s.feed(48);
  await until(() => r.slotPushes().length === 3, "the critical push and the warning's notice", r.logs);
  const replaced = r.slotPushes().find((p) => p.severity === 'resolved')!;
  assert.equal(replaced.title, 'Power · Replaced: Battery temperature alarm raised to critical (panel slot reading) — Core 1');
  s.feed(25);
  await until(() => r.slotPushes().length === 4, 'the end', r.logs);
  assert.equal(r.slotPushes()[3].title, 'Power · Resolved: Battery temperature under the line (panel slot reading) — Core 1');
  s.feed(38);
  await r.morePasses(3);
  s.feed(38);
  await until(() => r.slotPushes().length === 5, 'the next warning', r.logs);
  assert.equal(r.slotPushes()[4].title, WARN_TITLE);
});
