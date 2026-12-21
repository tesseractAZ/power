/**
 * v1.219.0 — the battery temperature alarm read from a panel's slot reading (panelSlotTemp.ts), as computeAlerts emits it.
 *
 * Each test starts a fresh holder (a fresh process) and walks a clock a minute a body. A body is NEW when its content (the
 * circuit vector, `seq`, and the slots) is; the first body this process sees from a panel is the baseline and is never
 * counted. Serials are placeholders; the site zone is America/Phoenix (UTC−7, no DST), so T0 is 13:00.
 *
 * READING A RED TEST. Every "held" case pairs the frozen value that WOULD clear or raise the alarm with the assertion
 * that it did not; every raise pairs the reading that raises with the one before that did not.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, existsSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import type { Alert } from '../src/alerts.js';
import type { DeviceSnapshot } from '../src/snapshot.js';
import type { PanelSpec, SlotSpec, CoreSpec } from './helpers/panelSlotTempWorld.js';

process.env.SITE_TIMEZONE = 'America/Phoenix';
const { computeAlerts, CELL_TEMP, STALE_MS } = await import('../src/alerts.js');
const S = await import('../src/panelSlotTemp.js');
const W = await import('./helpers/panelSlotTempWorld.js');
const { P1, P2, C1, C2, C3, T0, panel, core, byKey } = W;

const realNow = Date.now.bind(Date);
let clock = T0;
let seq = 0;
Date.now = () => clock;
const MIN = 60_000;
const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-slot-temp-'));
process.on('exit', () => { Date.now = realNow; rmSync(ROOT, { recursive: true, force: true }); });

beforeEach(() => {
  S._resetPanelSlotTempForTest();
  clock = T0;
  seq = 0;
});

const NOT_HYDRATED = { lastDeviceListAttemptAt: 0, lastDeviceListSuccessAt: 0, perDevice: new Map() } as any;
const slotAlerts = (devices: Record<string, DeviceSnapshot>, hydrated = true): Alert[] =>
  computeAlerts(devices, hydrated ? undefined : NOT_HYDRATED).filter((a) => S.isPanelSlotTempId(a.id));

interface WorldOpts {
  panel?: Partial<PanelSpec>;
  /** Slot 2's own fields (sn C2 by default). */
  slot2?: Partial<SlotSpec>;
  /** The battery in slot 2; null leaves it off the device map. */
  core?: CoreSpec | null;
  extra?: DeviceSnapshot[];
  slots?: SlotSpec[];
}
/** One house panel listing C1 (25 °C, not on the account) in slot 1 and C2 (`temp`) in slot 2; C2 listed offline. */
function world(temp: number | null, o: WorldOpts = {}): Record<string, DeviceSnapshot> {
  const slots = o.slots ?? [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C2, temp, ...o.slot2 }];
  const devs = [panel({ now: clock, bodyAt: clock, seq, slots, ...o.panel })];
  if (o.core !== null) devs.push(core(o.core ?? {}));
  return byKey(...devs, ...(o.extra ?? []));
}
/** A new body a minute on (or `stepMs`), and the pass on it. */
function next(temp: number | null, o: WorldOpts & { stepMs?: number; hydrated?: boolean } = {}): Alert[] {
  clock += o.stepMs ?? MIN;
  seq += 1;
  return slotAlerts(world(temp, o), o.hydrated ?? true);
}
/** The pass on the SAME body (`seq` and contentNewAtMs where they were), `stepMs` later. */
function again(temp: number | null, bodyAt: number, o: WorldOpts & { stepMs?: number } = {}): Alert[] {
  clock += o.stepMs ?? 20_000;
  return slotAlerts(world(temp, { ...o, panel: { bodyAt, quotaAt: clock, ...o.panel } }));
}
const ids = (as: Alert[]): string[] => as.map((a) => a.id).sort();
const only = (as: Alert[]): Alert => { assert.equal(as.length, 1, `one alert: ${ids(as).join(', ')}`); return as[0]; };
/** Baseline body then one counted body at `temp`. */
function raised(temp: number, o: WorldOpts = {}): Alert[] { next(temp, o); return next(temp, o); }

/* ══ the lines ═══════════════════════════════════════════════════════════════════════════════════ */

test('the lines sit 8 °C under the cells\' own (alerts.ts CELL_TEMP), and the own-telemetry age is alerts.ts STALE_MS', () => {
  const cellC = (f: number) => Math.round(((f - 32) * 5) / 9);
  assert.equal(S.PANEL_SLOT_TEMP_OFFSET_C, 8);
  assert.deepEqual({ ...S.PANEL_SLOT_TEMP_LINES_C }, {
    info: cellC(CELL_TEMP.infoF) - 8, warning: cellC(CELL_TEMP.warnF) - 8, critical: cellC(CELL_TEMP.critF as number) - 8,
  });
  assert.deepEqual({ ...S.PANEL_SLOT_TEMP_LINES_C }, { info: 32, warning: 37, critical: 47 });
  assert.deepEqual([32, 37, 47].map(S.panelSlotTempF), [90, 99, 117]);
  assert.equal(S.OWN_TELEMETRY_STALE_MS, STALE_MS);
  assert.equal(S.PANEL_SLOT_TEMP_CONFIRM_READINGS, 2);
  assert.equal(S.PANEL_SLOT_TEMP_STREAK_GAP_MS, 10 * MIN);
  assert.deepEqual([S.PANEL_SLOT_TEMP_GLITCH_FLOOR_C, S.PANEL_SLOT_TEMP_GLITCH_CEILING_C], [1, 90]);
});

test('classification on whole °C at each line, and the level rule', () => {
  assert.deepEqual([31, 32, 36, 37, 46, 47, 60].map(S.classifyPanelSlotTempC), [null, 'info', 'info', 'warning', 'warning', 'critical', 'critical']);
  const n = S.nextPanelSlotTempLevel;
  assert.equal(n(null, 38, 1, 0), 'info', 'one reading at the warning line: info');
  assert.equal(n('info', 38, 2, 0), 'warning', 'the second in a row: warning');
  assert.equal(n('info', 38, 1, 0), 'info');
  assert.equal(n('info', 48, 2, 1), 'warning', 'one at the critical line: not critical');
  assert.equal(n('warning', 48, 3, 2), 'critical');
  assert.equal(n('critical', 47, 1, 1), 'critical', 'a standing level is kept by one reading at its line');
  assert.equal(n('critical', 46, 9, 0), 'warning', 'one reading under it lowers it');
  assert.equal(n('warning', 33, 0, 0), 'info');
  assert.equal(n('warning', 31, 0, 0), null, 'under the info line: ended');
  assert.equal(n('info', 32, 0, 0), 'info');
});

test('the reading is rounded to whole °C before it is classified, and °F is shown from the rounded °C', () => {
  next(31.4);
  assert.deepEqual(next(31.4), [], '31.4 °C rounds to 31: under the line');
  const a = only(next(31.5));
  assert.equal(a.id, `temp-slot-${C2}-info`);
  assert.match(a.detail, /was 90°F \(32 °C\), at or above the 90°F info line\./);
});

/* ══ counted readings ══════════════════════════════════════════════════════════════════════════════ */

test('★★★ the first body after a start is the baseline and is never counted; a repeated body is not a second reading', () => {
  assert.deepEqual(next(50), [], 'the first body: baseline');
  const bodyAt = clock;
  assert.deepEqual(again(50, bodyAt), [], 'the same body again: still nothing');
  assert.deepEqual(again(50, bodyAt), []);
  const first = only(next(50));
  assert.equal(first.id, `temp-slot-${C2}-info`, 'one counted reading at the critical line raises info');
  const counted = clock;
  for (let i = 0; i < 5; i++) assert.deepEqual(ids(again(50, counted)), [`temp-slot-${C2}-info`], 'the same body repeated is not a second reading');
  assert.deepEqual(ids(next(50)), [`temp-slot-${C2}-critical`], 'a second NEW body: critical');
});

test('★★★ warning on the second counted reading in a row, word for word; a reading under the line between breaks the row', () => {
  next(38);
  const info = only(next(38));
  assert.equal(info.severity, 'info');
  assert.equal(info.title, 'Battery warm (panel slot reading)');
  assert.equal(info.category, 'Thermal');
  assert.equal(info.device, 'Core 2');
  assert.equal(info.coreNum, 2);
  assert.equal(info.sourceSn, C2);
  const warn = only(next(38));
  assert.equal(warn.id, `temp-slot-${C2}-warning`);
  assert.equal(warn.title, 'Battery running hot (panel slot reading)');
  assert.equal(warn.detail,
    "Smart Home Panel 2's last counted reading for slot 2 (Core 2), at 13:03, was 100°F (38 °C), at or above the 99°F warning line. "
    + "That is the one battery temperature the panel reports for that slot, not Core 2's hottest cell. "
    + 'EcoFlow lists Core 2 offline, so its own cell temperatures are not evaluated.');
  assert.equal(warn.spokenDetail, 'The panel read 100°F for Core 2, not the hottest cell.');

  S._resetPanelSlotTempForTest();
  next(38);
  assert.equal(only(next(38)).severity, 'info');
  assert.equal(only(next(33)).severity, 'info', '33 °C: under the warning line');
  assert.equal(only(next(38)).severity, 'info', 'the row starts again');
  assert.equal(only(next(38)).severity, 'warning');
});

test('★★ a standing "Core out of the backup pool" episode on the panel does not stop the alarm (no slot is skipped for it)', () => {
  // The offline hint skips such a panel's slots (panelSlotReadings): a slot can be listed there with no Core delivering.
  // Here the slot reports a temperature of its own, so it is read; the alarm runs as it would with no episode.
  const parts = { severity: 'warning' as const, title: 'Core out of the backup pool', fault: 'f', detail: 'd', spoken: 's', facts: [] };
  const ctx = { lastDeviceListAttemptAt: 1, lastDeviceListSuccessAt: 1, perDevice: new Map(), poolOutBySn: new Map([[P1, parts]]) } as any;
  const pass = (temp: number): Alert[] => {
    clock += MIN;
    seq += 1;
    return computeAlerts(world(temp), ctx).filter((a) => S.isPanelSlotTempId(a.id));
  };
  pass(38);
  assert.equal(only(pass(38)).severity, 'info');
  assert.equal(only(pass(38)).id, `temp-slot-${C2}-warning`, 'raised under a standing pool-out episode on its panel');
  assert.deepEqual(pass(25), [], 'and cleared by a counted reading under the line');
});

test('two counted readings more than 10 minutes apart are not in a row; 10 minutes apart are', () => {
  next(38);
  next(38);
  assert.equal(only(next(38, { stepMs: 10 * MIN + 1000 })).severity, 'info', 'over 10 min: the row starts again');
  assert.equal(only(next(38, { stepMs: 10 * MIN })).severity, 'warning', 'exactly 10 min: in a row');
});

