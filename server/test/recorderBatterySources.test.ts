/**
 * v1.216.0 — Battery Energy from Grid / from Solar, driven through the REAL recorder (test/helpers/energyBridgePlant.ts).
 *
 * The two counters ride the windows the other lifetime counters book: the energy bridge's dark-slot windows, PV
 * Production's contributor windows (a reporting Core's solar from its own pv_total less its outputs) and Grid Import
 * (Home)'s window (a reporting Core's grid, its panel slot's AC intake). So they hold when those hold, book a merged window
 * once, book nothing from before their rows existed, and never step back. Each panel's slots together are held to the
 * panel main's import: intake above it is cut and never booked as solar. Test serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  loadPlant, near, MIN, PANEL, PANEL2, PANEL2_NAME, CORES, CORE4,
} from './helpers/energyBridgePlant.js';

const { Plant: PlantBase, cleanup } = await loadPlant('ef-battery-sources-');
/** v1.216.2 — the plant with the Cores' own output rows (ac_out, total_out) at 0 W, as the recorder's gate writes them with
 *  the other readings of a Core that reports: Battery Energy from Grid books no grid for a reporting slot whose Core has
 *  no total_out reading (review rv4-docs-2). A test of missing output rows sets them to null. */
class Plant extends PlantBase {
  override coreAcOut: number[] | null = [0, 0, 0];
  override coreTotalOut: number[] | null = [0, 0, 0];
}
const { BRIDGE_DWELL_MS } = await import('../src/energyBridge.js');
const { integrateWh } = await import('../src/aggregator.js');
test.after(cleanup);

type P = InstanceType<typeof Plant>;
const NIGHT = Date.parse('2026-12-12T01:00:00-07:00');
const DAY = Date.parse('2026-12-12T11:00:00-07:00');
const GRID_KEY = 'fleet_battery_from_grid_wh';
const SOLAR_KEY = 'fleet_battery_from_solar_wh';
const REPORTING_KEY = 'battery_sources_reporting_grid_wh';
const SERIALS = [PANEL, PANEL2, CORE4, ...CORES];

const row = (p: P, key: string): { wh: number; ts: number } | null =>
  (p.db.prepare('SELECT wh, last_integrated_ts AS ts FROM lifetime_totals WHERE metric_key = ?').get(key) as { wh: number; ts: number } | undefined) ?? null;
const lines = (p: P, from = 0): string[] => p.logs.slice(from).filter((l) => l.startsWith('battery sources:'));
const noSerials = (texts: string[]): void => {
  for (const t of texts) assert.ok(!SERIALS.some((sn) => t.includes(sn)), `a serial in: ${t}`);
};
const g = (p: P): number => p.sources().fromGrid ?? Number.NaN;
const s = (p: P): number => p.sources().fromSolar ?? Number.NaN;
/** The Cores report a night grid charge: each slot takes `w` from the panel, which imports it plus 400 W of house load. */
const reportingNightCharge = (p: P, w = 3_000): void => {
  p.sourceWatts = [w, w, w];
  p.coreAcIn = [w, w, w];
  p.gridHomeW = 3 * w + 400;
};
/** The Cores, dark, take a grid charge at their slots; the panel imports it plus 400 W. */
const darkNightCharge = (p: P, w = 2_000): void => {
  p.goDark([w, w, w]);
  p.gridHomeW = 3 * w + 400;
};
const triggerOn = (p: P, name: string, key: string): void => {
  for (const ev of ['INSERT', 'UPDATE']) {
    p.db.exec(`CREATE TRIGGER ${name}_${ev.toLowerCase()} BEFORE ${ev} ON lifetime_totals WHEN NEW.metric_key = '${key}' BEGIN SELECT RAISE(ABORT, 'injected ${name}'); END;`);
  }
};
const triggerOff = (p: P, name: string): void => {
  for (const ev of ['insert', 'update']) p.db.exec(`DROP TRIGGER IF EXISTS ${name}_${ev}`);
};

/* ── first run ─────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('R1/R13 ★★★ unknown until the plant has a panel; the first rollup with one writes 0/0 and books nothing of its window; each later window once', () => {
  const p = new Plant(NIGHT);
  const get = p.store.get;
  let noPanel = true;
  p.store.get = () => {
    const snap = get();
    if (noPanel) delete snap.devices[PANEL];
    return snap;
  };
  try {
    reportingNightCharge(p);
    p.run(20);
    assert.deepEqual(p.sources(), { fromGrid: null, fromSolar: null }, 'no panel: unknown, not 0 kWh');
    assert.equal(row(p, GRID_KEY), null, 'no row');
    assert.deepEqual(lines(p), []);
    noPanel = false;
    p.run(5);
    assert.deepEqual(p.sources(), { fromGrid: 0, fromSolar: 0 }, 'created at 0: the window’s 750 Wh of intake is not booked');
    assert.equal(lines(p).filter((l) => /count from 2026-12-12T08:25:00\.000Z, at 0 kWh each — no energy before this instant is booked$/.test(l)).length, 1);
    p.run(30);
    near(g(p), 6 * 750, 0.01, 'six windows of 3 × 3 kW, each once');
    assert.equal(s(p), 0, 'no solar at night');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'booked');
  } finally { p.close(); }
});

test('R1 ★★★ (critique: held first run) a first rollup inside a held bridge window does not create the rows: the merged window is not booked', () => {
  const p = new Plant(NIGHT);
  try {
    // The panel's last rows came 2 min before this process's first instant (its watermarks start there), and none since:
    // the bridge holds its first window.
    p.panelSamples(p.clock - 2 * MIN);
    darkNightCharge(p);
    p.panelStale = true;
    p.run(5);
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.held, true, 'precondition: the bridge held');
    assert.deepEqual(p.sources(), { fromGrid: null, fromSolar: null }, 'not created inside the hold');
    p.run(5, (_t, m) => { if (m === 1) p.panelStale = false; });
    assert.ok((p.rec.batteryLifetimeDebug().bridge.chargeWh ?? 0) > 500, 'precondition: the bridge booked the merged window');
    assert.deepEqual(p.sources(), { fromGrid: 0, fromSolar: 0 }, 'created at 0: none of the merged window, which began before the rows');
    p.run(10);
    near(g(p), 2 * 3 * 2_000 * 5 / 60, 0.5, 'the windows after creation');
  } finally { p.close(); }
});

/* ── dark slots ────────────────────────────────────────────────────────────────────────────────────────────────────── */

test('R6/R2 ★★★ night grid charge, Cores dark: from Solar 0 every window, from Grid = the bridge’s Battery Energy In; a held window books 0, then the merged window once', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    darkNightCharge(p);
    p.run(10);
    const b0 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    const g0 = g(p);
    p.run(30, () => assert.equal(s(p), 0, 'no solar at night'));
    const b1 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    near(g(p) - g0, b1 - b0, 0.01, 'from Grid = Battery Energy In bridged');
    near(g(p) - g0, 3 * 2_000 * 30 / 60, 0.5, 'three slots at 2 kW for 30 min');
    // A 6-min panel shadow across a rollup: no row in the next window, so it is held, then booked merged.
    p.run(5, (_t, m) => { p.panelStale = m === 5; });
    const g1 = g(p);
    p.run(5);
    assert.equal(p.rec.batteryLifetimeDebug().bridge.lastRollup?.held, true, 'precondition: held');
    near(g(p), g1, 1e-9, 'a held window books nothing');
    p.run(5, () => { p.panelStale = false; });
    near(g(p) - g1, 3 * 2_000 * 10 / 60, 0.5, 'the merged window, once');
    near(g(p) - g0, p.rec.batteryLifetimeDebug().bridge.chargeWh - b0, 0.01, 'still equal to the bridge');
    assert.equal(s(p), 0);
    assert.deepEqual(lines(p).filter((l) => !l.includes('count from')), [], 'nothing to report');
  } finally { p.close(); }
});

test('R3 ★★ a throwing bridge rollup books nothing for dark slots and says so once; the bridge’s merged window is booked when it books it', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    darkNightCharge(p);
    p.run(10);
    const b0 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    const g0 = g(p);
    triggerOn(p, 'bridge_boom', 'bridge_battery_charge_wh');
    p.run(15);
    near(g(p), g0, 1e-9, 'nothing booked while the bridge fails');
    assert.equal(p.logs.filter((l) => l.includes('energy bridge rollup failed') && l.endsWith("; Battery Energy from Grid / from Solar book nothing for dark slots meanwhile, and from Grid books no reporting Core's intake until a bridge rollup succeeds, then that span once")).length, 1, 'one line');
    triggerOff(p, 'bridge_boom');
    p.run(5);
    near(g(p) - g0, p.rec.batteryLifetimeDebug().bridge.chargeWh - b0, 0.01, 'what the bridge booked, once');
  } finally { p.close(); }
});

test('R4 ★★ a graceful restart mid-charge books each window once', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    darkNightCharge(p);
    p.run(10);
    const g0 = g(p);
    p.run(12);
    p.restart(); // close(): a final rollup at minute 12
    p.run(18);
    p.rec.rollupLifetime();
    near(g(p) - g0, 3 * 2_000 * 30 / 60, 0.5, 'thirty minutes at 6 kW, once');
  } finally { p.close(); }
});

test('R5 ★★ a period an older release ran (rows left behind) is not booked on return: the next window is its own', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const left = row(p, GRID_KEY)!;
    const leftSolar = row(p, SOLAR_KEY)!;
    const leftReporting = row(p, REPORTING_KEY)!;
    assert.equal(leftReporting.ts, left.ts, 'precondition: the reporting grid\'s watermark is written with the rows');
    p.run(120); // the older release: the other counters advance; it does not know these rows
    p.putLifetime(GRID_KEY, left.wh, left.ts);
    p.putLifetime(SOLAR_KEY, leftSolar.wh, leftSolar.ts);
    p.putLifetime(REPORTING_KEY, leftReporting.wh, leftReporting.ts);
    p.run(5);
    near(row(p, GRID_KEY)!.wh - left.wh, 750, 0.01, 'one window, not two hours');
  } finally { p.close(); }
});

/** Review rv4 P1: R5's older release runs two hours and stops 20 s after its last rollup; this release's first rollup comes
 *  90 s later (a restart and the 30 s first-rollup delay) with no panel row yet, so Grid Import (Home) holds it. Its write
 *  must not erase that the rows fell behind: the next booking rollup starts where the return did. */
const downgradeThenHeldReturn = (dark: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    if (dark) darkNightCharge(p); else reportingNightCharge(p);
    p.run(10);
    const left = row(p, GRID_KEY)!;
    const leftSolar = row(p, SOLAR_KEY)!;
    const leftReporting = row(p, REPORTING_KEY)!;
    p.run(120); // the older release: the other counters advance; it does not know these rows or their records
    p.clock += 20_000;
    p.restart(); // its graceful stop: a final rollup
    p.putLifetime(GRID_KEY, left.wh, left.ts);
    p.putLifetime(SOLAR_KEY, leftSolar.wh, leftSolar.ts);
    p.putLifetime(REPORTING_KEY, leftReporting.wh, leftReporting.ts);
    p.db.exec('DELETE FROM battery_sources_spans; DELETE FROM battery_sources_booked;');
    const back = p.clock;
    const gi0 = p.totals().gridImport;
    p.clock += 90_000;
    p.rec.rollupLifetime();
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts < p.clock, 'precondition: Grid Import (Home) held the first rollup after the return');
    p.run(10);
    const booked = row(p, GRID_KEY)!.wh - left.wh;
    near(booked, ((dark ? 6_000 : 9_000) * (p.clock - back)) / 3_600_000, 0.5, 'the windows since the return, once; not the older release\'s two hours');
    if (dark) assert.ok(booked <= p.totals().gridImport - gi0 + 0.5, 'no more than Grid to Battery Charge since the return');
  } finally { p.close(); }
};

test('R5b ★★★ (review rv4 P1) the older release\'s period is not booked when Grid Import (Home) holds the first rollup after the return: Cores reporting', () => {
  downgradeThenHeldReturn(false);
});

test('R5b ★★★ (review rv4 P1) the same with the Cores dark: from Grid stays within Grid to Battery Charge since the return', () => {
  downgradeThenHeldReturn(true);
});

test('R7/R15 ★★★ a refused daylight window with slot intake books 0/0 (its intake is not grid); the slot logs one open and one close line', () => {
  const p = new Plant(Date.parse('2026-12-11T09:00:00-07:00'));
  try {
    p.darkAtFirstSight();
    p.frozenProjection = false;
    p.pct = [40, 40, 40];
    p.gridHomeW = 5_000;
    p.panelSamples(p.clock);
    p.rec.rollupLifetime();
    const stored = { wh: 0 };
    let steps = 0;
    const day = (minutes: number, jump: number): void => {
      p.sourceWatts = [500, 500, 500]; // 500 W into each slot from the panel
      p.pvW = [2_500, 2_500, 2_500];
      p.run(minutes, (_t, m) => {
        stored.wh += (2_500 + 500) / 60;
        if (m <= 3) steps += jump;
        p.pct = CORES.map(() => 40 + Math.floor(stored.wh / 307.2) + steps);
      });
    };
    day(40, 0);
    const g0 = g(p);
    const s0 = s(p);
    assert.ok(g0 > 0, 'precondition: intake booked as grid before');
    const n0 = p.logs.length;
    day(5, 4);
    const r = p.rec.batteryLifetimeDebug().bridge.lastRollup;
    assert.equal(r?.slots[0].basis, 'unbridgeable', 'precondition: refused');
    assert.ok((r?.slots[0].acInWh ?? 0) > 40, `precondition: the refused window carries intake (${r?.slots[0].acInWh})`);
    near(g(p), g0, 1e-9, 'no grid booked for the refused window');
    near(s(p), s0, 1e-9, 'no solar either');
    const open = lines(p, n0).filter((l) => l.includes('the energy bridge booked nothing for its window'));
    assert.deepEqual(open.map((l) => l.replace(/ \(.*\):/, ' (…):')), [1, 2, 3].map((n) => `battery sources: slot ${n} — the energy bridge booked nothing for its window (…): Battery Energy from Grid and from Solar book nothing for the slot while that lasts`));
    const n1 = p.logs.length;
    day(10, 0);
    assert.ok(g(p) > g0, 'booked again');
    assert.deepEqual(lines(p, n1).filter((l) => l.includes('books the slot again')), [1, 2, 3].map((n) => `battery sources: slot ${n} — the energy bridge books the slot again; 1 rollup(s) booked nothing for it`));
    noSerials(lines(p));
  } finally { p.close(); }
});

test('R8 ★★ two panels: each panel’s slots are held to its own main’s import', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 0 };
    p.establishHeld();
    darkNightCharge(p); // house: 3 × 2 kW in, main 6.4 kW
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000, gridW: 400 }; // garage: 1 kW in, main 400 W
    p.run(10);
    const g0 = g(p);
    const n0 = p.logs.length;
    p.run(30);
    near(g(p) - g0, (3 * 2_000 + 400) * 30 / 60, 0.5, 'the house’s intake whole; the garage’s held to its main');
    const cut = lines(p, n0).filter((l) => l.includes('exceeds the panel’s grid import') || l.includes("exceeds the panel's grid import"));
    assert.equal(cut.length, 0, 'opened before: no new line while it lasts');
    const all = lines(p).filter((l) => l.includes("exceeds the panel's grid import"));
    assert.equal(all.length, 1, 'one open line');
    assert.ok(all[0].startsWith(`battery sources: ${PANEL2_NAME} — `), all[0]);
    const dbg = p.rec.batteryLifetimeDebug().batterySources!;
    assert.deepEqual(dbg.panels.map((x) => [x.label, x.cutWh > 0]).sort(), [[PANEL2_NAME, true], ['Smart Home Panel 2', false]].sort());
    noSerials([JSON.stringify(dbg), ...lines(p)]);
  } finally { p.close(); }
});

test('★★★ (critique 1) a reporting Core listed by two panels (one list stale) counts its grid once, at the fresh panel’s slot', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    // The garage panel's source list still names slot 1's Core, and its meter reads the same intake.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 3_000, pct: 50, gridW: 3_400, sn: CORES[0], staleMs: 400_000 };
    p.run(10);
    const g0 = g(p);
    p.run(30);
    near(g(p) - g0, 3 * 3_000 * 30 / 60, 0.5, 'three slots, not four');
    assert.deepEqual(p.rec.batteryLifetimeDebug().batterySources?.panels.map((x) => x.label), ['Smart Home Panel 2'], 'the house panel’s listing only');
  } finally { p.close(); }
});

test('R9/M13 ★★★ dark → reporting (minute 2) and reporting → dark: each slot’s intake is booked exactly once across both hand-offs', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    darkNightCharge(p);
    p.coreAcIn = [2_000, 2_000, 2_000];
    p.run(10);
    const g0 = g(p);
    // Back at minute 2 of a window: the Cores report from there.
    p.run(5, (t, m) => { if (m === 2) { p.setOnline(true, CORES, t); } });
    p.run(10);
    // Dark again at minute 3 of a window: inside the dwell at the next rollup, bridged at the one after.
    p.run(15, (t, m) => { if (m === 3) p.setOnline(false, CORES, t); });
    assert.ok(BRIDGE_DWELL_MS < 15 * MIN);
    p.run(10);
    near(g(p) - g0, 3 * 2_000 * 40 / 60, 0.5, 'forty minutes at 6 kW, once');
  } finally { p.close(); }
});

test('R10 ★★★ (critique 5) a Core inside the dwell: its solar stops at its last reading, though PV Production still counts its held value', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [2_000, 2_000, 2_000];
    p.coreAcOut = [0, 0, 0];
    p.coreTotalOut = [0, 0, 0];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    const s0 = s(p);
    const pv0 = p.read().pv;
    // Dark at minute 3: the rollup at minute 5 is inside the 3-min dwell.
    p.run(5, (t, m) => { if (m === 3) p.setOnline(false, CORES, t); });
    const pvAdded = p.read().pv - pv0;
    near(pvAdded, 3 * 2_000 * 5 / 60, 1, 'precondition: PV Production counts the held value to the rollup');
    near(s(p) - s0, 3 * 2_000 * 3 / 60, 1, 'solar to the last reading only');
  } finally { p.close(); }
});

test('R11 ★★ own window: the slot unreadable, the Cores’ own meters count: no grid booked, its line logged once per slot', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.coreBatW = [-2_000, -2_000, -2_000];
    p.run(5);
    darkNightCharge(p);
    p.run(30);
    const g0 = g(p);
    p.panelStale = true;
    p.run(30, (t) => { p.mqttWhileOffline(); for (const sn of CORES) p.ownRows(sn, t); });
    const last = p.rec.batteryLifetimeDebug().bridge.lastRollup;
    assert.equal(last?.slots[0].own, true, 'precondition: the Cores’ own meters stand in');
    near(g(p), g0, 1e-9, 'no grid: the slot’s intake is not metered');
    assert.equal(s(p), 0, 'and no solar at night');
    assert.equal(lines(p).filter((l) => l.includes('no slot reading, its Core’s own meters count') || l.includes("no slot reading, its Core's own meters count")).length, 3, 'one line a slot');
    assert.deepEqual(lines(p).filter((l) => l.includes('the energy bridge booked nothing for its window')), [], 'an own window is not also a window booked by no one');
  } finally { p.close(); }
});

test('R12 ★★ a restored older database never steps the published value back (the emit high-water file kept)', () => {
  const p = new Plant(NIGHT);
  const snap = join(tmpdir(), `bsrc-restore-${process.pid}.db`);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    p.db.exec(`VACUUM INTO '${snap}'`);
    p.run(30);
    const before = g(p);
    p.rec.close();
    p.db.close();
    const dbPath = process.env.DB_PATH as string;
    for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) rmSync(f, { force: true });
    copyFileSync(snap, dbPath);
    p.open();
    assert.ok(g(p) >= before, `${g(p)} ≥ ${before}`);
    p.run(10); // read() asserts it never decreases
    assert.ok(g(p) >= before);
  } finally { p.close(); rmSync(snap, { force: true }); }
});

