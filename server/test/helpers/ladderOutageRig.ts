/**
 * A rig for the SoC ladders during a PANEL OUTAGE: the REAL SnapshotStore (fed device lists and REST bodies, as the
 * poll loop feeds it), the REAL ladders on it (socLadders.ts startSocLadders) and the REAL alert computation
 * (alerts.ts computeAlerts) over the same snapshot. Nothing about the device object is written by hand: the online
 * flag, the kept projection, the content clocks and the cloud-shadow latch are all the store's own.
 *
 * TIME is one clock for everything: Date.now is replaced (the alarm engine, computeAlerts and the store's stamps read
 * it), the store's injectable clock and the ladders' `now` read the same value. One poll is one minute.
 *
 * Serials are made up.
 */
import type { TestContext } from 'node:test';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const ROOT = mkdtempSync(join(tmpdir(), 'ladder-outage-'));
process.env.DB_PATH = join(ROOT, 'ecoflow.db');
process.env.SHADOW_WITNESS_PATH = join(ROOT, 'shadow-witness.json');
delete process.env.SUPERVISOR_TOKEN;
delete process.env.BATTERY_SOC_LADDER;
delete process.env.BATTERY_SOC_MAX_DROP_PCT;
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));

export const MIN = 60_000;
let clock = Date.UTC(2026, 11, 24, 17, 0, 0);
Date.now = () => clock;

const { SnapshotStore } = await import('../../src/snapshot.js');
const { startSocLadders } = await import('../../src/socLadders.js');
const { computeAlerts, newHeldVerdicts } = await import('../../src/alerts.js');
const { setLastKnownHomeRoster, resetLastKnownHomeRoster, allShp2s, findShp2, shp2Panels } = await import('../../src/shp2Membership.js');
import type { Alert } from '../../src/alerts.js';
import type { PoolGrid } from '../../src/socLadders.js';
import type { AlarmPriority } from '../../src/alertPriority.js';

export const PANEL = 'PANEXXX00XXX0001';
export const GARAGE = 'PANEXXX00XXX0002';
export const CORE1 = 'COREXXX00XXX0001';
export const CORE2 = 'COREXXX00XXX0002';
export const CORE3 = 'COREXXX00XXX0003';
export const CORE9 = 'COREXXX00XXX0009';
const NAMES: Record<string, string> = { [PANEL]: 'House Panel', [GARAGE]: 'Garage Panel' };
const FULL_WH = 92_160;

/** What the panel's cloud copy does on a poll. */
export type PanelAnswer =
  | number                // listed online; a NEW body carrying this pool percent
  | 'replay'              // listed online; the body of before, byte for byte
  | 'fails'               // listed online; the quota call throws
  | 'flag'                // listed online; no body at all this poll (the list flipped, the quota is not in yet)
  | 'offline'             // listed offline; no quota is asked
  | { pool: null };       // listed online; a new body whose pool figures are missing
/** What a Core's does: a new body at this percent; listed offline; or listed online with a quota call that throws. */
export type CoreAnswer = number | 'offline' | 'fails';

export interface PollStep {
  panel?: PanelAnswer;
  garage?: PanelAnswer;
  cores?: Record<string, CoreAnswer>;
}

export interface RigOptions {
  /** The house panel's Cores (default three). */
  cores?: string[];
  /** A second panel with its own Core (CORE9); the house panel is pinned. */
  garage?: boolean;
  /** The second panel's name (default "Garage Panel", twelve characters). Its alarm's title and lead begin with it. */
  garageName?: string;
  grid?: (sn: string | undefined) => PoolGrid;
  /** The house-panel pin and the panels' rosters are kept on file across `restart()`, as the add-on keeps them
   *  (house-panel.json): a panel listed offline at a restart is the house panel from the new process's first list.
   *  Without it the pin is in memory only, and a lone dark panel is one of "the other panels" for its first lists. */
  pinOnFile?: boolean;
}