test('★★★ up and down: info → critical → warning → critical → info → ended, each change a transition of the id it leaves', () => {
  next(48);
  assert.equal(only(next(48)).severity, 'info', 'one reading at the critical line: info');
  assert.equal(only(next(48)).severity, 'critical', 'two in a row: critical, skipping warning');
  assert.equal(only(next(45)).severity, 'warning', 'one under the critical line: lowered');
  assert.equal(only(next(47)).severity, 'warning', 'one back at the line: not yet');
  assert.equal(only(next(47)).severity, 'critical');
  assert.equal(only(next(33)).severity, 'info');
  assert.deepEqual(next(31), [], 'under the info line: ended');
  const rec = S.panelSlotTempRecords().map((r) => [r.id.replace(`temp-slot-${C2}-`, ''), r.kind, r.to]);
  assert.deepEqual(rec, [
    ['info', 'up', 'critical'], ['critical', 'down', 'warning'], ['warning', 'up', 'critical'], ['critical', 'down', 'info'], ['info', 'cleared', null],
  ]);
  const cleared = S.panelSlotTempNotice(`temp-slot-${C2}-info`, clock)!;
  assert.equal(cleared.prefix, 'Resolved');
  assert.equal(cleared.title, 'Battery temperature under the line (panel slot reading)');
  assert.equal(cleared.body,
    "At 13:08 Smart Home Panel 2's counted reading for slot 2 (Core 2) was 88°F (31 °C), under the 90°F info line, so the alarm on the panel's reading ended; "
    + "it had reached 118°F (48 °C) at 13:02. That is the one battery temperature the panel reports for that slot, not Core 2's hottest cell.");
  const up = S.panelSlotTempNotice(`temp-slot-${C2}-warning`, clock)!;
  assert.equal(up.prefix, 'Replaced');
  assert.equal(up.title, 'Battery temperature alarm raised to critical (panel slot reading)');
  assert.match(up.body, /^At 13:06 Smart Home Panel 2's counted reading for slot 2 \(Core 2\) was 117°F \(47 °C\): 2 counted readings in a row had reached the 117°F critical line, so this warning alarm was replaced by the critical one\./);
  const down = S.panelSlotTempNotice(`temp-slot-${C2}-critical`, clock)!;
  assert.equal(down.title, 'Battery temperature alarm lowered to info (panel slot reading)', 'the newest transition of the id');
  assert.match(down.body, /was 91°F \(33 °C\), under the 117°F critical line, so this critical alarm was replaced by the info one\./);
});

test('★★ the notice of a change of level says what became of the alarm after it: ended, on a reading or not, or changed again', () => {
  const body = (lvl: string) => S.panelSlotTempNotice(`temp-slot-${C2}-${lvl}`, clock)!.body;
  const cell = "not Core 2's hottest cell.";
  next(38); next(38); next(38); next(48); next(48);
  assert.ok(body('warning').endsWith(cell), 'nothing since');
  next(40);
  assert.ok(body('warning').endsWith(`${cell} Since then the alarm was lowered to warning, at 13:06.`), body('warning'));
  next(48); next(48);
  assert.ok(body('critical').endsWith(`${cell} Since then the alarm was raised to critical, at 13:08.`), body('critical'));
  next(25);
  assert.match(body('warning'), /^At 13:08 /);
  assert.ok(body('warning').endsWith(`${cell} Since then the alarm ended, at 13:09, on a counted reading of 77°F (25 °C).`), body('warning'));
  assert.ok(body('critical').startsWith('At 13:09 ') && !body('critical').includes('Since then'), 'the end itself');
  assert.ok(!body('critical').includes('stands again'), 'and none stands');
  // Raised again at info, which writes no record: a notice of the end, or of the change before it, says that one stands.
  next(33);
  assert.ok(body('critical').endsWith(`${cell} An alarm for this battery stands again, at info since 13:10.`), body('critical'));
  assert.ok(body('warning').endsWith('on a counted reading of 77°F (25 °C). An alarm for this battery stands again, at info since 13:10.'), body('warning'));
  next(38); next(38);
  assert.ok(body('critical').endsWith(' An alarm for this battery stands again, at warning since 13:12.'), body('critical'));

  // An end that is not a reading; another battery's record is not this one's.
  S._resetPanelSlotTempForTest();
  const slots = (t1: number, two: SlotSpec): SlotSpec[] => [{ slot: 1, sn: C1, temp: t1 }, two];
  const on: SlotSpec = { slot: 2, sn: C2, temp: 38 };
  for (let i = 0; i < 3; i++) next(null, { slots: slots(38, on) });
  next(null, { slots: slots(25, on) });
  assert.ok(body('info').endsWith(cell), body('info'));
  for (let i = 0; i < 2; i++) next(null, { slots: slots(25, { slot: 2, sn: null, connected: false }) });
  assert.match(body('info'), /hottest cell\. Since then the alarm ended, at 13:18; that end does not say the battery cooled\.$/);
  // Another battery's alarm is not this one's; this one's, raised again, is said after each of the two other ends.
  next(null, { slots: slots(33, { slot: 2, sn: null, connected: false }) });
  assert.ok(!body('info').includes('stands again') && body('warning').endsWith('has cooled is not known here.'), body('info'));
  next(null, { slots: slots(25, { ...on, temp: 33 }) });
  assert.match(body('warning'), /has cooled is not known here\. An alarm for this battery stands again, at info since 13:20\.$/);
  assert.match(body('info'), /does not say the battery cooled\. An alarm for this battery stands again, at info since 13:20\.$/);
  const own = (): CoreSpec => ({ online: true, packTemps: [37], telemetryAt: clock + MIN, contentAt: clock + MIN });
  for (let i = 0; i < 4; i++) next(33, { core: own() });
  assert.match(body('info'), /last counted reading for slot 2, 91°F \(33 °C\) at 13:24, was not above that, .* This notice does not say the battery cooled\.$/);
  next(33);
  assert.match(body('info'), /This notice does not say the battery cooled\. An alarm for this battery stands again, at info since 13:25\.$/);
});

/* ══ held, never cleared or raised from a frozen value ═══════════════════════════════════════════════ */

const HELD = (cause: string) => `No reading has been counted since then: ${cause}. The alarm is held, not cleared.`;

test('★★★ panel offline: the level is held, a cold value in the frozen projection does not clear it, and a hot one raises nothing', () => {
  raised(38);
  next(38);
  const offline = only(next(25, { panel: { online: false } }));
  assert.equal(offline.severity, 'warning', 'held at warning: the frozen 25 °C did not clear it');
  assert.ok(offline.detail.includes(HELD('EcoFlow lists Smart Home Panel 2 offline')), offline.detail);
  assert.ok(offline.detail.startsWith("Smart Home Panel 2's last counted reading for slot 2 (Core 2), at 13:03, was 100°F (38 °C)"), 'still the last COUNTED reading');
  assert.equal(offline.spokenDetail, 'The panel read 100°F for Core 2, not the hottest cell. Held: no reading counted since.');
  assert.ok(offline.facts!.some((f) => f.label === 'Held' && f.value === 'EcoFlow lists Smart Home Panel 2 offline'));
  assert.deepEqual(S.panelSlotTempRecords().map((r) => r.kind), ['up'], 'no transition but the raise to warning');
  const back = only(next(38));
  assert.ok(!back.detail.includes('No reading has been counted'), 'a counted reading again: no hold clause');
  assert.deepEqual(next(25), [], 'a counted reading under the line ends it');

  S._resetPanelSlotTempForTest();
  next(25);
  assert.deepEqual(next(50, { panel: { online: false } }), [], 'no episode: a hot value on an offline panel raises nothing');
  assert.deepEqual(next(50, { panel: { online: false } }), []);
});

test('panel stale (no quota for over 5 minutes): held, with the age stated as "at least"', () => {
  raised(38);
  const bodyAt = clock;
  clock += 6 * MIN + 30_000;
  const a = only(slotAlerts(world(25, { panel: { bodyAt, quotaAt: bodyAt } })));
  assert.equal(a.severity, 'info');
  assert.ok(a.detail.includes(HELD('no polled report from Smart Home Panel 2 has been read for 6 min')), a.detail);
});

test('★★★ a replayed cloud shadow (the latch set): held, and the replayed cold body never clears', () => {
  raised(38);
  const since = clock + MIN;
  for (let i = 0; i < 4; i++) {
    const a = only(next(25, { panel: { staleSince: since } }));
    assert.equal(a.severity, 'info');
    assert.ok(a.detail.includes(HELD("the add-on takes Smart Home Panel 2's reports as a replay of an earlier report; their circuit, grid and pool readings first stopped moving at or before 13:03")), a.detail);
  }
  assert.deepEqual(next(25), [], 'the latch released and a new body: counted, ended');
});

test('a panel whose reports carry no circuit readings cannot show a new body: held', () => {
  raised(38);
  const a = only(next(25, { panel: { circuits: false } }));
  assert.ok(a.detail.includes(HELD("Smart Home Panel 2's latest report carries no circuit readings, so it is not taken as a new report")), a.detail);
});

test('the slot with no hardware link, or no temperature: held, not cleared', () => {
  raised(38);
  let a = only(next(25, { slot2: { hw: false } }));
  assert.ok(a.detail.includes(HELD('Smart Home Panel 2 shows slot 2 with no hardware link')), a.detail);
  a = only(next(null));
  assert.ok(a.detail.includes(HELD("Smart Home Panel 2's report at 13:04 gives no temperature for slot 2")), a.detail);
  a = only(again(null, clock));
  assert.ok(a.detail.includes('gives no temperature for slot 2'), 'the same body: still held');
  assert.deepEqual(next(25), []);
});

test('★★★ glitch floor and ceiling: 1 °C or less and 90 °C or more (rounded) are not readings', () => {
  raised(38);
  for (const raw of [0, 0.4, 1, 1.4]) {
    const a = only(next(raw));
    assert.equal(a.severity, 'info', `${raw} °C did not clear it`);
    assert.ok(a.detail.includes(`gives slot 2 as ${Math.round(raw)} °C, which this alarm does not count (it counts 2–89 °C)`), a.detail);
  }
  for (const raw of [89.5, 90, 120]) {
    const a = only(next(raw));
    assert.equal(a.severity, 'info', `${raw} °C did not raise it`);
    assert.ok(a.detail.includes(`as ${Math.round(raw)} °C, which this alarm does not count`), a.detail);
  }
  assert.deepEqual(next(1.5), [], '1.5 °C rounds to 2: a reading, under the line: ended');

  S._resetPanelSlotTempForTest();
  next(25);
  assert.deepEqual([next(95), next(95), next(0)].flat(), [], 'no episode: glitches raise nothing');
  next(89.4);
  assert.equal(only(next(89.4)).severity, 'critical', '89 °C is a reading: two in a row raise critical');
});

/* ══ the slot table ═══════════════════════════════════════════════════════════════════════════════ */

const GONE = 'list the slot as not connected or with another battery in it';
const ENDS = (n: number) => `; this alarm ends after 2 reports in a row that ${GONE} (${n} so far)`;
const UNCLEAR = "Smart Home Panel 2's latest report is missing slot data, so whether Core 2 is still in one of its slots cannot be told";

test('★★★ a report that leaves open where the battery is neither ends nor raises anything; two in a row that list its slot as not connected or with another battery in it end it', () => {
  raised(38);
  next(38);
  const S1: SlotSpec = { slot: 1, sn: C1, temp: 25 };
  // Each of these lists the battery in no connected slot (a body is read key by key), and in each a slot may still hold it.
  const unclear: Array<[string, SlotSpec[]]> = [
    ['no slot data at all', []],
    ['its slot is absent', [S1]],
    ['its slot is connected with no serial', [S1, { slot: 2, sn: null }]],
    ['its slot has neither a serial nor a connection state', [S1, { slot: 2, sn: null, connected: null }]],
    ['its slot has its serial and no connection state', [S1, { slot: 2, sn: C2, connected: null }]],
    ['its slot is disconnected, and a connected slot has no serial', [S1, { slot: 2, sn: null, connected: false }, { slot: 3, sn: null }]],
    ['its slot is disconnected, and its serial is in a slot with no connection state', [S1, { slot: 2, sn: null, connected: false }, { slot: 3, sn: C2, connected: null }]],
  ];
  for (const [what, slots] of unclear) for (let i = 0; i < 2; i++) {
    const a = only(next(null, { slots }));
    assert.equal(a.severity, 'warning', `${what}: held`);
    assert.ok(a.detail.includes(HELD(UNCLEAR)), `${what}: ${a.detail}`);
  }
  const table = [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }];
  let a = only(next(null, { slots: table }));
  assert.ok(a.detail.includes(HELD(`Smart Home Panel 2's latest report lists slot 2 as not connected${ENDS(1)}`)), a.detail);
  a = only(again(null, clock, { slots: table }));
  assert.ok(a.detail.includes('(1 so far)'), 'the same report is not a second one');
  assert.deepEqual(next(null, { slots: table }), [], 'the second: ended');
  const r = S.panelSlotTempRecords().at(-1)!;
  assert.deepEqual([r.kind, r.id], ['unlisted', `temp-slot-${C2}-warning`]);
  const n = S.panelSlotTempNotice(r.id, clock)!;
  assert.equal(n.prefix, 'Ended');
  assert.equal(n.title, 'Battery temperature no longer read (panel slot reading)');
  assert.equal(n.body, "At 13:19 Smart Home Panel 2's last 2 counted reports listed slot 2 as not connected or with another battery in it, and no panel whose reading was current listed Core 2 in a connected slot, so this alarm on the panel's slot reading ended. "
    + 'Its last counted reading, at 13:03, was 100°F (38 °C); whether Core 2 has cooled is not known here.');

  // Another battery in its slot is the other such report.
  S._resetPanelSlotTempForTest();
  raised(38);
  const swapped: SlotSpec[] = [S1, { slot: 2, sn: C3, temp: 25 }];
  a = only(next(null, { slots: swapped }));
  assert.ok(a.detail.includes(HELD(`Smart Home Panel 2's latest report lists another battery in slot 2${ENDS(1)}`)), a.detail);
  assert.deepEqual(next(null, { slots: swapped }), []);
});

