/**
 * v1.231.0 — charging at the on-peak rate while the Cores send nothing. The check (peakGridDraw.ts) summed the Cores' own readings only: with every Core silent
 * it read 0 W, whatever was charging. First who is counted, and from what (alertMonitor.ts peakDrawFlows), then the check with it, then the real alert monitor
 * on a real SnapshotStore fed with the panel's bodies (helpers/monitorStoreRig), and the whole house with its speakers (helpers/wholeHouse).
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startRig, closeRig, at, holdClock, PANEL, CORE, CORE2, CORE3, panelQuota, listed, peak, monitorMod, MIN, type Rig } from './helpers/monitorStoreRig.js';
import { beginAt, night, type NightStep } from './helpers/wholeHouse.js';
import { aggregateFleetFlow } from '../src/shp2Membership.js';
import { buildApsREvModel } from '../src/tariff.js';

const T = { timeout: 60_000 };
const { peakDrawFlows } = monitorMod;
const NOW = at(16, 30); // a Monday in winter: on-peak from 16:00 to 19:00
const CORES = [CORE, CORE2, CORE3];

/** The panel as the store has it, its three slots taking `watts` (below 0: they supply the house), its main drawing `grid`. */
const panel = (watts: Array<number | null>, grid: number | null, more: object = {}, own: object = {}) => ({
  sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: NOW, lastQuotaAtMs: NOW - 30_000, ...more,
  projection: { kind: 'shp2', gridWatt: grid, sourceWatts: watts, circuits: [{ ch: 1, watts: 1200 }], sources: CORES.map((sn, i) => ({ slot: i + 1, sn, isConnected: true, hwConnect: true })), ...own },
});
const MONTHS = 70 * 24 * 60 * MIN;
/** A Core: reporting, or silent with what it read last. */
const core = (n: number, sends: boolean, acInWatts: number, more: object = {}) => ({
  sn: CORES[n - 1], deviceName: `Core ${n}`, productName: 'DELTA Pro Ultra', online: sends, lastUpdated: sends ? NOW : NOW - MONTHS, contentChangedAtMs: sends ? NOW - 20_000 : NOW - MONTHS, ...more,
  projection: { kind: 'dpu', acInWatts, pvTotalWatts: 100 * n, totalInWatts: acInWatts, totalOutWatts: 0, packs: [] },
});
const map = (...d: Array<{ sn: string | undefined }>) => Object.fromEntries(d.map((x) => [x.sn, x])) as never;
const SILENT = [core(1, false, 0), core(2, false, 0), core(3, false, 0)];
const flows = (...d: Array<{ sn: string | undefined }>) => peakDrawFlows(map(...d), NOW);
const NOTHING = { acInW: 0, pvW: 0, slotIntakeW: 0, unreadCores: [], coreDraws: [] };

test('★★★ every Core silent: what the panel\'s slots take in is what goes into the batteries, and the Cores are named', () => {
  const f = flows(panel([6000, 6100, 5900], 19_050), ...SILENT);
  assert.deepEqual([f.slotIntakeW, f.unreadCores], [18_000, []], '★★★ 0 W was read of a charge at 18 kW');
  assert.equal(peak.attributeCores(f.coreDraws), 'Core 2 (6.1 kW), Core 1 (6.0 kW), Core 3 (5.9 kW)');
  assert.equal(peak.attributeCores(flows(panel([0, 6000, 0], 7000)).coreDraws), 'AC2 (6.0 kW)', 'a Core the list does not have is named by its slot');
});

test('★★★ the batteries supply the house, or stand idle: nothing', () => {
  for (const w of [[-960, -720, -900], [0, 0, 0]]) assert.deepEqual(flows(panel(w, 0), ...SILENT), NOTHING);
});