export function rig(t: TestContext, o: RigOptions = {}) {
  const cores = o.cores ?? [CORE1, CORE2, CORE3];
  const dir = mkdtempSync(join(ROOT, 'state-'));
  // The witness file is this rig's own (the store reads the path at its first body): a body of an earlier test, saved
  // under the same made-up serial, is not "the body of before the restart" of this one.
  process.env.SHADOW_WITNESS_PATH = join(dir, 'shadow-witness.json');
  const housePath = join(dir, 'house.json');
  const panelPath = (sn: string) => join(dir, `panel-${sn}.json`);
  resetLastKnownHomeRoster();
  if (o.pinOnFile) {
    process.env.HOUSE_PANEL_PATH = join(dir, 'house-panel.json'); // read by each store at its first device list
    t.after(() => { delete process.env.HOUSE_PANEL_PATH; });
  }

  let store = new SnapshotStore();
  store.setClock(() => clock);
  const announced: Array<{ priority: AlarmPriority; message: string; atMin: number }> = [];
  const logs: string[] = [];
  const t0 = clock;
  let roster: ReadonlySet<string> = new Set<string>();
  const start = () => startSocLadders(store, {
    enabled: true,
    announce: async (priority, message) => { announced.push({ priority, message, atMin: Math.round((clock - t0) / MIN) }); return { ok: true }; },
    isPriorityEnabled: () => true,
    refreshGrid: async () => {},
    poolGrid: (_d, sn) => o.grid?.(sn) ?? { backstopping: false },
    // index.ts noteLiveRoster: remember a non-empty roster and publish it to the membership module (alerts.ts reads it).
    noteLiveRoster: (r) => { if (r.size > 0) roster = new Set(r); setLastKnownHomeRoster(roster); },
    lastKnownRoster: () => roster,
    log: (m) => logs.push(m),
    warn: (m) => logs.push(m),
    now: () => clock,
    houseStatePath: housePath,
    panelStatePathFor: panelPath,
  });
  let ladders = start();
  t.after(() => { ladders.stop(); resetLastKnownHomeRoster(); });

  // One body counter per device: a new number is new content (the twelve-channel witness moves).
  const k = new Map<string, number>();
  const bump = (sn: string) => { k.set(sn, (k.get(sn) ?? 0) + 1); return k.get(sn)!; };
  const lastPool = new Map<string, number | null>();
  const panelBody = (sn: string, own: string[], pool: number | null, n: number): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      'loadInfo.hall1Watt': [n, 134 + n, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
      'wattInfo.gridWatt': 0,
      backupReserveSoc: 5,
    };
    if (pool != null) {
      body['backupIncreInfo.backupBatPer'] = pool;
      body['backupIncreInfo.backupFullCap'] = FULL_WH;
      body['backupIncreInfo.backupDischargeRmainBatCap'] = (pool / 100) * FULL_WH;
    }
    own.forEach((c, i) => {
      const base = `pd303_mc.backupIncreInfo.Energy${i + 1}Info.`;
      body[`${base}isConnect`] = 1;
      body[`${base}hwConnect`] = 1;
      body[`${base}devInfo.modelInfo.sn`] = c;
    });
    return body;
  };
  const coreBody = (soc: number, n: number): Record<string, unknown> => ({
    'hs_yj751_pd_appshow_addr.soc': soc,
    'hs_yj751_pd_backend_addr.batVol': 52_000 + n, // the Core's content witness moves with every body
    'hs_yj751_pd_backend_addr.batAmp': n,
  });

  const panels = o.garage ? [PANEL, GARAGE] : [PANEL];
  const ownCores: Record<string, string[]> = { [PANEL]: cores, [GARAGE]: [CORE9] };
  const allCores = o.garage ? [...cores, CORE9] : cores;
  let lastStep: PollStep = {};

  /** One poll, one minute later: the device list, then a quota for every device listed online (as refreshAll does). */
  async function poll(step: PollStep = {}): Promise<void> {
    lastStep = { ...lastStep, ...step, cores: { ...(lastStep.cores ?? {}), ...(step.cores ?? {}) } };
    const s = lastStep;
    clock += store.firstPollSettledAt === 0 ? 1_000 : MIN; // a process's first poll lands a second after its start
    const answer = (sn: string): PanelAnswer => (sn === PANEL ? s.panel : s.garage) ?? 'offline';
    store.markDeviceListAttempt();
    store.setDeviceList([
      ...panels.map((sn) => ({ sn, deviceName: sn === GARAGE ? o.garageName ?? NAMES[sn] : NAMES[sn], productName: 'Smart Home Panel 2', online: answer(sn) === 'offline' ? 0 : 1 })),
      ...allCores.map((sn) => ({ sn, deviceName: `Core ${sn.slice(-1)}`, productName: 'Delta Pro Ultra', online: (s.cores?.[sn] ?? 'offline') === 'offline' ? 0 : 1 })),
    ]);
    if (o.garage && store.housePanelState().sn !== PANEL) store.pinHousePanel(PANEL);
    for (const sn of panels) {
      const a = answer(sn);
      if (a === 'offline' || a === 'flag') continue;
      if (a === 'fails') { store.setDeviceError(sn, 'EcoFlow API error 1020: Request frequency too fast (trace n/a)'); continue; }
      if (a === 'replay') { store.setDeviceQuota(sn, panelBody(sn, ownCores[sn], lastPool.get(sn) ?? null, k.get(sn) ?? 0)); continue; }
      const pool = typeof a === 'number' ? a : null;
      lastPool.set(sn, pool);
      store.setDeviceQuota(sn, panelBody(sn, ownCores[sn], pool, bump(sn)));
    }
    for (const sn of allCores) {
      const a = s.cores?.[sn] ?? 'offline';
      if (a === 'fails') store.setDeviceError(sn, 'EcoFlow API error 1020: Request frequency too fast (trace n/a)');
      else if (a !== 'offline') store.setDeviceQuota(sn, coreBody(a, bump(sn)));
    }
    if (store.firstPollSettledAt === 0) store.markFirstPollSettled();
    await settle();
    alerts(); // the alert monitor evaluates after every poll: its standing verdicts (`held`) are kept as it keeps them
  }
  /** `n` polls of the same answers. */
  async function polls(n: number, step: PollStep = {}): Promise<void> {
    for (let i = 0; i < n; i++) await poll(step);
  }

  let held = newHeldVerdicts();
  /** The alert set, with the connectivity context the monitor builds from the store (alertMonitor.ts evaluate). */
  function alerts(): Alert[] {
    const devices = store.get().devices;
    const shp2Sn = findShp2(devices)?.sn;
    const bySn = new Map<string, number | null>();
    for (const p of allShp2s(devices)) bySn.set(p.sn, store.backupPoolUnknownSince(p.sn));
    return computeAlerts(devices, {
      lastDeviceListAttemptAt: store.lastDeviceListAttemptAt,
      lastDeviceListSuccessAt: store.lastDeviceListSuccessAt,
      perDevice: new Map(),
      backupPoolUnknownSinceMs: shp2Sn ? store.backupPoolUnknownSince(shp2Sn) : null,
      backupPoolUnknownSinceBySn: bySn,
      poolUnknownCarryPending: store.poolUnknownCarryPending(),
      poolUnknownCarriedSinceBySn: store.poolUnknownCarried(),
      panelFirstListedBySn: new Map(shp2Panels(devices).sns.map((sn) => [sn, store.firstListedAt(sn)] as const)),
      held,
    }, o.grid?.(PANEL) ?? { backstopping: false }, o.garage ? (sn) => o.grid?.(sn) ?? { backstopping: false } : undefined);
  }
  const blind = (sn?: string): Alert | undefined => alerts().find((a) => a.id === (sn ? `reserve-alarm-blind-${sn}` : 'reserve-alarm-blind'));

  /** The ladder's persisted baseline: the last percent it honoured and when (minutes ago). Written on a crossing, a
   *  re-arm and every five minutes, so after five polls of one input it is that input. */
  function baseline(sn?: string): { soc: number | null; agoMin: number | null; armed: Record<string, boolean> } {
    const path = sn ? panelPath(sn) : housePath;
    if (!existsSync(path)) return { soc: null, agoMin: null, armed: {} };
    const s = JSON.parse(readFileSync(path, 'utf8')) as { lastSoc: number | null; lastSocAtMs: number | null; armed: Record<string, boolean> };
    return { soc: s.lastSoc, agoMin: s.lastSocAtMs == null ? null : Math.round((clock - s.lastSocAtMs) / MIN), armed: s.armed };
  }

  return {
    get store() { return store; },
    poll, polls, blind, baseline,
    /** Every announcement the ladders made, in order: its message. */
    said: () => announced.map((a) => a.message),
    device: (sn: string) => store.get().devices[sn],
    // Not read by the tests of the text fix; kept for the tests of the ladder itself (the alarm change withdrawn from
    // v1.220.3, which waits for a release of its own): every alert of the last evaluation, the announcements with their
    // minute, and the ladders' log lines.
    alerts, announced, logs,
    /** The minute of the clock. Read by the flag-returns test, which holds a body's age against the three minutes. */
    minute: () => Math.round((clock - t0) / MIN),
    /** A step of the clock between two polls. Read by the clock-set-back test, which steps it back two and ten minutes. */
    advance: (ms: number) => { clock += ms; },
    /** The add-on restarts: a new store (no projection of an offline device), new ladders on the same state files. */
    restart: () => {
      ladders.stop();
      store = new SnapshotStore();
      store.setClock(() => clock);
      // The body counters are the CLOUD's, not the process's: a 'replay' after a restart is the body of before it, byte
      // for byte (cleared here, the "replayed" body differed from the one the store had saved, and counted as new).
      held = newHeldVerdicts(); // the monitor's memory of standing verdicts is the process's
      ladders = start();
    },
  };
}

/** Lets a tick's async body (an awaited grid refresh, then the synchronous feeds) run to the end. */
export const settle = () => new Promise<void>((r) => setImmediate(r));

export const core = (soc: CoreAnswer, list: string[] = [CORE1, CORE2, CORE3]): Record<string, CoreAnswer> =>
  Object.fromEntries(list.map((sn) => [sn, soc]));