test('R14 ★★★ the two rows commit together: a failed write advances neither and is logged once', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [1_000, 1_000, 1_000];
    p.coreAcOut = [0, 0, 0];
    p.sourceWatts = [500, 500, 500];
    p.gridHomeW = 2_000;
    p.establishHeld();
    p.run(10);
    const gr = row(p, GRID_KEY)!;
    const sr = row(p, SOLAR_KEY)!;
    triggerOn(p, 'solar_boom', SOLAR_KEY);
    p.run(15);
    assert.deepEqual(row(p, GRID_KEY), gr, 'from Grid did not advance');
    assert.deepEqual(row(p, SOLAR_KEY), sr, 'nor from Solar');
    assert.equal(row(p, REPORTING_KEY)!.ts, gr.ts, 'nor the reporting grid\'s watermark');
    assert.equal(lines(p).filter((l) => l.startsWith('battery sources: the write failed (') && l.endsWith('— neither Battery Energy from Grid nor from Solar advanced; this window is not booked')).length, 1, 'once');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'failed');
    triggerOff(p, 'solar_boom');
    p.run(5);
    near(row(p, GRID_KEY)!.wh - gr.wh, 3 * 500 * 5 / 60, 0.01, 'the next window only');
    near(row(p, SOLAR_KEY)!.wh - sr.wh, 3 * 1_000 * 5 / 60, 0.01, 'and from Solar');
  } finally { p.close(); }
});

test('R16 ★★ a 0-valued row still publishes 0 after a restart (keyed on the row, not its value)', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.run(10);
    assert.deepEqual(p.sources(), { fromGrid: 0, fromSolar: 0 });
    p.restart();
    assert.deepEqual(p.sources(), { fromGrid: 0, fromSolar: 0 }, 'known, before any rollup of the new process');
  } finally { p.close(); }
});

/* ── reporting Cores ───────────────────────────────────────────────────────────────────────────────────────────────── */

test('★★★ (critique 2) a panel shadow while the Cores report a night charge: from Grid holds with Grid Import (Home) and books the merged window with it', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const ratio = 9_000 / 9_400;
    /** One rollup window; `stale(m)`: no panel row at minute m. The two rows move together, window by window. */
    const win = (stale: (m: number) => boolean): void => {
      const gh0 = row(p, 'fleet_grid_home_wh')!.wh;
      const w0 = row(p, GRID_KEY)!.wh;
      p.run(5, (_t, m) => { p.panelStale = stale(m); });
      near(row(p, GRID_KEY)!.wh - w0, (row(p, 'fleet_grid_home_wh')!.wh - gh0) * ratio, 0.01, `level with Grid Import (Home) at ${new Date(p.clock).toISOString()}`);
    };
    const g0 = row(p, GRID_KEY)!.wh;
    const n0 = p.logs.length;
    // A 9-min shadow (rows 10 min apart): the rollup inside it holds, the next books the merged window.
    win((m) => m >= 3);
    const held = row(p, GRID_KEY)!.wh;
    win(() => true);
    near(row(p, GRID_KEY)!.wh, held, 1e-9, 'held with Grid Import (Home)');
    win((m) => m < 2);
    near(row(p, GRID_KEY)!.wh - g0, 3 * 3_000 * 15 / 60, 0.01, 'none of it lost');
    // A 12-min shadow (rows 13 min apart, past the integrator's 10 min): both lose the same span.
    win(() => false);
    assert.deepEqual(lines(p, n0), [], 'nothing reported: a held window is not an unmetered slot');
    win((m) => m >= 3);
    win(() => true);
    win((m) => m < 5);
    win(() => false);
    // The window the integrator cannot bridge books nothing for either, and says so for the slots.
    assert.deepEqual(lines(p, n0), [
      ...[1, 2, 3].map((n) => `battery sources: slot ${n} — no slot reading over the window while its Core reports: no grid is booked for it while that lasts`),
      ...[1, 2, 3].map((n) => `battery sources: slot ${n} — the slot is metered again; 1 rollup(s) booked no grid for it`),
    ]);
  } finally { p.close(); }
});

test('★★★ (critique 3) heartbeat-spaced output rows (every 5 min, offset): from Solar = ∫(pv − out), no span reported without an output', () => {
  const p = new Plant(DAY);
  try {
    p.coreAcOut = null; // the output rows are written by hand below
    p.coreTotalOut = null;
    p.corePv = [2_000, 2_000, 2_000];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    const s0 = s(p);
    const n0 = p.logs.length;
    p.run(30, (t, m) => {
      if (m % 5 !== 2) return;
      for (const sn of CORES) { p.sample(sn, 'ac_out', 300, t); p.sample(sn, 'total_out', 400, t); }
    });
    // The first window has no output row before minute 2 (none were written before): 28 of 30 minutes.
    near(s(p) - s0, 3 * (2_000 - 400) * 28 / 60, 0.5, 'held from the row before each window');
    const n1 = p.logs.length;
    p.run(30, (t, m) => {
      if (m % 5 !== 2) return;
      for (const sn of CORES) { p.sample(sn, 'ac_out', 300, t); p.sample(sn, 'total_out', 400, t); }
    });
    near(s(p) - s0, 3 * (2_000 - 400) * 58 / 60, 0.5, 'every minute after the first row');
    assert.deepEqual(lines(p, n1), [], 'no span without an output reading');
    assert.equal(lines(p).filter((l) => l.includes('PV with no output reading')).length, 3, 'opened once a slot, before any output row');
    assert.equal(lines(p, n0).filter((l) => l.includes("its Core's output readings are back")).length, 3, 'closed once the rows arrive');
  } finally { p.close(); }
});

test('★★★ (critique 6) mid-day, one Core exports its PV across the panel to another: the intake above the main’s import is cut from grid and never booked as solar', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [2_000, 1_000, 0];
    p.coreAcOut = [2_000, 0, 0];
    p.coreTotalOut = [2_000, 0, 0];
    p.sourceWatts = [-2_000, 1_500, 0]; // slot 1 exports 2 kW; slot 2 takes 1.5 kW of it
    p.gridHomeW = 0;
    p.establishHeld();
    p.run(5);
    const g0 = g(p);
    const s0 = s(p);
    const n0 = p.logs.length;
    p.run(30);
    near(g(p) - g0, 0, 1e-9, 'no grid: the main imported nothing');
    near(s(p) - s0, 1_000 * 30 / 60, 0.01, 'slot 2’s own PV only: the exported PV it took in is not solar');
    const cut = lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import"));
    assert.equal(cut.length, 0, 'already open');
    const open = lines(p).filter((l) => l.includes("exceeds the panel's grid import"));
    assert.equal(open.length, 1);
    assert.ok(open[0].startsWith('battery sources: the panel — the slots\' grid before the check (0.125 kWh) exceeds the panel\'s grid import (0.000 kWh) this rollup: 0.125 kWh is cut from Battery Energy from Grid and not booked as solar'), open[0]);
    assert.ok(open[0].endsWith(`; 0.125 kWh cut over 1 rollup(s) since ${new Date(DAY + 5 * MIN + 5 * MIN).toISOString()}`), open[0]);
    // v1.216.6 — the line names no single cause: on 2026-12-15 a cut came at night with every Core charging (a timing step).
    assert.ok(open[0].includes(" (the readings do not say from where: energy from another Core or solar crossing the panel, a step in the charge that the slots and the main read at different moments, or, after a failed write, a dark slot's own grid; the dark slots' output solar served: "), open[0]);
    const dbg = p.rec.batteryLifetimeDebug().batterySources!;
    near(dbg.panels[0].cutWh, 125, 0.01, 'the cut on the endpoint');
    assert.equal(dbg.episodes.filter((e) => e.kind === 'cut').length, 1);
  } finally { p.close(); }
});

test('★★ reporting daylight: from Solar = ∫ max(0, pv − max(ac_out, total_out)); a Core with no output reading books none of its PV and says so', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [2_000, 2_000, 2_000];
    p.coreAcOut = [500, 500, 500];
    p.coreTotalOut = [600, 600, 600];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    const s0 = s(p);
    const pv0 = p.read().pv;
    p.run(30);
    near(s(p) - s0, 3 * 1_400 * 30 / 60, 0.01, 'the larger output subtracted');
    assert.ok(s(p) - s0 <= p.read().pv - pv0, 'never above PV Production');
    p.coreAcOut = null;
    p.coreTotalOut = null;
    const s1 = s(p);
    const n0 = p.logs.length;
    p.run(30);
    near(s(p), s1, 3 * 2_000 * 10 / 60 + 0.01, 'the last output rows count for less than 10 min, then nothing');
    assert.equal(lines(p, n0).filter((l) => /^battery sources: slot \d — PV with no output reading of its Core's own for \d+ min: that PV is not booked as solar while that lasts$/.test(l)).length, 3);
    noSerials(lines(p));
  } finally { p.close(); }
});

test('★★ (critique 2) a panel that is not projected: the reporting Cores’ solar is still booked from their own meters; no grid, said once', () => {
  const p = new Plant(DAY);
  const get = p.store.get;
  let unprojected = false;
  p.store.get = () => {
    const snap = get();
    if (unprojected) snap.devices[PANEL] = { ...snap.devices[PANEL], projection: undefined };
    return snap;
  };
  try {
    p.corePv = [1_500, 1_500, 1_500];
    p.coreAcOut = [0, 0, 0];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    unprojected = true;
    const s0 = s(p);
    const g0 = g(p);
    p.run(30);
    near(s(p) - s0, 3 * 1_500 * 30 / 60, 0.01, 'solar from the Cores’ own meters');
    near(g(p), g0, 1e-9, 'no slot: no grid');
    assert.deepEqual(lines(p).filter((l) => l.includes('not listed at a panel slot')), [
      'battery sources: 3 Core(s) whose PV is counted are not listed at a panel slot: their solar is booked from their own meters, and no grid is booked for them while that lasts',
    ]);
  } finally { p.close(); }
});

test('R8b ★★ a panel with no reading of its main: its slots’ intake is booked without the check, and that is said once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 }; // no grid_home_w series
    p.establishHeld();
    darkNightCharge(p);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    const g0 = g(p);
    p.run(30);
    near(g(p) - g0, (3 * 2_000 + 1_000) * 30 / 60, 0.5, 'nothing cut where nothing was read');
    const skipped = lines(p).filter((l) => l.includes("no reading of the panel's grid import"));
    assert.equal(skipped.length, 1);
    assert.ok(skipped[0].startsWith(`battery sources: ${PANEL2_NAME} — `), skipped[0]);
    assert.deepEqual(p.rec.batteryLifetimeDebug().batterySources?.panels.filter((x) => x.skipped).map((x) => [x.label, x.panelGridWh]), [[PANEL2_NAME, null]]);
  } finally { p.close(); }
});

test('★★ (review F5) a Core not yet in Battery Energy In’s set books neither grid nor solar: the charge by source follows the packs that count', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [0, 0, 0];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    const s0 = s(p);
    const g0 = g(p);
    const in0 = p.totals().chg;
    // A fourth Core joins on a second panel, reporting 1.2 kW of solar into its battery while its slot takes 1.2 kW from the
    // panel; the pool's set takes it in only once the change has held.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 1_200, pct: 50, gridW: 1_600 };
    // Its own output rows too (v1.216.2: a reporting slot whose Core has no total_out reading books no grid, so without one
    // the slot's grid would be 0 whether or not the set takes it in).
    p.run(5, (t) => { p.sample(CORE4, 'pv_total', 1_200, t); p.sample(CORE4, 'ac_in', 1_200, t); p.sample(CORE4, 'ac_out', 0, t); p.sample(CORE4, 'total_out', 0, t); });
    near(p.totals().chg, in0, 1e-9, 'precondition: Battery Energy In does not count its packs yet');
    near(s(p), s0, 1e-9, 'no solar before its packs are counted');
    near(g(p), g0, 1e-9, 'no grid either');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.reporting.gridWh, 0, 'its slot is not taken in');
  } finally { p.close(); }
});

/* ── review F1/F3: the bridge's watermark and Grid Import (Home)'s diverge ────────────────────────────────────────────── */

/** The second panel stalls from the last minute of the next window: its rows stop, its reading dates from then. */
const stallSecondAtWindowEnd = (p: P): void => {
  p.run(5, (t, m) => { if (m === 5) p.second = { ...p.second!, stalledAt: t }; });
};
const unstallSecond = (p: P): void => { p.second = { ...p.second!, stalledAt: undefined }; };
const bridgeHeld = (p: P): boolean => p.rec.batteryLifetimeDebug().bridge.lastRollup?.held === true;

/** F1 P1: the house Cores report a 3 × 3 kW night charge; the garage panel (no main series) meters its dark Core at 1 kW.
 *  The garage stalls, so the bridge holds while Grid Import (Home) advances; house slot 1's Core goes dark at minute 3,
 *  inside the dwell at that rollup and bridged at the next. `restartAtHold`: a graceful restart right after the held rollup. */
const bridgeHeldWhileGridImportAdvances = (restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (t, m) => { if (m === 3) p.setOnline(false, [CORES[0]], t); });
    assert.ok(bridgeHeld(p), 'precondition: the bridge held its window');
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts > gh0.ts, 'precondition: Grid Import (Home) advanced');
    const gHeld = g(p);
    const heldDbg = p.rec.batteryLifetimeDebug().batterySources?.reporting;
    if (restartAtHold) p.restart();
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    assert.ok(!bridgeHeld(p), 'precondition: the bridge booked its merged window');
    const slot1 = p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.find((w) => w.slot === 1 && w.panelSn === PANEL);
    assert.ok(slot1 && slot1.sinceMs === g0Window(p, 2) + 3 * MIN, `precondition: the bridge's window for slot 1 starts at its dark instant (${slot1?.sinceMs})`);
    // Truth over the 10 min: house slots 2 and 3 at 3 kW, slot 1 at 3 kW (reporting to its dark instant, dark after), the
    // garage's 1 kW (no main: not capped). Each instant once.
    near(g(p) - g0, (3 * 3_000 + 1_000) * 10 / 60, 0.5, 'every slot\'s intake over the two windows, once');
    near(gHeld, g0, 1e-9, 'nothing booked at the held rollup');
    assert.deepEqual([heldDbg?.gridWh, heldDbg?.gridSinceMs], [null, null], 'the reporting grid held with the bridge');
  } finally { p.close(); }
};
/** The start of the window `back` rollups before the plant's clock. */
const g0Window = (p: P, back: number): number => p.clock - back * 5 * MIN;

test('★★★ (review F1) the bridge holds while Grid Import (Home) advances, a Core going dark inside: each slot\'s intake is booked once', () => {
  bridgeHeldWhileGridImportAdvances(false);
});

test('★★★ (review F1) the same across a graceful restart at the held rollup: the reporting grid\'s watermark is kept', () => {
  bridgeHeldWhileGridImportAdvances(true);
});

/** F1 P2: the house Cores, dark, take 3 × 2 kW; the garage panel (with a main series) stalls, so Grid Import (Home) holds
 *  while the bridge books the house slots; the Cores report again at minute 2 of the next window. `restartAtHold`: a
 *  graceful restart right after the held rollup (the bridge's spans are then read back from battery_sources_spans). */
const gridImportHeldWhileBridgeBooks = (restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    darkNightCharge(p);
    p.coreAcIn = [2_000, 2_000, 2_000];
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5);
    assert.ok(!bridgeHeld(p), 'precondition: the bridge booked the house slots');
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    // v1.216.2 (review rv4-cap-1): the dark grid waits for Grid Import (Home), whose import over the same span caps it.
    near(g(p), g0, 1e-9, 'nothing booked at the held rollup');
    near(p.rec.batteryLifetimeDebug().batterySources?.heldGridWh ?? Number.NaN, 3 * 2_000 * 5 / 60, 0.5, 'the bridge\'s window is held for Grid Import (Home)');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.reporting.gridWh, null, 'the reporting grid held with Grid Import (Home)');
    if (restartAtHold) p.restart();
    p.run(5, (t, m) => { if (m === 1) unstallSecond(p); if (m === 2) p.setOnline(true, CORES, t); });
    p.run(5);
    near(g(p) - g0, 3 * 2_000 * 15 / 60, 0.5, 'fifteen minutes at 6 kW, once: the window the bridge booked is not booked again');
  } finally { p.close(); }
};

test('★★★ (review F1) Grid Import (Home) holds while the bridge books the dark slots, then the Cores report: each slot\'s intake is booked once', () => {
  gridImportHeldWhileBridgeBooks(false);
});

test('★★★ (review F1) the same across a graceful restart at the held rollup: the bridge\'s last windows are read back', () => {
  gridImportHeldWhileBridgeBooks(true);
});

test('★★★ (review F3) the Cores report on the house panel while the garage panel (with a main) stalls: from Grid books 0 at the held rollup, then the slots\' intake once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5);
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    near(g(p), g0, 1e-9, 'held with it: the house slots\' rows are there, but their window is booked once, merged');
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    p.run(5);
    near(g(p) - g0, 3 * 3_000 * 15 / 60, 0.5, 'fifteen minutes at 9 kW, once');
  } finally { p.close(); }
});

/* ── re-review N1/N1b: a Core goes dark while Grid Import (Home) holds and the bridge advances ─────────────────────────── */

/** N1/N1b: the house Cores report a 3 × 3 kW night charge; the garage panel (with a main series) stalls, so Grid Import
 *  (Home) holds while the bridge advances, and the reporting grid's watermark falls a window behind the bridge's. House
 *  slot 1's Core goes dark at minute `darkAt` of that window: at minute 2 the bridge takes it over at the held rollup (its
 *  window starts at the dark instant, after the reporting watermark); at minute 4 it is inside the dwell there (no bridge
 *  window for it), and the bridge's window at the next rollup starts at the bridge's watermark, after its dark instant.
 *  It reports again at minute 7 of the third window after. `restartAtHold`: a graceful restart right after the held
 *  rollup (the bridge's spans are read back from battery_sources_spans). Truth: 3 × 3 kW throughout, each instant once. */
const coreDarkWhileGridImportHeld = (darkAt: number, restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const t0 = p.clock;
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (t, m) => { if (m === darkAt) p.setOnline(false, [CORES[0]], t); });
    assert.ok(!bridgeHeld(p), 'precondition: the bridge advanced');
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    const slot1At = (): { sinceMs: number } | undefined => p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.find((w) => w.slot === 1 && w.panelSn === PANEL);
    const bridgedAtHold = darkAt * MIN + BRIDGE_DWELL_MS <= 5 * MIN;
    if (bridgedAtHold) assert.equal(slot1At()?.sinceMs, t0 + darkAt * MIN, 'precondition: the bridge\'s window for slot 1 starts at its dark instant');
    else assert.equal(slot1At(), undefined, 'precondition: slot 1\'s Core is inside the dwell at the held rollup');
    near(g(p), g0, 1e-9, 'nothing booked at the held rollup (v1.216.2: the dark grid waits for Grid Import (Home))');
    near(p.rec.batteryLifetimeDebug().batterySources?.heldGridWh ?? Number.NaN, bridgedAtHold ? 3_000 * (5 - darkAt) / 60 : 0, 0.5, 'held: the bridge\'s window only');
    if (restartAtHold) p.restart();
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    assert.equal(slot1At()?.sinceMs, t0 + 5 * MIN, 'precondition: the bridge\'s next window for slot 1 starts at its watermark');
    assert.ok((p.rec.batteryLifetimeDebug().batterySources?.reporting.gridWh ?? 0) > 0, 'precondition: the reporting grid booked');
    near(g(p) - g0, 3 * 3_000 * 10 / 60, 0.5, 'ten minutes at 9 kW, once: slot 1 up to the bridge\'s first window, then the bridge\'s');
    p.run(15, (t, m) => { if (m === 7) p.setOnline(true, [CORES[0]], t); });
    near(g(p) - g0, 3 * 3_000 * 25 / 60, 0.5, 'and once more across the hand-back: nothing lost, nothing twice');
  } finally { p.close(); }
};

test('★★★ (re-review N1) Grid Import (Home) holds, the bridge takes a Core over at its dark instant inside the held window: the span before it is booked once', () => {
  coreDarkWhileGridImportHeld(2, false);
});

test('★★★ (re-review N1) the same across a graceful restart at the held rollup: the bridge\'s window is read back and only it is left out', () => {
  coreDarkWhileGridImportHeld(2, true);
});

