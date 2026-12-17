/**
 * v1.217.0 — the battery temperature alarm read from a panel's slot reading (panelSlotTemp.ts), as computeAlerts emits it.
 *
 * Each test starts a fresh holder (a fresh process) and walks a clock a minute a body. A body is NEW when the panel's
 * contentNewAtMs moves (the store's rule: snapshot.ts); the first body this process sees from a panel is the baseline and
 * is never counted. Serials are placeholders; the site zone is America/Phoenix (UTC−7, no DST), so T0 is 13:00.
 *
 * READING A RED TEST. Every "held" case pairs the frozen value that WOULD clear or raise the alarm with the assertion
 * that it did not; every raise pairs the reading that raises with the one before that did not.
 */
import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, statSync, readdirSync } from 'node:fs';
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
/** The pass on the SAME body (contentNewAtMs where it was), `stepMs` later. */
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
  assert.equal(warn.spokenDetail, "Smart Home Panel 2's last counted reading for Core 2 was 100°F, at or above the warning line. It is the panel's one temperature for that battery, not the hottest cell.");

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
  const cleared = S.panelSlotTempNotice(`temp-slot-${C2}-info`, T0, clock)!;
  assert.equal(cleared.prefix, 'Resolved');
  assert.equal(cleared.title, 'Battery temperature under the line (panel slot reading)');
  assert.equal(cleared.body,
    "At 13:08 Smart Home Panel 2's counted reading for slot 2 (Core 2) was 88°F (31 °C), under the 90°F info line, so the alarm on the panel's reading ended; "
    + "it had reached 118°F (48 °C) at 13:02. That is the one battery temperature the panel reports for that slot, not Core 2's hottest cell.");
  const up = S.panelSlotTempNotice(`temp-slot-${C2}-warning`, T0, clock)!;
  assert.equal(up.prefix, 'Replaced');
  assert.equal(up.title, 'Battery temperature alarm raised to critical (panel slot reading)');
  assert.match(up.body, /^At 13:06 Smart Home Panel 2's counted reading for slot 2 \(Core 2\) was 117°F \(47 °C\): 2 counted readings in a row had reached the 117°F critical line, so this warning alarm was replaced by the critical one\./);
  const down = S.panelSlotTempNotice(`temp-slot-${C2}-critical`, T0, clock)!;
  assert.equal(down.title, 'Battery temperature alarm lowered to info (panel slot reading)', 'the newest transition of the id');
  assert.match(down.body, /was 91°F \(33 °C\), under the 117°F critical line, so this critical alarm was replaced by the info one\./);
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
  assert.match(offline.spokenDetail!, /^Held, not cleared: no reading is counted now\./);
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
    assert.ok(a.detail.includes(HELD("Smart Home Panel 2's reports have carried the same content since at least 13:03, which the add-on takes as a replay of an earlier report")), a.detail);
  }
  assert.deepEqual(next(25), [], 'the latch released and a new body: counted, ended');
});