test('★★★ each Core once: one that reports counts by its own reading, not at its slot as well', () => {
  const d = [panel([6000, 6000, 0], 13_200), core(1, true, 5800), core(2, false, 7200), core(3, false, 7200)];
  const f = flows(...d), total = aggregateFleetFlow(map(...d));
  assert.equal(f.slotIntakeW, 6000, 'slot 2 alone');
  assert.deepEqual([f.acInW, f.pvW], [total.acIn, total.fleetPv], 'the Cores that report, as everywhere');
  assert.equal(f.coreDraws.reduce((s, c) => s + c.acInWatts, 0), f.acInW + f.slotIntakeW, 'the parts are the whole');
  assert.deepEqual(f.coreDraws.map((c) => [c.sn, c.label]), [[CORE, 'Core 1'], [CORE2, 'Core 2']], '★★ and what an offline Core read last names nobody: Core 3 takes nothing in');
  const bench = { ...core(1, true, 7000), sn: 'COREXXX00XXX0004', deviceName: 'Spare' }; // charged from a wall socket: the house's main does not see it
  assert.deepEqual(flows(...d, bench), f, 'nor does a Core that is in no slot');
});

test('★★ what the slots take beyond what the main draws came from another Core, not from the grid', () => {
  assert.equal(flows(panel([-3000, 4000, 0], 1900), ...SILENT).slotIntakeW, 1900);
  assert.equal(flows(panel([-3000, 4000, 0], -50), ...SILENT).slotIntakeW, 0);
});

test('★★★ a panel that is not read now says nothing of its slots, not even that it has ended', () => {
  const unread = { ...NOTHING, unreadCores: CORES };
  const W = [6000, 6000, 6000];
  for (const [what, more] of [
    ['listed offline', { online: false }], ['★★★ no body for six minutes, its online flag back a moment ago', { lastQuotaAtMs: NOW - 6 * MIN }], ['never one', { lastQuotaAtMs: undefined }],
    ['its last body served again', { contentStaleSinceMs: NOW - 10 * MIN }], ['a body that is an older one', { bodyOlder: true }], ['one that has been on show for long', { shownBodySinceMs: NOW - 20 * MIN }],
  ] as const) assert.deepEqual(flows(panel(W, 19_000, more), ...SILENT), unread, what);
  assert.equal(flows(panel(W, 19_000, { lastQuotaAtMs: NOW - 5 * MIN }), ...SILENT).slotIntakeW, 18_000, 'control: one of five minutes');
  assert.deepEqual(flows(panel(W, null), ...SILENT), unread, 'its main not in the body');
  assert.deepEqual(flows(panel([], 19_000), ...SILENT), unread, 'its slots not in the body');
  const one = flows(panel([6000, null, 0], 7000), ...SILENT);
  assert.deepEqual([one.slotIntakeW, one.unreadCores], [6000, [CORE2]], 'one of them');
  // …which matters only for Cores that do not report themselves.
  assert.deepEqual(flows(panel(W, 19_000, { online: false }), core(1, true, 0), core(2, true, 0), core(3, true, 0)).unreadCores, []);
});

test('★★★ a Core that the device list still calls online and that sends nothing any more counts at its slot, not by what it read last', () => {
  const frozen = (acInWatts: number, agoMs = 6 * MIN) => CORES.map((_, i) => core(i + 1, true, acInWatts, { contentChangedAtMs: NOW - agoMs }));
  const on = flows(panel([6000, 6100, 5900], 19_050), ...frozen(0));
  assert.deepEqual([on.acInW, on.slotIntakeW], [0, 18_000], '★★★ last read idle, and charging now: 0 W was read');
  const over = flows(panel([0, 0, 0], 900), ...frozen(6000));
  assert.deepEqual(over, NOTHING, '★★★ last read charging, and idle now: a notice would have stood on it');
  assert.deepEqual(flows(panel([0, 0, 0], 900), ...frozen(6000, 5 * MIN)).acInW, 18_000, 'control: what it read five minutes ago is its own reading');
  assert.deepEqual(flows(panel([6000, 6000, 6000], 19_000, { online: false }), ...frozen(6000)), { ...NOTHING, unreadCores: CORES }, 'and with the panel away as well nobody knows');
});

test('★ a home with no panel in the list: the Cores that are listed online are named and counted, as before', () => {
  const seen = { ...core(1, true, 5000), contentChangedAtMs: undefined };
  assert.deepEqual(flows(seen, core(2, false, 5000)), { acInW: 5000, pvW: 100, slotIntakeW: 0, unreadCores: [], coreDraws: [{ sn: CORE, label: 'Core 1', acInWatts: 5000 }] });
});