test('★★★ (re-review N1b) Grid Import (Home) holds while a Core is inside the dwell: its intake from its dark instant to the bridge\'s window is booked once', () => {
  coreDarkWhileGridImportHeld(4, false);
});

test('★★★ (re-review N1b) the same across a graceful restart at the held rollup', () => {
  coreDarkWhileGridImportHeld(4, true);
});

test('★★★ (re-review N1) a Core first seen dark after a restart at the held rollup (no dark instant known): its intake while it reported is booked once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const t0 = p.clock;
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5);
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    near(g(p), g0, 1e-9, 'held with it');
    p.restart();
    // Listed offline at the restarted process's first sight, with no transition: the bridge takes it over at once, from
    // its own watermark (the held rollup), and no dark instant cuts the Core's own figures.
    p.online[CORES[0]] = false;
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    const slot1 = p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.find((w) => w.slot === 1 && w.panelSn === PANEL);
    assert.equal(slot1?.sinceMs, t0 + 5 * MIN, 'precondition: the bridge\'s window for slot 1 starts at its watermark');
    near(g(p) - g0, 3 * 3_000 * 10 / 60, 0.5, 'ten minutes at 9 kW, once: slot 1 by the reporting path to the bridge\'s window, then the bridge\'s');
  } finally { p.close(); }
});

/* ── review F2: every cut is totalled; one open line, one close line ──────────────────────────────────────────────────── */

/** Mid-day: slot 1's Core exports its 2 kW of PV across the panel and slot 2's takes 1.5 kW of it with the main at `mainW`. */
const coreToCore = (p: P): void => {
  p.corePv = [2_000, 0, 0];
  p.coreAcOut = [2_000, 0, 0];
  p.coreTotalOut = [2_000, 0, 0];
  p.sourceWatts = [-2_000, 1_500, 0];
  p.gridHomeW = 2_000;
};
const cutDbg = (p: P) => p.rec.batteryLifetimeDebug().batterySources!;

test('★★★ (review F2) a sustained cut below 50 Wh a rollup: one open line once the episode passes 50 Wh, one close line totalling every cut', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    const n0 = p.logs.length;
    const c0 = cutDbg(p).sinceBootWh.notSplit.cut;
    const g0 = g(p);
    // A 500 W cut: 41.7 Wh a rollup (125 Wh of intake, 83.3 Wh of import); the first window's first minute runs from the
    // 2 kW row to the 1 kW one (33.3 Wh cut).
    p.run(60, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    near(cutDbg(p).panels.reduce((a, x) => a + x.cutWh, 0), 125 - 1_000 * 5 / 60, 0.01, 'precondition: a 41.7 Wh cut this rollup');
    const total = cutDbg(p).sinceBootWh.notSplit.cut - c0;
    near(total, (125 - (1_500 + 4 * 1_000) / 60) + 11 * (125 - 1_000 * 5 / 60), 0.01, 'every rollup\'s cut is totalled');
    near(g(p) - g0, 12 * 125 - total, 0.01, 'from Grid booked the intake less the cut');
    const opened = lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import"));
    assert.equal(opened.length, 1, 'one open line');
    assert.ok(opened[0].endsWith(`; 0.075 kWh cut over 2 rollup(s) since ${new Date(DAY + 20 * MIN).toISOString()}`), opened[0]);
    assert.deepEqual(lines(p, n0).filter((l) => l.includes('no intake above the panel')), [], 'no close while energy is cut');
    p.run(10, (_t, m) => { if (m === 1) p.gridHomeW = 2_000; });
    assert.deepEqual(lines(p, n0).filter((l) => l.includes('no intake above the panel')), [
      `battery sources: the panel — no intake above the panel's grid import this rollup; ${(total / 1_000).toFixed(3)} kWh cut over 12 rollup(s)`,
    ], 'one close line, its total every cut');
    near(cutDbg(p).sinceBootWh.notSplit.cut - c0, total, 1e-9, 'nothing cut since');
  } finally { p.close(); }
});

test('★★ (review F2) a cut moving across 50 Wh a rollup does not flap: one open line, no close while any energy is cut', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    const n0 = p.logs.length;
    const c0 = cutDbg(p).sinceBootWh.notSplit.cut;
    p.run(60, (_t, m) => { p.gridHomeW = Math.floor((m - 1) / 5) % 2 === 0 ? 700 : 1_000; });
    const ls = lines(p, n0);
    assert.equal(ls.filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'one open line');
    assert.deepEqual(ls.filter((l) => l.includes('no intake above the panel')), [], 'no close');
    const ep = cutDbg(p).episodes.find((e) => e.kind === 'cut');
    near(ep?.wh ?? 0, cutDbg(p).sinceBootWh.notSplit.cut - c0, 1e-9, 'the open episode carries every cut');
    assert.equal(ep?.rollups, 12);
  } finally { p.close(); }
});

/* ── review F4: an episode closes only on what the path saw ────────────────────────────────────────────────────────────── */

test('★★ (review F4) a Core with no output rows across sunset: the no-output episode stays open (no PV says nothing about the readings)', () => {
  const p = new Plant(Date.parse('2026-12-12T16:00:00-07:00'));
  try {
    p.coreAcOut = null; // no output rows
    p.coreTotalOut = null;
    p.corePv = [800, 800, 800];
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(30);
    p.run(120, (_t, m) => { if (m === 60) p.corePv = [0, 0, 0]; });
    assert.equal(lines(p).filter((l) => l.includes('PV with no output reading')).length, 3, 'opened once a slot');
    assert.deepEqual(lines(p).filter((l) => l.includes('output readings are back')), [], 'no close: no output row ever came');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.episodes.filter((e) => e.kind === 'no-out').length, 3, 'still open');
    // The readings arrive with PV the next morning: that closes them.
    p.clock = Date.parse('2026-12-13T10:00:00-07:00');
    p.corePv = [800, 800, 800];
    p.coreAcOut = [0, 0, 0];
    p.run(10);
    assert.deepEqual(lines(p).filter((l) => l.includes('output readings are back')).map((l) => l.replace(/; \d+ rollup/, '; N rollup')),
      [1, 2, 3].map((n) => `battery sources: slot ${n} — its Core's output readings are back; N rollup(s) had PV with none`));
  } finally { p.close(); }
});

test('★★ (review F4) a slot the bridge booked nothing for, then its Core reports: the close line says the bridge no longer meters it, not that it books it', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    darkNightCharge(p);
    p.run(10);
    const n0 = p.logs.length;
    p.panelStale = true;
    p.run(15);
    const open = lines(p, n0).filter((l) => l.includes('the energy bridge booked nothing for its window'));
    assert.equal(open.length, 3, `precondition: the slots' windows past the integrator's reach book nothing (${open.length})`);
    const n1 = p.logs.length;
    p.run(5, (t, m) => { if (m === 1) { p.panelStale = false; p.setOnline(true, CORES, t); } });
    assert.deepEqual(lines(p, n1).filter((l) => l.includes('booked nothing for it')).map((l) => l.replace(/; \d+ rollup/, '; N rollup')),
      [1, 2, 3].map((n) => `battery sources: slot ${n} — the energy bridge does not meter the slot as dark now; N rollup(s) booked nothing for it`));
    noSerials(lines(p));
  } finally { p.close(); }
});

test('★★ (review F4) a reporting slot with no reading whose Core then goes dark: the close line says the slot has no reporting window, not that it is metered', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const n0 = p.logs.length;
    /** One rollup window; `stale(m)`: no panel row at minute m. */
    const win = (stale: (m: number) => boolean, f?: (t: number, m: number) => void): void => {
      p.run(5, (t, m) => { p.panelStale = stale(m); f?.(t, m); });
    };
    // A shadow past the integrator's reach, the Cores going dark inside it.
    win((m) => m >= 3);
    win(() => true);
    win((m) => m < 5, (t, m) => { if (m === 1) p.setOnline(false, CORES, t); });
    assert.deepEqual(lines(p, n0).filter((l) => l.includes('while its Core reports')).length, 3, 'precondition: the reporting windows to the dark instant had no slot reading');
    const n1 = p.logs.length;
    win(() => false);
    assert.deepEqual(lines(p, n1).filter((l) => l.includes('booked no grid for it')),
      [1, 2, 3].map((n) => `battery sources: slot ${n} — no reporting Core's window at the slot now; 1 rollup(s) booked no grid for it`));
    assert.deepEqual(p.rec.batteryLifetimeDebug().batterySources?.episodes.filter((e) => e.kind === 'reporting-unmetered'), [], 'closed');
  } finally { p.close(); }
});

/* ── review rv3: each instant once and the cap held across failed writes, restarts and a lagging reporting window ─────── */

test('★★★ (review rv3-A, rv4 P1, rv6) two failed writes after the reporting window lagged, then a held rollup: neither failed write\'s window is booked, and the bridge\'s span inside the lag is held, with the rest, to the import since the new watermark', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const r0 = row(p, REPORTING_KEY)!;
    // R1: slot 1's Core goes dark at minute 1; Grid Import (Home) holds (the garage's gap); the bridge books [d, R1].
    p.run(5, (t, m) => { if (m === 1) p.setOnline(false, [CORES[0]], t); });
    assert.equal(row(p, REPORTING_KEY)!.ts, r0.ts, 'precondition: the reporting grid held at R1');
    near(g(p), g0, 1e-9, 'nothing booked at R1 (v1.216.2: the dark grid waits for Grid Import (Home))');
    near(p.rec.batteryLifetimeDebug().batterySources?.heldGridWh ?? Number.NaN, 3_000 * 4 / 60, 0.5, 'precondition: slot 1 held from its dark instant');
    // R2, R3: the Core reports again and the garage is back; the write fails at both (R3 starts at Grid Import (Home)'s R2).
    triggerOn(p, 'rv3a_boom', GRID_KEY);
    p.run(5, (t, m) => { if (m === 1) { unstallSecond(p); p.setOnline(true, [CORES[0]], t); } });
    stallSecondAtWindowEnd(p);
    triggerOff(p, 'rv3a_boom');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'failed', 'precondition: the write failed at R3');
    // R4: Grid Import (Home) holds; the write succeeds and moves the reporting watermark to Grid Import (Home)'s R3.
    p.run(5);
    assert.equal(row(p, REPORTING_KEY)!.ts, r0.ts + 15 * MIN, 'the reporting watermark moves to where the next window starts: R3');
    // R5: everything advances.
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.reporting.gridSinceMs, r0.ts + 15 * MIN, 'the reporting window starts at R3');
    // v1.216.4 (review rv6): the bridge's span [d, R1] (200 Wh, held) and R3 to R5 at 9 kW (1,500 Wh) are held together to
    // what Grid Import (Home) counted for the house main since the new base at R3, 9.4 kW × 10 min: the held span's own
    // import lies before the base, so 133.3 Wh of real grid is cut (an under-count, never more). v1.216.3 booked 1,700 Wh.
    near(cutDbg(p).panels.find((x) => x.label !== 'Garage panel')!.importWh, 9_400 * 10 / 60, 0.5, 'the cap: the import since R3');
    near(g(p) - g0, 9_400 * 10 / 60, 0.5, 'neither failed write\'s window; the held span and R3 to R5 within the import since R3');
  } finally { p.close(); }
});

test('★★★ (review rv4 P1) a failed write, then a rollup Grid Import (Home) holds: the failed write\'s window is still not booked', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const g0 = row(p, GRID_KEY)!.wh;
    // R1: the write fails; Grid Import (Home) advances. The garage panel stalls at its end.
    triggerOn(p, 'rv4_boom', GRID_KEY);
    stallSecondAtWindowEnd(p);
    triggerOff(p, 'rv4_boom');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'failed', 'precondition: the write failed at R1');
    const r1 = p.clock;
    // R2: Grid Import (Home) holds (the garage's gap); this write succeeds.
    p.run(5);
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts < p.clock, 'precondition: Grid Import (Home) held at R2');
    assert.equal(row(p, REPORTING_KEY)!.ts, r1, 'the reporting watermark moves to where the next window starts: R1');
    // R3: everything advances.
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    near(row(p, GRID_KEY)!.wh - g0, (9_000 * (p.clock - r1)) / 3_600_000, 0.5, 'from R1 on, once: not the failed write\'s window');
  } finally { p.close(); }
});

/** rv3-B / RS2: slot 3's Core supplies 2 kW to the house panel, which slot 2's Core takes in; slot 1's Core, dark, takes
 *  3 kW from the grid; the house main imports 3.4 kW. `lag`: the garage panel (with a main) stalls for one window, so Grid
 *  Import (Home) holds at R1 while the bridge books slot 1. `restartAtHold`: a graceful restart right after R1. */
const crossFeed = (lag: boolean, restartAtHold = false): { booked: number; main: number } => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_000 + 400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    if (lag) stallSecondAtWindowEnd(p); else p.run(5);
    const g0 = g(p);
    const r0 = row(p, REPORTING_KEY)!;
    p.run(5);
    if (lag) assert.equal(row(p, REPORTING_KEY)!.ts, r0.ts, 'precondition: the reporting grid held at R1');
    if (restartAtHold) p.restart();
    p.run(5, (_t, m) => { if (m === 1 && lag) unstallSecond(p); });
    assert.ok(row(p, REPORTING_KEY)!.ts > r0.ts, 'precondition: the reporting grid booked at R2');
    return { booked: g(p) - g0, main: 3_400 * 10 / 60 };
  } finally { p.close(); }
};

test('★★ (review rv3-B) control: with no lag, the house slots\' grid over two windows is held to the house main\'s import', () => {
  const r = crossFeed(false);
  near(r.booked, r.main, 0.5, 'the cut binds: the main\'s import over the two windows');
});

test('★★★ (review rv3-B, RS2) Grid Import (Home) holds one window while the bridge books a dark slot: the house main\'s import is not used twice', () => {
  const r = crossFeed(true);
  near(r.booked, r.main, 0.5, 'held to the main\'s import over the same ten minutes');
});

test('★★★ (review rv3-B, RS2) the same across a graceful restart at the held rollup: the grid booked while the reporting window lags is read back', () => {
  const r = crossFeed(true, true);
  near(r.booked, r.main, 0.5, 'held to the main\'s import over the same ten minutes');
});

test('★★★ (review rv3-C, RS1) the bridge_ledger write fails at the held rollup, then a graceful restart: the bridge\'s window is not booked again', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const from = p.logs.length;
    p.db.exec(`CREATE TRIGGER rv3c_ledger BEFORE INSERT ON bridge_ledger BEGIN SELECT RAISE(ABORT, 'injected ledger'); END;`);
    p.run(5, (t, m) => { if (m === 2) p.setOnline(false, [CORES[0]], t); });
    p.db.exec('DROP TRIGGER rv3c_ledger');
    assert.deepEqual(p.logs.slice(from).filter((l) => l.includes('energy bridge ledger write failed')),
      ['recorder: energy bridge ledger write failed (injected ledger) — the Today card misses this window\'s bridged energy; the lifetime counters are unaffected']);
    near(g(p), g0, 1e-9, 'nothing booked at the held rollup (v1.216.2)');
    near(p.rec.batteryLifetimeDebug().batterySources?.heldGridWh ?? Number.NaN, 3_000 * 3 / 60, 0.5, 'precondition: slot 1 held from its dark instant');
    p.restart();
    p.run(5, (t, m) => { if (m === 1) { unstallSecond(p); p.setOnline(true, [CORES[0]], t); } });
    near(g(p) - g0, 3 * 3_000 * 10 / 60, 0.5, 'ten minutes at 9 kW, once');
  } finally { p.close(); }
});

test('★★★ (review RS1) dark Cores while Grid Import (Home) holds, the ledger write failing at the held rollup, then a restart and the Cores report: fifteen minutes once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    darkNightCharge(p);
    p.coreAcIn = [2_000, 2_000, 2_000];
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    p.db.exec(`CREATE TRIGGER rs1_ledger BEFORE INSERT ON bridge_ledger BEGIN SELECT RAISE(ABORT, 'injected ledger'); END;`);
    p.run(5);
    p.db.exec('DROP TRIGGER rs1_ledger');
    near(g(p), g0, 1e-9, 'nothing booked at the held rollup (v1.216.2)');
    near(p.rec.batteryLifetimeDebug().batterySources?.heldGridWh ?? Number.NaN, 3 * 2_000 * 5 / 60, 0.5, 'precondition: the bridge\'s window held');
    p.restart();
    p.run(5, (t, m) => { if (m === 1) unstallSecond(p); if (m === 2) p.setOnline(true, CORES, t); });
    p.run(5);
    near(g(p) - g0, 3 * 2_000 * 15 / 60, 0.5, 'fifteen minutes at 6 kW, once');
  } finally { p.close(); }
});

/** RS3: the house panel goes stale while Grid Import (Home) holds (the garage stalls) and the dark Cores' own meters count
 *  (own-meter windows on all three slots, no grid booked for them); then everything is back. `drop`: the slots take nothing
 *  while the panel is stale. `restartAtHold`: a graceful restart right after the own-meter rollup. Truth either way: the
 *  own-meter window books no grid, the next window 3 × 2 kW. */
const ownWindowWhileGridImportHeld = (drop: boolean, restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.coreBatW = [-2_000, -2_000, -2_000];
    p.run(5);
    darkNightCharge(p);
    p.run(30);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh');
    p.run(5, (t) => {
      p.panelStale = true;
      if (drop) { p.sourceWatts = [0, 0, 0]; p.coreBatW = [0, 0, 0]; }
      p.mqttWhileOffline();
      for (const sn of CORES) p.ownRows(sn, t);
    });
    assert.ok(p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.every((w) => w.own === true), 'precondition: own-meter windows');
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    near(g(p), g0, 1e-9, 'no grid for an own-meter window');
    if (restartAtHold) p.restart();
    p.run(5, (t, m) => {
      if (m === 1) {
        p.panelStale = false;
        unstallSecond(p);
        p.sourceWatts = [2_000, 2_000, 2_000];
        p.coreBatW = [-2_000, -2_000, -2_000];
        p.coreAcIn = [2_000, 2_000, 2_000];
        p.setOnline(true, CORES, t);
      }
    });
    near(g(p) - g0, 3 * 2_000 * 5 / 60, 0.5, 'the own-meter window books no grid, before or after a restart; the next window once');
  } finally { p.close(); }
};

test('★★ (review RS3) an own-meter window while Grid Import (Home) holds books no grid', () => {
  ownWindowWhileGridImportHeld(false, false);
});

test('★★★ (review RS3) the same across a graceful restart: the own-meter window is read back, not booked from the slot readings around it', () => {
  ownWindowWhileGridImportHeld(false, true);
});

test('★★★ (review RS3) the slots take nothing while the panel is stale, then a restart: the own-meter window is not booked at the readings around it', () => {
  ownWindowWhileGridImportHeld(true, true);
});

/** T2: Grid Import (Home) holds (the garage stalls) while house slot 1's Core goes dark at minute 2 (the bridge books
 *  [t0 + 2, T1]); it reports again at minute `backAt` of the next window and the garage is back at minute 1. Slot 1's
 *  reporting window [t0, T2] then has two parts, [t0, t0 + 2] and the part from the bridge's next window on.
 *  `restartAtHold`: a graceful restart right after the held rollup. */
const twoPartsInOneLaggingWindow = (backAt: number, restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    stallSecondAtWindowEnd(p);
    const t0 = p.clock;
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh');
    p.run(5, (t, m) => { if (m === 2) p.setOnline(false, [CORES[0]], t); });
    assert.deepEqual(row(p, 'fleet_grid_home_wh'), gh0, 'precondition: Grid Import (Home) held');
    const slot1 = (): { sinceMs: number } | undefined => p.rec.batteryLifetimeDebug().bridge.lastRollup?.slots.find((w) => w.slot === 1 && w.panelSn === PANEL);
    assert.equal(slot1()?.sinceMs, t0 + 2 * MIN, 'precondition: the bridge\'s window for slot 1 starts at its dark instant');
    if (restartAtHold) p.restart();
    p.run(5, (t, m) => { if (m === 1) unstallSecond(p); if (m === backAt) p.setOnline(true, [CORES[0]], t); });
    const rep = p.rec.batteryLifetimeDebug().batterySources?.reporting;
    assert.equal(rep?.gridSinceMs, t0, 'precondition: the reporting window starts at the held rollup\'s start');
    assert.equal(slot1(), undefined, 'precondition: the bridge has no window for slot 1 at the release (its Core reports)');
    // Slots 2 and 3 over [t0, T2] (1000 Wh); slot 1 over its two parts, [t0, t0 + 2] (100 Wh) and [T1, T2] (250 Wh).
    near(rep?.gridWh ?? Number.NaN, 2 * 3_000 * 10 / 60 + 3_000 * 2 / 60 + 3_000 * 5 / 60, 0.5, 'the reporting grid: both parts of slot 1\'s window');
    near(g(p) - g0, 3 * 3_000 * 10 / 60, 0.5, 'ten minutes at 9 kW, once');
    p.run(10);
    near(g(p) - g0, 3 * 3_000 * 20 / 60, 0.5, 'twenty minutes at 9 kW, once');
  } finally { p.close(); }
};