test('★★★ a report that lists its slot as not connected counts for nothing while its panel is offline, stale or replayed, or while it is the first after a start, a repeat or not measurable', () => {
  const gone: SlotSpec[] = [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }];
  raised(38);
  const pass = (o: Partial<PanelSpec>): Alert[] => { clock += MIN; return slotAlerts(world(null, { slots: gone, panel: { seq, ...o } })); };
  const held = (what: string, cause: string, o: () => Partial<PanelSpec>) => {
    for (let i = 0; i < 3; i++) {
      const a = only(pass(o()));
      assert.ok(a.detail.includes(cause) && a.detail.includes('The alarm is held, not cleared.'), `${what}: ${a.detail}`);
      assert.ok(!a.detail.includes('so far)'), `${what}: ${a.detail}`);
    }
  };
  held('offline', 'EcoFlow lists Smart Home Panel 2 offline', () => ({ seq: ++seq, online: false }));
  const seen = seq;
  held('stale', 'has been read for 7 min', () => ({ seq: ++seq, quotaAt: clock - 6 * MIN }));
  held('replayed', 'as a replay of an earlier report', () => ({ seq: ++seq, staleSince: T0 }));
  held('no circuit readings', 'carries no circuit readings', () => ({ seq: ++seq, circuits: false }));
  held('a repeat', 'is not taken as a new report', () => ({ seq: seen }));
  assert.ok(only(pass({ seq: ++seq })).detail.includes('(1 so far)'), 'a new one from a current panel: the first that counts');
  const file = join(ROOT, 'gone-restart.json');
  S.persistPanelSlotTemp(file, clock);
  assert.deepEqual(pass({ seq: ++seq }), [], 'control: the second');

  // After a start the first one is not counted; the run goes on from the count on file.
  S.restorePanelSlotTemp(file, clock, () => {});
  assert.equal(S.panelSlotTempEpisodes()[0].unlisted, 1);
  held('the first after a start', 'has been counted since the add-on started', () => ({ seq }));
  assert.equal(S.panelSlotTempEpisodes()[0].unlisted, 1);
  assert.deepEqual(pass({ seq: ++seq }), []);
});

test('★★★ a slot listed as not connected that still names the battery, with its hardware link and a temperature at or above the info line, keeps the alarm; without any one of these it counts toward the end', () => {
  const slot = (o: Partial<SlotSpec>): SlotSpec[] => [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C2, temp: 45, connected: false, ...o }];
  next(48); next(48);
  assert.equal(only(next(48)).severity, 'critical');
  // Under the critical alarm's own line: held, never lowered.
  for (const temp of [46, 32, 31.5]) for (let i = 0; i < 3; i++) {
    const a = only(next(null, { slots: slot({ temp }) }));
    const c = Math.round(temp);
    assert.equal(a.severity, 'critical', `${temp} °C`);
    assert.ok(a.detail.includes('at 13:03, was 118°F (48 °C)'), a.detail);
    assert.ok(a.detail.includes(HELD(`Smart Home Panel 2's latest report lists slot 2 as not connected, and still gives a temperature for Core 2 there at or above the 90°F info line: ${S.panelSlotTempF(c)}°F (${c} °C)`)), a.detail);
  }
  for (const [what, o] of [['cooled', { temp: 31 }], ['no temperature', { temp: null }], ['no hardware link', { hw: false }], ['no serial', { sn: null }], ['another serial', { sn: C3 }]] as Array<[string, Partial<SlotSpec>]>) {
    assert.ok(only(next(null, { slots: slot(o) })).detail.includes(HELD(`Smart Home Panel 2's latest report lists slot 2 as not connected${ENDS(1)}`)), what);
    assert.ok(only(next(null, { slots: slot({}) })).detail.includes('113°F (45 °C)'), 'at the line again: the run is broken');
  }
  assert.ok(only(next(null, { slots: slot({ temp: 31 }) })).detail.includes('(1 so far)'));
  assert.deepEqual(next(null, { slots: slot({ temp: 31 }) }), [], 'two in a row: ended');
  assert.equal(S.panelSlotTempRecords().at(-1)!.kind, 'unlisted');
});

test('★★★ a battery that goes on heating in a slot listed as not connected: its readings at or above the standing line are counted and raise the level, by the rules of any other; none is raised where none stood', () => {
  const slot = (temp: number, o: Partial<SlotSpec> = {}): SlotSpec[] => [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C2, temp, connected: false, ...o }];
  const gone = (temp: number): Alert => only(next(null, { slots: slot(temp) }));
  raised(33);
  assert.equal(gone(38).severity, 'info', 'one reading at the warning line');
  const same = only(again(null, clock, { slots: slot(38) }));
  assert.deepEqual([same.severity, same.detail.includes('No reading has been counted')], ['info', false], 'the same report again is no second reading, and no hold');
  const warn = gone(38);
  assert.equal(warn.severity, 'warning');
  assert.ok(warn.detail.startsWith("Smart Home Panel 2's last counted reading for slot 2 (Core 2), at 13:04, was 100°F (38 °C), at or above the 99°F warning line."), warn.detail);
  assert.ok(gone(37).detail.includes('at 13:05, was 99°F (37 °C)'), 'exactly at the standing line: counted');
  const under = gone(35);
  assert.deepEqual([under.severity, under.detail.includes('at 13:05, was 99°F (37 °C)')], ['warning', true], 'under it: held, not lowered');
  gone(60);
  const crit = gone(60);
  assert.equal(crit.severity, 'critical');
  assert.ok(crit.spokenDetail!.includes('140°F') && crit.detail.includes('was 140°F (60 °C), at or above the 117°F critical line'), crit.detail);
  const glitch = gone(90);
  assert.equal(glitch.severity, 'critical');
  assert.ok(glitch.detail.includes('gives slot 2 as 90 °C, which this alarm does not count'), glitch.detail);
  assert.deepEqual([S.panelSlotTempEpisodes()[0].last.c, S.panelSlotTempEpisodes()[0].peak.c], [60, 60]);
  // Not current, or an earlier report again: not counted there either.
  S._resetPanelSlotTempForTest();
  raised(33);
  for (let i = 0; i < 3; i++) assert.equal(only(next(null, { slots: slot(60), panel: { online: false } })).severity, 'info');
  clock += MIN;
  assert.ok(only(slotAlerts(world(null, { slots: slot(60), panel: { seq: seq - 1 } }))).detail.includes('is not taken as a new report'));

  S._resetPanelSlotTempForTest();
  for (let i = 0; i < 4; i++) assert.deepEqual(next(null, { slots: slot(60) }), [], 'no alarm stood: a slot that is not connected raises none');
});

test('a report that lists the battery again breaks the run of reports that do not', () => {
  raised(38);
  const table = [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }];
  assert.ok(only(next(null, { slots: table })).detail.includes('(1 so far)'));
  assert.ok(only(next(38, { slot2: { hw: false } })).detail.includes('shows slot 2 with no hardware link'), 'listed again, though no reading is counted');
  assert.ok(only(next(null, { slots: table })).detail.includes('(1 so far)'), 'the run starts again');
});

/* ══ two panels ═══════════════════════════════════════════════════════════════════════════════════ */

test('★★★ two panels: a battery on the second panel carries its serial in the id and its name in the text; each battery alarms on its own', () => {
  const two = (t1: number, t3: number) => byKey(
    panel({ now: clock, seq, slots: [{ slot: 1, sn: C1, temp: t1 }] }),
    panel({ sn: P2, now: clock, seq, slots: [{ slot: 1, sn: C3, temp: t3 }] }),
    core({ sn: C1, name: 'Core 1' }), core({ sn: C3, name: 'Core 3' }),
  );
  const step = (t1: number, t3: number) => { clock += MIN; seq += 1; return slotAlerts(two(t1, t3)); };
  step(38, 38);
  const as = step(38, 25);
  assert.deepEqual(ids(as), [`temp-slot-${C1}-info`]);
  const both = step(38, 38);
  assert.deepEqual(ids(both), [`temp-slot-${C1}-warning`, `temp-slot-${C3}-info-${P2}`]);
  const c3 = both.find((a) => a.sourceSn === C3)!;
  assert.ok(c3.detail.startsWith("Garage Panel's last counted reading for slot 1 (Core 3)"), c3.detail);
  assert.equal(c3.coreNum, 3);
});

test('a battery listed by two panels is read at the panel whose reading is current, never the stale listing', () => {
  const dual = (fresh: number, frozen: number) => byKey(
    panel({ now: clock, seq, online: false, slots: [{ slot: 2, sn: C2, temp: frozen }] }),
    panel({ sn: P2, now: clock, seq, slots: [{ slot: 3, sn: C2, temp: fresh }] }),
    core(),
  );
  const step = (fresh: number, frozen: number) => { clock += MIN; seq += 1; return slotAlerts(dual(fresh, frozen)); };
  step(38, 25);
  const a = only(step(38, 25));
  assert.equal(a.id, `temp-slot-${C2}-info-${P2}`, 'raised on the current panel, its serial in the id');
  assert.ok(a.detail.startsWith("Garage Panel's last counted reading for slot 3 (Core 2)"), a.detail);

  // Each panel's report is remembered apart: the first panel back on the report counted before the other took over.
  S._resetPanelSlotTempForTest();
  const one = (at: number, first: number, second: number, houseOnline: boolean) => { clock += MIN; return slotAlerts(byKey(
    panel({ now: clock, seq: first, online: houseOnline, slots: [{ slot: 2, sn: C2, temp: at }] }),
    panel({ sn: P2, now: clock, seq: second, online: !houseOnline, slots: [{ slot: 3, sn: C2, temp: 33 }] }), core())); };
  one(38, 1, 1, true);
  one(38, 2, 1, true);
  one(38, 2, 2, false);
  assert.equal(only(one(38, 2, 2, true)).severity, 'info', 'not a second reading at the warning line');
  assert.equal(S.panelSlotTempEpisodes()[0].last.panelSn, P2);
});

test('★★★ a listing another panel left behind when it went offline is neither said to be where the battery is now nor a bar to the end its own panel shows', () => {
  // Core 2 is on the Garage Panel. The house panel, offline, last reported it in its slot 2.
  const step = (garage: SlotSpec, house: Partial<PanelSpec> = { online: false }) => { clock += MIN; seq += 1; return slotAlerts(byKey(
    panel({ now: clock, seq, slots: [{ slot: 2, sn: C2, temp: 60 }], ...house }),
    panel({ sn: P2, now: clock, seq, slots: [garage] }), core())); };
  const here: SlotSpec = { slot: 3, sn: C2, temp: 38 };
  const gone: SlotSpec = { slot: 3, sn: null, connected: false };
  step(here);
  assert.equal(only(step(here)).id, `temp-slot-${C2}-info-${P2}`);
  assert.ok(only(step(gone)).detail.includes(HELD(`Garage Panel's latest report lists slot 3 as not connected${ENDS(1)}`)));
  assert.deepEqual(step(gone), [], 'the second report from its own panel ends it');
  assert.equal(S.panelSlotTempRecords().at(-1)!.kind, 'unlisted');

  // The other panel's reading current: the battery is where it lists it, and the run is broken.
  S._resetPanelSlotTempForTest();
  step(here);
  step(here);
  step(gone);
  const moved = only(step(gone, { slots: [{ slot: 2, sn: C2, temp: 60, hw: false }] }));
  assert.ok(moved.detail.includes(HELD("Smart Home Panel 2's latest report lists Core 2 in slot 2, and Smart Home Panel 2 shows slot 2 with no hardware link")), moved.detail);
  assert.ok(only(step(gone)).detail.includes('(1 so far)'));
});

test('a battery moved to another slot of the same panel: the report that lists it there is named, not where it is now', () => {
  raised(38);
  const slots: SlotSpec[] = [{ slot: 1, sn: C1, temp: 25 }, { slot: 3, sn: C2, temp: 38 }];
  const a = only(next(null, { slots, panel: { online: false } }));
  assert.ok(a.detail.includes(HELD("Smart Home Panel 2's latest report lists Core 2 in slot 3, and EcoFlow lists Smart Home Panel 2 offline")), a.detail);
});

/* ══ the battery's own telemetry ═══════════════════════════════════════════════════════════════════ */

/** The clause while the battery's own cells are current: `f` °F and `c` °C, the hottest of them. */
const OWN_ENDS = (n: number, f: number, c: number, cooler = false) => `, its hottest temperature ${f}°F (${c} °C); this alarm ends on it when 3 new reports of its cells have been counted from each pack that gives a temperature (fewest from one pack so far: ${n}) and no counted panel reading of the last 10 min is above its hottest temperature${cooler ? ' (one is: a pack may be missing from that telemetry)' : ''}.`;
const OWN_AT = (n: number, at: string) => `Core 2's own telemetry last carried new cell readings at ${at}${OWN_ENDS(n, 108, 42)}`;