/* ───────────────────────────── the check ───────────────────────────── */

const TARIFF = buildApsREvModel({ confirmed: true, onPeak: { summer: 44, winter: 40 }, overnight: { summer: 12, winter: 12 } });
beforeEach(() => peak.resetPeakDrawOnset());
const draws = (...w: number[]) => w.map((acInWatts, i) => ({ sn: CORES[i], label: `Core ${i + 1}`, acInWatts }));
const check = (nowMs: number, more: object = {}) => peak.evaluatePeakDraw({
  nowMs, gridImportW: 0, panelLoadW: 1200, pvW: 0, slotIntakeW: 18_000, unreadCores: [], socPct: 60, reserveSocPct: 20, gridPresent: true, coreDraws: draws(6000, 6000, 6000), ...more,
}, TARIFF);
/** Nothing is read: of these Cores nobody knows what they take in. */
const gone = (...sns: string[]) => ({ slotIntakeW: 0, unreadCores: sns, coreDraws: [] });
const notice = (v: ReturnType<typeof check>, nowMs: number) => peak.peakGridDrawAlerts(v, nowMs)[0];

test('★★★ the slots\' intake is the charge: no house load is taken off it, and the guards are the ones of every charge', () => {
  check(NOW);
  const v = check(NOW + 10 * MIN);
  assert.deepEqual([v.active, v.gridToBatteryW, Math.round(v.centsPerHour!)], [true, 18_000, 720]);
  assert.equal(check(NOW + 11 * MIN, { gridImportW: 7000 }).gridToBatteryW, 18_000 + 5800, 'beside what the Cores that report take, the house\'s load off that');
  for (const [what, more] of [['below-reserve', { socPct: 29 }], ['outage', { gridPresent: false }]] as const) assert.equal(check(NOW + 12 * MIN, more).suppressed, what);
  assert.equal(check(at(19, 1)).suppressed, 'off-peak');
});

test('★★★ charging that can no longer be read stays on the list as it was last read, and says so; read again, it has gone on since it began; and on-peak ends it', () => {
  assert.equal(check(NOW, gone(...CORES)).unread, undefined, 'nothing was seen: nothing to keep');
  check(NOW);
  const seen = check(NOW + 10 * MIN), v = check(NOW + 12 * MIN, gone(...CORES));
  assert.equal(v.active, false, 'no write, and no cost, goes by it');
  assert.deepEqual(v.unread, { ...seen, readAtMs: NOW + 10 * MIN });
  const was = notice(seen, NOW + 10 * MIN);
  assert.deepEqual(notice(v, NOW + 40 * MIN), { ...was, detail: `This is the last reading: what the batteries take in cannot be read now, and whether the charging goes on is not known. ${was.detail}` },
    '★★★ off the list, it was "All clear" to the speakers after three minutes');
  assert.equal(check(NOW + 13 * MIN, { ...gone(...CORES), gridPresent: false }).unread?.readAtMs, NOW + 10 * MIN, 'nor is the grid known without the panel');
  const again = check(NOW + 30 * MIN);
  assert.deepEqual([again.active, again.heldForMs, again.unread], [true, 30 * MIN, undefined]);
  check(NOW + 31 * MIN, gone(...CORES));
  assert.equal(check(NOW + 32 * MIN, { slotIntakeW: 0, coreDraws: [] }).unread, undefined, 'read, and nothing goes in: over');
  assert.equal(check(NOW + 33 * MIN, gone(...CORES)).unread, undefined, '…and not seen again since');
  assert.equal(check(NOW + 34 * MIN).active, false, 'the next one is another');
  check(NOW + 35 * MIN);
  assert.equal(check(at(19, 1), gone(...CORES)).unread, undefined, 'the hour ends it');
});