test('a panel whose reports carry no circuit readings cannot show a new body: held', () => {
  raised(38);
  const a = only(next(25, { panel: { circuits: false } }));
  assert.ok(a.detail.includes(HELD("Smart Home Panel 2's reports carry no circuit readings, so whether a report is new cannot be told")), a.detail);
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

test('★★★ a body with no list of connected batteries neither ends nor raises anything; two counted reports that list the battery nowhere end it', () => {
  raised(38);
  next(38);
  for (let i = 0; i < 4; i++) {
    const a = only(next(null, { slots: [] }));
    assert.equal(a.severity, 'warning', 'a partial body: held');
    assert.ok(a.detail.includes(HELD("Smart Home Panel 2's latest report carries no list of its connected batteries")), a.detail);
  }
  const table = [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: null, connected: false }];
  let a = only(next(null, { slots: table }));
  assert.ok(a.detail.includes(HELD("Smart Home Panel 2's latest report lists Core 2 in no connected slot; this alarm ends after 2 counted reports in a row that list it nowhere (1 so far)")), a.detail);
  a = only(again(null, clock, { slots: table }));
  assert.ok(a.detail.includes('(1 so far)'), 'the same report is not a second one');
  assert.deepEqual(next(null, { slots: table }), [], 'the second: ended');
  const r = S.panelSlotTempRecords().at(-1)!;
  assert.deepEqual([r.kind, r.id], ['unlisted', `temp-slot-${C2}-warning`]);
  const n = S.panelSlotTempNotice(r.id, T0, clock)!;
  assert.equal(n.prefix, 'Ended');
  assert.equal(n.title, 'Battery temperature no longer read (panel slot reading)');
  assert.equal(n.body, "At 13:09 Smart Home Panel 2's last 2 counted reports listed Core 2 in no connected slot, and no other panel's report listed it, so this alarm on the panel's slot reading ended. "
    + 'Its last counted reading, at 13:03, was 100°F (38 °C); whether Core 2 has cooled is not known here.');
});

test('a report that lists the battery again breaks the run of reports that do not', () => {
  raised(38);
  const table = [{ slot: 1, sn: C1, temp: 25 }];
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
});

/* ══ the battery's own telemetry ═══════════════════════════════════════════════════════════════════ */

test('★★★ a Core listed online on a projection kept from before its outage is covered until telemetry of its own arrives', () => {
  const kept = (telemetryAt: number): CoreSpec => ({ online: true, packTemps: [30, 31], telemetryAt });
  next(38, { core: kept(T0 - 30 * MIN) });
  const a = only(next(38, { core: kept(T0 - 30 * MIN) }));
  assert.ok(a.detail.endsWith('Core 2 is listed online, but its own telemetry last arrived at 12:30, more than 3 min ago, so its own cell temperatures are not current.'), a.detail);
  only(next(38, { core: kept(clock + MIN - STALE_MS - 1) }));
  assert.deepEqual(next(38, { core: kept(clock + MIN - STALE_MS + 1000) }), [], 'telemetry of its own within 3 min: ended');
  const r = S.panelSlotTempRecords().at(-1)!;
  assert.equal(r.kind, 'own-cells');
  const n = S.panelSlotTempNotice(r.id, T0, clock)!;
  assert.equal(n.prefix, 'Ended');
  assert.equal(n.title, "Battery temperature read from Core 2's own cells again");
  assert.match(n.body, /This notice does not say the battery cooled: Smart Home Panel 2's last counted reading for slot 2, at 13:03, was 100°F \(38 °C\)\.$/);
  assert.ok(!/cooled (?:to|down|off)|back under|below the line/.test(n.body), n.body);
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

test('a battery on no device of the account is labelled by its slot, and says why', () => {
  next(38, { core: null });
  const a = only(next(38, { core: null }));
  assert.equal(a.device, 'the battery in Smart Home Panel 2 slot 2');
  assert.equal(a.detail,
    "Smart Home Panel 2's last counted reading for slot 2, at 13:02, was 100°F (38 °C), at or above the 90°F info line. "
    + "That is the one battery temperature the panel reports for that slot, not the battery's hottest cell. "
    + 'No device on the EcoFlow account matches the battery Smart Home Panel 2 lists in slot 2, so no cell temperature of its own is read.');
});

test('no served text carries a serial', () => {
  next(48, { core: null });
  next(48, { core: null });
  next(48, { core: null });
  next(25, { slots: [{ slot: 1, sn: C1, temp: 25 }, { slot: 2, sn: C2, temp: 31 }], core: null });
  const texts: string[] = [];
  for (const a of [only(raised(38))]) texts.push(a.title, a.detail, a.spokenDetail ?? '', ...(a.facts ?? []).flatMap((f) => [f.label, f.value]));
  for (const r of S.panelSlotTempRecords()) { const n = S.panelSlotTempNotice(r.id, 0, clock)!; texts.push(n.title, n.body); }
  for (const t of texts) assert.doesNotMatch(t, /\b[A-Z0-9]{16}\b/, t);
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
  assert.ok(held.detail.includes(HELD('no report from Smart Home Panel 2 with new content has been read since the add-on started at 13:05 (the first one after a start is not counted: it may repeat one from before the start)')), held.detail);
  assert.ok(only(again(25, clock)).detail.includes('with new content has been read since'), 'a replay of that body: still held');
  assert.equal(only(next(38)).severity, 'warning', 'a counted reading at the line: confirmed');
  assert.equal(only(next(33)).severity, 'info', 'one under it: lowered');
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
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id }, undefined), null);
  assert.equal(S.panelSlotTempEndedEpisodeAt({ id: 'shp2-pool-out' }, { ts: T0 }), null);
  assert.deepEqual(S.panelSlotTempFeatureOf(`temp-slot-${C2}-warning`), { c: 38, slot: 2 });
  assert.equal(S.panelSlotTempFeatureOf(id), null);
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