test('★★★ (review T2) a Core dark and back inside one lagging reporting window: its slot is booked on both parts the bridge\'s windows leave', () => {
  twoPartsInOneLaggingWindow(2, false);
});

test('★★★ (review T2) the same across a graceful restart at the held rollup', () => {
  twoPartsInOneLaggingWindow(2, true);
});

/** The two records after the reporting watermark commit with the counters: `table`'s insert fails at the held rollup of
 *  the cross-feed plant (slot 1 dark, its window after the watermark and its grid held while Grid Import (Home) held). */
const recordsFailAtHold = (table: string): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_000 + 400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gr = row(p, GRID_KEY)!;
    const from = p.logs.length;
    p.db.exec(`CREATE TRIGGER rv3_records BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected records'); END;`);
    p.run(5);
    p.db.exec('DROP TRIGGER rv3_records');
    assert.deepEqual(row(p, GRID_KEY), gr, 'from Grid did not advance: the records commit with it');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'failed');
    assert.deepEqual(lines(p, from).filter((l) => l.includes('the write failed')), ['battery sources: the write failed (injected records) — neither Battery Energy from Grid nor from Solar advanced; this window is not booked']);
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    // The held rollup's window is not booked (its write failed, so its grid was not held either): the slots' grid over the
    // ten minutes is held to the main's import over them.
    near(g(p) - g0, 3_400 * 10 / 60, 0.5, 'the main\'s import over the ten minutes');
    assert.equal((p.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n, 0, 'nothing after the watermark once the reporting grid booked');
  } finally { p.close(); }
};

test('★★ (review rv3-C) the bridge\'s spans after the reporting watermark commit with the two counters: a failed write of them advances neither', () => {
  recordsFailAtHold('battery_sources_spans');
});

test('★★ (review rv3-B, rv4-cap-1) the dark grid held while Grid Import (Home) holds commits with the two counters: a failed write of it advances neither', () => {
  recordsFailAtHold('battery_sources_pending');
});

/* ── review rv4-docs-2: a reporting Core's own outlets are not battery charge ─────────────────────────────────────────── */

test('★★★ (review rv4-docs-2) a reporting Core passing AC from its slot to its own outlets: from Grid books what went into its packs, not the outlets\' share', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p); // each slot takes 3 kW; the main imports 9.4 kW, so the cap cuts nothing
    p.coreAcOut = [0, 0, 0];
    p.coreTotalOut = [1_000, 1_000, 1_000]; // each Core's own outlets draw 1 kW of it
    p.coreBatW = [-2_000, -2_000, -2_000]; // so each Core's packs take 2 kW (no losses in this plant)
    p.run(10);
    const t0 = p.totals();
    p.run(60);
    const t1 = p.totals();
    near(t1.chg - t0.chg, 6_000, 1, 'precondition: Battery Energy In 6 kWh');
    near(t1.fromGrid - t0.fromGrid, 6_000, 0.5, 'from Grid: the 6 kWh that went into the packs, not the 9 kWh the slots took');
    assert.equal(t1.fromSolar - t0.fromSolar, 0, 'no solar at night');
    const rep = p.rec.batteryLifetimeDebug().batterySources?.reporting;
    near(rep?.outletsWh ?? Number.NaN, 3 * 1_000 * 5 / 60, 0.01, 'the outlets\' share on the endpoint');
    assert.deepEqual(lines(p).filter((l) => !l.includes('count from')), [], 'nothing to report');
  } finally { p.close(); }
});

test('★★ (review rv4-docs-2) in daylight the Core\'s own solar serves its outlets first: from Grid books the intake less only the outlets\' share solar did not cover', () => {
  const p = new Plant(DAY);
  try {
    p.corePv = [600, 600, 600];
    p.sourceWatts = [3_000, 3_000, 3_000];
    p.coreAcIn = [3_000, 3_000, 3_000];
    p.coreAcOut = [0, 0, 0];
    p.coreTotalOut = [1_000, 1_000, 1_000];
    p.coreBatW = [-2_600, -2_600, -2_600]; // 3 kW in + 0.6 kW of solar − 1 kW to the outlets
    p.gridHomeW = 9_400;
    p.establishHeld();
    p.run(10);
    const t0 = p.totals();
    p.run(30);
    const t1 = p.totals();
    near(t1.fromGrid - t0.fromGrid, 3 * 2_600 * 30 / 60, 0.5, 'the intake less the 400 W of outlets solar did not cover');
    assert.equal(t1.fromSolar - t0.fromSolar, 0, 'all of the solar served the outlets');
    near((t1.fromGrid - t0.fromGrid) + (t1.fromSolar - t0.fromSolar), t1.chg - t0.chg, 1, 'together, Battery Energy In (no losses in this plant)');
  } finally { p.close(); }
});

test('★★★ (review rv4-docs-2) a reporting Core with no reading of its total output: its slot books no grid over that span (not the gross intake), said once a slot', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const g0 = g(p);
    const n0 = p.logs.length;
    // The total_out rows stop after minute 10: the last one counts for 10 more minutes, then the outlets are not known.
    p.coreTotalOut = null;
    p.run(30);
    near(g(p) - g0, 3 * 3_000 * 10 / 60, 0.5, 'the ten minutes the last reading holds; nothing after');
    assert.deepEqual(lines(p, n0), [1, 2, 3].map((n) => `battery sources: slot ${n} — no total output reading of its Core's own for 5 min while it reports: the slot's AC intake then (0.250 kWh) is not booked as grid while that lasts (what its own outlets took of it is not known)`));
    const n1 = p.logs.length;
    // The readings are back at minute 41: the first minute of that window still has none.
    p.coreTotalOut = [0, 0, 0];
    p.run(10);
    near(g(p) - g0, 3 * 3_000 * (10 + 9) / 60, 0.5, 'booked again from the first reading');
    assert.deepEqual(lines(p, n1), [1, 2, 3].map((n) => `battery sources: slot ${n} — its Core's total output reads again; 5 rollup(s) booked no grid for the slot's intake without it (1.050 kWh)`));
    noSerials(lines(p));
  } finally { p.close(); }
});

/* ── review rv5-outlets: the outlets' draw taken off is what the Core's own AC input could have carried, step by step ─── */

/** The Cores report. Before the charge: each slot idle, each Core's own outlets draw `idleOutletsW` from its battery
 *  (total_out, ac_out 0, ac_in 0, packs discharging). At minute `chargeAt` of the window the panel charges each Core at 3 kW;
 *  it passes 1 kW of it to its own outlets, so its packs take 2 kW. `secondStall`: the window is a 10-min merged one (Grid
 *  Import (Home) held at its first rollup). From Grid over the window and the next, and Battery Energy In. */
const outletsBeforeACharge = (idleOutletsW: number, chargeAt: number, secondStall: boolean): { grid: number; chg: number; solar: number } => {
  const p = new Plant(NIGHT);
  try {
    if (secondStall) p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [0, 0, 0]; p.coreAcIn = [0, 0, 0]; p.coreAcOut = [0, 0, 0];
    p.coreTotalOut = [idleOutletsW, idleOutletsW, idleOutletsW];
    p.coreBatW = [idleOutletsW, idleOutletsW, idleOutletsW];
    p.gridHomeW = 400;
    p.run(10);
    if (secondStall) stallSecondAtWindowEnd(p);
    const t0 = p.totals();
    p.run(secondStall ? 10 : 5, (_t, m) => {
      if (secondStall && m === 6) unstallSecond(p);
      if (m === chargeAt) {
        p.sourceWatts = [3_000, 3_000, 3_000]; p.coreAcIn = [3_000, 3_000, 3_000];
        p.coreTotalOut = [1_000, 1_000, 1_000];
        p.coreBatW = [-2_000, -2_000, -2_000];
        p.gridHomeW = 9_400;
      }
    });
    p.run(5);
    const t1 = p.totals();
    return { grid: t1.fromGrid - t0.fromGrid, chg: t1.chg - t0.chg, solar: t1.fromSolar - t0.fromSolar };
  } finally { p.close(); }
};

test('★★★ (review rv5-outlets-1) outlets fed from the battery before a charge starts inside the window are not taken off the grid charge', () => {
  const fromBattery = outletsBeforeACharge(1_000, 3, false);
  const outletsOff = outletsBeforeACharge(0, 3, false);
  near(fromBattery.chg, outletsOff.chg, 1, 'precondition: the packs took the same charge (Battery Energy In)');
  assert.equal(fromBattery.solar, 0);
  assert.ok(outletsOff.grid > 500, 'precondition: the charge books grid');
  near(fromBattery.grid, outletsOff.grid, 0.5, 'from Grid does not depend on what the battery fed the outlets before the charge');
});

test('★★★ (review rv5-outlets-1) the same in a 10-min merged reporting window (Grid Import (Home) held once): eight minutes of battery-fed outlets leave the 2-min charge whole', () => {
  const fromBattery = outletsBeforeACharge(1_000, 9, true);
  const outletsOff = outletsBeforeACharge(0, 9, true);
  near(fromBattery.chg, outletsOff.chg, 1, 'precondition: the packs took the same charge (Battery Energy In)');
  assert.ok(outletsOff.grid > 100, 'precondition: the charge books grid');
  near(fromBattery.grid, outletsOff.grid, 0.5, 'from Grid does not depend on what the battery fed the outlets before the charge');
});

test('★★ (review rv5-outlets-1) export to the panel with the outlets on the battery, then a grid charge inside one window: only the charge\'s pass-through is taken off', () => {
  const run = (exportOutletsW: number): number => {
    const p = new Plant(NIGHT);
    try {
      p.establishHeld();
      p.sourceWatts = [-2_000, -2_000, -2_000]; p.coreAcIn = [0, 0, 0]; p.coreAcOut = [2_000, 2_000, 2_000];
      p.coreTotalOut = [2_000 + exportOutletsW, 2_000 + exportOutletsW, 2_000 + exportOutletsW];
      p.coreBatW = [2_000 + exportOutletsW, 2_000 + exportOutletsW, 2_000 + exportOutletsW];
      p.gridHomeW = 400;
      p.run(10);
      const g0 = g(p);
      p.run(5, (_t, m) => {
        if (m === 3) {
          p.sourceWatts = [3_000, 3_000, 3_000]; p.coreAcIn = [3_000, 3_000, 3_000]; p.coreAcOut = [0, 0, 0];
          p.coreTotalOut = [300, 300, 300]; p.coreBatW = [-2_700, -2_700, -2_700]; p.gridHomeW = 9_400;
        }
      });
      p.run(5);
      return g(p) - g0;
    } finally { p.close(); }
  };
  near(run(300), run(0), 0.5, 'the 300 W the outlets drew from the battery while exporting is not taken off the charge');
});

test('★★ (review rv5-outlets-2) a Core back inside the window whose outlets pass through AC it takes at its own input: the slot\'s intake before is not reduced by them', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.sourceWatts = [3_000, 0, 0]; p.coreAcIn = [0, 0, 0]; p.coreBatW = [0, 0, 0]; p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(20);
    const r0 = p.clock;
    // Minute 3: Core 1 reports again; its slot is idle, and its own outlets draw 1 kW that it takes at its own AC input
    // (not the slot's): over that span the slot's intake is 0, so nothing of it went to the outlets.
    p.run(5, (t, m) => {
      if (m === 3) {
        p.setOnline(true, [CORES[0]], t);
        p.sourceWatts = [0, 0, 0]; p.coreAcIn = [1_000, 0, 0]; p.coreAcOut = [0, 0, 0];
        p.coreTotalOut = [1_000, 0, 0]; p.coreBatW = [0, 0, 0]; p.gridHomeW = 1_400;
      }
    });
    const rep = p.rec.batteryLifetimeDebug().batterySources?.reporting;
    assert.equal(rep?.gridSinceMs, r0, 'precondition: the reporting window is [R0, R0 + 5]');
    // The span before the Core's readings: rows of 3 kW at R0 .. R0 + 2, then 0 at R0 + 3 (a trapezoid over the last minute).
    near(rep?.gridWh ?? Number.NaN, 3_000 * 2 / 60 + 1_500 / 60, 0.5, 'slot 1 books that span\'s whole intake');
    near(rep?.outletsWh ?? Number.NaN, 0, 0.01, 'nothing is taken off for outlets the slot did not feed');
  } finally { p.close(); }
});

/* ── review rv4-cap-1: each panel's cap is the import Grid Import (Home) booked for its main ─────────────────────────── */

/** The house main's import as Grid Import (Home) booked it: its rows integrated over each window it advanced over. */
const houseImportAsBooked = (p: P, windows: Array<[number, number]>): number => {
  const pts = (p.db.prepare('SELECT ts, value FROM samples WHERE sn = ? AND metric = ? ORDER BY ts').all(PANEL, 'grid_home_w') as Array<{ ts: number; value: number }>)
    .map((x) => ({ ts: Number(x.ts), value: Number(x.value) }));
  return windows.reduce((a, [x, y]) => a + integrateWh(pts, x, y).wh, 0);
};

/** Case A: the house Cores, dark, take 3 × 3 kW (main 9.4 kW). `stall`: the garage (with a main) stalls at the end of a
 *  window, so Grid Import (Home) holds at the next rollup while the bridge books the house slots. Inside that window the
 *  house rows stop after minute 1 (a shadow), and when they resume at minute 1 of the next window the charge has stopped
 *  (0 W, main 400 W). */
const chargeStopsInsideAHeldGap = (stall: boolean): { held: boolean; heldBooked: number; booked: number; houseImport: number } => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.goDark([3_000, 3_000, 3_000]);
    p.gridHomeW = 3 * 3_000 + 400;
    p.run(10);
    p.run(5, (t, m) => { if (m === 5 && stall) p.second = { ...p.second!, stalledAt: t }; });
    const g0 = g(p);
    const t0 = p.clock;
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (_t, m) => { if (m >= 2) p.panelStale = true; });
    const held = row(p, 'fleet_grid_home_wh')!.ts === gh0.ts;
    const heldBooked = g(p) - g0;
    p.run(5, (_t, m) => {
      if (m === 1) { p.panelStale = false; unstallSecond(p); p.sourceWatts = [0, 0, 0]; p.gridHomeW = 400; }
    });
    const t2 = p.clock;
    return { held, heldBooked, booked: g(p) - g0, houseImport: houseImportAsBooked(p, held ? [[t0, t2]] : [[t0, t0 + 5 * MIN], [t0 + 5 * MIN, t2]]) };
  } finally { p.close(); }
};

test('★★ (review rv4-cap-1) control: no hold, the charge stopping inside a house row gap: the house slots\' grid is within the house main\'s import as Grid Import (Home) books it', () => {
  const r = chargeStopsInsideAHeldGap(false);
  assert.equal(r.held, false, 'precondition: Grid Import (Home) advanced');
  assert.ok(r.booked <= r.houseImport + 0.5, `booked ${r.booked.toFixed(1)} Wh, the house main ${r.houseImport.toFixed(1)} Wh`);
});

test('★★★ (review rv4-cap-1) Grid Import (Home) holds while the bridge books the house slots, the charge stopping inside a house row gap: from Grid stays within the house main\'s import as Grid Import (Home) books it', () => {
  const r = chargeStopsInsideAHeldGap(true);
  assert.equal(r.held, true, 'precondition: Grid Import (Home) held at the held rollup');
  // Before: the held rollup booked 750 Wh (its window capped by the main's import over it alone, tail-held to the
  // rollup), the release 75 Wh more: 825 Wh against the 591.7 Wh Grid Import (Home) booked for the house main.
  near(r.houseImport, 591.7, 0.1, 'precondition: the house main\'s import as Grid Import (Home) booked it');
  near(r.booked, r.houseImport, 0.5, 'the house slots\' grid: the house main\'s import, not more');
  assert.equal(r.heldBooked, 0, 'nothing booked while Grid Import (Home) holds');
});

/** Case B: the house Cores report 3 × 1 kW (main 3.4 kW); the garage's dark slot stalls (no main there), so the bridge
 *  holds while Grid Import (Home) advances and the house's reporting window lags. The house rows stop at minute 4 of that
 *  window and resume at minute 1 of the next, when the charge has risen to 3 × 3 kW (main 9.4 kW). `restartAtHold`: a
 *  graceful restart right after the held rollup (the base and the running total are read back). */
const chargeRisesAcrossALaggingWindow = (restartAtHold: boolean): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p, 1_000); // main 3.4 kW
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    stallSecondAtWindowEnd(p); // the garage's dark slot stalls (no main there): the bridge holds
    const g0 = g(p);
    const t0 = p.clock;
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (_t, m) => { if (m >= 4) p.panelStale = true; });
    assert.ok(bridgeHeld(p), 'precondition: the bridge held');
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts > gh0.ts, 'precondition: Grid Import (Home) advanced');
    const t1 = p.clock;
    if (restartAtHold) p.restart();
    p.run(5, (_t, m) => {
      if (m === 1) { p.panelStale = false; unstallSecond(p); reportingNightCharge(p, 3_000); }
    });
    const t2 = p.clock;
    const houseImport = houseImportAsBooked(p, [[t0, t1], [t1, t2]]);
    const house = p.rec.batteryLifetimeDebug().batterySources!.panels.find((x) => x.label !== 'Garage panel')!;
    // Before: capped by the house main integrated merged over [t0, t2] (1116.7 Wh), 1050 Wh booked against the 1016.7 Wh
    // Grid Import (Home) booked for it in two windows.
    near(houseImport, 1_016.7, 0.1, 'precondition: the house main\'s import as Grid Import (Home) booked it');
    near(house.gridBeforeCapWh - house.cutWh, houseImport, 0.5, 'the house slots\' grid: that import, not more');
    near(house.cutWh, 1_050 - houseImport, 0.5, 'the rest is cut');
    near(house.importWh ?? Number.NaN, houseImport, 0.5, 'the cap reads it');
    near(g(p) - g0, houseImport + 1_000 * 10 / 60, 0.5, 'with the garage\'s dark slot (no main: not capped)');
  } finally { p.close(); }
};

test('★★★ (review rv4-cap-1) the bridge holds while Grid Import (Home) advances, the charge rising across a house row gap: the lagging reporting window is held to the import Grid Import (Home) booked, not a merged integral', () => {
  chargeRisesAcrossALaggingWindow(false);
});

test('★★★ (review rv4-cap-1) the same across a graceful restart at the held rollup: the cap\'s base and Grid Import (Home)\'s running total are read back', () => {
  chargeRisesAcrossALaggingWindow(true);
});

/** A return from v1.216.1 at its held rollup R1: Grid Import (Home) held (the garage, with a main, stalled one window)
 *  while the bridge booked slot `dark`'s window; v1.216.1 booked it (capped by the house main over that window alone) and
 *  recorded it in battery_sources_booked, and its database has none of this release's tables. `crossFeed`: slot 1's Core,
 *  dark, takes 3 kW from the grid, slot 3's supplies 2 kW that slot 2's takes, the main imports 3.4 kW (the cap binds);
 *  otherwise every Core is dark, 3 × 2 kW, the main 6.4 kW (it does not). */
