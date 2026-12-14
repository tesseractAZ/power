/**
 * v1.216.2 (review vp1) — the randomized plant of recorderBatterySourcesPlant.test.ts (same plant, modes and oracle: each
 * instant of each slot's intake booked at most once by the energy bridge or the reporting path, and in the clean mode
 * exactly once), driven through the REAL recorder (test/helpers/energyBridgePlant.ts) on fixed seeds of its own, with a
 * stricter oracle of where each reporting window starts.
 *
 * That oracle allows a reporting window to start anywhere at or after the last reporting rollup (outside the clean mode).
 * This one names the instant: after a rollup whose write failed while Grid Import (Home) advanced (the rows fell behind
 * it), the next window starts at the last such rollup (`lagFloor`), never at the reporting watermark, so no failed
 * write's window is booked late; otherwise at the last reporting rollup. A held rollup's committed write leaves the
 * reporting watermark at that same instant (skipTo, v1.216.1 review rv4 P1), never past now. Test serials are
 * placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadPlant, MIN, PANEL, PANEL2, CORES } from './helpers/energyBridgePlant.js';

const { Plant: PlantBase, cleanup } = await loadPlant('ef-battery-sources-watermark-');
/** The plant with the Cores' own output rows (ac_out, total_out) at 0 W, as the recorder's gate writes them with the other
 *  readings of a Core that reports (v1.216.2: a reporting slot whose Core has no total_out reading books no grid). */
class Plant extends PlantBase {
  override coreAcOut: number[] | null = [0, 0, 0];
  override coreTotalOut: number[] | null = [0, 0, 0];
}
const { slotAcEnergy } = await import('../src/energyBridge.js');
test.after(cleanup);

type P = InstanceType<typeof Plant>;
type Mode = 'clean' | 'failures' | 'ledger' | 'own';
type Span = [number, number];
const NIGHT = Date.parse('2026-12-12T00:30:00-07:00');
const GRID_KEY = 'fleet_battery_from_grid_wh';
const SLOTS = [`${PANEL}#1`, `${PANEL}#2`, `${PANEL}#3`, `${PANEL2}#1`];
/** A slot's name in a finding (never its panel's serial). */
const slotName = (k: string): string => `${k.startsWith(`${PANEL2}#`) ? 'garage' : 'house'} slot ${k.split('#')[1]}`;

/** mulberry32: the plant's events from a fixed seed. */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
};

const gridRow = (p: P): { wh: number; ts: number } | null =>
  (p.db.prepare('SELECT wh, last_integrated_ts AS ts FROM lifetime_totals WHERE metric_key = ?').get(GRID_KEY) as { wh: number; ts: number } | undefined) ?? null;
const failOn = (p: P): void => {
  for (const ev of ['INSERT', 'UPDATE']) p.db.exec(`CREATE TRIGGER IF NOT EXISTS plant_boom_${ev.toLowerCase()} BEFORE ${ev} ON lifetime_totals WHEN NEW.metric_key = '${GRID_KEY}' BEGIN SELECT RAISE(ABORT, 'injected plant'); END;`);
};
const failOff = (p: P): void => { for (const ev of ['insert', 'update']) p.db.exec(`DROP TRIGGER IF EXISTS plant_boom_${ev}`); };

/** [a, b] less `cut` (any order, overlapping or not). */
const outside = (a: number, b: number, cut: ReadonlyArray<Span>): Span[] => {
  let out: Span[] = b > a ? [[a, b]] : [];
  for (const [s, e] of cut) {
    out = out.flatMap(([x, y]): Span[] => (e <= x || s >= y ? [[x, y]] : [...(s > x ? [[x, s] as Span] : []), ...(e < y ? [[e, y] as Span] : [])]));
  }
  return out;
};

interface Opts { mode: Mode; seed: number; restarts: boolean; crashes: boolean; garageMain: boolean; garageToggle: boolean; houseStale: boolean }