test('★★★ a Core listed online on a projection kept from before its outage, or on a replayed body, is covered; three new reports of its own end the alarm', () => {
  const at = (telemetryAt: number, contentAt: number | null, packTemps = [41, 42]): CoreSpec => ({ online: true, packTemps, telemetryAt, contentAt });
  const kept = T0 - 30 * MIN;
  next(38, { core: at(kept, kept) });
  let a = only(next(38, { core: at(kept, kept) }));
  assert.ok(a.detail.endsWith('Core 2 is listed online, but the add-on does not take its own cell temperatures as current: its telemetry last arrived at 12:30, and its cell readings have not been seen to change since the add-on started.'), a.detail);
  // A REST 200 a minute repeating the cached body: it arrives, and changes nothing.
  for (let i = 0; i < 4; i++) a = only(next(38, { core: at(clock + MIN, kept) }));
  assert.equal(a.severity, 'warning');
  assert.ok(a.detail.endsWith('its telemetry last arrived at 13:06, and its cell readings have not been seen to change since the add-on started.'), a.detail);
  // One change, then repeated: it may be a cached body this process had not seen. The alarm stands beside the Core's own.
  const once = clock + MIN;
  assert.ok(only(next(38, { core: at(once, once) })).detail.endsWith(OWN_AT(1, '13:07')));
  for (let i = 0; i < 10; i++) assert.ok(only(next(38, { core: at(clock + MIN, once) })).detail.endsWith(OWN_AT(1, '13:07')));
  assert.match(only(next(38, { core: at(clock + MIN, once) })).detail, /not take its own cell temperatures as current: its telemetry last arrived at 13:18, and last carried new cell readings at 13:07\.$/, 'eleven minutes without a new one: not current');
  // It returns: the count starts again.
  assert.ok(only(next(38, { core: at(clock + MIN, clock + MIN) })).detail.endsWith(OWN_AT(1, '13:19')));
  // Listed offline and online again on the same telemetry: nothing new in it, so the count is at none.
  const stood = clock;
  next(38, { core: { online: false, packTemps: [41, 42], telemetryAt: stood, contentAt: stood } });
  assert.ok(only(next(38, { core: at(stood, stood) })).detail.endsWith(OWN_AT(0, '13:19')));
  assert.ok(only(next(38, { core: at(clock + MIN, clock + MIN) })).detail.endsWith(OWN_AT(1, '13:22')));
  assert.ok(only(next(38, { core: at(clock + MIN, clock + MIN) })).detail.endsWith(OWN_AT(2, '13:23')));
  assert.deepEqual(S.panelSlotTempRecords().map((r) => r.kind), ['up'], 'nothing ended so far');
  assert.deepEqual(next(38, { core: at(clock + MIN, clock + MIN) }), [], 'the third new report: ended');
  const r = S.panelSlotTempRecords().at(-1)!;
  assert.equal(r.kind, 'own-cells');
  const n = S.panelSlotTempNotice(r.id, clock)!;
  assert.equal(n.prefix, 'Ended');
  assert.equal(n.title, "Battery temperature read from Core 2's own cells again");
  assert.equal(n.body, "At 13:24 Core 2 was reporting its own cell temperatures again (its own telemetry last carried new cell readings at 13:24, its hottest temperature 108°F (42 °C)), and Smart Home Panel 2's last counted reading for slot 2, 100°F (38 °C) at 13:24, was not above that, so this alarm on the panel's slot reading ended, and the add-on went back to judging Core 2's temperature from its own cells. This notice does not say the battery cooled.");
  assert.ok(!/cooled (?:to|down|off)|back under|below the line/.test(n.body), n.body);
});

test("★★★ what tells a new report of a Core's cells: each cell temperature and voltage of a pack; not its inverter's figures, nor a pack's charge, flow or pack temperature", () => {
  const read = (p: any) => p.packs[0];
  const cells: Array<(p: any) => void> = [
    (p) => { read(p).maxCellTemp += 1; }, (p) => { read(p).minCellTemp += 1; }, (p) => { read(p).cellTemps[0] += 1; },
    (p) => { read(p).minCellVoltageMv += 1; }, (p) => { read(p).maxCellVoltageMv += 1; }, (p) => { read(p).cellVoltagesMv[1] += 1; },
    (p) => { p.packs.push({ ...read(p), num: 2 }); },
  ];
  const others: Array<(p: any) => void> = [
    (p) => { p.acInWatts += 1; }, (p) => { p.acOutWatts += 1; }, (p) => { p.pvTotalWatts += 1; }, (p) => { p.soc += 1; }, (p) => { p.batVol += 1; }, (p) => { p.batAmp += 1; },
    (p) => { read(p).soc += 1; }, (p) => { read(p).inputWatts += 1; }, (p) => { read(p).outputWatts += 1; }, (p) => { read(p).temp += 1; }, (p) => { read(p).remainTimeMin = 5; },
  ];
  const report = (change: (p: any) => void): string | null => {
    const p = structuredClone(core({ packTemps: [30], telemetryAt: T0 }).projection) as any;
    change(p);
    return S.coreReport(p);
  };
  const was = report(() => {});
  for (const change of cells) assert.notEqual(report(change), was, String(change));
  for (const change of others) assert.equal(report(change), was, String(change));
  // A pack with no highest cell temperature is read by its pack temperature, as the Core's own cell alarm reads it.
  const one = (temp: number) => report((p) => { read(p).maxCellTemp = null; read(p).temp = temp; });
  assert.notEqual(one(30), one(31));
  // Its charge and pack temperature alone, before any cell of it has been read: no report of its cells.
  const noCells = { maxCellTemp: null, minCellTemp: null, cellTemps: [], minCellVoltageMv: null, maxCellVoltageMv: null, cellVoltagesMv: [] };
  assert.equal(report((p) => { Object.assign(read(p), noCells); }), null);
  assert.equal(report((p) => { p.packs = []; }), null);
  assert.equal(report((p) => { p.packs.push({ ...read(p), ...noCells, num: 2 }); }), was, 'nor does it change the report of another pack');
  for (const part of [{ maxCellTemp: 30 }, { minCellTemp: 30 }, { cellTemps: [30] }, { minCellVoltageMv: 3300 }, { maxCellVoltageMv: 3300 }, { cellVoltagesMv: [3300] }]) {
    assert.notEqual(report((p) => { Object.assign(read(p), noCells, part); }), null, JSON.stringify(part));
  }
});

test('★★★ the alarm ends on the battery\'s own cells only when each pack that gives a temperature has sent three new reports, however many the others send; every pack\'s count starts again when its cells, or all its telemetry, have been silent for over ten minutes, or it was listed offline', () => {
  let k = 0;
  const moved = [0, 0, 0];
  /** A minute on, the Core's telemetry arriving; the packs named in `move` read otherwise than on any report before. */
  let arrived = 0;
  const pass = (move: number[], online = true, sends = true): Alert[] => {
    clock += MIN;
    if (sends) arrived = clock;
    seq += 1;
    k += 1;
    for (const n of move) moved[n - 1] = k;
    const d = world(50, { core: { online, packTemps: [53, 55, null], telemetryAt: arrived, contentAt: 1 } });
    (d[C2].projection as any).packs.forEach((p: any, i: number) => { p.cellVoltagesMv = [3300, moved[i]]; });
    return slotAlerts(d);
  };
  const stands = (fewest: number, ...move: number[]): void => {
    const a = only(pass(move));
    assert.equal(a.severity, 'critical');
    assert.ok(a.detail.endsWith(OWN_ENDS(fewest, 131, 55)), a.detail);
  };
  for (let i = 0; i < 12; i++) pass([]);
  assert.equal(only(pass([])).severity, 'critical', 'the cells never seen to change');
  for (let i = 0; i < 6; i++) stands(0, 1);
  stands(1, 1, 2);
  stands(2, 2);
  // Silent for over ten minutes, its telemetry arriving: pack 2's two reports are of before that.
  for (let i = 0; i < 11; i++) pass([]);
  assert.match(only(pass([])).detail, /does not take its own cell temperatures as current/);
  for (let i = 0; i < 6; i++) stands(0, 1);
  stands(1, 2);
  stands(2, 1, 2);
  // Listed offline for one evaluation: the same.
  assert.equal(only(pass([1, 2], false)).severity, 'critical');
  for (let i = 0; i < 6; i++) stands(0, 1);
  stands(1, 2);
  stands(2, 2);
  // Listed online, and nothing of it arriving for over ten minutes: the same.
  for (let i = 0; i < 11; i++) assert.equal(only(pass([], true, false)).severity, 'critical');
  for (let i = 0; i < 6; i++) stands(0, 1);
  stands(1, 2);
  stands(2, 2);
  assert.deepEqual(pass([2]), [], "pack 2's third: ended, with nothing from pack 3, which has no cell temperature");
  assert.equal(S.panelSlotTempRecords().at(-1)!.kind, 'own-cells');
});

test('★★★ a Core that reports, listed offline for one evaluation while its slot is hot: an alarm is raised, and the reports it sent before that do not end it', () => {
  const at = (online: boolean): CoreSpec => ({ online, packTemps: [53, 54], telemetryAt: clock + MIN, contentAt: clock + MIN });
  for (let i = 0; i < 6; i++) assert.deepEqual(next(50, { core: at(true) }), [], 'reporting: not covered');
  assert.equal(only(next(50, { core: at(false) })).severity, 'info');
  for (const n of [1, 2]) assert.ok(only(next(50, { core: at(true) })).detail.includes(`(fewest from one pack so far: ${n})`));
  assert.deepEqual(next(50, { core: at(true) }), [], 'the third report since');
});

test('★★★ own cells that are all cooler than the panel\'s reading do not end the alarm, however many reports they send: the heat is in a pack they do not show; it ends once the hot pack has reported, or on the panel\'s reading', () => {
  const own = (...packTemps: number[]): CoreSpec => ({ online: true, packTemps, telemetryAt: clock + MIN, contentAt: clock + MIN });
  raised(50);
  assert.equal(only(next(50)).severity, 'critical');
  for (let i = 0; i < 20; i++) {
    const a = only(next(50, { core: own(30, 31) }));
    assert.equal(a.severity, 'critical', `minute ${i + 1}`);
    if (i > 0) assert.ok(a.detail.endsWith(OWN_ENDS(i, 88, 31, true)), a.detail);
  }
  // The hot pack is in its telemetry: its own three reports are waited for.
  for (let i = 0; i < 3; i++) assert.ok(only(next(50, { core: own(30, 31, 52) })).detail.endsWith(OWN_ENDS(i, 126, 52)));
  assert.deepEqual(next(50, { core: own(30, 31, 52) }), []);
  assert.equal(S.panelSlotTempRecords().at(-1)!.kind, 'own-cells');

  // At the panel's reading, not under it: the hottest cell is shown.
  S._resetPanelSlotTempForTest();
  raised(50);
  for (let i = 0; i < 3; i++) assert.equal(next(50, { core: own(50) }).length, 1);
  assert.deepEqual(next(50, { core: own(50) }), []);
  S._resetPanelSlotTempForTest();
  raised(50);
  for (let i = 0; i < 12; i++) assert.equal(next(50, { core: own(49) }).length, 1);
  // The slot cools: the panel's reading lowers the alarm, and ends it, under the info line, whatever the own cells read.
  assert.equal(only(next(40, { core: own(30) })).severity, 'warning');
  assert.deepEqual(next(31, { core: own(34) }), []);
  assert.equal(S.panelSlotTempRecords().at(-1)!.kind, 'cleared');
});

test('★★★ one reading not above the own cells does not end the alarm: it ends ten minutes after the last one above them, and the notice gives the last reading, not one before it', () => {
  const own = (...packTemps: number[]): CoreSpec => ({ online: true, packTemps, telemetryAt: clock + MIN, contentAt: clock + MIN });
  raised(39);
  next(39);
  for (let i = 0; i < 30; i++) assert.equal(only(next(i % 9 === 8 ? 38 : 39, { core: own(38, 30) })).severity, 'warning', `minute ${i}`);
  const above = clock;
  for (let i = 1; i <= 10; i++) assert.equal(only(next(38, { core: own(38, 30) })).severity, 'warning');
  assert.equal(clock - above, 10 * MIN, 'control: exactly ten minutes');
  assert.equal(S.panelSlotTempEpisodes()[0].counted.length, 11, 'the readings of ten minutes are kept, and no more');
  assert.deepEqual(next(37, { core: own(38, 30) }), []);
  const hm = new Date(clock - 7 * 3600_000).toISOString().slice(11, 16);
  assert.ok(S.panelSlotTempNotice(`temp-slot-${C2}-warning`, clock)!.body.includes(`its hottest temperature 100°F (38 °C)), and Smart Home Panel 2's last counted reading for slot 2, 99°F (37 °C) at ${hm}, was not above that, so`));
});