const returnFromV12161AtAHeldRollup = (crossFeed: boolean): { booked: number; next: number; legacyLeft: number } => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    if (crossFeed) {
      p.sourceWatts = [3_000, 2_000, -2_000];
      p.coreAcIn = [0, 2_000, 0];
      p.gridHomeW = 3_000 + 400;
      p.setOnline(false, [CORES[0]], p.clock);
      p.run(15);
    } else {
      darkNightCharge(p);
      p.run(10);
    }
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    p.run(5);
    near(g(p), g0, 1e-9, 'precondition: this release holds the dark grid at R1');
    const held = p.db.prepare('SELECT panel_sn, since_ts, until_ts, wh FROM battery_sources_pending').all() as Array<{ panel_sn: string; since_ts: number; until_ts: number; wh: number }>;
    assert.equal(held.length, crossFeed ? 1 : 3, 'precondition: the dark windows held');
    const gr = row(p, GRID_KEY)!;
    p.putLifetime(GRID_KEY, gr.wh + held.reduce((a, h) => a + h.wh, 0), gr.ts);
    for (const h of held) p.db.prepare('INSERT INTO battery_sources_booked (panel_sn, since_ts, until_ts, wh) VALUES (?, ?, ?, ?)').run(h.panel_sn, h.since_ts, h.until_ts, h.wh);
    p.db.exec('DROP TABLE battery_sources_pending; DROP TABLE battery_sources_main; DROP TABLE battery_sources_main_cum;');
    p.crash({ keepProjection: true }); // this release starts over that database: its tables are created again, empty
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    const booked = g(p) - g0;
    const legacyLeft = (p.db.prepare('SELECT COUNT(*) AS n FROM battery_sources_booked').get() as { n: number }).n;
    p.run(5);
    return { booked, next: g(p) - g0 - booked, legacyLeft };
  } finally { p.close(); }
};

test('★★★ (review rv4-cap-1) a return from v1.216.1 after it booked a dark window at a held rollup: what it booked there is taken off the first booking\'s cap, so the main\'s import is not used twice', () => {
  const r = returnFromV12161AtAHeldRollup(true);
  near(r.booked, 3_400 * 10 / 60, 0.5, 'held to the main\'s import over the ten minutes, v1.216.1\'s window included');
  assert.equal(r.legacyLeft, 0, 'v1.216.1\'s record is dropped once grid is booked');
  near(r.next, 3_400 * 5 / 60, 0.5, 'and the next window under this release\'s own cap');
});

test('★★ (review rv4-cap-1) the same with every Core dark: v1.216.1\'s window lies before the first booking\'s span and is not taken off it', () => {
  const r = returnFromV12161AtAHeldRollup(false);
  near(r.booked, 3 * 2_000 * 10 / 60, 0.5, 'both windows, once: nothing cut');
  near(r.next, 3 * 2_000 * 5 / 60, 0.5, 'and the next');
});

test('★★★ (review rv4-cap-1, rv5-cap-3) after a release that wrote none of the cap\'s records ran (its watermark moved): the dark grid held before it is booked by neither, an under-count', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    darkNightCharge(p); // 3 × 2 kW, the main 6.4 kW: no cut
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    p.run(5); // R1: Grid Import (Home) holds, the dark grid is held
    const cap = ['battery_sources_main', 'battery_sources_pending', 'battery_sources_main_cum'];
    const stale = cap.map((t) => [t, p.db.prepare(`SELECT * FROM ${t}`).all() as Array<Record<string, unknown>>] as const);
    assert.equal(stale[1][1].length, 3, 'precondition: three dark windows held');
    // R2: the older release (v1.216.0–v1.216.1) does not read these tables: it books its own window only (the bridge's
    // watermark is past the held one) and moves the reporting watermark. This release stands in for it with the held grid
    // gone (review rv5-cap-3: standing in with it booked both windows, which v1.216.1 never does).
    p.db.exec('DELETE FROM battery_sources_pending');
    p.crash({ keepProjection: true });
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    near(g(p) - g0, 3 * 2_000 * 5 / 60, 0.5, 'precondition: the older release books R2\'s window alone');
    for (const [t, rows] of stale) {
      p.db.exec(`DELETE FROM ${t}`);
      for (const r of rows) {
        const cols = Object.keys(r);
        p.db.prepare(`INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`).run(...cols.map((c) => r[c] as number | string));
      }
    }
    p.crash({ keepProjection: true }); // this release again, over the records as it left them at R1
    const nBack = p.logs.length;
    p.run(5);
    near(g(p) - g0, 3 * 2_000 * 10 / 60, 0.5, 'R2\'s and R3\'s windows: the windows held at R1 are booked by neither release');
    // v1.216.4: the rows the downgrade left are not this release's held grid (their watermark is not the current one),
    // so they are not what the drop line counts: that line is for grid held under the current watermark.
    assert.equal(cutDbg(p).droppedGridWh, 0, 'nothing dropped at the return');
    assert.deepEqual(lines(p, nBack).filter((l) => l.includes('is not booked: the import Grid Import (Home) counted for it is not known')), [], 'no drop line');
  } finally { p.close(); }
});

test('★★★ (review rv4-cap-1) the dark grid held at a rollup whose write failed is not booked later', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    darkNightCharge(p); // 3 × 2 kW, the main 6.4 kW: no cut
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    triggerOn(p, 'cap_held_boom', GRID_KEY);
    p.run(5); // R1: Grid Import (Home) holds; the write that would hold the dark grid fails
    triggerOff(p, 'cap_held_boom');
    assert.equal(p.rec.batteryLifetimeDebug().batterySources?.state, 'failed', 'precondition: the write failed at R1');
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    near(g(p) - g0, 3 * 2_000 * 5 / 60, 0.5, 'R2\'s window only: a failed write books nothing for its window, held or not');
  } finally { p.close(); }
});

test('★★ (review rv4-cap-1) Grid Import (Home)\'s per-panel total fails to write: Grid Import (Home) is written all the same, said once, and the cap only drops', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    const g0 = g(p);
    const n0 = p.logs.length;
    for (const ev of ['INSERT', 'UPDATE']) p.db.exec(`CREATE TRIGGER cum_boom_${ev.toLowerCase()} BEFORE ${ev} ON battery_sources_main_cum BEGIN SELECT RAISE(ABORT, 'injected cum'); END;`);
    p.run(10);
    for (const ev of ['insert', 'update']) p.db.exec(`DROP TRIGGER cum_boom_${ev}`);
    const gh1 = row(p, 'fleet_grid_home_wh')!;
    assert.equal(gh1.ts, p.clock, 'Grid Import (Home) advanced');
    near(gh1.wh - gh0.wh, 9_400 * 10 / 60, 0.5, 'and counted its import');
    assert.deepEqual(p.logs.slice(n0).filter((l) => l.includes('per-panel total')),
      ['battery sources: Grid Import (Home)\'s per-panel total could not be written (injected cum) — this window\'s import is left out of each panel\'s cap on Battery Energy from Grid (a lower cap, never a higher one)']);
    // The two windows' import is not in the cap: the slots' 1.5 kWh is cut to nothing; booked again from the next window.
    near(g(p) - g0, 0, 0.5, 'nothing above what the total holds');
    p.run(5);
    near(g(p) - g0, 3 * 3_000 * 5 / 60, 0.5, 'the next window in full');
  } finally { p.close(); }
});

/* ── review rv4-long-episodes-restart: an episode under way across a restart keeps one open line, its start, and an end
 *    line that totals every rollup (battery_sources_episodes, written with the counters, read back at start) ─────────── */

const cutRollup = (p: P): number => cutDbg(p).panels.reduce((a, x) => a + x.cutWh, 0);
const episodeOf = (p: P, kind: string, label?: string) => cutDbg(p).episodes.find((e) => e.kind === kind && (label == null || e.label === label));

/** A 500 W cut (coreToCore, the main at 1 kW) for an hour, stopped and started again after `beforeStop` rollups: a graceful
 *  restart, or a crash (the restart then knows what the last committed write knew). The end line's total and rollup count
 *  against what the rollups cut. */
const cutAcrossAStop = (stop: 'restart' | 'crash'): void => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    const n0 = p.logs.length;
    let total = 0;
    let rollups = 0;
    let since: number | null = null;
    const step = (each?: (t: number, m: number) => void): void => {
      p.run(5, each);
      const c = cutRollup(p);
      if (c > 0) { total += c; rollups += 1; }
    };
    for (let i = 0; i < 6; i++) step((_t, m) => { if (i === 0 && m === 1) p.gridHomeW = 1_000; });
    since = episodeOf(p, 'cut')!.sinceMs;
    if (stop === 'restart') p.restart(); else p.crash({ keepProjection: true });
    step();
    const ep = episodeOf(p, 'cut')!;
    assert.equal(ep.sinceMs, since, 'the episode\'s start is kept');
    assert.equal(ep.rollups, rollups, 'and every rollup it counted');
    for (let i = 0; i < 5; i++) step();
    for (let i = 0; i < 3; i++) step((_t, m) => { if (i === 0 && m === 1) p.gridHomeW = 2_000; });
    assert.equal(episodeOf(p, 'cut'), undefined, 'precondition: the cut ended');
    const ls = lines(p, n0);
    assert.equal(ls.filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'one open line for one episode');
    const closed = ls.filter((l) => l.includes('no intake above the panel'));
    assert.equal(closed.length, 1, 'one end line');
    const m = /; ([\d.]+) kWh cut over (\d+) rollup\(s\)$/.exec(closed[0]);
    near(Number(m?.[1]) * 1000, total, 0.5, 'the end line totals every rollup\'s cut, before the stop and after it');
    assert.equal(Number(m?.[2]), rollups, 'over every rollup');
  } finally { p.close(); }
};

test('★★★ (review rv4-long-episodes-restart) a cut under way across a graceful restart: one open line, its start kept, and the end line totals every rollup', () => {
  cutAcrossAStop('restart');
});

test('★★★ (review rv4-long-episodes-restart) the same across a crash: the episode as the last committed write left it', () => {
  cutAcrossAStop('crash');
});

test('★★★ (review rv4-long-episodes-restart) a 6 h house-panel stall with a restart every 2 h: one open line a slot, and the end line counts every rollup of it', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(20);
    const n0 = p.logs.length;
    p.panelStale = true;
    let since: number | null = null;
    for (let i = 0; i < 3; i++) {
      p.run(120);
      const ep = episodeOf(p, 'unmetered', 'slot 1')!;
      since ??= ep.sinceMs;
      assert.equal(ep.sinceMs, since, `the start is kept across restart ${i}`);
      const before = ep.rollups;
      if (i === 1) p.crash({ keepProjection: true }); else p.restart();
      p.run(5);
      assert.equal(episodeOf(p, 'unmetered', 'slot 1')?.rollups, before + 1, 'it counts on (the stop, at the instant of the last rollup on this test clock, adds none)');
    }
    p.panelStale = false;
    let last = 0;
    for (let i = 0; i < 4; i++) {
      last = episodeOf(p, 'unmetered', 'slot 1')?.rollups ?? last;
      p.run(5);
    }
    assert.equal(episodeOf(p, 'unmetered', 'slot 1'), undefined, 'precondition: the slot is booked again');
    const ls = lines(p, n0).filter((l) => l.startsWith('battery sources: slot 1 —'));
    assert.equal(ls.filter((l) => l.includes('booked nothing for its window')).length, 1, 'one open line for slot 1');
    assert.deepEqual(ls.filter((l) => l.includes('books the slot again')),
      [`battery sources: slot 1 — the energy bridge books the slot again; ${last} rollup(s) booked nothing for it`], 'one end line, counting every rollup');
  } finally { p.close(); }
});

test('★★ (review rv4-long-episodes-restart) an episode restored at start is closed by a rollup that does not see its slot: its label is derived again', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(20);
    const n0 = p.logs.length;
    p.panelStale = true;
    p.run(30);
    p.restart(); // its final rollup, at the instant of the last, sees no slot and closes nothing
    const n1 = p.logs.length;
    // Back at once: the slots report, so no dark window meters them; their episodes close on the sweep.
    p.panelStale = false;
    p.setOnline(true, CORES, p.clock);
    p.coreAcIn = [2_000, 2_000, 2_000];
    p.run(10);
    const ls = lines(p, n0).filter((l) => l.startsWith('battery sources: slot 1 —') || l.startsWith('battery sources:  —'));
    assert.equal(ls.filter((l) => l.includes('booked nothing for its window')).length, 1, 'one open line');
    assert.deepEqual(lines(p, n1).filter((l) => l.includes('does not meter the slot as dark now') || l.includes('books the slot again')).map((l) => l.replace(/^battery sources: (slot \d|) — .*$/, '$1')),
      ['slot 1', 'slot 2', 'slot 3'], 'one end line a slot, after the restart, each labelled');
    assert.ok(ls.every((l) => l.startsWith('battery sources: slot 1 —')), `labelled: ${JSON.stringify(ls)}`);
  } finally { p.close(); }
});

test('★★★ (review rv4-long-episodes-restart) after a release that does not keep the episodes ran, they are not read back: a condition still under way opens again, from the return', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    p.run(30, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    const n0 = p.logs.length;
    // An older release runs 30 minutes: it books the counters and never writes battery_sources_episodes (simulated by
    // leaving the table as it is); the cut goes on throughout.
    for (const ev of ['INSERT', 'DELETE']) p.db.exec(`CREATE TRIGGER old_release_${ev.toLowerCase()} BEFORE ${ev} ON battery_sources_episodes BEGIN SELECT RAISE(IGNORE); END;`);
    p.run(30);
    p.rec.close();
    for (const ev of ['insert', 'delete']) p.db.exec(`DROP TRIGGER old_release_${ev}`);
    const back = p.clock;
    p.crash({ keepProjection: true }); // this release again
    p.run(10);
    const ep = episodeOf(p, 'cut')!;
    assert.ok(ep.sinceMs > back, 'the episode counts from the return, not from what the table held before the older release');
    assert.equal(ep.rollups, 2);
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'its open line is logged again, once its cut passes 50 Wh (the older release logged its own)');
  } finally { p.close(); }
});

test('★★★ (review rv4-long-episodes-restart) battery_sources_episodes holds kinds, panel serials, slots, times, counts and energies only: never a label nor a Core\'s serial', () => {
  const p = new Plant(DAY);
  const get = p.store.get;
  let unprojected = false;
  p.store.get = () => {
    const snap = get();
    if (unprojected) snap.devices[PANEL] = { ...snap.devices[PANEL], projection: undefined };
    return snap;
  };
  try {
    p.corePv = [1_500, 1_500, 1_500];
    p.coreAcOut = null; // PV with no output reading: an episode per Core
    p.coreTotalOut = null;
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    const listed = p.db.prepare('SELECT kind, panel_sn, slot FROM battery_sources_episodes ORDER BY slot').all() as Array<Record<string, unknown>>;
    assert.deepEqual(listed.map((r) => [r.kind, r.panel_sn === PANEL, r.slot]), [['no-out', true, 1], ['no-out', true, 2], ['no-out', true, 3]], 'a listed Core\'s episode is kept at its slot');
    const n1 = p.logs.length;
    p.restart();
    p.run(5);
    assert.equal(lines(p, n1).filter((l) => l.includes('PV with no output reading')).length, 0, 'and read back, the Core\'s again');
    unprojected = true; // and none listed at a slot: those episodes are keyed by the Core
    p.run(15);
    assert.ok(episodeOf(p, 'no-out', 'a Core not listed at a panel slot'), 'precondition: a Core\'s episode');
    const rows = p.db.prepare('SELECT * FROM battery_sources_episodes').all() as Array<Record<string, unknown>>;
    assert.deepEqual(rows.map((r) => [r.kind, r.panel_sn, r.slot]), [['not-listed', '', 0]], 'the fleet\'s episode only');
    assert.deepEqual(Object.keys(rows[0]).sort(), ['gh_ts', 'kind', 'logged', 'panel_sn', 'rollups', 'since_ts', 'slot', 'wh', 'written_ts']);
    const n0 = p.logs.length;
    p.restart();
    p.run(5);
    assert.equal(lines(p, n0).filter((l) => l.includes('whose PV is counted are not listed')).length, 0, 'the fleet\'s episode is read back');
    assert.equal(lines(p, n0).filter((l) => l.includes('PV with no output reading')).length, 3, 'a Core\'s, kept in memory only, opens again');
  } finally { p.close(); }
});

/* ── review vp1: the reporting watermark moved on at a held rollup (skipTo, rv4 P1), probed where the BRIDGE holds, where
 *    the skip's own write fails, after a clock step-back, and at a stop right after a failed write ──────────────────── */

const sourcesState = (p: P): string | undefined => p.rec.batteryLifetimeDebug().batterySources?.state;

/** The write fails at R1; at R2 the BRIDGE holds (the garage, no main, its Core dark, stalls) while Grid Import (Home)
 *  advances, and house slot 1's Core goes dark at minute `darkAt` (2: bridged from its dark instant when the merged window
 *  returns; 4: inside the dwell). `after`: nothing, a graceful restart or a crash right after R2. Truth from R1 on: the house
 *  9 kW (reporting or bridged) and the garage 1 kW (bridged), each instant once; R1's window not booked. */
const bridgeHeldSkip = (darkAt: number, after: 'none' | 'restart' | 'crash'): void => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    const g0 = g(p);
    triggerOn(p, 'vp1a_boom', GRID_KEY);
    stallSecondAtWindowEnd(p);
    triggerOff(p, 'vp1a_boom');
    assert.equal(sourcesState(p), 'failed', 'precondition: R1 failed');
    const r1 = p.clock;
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, r1, 'precondition: Grid Import (Home) advanced at R1');
    p.run(5, (t, m) => { if (m === darkAt) p.setOnline(false, [CORES[0]], t); });
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R2');
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, p.clock, 'precondition: Grid Import (Home) advanced at R2');
    assert.equal(sourcesState(p), 'booked', 'precondition: R2 committed');
    assert.equal(row(p, REPORTING_KEY)!.ts, r1, 'the reporting watermark moves on to R1');
    if (after === 'restart') p.restart();
    if (after === 'crash') p.crash({ keepProjection: true });
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    assert.ok(!bridgeHeld(p), 'precondition: the bridge booked its merged window at R3');
    p.run(15);
    near(g(p) - g0, (10_000 * (p.clock - r1)) / 3_600_000, 0.5, 'from R1 on at 10 kW, each instant once; R1 not booked');
  } finally { p.close(); }
};

for (const darkAt of [2, 4]) {
  for (const after of ['none', 'restart', 'crash'] as const) {
    test(`★★ (review vp1) a failed write, then the BRIDGE holds while Grid Import (Home) advances: the watermark moves on, each instant once (slot 1 dark at minute ${darkAt}, ${after === 'none' ? 'no stop' : `a ${after}`})`, () => bridgeHeldSkip(darkAt, after));
  }
}

test('★★ (review vp1) the write that moves the watermark on fails once, then commits at the next held rollup: from R1 on, once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const g0 = g(p);
    triggerOn(p, 'vp1b_boom', GRID_KEY);
    stallSecondAtWindowEnd(p); // R1: fails, Grid Import (Home) advances, the garage stalls at its last minute
    const r1 = p.clock;
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, r1, 'precondition: Grid Import (Home) advanced at R1');
    p.run(5); // R2: Grid Import (Home) holds, the write fails
    assert.equal(sourcesState(p), 'failed');
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts < p.clock, 'precondition: Grid Import (Home) held at R2');
    triggerOff(p, 'vp1b_boom');
    p.rec.rollupLifetime(); // again at R2's instant: Grid Import (Home) cannot advance; the write commits
    assert.equal(sourcesState(p), 'booked');
    assert.equal(row(p, REPORTING_KEY)!.ts, r1, 'the reporting watermark moves on to R1');
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    p.run(10);
    near(g(p) - g0, (9_000 * (p.clock - r1)) / 3_600_000, 0.5, 'from R1 on, once');
  } finally { p.close(); }
});

test('★★ (review vp1) the wall clock steps back 12 min right after a failed write: nothing is booked twice, and from R1 on once the clock passes it again', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const g0 = g(p);
    triggerOn(p, 'vp1c_boom', GRID_KEY);
    p.run(5);
    triggerOff(p, 'vp1c_boom');
    const r1 = p.clock;
    p.clock -= 12 * MIN;
    p.run(5);
    p.run(30);
    // Minute samples restated during the step-back carry the same power.
    near(g(p) - g0, (9_000 * (p.clock - r1)) / 3_600_000, 0.5, 'from R1 on, once');
  } finally { p.close(); }
});