test('★★★ only the Cores that took the power in keep it: one that did not is silent all the same', () => {
  const two = { slotIntakeW: 12_000, coreDraws: draws(6000, 6000, 0) };
  check(NOW, two); check(NOW + 10 * MIN, two);
  assert.equal(check(NOW + 11 * MIN, gone(CORE3)).unread, undefined, '★★ Core 3 took nothing in, and the other two are read as over');
  check(NOW + 12 * MIN, two); check(NOW + 22 * MIN, two);
  assert.ok(check(NOW + 23 * MIN, gone(CORE)).unread, 'Core 1 did');
  // Core 1 is not read, and Core 2 goes on: that is what the notice says now. Then Core 2 is read as over, and Core 1 is not read still.
  const second = check(NOW + 24 * MIN, { slotIntakeW: 6000, coreDraws: [draws(0, 6000)[1]], unreadCores: [CORE] });
  assert.deepEqual([second.active, second.gridToBatteryW, second.unread], [true, 6000, undefined]);
  assert.equal(check(NOW + 25 * MIN, gone(CORE)).unread?.gridToBatteryW, 6000, '★★ nobody has read Core 1 as over');
  assert.equal(check(NOW + 26 * MIN, { slotIntakeW: 0, coreDraws: [] }).unread, undefined);
});

test('★★ charging seen for less than its ten minutes and then not read: not on the list; read again after them, it is', () => {
  check(NOW);
  const v = check(NOW + 5 * MIN, gone(...CORES));
  assert.deepEqual([v.unread?.active, notice(v, NOW + 5 * MIN)], [false, undefined]);
  assert.deepEqual([check(NOW + 12 * MIN).active, check(NOW + 13 * MIN).heldForMs], [true, 13 * MIN]);
});

/* ───────────────────────────── the alert monitor ───────────────────────────── */

let rig: Rig | null = null;
const stop = () => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });
const ID = peak.PEAK_GRID_DRAW_ALERT_ID;

/** The house from 4:01 PM on, every Core silent: the add-on starts, and the minutes go by. What is pushed of the charge, by kind and minute. */
function house() {
  for (const k of ['NOTIFY_STATE_PATH', 'ALERT_ONSET_PATH', 'SHADOW_WITNESS_PATH']) { const f = process.env[k]!; if (existsSync(f)) unlinkSync(f); }
  const now = { chWatt: [6000, 6100, 5900], gridWatt: 19_050, panel: true };
  let n = 0, pushed: string[] = []; // no two bodies alike: one that comes again and again is a replay
  const feed = () => {
    rig!.store.setDeviceList(listed([[CORE, 0], [CORE2, 0], [CORE3, 0]], now.panel ? 1 : 0));
    if (now.panel) rig!.store.setDeviceQuota(PANEL, panelQuota({ pool: [60, 92_160], reserve: 20, chWatt: now.chWatt, gridWatt: now.gridWatt + (n++ % 9), cores: CORES }));
  };
  const about = () => rig!.pushes.filter((p) => /Charging the battery from the grid/.test(p.title)).map((p) => `${p.at.slice(6)} ${/Resolved/.test(p.title) ? 'Resolved' : 'charging'}`);
  return {
    now, feed,
    about: () => [...pushed, ...about()],
    /** The panel is read twenty seconds after the start, as the first poll brings it. */
    start: (m: number) => { holdClock(at(16, m)); rig = startRig({ analytics: async () => [] }); holdClock(at(16, m, 0, 20)); feed(); rig.store.markFirstPollSettled(); },
    /** The process ends, and all it kept in memory with it. */
    end: () => { pushed = [...pushed, ...about()]; stop(); peak.resetPeakDrawOnset(); },
    go: async (from: number, to: number) => { for (let m = from; m <= to; m++) { holdClock(at(16, m)); feed(); await rig!.passes(4); } },
    onList: () => rig!.store.get().alerts.find((x: { id: string }) => x.id === ID),
  };
}
const OVER = { chWatt: [-400, -400, -400], gridWatt: 0 };