/** One plant run; returns what the oracle found wrong (empty: nothing). */
function runPlant(o: Opts): string[] {
  const r = rng(o.seed);
  const p = new Plant(NIGHT);
  const bad: string[] = [];
  const at = (t: number): string => `+${((t - NIGHT) / MIN).toFixed(0)}m`;
  try {
    const gw = o.garageToggle ? 800 : 0;
    p.second = { online: true, projected: true, fullCapMah: 57_000, w: gw, pct: 50, ...(o.garageMain ? { gridW: gw + 400 } : {}) };
    p.establishHeld();
    const w = [0, 1, 2].map(() => 500 + Math.floor(r() * 25) * 100);
    p.sourceWatts = [...w];
    p.coreAcIn = [...w];
    p.gridHomeW = w[0] + w[1] + w[2] + 400;
    if (o.mode === 'own') p.coreBatW = w.map((x) => -x);

    // What the bridge metered each slot over, as this test saw it (never pruned, kept across restarts).
    const metered = new Map<string, Span[]>(SLOTS.map((k) => [k, []]));
    // Windows of rollups whose write failed, not yet followed by a committed write in the same process; at a crash they
    // become `unknown`: the recorder lost them, and may book them once.
    let pending: Array<[string, Span]> = [];
    const unknown = new Map<string, Span[]>(SLOTS.map((k) => [k, []]));
    // The rows may exist already (establishHeld's rollups): the reporting grid books from its watermark.
    let created: number | null = gridRow(p)?.ts ?? null;
    let lastReporting: number | null = created == null ? null
      : (p.db.prepare('SELECT last_integrated_ts AS ts FROM lifetime_totals WHERE metric_key = ?').get('battery_sources_reporting_grid_wh') as { ts: number }).ts;
    const intake = (k: string, parts: ReadonlyArray<Span>, now: number): number => {
      const [sn, slot] = k.split('#');
      const pts = p.db.prepare('SELECT ts, value FROM samples WHERE sn = ? AND metric = ? AND ts <= ? ORDER BY ts').all(sn, `src${slot}_w`, now) as Array<{ ts: number; value: number }>;
      const series = pts.map((x) => ({ ts: Number(x.ts), value: Number(x.value) }));
      return parts.reduce((a, [x, y]) => a + slotAcEnergy(series, x, y).acInWh, 0);
    };

    /** A lifetime rollup at the plant's clock, and what it booked against the oracle. */
    let lastAt = 0;
    let committedAt = 0;
    // Grid Import (Home)'s watermark after the last failed rollup at which it advanced (the rows fell behind), until a
    // booking rollup. The reporting window must start exactly at max(lastReporting, lagFloor); a held commit must leave the
    // reporting watermark there.
    let lagFloor: number | null = null;
    const ghTs = (): number => (p.db.prepare('SELECT last_integrated_ts AS ts FROM lifetime_totals WHERE metric_key = ?').get('fleet_grid_home_wh') as { ts: number } | undefined)?.ts ?? 0;
    const repTs = (): number => (p.db.prepare('SELECT last_integrated_ts AS ts FROM lifetime_totals WHERE metric_key = ?').get('battery_sources_reporting_grid_wh') as { ts: number } | undefined)?.ts ?? 0;
    const rollup = (): void => {
      const now = p.clock;
      // A second rollup at the same instant (a stop right after a rollup): after one that committed it books nothing;
      // after one whose write failed it books as a first would, and the bridge's last rollup is the one already seen.
      const again = now === lastAt;
      if (again && committedAt === now) {
        const before = gridRow(p);
        p.rec.rollupLifetime();
        assert.deepEqual(gridRow(p), before, 'a second rollup at the same instant, after one that committed, booked nothing');
        return;
      }
      lastAt = now;
      const gh0 = ghTs();
      p.rec.rollupLifetime();
      const ghAdv = gh0 < now && ghTs() === now;
      p.read();
      const dbg = p.rec.batteryLifetimeDebug();
      const bs = dbg.batterySources;
      const br = dbg.bridge.lastRollup;
      if (bs == null || bs.atMs !== now) return;
      const windows: Array<[string, Span, boolean]> = [];
      if (br != null && br.untilMs === now && br.held !== true) {
        for (const x of br.slots) {
          if (!(x.sinceMs < br.untilMs)) continue;
          windows.push([`${x.panelSn}#${x.slot}`, [x.sinceMs, br.untilMs], x.own !== true && x.basis !== 'unbridgeable']);
        }
      }
      if (!again) for (const [k, s] of windows) metered.get(k)!.push(s);
      if (bs.state === 'failed') { if (ghAdv && created != null) lagFloor = now; if (!again) for (const [k, s] of windows) pending.push([k, s]); return; }
      if (bs.state === 'booked' || bs.state === 'created') committedAt = now;
      if (bs.state === 'created') { created = now; lastReporting = now; lagFloor = null; pending = []; return; }
      if (bs.state !== 'booked' || created == null || lastReporting == null) return;
      pending = [];
      for (const [k, [a, b], booked] of windows) {
        if (booked && a < lastReporting - 1) bad.push(`${at(now)} ${slotName(k)}: the bridge's window [${at(a)}, ${at(b)}] reaches back before the last reporting rollup ${at(lastReporting)}`);
      }
      const since = bs.reporting.gridSinceMs;
      const expect = Math.max(lastReporting, lagFloor ?? -Infinity);
      if (since == null) {
        const rt = repTs();
        if (rt !== expect) bad.push(`${at(now)}: a held commit left the reporting watermark at ${at(rt)}, expected ${at(expect)} (lastReporting ${at(lastReporting)}, lagFloor ${lagFloor == null ? '-' : at(lagFloor)})`);
        if (rt > now) bad.push(`${at(now)}: the reporting watermark is past now`);
        return;
      }
      if (since !== expect) bad.push(`${at(now)}: the reporting window starts at ${at(since)}, expected ${at(expect)} (lastReporting ${at(lastReporting)}, lagFloor ${lagFloor == null ? '-' : at(lagFloor)})`);
      lagFloor = null;
      if (since < lastReporting) bad.push(`${at(now)}: the reporting window starts at ${at(since)}, before the last one ended (${at(lastReporting)})`);
      if (o.mode === 'clean' && since !== lastReporting) bad.push(`${at(now)}: the reporting window starts at ${at(since)}, not where the last one ended (${at(lastReporting)})`);
      let low = 0;
      let high = 0;
      for (const k of SLOTS) {
        const all = metered.get(k)!;
        const lost = unknown.get(k)!;
        low += intake(k, outside(since, now, all), now);
        high += intake(k, outside(since, now, all.filter((s) => !lost.includes(s))), now);
      }
      const got = bs.reporting.gridWh ?? Number.NaN;
      if (!(got >= low - 0.5 && got <= high + 0.5)) {
        bad.push(`${at(now)}: the reporting grid booked ${got.toFixed(1)} Wh over [${at(since)}, ${at(now)}], expected ${low.toFixed(1)}${high > low + 0.5 ? `–${high.toFixed(1)}` : ''} Wh (${got > high ? 'a span booked twice' : 'a span lost'})`);
      }
      lastReporting = now;
    };

    let failLeft = 0;
    const minute = (m: number): void => {
      p.run(1, (t) => {
        for (let i = 0; i < 3; i++) if (r() < 0.035) p.setOnline(!p.online[CORES[i]], [CORES[i]], t);
        if (o.garageToggle && r() < 0.03) p.second = { ...p.second!, online: !p.second!.online, changedAt: t };
        if (p.second!.stalledAt == null && r() < 0.04) p.second = { ...p.second!, stalledAt: t };
        else if (p.second!.stalledAt != null && r() < 0.3) p.second = { ...p.second!, stalledAt: undefined };
        if (o.houseStale) {
          if (!p.panelStale && r() < 0.02) p.panelStale = true;
          else if (p.panelStale && r() < 0.45) p.panelStale = false;
        }
        if (o.mode === 'own' && p.panelStale) {
          for (const sn of CORES) if (!p.online[sn]) { p.mqttWhileOffline([sn]); p.ownRows(sn, t); }
        }
      });
      if (m % 5 === 0) rollup();
      if (m % 5 === 0 && o.mode === 'failures') {
        if (failLeft > 0) { failLeft -= 1; if (failLeft === 0) failOff(p); }
        else if (created != null && r() < 0.08) { failLeft = 1 + Math.floor(r() * 3); failOn(p); }
      }
      if (o.mode === 'ledger') {
        p.db.exec('DROP TRIGGER IF EXISTS plant_ledger');
        if (r() < 0.06) p.db.exec(`CREATE TRIGGER plant_ledger BEFORE INSERT ON bridge_ledger BEGIN SELECT RAISE(ABORT, 'injected ledger'); END;`);
      }
      if (o.restarts && r() < (o.mode === 'ledger' ? 0.04 : 0.012)) {
        // A graceful stop: its final rollup is this one (the stop's own then books nothing), so the oracle sees it.
        failOff(p);
        failLeft = 0;
        rollup();
        const before = gridRow(p);
        p.restart();
        assert.deepEqual(gridRow(p), before, 'the stop\'s final rollup booked nothing the oracle did not see');
      }
      if (o.crashes && r() < 0.006) {
        for (const [k, s] of pending) unknown.get(k)!.push(s);
        pending = [];
        p.crash({ keepProjection: r() < 0.5 });
      }
    };
    for (let m = 1; m <= 150; m++) minute(m);
    // Settle: everything back, clean windows.
    failOff(p);
    p.db.exec('DROP TRIGGER IF EXISTS plant_ledger');
    p.setOnline(true, CORES, p.clock + MIN);
    p.second = { ...p.second!, stalledAt: undefined, online: true, changedAt: p.clock + MIN };
    p.panelStale = false;
    for (let m = 1; m <= 25; m++) {
      p.run(1);
      if (m % 5 === 0) rollup();
    }
    if (created == null) bad.push('the rows were never created');
    else if (lastReporting !== p.clock) bad.push(`the reporting grid did not book to the end (${lastReporting == null ? 'never' : at(lastReporting)})`);
    return bad;
  } finally { failOff(p); p.close(); }
}