test('★★ (review vp1) a return from an older release with the BRIDGE held (not Grid Import (Home)) at the first rollup: since the return, once', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    const left = row(p, GRID_KEY)!;
    const leftSolar = row(p, SOLAR_KEY)!;
    const leftReporting = row(p, REPORTING_KEY)!;
    p.run(120);
    // The older release stops: its final rollup; the garage has stalled at its last minute.
    p.run(4, (t, m) => { if (m === 4) p.second = { ...p.second!, stalledAt: t }; });
    p.restart();
    p.putLifetime(GRID_KEY, left.wh, left.ts);
    p.putLifetime(SOLAR_KEY, leftSolar.wh, leftSolar.ts);
    p.putLifetime(REPORTING_KEY, leftReporting.wh, leftReporting.ts);
    const back = p.clock;
    p.clock += 90_000;
    p.minute(p.clock);
    p.rec.rollupLifetime();
    assert.ok(bridgeHeld(p), 'precondition: the bridge held the first rollup after the return');
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, p.clock, 'precondition: Grid Import (Home) advanced');
    assert.equal(row(p, REPORTING_KEY)!.ts, back, 'the watermark moves on to the older release\'s last rollup');
    unstallSecond(p);
    p.run(15);
    near(row(p, GRID_KEY)!.wh - left.wh, (10_000 * (p.clock - back)) / 3_600_000, 1, 'since the return, once');
  } finally { p.close(); }
});

test('★★ (review vp1) a failed write, then a stop at the same instant: the stop\'s rollup moves the watermark on to it; from there, once', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    reportingNightCharge(p);
    p.run(10);
    const g0 = g(p);
    triggerOn(p, 'vp1e_boom', GRID_KEY);
    p.run(5);
    triggerOff(p, 'vp1e_boom');
    const r1 = p.clock;
    p.restart(); // its final rollup, at R1's instant
    assert.equal(row(p, REPORTING_KEY)!.ts, r1, 'the watermark moves on to R1 at the stop');
    p.run(15);
    near(g(p) - g0, (9_000 * (p.clock - r1)) / 3_600_000, 0.5, 'from R1 on, once');
  } finally { p.close(); }
});

/* ── review rv5 (the cap): held grid behind a failed write, a total never written, a failure that ends the transaction,
 *    when held grid is booked ────────────────────────────────────────────────────────────────────────────────────────── */

/** rv5-docs-1 — the crossFeed plant: slot 1's Core, dark, takes 3 kW from the grid; slot 3's Core supplies 2 kW that slot
 *  2's (reporting) takes; the house main imports 3.4 kW. R1: the garage (with a main) stalls, Grid Import (Home) holds,
 *  slot 1's dark grid is held. R2: Grid Import (Home) advances; the write that would book the held grid fails. `heldR3`:
 *  R3 holds again (the rows behind, its write moves the watermark on: skipTo) and R4 books; otherwise R3 books. From Grid
 *  from R0 on. */
const heldThenFailedWrite = (heldR3: boolean): { booked: number; r2: string | undefined; r3: string | undefined; drops: string[]; dropped: number } => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    const g0 = g(p);
    const n0 = p.logs.length;
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5); // R1
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) held at R1');
    near(p.rec.batteryLifetimeDebug().batterySources!.heldGridWh, 3_000 * 5 / 60, 0.5, 'precondition: slot 1\'s dark grid held at R1');
    triggerOn(p, 'rv5_r2_boom', GRID_KEY);
    p.run(5, (t, m) => { if (m === 1) unstallSecond(p); if (heldR3 && m === 5) p.second = { ...p.second!, stalledAt: t }; }); // R2
    const r2 = p.rec.batteryLifetimeDebug().batterySources?.state;
    triggerOff(p, 'rv5_r2_boom');
    let r3: string | undefined;
    if (heldR3) {
      const gh2 = row(p, 'fleet_grid_home_wh')!;
      p.run(5); // R3
      assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh2.ts, 'precondition: Grid Import (Home) held at R3');
      r3 = p.rec.batteryLifetimeDebug().batterySources?.state;
      p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); }); // R4 books
    } else {
      p.run(5); // R3 books
    }
    return { booked: g(p) - g0, r2, r3, drops: lines(p, n0).filter((l) => l.includes('is not booked: the import Grid Import (Home) counted for it is not known')), dropped: cutDbg(p).droppedGridWh };
  } finally { p.close(); }
};

test('★★★ (review rv5-docs-1, rv6) held dark grid, then a failed write at the rollup that would book it: the held window is dropped, said once with its grid, and the rest is held to the import Grid Import (Home) counted at the booking rollup', () => {
  const r = heldThenFailedWrite(false);
  assert.equal(r.r2, 'failed', 'precondition: the write failed at R2');
  // v1.216.4 (review rv6): at R3 the rows are behind Grid Import (Home) (R2's write failed), so the import counted for the
  // held window [R0, R1] is not known: it is dropped (250 Wh, an under-count) and [R2, R3]'s 416.7 Wh of entries (slot 2's
  // from slot 3's Core) is cut to what Grid Import (Home) counted at R3, 3.4 kW × 5 min. R2's window, whose write failed,
  // is booked by neither. v1.216.2 booked 666.7 Wh, v1.216.3 533.3 Wh (the held window checked alone).
  near(r.booked, 3_400 * 5 / 60, 0.5, 'the import Grid Import (Home) counted at R3, not more');
  near(r.dropped, 3_000 * 5 / 60, 0.5, 'slot 1\'s held window dropped');
  assert.deepEqual(r.drops, ['battery sources: the dark slots\' grid held from before Grid Import (Home)\'s last update (0.250 kWh) is not booked: the import Grid Import (Home) counted for it is not known (since it was held, the rows fell behind Grid Import (Home): a write failed, the split stopped, an older release ran or the clock stepped back; or the cap\'s base was not valid)'], 'said once, with its grid');
});

test('★★★ (review rv5-docs-1, rv6) the same with a held rollup after the failed write (skipTo): the held window from before the new watermark is held, with the rest, to the import since it', () => {
  const r = heldThenFailedWrite(true);
  assert.equal(r.r2, 'failed', 'precondition: the write failed at R2');
  assert.equal(r.r3, 'booked', 'precondition: R3 held and committed');
  // v1.216.4 (review rv6): the skip re-bases the cap at R2, and R4 books every window kept, [R0, R1] (250 Wh) with
  // [R2, R4] (833.3 Wh), under what Grid Import (Home) counted since R2, 3.4 kW × 10 min. v1.216.2 booked 1,083.3 Wh,
  // v1.216.3 816.7 Wh.
  near(r.booked, 3_400 * 10 / 60, 0.5, 'the import since the new watermark, not more');
  assert.deepEqual(r.drops, [], 'nothing dropped: the rows are level at R4');
});

test('★★★ (review rv5-docs-1) a failed write, then a rollup the bridge holds while Grid Import (Home) advances (skipTo) across a house row gap: the window that books is held to the import Grid Import (Home) booked since the new watermark', () => {
  const p = new Plant(NIGHT);
  try {
    // The lagging window of chargeRisesAcrossALaggingWindow, after a failed write: R1's window is booked by neither path.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p, 1_000); // main 3.4 kW
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10); // R0
    const g0 = g(p);
    triggerOn(p, 'rv5_skip_boom', GRID_KEY);
    stallSecondAtWindowEnd(p); // R1: the write fails; the garage stalls at its last minute
    assert.equal(sourcesState(p), 'failed', 'precondition: R1\'s write failed');
    triggerOff(p, 'rv5_skip_boom');
    const t0 = p.clock;
    p.run(5, (_t, m) => { if (m >= 4) p.panelStale = true; }); // R2: the bridge holds, Grid Import (Home) advances
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R2');
    assert.equal(row(p, REPORTING_KEY)!.ts, t0, 'precondition: the watermark moved on to R1 (skipTo)');
    const t1 = p.clock;
    p.run(5, (_t, m) => { if (m === 1) { p.panelStale = false; unstallSecond(p); reportingNightCharge(p, 3_000); } }); // R3
    const t2 = p.clock;
    const houseImport = houseImportAsBooked(p, [[t0, t1], [t1, t2]]);
    near(houseImport, 1_016.7, 0.1, 'precondition: the house main\'s import as Grid Import (Home) booked it');
    const house = p.rec.batteryLifetimeDebug().batterySources!.panels.find((x) => x.label !== 'Garage panel')!;
    // v1.216.2 kept R0's base at the skip: the cap allowed R1's import too, and the merged integral (1,116.7 Wh) bound.
    near(house.gridBeforeCapWh - house.cutWh, houseImport, 0.5, 'the house slots\' grid: that import, not more');
    near(house.importWh ?? Number.NaN, houseImport, 0.5, 'the cap reads the import since the new watermark');
    near(g(p) - g0, houseImport + 1_000 * 10 / 60, 0.5, 'with the garage\'s dark slot over [R1, R3] (no main: not capped; R1\'s window went with its write)');
  } finally { p.close(); }
});

test('★★ (review rv5-docs-1, rv6) the bridge holds at the rollup whose write fails: a dark slot\'s window across both is held to the import Grid Import (Home) counted at the booking rollup, which cuts its own grid (an under-count)', () => {
  const p = new Plant(NIGHT);
  try {
    // The crossFeed house: slot 1's Core, dark, takes 3 kW from the grid; slot 3's supplies 2 kW that slot 2's takes; the
    // main imports 3.4 kW. The garage (no main) meters its dark Core at 1 kW.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    const g0 = g(p);
    const t0 = p.clock;
    triggerOn(p, 'rv5_b_boom', GRID_KEY);
    p.run(5); // R1: the bridge holds, Grid Import (Home) advances, the write fails
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R1');
    assert.equal(sourcesState(p), 'failed', 'precondition: R1\'s write failed');
    triggerOff(p, 'rv5_b_boom');
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); }); // R2: both advance, the rows behind
    const t2 = p.clock;
    // Entries: slot 1's dark window [R0, R2] (500 Wh, the bridge held at R1) and slot 2's reporting window [R1, R2]
    // (166.7 Wh from slot 3's Core). v1.216.4 (review rv6): the rows are behind at R2 (R1's write failed), so the cap is
    // what Grid Import (Home) counted at R2, 3.4 kW × 5 min: slot 1's own grid is cut with slot 2's intake, an under-count
    // the main's import over [R0, R2] (566.7 Wh, v1.216.3's cap here) would not make, but never more than was counted.
    near(houseImportAsBooked(p, [[t0, t2]]), 3_400 * 10 / 60, 0.5, 'precondition: the main over [R0, R2]');
    near(cutDbg(p).panels.find((x) => x.label !== 'Garage panel')!.importWh, 3_400 * 5 / 60, 0.5, 'the cap: the import counted at R2');
    near(g(p) - g0, 3_400 * 5 / 60 + 1_000 * 10 / 60, 0.5, 'the house held to the import counted at R2, with the garage\'s dark slot');
  } finally { p.close(); }
});

test('★★ (review rv5-cap-1) Grid Import (Home)\'s per-panel total never written: the cap is the 0 it holds, never the main\'s fresh integral', () => {
  const p = new Plant(NIGHT);
  try {
    for (const ev of ['INSERT', 'UPDATE']) p.db.exec(`CREATE TRIGGER rv5_cum_${ev.toLowerCase()} BEFORE ${ev} ON battery_sources_main_cum BEGIN SELECT RAISE(ABORT, 'injected cum'); END;`);
    // The lagging window of chargeRisesAcrossALaggingWindow: the fresh integral over it (1,116.7 Wh) exceeds what Grid
    // Import (Home) booked (1,016.7 Wh).
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p, 1_000);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    stallSecondAtWindowEnd(p);
    const t0 = p.clock;
    p.run(5, (_t, m) => { if (m >= 4) p.panelStale = true; });
    assert.ok(bridgeHeld(p), 'precondition: the bridge held');
    const t1 = p.clock;
    p.run(5, (_t, m) => { if (m === 1) { p.panelStale = false; unstallSecond(p); reportingNightCharge(p, 3_000); } });
    const t2 = p.clock;
    assert.equal((p.db.prepare('SELECT COUNT(*) AS n FROM battery_sources_main_cum').get() as { n: number }).n, 0, 'precondition: no total was ever written');
    const house = p.rec.batteryLifetimeDebug().batterySources!.panels.find((x) => x.label !== 'Garage panel')!;
    near(house.importWh ?? Number.NaN, 0, 1e-9, 'the cap reads the total it has: none');
    assert.ok(house.gridBeforeCapWh - house.cutWh <= houseImportAsBooked(p, [[t0, t1], [t1, t2]]) + 0.5, 'never above what Grid Import (Home) booked');
    near(house.gridBeforeCapWh - house.cutWh, 0, 0.5, 'a lower cap, as the log line says');
    assert.equal(p.logs.filter((l) => l.includes('per-panel total could not be written (injected cum)')).length, 1, 'said once');
  } finally { p.close(); }
});

/* ── review rv6: the cap errs in one direction. With the rows behind Grid Import (Home) at a booking rollup, a dark window
 *    held from before its watermark is dropped and the rest is held to the import it counted at that rollup; otherwise
 *    to the import since the base. Where the main reads, booked never exceeds what Grid Import (Home) counted for it since
 *    the last booking; that is not always within the main's import over the windows booked (rv7-F1) ─────────────────── */

/** Grid Import (Home)'s running total for the house main (battery_sources_main_cum): what it counted for it. */
const houseCum = (p: P): number => (p.db.prepare('SELECT wh FROM battery_sources_main_cum WHERE panel_sn = ?').get(PANEL) as { wh: number } | undefined)?.wh ?? 0;
const dropLines = (p: P, from: number): string[] => lines(p, from).filter((l) => l.includes('is not booked: the import Grid Import (Home) counted for it is not known'));

/** rv6-heldalone-fresh — rv4-cap-1 Case A (the house Cores, dark, take 3 × 3 kW, main 9.4 kW; the garage, with a main,
 *  stalls so Grid Import (Home) holds at R1 while the house rows stop after minute 1) with ONE failed write at R2, the
 *  rollup that would book the held window, where the rows resume with the charge stopped and Grid Import (Home) counts
 *  [R0, R2] merged. `skip`: R3 holds again (skipTo) and R4 books; otherwise R3 books. */
const caseAWithAFailedWrite = (skip: boolean): { booked: number; counted: Array<[string, number]>; drops: string[]; dropped: number } => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.goDark([3_000, 3_000, 3_000]);
    p.gridHomeW = 3 * 3_000 + 400;
    p.run(10);
    stallSecondAtWindowEnd(p); // R0
    const g0 = g(p);
    const n0 = p.logs.length;
    const c: Array<[string, number]> = [['R0', houseCum(p)]];
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (_t, m) => { if (m >= 2) p.panelStale = true; }); // R1
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) held at R1');
    near(p.rec.batteryLifetimeDebug().batterySources!.heldGridWh, 750, 0.5, 'precondition: the house slots\' grid held at R1');
    triggerOn(p, 'rv6_caf_boom', GRID_KEY);
    p.run(5, (t, m) => {
      if (m === 1) { p.panelStale = false; unstallSecond(p); p.sourceWatts = [0, 0, 0]; p.gridHomeW = 400; }
      if (skip && m === 5) p.second = { ...p.second!, stalledAt: t };
    }); // R2
    assert.equal(sourcesState(p), 'failed', 'precondition: R2\'s write failed');
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, p.clock, 'precondition: Grid Import (Home) advanced at R2');
    triggerOff(p, 'rv6_caf_boom');
    c.push(['R2', houseCum(p)]);
    if (skip) {
      p.run(5); // R3: Grid Import (Home) holds; the rows behind: skipTo
      assert.equal(row(p, REPORTING_KEY)!.ts, p.clock - 5 * MIN, 'precondition: the watermark moved on to R2');
      p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); }); // R4 books
    } else {
      p.run(5); // R3 books
    }
    c.push([skip ? 'R4' : 'R3', houseCum(p)]);
    return { booked: g(p) - g0, counted: c, drops: dropLines(p, n0), dropped: cutDbg(p).droppedGridWh };
  } finally { p.close(); }
};

test('★★★ (review rv6-heldalone-fresh) rv4-cap-1 Case A, then a failed write at the rollup that would book the held window: it is dropped, never booked above what Grid Import (Home) counted', () => {
  const r = caseAWithAFailedWrite(false);
  const [[, c0], [, c2], [, c3]] = r.counted;
  near(c2 - c0, 591.7, 0.1, 'precondition: Grid Import (Home) counted [R0, R2] merged (591.7 Wh)');
  near(c3 - c2, 33.3, 0.1, 'precondition: and [R2, R3] (33.3 Wh)');
  // v1.216.3 checked the held [R0, R1] alone against the main's fresh integral over it (783.3 Wh, held from minute 1) and
  // booked its 750 Wh whole, above the 625 Wh Grid Import (Home) counted for [R0, R3]. The rows are behind at R3: the held
  // window is dropped, and R3's windows (the charge stopped) have no grid.
  near(r.booked, 0, 0.5, 'nothing booked: an under-count, never above the 625 Wh counted');
  near(r.dropped, 750, 0.5, 'the held window dropped');
  assert.deepEqual(r.drops, ['battery sources: the dark slots\' grid held from before Grid Import (Home)\'s last update (0.750 kWh) is not booked: the import Grid Import (Home) counted for it is not known (since it was held, the rows fell behind Grid Import (Home): a write failed, the split stopped, an older release ran or the clock stepped back; or the cap\'s base was not valid)'], 'said once, with its grid');
});

test('★★★ (review rv6-heldalone-fresh) the same with a held rollup after the failed write (skipTo): the held window is held to the import since the new watermark', () => {
  const r = caseAWithAFailedWrite(true);
  const [[, c0], [, c2], [, c4]] = r.counted;
  near(c2 - c0 + c4 - c2, 591.7 + 66.7, 0.1, 'precondition: Grid Import (Home) counted [R0, R2] and [R2, R4] (658.3 Wh)');
  // v1.216.3 booked 750 Wh: the re-based skip dropped the only figure covering the held window, which kept its fresh
  // bound. R4 books it under the import Grid Import (Home) counted since R2 (66.7 Wh: the charge had stopped).
  near(r.booked, c4 - c2, 0.5, 'the import since the new watermark, not more');
  assert.deepEqual(r.drops, [], 'nothing dropped at R4: the rows are level');
});

test('★★★ (review rv6-span-group) two dark slots held at one rollup with different starts, then a failed write: the main\'s import is not used twice', () => {
  const p = new Plant(NIGHT);
  try {
    // The crossFeed house: slot 1's Core, dark, takes 3 kW from the grid; slot 3's gives 2 kW that slot 2's takes; the
    // main imports 3.4 kW. Slot 2's Core goes dark at minute 1 of R1, so its held window starts later than slot 1's.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    const g0 = g(p);
    const c0 = houseCum(p);
    const t0 = p.clock;
    const n0 = p.logs.length;
    p.run(5, (t, m) => { if (m === 1) p.setOnline(false, [CORES[1]], t); }); // R1: Grid Import (Home) holds
    const t1 = p.clock;
    const held = (p.db.prepare('SELECT since_ts FROM battery_sources_pending ORDER BY slot').all() as Array<{ since_ts: number }>).map((h) => Number(h.since_ts));
    assert.ok(held.length === 2 && held[0] !== held[1], 'precondition: two held windows with different starts');
    triggerOn(p, 'rv6_span_boom', GRID_KEY);
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); }); // R2: Grid Import (Home) advances; the write fails
    assert.equal(sourcesState(p), 'failed', 'precondition: R2\'s write failed');
    triggerOff(p, 'rv6_span_boom');
    const c2 = houseCum(p);
    const t2 = p.clock;
    p.run(5); // R3 books
    // v1.216.3 checked the two held windows apart over overlapping spans (383.3 Wh held against 283.3 Wh of import over
    // [R0, R1]) and booked 666.7 Wh: above the main's import over the windows it booked, [R0, R1] and [R2, R3], though
    // within what Grid Import (Home) counted since R0, the last booking. Both are dropped; R3's 416.7 Wh of entries are
    // held to what Grid Import (Home) counted at R3.
    near(houseCum(p) - c0, 850, 0.1, 'precondition: Grid Import (Home) counted 850 Wh since the last booking (R0)');
    near(houseImportAsBooked(p, [[t0, t1], [t2, p.clock]]), 566.7, 0.1, 'precondition: the main imported 566.7 Wh over [R0, R1] and [R2, R3]');
    near(houseCum(p) - c2, houseImportAsBooked(p, [[t2, p.clock]]), 0.1, 'precondition: the count at R3 is the main over [R2, R3]');
    near(g(p) - g0, houseCum(p) - c2, 0.5, 'booked: the import counted at R3, not more');
    near(cutDbg(p).droppedGridWh, 250 + 2_000 * 4 / 60, 0.5, 'both held windows dropped');
    assert.equal(dropLines(p, n0).length, 1, 'said once');
  } finally { p.close(); }
});

