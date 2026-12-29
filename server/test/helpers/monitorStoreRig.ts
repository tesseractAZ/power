// A rig for monitor tests that need the generator too: the REAL alert monitor on a REAL SnapshotStore fed with quotas, a fake clock, a fake send,
// and (optionally) the REAL report builders in place of the analytics worker. Serials are made-up shapes.
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ROOT = mkdtempSync(join(tmpdir(), 'ef-monitor-store-rig-'));
export const PANEL = 'PANEXXX00XXX0001';
export const CORE = 'COREXXX00XXX0001';
export const CORE2 = 'COREXXX00XXX0002';
export const CORE3 = 'COREXXX00XXX0003';

Object.assign(process.env, {
  DB_PATH: join(ROOT, 'ecoflow.db'), ALERT_EVAL_MS: '40', ALERT_FEED_BUDGET_MS: '400', ALERT_DEBOUNCE_MS: '0',
  SITE_TIMEZONE: 'America/Phoenix', NOTIFY_QUIET_HOURS: process.env.QH ?? '23-05', NOTIFY_DIGEST_HOUR: '6',
  ALERT_ONSET_PATH: join(ROOT, 'alert-onset.json'), NOTIFY_STATE_PATH: join(ROOT, 'n.json'), DIGEST_STATE_PATH: join(ROOT, 'd.json'),
  CLEARED_LOG_PATH: join(ROOT, 'c.json'), IDLE_POOL_STATE_PATH: join(ROOT, 'idle.json'), VDIFF_KNEE_STATE_PATH: join(ROOT, 'knee.json'),
  DEFECTIVE_PACK_LATCH_PATH: join(ROOT, 'latch.json'), HOUSE_PANEL_PATH: join(ROOT, 'house.json'), POOL_UNKNOWN_PATH: join(ROOT, 'pool-unknown.json'),
  SHADOW_WITNESS_PATH: join(ROOT, 'shadow-witness.json'), // the bodies a panel has sent: a scene that starts anew clears it with the rest
});
for (const k of ['NOTIFY_CHANNEL', 'SUPERVISOR_TOKEN', 'NOTIFY_RESOLVED', 'NOTIFY_MIN_SEVERITY', 'CRITICAL_BREAKS_QUIET_HOURS', 'GRID_PRESENCE_ENTITY']) delete process.env[k];

const keep = setInterval(() => {}, 1000);
const realNow = Date.now.bind(Date);
let offset = 0;
let still: number | null = null;
Date.now = () => still ?? realNow() + offset;

export const { makeRecorderStub } = await import('./recorderStub.js');
export const monitorMod = await import('../../src/alertMonitor.js');
export const { SnapshotStore } = await import('../../src/snapshot.js');
export const { notePollOk } = await import('../../src/telemetryBlind.js');
export const reports = await import('../../src/reports.js');
export const analytics = await import('../../src/analytics.js');
export const weather = await import('../../src/weather.js');
export const peak = await import('../../src/peakGridDraw.js');

/** Site time (UTC-7) on 2026-12-21 + day. */
export const at = (h: number, m = 0, day = 0, s = 0) => Date.UTC(2026, 11, 21 + day, h + 7, m, s);
export const setClock = (ms: number) => { still = null; offset = ms - realNow(); notePollOk(Date.now()); };
/** The clock stands at this minute until it is set again. For a test that walks minute by minute to a limit that lies on a minute: what a busy machine
 *  takes between two steps does not count, or the limit is met on this step or on the next as it happens (a hundred milliseconds were enough). */
export const holdClock = (ms: number) => { still = ms; notePollOk(ms); };
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const clock = () => new Date(Date.now() - 7 * 3600e3).toISOString().slice(5, 16).replace('T', ' ');
export const MIN = 60_000;

