/**
 * v1.188.1 — a simulated plant for the energy bridge, driven through the REAL recorder: three home
 * Cores on one Smart Home Panel 2, a store the recorder reads, and a second connection that writes
 * the samples the recorder would have recorded (the store emits no 'change', so nothing else does).
 *
 * Time moves a minute at a time (`run`), with a lifetime rollup every 5 minutes, each followed by a
 * published read asserted never to decrease. Each Core's online flag carries the transition time the
 * store stamps (`onlineChangedAtMs`): `setOnline` stamps it, `darkAtFirstSight` (a Core offline
 * since before the add-on saw it) and a restart do not. Each Core's content clock
 * (`contentChangedAtMs`, the store's v1.181.0 witness) moves when it delivers data: every minute
 * while it is listed online and not `frozen`, fresh registers (`regs` set, `coreBatW` moving them,
 * the jump landing at `setOnline`), MQTT data while the cloud lists it offline (`mqttWhileOffline`),
 * a content change without pack data (`touch`); a restart clears it (the store's first body after
 * one only seeds the witness). Its arrival clock (`lastTelemetryAtMs`) moves with it, and also each
 * minute for a Core whose cloud `replay`s its cached body (content unchanged). A Core that reports
 * records its own pv_total / ac_in and pack power each minute (what the recorder's gate writes: a `frozen` Core,
 * listed online with its quota failing, records nothing, and neither does a replay once its
 * content is older than the gate's window); its BMS registers move with `coreBatW` and freeze while
 * it does not report, then jump to the true count when it reports again.
 * `restart` is a graceful stop (close(): a final rollup); `crash` is not.
 * v1.207.0 — CAPACITY. The energy bridge counts a dark slot on its Core's capacity ratio × the slot's nameplate, the ratio from
 * a tracker the recorder feeds with the Cores' pack figures (poolEnergyBasis.ts). The packs carry a design capacity, and so a
 * measurable ratio (FULL_CAP_MAH / 60,000 = 0.9333, or `packFullCapMah` per Core), only with `measurableCapacity`; without it
 * no ratio is ever measured and the slot's nameplate is the capacity, the precondition the suites written before v1.207.0
 * state ("no pack capacity recorded"). `seedCapacityRatios` writes the runway tracker's file as a previous process left it
 * (the bridge tracker's seed); `basisFile` reads a tracker's file back; `removeBasisFile` deletes one.
 * v1.207.0 (review) — TWO PANELS. `second` adds a secondary panel (PANEL2, named "Garage panel") with one source slot holding a
 * fourth Core (CORE4, packs with a design capacity): its slot series are written each minute like the house panel's, and its
 * Core reports (content and arrival clocks at the plant's clock) while `second.online`. null (the default): one panel.
 * Test serials are placeholders.
 * v1.216.0 — BATTERY ENERGY FROM GRID / FROM SOLAR. `gridHomeW` is the house panel main's import (its grid_home_w series,
 * 0 by default) and `second.gridW` the second panel's (none by default); `coreAcOut` / `coreTotalOut` the Cores' own output
 * meters (ac_out, total_out; none by default); `second.sn` lists a house Core at the second panel's slot (a stale source
 * list); `sources()` reads the two counters as published (null while unknown), and `read()` holds them non-decreasing.
 * `second.stalledAt` stalls the second panel (no rows, its reading dated then) while the house panel's rows go on.
 *
 * DB_PATH must name a fresh file before the recorder is imported: `loadPlant` sets it.
 */
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';

type Any = any;

export const MIN = 60_000;
export const H = 60 * MIN;
export const PANEL = 'HD31XXX00XXX0001';
export const CORES = ['Y711XXX00XXX0001', 'Y711XXX00XXX0002', 'Y711XXX00XXX0003'];
/** v1.207.0 (review) — the secondary panel and its one Core (`Plant.second`). */
export const PANEL2 = 'HD31XXX00XXX0002';
export const CORE4 = 'Y711XXX00XXX0004';
export const PANEL2_NAME = 'Garage panel';
/** The secondary panel's state: its Core listed online or not (`changedAt`: the store's transition time), whether the store
 *  holds a projection for it, its packs' full-charge capacity (mAh a pack, on a 60,000 mAh design), and its slot's meter (W)
 *  and percent. */