test('★★★ the panel\'s readings above the own cells keep the alarm through a glitch value, a slot table missing or listing another battery for one report, a restart, and the host clock set back', () => {
  const own = (hot = 35): CoreSpec => ({ online: true, packTemps: [hot], telemetryAt: clock + MIN, contentAt: clock + MIN });
  const standing = (): void => { S._resetPanelSlotTempForTest(); raised(50); for (let i = 0; i < 5; i++) next(50, { core: own() }); };
  standing();
  assert.equal(only(next(0, { core: own() })).severity, 'critical', 'a glitch value: not compared');
  assert.equal(only(next(50, { slots: [], core: own() })).severity, 'critical', 'no slot table');
  next(50, { core: own() });
  assert.equal(only(next(50, { slot2: { sn: null, connected: false }, core: own() })).severity, 'critical', 'one report of another state of the slot');
  // The reading itself is compared, not the line of its level.
  standing();
  const off = { online: false };
  for (let i = 0; i < 5; i++) assert.equal(only(next(50, { panel: off, core: own(48) })).severity, 'critical');
  // Restored from the file.
  standing();
  const file = join(ROOT, 'window.json');
  S.persistPanelSlotTemp(file, clock);
  S.restorePanelSlotTemp(file, clock, () => {});
  for (let i = 0; i < 6; i++) { clock += 20_000; assert.equal(slotAlerts(world(50, { panel: off, core: { ...own(), contentAt: clock, telemetryAt: clock } })).length, 1, `pass ${i} after the start`); }
  // The clock set back 30 minutes, and a report of the Core before the evaluation.
  standing();
  clock -= 30 * MIN;
  assert.equal(only(next(50, { panel: off, core: own() })).severity, 'critical');
  for (let i = 0; i < 5; i++) assert.equal(next(50, { core: own() }).length, 1);
  // The same with one reading not above the own cells after the step: those from before it are not let go.
  standing();
  clock -= 30 * MIN;
  const stepped = clock + MIN;
  for (let i = 0; i <= 10; i++) assert.equal(next(34, { core: own() }).length, 1, `minute ${i}`);
  assert.equal(clock - stepped, 10 * MIN, 'control: exactly ten minutes since the first evaluation after the step');
  assert.deepEqual(next(34, { core: own() }), []);
  assert.deepEqual(S.panelSlotTempRecords().at(-1)!.kind, 'own-cells');
  // Nor are they kept until the clock has passed them, with the panel not read.
  standing();
  clock -= 24 * 60 * MIN;
  for (let i = 0; i <= 10; i++) assert.equal(next(50, { panel: off, core: own() }).length, 1, `minute ${i}`);
  assert.deepEqual(next(50, { panel: off, core: own() }), []);
});

test('★★★ a pack that has sent nothing new for over ten minutes is not one that reports, however many reports it sent before: its count starts again while the others send', () => {
  let k = 0;
  const moved = [0, 0];
  const pass = (temp: number, ...move: number[]): Alert[] => {
    clock += MIN;
    seq += 1;
    k += 1;
    for (const n of move) moved[n - 1] = k;
    const d = world(temp, { core: { online: true, packTemps: [30, 49], telemetryAt: clock, contentAt: 1 } });
    (d[C2].projection as any).packs.forEach((p: any, i: number) => { p.cellVoltagesMv = [3300, moved[i]]; });
    return slotAlerts(d);
  };
  raised(50);
  for (let i = 0; i < 6; i++) assert.equal(pass(50, 1, 2).length, 1);
  for (let i = 0; i < 10; i++) pass(50, 1);
  assert.ok(only(pass(50, 1)).detail.includes('(fewest from one pack so far: 0)'), 'its last one is over ten minutes old');
  for (let i = 0; i < 30; i++) assert.equal(only(pass(49, 1)).severity, 'critical', 'no reading above the 49 °C it last sent');
  for (const n of [1, 2]) assert.ok(only(pass(49, 1, 2)).detail.includes(`(fewest from one pack so far: ${n})`));
  assert.deepEqual(pass(49, 1, 2), []);
  // All its telemetry silent for four minutes, its cells' last report not yet ten minutes old: every count starts again.
  S._resetPanelSlotTempForTest();
  raised(50);
  for (let i = 0; i < 6; i++) pass(50, 1, 2);
  for (let i = 0; i < 4; i++) next(50, { core: { online: true, packTemps: [30, 49], telemetryAt: clock - i * MIN, contentAt: 1 } });
  assert.match(only(next(50, { core: { online: true, packTemps: [30, 49], telemetryAt: clock - 4 * MIN, contentAt: 1 } })).detail, /does not take its own cell temperatures as current/);
  assert.ok(only(pass(50, 1, 2)).detail.includes('(fewest from one pack so far: 1)'));
});

test('★★ a pack that gives no highest cell temperature is judged by its pack temperature, in the end and in the text', () => {
  raised(50);
  const pass = (): Alert[] => {
    clock += MIN;
    seq += 1;
    const d = world(50, { core: { online: true, packTemps: [53, 30], telemetryAt: clock, contentAt: clock } });
    (d[C2].projection as any).packs[0].maxCellTemp = null;
    return slotAlerts(d);
  };
  assert.equal(pass().length, 1);
  for (const n of [1, 2]) assert.ok(only(pass()).detail.endsWith(OWN_ENDS(n, 127, 53)));
  assert.deepEqual(pass(), []);
});

test('★★★ with the panel not read, its last counted reading above the own cells keeps the alarm for ten minutes; a report that brings a hotter one as they are judged keeps it too', () => {
  const own = (hot = 30): CoreSpec => ({ online: true, packTemps: [hot], telemetryAt: clock + MIN, contentAt: clock + MIN });
  const off = { panel: { online: false } };
  raised(50);
  const counted = clock;
  for (let i = 1; i <= 10; i++) assert.equal(next(50, { ...off, core: own() }).length, 1, `minute ${i}`);
  assert.equal(clock - counted, 10 * MIN, 'control: exactly ten minutes');
  assert.deepEqual(next(50, { ...off, core: own() }), [], 'over ten minutes old: it says nothing of the battery now');
  const n = S.panelSlotTempNotice(S.panelSlotTempRecords().at(-1)!.id, clock)!;
  assert.deepEqual([n.prefix, n.title], ['Ended', 'Battery temperature, last panel reading over 10 min old (panel slot reading)']);
  assert.equal(n.body, "At 13:13 the last counted reading of Smart Home Panel 2's slot 2 was over 10 min old, and Core 2 was reporting its own cell temperatures (its own telemetry last carried new cell readings at 13:13, its hottest temperature 86°F (30 °C)), so this alarm on the panel's slot reading ended. Smart Home Panel 2's last counted reading for slot 2, 122°F (50 °C) at 13:02, was above that: a pack may be missing from Core 2's own telemetry, and whether the battery has cooled is not known here.");

  // A hottest cell at the last counted reading, not under it: shown.
  S._resetPanelSlotTempForTest();
  raised(50);
  for (let i = 0; i < 3; i++) assert.equal(next(50, { ...off, core: own(50) }).length, 1);
  assert.deepEqual(next(50, { ...off, core: own(50) }), []);

  // The panel is back on the very evaluation the third report of the own cells arrives.
  S._resetPanelSlotTempForTest();
  raised(50);
  for (let i = 0; i < 12; i++) next(50, off);
  for (let i = 0; i < 3; i++) assert.equal(next(50, { ...off, core: own() }).length, 1);
  const a = only(next(50, { core: own() }));
  assert.ok(a.detail.endsWith(OWN_ENDS(3, 86, 30, true)), a.detail);
  for (let i = 0; i < 12; i++) assert.equal(only(next(50, { core: own() })).severity, 'critical');

  // The same for a slot listed as not connected that still names the battery, hot.
  S._resetPanelSlotTempForTest();
  raised(50);
  const unplugged = { slot2: { connected: false } };
  for (let i = 0; i < 12; i++) next(50, { ...off, ...unplugged });
  for (let i = 0; i < 3; i++) assert.equal(next(50, { ...off, ...unplugged, core: own() }).length, 1);
  assert.equal(next(50, { ...unplugged, core: own() }).length, 1, 'read there on the evaluation that would have ended it');
  for (let i = 0; i < 12; i++) assert.equal(only(next(50, { ...unplugged, core: own() })).severity, 'critical');
});

test('★★ a change of level on the evaluation that would end the alarm on the own cells stands for that evaluation: the new id is given before it ends', () => {
  const own = (): CoreSpec => ({ online: true, packTemps: [42], telemetryAt: clock + MIN, contentAt: clock + MIN });
  raised(40);
  for (let i = 0; i < 3; i++) assert.equal(only(next(40, { core: own() })).severity, 'warning');
  assert.equal(only(next(36, { core: own() })).severity, 'info', 'the third report, and a reading under the warning line');
  assert.deepEqual(next(36, { core: own() }), []);
  assert.deepEqual(S.panelSlotTempRecords().map((r) => `${r.kind} ${r.from}`), ['up info', 'down warning', 'own-cells info']);
  // A reading under the info line on that evaluation: ended on it, once.
  S._resetPanelSlotTempForTest();
  raised(33);
  for (let i = 0; i < 3; i++) assert.equal(next(33, { core: own() }).length, 1);
  assert.deepEqual(next(25, { core: own() }), []);
  assert.deepEqual(S.panelSlotTempRecords().map((r) => r.kind), ['cleared']);
});

test('★★★ after a start, a Core listed online whose telemetry arrives is given ten minutes from its first report before the panel reading can raise an alarm for it; one already standing is not ended by it', () => {
  const at = (contentAt: number): CoreSpec => ({ online: true, packTemps: [30], telemetryAt: clock + MIN, contentAt });
  for (let i = 0; i <= 10; i++) assert.deepEqual(next(50, { core: at(1) }), [], `minute ${i}: its first report repeated`);
  assert.equal(only(next(50, { core: at(1) })).severity, 'info', 'over ten minutes with nothing new: covered');
  assert.equal(only(next(50, { core: at(1) })).severity, 'critical');
  // Its second report comes: current from its first.
  S._resetPanelSlotTempForTest();
  for (let i = 0; i < 3; i++) assert.deepEqual(next(50, { core: at(1) }), []);
  for (let i = 0; i < 15; i++) assert.deepEqual(next(50, { core: at(clock) }), []);
  // Telemetry that does not arrive, or a Core listed offline, has no such time.
  S._resetPanelSlotTempForTest();
  next(50, { core: { online: true, packTemps: [30], telemetryAt: clock - 10 * MIN, contentAt: 1 } });
  assert.equal(only(next(50, { core: { online: true, packTemps: [30], telemetryAt: clock - 10 * MIN, contentAt: 1 } })).severity, 'info');
  // A restored alarm stands beside it.
  const file = join(ROOT, 'first-report.json');
  S.persistPanelSlotTemp(file, clock);
  S.restorePanelSlotTemp(file, clock, () => {});
  for (let i = 0; i < 5; i++) assert.equal(next(50, { core: at(1) }).length, 1);
});

test('the ages at which a Core\'s own cells stop being current: 3 minutes since its telemetry arrived, 10 since its cells last sent new readings, and a time ahead of the clock by more', () => {
  const covered = (telemetryAgeMs: number, newAgeMs: number | null): boolean => {
    S._resetPanelSlotTempForTest();
    const at = (telemetryAt: number, contentAt: number): CoreSpec => ({ online: true, packTemps: [30], telemetryAt, contentAt });
    const pass = clock + 30 * MIN; // the one that is judged
    const newAt = pass - (newAgeMs ?? 11 * MIN);
    const go = (ms: number, c: CoreSpec): Alert[] => { clock = ms; seq += 1; return slotAlerts(world(38, { core: c })); };
    go(newAt - MIN, at(newAt - MIN, 1));
    if (newAgeMs != null) assert.deepEqual(go(newAt, at(newAt, 2)), [], 'control: current when it is new');
    return go(pass, at(pass - telemetryAgeMs, newAgeMs == null ? 1 : 2)).length === 1;
  };
  assert.equal(S.OWN_CELLS_NEW_MS, 10 * MIN);
  assert.equal(covered(STALE_MS, 10 * MIN), false, 'both exactly at their age: current');
  assert.equal(covered(STALE_MS + 1, 4 * MIN), true);
  assert.equal(covered(0, 10 * MIN + 1), true, 'arriving, nothing new in it: a replay raises the alarm too');
  assert.equal(covered(0, null), true, 'not seen to change in the twelve minutes since the start');
  assert.match(only(next(38, { core: { online: true, packTemps: [30], telemetryAt: clock + MIN, contentAt: 1 } })).detail, /its cell readings have not been seen to change since the add-on started\.$/);
  assert.equal(covered(-STALE_MS - 1, 4 * MIN), true, 'the clock set back: a time from before the step says nothing');
  assert.equal(covered(0, -10 * MIN - 1), true);
});