export interface Rig {
  store: any; mon: any; pushes: Array<{ at: string; title: string; body: string; severity: string }>; logs: string[];
  passes: (n: number) => Promise<void>; ids: (re?: RegExp) => string[]; stop: () => void; record: () => any;
}
export interface RigOpts {
  /** 'real': the real report builders on the store's device map and `history`; else a function served as the worker. */
  analytics: 'real' | ((name: string) => Promise<unknown>);
  history?: any;
  onStore?: (store: any) => void;
}
export function startRig(opts: RigOpts): Rig {
  const store = new SnapshotStore();
  opts.onStore?.(store);
  const logs: string[] = [];
  const pushes: Rig['pushes'] = [];
  const say = (m: string) => { logs.push(`${clock()} ${m}`); };
  const history = opts.history ?? makeRecorderStub({ telemetryGaps: () => [] });
  const report = opts.analytics === 'real'
    ? async (n: string) => reports.buildReport(n, { recorder: history, snapshot: { generatedAt: Date.now(), devices: store.get().devices }, log: say })
    : opts.analytics;
  const mon = monitorMod.startAlertMonitor(store, history, say, say, {
    analytics: { report } as any, stormPrep: async () => [], captureLrFeatures: (async () => null) as any,
    send: (async (_c: any, m: any) => { pushes.push({ at: clock(), title: m.title, body: m.body, severity: m.severity }); }) as any,
  });
  const passes = async (n: number) => { const f = mon.stats().evalPasses; const t0 = realNow(); while (mon.stats().evalPasses < f + n) { if (realNow() - t0 > 20_000) throw new Error(`no ${n} passes in 20 s\n${logs.slice(-15).join('\n')}`); await sleep(5); } };
  return {
    store, mon, pushes, logs, passes,
    ids: (re) => (store.get().alerts ?? []).filter((a: any) => !re || re.test(a.id)).map((a: any) => `${a.id}/${a.severity}`),
    stop: () => mon.stop(),
    record: () => existsSync(process.env.NOTIFY_STATE_PATH!) ? JSON.parse(readFileSync(process.env.NOTIFY_STATE_PATH!, 'utf8')) : {},
  };
}
/** After the last test: lets the process end and removes the rig's state folder. */
export const closeRig = () => { clearInterval(keep); rmSync(ROOT, { recursive: true, force: true }); };

let uploads = 5_000_000;
/** A house-panel quota, an upload of its own by its mark (v1.225.0). pool: [pct, fullWh] or null (the pool figures missing). */
export function panelQuota(p: { pool: [number, number] | null; reserve?: number; gridSta?: number; gridWatt?: number; chWatt?: number[]; circuits?: Array<{ name: string; watts: number | null; amps: number }>; cores?: string[] }): Record<string, unknown> {
  const q: Record<string, unknown> = {
    'pd303_mc.uploadMark.index': (uploads += 24), 'pd303_mc.uploadMark.time': Math.floor(Date.now() / 1000),
    backupReserveSoc: p.reserve ?? 20, 'pd303_mc.masterIncreInfo.gridSta': p.gridSta ?? 1, 'wattInfo.gridWatt': p.gridWatt ?? 0,
    'backupInfo.chWatt': p.chWatt ?? [0, 0, 0],
  };
  if (p.pool) { q['backupIncreInfo.backupBatPer'] = p.pool[0]; q['backupIncreInfo.backupFullCap'] = p.pool[1]; q['backupIncreInfo.backupDischargeRmainBatCap'] = Math.round(p.pool[1] * p.pool[0] / 100); }
  else q['backupIncreInfo.backupFullCap'] = 92_160;
  const cs = p.circuits ?? [];
  q['loadInfo.hall1Watt'] = Array.from({ length: 12 }, (_, i) => cs[i]?.watts ?? (cs[i] ? null : 0));
  cs.forEach((c, i) => { q[`loadIncreInfo.hall1IncreInfo.ch${i + 1}Info.chName`] = c.name; q[`loadIncreInfo.hall1IncreInfo.ch${i + 1}Info.setAmp`] = c.amps; });
  (p.cores ?? []).forEach((sn, i) => { const b = `pd303_mc.backupIncreInfo.Energy${i + 1}Info.`; q[`${b}isConnect`] = 1; q[`${b}devInfo.modelInfo.sn`] = sn; q[`${b}hwConnect`] = 1; q[`${b}batteryPercentage`] = 40; });
  return q;
}
/** A Core quota with one HV string. */
export function coreQuota(p: { hvW: number; hvA: number; hvV?: number; hvErr: number; soc?: number }): Record<string, unknown> {
  return {
    'hs_yj751_pd_appshow_addr.soc': p.soc ?? 60, 'hs_yj751_pd_appshow_addr.bpNum': 0,
    'hs_yj751_pd_appshow_addr.inHvMpptPwr': p.hvW, 'hs_yj751_pd_appshow_addr.inLvMpptPwr': 0,
    'hs_yj751_pd_backend_addr.inHvMpptVol': p.hvV ?? 300, 'hs_yj751_pd_backend_addr.inHvMpptAmp': p.hvA,
    'hs_yj751_pd_backend_addr.inLvMpptVol': 0, 'hs_yj751_pd_backend_addr.inLvMpptAmp': 0,
    'hs_yj751_pd_backend_addr.hvPvErrCode': p.hvErr, 'hs_yj751_pd_backend_addr.lvPvErrCode': 0,
    'hs_yj751_pd_appshow_addr.sysErrCode': 0, 'hs_yj751_pd_appshow_addr.wattsInSum': p.hvW, 'hs_yj751_pd_appshow_addr.wattsOutSum': 0,
  };
}
export const listed = (cores: Array<[string, number]>, panelOnline = 1) => [
  { sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: panelOnline },
  ...cores.map(([sn, online], i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online })),
] as any[];