export interface SecondPanel {
  online: boolean; changedAt?: number; projected: boolean; fullCapMah: number; w: number; pct: number;
  /** v1.216.0 — the panel main's import (W): its grid_home_w series, written only when set. */
  gridW?: number;
  /** v1.216.0 — the Core its slot 1 lists (default CORE4): a house Core here is a second listing of it (a stale source
   *  list), and no CORE4 is added. */
  sn?: string;
  /** v1.216.0 — its reading this much older than the plant's clock (default 0: fresh). */
  staleMs?: number;
  /** v1.216.0 (review) — a quota stall since this instant: its reading dates from then, and no row of its series is written
   *  (the gate writes none for a reading that is not fresh). */
  stalledAt?: number;
}
export const PACK_MAH_TO_WH = 0.1024;
export const FULL_CAP_MAH = 56_000; // per pack: 5,734 Wh
export const PACKS = 2;
/** The panel's nameplate per source (the capacity when no pack capacity is recorded). */
export const NAMEPLATE_WH = 30_720;
/** The 10-15 slot meters (W): the Cores supplying the panel. */
export const DISCHARGE_W = [-1145, -1145, -1119];

type Regs = { chg: number; dsg: number };
type Totals = { chg: number; dsg: number; pv: number; gridImport: number; gridHome: number; fromGrid: number; fromSolar: number };

export const near = (a: number, b: number, tol: number, msg: string): void =>
  assert.ok(Math.abs(a - b) <= tol, `${msg}: ${a.toFixed(1)} vs ${b.toFixed(1)} (±${tol})`);

