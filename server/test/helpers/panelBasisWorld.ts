/**
 * v1.218.0 — a synthetic plant for the panel-measured solar basis, built through the recorder interface (the
 * planningForecast.test.ts world, generalised): one house panel with three slots, each slot's Core metering its
 * own solar (pv_total) until the day it goes dark, after which only the panel's per-slot field (src{n}_pv_w)
 * reads it, with the energy bridge's windows measured, the bridge's trust in each dark slot's field persisted,
 * and the vendor's daily solar beside it. The slot percent follows a fixed energy balance, so the 7-day
 * balance reads 1.
 *
 * Every instant is derived from the `now` passed in (E = the site day of `now`), so a capture with a frozen
 * clock is the same to the byte on every run. The series are sorted by time and read by binary search. A world is
 * built once per (E, the 5-min step of `now`, startDays, darkFromDays) and shared: nothing in a test writes its rows.
 * Serials are placeholders.
 */
import { makeRecorderStub } from './recorderStub.js';
import { addDaysYmd, siteDayStartMs, siteYmd } from '../../src/siteTime.js';
import type { Recorder } from '../../src/recorder.js';

type Any = any;
const H = 3_600_000;
const STEP = 300_000;
export const WORLD_PANEL = 'PANEXXX00XXX0009';
export const WORLD_CORES = ['COREXXX00XXX0011', 'COREXXX00XXX0012', 'COREXXX00XXX0013'] as const;
/** The panel's per-source fullCap for every slot (Wh). */
export const WORLD_CAP = 30_720;
const K = { cd: 1.07, cn: 1.1, g: 0.92, ed: 80, en: 55 };

export interface PanelWorldOpts {
  /** The instant the world is built for: rows end at the start of its site day E. */
  now: number;
  /** Rows start at the start of E − startDays. */
  startDays: number;
  /** Per slot (index 0 = slot 1): the Core's own meter stops at the start of E − n (null: it never goes dark).
   *  From then on the panel's field reads that slot's solar. */
  darkFromDays: ReadonlyArray<number | null>;
}

export interface PanelWorld {
  E: string;
  START: number;
  END: number;
  recorder: Recorder;
  vendor: Map<string, number>;
  membership: Any;
  sun: (ms: number) => boolean;
  ghiAt: (he: number) => number;
  /** A weather cache like the live one: the past 7 days and the next 3, cloud 20 %. */
  weather: (now: number) => Any;
}

const built = new Map<string, PanelWorld>();

export function buildPanelWorld(o: PanelWorldOpts): PanelWorld {
  // Every row, window and total below is a function of this key (the last panel_load row is the last step ≤ now).
  const key = JSON.stringify([siteYmd(o.now), Math.floor(o.now / STEP), o.startDays, o.darkFromDays]);
  let w = built.get(key);
  if (!w) built.set(key, (w = buildWorld(o)));
  return { ...w, vendor: new Map(w.vendor) };
}