/** The seeds each mode runs (fixed; none of recorderBatterySourcesPlant.test.ts's), each run's options drawn from its own
 *  seed: out of seeds 1–200 per mode, those whose runs put this oracle to the most use. In the failures mode, the most
 *  rollups at which the lag floor decides where the window starts (181 of the 200 seeds have one; these 12 have 51), then
 *  held commits (10); elsewhere, with no failed write and so no lag floor, the most held commits (27, 35 and 26). All 800 runs
 *  of seeds 1–200 pass. `BSRC_PLANT_SEEDS=1,2,…` runs other seeds. */
const SEEDS: Record<Mode, number[]> = {
  clean: [16, 19, 42, 58, 78, 90, 125, 127, 140, 175, 177, 178],
  failures: [12, 24, 40, 45, 58, 59, 63, 66, 86, 87, 153, 183],
  ledger: [10, 15, 19, 27, 30, 37, 46, 55, 62, 81, 86, 89],
  own: [44, 50, 54, 58, 74, 78, 90, 127, 138, 141, 173, 176],
};
const optsOf = (mode: Mode, seed: number): Opts => {
  const r = rng(seed * 7919);
  return {
    mode, seed,
    restarts: mode === 'ledger' ? true : r() < 0.7,
    crashes: r() < 0.5,
    garageMain: r() < 0.6,
    garageToggle: r() < 0.5,
    houseStale: mode === 'own' ? true : r() < 0.5,
  };
};

for (const mode of Object.keys(SEEDS) as Mode[]) {
  test(`★★★ (review vp1) randomized plant, ${mode}: each reporting window starts at the last reporting rollup, or where the rows fell behind Grid Import (Home); each instant booked at most once${mode === 'clean' ? ', and exactly once' : ''}`, () => {
    const seeds = process.env.BSRC_PLANT_SEEDS ? process.env.BSRC_PLANT_SEEDS.split(',').map(Number) : SEEDS[mode];
    const bad: string[] = [];
    for (const seed of seeds) {
      const o = optsOf(mode, seed);
      try {
        for (const b of runPlant(o)) bad.push(`seed ${seed} ${JSON.stringify(o)}: ${b}`);
      } catch (e) { bad.push(`seed ${seed} ${JSON.stringify(o)}: ${(e as Error).message.split('\n')[0]}`); }
    }
    assert.deepEqual(bad.slice(0, 12), []);
  });
}