export async function loadPlant(prefix: string) {
  const tmp = mkdtempSync(join(tmpdir(), prefix));
  const DB_PATH = join(tmp, 'ecoflow.db');
  process.env.DB_PATH = DB_PATH;
  // v1.207.0 — the pool-energy-basis trackers' files live in the plant's own folder (wiped with it by each new Plant).
  process.env.POOL_ENERGY_BASIS_DIR = tmp;
  // The v1.98.0 floor-gap re-seed at 5 kWh, so a few bridged hours already cross it.
  process.env.BMS_RESEED_MIN_GAP_WH = '5000';
  process.env.BMS_RESEED_SUSTAINED_ROLLUPS = '2';
  const { createRecorder } = await import('../../src/recorder.js');
  type Rec = ReturnType<typeof createRecorder>;
  const realNow = Date.now;

  function dpu(sn: string, online: boolean, regs: Regs | null, changedAt: number | undefined, contentAt: number | undefined, telemetryAt: number | undefined, cap: { measurable: boolean; fullCapMah: number }): Any {
    return {
      sn, deviceName: sn, productName: 'DELTA Pro Ultra', online, lastUpdated: 0,
      ...(changedAt != null ? { onlineChangedAtMs: changedAt } : {}),
      ...(contentAt != null ? { contentChangedAtMs: contentAt } : {}),
      ...(telemetryAt != null ? { lastTelemetryAtMs: telemetryAt } : {}),
      ...(regs ? {
        projection: {
          kind: 'dpu', soc: 60, packCount: PACKS, pvTotalWatts: 0, totalInWatts: 0, totalOutWatts: 0, acInWatts: 0, acOutWatts: 0,
          packs: Array.from({ length: PACKS }, (_, i) => ({
            num: i + 1, packSn: `${sn}-P${i + 1}`, soc: 60, inputWatts: 0, outputWatts: 0,
            ...(cap.measurable ? { designCapMah: 60_000 } : {}), fullCapMah: cap.fullCapMah, remainCapMah: 30_000,
            accuChgMah: regs.chg, accuDsgMah: regs.dsg,
          })),
        },
      } : {}),
    };
  }

  function panelDev(t: number, p: Plant): Any {
    return {
      sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true,
      lastUpdated: t, lastQuotaAtMs: t, contentStaleSinceMs: null,
      projection: {
        kind: 'shp2', backupBatPercent: 60, backupFullCapWh: 92_160, backupRemainWh: 55_000, backupReserveSoc: 10,
        circuits: [{ ch: 1, watts: 3400, name: 'Main' }], pairedCircuits: [], gridWatt: 0, gridSta: 1, gridConnected: true,
        sourceWatts: p.sourceWatts,
        sources: CORES.map((sn, i) => ({
          slot: i + 1, sn, isConnected: p.connected[i], isAcOpen: true, batteryPercentage: p.pct[i], fullCap: NAMEPLATE_WH,
          ratePower: null, emsBatTemp: null, hwConnect: true, errorCodeNum: null, forceCharge: null,
          pvWatts: p.pvW[i], pvHighWatts: null, pvLowWatts: null, inputWatts: 0, outputWatts: 0,
        })),
        strategy: {},
      },
    };
  }

  /** v1.207.0 (review) — the secondary panel and its Core as the store holds them at `t`. */
  function secondDevices(t: number, st: SecondPanel): Record<string, Any> {
    const core = st.sn ?? CORE4;
    const at = st.stalledAt ?? t - (st.staleMs ?? 0);
    const out: Record<string, Any> = {
      [PANEL2]: {
        sn: PANEL2, deviceName: PANEL2_NAME, productName: 'Smart Home Panel 2', online: true,
        lastUpdated: at, lastQuotaAtMs: at, contentStaleSinceMs: null,
        projection: {
          kind: 'shp2', backupBatPercent: 60, backupFullCapWh: NAMEPLATE_WH, backupRemainWh: 18_000, backupReserveSoc: 10,
          circuits: [{ ch: 1, watts: 300, name: 'Garage' }], pairedCircuits: [], gridWatt: 0, gridSta: 1, gridConnected: true,
          sourceWatts: [st.w, 0, 0],
          sources: [{
            slot: 1, sn: core, isConnected: true, isAcOpen: true, batteryPercentage: st.pct, fullCap: NAMEPLATE_WH,
            ratePower: null, emsBatTemp: null, hwConnect: true, errorCodeNum: null, forceCharge: null,
            pvWatts: 0, pvHighWatts: null, pvLowWatts: null, inputWatts: 0, outputWatts: 0,
          }],
          strategy: {},
        },
      },
      [CORE4]: {
        sn: CORE4, deviceName: CORE4, productName: 'DELTA Pro Ultra', online: st.online, lastUpdated: 0,
        ...(st.changedAt != null ? { onlineChangedAtMs: st.changedAt } : {}),
        ...(st.online ? { contentChangedAtMs: t, lastTelemetryAtMs: t } : {}),
        ...(st.projected ? {
          projection: {
            kind: 'dpu', soc: 60, packCount: PACKS, pvTotalWatts: 0, totalInWatts: 0, totalOutWatts: 0, acInWatts: 0, acOutWatts: 0,
            packs: Array.from({ length: PACKS }, (_, i) => ({
              num: i + 1, packSn: `${CORE4}-P${i + 1}`, soc: 60, inputWatts: 0, outputWatts: 0,
              designCapMah: 60_000, fullCapMah: st.fullCapMah, remainCapMah: 30_000, accuChgMah: 1_010_000, accuDsgMah: 1_008_000,
            })),
          },
        } : {}),
      },
    };
    if (core !== CORE4) delete out[CORE4];
    return out;
  }

  class Plant {
    clock: number;
    rec!: Rec;
    store: Any;
    db!: DatabaseSync;
    ins!: ReturnType<DatabaseSync['prepare']>;
    logs: string[] = [];
    last: Record<string, number> = {};
    sourceWatts = [0, 0, 0];
    pct = [60, 60, 60];
    pvW = [0, 0, 0];
    connected = [true, true, true];
    /** Each Core's own MPPT and AC-input power, W: recorded each minute while it reports. */
    corePv = [0, 0, 0];
    coreAcIn = [0, 0, 0];
    /** v1.216.0 — each Core's AC output to the panel (outAc5p8Pwr) and all its outputs (wattsOutSum), W: recorded each
     *  minute while it reports, when set (null: no such rows). */
    coreAcOut: number[] | null = null;
    coreTotalOut: number[] | null = null;
    /** v1.216.0 — the house panel main's import, W (its grid_home_w series). */
    gridHomeW = 0;
    /** DC battery power per Core, W (positive = discharging): moves its true registers each minute. */
    coreBatW: number[] | null = null;
    online: Record<string, boolean> = Object.fromEntries(CORES.map((sn) => [sn, true]));
    changedAt: Record<string, number | undefined> = {};
    /** Each Core's content clock (the store's contentChangedAtMs). */
    contentAt: Record<string, number | undefined> = {};
    /** Each Core's arrival clock beyond its content clock (a replayed body lands, nothing changes). */
    telemetryAt: Record<string, number | undefined> = {};
    /** Cores listed online whose quota keeps failing: no content, no arrival, no rows. */
    frozen = new Set<string>();
    /** Cores listed online whose cloud replays their cached body each minute: arrivals, no change. */
    replay = new Set<string>();
    /** Cores the store holds no projection for (an online flip after a restart, before the first quota). */
    unprojected = new Set<string>();
    private _regs: Regs | null = { chg: 1_000_000, dsg: 1_000_000 };
    /** The registers every Core shows (tests that move all Cores together set this): setting them is
     *  fresh data from every online Core. */
    get regs(): Regs | null { return this._regs; }
    set regs(v: Regs | null) {
      this._regs = v;
      for (const sn of CORES) if (this.online[sn]) this.contentAt[sn] = this.clock;
    }
    /** Per-Core TRUE registers once `coreBatW` moves them; `shown` is what each Core reports. */
    trueRegs: Record<string, Regs> = {};
    shown: Record<string, Regs> = {};
    /** Keep the dark Cores' projection (the store preserves it across an offline flip); false = a
     *  restart while dark (no projection at all). */
    frozenProjection = true;
    panelStale = false;
    /** v1.207.0 — the packs carry their design capacity, so a Core that reports has a measurable capacity ratio. */
    measurableCapacity = false;
    /** v1.207.0 — a Core's full-charge capacity per pack, mAh (default FULL_CAP_MAH). */
    packFullCapMah: Record<string, number> = {};
    /** v1.207.0 (review) — the secondary panel (PANEL2) and its Core (CORE4); null = the plant has one panel. */
    second: SecondPanel | null = null;

    constructor(t0: number, opts: { reuse?: boolean } = {}) {
      if (!opts.reuse) for (const f of readdirSync(tmp)) rmSync(join(tmp, f), { recursive: true, force: true });
      this.clock = t0;
      Date.now = () => this.clock;
      const ee = new EventEmitter() as Any;
      ee.get = () => ({ generatedAt: this.clock, devices: this.devices() });
      this.store = ee;
      this.open();
    }
    get coresOnline(): boolean { return CORES.every((sn) => this.online[sn]); }
    set coresOnline(v: boolean) { this.setOnline(v); }
    /** Flip Cores online/offline at `at` (the store's onlineChangedAtMs). Online with `land` (the
     *  default), a Core moved by `coreBatW` delivers its true registers at the flip (the jump lands);
     *  without it the flip comes before any fresh data (the projection stays the frozen one). */
    setOnline(v: boolean, sns: string[] = CORES, at: number = this.clock, land = true): void {
      for (const sn of sns) {
        if (this.online[sn] === v) continue;
        this.online[sn] = v;
        this.changedAt[sn] = at;
        if (v && land && this.trueRegs[sn]) { this.shown[sn] = { ...this.trueRegs[sn] }; this.contentAt[sn] = at; }
      }
    }
    /** The true registers arrive (fresh data): from every Core moved by `coreBatW`. */
    land(sns: string[] = CORES): void {
      for (const sn of sns) if (this.trueRegs[sn]) { this.shown[sn] = { ...this.trueRegs[sn] }; this.contentAt[sn] = this.clock; }
    }
    /** MQTT still delivers the packs' registers while the cloud lists the Cores offline (the store
     *  translates them whatever the online flag): `regs` (default: the true ones) and the content clock. */
    mqttWhileOffline(sns: string[] = CORES, regs?: Record<string, Regs>): void {
      for (const sn of sns) {
        const r = regs?.[sn] ?? this.trueRegs[sn];
        if (r) { this.shown[sn] = { ...r }; this.contentAt[sn] = this.clock; }
      }
    }
    /** A content change without pack data (the witness moves; the registers do not). */
    touch(sns: string[] = CORES): void {
      for (const sn of sns) this.contentAt[sn] = this.clock;
    }
    /** Offline since before the add-on saw them: the device list's first sight carries no transition,
     *  and the store has seen no content from them. */
    darkAtFirstSight(): void {
      for (const sn of CORES) { this.online[sn] = false; this.changedAt[sn] = undefined; this.contentAt[sn] = undefined; this.telemetryAt[sn] = undefined; }
    }
    open(): void {
      this.rec = createRecorder(this.store, (m) => this.logs.push(m));
      this.db = new DatabaseSync(DB_PATH);
      this.ins = this.db.prepare('INSERT INTO samples (ts, sn, metric, value) VALUES (?, ?, ?, ?)');
    }
    /** A restart: the store sees every Core afresh (no transition times, no content clock). */
    restart(): void {
      this.rec.close();
      this.db.close();
      for (const sn of CORES) { this.changedAt[sn] = undefined; this.contentAt[sn] = undefined; this.telemetryAt[sn] = undefined; }
      this.open();
    }
    /** A CRASH (a power cut, an OOM kill, an uncaught exception): a new recorder over the same
     *  database while the old one is never closed, so no final rollup runs and the emit high-water
     *  is the one the last rollup persisted. The store sees every Core afresh (no transition times,
     *  no content clock); a Core listed offline then has no projection (no quota is fetched for a
     *  device listed offline) unless `keepProjection` (MQTT still delivers its data). */
    crash(opts: { keepProjection?: boolean } = {}): void {
      for (const sn of CORES) { this.changedAt[sn] = undefined; this.contentAt[sn] = undefined; this.telemetryAt[sn] = undefined; }
      this.frozenProjection = opts.keepProjection === true;
      this.rec = createRecorder(this.store, (m) => this.logs.push(m));
    }
    close(): void {
      this.rec.close();
      this.db.close();
      Date.now = realNow;
    }
    regsOf(sn: string): Regs | null {
      return this.shown[sn] ?? this.regs;
    }
    devices(): Record<string, Any> {
      const out: Record<string, Any> = { [PANEL]: panelDev(this.panelStale ? this.clock - 600_000 : this.clock, this) };
      for (const sn of CORES) {
        const projected = (this.online[sn] || this.frozenProjection) && !this.unprojected.has(sn);
        const c = this.contentAt[sn];
        const a = this.telemetryAt[sn];
        out[sn] = dpu(sn, this.online[sn], projected ? this.regsOf(sn) : null, this.changedAt[sn], c, a != null && (c == null || a > c) ? a : c,
          { measurable: this.measurableCapacity, fullCapMah: this.packFullCapMah[sn] ?? FULL_CAP_MAH });
      }
      if (this.second) Object.assign(out, secondDevices(this.clock, this.second));
      return out;
    }
    sample(sn: string, metric: string, value: number, ts = this.clock): void {
      this.ins.run(ts, sn, metric, value);
    }
    /** Record the panel's slot series at `t` (what extract() writes). */
    panelSamples(t: number): void {
      for (let i = 0; i < 3; i++) {
        this.sample(PANEL, `src${i + 1}_w`, this.sourceWatts[i], t);
        this.sample(PANEL, `src${i + 1}_pct`, this.pct[i], t);
        this.sample(PANEL, `src${i + 1}_pv_w`, this.pvW[i], t);
      }
      this.sample(PANEL, 'grid_home_w', this.gridHomeW, t);
      if (this.second && this.second.stalledAt == null) {
        this.sample(PANEL2, 'src1_w', this.second.w, t);
        this.sample(PANEL2, 'src1_pct', this.second.pct, t);
        this.sample(PANEL2, 'src1_pv_w', 0, t);
        if (this.second.gridW != null) this.sample(PANEL2, 'grid_home_w', this.second.gridW, t);
      }
    }
    /** A Core's own rows at `t`, as the recorder's gate writes them for a Core that reports: pv_total,
     *  ac_in and each pack's in / out power (`coreBatW` split over its packs, + = discharging). */
    ownRows(sn: string, t: number): void {
      const i = CORES.indexOf(sn);
      this.sample(sn, 'pv_total', this.corePv[i], t);
      this.sample(sn, 'ac_in', this.coreAcIn[i], t);
      if (this.coreAcOut) this.sample(sn, 'ac_out', this.coreAcOut[i], t);
      if (this.coreTotalOut) this.sample(sn, 'total_out', this.coreTotalOut[i], t);
      if (this.coreBatW) {
        const w = this.coreBatW[i] / PACKS;
        for (let n = 1; n <= PACKS; n++) {
          this.sample(sn, `pack${n}_out`, Math.max(0, w), t);
          this.sample(sn, `pack${n}_in`, Math.max(0, -w), t);
        }
      }
    }
    /** One minute of the plant: the panel's series (none while `panelStale`: the gate writes no row
     *  for a panel whose reading is not fresh), each reporting Core's own series, the registers. */
    minute(t: number): void {
      if (!this.panelStale) this.panelSamples(t);
      CORES.forEach((sn, i) => {
        const reports = this.online[sn] && !this.frozen.has(sn) && !this.replay.has(sn);
        if (this.coreBatW) {
          const tr = this.trueRegs[sn] ?? { ...(this.regs ?? { chg: 0, dsg: 0 }) };
          const mah = Math.abs(this.coreBatW[i]) / 60 / PACK_MAH_TO_WH / PACKS;
          if (this.coreBatW[i] > 0) tr.dsg += mah; else tr.chg += mah;
          this.trueRegs[sn] = tr;
          if (reports) this.shown[sn] = { ...tr };
          else this.shown[sn] ??= { ...(this.regs ?? tr) };
        }
        if (this.online[sn] && this.replay.has(sn)) {
          // The cloud replays the cached body: it lands, nothing changes; the gate writes its rows
          // only while that content is within its window.
          this.telemetryAt[sn] = t;
          const c = this.contentAt[sn];
          if (c != null && t - c <= 5 * MIN) this.ownRows(sn, t);
          return;
        }
        if (!reports) return;
        this.contentAt[sn] = t;
        this.ownRows(sn, t);
      });
    }
    /** Advance the clock minute by minute; a lifetime rollup every 5 minutes, each followed by a
     *  published read (asserted never to decrease); `readEach` reads every minute as well. */
    run(minutes: number, each: (t: number, m: number) => void = () => {}, opts: { readEach?: boolean } = {}): void {
      for (let m = 1; m <= minutes; m++) {
        const t = this.clock + MIN;
        each(t, m);
        this.minute(t);
        this.clock = t;
        if (m % 5 === 0) {
          this.rec.rollupLifetime();
          this.read();
        } else if (opts.readEach) {
          this.read();
        }
      }
    }
    totals(): Totals {
      const t = this.rec.getLifetimeTotals();
      const v = (k: string) => (t[k] ? t[k].persistedWh + t[k].pendingWh : 0);
      return {
        chg: v('fleet_battery_charge_wh'), dsg: v('fleet_battery_discharge_wh'), pv: v('fleet_pv_wh'), gridImport: v('fleet_grid_import_wh'),
        gridHome: v('fleet_grid_home_wh'), fromGrid: v('fleet_battery_from_grid_wh'), fromSolar: v('fleet_battery_from_solar_wh'),
      };
    }
    /** v1.216.0 — Battery Energy from Grid / from Solar as published (Wh), null while unknown (no row yet). */
    sources(): { fromGrid: number | null; fromSolar: number | null } {
      const t = this.rec.getLifetimeTotals();
      const v = (k: string) => (t[k] ? t[k].persistedWh + t[k].pendingWh : null);
      return { fromGrid: v('fleet_battery_from_grid_wh'), fromSolar: v('fleet_battery_from_solar_wh') };
    }
    /** A published read: every emitted total in `keys` is non-decreasing. */
    read(keys: ReadonlyArray<keyof Totals> = ['chg', 'dsg', 'pv', 'gridImport', 'gridHome', 'fromGrid', 'fromSolar']): Totals {
      const t = this.totals();
      for (const k of keys) {
        const v = t[k];
        const prev = this.last[k];
        if (prev != null) assert.ok(v >= prev - 1e-6, `${k} stepped DOWN ${prev.toFixed(1)} → ${v.toFixed(1)} Wh at ${new Date(this.clock).toISOString()}`);
        this.last[k] = v;
      }
      return t;
    }
    /** The Cores report, capture baselines, then move a little: a held value exists per pack. */
    establishHeld(): void {
      this.rec.rollupLifetime();
      this.regs = { chg: 1_010_000, dsg: 1_008_000 };
      this.run(5);
    }
    goDark(sourceWatts: number[]): void {
      this.coresOnline = false;
      this.sourceWatts = sourceWatts;
    }
    rows(): string {
      return JSON.stringify(this.db.prepare('SELECT metric_key, wh, last_integrated_ts FROM lifetime_totals ORDER BY metric_key').all());
    }
    lifetimeKeys(): string[] {
      return (this.db.prepare('SELECT metric_key FROM lifetime_totals ORDER BY metric_key').all() as Array<{ metric_key: string }>).map((r) => r.metric_key);
    }
    /** v1.207.0 — the runway tracker's file as a previous process left it (`pool-energy-basis.json`: per-Core capacity ratios
     *  at `atMs`), the seed of the energy bridge's capacity tracker. Write it after `new Plant` (which wipes the folder). */
    seedCapacityRatios(ratios: Record<string, number>, atMs: number): void {
      const cores = Object.fromEntries(Object.entries(ratios).map(([sn, ratio]) => [sn, { ratio, atMs }]));
      writeFileSync(join(tmp, 'pool-energy-basis.json'), JSON.stringify({ v: 1, cores, panels: {} }));
    }
    /** v1.207.0 — a tracker's file (`pool-energy-basis`, `pool-energy-basis-bridge`) as it is on disk, or null when absent. */
    basisFile(name: string): { cores: Record<string, { ratio: number; atMs: number }> } | null {
      const f = join(tmp, `${name}.json`);
      return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
    }
    removeBasisFile(name: string): void {
      rmSync(join(tmp, `${name}.json`), { force: true });
    }
    /** Write a lifetime row directly (a state a previous process left). */
    putLifetime(key: string, wh: number, ts = this.clock): void {
      this.db.prepare('INSERT OR REPLACE INTO lifetime_totals (metric_key, wh, last_integrated_ts) VALUES (?, ?, ?)').run(key, wh, ts);
    }
  }

  const cleanup = (): void => {
    Date.now = realNow;
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* */ }
  };
  return { Plant, cleanup };
}