test('★★★ THE CASE, through the alert monitor: every Core silent, the batteries charged at the on-peak rate: said after ten minutes; not "Resolved" while the panel is away; and once it is over', T, async () => {
  const h = house();
  h.start(1);
  await h.go(2, 11);
  assert.deepEqual([h.onList(), h.about()], [undefined, []], 'not before the ten minutes');
  await h.go(12, 14);
  assert.deepEqual(rig!.ids(/^peak-grid-draw/), [`${ID}/warning`], '★★★ nothing was said of it, at any rate, for as long as the Cores were silent');
  assert.equal(h.about().length, 1);
  assert.match(h.onList().detail, /^About 18\.0 kW of grid import has been going into the pack .* Drawing now: Core 2 \(6\.1 kW\), Core 1 \(6\.0 kW\), Core 3 \(5\.9 kW\)\./);
  // The panel drops out of the cloud for a quarter of an hour, in the middle of it.
  h.now.panel = false;
  await h.go(15, 29);
  assert.match(h.onList().detail, /^This is the last reading: .* About 18\.0 kW of grid import/, '★★★ still on the list, in words that say it is not read');
  assert.equal(h.about().length, 1, '★★★ "Resolved", of a charge that nobody could see');
  h.now.panel = true;
  await h.go(30, 33);
  assert.match(h.onList().detail, /^About 18\.0 kW/);
  assert.equal(h.about().length, 1, '★★ the same one, and no second push');
  Object.assign(h.now, OVER); // somebody switches it off
  await h.go(34, 40);
  assert.deepEqual([h.onList(), h.about().map((x) => x.slice(6))], [undefined, ['charging', 'Resolved']], 'control: read as over, it is');
  h.end();
});

test('★★★ the add-on restarts while it charges: no "Resolved", and no second push; the same with the panel away after the start; over in the meantime, or with the on-peak hours, it is "Resolved"', T, async () => {
  for (const [what, then, said, again, until] of [
    ['it goes on', {}, ['charging'], 15, 44],
    ['it goes on, and the panel is away for the first half hour', { panel: false }, ['charging'], 15, 44],
    ['it is over', OVER, ['charging', 'Resolved'], 15, 30],
    ['the hours end before the panel is read again', { panel: false }, ['charging', 'Resolved'], 174, 188], // 6:54 PM on
  ] as const) {
    const h = house();
    h.start(1);
    await h.go(2, 14);
    assert.equal(h.about().length, 1, `${what}: pushed before the restart`);
    h.end();
    Object.assign(h.now, then);
    h.now.panel = true;
    h.start(again); // the start itself reads the panel
    if ('panel' in then) h.now.panel = false;
    await h.go(again + 1, until);
    const held = rig!.logs.filter((l) => l.includes('orphan resolve HELD') && l.includes('(the charging goes on, or cannot be read now; not a recovery)')).length;
    h.now.panel = true;
    await h.go(until + 1, until + 4);
    assert.deepEqual(h.about().map((x) => x.slice(6)), said, `★★★ ${what}`);
    assert.equal(held, said.length === 1 ? 1 : 0, `${what}: and the log says why`);
    if (said.length === 1) assert.match(h.onList().detail, /^About 18\.0 kW/, what);
    h.end();
  }
});

/* ───────────────────────────── the house ───────────────────────────── */

test('★★★ on the speakers: the slots missing from the panel\'s body for some minutes is no end of it: said once, and no "All clear" in between', T, () => {
  const CHARGING: Partial<NightStep> = { chW: [6000, 6100, 5900], importW: 19_000 }, IDLE: Partial<NightStep> = { chW: [0, 0, 0], importW: 900 };
  const WHAT = [[/Charging the battery from the grid/, 'charging'], [/^All clear/, 'all clear']] as const;
  const dir = mkdtempSync(join(tmpdir(), 'ef-peak-house-'));
  try {
    const e = night({
      dir: beginAt(dir, Date.UTC(2026, 11, 22, 15 + 7, 55)), reserve: 10, env: { BROADCAST_MIN_SEVERITY: 'warning' }, // a Tuesday, 3:55 PM
      steps: [{ min: 10, pool: 60, cores: 'dark', slotCode: 0, ...IDLE }, { min: 20, ...CHARGING }, { min: 6, chW: null }, { min: 15, ...CHARGING }, { min: 10, ...IDLE }],
    });
    assert.deepEqual(e.unhandled, []);
    assert.deepEqual(e.heard.map((h) => WHAT.find(([re]) => re.test(h.words))?.[1] ?? h.words), ['charging', 'all clear'], '★★★ "All clear" after four minutes, and told again after six');
    assert.ok(e.heard[1].min > 51, `the all-clear is that of its end: ${e.heard[1].min}`);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