test('★★★ (review rv6-step3-two-failures) two failed writes, the second at a rollup the bridge holds across a house row gap: the window that books is held to the import counted at its rollup', () => {
  const p = new Plant(NIGHT);
  try {
    // The house Cores, dark, take 3 × 1 kW (main 3.4 kW), rising to 3 × 3 kW (main 9.4 kW) inside a house row gap; the
    // garage (no main) meters its dark Core at 1 kW.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    p.goDark([1_000, 1_000, 1_000]);
    p.gridHomeW = 3 * 1_000 + 400;
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(15); // R0
    triggerOn(p, 'rv6_tf1_boom', GRID_KEY);
    stallSecondAtWindowEnd(p); // R1: the write fails; the bridge advances; the garage stalls at its last minute
    assert.equal(sourcesState(p), 'failed', 'precondition: R1\'s write failed');
    assert.ok(!bridgeHeld(p), 'precondition: the bridge advanced at R1');
    triggerOff(p, 'rv6_tf1_boom');
    const t1 = p.clock;
    triggerOn(p, 'rv6_tf2_boom', GRID_KEY);
    p.run(5, (_t, m) => { if (m >= 4) p.panelStale = true; }); // R2: the bridge holds, Grid Import (Home) advances
    assert.equal(sourcesState(p), 'failed', 'precondition: R2\'s write failed');
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R2');
    triggerOff(p, 'rv6_tf2_boom');
    const t2 = p.clock;
    const c2 = houseCum(p);
    p.run(5, (_t, m) => { if (m === 1) { p.panelStale = false; unstallSecond(p); p.goDark([3_000, 3_000, 3_000]); p.gridHomeW = 3 * 3_000 + 400; } }); // R3
    const t3 = p.clock;
    const counted = houseImportAsBooked(p, [[t1, t2], [t2, t3]]);
    near(counted, 1_016.7, 0.1, 'precondition: Grid Import (Home) counted the house main over [R1, R3] in two windows');
    const house = cutDbg(p).panels.find((x) => x.label !== 'Garage panel')!;
    // The house's dark window [R1, R3] comes back merged. v1.216.2 and v1.216.3 held it to the import since R0's base
    // (1,300 Wh, R1's lost window in it), so the merged fresh integral bound: 1,050 Wh. The rows are behind: it is held
    // to what Grid Import (Home) counted at R3, cutting some of the slots' own [R1, R2] grid (an under-count).
    near(house.gridBeforeCapWh, 1_050, 0.5, 'the slots\' grid before the check: 1,050 Wh');
    near(house.importWh, houseCum(p) - c2, 0.5, 'the cap: the import counted at R3');
    near(house.gridBeforeCapWh - house.cutWh, houseCum(p) - c2, 0.5, 'booked: that import');
    assert.ok(house.gridBeforeCapWh - house.cutWh <= counted + 0.5, 'never above what Grid Import (Home) counted for [R1, R3]');
  } finally { p.close(); }
});

test('★★★ (review rv6) no valid base (the watermark moved since it was written, as after an older release): the lagging window is held to the import counted at the booking rollup, never the main\'s merged integral', () => {
  const p = new Plant(NIGHT);
  try {
    // rv4-cap-1 Case B: the house Cores report 3 × 1 kW (main 3.4 kW); the garage's dark slot (no main) stalls, so the
    // bridge holds at R1 while Grid Import (Home) advances; the house rows stop at minute 4 of R1 and resume at minute 1
    // of R2 with the charge at 3 × 3 kW. The base is made invalid at R0 (its mark no longer the reporting watermark).
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 };
    p.establishHeld();
    reportingNightCharge(p, 1_000);
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(10);
    stallSecondAtWindowEnd(p); // R0
    p.db.prepare("UPDATE battery_sources_main SET mark_ts = mark_ts - 1").run();
    p.crash({ keepProjection: true });
    const t0 = p.clock;
    p.run(5, (_t, m) => { if (m >= 4) p.panelStale = true; }); // R1
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R1');
    const t1 = p.clock;
    const c1 = houseCum(p);
    p.run(5, (_t, m) => { if (m === 1) { p.panelStale = false; unstallSecond(p); reportingNightCharge(p, 3_000); } }); // R2
    const t2 = p.clock;
    const counted = houseImportAsBooked(p, [[t0, t1], [t1, t2]]);
    near(counted, 1_016.7, 0.1, 'precondition: Grid Import (Home) counted the house main over [R0, R2] in two windows');
    const house = cutDbg(p).panels.find((x) => x.label !== 'Garage panel')!;
    // v1.216.3 held it to the main's fresh integral over [R0, R2] alone (1,116.7 Wh) and booked 1,050 Wh.
    near(house.importWh, houseCum(p) - c1, 0.5, 'the cap: the import counted at R2');
    near(house.gridBeforeCapWh - house.cutWh, houseCum(p) - c1, 0.5, 'booked: that import, an under-count');
    assert.ok(house.gridBeforeCapWh - house.cutWh <= counted + 0.5, 'never above what Grid Import (Home) counted');
  } finally { p.close(); }
});

/** `n` minutes (fewer than 5), then one rollup and a published read: run() rolls up only every 5 minutes. */
const rollupAfter = (p: P, n: number, each: (t: number, m: number) => void = () => {}): void => {
  assert.ok(n < 5, 'run() would roll up inside');
  p.run(n, each);
  p.rec.rollupLifetime();
  p.read();
};

/** rv7-F1 — the crossFeed house with every Core dark: slot 1 takes 3 kW from the grid, slot 3's Core gives 2 kW that slot
 *  2's takes; the main imports 3.4 kW. The garage (with a main) stalls at the last minute of R0, so Grid Import (Home)
 *  pauses at R1 and R2 (3 min apart) while the bridge books the house slots: their grid (5 kW) is held. `fail`: the
 *  counters' write fails at R2. R3 (3 min on): the garage is back, both advance, R3 books. From R0 on. */
const failedWriteWhileGridImportPaused = (fail: boolean) => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.goDark([3_000, 2_000, -2_000]);
    p.gridHomeW = 3_400;
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    const g0 = g(p);
    const c0 = houseCum(p);
    const t0 = p.clock;
    const n0 = p.logs.length;
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    rollupAfter(p, 3); // R1
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) paused at R1');
    near(cutDbg(p).heldGridWh, 5_000 * 3 / 60, 0.5, 'precondition: the house slots\' grid held at R1');
    if (fail) triggerOn(p, 'rv7_f1_boom', GRID_KEY);
    rollupAfter(p, 3); // R2
    if (fail) triggerOff(p, 'rv7_f1_boom');
    assert.equal(sourcesState(p), fail ? 'failed' : 'booked', `precondition: R2's write ${fail ? 'failed' : 'committed'}`);
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) paused at R2');
    assert.ok(row(p, GRID_KEY)!.ts >= gh0.ts, 'precondition: from Grid\'s row level with Grid Import (Home)\'s after R2');
    rollupAfter(p, 3, (_t, m) => { if (m === 1) unstallSecond(p); }); // R3
    const t3 = p.clock;
    const house = cutDbg(p).panels.find((x) => x.label !== 'Garage panel')!;
    return {
      booked: g(p) - g0,
      counted: houseCum(p) - c0,
      mainOverBooked: houseImportAsBooked(p, fail ? [[t0, t0 + 3 * MIN], [t0 + 6 * MIN, t3]] : [[t0, t3]]),
      importWh: house.importWh,
      dropped: cutDbg(p).droppedGridWh,
      drops: dropLines(p, n0),
    };
  } finally { p.close(); }
};

test('★★★ (review rv7-F1) the counters\' write fails at an update where Grid Import (Home) also paused: the rows stay level, and the next booking holds the grid held from before it to the import since the last booking, which takes in the failed update\'s; nothing dropped, no line', () => {
  const r = failedWriteWhileGridImportPaused(true);
  // The windows booked: [R0, R1] (held, 250 Wh) and [R2, R3] (250 Wh); R2's window is booked by neither path. The rows
  // are level at R3 and the base valid, so the cap is what Grid Import (Home) counted since R0, [R0, R3] merged
  // (3.4 kW × 9 min), which includes R2's window. The per-update rule gives the same figure here (Grid Import (Home)
  // paused since R0) and drops nothing (the held window starts at its watermark). v1.216.3 booked the same.
  near(r.counted, 3_400 * 9 / 60, 0.1, 'precondition: Grid Import (Home) counted 510 Wh since R0');
  near(r.importWh, r.counted, 0.5, 'the cap: the import since the last booking');
  near(r.booked, 5_000 * 6 / 60, 0.5, 'booked: 500 Wh, within the 510 Wh counted since the last booking');
  assert.ok(r.booked <= r.counted + 0.5, 'never above what Grid Import (Home) counted since the last booking');
  near(r.mainOverBooked, 3_400 * 6 / 60, 0.1, 'the main imported 340 Wh over the windows booked: the count is not within it');
  near(r.dropped, 0, 1e-9, 'nothing dropped');
  assert.deepEqual(r.drops, [], 'no line');
});

test('★★ (review rv7-F1) control: no failure: the three windows booked, held to the import since the last booking', () => {
  const r = failedWriteWhileGridImportPaused(false);
  near(r.counted, 3_400 * 9 / 60, 0.1, 'precondition: Grid Import (Home) counted 510 Wh since R0');
  near(r.booked, r.counted, 0.5, 'booked: the 510 Wh counted (the slots\' 750 Wh cut to it)');
  near(r.mainOverBooked, r.counted, 0.1, 'the main over the windows booked');
  assert.ok(failedWriteWhileGridImportPaused(true).booked <= r.booked + 0.5, 'the run with the failure books no more than this one');
  assert.deepEqual(r.drops, [], 'no line');
});

test('★★ (review rv5-cap-2, rv5-docs-4) a running-total failure that ends the transaction: the rollup fails with that error itself, writes no part of it, and the next books every counter as if it had not happened', () => {
  const KEYS = ['fleet_grid_home_wh', 'circuit_1_wh', GRID_KEY, 'fleet_battery_charge_wh', 'fleet_pv_wh', 'fleet_grid_import_wh'];
  const runIt = (inject: boolean): { thrown: string | null; ghHeld: boolean; out: Record<string, number | null> } => {
    const p = new Plant(NIGHT);
    try {
      p.establishHeld();
      reportingNightCharge(p);
      p.run(10);
      const gh0 = row(p, 'fleet_grid_home_wh')!;
      if (inject) for (const ev of ['INSERT', 'UPDATE']) p.db.exec(`CREATE TRIGGER rv5_cum_rb_${ev.toLowerCase()} BEFORE ${ev} ON battery_sources_main_cum BEGIN SELECT RAISE(ROLLBACK, 'injected cum rollback'); END;`);
      let thrown: string | null = null;
      try { p.run(5); } catch (e: any) { thrown = String(e?.message ?? e); }
      const ghHeld = row(p, 'fleet_grid_home_wh')!.ts === gh0.ts;
      if (inject) for (const ev of ['insert', 'update']) p.db.exec(`DROP TRIGGER rv5_cum_rb_${ev}`);
      p.clock = gh0.ts + 5 * MIN;
      p.run(10);
      return { thrown, ghHeld, out: Object.fromEntries(KEYS.map((k) => [k, row(p, k)?.wh ?? null])) };
    } finally { p.close(); }
  };
  const ctl = runIt(false);
  const bad = runIt(true);
  assert.equal(ctl.thrown, null, 'precondition: the control runs through');
  assert.match(bad.thrown ?? '', /injected cum rollback/, 'the error that ended the transaction, not the savepoint it took with it');
  assert.ok(bad.ghHeld, 'Grid Import (Home) is not written at that rollup (the transaction is gone)');
  for (const k of KEYS) near(Number(bad.out[k]), Number(ctl.out[k]), 0.5, `${k}: the next rollup books it all`);
});

test('★ (review rv5-cap-4) the dark grid held while Grid Import (Home) held is booked at the next rollup where both it and the energy bridge advance', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    darkNightCharge(p); // 3 × 2 kW, the main 6.4 kW: no cut
    p.run(10);
    stallSecondAtWindowEnd(p);
    const g0 = g(p);
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5, (_t, m) => { if (m === 4) p.panelStale = true; }); // R1: Grid Import (Home) holds; the bridge books minutes 1-3
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) held at R1');
    const held = p.rec.batteryLifetimeDebug().batterySources!.heldGridWh;
    assert.ok(held > 0, 'precondition: dark grid held at R1');
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); }); // R2: Grid Import (Home) advances, the house still stale
    assert.ok(row(p, 'fleet_grid_home_wh')!.ts > gh0.ts, 'precondition: Grid Import (Home) advanced at R2');
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R2');
    near(g(p) - g0, 0, 0.5, 'R2: still held (the bridge did not advance)');
    p.run(5, (_t, m) => { if (m === 1) p.panelStale = false; }); // R3: both advance
    near(g(p) - g0, 3 * 2_000 * 15 / 60, 0.5, 'R3: the held grid with the rest, once');
  } finally { p.close(); }
});

/* ── review rv5 (the log episodes): read back only while BOTH rows are the ones the write left (gh_ts), moved on only
 *    by a write that commits, written under a savepoint of their own, evaluated nothing by a rollup at or before the last
 *    write, and kept only for places still listed ─────────────────────────────────────────────────────────────────── */

const SOURCES_TABLES = ['battery_sources_episodes', 'battery_sources_main', 'battery_sources_pending', 'battery_sources_spans', 'battery_sources_main_cum', 'battery_sources_booked'];
/** While these triggers stand the recorder behaves as a release without the two counters (v1.215.0 or earlier): every
 *  other counter advances, Grid Import (Home) included; the two rows, the reporting row and every battery_sources_* table
 *  are left as they are. */
const preCounterReleaseOn = (p: P): void => {
  [GRID_KEY, SOLAR_KEY, REPORTING_KEY].forEach((k, i) => {
    for (const ev of ['INSERT', 'UPDATE']) p.db.exec(`CREATE TRIGGER pre_${i}_${ev.toLowerCase()} BEFORE ${ev} ON lifetime_totals WHEN NEW.metric_key = '${k}' BEGIN SELECT RAISE(IGNORE); END;`);
  });
  SOURCES_TABLES.forEach((t, i) => {
    for (const ev of ['INSERT', 'UPDATE', 'DELETE']) p.db.exec(`CREATE TRIGGER pre_t${i}_${ev.toLowerCase()} BEFORE ${ev} ON ${t} BEGIN SELECT RAISE(IGNORE); END;`);
  });
};
const preCounterReleaseOff = (p: P): void => {
  for (const name of (p.db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'pre_%'").all() as Array<{ name: string }>).map((r) => r.name)) p.db.exec(`DROP TRIGGER ${name}`);
};
/** A graceful stop, `hours` of a release without the two counters, and a return to this one. Returns the return's instant
 *  and the log's length then. */
const runAPreCounterRelease = (p: P, hours: number): { back: number; n0: number } => {
  const gTs = row(p, GRID_KEY)!.ts;
  const ghTs = row(p, 'fleet_grid_home_wh')!.ts;
  p.rec.close();
  preCounterReleaseOn(p);
  p.crash({ keepProjection: true });
  p.run(hours * 60);
  p.rec.close();
  preCounterReleaseOff(p);
  assert.equal(row(p, GRID_KEY)!.ts, gTs, 'precondition: the older release left from Grid\'s row as it was');
  assert.ok(row(p, 'fleet_grid_home_wh')!.ts > ghTs, 'precondition: and advanced Grid Import (Home)');
  const back = p.clock;
  const n0 = p.logs.length;
  p.crash({ keepProjection: true });
  return { back, n0 };
};

test('★★★ (review rv5-ep-1) after 6 h of a release without the two counters (v1.215.0 or earlier), a cut still under way is not read back: logged again, from the return', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    p.run(30, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    assert.ok(episodeOf(p, 'cut'), 'precondition: a cut episode under way');
    const { back, n0 } = runAPreCounterRelease(p, 6);
    p.run(10);
    const ep = episodeOf(p, 'cut')!;
    assert.ok(ep.sinceMs > back, `the episode counts from the return, not from before the older release ran (since ${new Date(ep.sinceMs).toISOString()})`);
    assert.equal(ep.rollups, 2, 'over the rollups since the return');
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'its open line is logged again, from the return');
  } finally { p.close(); }
});

test('★★★ (review rv5-ep-1) the same for a 6 h house-panel stall: each slot\'s episode logged again, from the return', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(20);
    p.panelStale = true;
    p.run(60);
    assert.ok(episodeOf(p, 'unmetered', 'slot 1'), 'precondition: slot 1 unmetered');
    const { back, n0 } = runAPreCounterRelease(p, 6);
    p.run(10);
    const ep = episodeOf(p, 'unmetered', 'slot 1')!;
    assert.ok(ep.sinceMs > back, 'counts from the return');
    assert.equal(lines(p, n0).filter((l) => l.startsWith('battery sources: slot 1 —') && l.includes('booked nothing for its window')).length, 1, 'logged again, from the return');
  } finally { p.close(); }
});

const episodesColumns = (p: P): string[] => (p.db.prepare('PRAGMA table_info(battery_sources_episodes)').all() as Array<{ name: string }>).map((c) => c.name);