function buildWorld(o: PanelWorldOpts): PanelWorld {
  const E = siteYmd(o.now);
  const START = siteDayStartMs(addDaysYmd(E, -o.startDays));
  const END = siteDayStartMs(E);
  const darkAt = o.darkFromDays.map((n) => (n == null ? Infinity : siteDayStartMs(addDaysYmd(E, -n))));
  const hourOfDay = (ms: number): number => Math.floor((ms - siteDayStartMs(siteYmd(ms))) / H);
  const sun = (ms: number): boolean => { const h = (ms - siteDayStartMs(siteYmd(ms))) / H; return h >= 6.5 && h < 17.5; };
  const frac = (n: number): number => { const x = Math.sin(n * 12.9898 + 78.233) * 43758.5453; return x - Math.floor(x); };
  const dayIdx = (ms: number): number => Math.floor((ms - START) / (24 * H));
  const ghiAt = (he: number): number => {
    const ms = he * H;
    const h = hourOfDay(ms) + 0.5;
    const clear = h > 6.5 && h < 17.5 ? 900 * Math.sin(Math.PI * (h - 6.5) / 11) : 0;
    return clear * (0.7 + 0.3 * frac(dayIdx(ms)));
  };
  const flows = (slot: number, hs: number) => {
    const he = Math.floor(hs / H);
    const s = sun(hs) || sun(hs + H);
    const pv = s ? (2.6 + 0.2 * slot) * ghiAt(he) : 0;
    const hod = hourOfDay(hs);
    const inn = !s && (hod === 1 || hod === 2) ? 1800 : 0;
    const out = inn > 0 ? 0 : 500 + 200 * slot + 150 * Math.cos(hod);
    return { s, pv, out, inn };
  };

  const series = new Map<string, Array<{ ts: number; value: number }>>();
  const push = (sn: string, m: string, ts: number, v: number) => {
    const k = `${sn}|${m}`;
    let a = series.get(k);
    if (!a) series.set(k, (a = []));
    a.push({ ts, value: v });
  };
  const bridge: Array<Any> = [];
  const vendor = new Map<string, number>();
  const pct = [40, 45, 50];
  for (let hs = START; hs < END; hs += H) {
    for (const slot of [1, 2, 3]) {
      const dark = hs >= darkAt[slot - 1];
      const f = flows(slot, hs);
      const dE = f.pv - (f.s ? K.cd : K.cn) * f.out + K.g * f.inn - (f.s ? K.ed : K.en);
      const p0 = pct[slot - 1];
      const p1 = p0 + (dE / WORLD_CAP) * 100;
      for (let t = hs; t < hs + H; t += STEP) {
        const x = (t - hs) / H;
        push(WORLD_PANEL, `src${slot}_pct`, t, p0 + (p1 - p0) * x);
        push(WORLD_PANEL, `src${slot}_w`, t, f.inn > 0 ? f.inn : -f.out);
        if (dark) {
          push(WORLD_PANEL, `src${slot}_pv_w`, t, f.pv);
          push(WORLD_PANEL, `src${slot}_pv_hv_w`, t, f.pv * 0.6 + (t / STEP) % 7);
          push(WORLD_PANEL, `src${slot}_pv_lv_w`, t, Math.max(0, f.pv * 0.4 - (t / STEP) % 7));
          bridge.push({ sn: WORLD_CORES[slot - 1], panelSn: WORLD_PANEL, slot, sinceMs: t, untilMs: t + STEP, basis: sun(t) || sun(t + STEP) ? 'measured' : 'night', pvWh: 0, acOutWh: 0, acInWh: 0, chargeWh: 0, dischargeWh: 0, coveredMs: STEP });
        } else {
          push(WORLD_CORES[slot - 1], 'pv_total', t, f.pv);
        }
      }
      pct[slot - 1] = p1;
      if (dark) vendor.set(siteYmd(hs), (vendor.get(siteYmd(hs)) ?? 0) + f.pv);
    }
    for (let t = hs; t < hs + H; t += STEP) push(WORLD_PANEL, 'panel_load', t, 1700 + 300 * Math.sin(hourOfDay(t) / 3));
    push('weather', 'ghi_wm2', hs, ghiAt(Math.floor(hs / H)));
  }
  for (const slot of [1, 2, 3]) push(WORLD_PANEL, `src${slot}_pct`, END, pct[slot - 1]);
  // The panel's load is recorded today too, up to `now` (the runway projects from the last hour of it).
  for (let t = END; t <= o.now; t += STEP) push(WORLD_PANEL, 'panel_load', t, 1700 + 300 * Math.sin(hourOfDay(t) / 3));

  /** The first index with ts ≥ a (the series are pushed in time order). */
  const lowerBound = (pts: Array<{ ts: number }>, a: number): number => {
    let lo = 0;
    let hi = pts.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].ts < a) lo = mid + 1; else hi = mid; }
    return lo;
  };
  const within = (pts: Array<{ ts: number; value: number }>, a: number, b: number) => {
    const out: Array<{ ts: number; value: number }> = [];
    for (let i = lowerBound(pts, a); i < pts.length && pts[i].ts <= b; i++) out.push(pts[i]);
    return out;
  };
  const bucket = (pts: Array<{ ts: number; value: number }>, sec: number) => {
    const m = new Map<number, number[]>();
    for (const p of pts) { const k = Math.floor(p.ts / (sec * 1000)) * sec * 1000; const a = m.get(k); if (a) a.push(p.value); else m.set(k, [p.value]); }
    return [...m].sort((a, b) => a[0] - b[0]).map(([ts, v]) => ({ ts, value: v.reduce((s, x) => s + x, 0) / v.length }));
  };
  const q = (sn: string, metric: string, a: number, b: number, sec?: number) => {
    const pts = within(series.get(`${sn}|${metric}`) ?? [], a, b);
    return sec ? bucket(pts, sec) : pts;
  };
  const trusted = [1, 2, 3].filter((s) => darkAt[s - 1] !== Infinity).map((s) => `bridge_pvseen_${WORLD_PANEL}_${s}`);
  const recorder = makeRecorderStub({
    query: q,
    queryMulti: (sn: string, metrics: string[], a: number, b: number, sec?: number) => new Map(metrics.map((m) => [m, q(sn, m, a, b, sec)])),
    queryFirstLast: (sn: string, metric: string, a: number, b: number) => {
      const pts = within(series.get(`${sn}|${metric}`) ?? [], a, b);
      return pts.length === 0 ? [] : pts.length === 1 ? [pts[0]] : [pts[0], pts[pts.length - 1]];
    },
    listMetrics: () => [],
    listLifetimeKeys: () => trusted,
    bridgeLedger: (a: number, b: number) => ({ rows: bridge.filter((r) => r.untilMs > a && r.sinceMs < b), watermarkMs: END }),
  } as Any) as Recorder;
  const membership = {
    entries: [{
      fp: [...WORLD_CORES].sort().join(','), atMs: START - 10 * 24 * H,
      slots: Object.fromEntries(WORLD_CORES.map((sn, i) => [`${WORLD_PANEL}:${i + 1}`, sn])), confirmedMs: END,
    }],
  };
  const weather = (now: number) => ({
    fetchedAt: now - 60_000, lat: 0, lon: 0, ensembleSourcesCount: 1,
    hours: Array.from({ length: 24 * 10 }, (_, k) => {
      const ts = (Math.floor(now / H) - 24 * 7 + k) * H;
      return { ts, cloudCoverPct: 20, radiationWm2: ghiAt(Math.floor(ts / H)), tempC: 22, ensembleSources: 1 };
    }),
  });
  return { E, START, END, recorder, vendor, membership, sun, ghiAt, weather };
}