test('a Core with fresh telemetry of its own and a cell temperature is never covered; one with no cell temperature is', () => {
  const own = { online: true, packTemps: [30], telemetryAt: T0 };
  next(50, { core: own });
  assert.deepEqual(next(50, { core: { ...own, telemetryAt: clock } }), []);
  assert.deepEqual(next(50, { core: { ...own, telemetryAt: clock } }), []);
  const a = only(next(50, { core: { online: true, packTemps: [null], telemetryAt: clock } }));
  assert.ok(a.detail.endsWith("Core 2's own telemetry carries no cell temperature."), a.detail);
});

test('a Core the device list shows offline is covered even when telemetry of its own arrived within 3 minutes', () => {
  const flapped: CoreSpec = { online: false, packTemps: [30], telemetryAt: T0 };
  next(38, { core: flapped });
  const a = only(next(38, { core: { ...flapped, telemetryAt: clock } }));
  assert.ok(a.detail.endsWith('EcoFlow lists Core 2 offline, so its own cell temperatures are not evaluated.'), a.detail);
});

test('a battery that is not a DELTA Pro Ultra: the same lines, labelled by its own name, with no Core number', () => {
  const spare: CoreSpec = { name: 'Spare Battery 4', product: 'DELTA Pro', online: true, packTemps: [30], telemetryAt: T0 };
  next(38, { core: spare });
  const a = only(next(38, { core: { ...spare, telemetryAt: clock } }));
  assert.equal(a.device, 'Spare Battery 4');
  assert.equal(a.coreNum, null);
  assert.ok(a.detail.startsWith("Smart Home Panel 2's last counted reading for slot 2 (Spare Battery 4)"), a.detail);
  assert.ok(a.detail.endsWith('Spare Battery 4 is not a DELTA Pro Ultra, so the add-on reads no cell temperature from it.'), a.detail);
});

test('a battery whose product the add-on does not know is not said to be no DELTA Pro Ultra', () => {
  for (const product of ['Unknown', '']) {
    S._resetPanelSlotTempForTest();
    const spec: CoreSpec = { name: 'Basement battery', product };
    next(38, { core: spec });
    const a = only(next(38, { core: spec }));
    assert.ok(a.detail.endsWith("The add-on does not know Basement battery's product, so it reads no cell temperature from it."), a.detail);
  }
});

test('a battery on no device of the account is labelled by its slot, and says why; moved to another slot, it is labelled by the slot it is read in', () => {
  next(38, { core: null });
  const a = only(next(38, { core: null }));
  assert.equal(a.device, 'the battery in Smart Home Panel 2 slot 2');
  assert.equal(a.detail,
    "Smart Home Panel 2's last counted reading for slot 2, at 13:02, was 100°F (38 °C), at or above the 90°F info line. "
    + "That is the one battery temperature the panel reports for that slot, not the battery's hottest cell. "
    + 'No device on the EcoFlow account matches the battery Smart Home Panel 2 listed in slot 2 at its last counted reading, so no cell temperature of its own is read.');
  assert.equal(a.spokenDetail, 'Smart Home Panel 2 read 100°F for slot 2, not the hottest cell.');

  const moved = only(next(null, { core: null, slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C3, temp: 25 }, { slot: 3, sn: C2, temp: 38 }] }));
  assert.equal(moved.device, 'the battery in Smart Home Panel 2 slot 3');
  assert.equal(moved.spokenDetail, 'Smart Home Panel 2 read 100°F for slot 3, not the hottest cell.');
  assert.match(S.panelSlotTempNotice(`temp-slot-${C2}-info`, clock)!.body, /^At 13:03 Smart Home Panel 2's counted reading for slot 3 was /);
  // A Core that leaves the account keeps the name it had.
  S._resetPanelSlotTempForTest();
  raised(38);
  assert.equal(only(next(38, { core: null })).device, 'Core 2');
});

test('no served text carries a serial', () => {
  next(48, { core: null });
  next(48, { core: null });
  next(48, { core: null });
  next(25, { slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C2, temp: 31 }], core: null });
  const texts: string[] = [];
  for (const a of [only(raised(38))]) texts.push(a.title, a.detail, a.spokenDetail ?? '', ...(a.facts ?? []).flatMap((f) => [f.label, f.value]));
  for (const r of S.panelSlotTempRecords()) { const n = S.panelSlotTempNotice(r.id, clock)!; texts.push(n.title, n.body); }
  for (const t of texts) assert.doesNotMatch(t, /\b[A-Z0-9]{16}\b/, t);
});

/* ══ the host clock set back ═════════════════════════════════════════════════════════════════════ */

test('★★★ the host clock set back 30 minutes: new reports are still counted, with no alarm standing, one standing, and one restored', () => {
  next(25);
  next(25);
  clock -= 30 * MIN;
  assert.equal(only(next(60)).severity, 'info', 'the first new report after the step is counted');
  assert.equal(only(next(60)).severity, 'critical', 'and the second');

  S._resetPanelSlotTempForTest();
  raised(38);
  clock -= 30 * MIN;
  next(60);
  assert.equal(only(next(60)).severity, 'critical', 'a standing alarm rises on two reports');
  assert.deepEqual(next(25), [], 'and ends on one');

  S._resetPanelSlotTempForTest();
  raised(38);
  const file = join(ROOT, 'clock.json');
  S.persistPanelSlotTemp(file, clock);
  clock -= 30 * MIN;
  S.restorePanelSlotTemp(file, clock, () => {});
  assert.equal(only(next(60)).severity, 'info', 'the baseline');
  next(60);
  assert.equal(only(next(60)).severity, 'critical', 'restored from a file dated ahead of the clock: two counted reports');

  S._resetPanelSlotTempForTest();
  raised(38);
  clock -= 30 * MIN;
  const gone: SlotSpec[] = [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }];
  next(null, { slots: gone });
  assert.deepEqual(next(null, { slots: gone }), [], 'two reports that show the battery gone');
});

test('the clock set back: a new reading alone is written at once, not after the clock has passed the last write', () => {
  const file = join(ROOT, 'clock-write.json');
  raised(33);
  S.persistPanelSlotTemp(file, clock);
  clock -= 30 * MIN;
  next(34);
  S.persistPanelSlotTemp(file, clock);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).episodes[0].last.c, 34);
});

test('★★ a report is told by its content: the one last counted, or the first after a start, is not a new one when it returns after a partial body', () => {
  next(38);
  const baseSeq = seq;
  const back = (at: number, temp: number): Alert[] => { clock += MIN; return slotAlerts(world(temp, { panel: { seq: at } })); };
  next(null, { panel: { circuits: false }, slots: [] });
  assert.deepEqual(back(baseSeq, 38), [], 'the baseline body again, newly stamped: not counted');
  assert.equal(only(next(38)).severity, 'info');
  const counted = seq;
  next(null, { panel: { circuits: false }, slots: [] });
  assert.equal(only(back(counted, 38)).severity, 'info', 'the counted body again: not a second reading in a row');
});

test('★★★ a report seen before another one came in between is not counted again: it neither ends nor raises an alarm, and the hold says why', () => {
  const REPEAT = "Smart Home Panel 2's latest report has the same circuit and grid watts and slot data as an earlier one, so it is not taken as a new report";
  const back = (at: number, temp: number): Alert[] => { clock += MIN; return slotAlerts(world(temp, { panel: { seq: at } })); };
  next(25);
  const first = seq;
  next(25);
  const cold = seq;
  next(48);
  assert.equal(only(next(48)).severity, 'critical');
  for (const [what, at] of [['the report counted before the hot ones', cold], ['the first one after the start', first], ['the first again', first]] as const) {
    const a = only(back(at, 25));
    assert.equal(a.severity, 'critical', what);
    assert.ok(a.detail.includes(HELD(REPEAT)), `${what}: ${a.detail}`);
    assert.ok(a.detail.includes('at 13:04, was 118°F (48 °C)'), a.detail);
  }
  assert.deepEqual(next(25), [], 'a new one is counted');
  assert.deepEqual(back(cold + 1, 48), [], 'a hot one served again raises nothing');

  // One first seen while nothing could be counted is not new when it returns after another.
  S._resetPanelSlotTempForTest();
  next(25);
  next(48, { panel: { online: false } });
  const missed = seq;
  next(25);
  assert.deepEqual(back(missed, 48), []);
});

test('★★★ a slot temperature is part of what tells a report: with every watt as before, a new one is counted, and the same one again is not', () => {
  const back = (at: number, temp: number): Alert[] => { clock += MIN; return slotAlerts(world(temp, { panel: { seq: at } })); };
  back(1, 30);
  back(2, 30);
  assert.deepEqual(back(1, 30), [], 'the watts and the slots of an earlier report');
  assert.equal(only(back(2, 48)).severity, 'info', 'the watts of an earlier report, at a new temperature: counted');
  assert.equal(only(back(1, 48)).severity, 'critical', 'a second one');
  const held = only(back(2, 48));
  assert.ok(held.detail.includes('at 13:05, was 118°F (48 °C)') && held.detail.includes('is not taken as a new report'), held.detail);
  assert.deepEqual(back(2, 25), [], 'a fall is counted too');
});

test('the reports remembered are bounded, and one served again is the last to be forgotten', () => {
  const N = S.REPORTS_REMEMBERED;
  assert.equal(N, 60);
  /** A report from a panel listed offline: seen, and counted for nothing. */
  const seen = (at: number, temp: number) => { clock += MIN; slotAlerts(world(temp, { panel: { seq: at, online: false } })); };
  const back = (at: number, temp: number): Alert[] => { clock += MIN; return slotAlerts(world(temp, { panel: { seq: at } })); };
  seen(1, 25);
  seen(2, 50);
  seen(3, 50);
  seen(2, 50); // served again: 3 is now the older of the two
  for (let i = 0; i < N - 1; i++) seen(1000 + i, 25);
  assert.deepEqual(back(2, 50), [], 'still remembered');
  const taken = only(back(3, 50)); // forgotten: taken as new
  assert.ok(taken.facts!.find((f) => f.label === 'Counted reading')!.value.includes('that is not the first one after the add-on starts, and whose circuit and grid watts and slot data are not all those of an earlier one (remembered since that start: the last 60 that differed from the one before)'));
});

test('★★ a reading is dated by when its report arrived, not by when it was counted', () => {
  next(25);
  next(38, { panel: { online: false } });
  const bodyAt = clock;
  const a = only(again(38, bodyAt, { stepMs: 4 * MIN, panel: { quotaAt: bodyAt } }));
  assert.ok(a.detail.includes(', at 13:02, was 100°F'), a.detail);
  assert.deepEqual([S.panelSlotTempEpisodes()[0].last.atMs, S.panelSlotTempEpisodes()[0].peak.atMs], [bodyAt, bodyAt]);
});

/* ══ what the log says, and what an error costs ════════════════════════════════════════════════════ */

test('★★ a hold is logged once, however many evaluations it stands; one that ends on the report last counted is not logged as a reading counted; one that ends on a reading is', () => {
  const logs: string[] = [];
  raised(38);
  S.setPanelSlotTempLogger((m) => logs.push(m));
  const bodyAt = clock;
  for (let i = 0; i < 3; i++) assert.ok(only(again(38, bodyAt, { panel: { online: false } })).detail.includes('EcoFlow lists Smart Home Panel 2 offline'));
  const back = only(again(38, bodyAt));
  assert.ok(!back.detail.includes('No reading has been counted'), 'the newest report is the counted one: no hold');
  assert.deepEqual(logs, [
    'panel-slot-temp: Core 2 info held, not cleared — EcoFlow lists Smart Home Panel 2 offline',
    "panel-slot-temp: Core 2 info — Smart Home Panel 2's reading is current again; its newest report is the one last counted for this battery, at 13:02",
  ]);
  next(38, { panel: { online: false } });
  next(33);
  assert.equal(logs.at(-1), 'panel-slot-temp: Core 2 info — a reading is counted again (Smart Home Panel 2 slot 2, 33 °C)');
});