test('★★★ (review rv5-ep-1) a v1.216.2 database: gh_ts is added once, the rows v1.216.2 wrote are not read back, and v1.216.2\'s own statements still run on the table', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    p.run(30, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    assert.ok(episodeOf(p, 'cut'), 'precondition: a cut episode under way');
    p.rec.close();
    // The table as v1.216.2 created it, holding what v1.216.2 wrote at its last rollup (its eight columns).
    const V2_COLS = 'kind, panel_sn, slot, since_ts, rollups, wh, logged, written_ts';
    const kept = p.db.prepare(`SELECT ${V2_COLS} FROM battery_sources_episodes`).all() as Array<Record<string, number | string>>;
    assert.equal(kept.length, 1, 'precondition: the cut kept');
    p.db.exec('DROP TABLE battery_sources_episodes');
    p.db.exec(`CREATE TABLE battery_sources_episodes (kind TEXT NOT NULL, panel_sn TEXT NOT NULL, slot INTEGER NOT NULL, since_ts INTEGER NOT NULL, rollups INTEGER NOT NULL, wh REAL NOT NULL, logged INTEGER NOT NULL, written_ts INTEGER NOT NULL, PRIMARY KEY (kind, panel_sn, slot))`);
    const v2Insert = p.db.prepare(`INSERT INTO battery_sources_episodes (${V2_COLS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    for (const r of kept) v2Insert.run(r.kind, r.panel_sn, r.slot, r.since_ts, r.rollups, r.wh, r.logged, r.written_ts);
    const back = p.clock;
    const n0 = p.logs.length;
    p.crash({ keepProjection: true }); // this release over v1.216.2's database: it starts
    assert.deepEqual(episodesColumns(p).filter((c) => c === 'gh_ts'), ['gh_ts'], 'the column is added');
    p.run(10);
    const ep = episodeOf(p, 'cut')!;
    assert.ok(ep.sinceMs > back, 'a row v1.216.2 wrote (gh_ts 0) is not read back: the cut counts from the return');
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'and is logged again, once');
    // Back to v1.216.2: its CREATE TABLE IF NOT EXISTS is a no-op, and its statements name their columns.
    p.rec.close();
    p.db.exec('DELETE FROM battery_sources_episodes');
    for (const r of kept) v2Insert.run(r.kind, r.panel_sn, r.slot, r.since_ts, r.rollups, r.wh, r.logged, row(p, GRID_KEY)!.ts);
    const v2Read = p.db.prepare(`SELECT kind, panel_sn, slot, since_ts, rollups, wh, logged FROM battery_sources_episodes WHERE written_ts = ? AND written_ts > 0`).all(row(p, GRID_KEY)!.ts);
    assert.equal(v2Read.length, 1, 'v1.216.2 writes and reads its rows on the new table');
    const n1 = p.logs.length;
    p.crash({ keepProjection: true }); // and this release again: the column is there, nothing to add
    assert.equal(episodesColumns(p).filter((c) => c === 'gh_ts').length, 1, 'added once');
    p.run(10);
    assert.equal(lines(p, n1).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'v1.216.2\'s row is not read back: logged again');
  } finally { try { p.close(); } catch { /* a recorder that did not start over the table leaves the closed one */ } }
});

test('★★ (review rv5-ep-1) a crash right after a rollup where Grid Import (Home) held: the episodes are read back (kept with Grid Import (Home)\'s ts, not the write\'s instant)', () => {
  const p = new Plant(NIGHT);
  try {
    // The crossFeed house of heldThenFailedWrite: slot 2's intake from slot 3's Core is cut every window.
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    const before = episodeOf(p, 'cut')!;
    assert.ok(before, 'precondition: a cut under way');
    const gh = row(p, 'fleet_grid_home_wh')!.ts;
    p.run(5); // R1: Grid Import (Home) holds; the counters and the episodes commit
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh, 'precondition: Grid Import (Home) held');
    assert.equal(row(p, GRID_KEY)!.ts, p.clock, 'precondition: the write committed');
    const n0 = p.logs.length;
    p.crash({ keepProjection: true });
    p.run(10, (_t, m) => { if (m === 1) unstallSecond(p); });
    assert.equal(episodeOf(p, 'cut')?.sinceMs, before.sinceMs, 'the cut keeps its start');
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 0, 'and is not logged again');
  } finally { p.close(); }
});

/** rv5-ep-2: the counters' write fails (from Grid's row refuses it) while `on`. */
const failGridWrite = (p: P, on: boolean): void => {
  if (on) triggerOn(p, 'rv5_ep2', GRID_KEY); else triggerOff(p, 'rv5_ep2');
};

/** rv5-ep-2: a cut under way ends at a rollup whose write fails; then `crash` or not. The end lines over the run. */
const cutEndsAtAFailedWrite = (crash: boolean): string[] => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    const n0 = p.logs.length;
    p.run(30, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    assert.ok(episodeOf(p, 'cut'), 'precondition: a cut episode under way');
    failGridWrite(p, true);
    p.run(5, (_t, m) => { if (m === 1) p.gridHomeW = 2_000; }); // the cut ends at this rollup; its write fails
    failGridWrite(p, false);
    assert.equal(cutDbg(p).state, 'failed', 'precondition: the write failed');
    assert.deepEqual(lines(p, n0).filter((l) => l.includes('no intake above the panel')), [], 'no end line from a write that did not commit');
    assert.ok(episodeOf(p, 'cut'), 'the episode stays as the last committed write left it');
    if (crash) p.crash({ keepProjection: true });
    p.run(10);
    return lines(p, n0).filter((l) => l.includes('no intake above the panel'));
  } finally { p.close(); }
};

test('★★ (review rv5-ep-2) the cut ends at a rollup whose write fails: its end line is logged once, by the next rollup that commits', () => {
  assert.equal(cutEndsAtAFailedWrite(false).length, 1);
});

test('★★ (review rv5-ep-2) the same with a crash after the failed write: never a second end line (the kept episodes are not read back: Grid Import (Home) moved on at the failed rollup)', () => {
  assert.deepEqual(cutEndsAtAFailedWrite(true), []);
});

test('★★ (review rv5-ep-2) a cut opens at rollups whose writes fail, then a crash: one open line for the one episode', () => {
  const p = new Plant(DAY);
  try {
    coreToCore(p);
    p.establishHeld();
    p.run(10);
    const n0 = p.logs.length;
    failGridWrite(p, true);
    p.run(10, (_t, m) => { if (m === 1) p.gridHomeW = 1_000; });
    failGridWrite(p, false);
    assert.equal(cutDbg(p).state, 'failed');
    assert.equal(episodeOf(p, 'cut'), undefined, 'a rollup whose write failed leaves the episodes as the last committed write did');
    p.crash({ keepProjection: true });
    p.run(15);
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'one open line for one episode');
  } finally { p.close(); }
});

test('★★ (review rv5-ep-3) a fault confined to battery_sources_episodes for an hour: both counters book every window, said once; the table keeps its last good write', () => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(20);
    const g0 = g(p);
    const b0 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    const w0 = (p.db.prepare('SELECT MAX(written_ts) AS w FROM battery_sources_episodes').get() as { w: number | null }).w;
    p.db.exec(`INSERT INTO battery_sources_episodes (kind, panel_sn, slot, since_ts, rollups, wh, logged, written_ts) VALUES ('x', '', 0, 0, 0, 0, 0, 0)`);
    p.db.exec(`CREATE TRIGGER rv5_ep_boom BEFORE DELETE ON battery_sources_episodes BEGIN SELECT RAISE(ABORT, 'injected episodes table fault'); END;`);
    const n0 = p.logs.length;
    p.run(60);
    assert.equal(cutDbg(p).state, 'booked', 'the counters\' write commits');
    const kept = p.db.prepare('SELECT kind, written_ts FROM battery_sources_episodes ORDER BY kind').all() as Array<{ kind: string; written_ts: number }>;
    p.db.exec('DROP TRIGGER rv5_ep_boom');
    near(g(p) - g0, p.rec.batteryLifetimeDebug().bridge.chargeWh - b0, 1, 'from Grid books the hour: the bridge\'s Battery Energy In');
    assert.deepEqual(lines(p, n0).filter((l) => l.includes('log episodes could not be written')),
      ['battery sources: the log episodes could not be written (injected episodes table fault) — the two counters are written; a condition under way at a restart is logged again, from that start'], 'said once');
    assert.ok(kept.every((r) => r.written_ts === 0 || r.written_ts === w0), 'the table keeps what it held: a restart does not read it back');
    p.run(5);
    assert.ok((p.db.prepare("SELECT COUNT(*) AS n FROM battery_sources_episodes WHERE kind = 'x'").get() as { n: number }).n === 0, 'written again once the fault clears');
  } finally { p.close(); }
});

test('★★ (review rv5-ep-3) the episodes\' write refused at a rollup where Grid Import (Home) holds, then a crash: rows the counters moved past are not read back; the condition is logged again, from the restart', () => {
  const p = new Plant(NIGHT);
  try {
    // The crossFeed house of heldThenFailedWrite: slot 2's intake from slot 3's Core is cut every window (133.3 Wh).
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.sourceWatts = [3_000, 2_000, -2_000];
    p.coreAcIn = [0, 2_000, 0];
    p.gridHomeW = 3_400;
    p.setOnline(false, [CORES[0]], p.clock);
    p.run(15);
    stallSecondAtWindowEnd(p); // R0
    assert.ok(episodeOf(p, 'cut'), 'precondition: a cut under way');
    const gh = row(p, 'fleet_grid_home_wh')!.ts;
    p.db.exec(`CREATE TRIGGER rv5_ep_refuse BEFORE DELETE ON battery_sources_episodes BEGIN SELECT RAISE(ABORT, 'injected episodes refusal'); END;`);
    p.run(5); // R1: the garage (with a main) stalled, Grid Import (Home) holds; the counters commit, the episodes do not
    p.db.exec('DROP TRIGGER rv5_ep_refuse');
    const stale = p.db.prepare('SELECT DISTINCT written_ts, gh_ts FROM battery_sources_episodes').all() as Array<{ written_ts: number; gh_ts: number }>;
    assert.equal(cutDbg(p).state, 'booked', 'precondition: the counters committed');
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh, 'precondition: Grid Import (Home) held');
    assert.deepEqual(stale.map((r) => r.gh_ts), [gh], 'precondition: the rows carry Grid Import (Home)\'s ts as it still is');
    assert.ok(stale[0].written_ts < row(p, GRID_KEY)!.ts, 'precondition: from Grid\'s row moved past them');
    const restartAt = p.clock;
    const n0 = p.logs.length;
    p.crash({ keepProjection: true });
    p.run(10, (_t, m) => { if (m === 1) unstallSecond(p); });
    const ep = episodeOf(p, 'cut')!;
    assert.ok(ep.sinceMs > restartAt, 'the cut counts from the restart');
    assert.equal(lines(p, n0).filter((l) => l.includes("exceeds the panel's grid import")).length, 1, 'logged again, as the fault\'s line says');
  } finally { p.close(); }
});

/** rv5-ep-4: the first rollup after a stop runs with the clock `backMs` behind the last committed write (a host whose clock
 *  starts from its saved time until NTP syncs). */
const clockBehindAtStart = (mode: 'restart' | 'crash', backMs: number): void => {
  const p = new Plant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(20);
    const n0 = p.logs.length;
    p.panelStale = true;
    p.run(60);
    const last = row(p, GRID_KEY)!;
    const g0 = g(p);
    const c0 = p.totals().chg;
    if (mode === 'restart') p.restart(); else p.crash({ keepProjection: true });
    const nBoot = p.logs.length;
    p.clock = last.ts - backMs;
    p.rec.rollupLifetime(); // the first rollup, before NTP syncs
    // v1.216.4 (review rv6-ep4-guard-window): a rollup behind the last write is evaluated, as in v1.216.2 (v1.216.3
    // skipped it, and with it a window the energy bridge can still book there). Its empty windows end each dark slot's
    // condition while the stall goes on, and from Grid's row steps back to it: the log only, never a count.
    const atBoot = lines(p, nBoot);
    assert.equal(atBoot.length, 3, 'each dark slot\'s condition ended at the rollup behind (the log only)');
    assert.ok(atBoot.every((l) => l.includes('does not meter the slot as dark now')), 'end lines');
    const behind = row(p, GRID_KEY)!;
    assert.deepEqual([behind.wh, behind.ts], [last.wh, last.ts - backMs], 'from Grid\'s row steps back to it, its value unchanged');
    p.clock = last.ts; // NTP syncs
    p.run(30);
    const ls = lines(p, n0).filter((l) => l.startsWith('battery sources: slot 1 —'));
    assert.equal(ls.filter((l) => l.includes('booked nothing for its window')).length, 2, 'slot 1 logged again once the clock passes the last write');
    near(g(p) - g0, p.totals().chg - c0, 1, 'from Grid = Battery Energy In: nothing lost or counted twice');
  } finally { p.close(); }
};

test('★★ (review rv5-ep-4, rv6-ep4-guard-window) a crash, the first rollup 60 s behind the last write: it is evaluated; the log only', () => clockBehindAtStart('crash', 60_000));
test('★★ (review rv5-ep-4, rv6-ep4-guard-window) a graceful restart, the first rollup 60 s behind', () => clockBehindAtStart('restart', 60_000));
test('★★ (review rv5-ep-4, rv6-ep4-guard-window) a crash, the first rollup 1 ms behind', () => clockBehindAtStart('crash', 1));
test('★★ (review rv5-ep-4, rv6-ep4-guard-window) a crash, the first rollup 10 min behind', () => clockBehindAtStart('crash', 10 * MIN));

/** rv6-ep4-guard-window — every Core dark, 3 × 2 kW. At R_k the panel has no row from the previous rollup's last minute
 *  on (the panel fresh), so the energy bridge holds its window while from Grid's row moves on; the clock then steps back
 *  `backMin` minutes (`crash`: at a crash, a host restarting from its saved clock), and the rows resume. */
class RowlessPlant extends Plant {
  skipRows = false;
  override panelSamples(t: number): void { if (!this.skipRows) super.panelSamples(t); }
}
const stepBackAfterABridgeHold = (backMin: number, crash: boolean): { fromGrid: number; bridgeIn: number } => {
  const p = new RowlessPlant(NIGHT);
  try {
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(25);
    const g0 = g(p);
    const b0 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    p.run(5, (_t, m) => { if (m === 5) p.skipRows = true; });
    p.run(5); // R_k
    assert.ok(bridgeHeld(p), 'precondition: the bridge held at R_k');
    assert.equal(row(p, GRID_KEY)!.ts, p.clock, 'precondition: from Grid\'s row moved on at R_k');
    if (crash) p.crash({ keepProjection: true });
    p.clock -= backMin * MIN;
    p.skipRows = false;
    p.run(65);
    return { fromGrid: g(p) - g0, bridgeIn: p.rec.batteryLifetimeDebug().bridge.chargeWh - b0 };
  } finally { p.close(); }
};

test('★★★ (review rv6-ep4-guard-window) the bridge held at the last write, then the clock steps back 6 min: the rollup behind books the bridge\'s window in both counters', () => {
  const r = stepBackAfterABridgeHold(6, false);
  // v1.216.3 skipped the rollup behind the last write, whose window Battery Energy In booked: 400 Wh lost.
  near(r.fromGrid, r.bridgeIn, 1, 'from Grid = Battery Energy In');
});
test('★★★ (review rv6-ep4-guard-window) the same with the step back at a crash', () => {
  const r = stepBackAfterABridgeHold(6, true);
  near(r.fromGrid, r.bridgeIn, 1, 'from Grid = Battery Energy In');
});
test('★★ (review rv6-ep4-guard-window) control: a step back of 3 min (the next rollup is after the last write)', () => {
  const r = stepBackAfterABridgeHold(3, false);
  near(r.fromGrid, r.bridgeIn, 1, 'from Grid = Battery Energy In');
});

/** rv7-T2 at a crash — the plant's read check holds every published total non-decreasing. After the crash, with the
 *  clock behind, Grid Import (Home)'s published total steps down (80 Wh on this test), the subject of its own review
 *  finding, outside this release: only that test leaves Grid Import (Home) out of the check, which holds every other
 *  counter, from Grid included. */
class GridHomeUnreadPlant extends Plant {
  override read(keys: Parameters<Plant['read']>[0] = ['chg', 'dsg', 'pv', 'gridImport', 'fromGrid', 'fromSolar']): ReturnType<Plant['read']> {
    return super.read(keys.filter((k) => k !== 'gridHome'));
  }
}
/** rv7-T2 — every Core dark, 3 × 2 kW (main 6.4 kW). The garage (with a main) stalls at the last minute of R_k−1, so at
 *  R_k Grid Import (Home) pauses while the bridge books the house slots: their grid is held. The clock then steps back
 *  `backMin` minutes (`crash`: at a crash) and the garage resumes. */
const stepBackAfterAGridImportPause = (backMin: number, crash: boolean): { fromGrid: number; bridgeIn: number; held: number; drops: number } => {
  const p = crash ? new GridHomeUnreadPlant(NIGHT) : new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50, gridW: 400 };
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.run(15);
    stallSecondAtWindowEnd(p); // R_k−1
    const g0 = g(p);
    const b0 = p.rec.batteryLifetimeDebug().bridge.chargeWh;
    const n0 = p.logs.length;
    const gh0 = row(p, 'fleet_grid_home_wh')!;
    p.run(5); // R_k
    assert.equal(row(p, 'fleet_grid_home_wh')!.ts, gh0.ts, 'precondition: Grid Import (Home) paused at R_k');
    const held = cutDbg(p).heldGridWh;
    if (crash) p.crash({ keepProjection: true });
    p.clock -= backMin * MIN;
    p.run(5, (_t, m) => { if (m === 1) unstallSecond(p); });
    p.run(60);
    return { fromGrid: g(p) - g0, bridgeIn: p.rec.batteryLifetimeDebug().bridge.chargeWh - b0, held, drops: dropLines(p, n0).length };
  } finally { p.close(); }
};

test('★★ (review rv7-T2) Grid Import (Home) paused at the last write, then the clock steps back 6 min: the held grid is held to the import counted to the clock behind, 73.3 Wh short of Battery Energy In', () => {
  const r = stepBackAfterAGridImportPause(6, false);
  near(r.held, 3 * 2_000 * 5 / 60, 0.5, 'precondition: R_k\'s 500 Wh held');
  // The rollup behind (1 min before R_k) books the held 500 Wh against what Grid Import (Home) counted from R_k−1 to it,
  // 6.4 kW × 4 min: 73.3 Wh is cut, an under-count. Every later window books with Battery Energy In.
  near(r.bridgeIn, 3 * 2_000 * 64 / 60, 0.5, 'precondition: Battery Energy In, 64 min at 6 kW');
  near(r.fromGrid, 6_326.7, 0.05, 'from Grid');
  near(r.bridgeIn - r.fromGrid, 73.3, 0.05, '73.3 Wh short');
  near(r.bridgeIn - r.fromGrid, 3 * 2_000 * 5 / 60 - 6_400 * 4 / 60, 0.5, 'the held grid less the import counted to the clock behind');
  assert.equal(r.drops, 0, 'nothing dropped');
});
test('★★ (review rv7-T2) the same with the step back at a crash', () => {
  const r = stepBackAfterAGridImportPause(6, true);
  near(r.bridgeIn, 6_400, 0.5, 'precondition: Battery Energy In');
  near(r.fromGrid, 6_326.7, 0.05, 'from Grid');
  near(r.bridgeIn - r.fromGrid, 73.3, 0.05, '73.3 Wh short');
  assert.equal(r.drops, 0, 'nothing dropped');
});
test('★★ (review rv7-T2) control: a step back of 3 min (the next rollup is after the last write): from Grid = Battery Energy In', () => {
  const r = stepBackAfterAGridImportPause(3, false);
  near(r.bridgeIn, 3 * 2_000 * 67 / 60, 0.5, 'precondition: Battery Energy In, 67 min at 6 kW');
  near(r.fromGrid, r.bridgeIn, 0.5, 'from Grid = Battery Energy In (6,700 Wh)');
});

test('★★ (review rv5-ep-5) a removed panel\'s episode, which no rollup can close, is not kept: not read back after a restart', () => {
  const p = new Plant(NIGHT);
  try {
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: 0, pct: 50 }; // no grid_home_w series: cap skipped
    p.establishHeld();
    p.goDark([2_000, 2_000, 2_000]);
    p.gridHomeW = 6_400;
    p.second = { ...p.second, online: false, changedAt: p.clock, w: 1_000 };
    p.run(30);
    assert.ok(cutDbg(p).episodes.some((e) => e.kind === 'cap-skipped'), 'precondition: the second panel\'s cap-skipped episode');
    p.second = null; // the garage panel is removed
    p.run(30);
    assert.equal((p.db.prepare("SELECT COUNT(*) AS n FROM battery_sources_episodes WHERE panel_sn = ?").get(PANEL2) as { n: number }).n, 0, 'not written once its panel is not listed');
    for (let i = 0; i < 3; i++) { p.restart(); p.run(60); }
    assert.deepEqual(cutDbg(p).episodes.filter((e) => e.kind === 'cap-skipped'), [], 'not read back');
  } finally { p.close(); }
});

test('★★ (review rv5-ep-5) a Core\'s episode read back under a slot that lists no Core now is not kept', () => {
  const p = new Plant(DAY);
  const get = p.store.get;
  let unprojected = false;
  p.store.get = () => {
    const snap = get();
    if (unprojected) snap.devices[PANEL] = { ...snap.devices[PANEL], projection: undefined };
    return snap;
  };
  try {
    p.corePv = [1_500, 1_500, 1_500];
    p.coreAcOut = null; // PV with no output reading: an episode per Core, kept at its slot
    p.coreTotalOut = null;
    p.gridHomeW = 400;
    p.establishHeld();
    p.run(10);
    assert.equal((p.db.prepare("SELECT COUNT(*) AS n FROM battery_sources_episodes WHERE kind = 'no-out'").get() as { n: number }).n, 3, 'precondition: kept at the slots');
    p.restart(); // read back under the slots
    unprojected = true; // and no Core is listed at a slot from now on
    p.run(10);
    assert.equal((p.db.prepare("SELECT COUNT(*) AS n FROM battery_sources_episodes WHERE kind = 'no-out'").get() as { n: number }).n, 0, 'not written under a slot that lists no Core');
  } finally { p.close(); }
});