export interface WorldDevicesOpts {
  now: number;
  /** Slot 3 listed connected (default true). */
  slot3Connected?: boolean;
  /** Which Cores have a projection of their own (index 0 = Core 1); default none. */
  projected?: ReadonlyArray<boolean>;
  /** The house panel's freshness: a replayed payload (contentStaleSinceMs set), or offline. */
  panel?: { contentStaleSinceMs?: number | null; online?: boolean; lastQuotaAtMs?: number };
  /** A second panel, listing one connected source (a Core of its own) when `secondPanelConnected`. */
  secondPanel?: { connected: boolean };
}

/** The device map: the house panel (projected, listing the three Cores) and the three Cores. */
export function worldDevices(o: WorldDevicesOpts): Any {
  const fullWh = 92_160;
  const remainWh = 46_000;
  const projected = o.projected ?? [false, false, false];
  const out: Any = {
    [WORLD_PANEL]: {
      sn: WORLD_PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', housePanel: true,
      online: o.panel?.online ?? true, lastUpdated: o.now, lastQuotaAtMs: o.panel?.lastQuotaAtMs ?? o.now,
      contentStaleSinceMs: o.panel?.contentStaleSinceMs ?? null,
      projection: {
        kind: 'shp2', backupBatPercent: 50, backupFullCapWh: fullWh, backupRemainWh: remainWh, backupReserveSoc: 16,
        circuits: [{ ch: 1, watts: 1800 }], pairedCircuits: [],
        sources: WORLD_CORES.map((sn, i) => ({ slot: i + 1, sn, isConnected: i < 2 || o.slot3Connected !== false, fullCap: WORLD_CAP })), sourceWatts: [],
      },
    },
    ...Object.fromEntries(WORLD_CORES.map((sn, i) => [sn, projected[i]
      ? { sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online: true, lastUpdated: o.now, projection: { kind: 'dpu', soc: 50, chgMaxSoc: 100, packs: [] } }
      : { sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online: false, lastUpdated: 0 }])),
  };
  if (o.secondPanel) {
    const p2 = 'PANEXXX00XXX0002';
    out[p2] = {
      sn: p2, deviceName: 'Smart Home Panel 2 (2)', productName: 'Smart Home Panel 2', online: true, lastUpdated: o.now, lastQuotaAtMs: o.now,
      projection: {
        kind: 'shp2', backupBatPercent: 60, backupFullCapWh: 30_720, backupRemainWh: 18_000, backupReserveSoc: 16,
        circuits: [], pairedCircuits: [],
        sources: [{ slot: 1, sn: 'COREXXX00XXX0021', isConnected: o.secondPanel.connected, fullCap: WORLD_CAP }], sourceWatts: [],
      },
    };
  }
  return out;
}