test('a glitch body is held again when its panel returns from an offline listing on that same body', () => {
  raised(38);
  next(0);
  const bodyAt = clock;
  again(0, bodyAt, { panel: { online: false } });
  assert.ok(only(again(0, bodyAt)).detail.includes('gives slot 2 as 0 °C, which this alarm does not count'));
});

test('★★★ an error never takes a standing alarm out of the set: not in the pass, not in one battery\'s advance, not in one alert\'s detail', () => {
  raised(38);
  const id = `temp-slot-${C2}-info`;
  const pass = (d: Record<string, unknown>) => S.panelSlotTempPass(d as Record<string, DeviceSnapshot>, clock, true);
  // The pass itself: a panel whose slot list cannot be read.
  clock += MIN; seq += 1;
  const devs = world(25);
  (devs[P1].projection as any).sources = 5;
  assert.throws(() => (5 as any).forEach(), TypeError, 'control: the list throws');
  const a = only(pass(devs));
  assert.equal(a.id, id);
  assert.match(a.detail, /at 13:02, was 100°F \(38 °C\)/);

  // One battery: its own telemetry clock throws. Its alarm stands in its short form, and the other battery is judged.
  const slots: SlotSpec[] = [{ slot: 2, sn: C2, temp: 25 }, { slot: 1, sn: C1, temp: 48 }]; // the failing one is judged first
  const step = (): Alert[] => {
    clock += MIN; seq += 1;
    const d = world(null, { slots, core: { online: true, packTemps: [30] } });
    Object.defineProperty(d[C2], 'lastTelemetryAtMs', { get() { throw new Error('unreadable'); } });
    return pass(d);
  };
  step();
  const as = step();
  assert.deepEqual(ids(as), [`temp-slot-${C1}-critical`, id], 'the other battery reached critical');
  const short = as.find((x) => x.id === id)!;
  assert.equal(short.detail, "The alarm on the panel's slot reading stands at info; its detail could not be built on this pass.");
  assert.deepEqual([short.severity, short.category, short.device, short.title, short.coreNum, short.sourceSn],
    ['info', 'Thermal', 'Core 2', 'Battery warm (panel slot reading)', 2, C2]);
});

/* ══ the state across a restart ════════════════════════════════════════════════════════════════════ */

test('★★★ a restart carries the standing level: restored, it holds on the baseline body and is confirmed or lowered only by counted readings', () => {
  const file = join(ROOT, 'restart.json');
  next(38);
  next(38);
  next(38);
  S.persistPanelSlotTemp(file, clock);
  assert.ok(existsSync(file));
  const before = S.panelSlotTempEpisodes();
  assert.deepEqual(before.map((e) => e.level), ['warning']);

  const logs: string[] = [];
  clock += 2 * MIN;
  S.restorePanelSlotTemp(file, clock, (m) => logs.push(m));
  assert.deepEqual(S.panelSlotTempEpisodes(), before, 'the episode as it stood');
  assert.ok(logs.some((l) => /1 episode\(s\) carried across the restart \(Core 2 warning since 13:03\)/.test(l)), logs.join('\n'));
  const held = only(next(25));
  assert.equal(held.id, `temp-slot-${C2}-warning`, 'the same id: no new push');
  assert.ok(held.detail.includes(HELD('no report from Smart Home Panel 2 has been counted since the add-on started at 13:05 (the first one read after a start is not counted: it may repeat one from before the start)')), held.detail);
  assert.ok(only(again(25, clock)).detail.includes('has been counted since the add-on started'), 'a replay of that body: still held');
  assert.equal(only(next(38)).severity, 'warning', 'a counted reading at the line: confirmed');
  assert.equal(only(next(33)).severity, 'info', 'one under it: lowered');
});

test('★★★ a restart carries every episode whole: a battery with no Core number, and one on a second panel under the id it was raised with', () => {
  const two = (t2: number, t3: number) => byKey(
    panel({ now: clock, seq, slots: [{ slot: 2, sn: C2, temp: t2 }] }),
    panel({ sn: P2, now: clock, seq, slots: [{ slot: 1, sn: C3, temp: t3 }] }),
    core({ sn: C3, name: 'Core 3' }), // C2 is on no device of the account
  );
  const step = (t2: number, t3: number) => { clock += MIN; seq += 1; return slotAlerts(two(t2, t3)); };
  step(48, 38);
  step(48, 38);
  const was = step(48, 38);
  assert.deepEqual(ids(was), [`temp-slot-${C2}-critical`, `temp-slot-${C3}-warning-${P2}`]);
  const file = join(ROOT, 'restart-two.json');
  S.persistPanelSlotTemp(file, clock);
  const before = S.panelSlotTempEpisodes();
  S.restorePanelSlotTemp(file, clock, () => {});
  assert.deepEqual(S.panelSlotTempEpisodes(), before);
  const now = step(25, 25);
  const face = (as: Alert[]) => as.map((a) => [a.id, a.severity, a.device, a.coreNum]).sort();
  assert.deepEqual(face(now), face(was), 'the same alerts on the first body after the restart');
  assert.deepEqual(S.panelSlotTempEpisodes().map((e) => e.coreNum).sort(), [3, null].sort());
});

test('★★★ a restart carries a transition record of every kind whole', () => {
  const fresh = (): CoreSpec => ({ online: true, packTemps: [42], telemetryAt: clock + MIN, contentAt: clock + MIN });
  raised(38);
  next(38); // up
  next(33); // down
  next(25); // cleared
  next(38);
  for (let i = 0; i < 4; i++) next(38, { core: fresh() }); // own cells
  next(38);
  next(null, { slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }] });
  next(null, { slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }] }); // unlisted
  const before = S.panelSlotTempRecords();
  assert.deepEqual([...new Set(before.map((r) => r.kind))].sort(), ['cleared', 'down', 'own-cells', 'unlisted', 'up']);
  assert.deepEqual(before.find((r) => r.kind === 'own-cells')!.own, { atMs: T0 + 10 * MIN, hotC: 42 });
  const file = join(ROOT, 'records.json');
  S.persistPanelSlotTemp(file, clock);
  S.restorePanelSlotTemp(file, clock, () => {});
  assert.deepEqual(S.panelSlotTempRecords(), before);
});

test('★★★ each panel has its own baseline: a second panel whose first body arrives later raises nothing and clears nothing on it', () => {
  const P1ONLY = () => panel({ now: clock, seq, slots: [{ slot: 1, sn: C1, temp: 25 }] });
  const both = (t3: number) => byKey(P1ONLY(), panel({ sn: P2, now: clock, seq, slots: [{ slot: 1, sn: C3, temp: t3 }] }), core({ sn: C3, name: 'Core 3' }));
  const step = (d: () => Record<string, DeviceSnapshot>) => { clock += MIN; seq += 1; return slotAlerts(d()); };
  step(() => byKey(P1ONLY(), core({ sn: C3, name: 'Core 3' })));
  assert.deepEqual(step(() => both(38)), [], 'its first body, after the first panel\'s: not counted');
  assert.equal(only(step(() => both(38))).id, `temp-slot-${C3}-info-${P2}`);
  const file = join(ROOT, 'baseline-two.json');
  S.persistPanelSlotTemp(file, clock);
  S.restorePanelSlotTemp(file, clock, () => {});
  step(() => byKey(P1ONLY(), core({ sn: C3, name: 'Core 3' })));
  assert.equal(only(step(() => both(25))).severity, 'info', 'the restored alarm is not cleared by it');
  assert.deepEqual(step(() => both(25)), []);
});

test('★★ a battery moved to another panel keeps the id it was raised with; one whose panel left the account is held, whatever another panel reports; a new name is shown', () => {
  raised(38);
  const moved = (temp: number, name = 'Core 2') => { clock += MIN; seq += 1; return slotAlerts(byKey(
    panel({ now: clock, seq, slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }] }),
    panel({ sn: P2, now: clock, seq, slots: [{ slot: 3, sn: C2, temp }] }), core({ name }))); };
  moved(33);
  const a = only(moved(33, 'Shed Core 2'));
  assert.equal(a.id, `temp-slot-${C2}-info`, 'the id it was pushed under');
  assert.equal(a.device, 'Shed Core 2');
  assert.ok(a.detail.startsWith("Garage Panel's last counted reading for slot 3 (Shed Core 2)"), a.detail);
  for (let i = 0; i < 3; i++) {
    clock += MIN; seq += 1;
    const g = only(slotAlerts(byKey(panel({ now: clock, seq, slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 3, sn: null, connected: false }] }), core())));
    assert.ok(g.detail.includes(HELD('Garage Panel is not in the EcoFlow device list')), g.detail);
  }
});

test('the state file is written atomically and privately; a write that failed is made again on the next evaluation', () => {
  const dir = join(ROOT, 'later');
  writeFileSync(dir, ''); // a file where the folder should be: the write fails
  raised(38);
  S.persistPanelSlotTemp(join(dir, 'state.json'), clock);
  rmSync(dir);
  mkdirSync(dir);
  S.persistPanelSlotTemp(join(dir, 'state.json'), clock);
  assert.deepEqual(readdirSync(dir), ['state.json'], 'written by the next call, with nothing else changed, and no temporary file left');
  assert.equal(statSync(join(dir, 'state.json')).mode & 0o777, 0o600, 'the mode atomicWriteFileSync gives it');
});

test('the file: written at once for a change of level, at most once a minute for a new reading alone, never while there was nothing', () => {
  const file = join(ROOT, 'throttle.json');
  next(25);
  S.persistPanelSlotTemp(file, clock);
  assert.ok(!existsSync(file), 'nothing to write');
  next(38);
  S.persistPanelSlotTemp(file, clock);
  const first = readFileSync(file, 'utf8');
  next(39, { stepMs: 20_000 });
  S.persistPanelSlotTemp(file, clock);
  assert.ok(readFileSync(file, 'utf8') !== first, 'info → warning 20 s later: written at once');
  const second = readFileSync(file, 'utf8');
  next(40, { stepMs: 20_000 });
  S.persistPanelSlotTemp(file, clock);
  assert.equal(readFileSync(file, 'utf8'), second, 'a new reading alone within a minute: not yet');
  next(40, { stepMs: 41_000 });
  S.persistPanelSlotTemp(file, clock);
  assert.notEqual(readFileSync(file, 'utf8'), second, 'a minute on: written');
  next(25);
  S.persistPanelSlotTemp(file, clock);
  const end = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual([end.episodes.length, end.records.at(-1).kind], [0, 'cleared'], 'the end is written, with its record');
});

test('an unreadable or malformed file carries nothing and says so; a malformed entry is skipped', () => {
  const file = join(ROOT, 'bad.json');
  writeFileSync(file, '{not json');
  const logs: string[] = [];
  S.restorePanelSlotTemp(file, clock, (m) => logs.push(m));
  assert.deepEqual(S.panelSlotTempEpisodes(), []);
  assert.ok(logs.some((l) => l.includes('is unreadable')), logs.join('\n'));
  writeFileSync(file, JSON.stringify({ version: 1, episodes: [{ coreSn: C2, level: 'hot' }], records: [] }));
  S.restorePanelSlotTemp(file, clock, (m) => logs.push(m));
  assert.deepEqual(S.panelSlotTempEpisodes(), []);
  assert.ok(logs.some((l) => l.includes('1 entry in') && l.includes('malformed')), logs.join('\n'));
  S.restorePanelSlotTemp(join(ROOT, 'absent.json'), clock, (m) => logs.push(m));
  assert.equal(S.parseSlotTempEpisode(null), null);
  // Its readings of the last ten minutes, and what an end on the own cells was judged on: needed, and of their types.
  const own = (): CoreSpec => ({ online: true, packTemps: [42], telemetryAt: clock + MIN, contentAt: clock + MIN });
  raised(33);
  for (let i = 0; i < 4; i++) next(33, { core: own() });
  next(33);
  S.persistPanelSlotTemp(file, clock);
  const good = JSON.parse(readFileSync(file, 'utf8'));
  const left = (change: (o: any) => void): number[] => {
    const o = structuredClone(good);
    change(o);
    writeFileSync(file, JSON.stringify(o));
    S.restorePanelSlotTemp(file, clock, () => {});
    return [S.panelSlotTempEpisodes().length, S.panelSlotTempRecords().length];
  };
  assert.deepEqual(left(() => {}), [1, 1], 'control: one standing, one ended on its own cells');
  assert.equal(good.records[0].kind, 'own-cells');
  for (const counted of [undefined, [null], [{ c: 38 }], [{ c: '38', atMs: clock }]]) assert.deepEqual(left((o) => { o.episodes[0].counted = counted; }), [0, 1]);
  for (const bad of [undefined, null, { atMs: clock }, { hotC: 42 }]) assert.deepEqual(left((o) => { o.records[0].own = bad; }), [1, 0]);
  assert.deepEqual(left((o) => { o.records[0].kind = 'cleared'; }), [1, 0], 'no other end has them');
});

test('★★★ before the device list is read (a restart into a cloud outage) a restored episode keeps its name and says what is not known', () => {
  const file = join(ROOT, 'hydrate.json');
  next(38);
  next(38);
  S.persistPanelSlotTemp(file, clock);
  clock += MIN;
  S.restorePanelSlotTemp(file, clock, () => {});
  const a = only(slotAlerts({}, false));
  assert.equal(a.device, 'Core 2', 'the latched name, not a slot label');
  assert.equal(a.coreNum, 2);
  assert.ok(a.detail.includes(HELD('the EcoFlow device list has not been read since the add-on started at 13:03')), a.detail);
  assert.ok(a.detail.endsWith('The EcoFlow device list has not been read since the add-on started, so whether Core 2 reports its own cell temperatures is not known here.'), a.detail);
  const listed = only(slotAlerts({}, true));
  assert.ok(listed.detail.includes(HELD('Smart Home Panel 2 is not in the EcoFlow device list')), listed.detail);
});

/* ══ the monitor's questions ═══════════════════════════════════════════════════════════════════════ */

test('the monitor\'s hooks: an id resolves only on a transition recorded at or after the time asked about', () => {
  next(38);
  next(38);
  const id = `temp-slot-${C2}-info`;
  assert.equal(S.panelSlotTempFellAt(id, T0), null);
  assert.equal(S.panelSlotTempOrphanHeld(id, T0), true, 'no record: the orphan is held');
  next(38);
  const at = clock;
  assert.equal(S.panelSlotTempFellAt(id, T0), at);
  assert.equal(S.panelSlotTempFellAt(id, at + 1), null, 'a record older than the push is an earlier episode\'s');
  assert.equal(S.panelSlotTempOrphanHeld(id, T0), false);
  assert.equal(S.panelSlotTempOrphanHeld('temp-cell-X-1-info', T0), false, 'only this alarm\'s ids');
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, { ts: T0 }), at);
  assert.equal(S.panelSlotTempLeftOnRecord(id), true, 'left on the raise to warning');
  assert.equal(S.panelSlotTempLeftOnRecord(`temp-slot-${C2}-warning`), false, 'standing');
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, undefined), null);
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id: 'shp2-pool-out' }, { ts: T0 }), null);
  assert.deepEqual(S.panelSlotTempFeatureOf(`temp-slot-${C2}-warning`), { c: 38, slot: 2 });
  assert.equal(S.panelSlotTempFeatureOf(id), null);

  // Info again: the push at T0 was the ended one's; a push at or after its own raise is its own, whatever is on record.
  next(33);
  assert.equal(S.panelSlotTempLeftOnRecord(id), false, 'standing again');
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, { ts: T0 }), at);
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, { ts: clock }), null);
  clock -= 30 * MIN; // set back: the next end and raise are dated before the end on record
  next(38);
  next(38);
  const later = clock;
  assert.equal(S.panelSlotTempLeftOnRecord(id), true, 'left again, on a record dated before its raise');
  assert.match(S.panelSlotTempNotice(id, clock)!.body, new RegExp(`^At ${new Date(later - 7 * 60 * MIN).toISOString().slice(11, 16)} `), 'the newest transition by order, not by its time');
  next(33);
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, { ts: clock }), null, 'pushed after its raise: its own, though an end is dated after the push');
});

test('the alert\'s feature capture records the panel\'s reading, never the battery\'s kept projection', async () => {
  const { extractFeatures } = await import('../src/featureSnapshot.js');
  const kept: CoreSpec = { online: true, packTemps: [30], telemetryAt: T0 - 30 * MIN };
  next(38, { core: kept });
  next(38, { core: kept });
  const a = only(next(38, { core: kept }));
  const f = extractFeatures(a, { devices: world(38, { core: kept }) } as any);
  assert.deepEqual(f, { panel_slot_temp_c: 38, panel_slot: 2 });
});

test('delivery as the cells\' own temperature alarms: a critical is never muted or shelved, a warning is shelvable with its Core, its own family', async () => {
  const { isNeverMutedAlert } = await import('../src/alerts.js');
  const { isShelvable, alertNamesDevice } = await import('../src/maintenanceWindow.js');
  const { familyOf } = await import('../src/alertOutcomes.js');
  next(48);
  next(48);
  const crit = only(next(48));
  assert.equal(crit.severity, 'critical');
  assert.equal(isNeverMutedAlert(crit), true);
  assert.equal(isShelvable(crit), false);
  assert.equal(crit.pushInQuietHours, undefined);
  assert.equal(crit.annunciate, undefined);
  const warn = { ...crit, id: `temp-slot-${C2}-warning`, severity: 'warning' as const };
  assert.equal(isNeverMutedAlert(warn), false);
  assert.equal(isShelvable(warn), true);
  assert.equal(alertNamesDevice(warn, C2), true, 'named by its battery, so a window on that Core holds it');
  assert.equal(familyOf(warn.id), 'temp-slot');
});

test('★★★ the spoken message of every critical shape fits one spoken pass (poolOut.ts POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS)', async () => {
  const { buildAlertMessage, verbalizeForTts } = await import('../src/ttsService.js');
  const { POOL_OUT_SPOKEN_MESSAGE_MAX_CHARS: MAX } = await import('../src/poolOut.js');
  const LONG = 'A battery or a panel with the longest name kept!'; // snapshot.ts keeps 48 characters
  assert.equal(LONG.length, 48);
  const shapes: Array<[string, Partial<PanelSpec>, CoreSpec | null]> = [
    ['a named Core', {}, {}],
    ['a Core on a second panel', { sn: P2 }, {}],
    ['a Core with a long name', {}, { name: `${LONG.slice(0, 41)} Core 2` }],
    ['a battery not on the account', {}, null],
    ['the same, on a panel with a long name', { name: LONG }, null],
    ['another product with a long name', {}, { name: LONG, product: 'DELTA Pro' }],
  ];
  const lengths: number[] = [];
  for (const [what, p, c] of shapes) {
    S._resetPanelSlotTempForTest();
    const o: WorldOpts = { panel: p, core: c };
    next(48, o);
    next(48, o);
    const said = only(next(48, o));
    const held = only(next(48, { ...o, panel: { ...p, online: false } }));
    assert.ok(held.spokenDetail!.endsWith(' Held: no reading counted since.'), held.spokenDetail);
    for (const a of [said, held]) {
      assert.equal(a.severity, 'critical');
      const en = verbalizeForTts(buildAlertMessage('red', [a]));
      lengths.push(en.length);
      assert.ok(en.length <= MAX, `${what}: ${en.length} characters — ${en}`);
      assert.match(en, /not the hottest cell\./);
    }
  }
  assert.deepEqual([Math.min(...lengths), Math.max(...lengths)], [276, 341], 'as docs/reference/10-audible-broadcast.md states');
});

/* ══ the Battery tab's slot tile ═════════════════════════════════════════════════════════════════ */

test('★★★ the slot tile is painted on this alarm\'s lines while the battery reports no cell temperatures of its own, and on the cell band while it does', async () => {
  const M = await import('../../web/src/pages/batteryPanelModel.js');
  const { panelForClient } = await import('../src/shp2Membership.js');
  assert.deepEqual({ ...M.PANEL_SLOT_TEMP_LINES_C }, { ...S.PANEL_SLOT_TEMP_LINES_C });
  const plate = { info: 'warm', warning: 'hot', critical: 'crit' } as const;
  for (let c = 20; c <= 60; c += 0.5) {
    const lvl = S.classifyPanelSlotTempC(Math.round(c));
    assert.equal(M.slotTempPlate(c, false), lvl == null ? null : plate[lvl], `${c} °C`);
    assert.equal(M.slotTempPlate(c, true), null);
  }
  assert.equal(M.slotTempPlate(null, false), null);
  // Whose cells are current: the alarm's own rule, read by the tile from what the client is sent (telemetry that stopped 3
  // to 5 minutes ago, and cached bodies served in turn, apart: ownCellsCurrent).
  const min = MIN;
  const at = (telemetryAgeMs: number, contentAgeMs: number | null, packTemps: Array<number | null> = [30]): CoreSpec =>
    ({ online: true, packTemps, telemetryAt: clock - telemetryAgeMs, contentAt: contentAgeMs == null ? null : clock - contentAgeMs });
  const states: Array<[string, CoreSpec | null, boolean]> = [
    ['reporting', at(0, 0), true],
    ['listed offline', { ...at(0, 0), online: false }, false],
    ['a cached body on every poll', at(0, 30 * min), false],
    ['never seen to change', at(0, null), false],
    ['no telemetry since the start', { online: true }, false],
    ['no cell temperature', at(0, 0, [null]), false],
    ['another product', { ...at(0, 0), product: 'DELTA Pro' }, false],
    ['not on the account', null, false],
  ];
  const now = clock;
  for (const [what, spec, own] of states) {
    S._resetPanelSlotTempForTest();
    const changedAt = spec?.contentAt;
    for (const t of changedAt != null ? [changedAt - MIN, changedAt] : []) { clock = t; slotAlerts(world(38, { core: { ...spec, telemetryAt: t, contentAt: t } })); }
    clock = now;
    const devs = world(38, { core: spec });
    slotAlerts(devs);
    const sent = panelForClient(devs[P1] as any, devs, clock).projection.sources[1];
    const dpu = Object.values(devs).filter((d) => d.productName?.toLowerCase().includes('delta pro ultra')).find((d) => d.sn === sent.sn); // as ThermalPanel finds it
    assert.equal(M.ownCellsCurrent(dpu as any, sent), own, what);
    assert.equal(S.ownCellsNewAtMs(devs[C2], clock) != null, own, `the alarm's rule: ${what}`);
  }
  const page = readFileSync(new URL('../../web/src/pages/ThermalPanel.tsx', import.meta.url), 'utf8');
  assert.ok(page.includes('${slotTempClass(s.emsBatTemp, ownCellsCurrent(dpu, s))}'));
  assert.ok(page.includes('  const plate = slotTempPlate(c, ownCells);\n  return plate ? BAND[plate] : tempCellClass(c);'));
});

/* ══ the alarm basis does not move ═══════════════════════════════════════════════════════════════ */

test('★★★ every other alert is the same whether the slot reads cold or hot, and the device map is not written', () => {
  const run = (temp: number): Alert[][] => {
    S._resetPanelSlotTempForTest();
    clock = T0;
    seq = 0;
    const out: Alert[][] = [];
    for (let i = 0; i < 4; i++) {
      clock += MIN;
      seq += 1;
      const devs = world(temp);
      const copy = structuredClone(devs);
      out.push(computeAlerts(devs));
      assert.deepEqual(devs, copy, 'computeAlerts left the device map as it was');
    }
    return out;
  };
  const cold = run(25);
  const hot = run(50);
  assert.ok(hot.at(-1)!.some((a) => S.isPanelSlotTempId(a.id)), 'control: the hot run raised this alarm');
  const others = (r: Alert[][]) => r.map((as) => as.filter((a) => !S.isPanelSlotTempId(a.id)));
  assert.deepEqual(others(hot), others(cold));
});

test('★★★ only the alert set, its monitor and the alert feature capture read this module: no runway, forecast, plan or device-write path does', () => {
  const dir = resolve(import.meta.dirname, '../src');
  const readers: string[] = [];
  const walk = (d: string, rel: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(d, e.name), `${rel}${e.name}/`);
      else if (e.name.endsWith('.ts') && e.name !== 'panelSlotTemp.ts' && /from '\.{1,2}\/(?:[\w/]*\/)?panelSlotTemp\.js'/.test(readFileSync(join(d, e.name), 'utf8'))) readers.push(`${rel}${e.name}`);
    }
  };
  walk(dir, '');
  assert.deepEqual(readers.sort(), ['alertMonitor.ts', 'alerts.ts', 'featureSnapshot.ts']);
  assert.ok(statSync(join(dir, 'panelSlotTemp.ts')).isFile());
});
