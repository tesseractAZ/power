/**
 * A rig for the SoC ladders during a PANEL OUTAGE: the REAL SnapshotStore (fed device lists and REST bodies, as the
 * poll loop feeds it), the REAL ladders on it (socLadders.ts startSocLadders) and the REAL alert computation
 * (alerts.ts computeAlerts) over the same snapshot. Nothing about the device object is written by hand: the online
 * flag, the kept projection, the content clocks and the cloud-shadow latch are all the store's own.
 *
 * TIME is one clock for everything: Date.now is replaced (the alarm engine, computeAlerts and the store's stamps read
 * it), the store's injectable clock and the ladders' `now` read the same value. One poll is one minute.
 *
 * v1.221.0 — and each Core's STREAM: between two polls a Core told to stream sends two messages, 20 s and 40 s after
 * the poll before, through the store's own entry point with the real translator (ecoflow/mqtt.ts does the same).
 * The REST poll stays on the minute, so every age a test of an earlier version states is unchanged.
 *
 * v1.221.0 — and each poll's REPLIES: with `order` given, every reply is an event of its own, with the ladders' tick run
 * to its end after each, in that order. That is how the poll loop delivers them (the quotas are asked in parallel, and
 * each one that lands is a tick), and a rule that reads the grid or the Cores can meet any of the orders. And with
 * `realGrid` the grid verdicts are the resolver's own (gridState.ts), read from what the panel and the Cores reported.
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
// The ladder is read when the alarm's module loads. A test file for an operator's own ladder names it BEFORE it imports
// this helper (RIG_SOC_LADDER, the option's own format); every other runs on the built-in one, whatever the shell says.
if (process.env.RIG_SOC_LADDER) process.env.BATTERY_SOC_LADDER = process.env.RIG_SOC_LADDER;
else delete process.env.BATTERY_SOC_LADDER;
delete process.env.BATTERY_SOC_MAX_DROP_PCT;
for (const name of ['GRID_PRESENCE_ENTITY', 'GRID_AVAILABLE', 'GRID_FLOOR_SLACK_PCT']) delete process.env[name];
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));

export const MIN = 60_000;
let clock = Date.UTC(2026, 11, 24, 17, 0, 0);
Date.now = () => clock;

const { SnapshotStore } = await import('../../src/snapshot.js');
const { translateDpuMqtt } = await import('../../src/ecoflow/mqttTranslate.js');
const { startSocLadders } = await import('../../src/socLadders.js');
const { computeAlerts, newHeldVerdicts } = await import('../../src/alerts.js');
const { setLastKnownHomeRoster, resetLastKnownHomeRoster, allShp2s, findShp2, shp2Panels } = await import('../../src/shp2Membership.js');
const { liveGridBackstop, livePoolGridBackstop, ladderCardGrid, setPersistedGridAbsentSource } = await import('../../src/gridState.js');
const { coresPctOf, poolAtMostPct } = await import('../../src/ladderFeed.js');
const { gridPresenceEntityId } = await import('../../src/gridState.js');
const haStateCache = await import('../../src/haStateCache.js');
const { MockAgent, setGlobalDispatcher } = await import('undici');

/** v1.221.0 — what Home Assistant answers for the grid entity, for a test that names it (process.env.GRID_PRESENCE_ENTITY =
 *  GRID_ENTITY, with `realGrid`): a state, null (no such entity), or 'unreachable' (a restart of Home Assistant: 502). */
export const ha: { state: string | null } = { state: null };
export const GRID_ENTITY = 'input_boolean.grid_available';
const agent = new MockAgent();
agent.disableNetConnect();
setGlobalDispatcher(agent);
agent.get('http://supervisor').intercept({ path: '/core/api/states', method: 'GET' }).reply(() => (ha.state === 'unreachable'
  ? { statusCode: 502, data: '' }
  : { statusCode: 200, data: JSON.stringify(ha.state == null ? [] : [{ entity_id: GRID_ENTITY, state: ha.state, attributes: {} }]) })).persist();
let refreshing = 0;
import type { Alert } from '../../src/alerts.js';
import type { PoolGrid } from '../../src/socLadders.js';
import type { LadderFeed } from '../../src/ladderFeed.js';
import type { AlarmPriority } from '../../src/alertPriority.js';

export const PANEL = 'PANEXXX00XXX0001';
export const GARAGE = 'PANEXXX00XXX0002';
export const CORE1 = 'COREXXX00XXX0001';
export const CORE2 = 'COREXXX00XXX0002';
export const CORE3 = 'COREXXX00XXX0003';
export const CORE9 = 'COREXXX00XXX0009';
const NAMES: Record<string, string> = { [PANEL]: 'House Panel', [GARAGE]: 'Garage Panel' };
/** v1.221.0 — a Core of five batteries, as a panel's body gives its slot (read live on 2026-12-25). */
export const CORE_WH = 30_720;

/** v1.221.0 — a panel's new body in full: its pool percent (null: its pool figures are missing), and what else it says. */
export interface PanelBody {
  pool: number | null;
  /** The full capacity (Wh) of the pool its percent is of. Default: that of its slots together. */
  poolWh?: number;
  /** Each slot's full capacity (Wh), by Core serial; null: the body gives that slot none. Default: RigOptions.slotWh. */
  slotWh?: Record<string, number | null>;
  /** The panel's own grid flag: 1 Grid OK, 0 not detected, 2 out of spec. Default: the body carries none. */
  gridSta?: 0 | 1 | 2;
  /** Watts through the panel's main. Default 0. */
  gridWatt?: number;
  /** v1.225.0 — the backup reserve this body names. Default: RigOptions.reserve. */
  reserve?: number;
  /** What the body says of each slot's connection (isConnect): 1 (the default), 0, or null: it says nothing of it. */
  connect?: 0 | 1 | null;
  /** The Cores this body names, slot by slot. Default: the panel's own. */
  slots?: string[];
  /** A name for this body, by which a later poll can serve it again ({ again }), or say the same in a new one ({ same }). */
  as?: string;
  /** v1.225.0 — how many minutes before this poll the panel uploaded it (by the panel's own clock: its upload mark). Default 0. */
  uploadedMinAgo?: number;
}
/** v1.221.0 — a Core's new body in full: its percent, its AC input and its pack's flow (watts). */
export interface CoreBody { soc: number; acIn?: number; inW?: number; outW?: number }

/** What the panel's cloud copy does on a poll. */
export type PanelAnswer =
  | number                // listed online; a NEW body carrying this pool percent
  | 'replay'              // listed online; the body of before, byte for byte
  /** v1.221.0 — listed online; an OLDER body, by its name (PanelBody.as), byte for byte. v1.225.0 — `with`: but for these keys of it. */
  | { again: string; with?: Record<string, unknown> }
  /** v1.225.0 — listed online; a NEW upload that says what an earlier body said (by its name), figure for figure but for the raw keys given
   *  with it: a panel with few loads, or one that a write has just set. `as`, `uploadedMinAgo`: as in PanelBody. */
  | { same: string; with?: Record<string, unknown>; as?: string; uploadedMinAgo?: number }
  | 'fails'               // listed online; the quota call throws
  | 'flag'                // listed online; no body at all this poll (the list flipped, the quota is not in yet)
  | 'offline'             // listed offline; no quota is asked
  | 'unlisted'            // v1.221.0 — left out of the device list (a partial list)
  | PanelBody;            // listed online; a new body, in full
/** What a Core's does: a new body at this percent (or in full); listed offline; listed online with a quota call that
 *  throws; or, v1.221.0, listed online with the body of before served again, byte for byte ('replay'). */
export type CoreAnswer = number | 'offline' | 'fails' | 'replay' | CoreBody;
/** v1.221.0 — a Core's stream with its pack's measured power (watts out of the pack, watts into it), with a unit percent or
 *  without one. */
export interface StreamBody { soc?: number; outW: number; inW?: number }
/** v1.221.0 — what a Core's STREAM sends between the last poll and this one: messages that carry this unit percent;
 *  'pack': messages that carry no unit percent (pack power); both, in full; 'silent' (the default): nothing. */
export type StreamAnswer = number | 'pack' | 'silent' | StreamBody;
type Streamed = Exclude<StreamAnswer, 'silent'>;

export interface PollStep {
  panel?: PanelAnswer;
  garage?: PanelAnswer;
  cores?: Record<string, CoreAnswer>;
  streams?: Record<string, StreamAnswer>;
  /** v1.221.0 — the order in which this poll's replies land, each an event of its own (those not named after them, the
   *  panels first). Without it they all land before the ladders' tick has run on. */
  order?: string[];
}

export interface RigOptions {
  /** The house panel's Cores (default three). */
  cores?: string[];
  /** A second panel with its own Core (CORE9); the house panel is pinned. */
  garage?: boolean;
  /** The second panel's name (default "Garage Panel", twelve characters). Its alarm's title and lead begin with it. */
  garageName?: string;
  /** v1.221.0 — the full capacity (Wh) a panel's body gives each Core's slot, by Core serial (null: none). Default:
   *  CORE_WH for each. The pool's own capacity is its slots' together unless a body says otherwise (PanelBody.poolWh). */
  slotWh?: Record<string, number | null>;
  /** v1.221.0 — the panels' backup reserve (default 5 %): the resolver's reserve floor is a point and a half above it. */
  reserve?: number;
  /** v1.221.0 — the Alert Settings toggles (default: every priority on). */
  isPriorityEnabled?: (p: AlarmPriority) => boolean;
  /** v1.221.0 — what the broadcast answers an announcement with (default: played). What it refuses is in `refused`, not
   *  in `announced`: nobody has heard it. */
  broadcast?: (priority: AlarmPriority, message: string) => { ok: boolean; error?: string };
  /** v1.221.0 — with a second panel: nobody has said which panel is the house's (default: the house panel is pinned). */
  unpinned?: boolean;
  grid?: (sn: string | undefined) => PoolGrid;
  /** v1.221.0 — the grid verdicts are the resolver's own over the store's devices, wired as index.ts wires them, in
   *  place of `grid`. */
  realGrid?: boolean;
  /** The house-panel pin and the panels' rosters are kept on file across `restart()`, as the add-on keeps them
   *  (house-panel.json): a panel listed offline at a restart is the house panel from the new process's first list.
   *  Without it the pin is in memory only, and a lone dark panel is one of "the other panels" for its first lists. */
  pinOnFile?: boolean;
  /** v1.225.0 — the panels' bodies carry no upload mark (by default each new body has one of its own). */
  unmarked?: boolean;
  /** v1.225.0 — how many seconds the panels' own clock is ahead of the host's now, for the marks (default none). */
  panelClock?: () => number;
}

export function rig(t: TestContext, o: RigOptions = {}) {
  const cores = o.cores ?? [CORE1, CORE2, CORE3];
  const dir = mkdtempSync(join(ROOT, 'state-'));
  // The witness file is this rig's own (the store reads the path at its first body): a body of an earlier test, saved
  // under the same made-up serial, is not "the body of before the restart" of this one.
  process.env.SHADOW_WITNESS_PATH = join(dir, 'shadow-witness.json');
  process.env.GRID_READING_PATH = join(dir, 'grid-reading.json'); // the panel's last word on the grid, likewise its own
  const housePath = join(dir, 'house.json');
  const panelPath = (sn: string) => join(dir, `panel-${sn}.json`);
  resetLastKnownHomeRoster();
  if (o.pinOnFile) {
    process.env.HOUSE_PANEL_PATH = join(dir, 'house-panel.json'); // read by each store at its first device list
    t.after(() => { delete process.env.HOUSE_PANEL_PATH; });
  }

  let store = new SnapshotStore();
  store.setClock(() => clock);
  if (o.realGrid) {
    setPersistedGridAbsentSource(() => store.persistedGridAbsent());
    t.after(() => setPersistedGridAbsentSource(null));
  }
  const announced: Array<{ priority: AlarmPriority; message: string; atMin: number }> = [];
  const refused: Array<{ priority: AlarmPriority; message: string; atMin: number }> = [];
  const logs: string[] = [];
  let pinned: string | null = o.unpinned ? null : PANEL;
  const t0 = clock;
  let roster: ReadonlySet<string> = new Set<string>();
  const start = () => startSocLadders(store, {
    enabled: true,
    announce: async (priority, message) => {
      const answer = o.broadcast?.(priority, message) ?? { ok: true };
      (answer.ok ? announced : refused).push({ priority, message, atMin: Math.round((clock - t0) / MIN) });
      return answer;
    },
    isPriorityEnabled: (p) => o.isPriorityEnabled?.(p) ?? true,
    // index.ts: the entity's state is read again where one is configured, at most every thirty seconds.
    refreshGrid: async () => {
      if (!gridPresenceEntityId()) return;
      refreshing++;
      process.env.SUPERVISOR_TOKEN = 'made-up';
      try { await haStateCache.refreshIfStale(); } finally { refreshing--; if (refreshing === 0) delete process.env.SUPERVISOR_TOKEN; }
    },
    poolGrid: (d, sn, coresPct, atMostPct) => (o.realGrid ? livePoolGridBackstop(d, sn, coresPct, atMostPct) : o.grid?.(sn) ?? { backstopping: false }),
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
  /** v1.225.0 — the panel's upload mark, as every body of the installation's carries it: a count, here 24 a minute, and the panel's clock
   *  (RigOptions.panelClock). One of some minutes ago is an upload between two polls of then. */
  let polled = 0;
  const mark = (minAgo = 0): Record<string, unknown> => (o.unmarked ? {} : {
    'pd303_mc.uploadMark.index': 5_000_000 + 24 * (polled - minAgo) + (minAgo > 0 ? 5 : 0),
    'pd303_mc.uploadMark.time': Math.floor((clock - minAgo * MIN) / 1000) + (minAgo > 0 ? 12 : 0) + (o.panelClock?.() ?? 0),
  });
  const panelBody = (sn: string, own: string[], b: PanelBody, n: number): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      ...mark(b.uploadedMinAgo),
      'loadInfo.hall1Watt': [n, 134 + n, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
      'wattInfo.gridWatt': b.gridWatt ?? 0,
      backupReserveSoc: b.reserve ?? o.reserve ?? 5,
    };
    if (b.gridSta != null) body['pd303_mc.masterIncreInfo.gridSta'] = b.gridSta;
    const slotWh = (c: string): number | null => { const of = b.slotWh ?? o.slotWh ?? {}; return c in of ? of[c] : CORE_WH; };
    if (b.pool != null) {
      const poolWh = b.poolWh ?? own.reduce((wh, c) => wh + (slotWh(c) ?? CORE_WH), 0);
      body['backupIncreInfo.backupBatPer'] = b.pool;
      body['backupIncreInfo.backupFullCap'] = poolWh;
      body['backupIncreInfo.backupDischargeRmainBatCap'] = (b.pool / 100) * poolWh;
    }
    own.forEach((c, i) => {
      const base = `pd303_mc.backupIncreInfo.Energy${i + 1}Info.`;
      if (b.connect !== null) body[`${base}isConnect`] = b.connect ?? 1;
      body[`${base}hwConnect`] = 1;
      body[`${base}devInfo.modelInfo.sn`] = c;
      if (slotWh(c) != null) body[`${base}devInfo.fullCap`] = slotWh(c);
    });
    return body;
  };
  const coreBody = (c: CoreBody, n: number): Record<string, unknown> => ({
    'hs_yj751_pd_appshow_addr.soc': c.soc,
    'hs_yj751_pd_backend_addr.batVol': 52_000 + n, // the Core's content witness moves with every body
    'hs_yj751_pd_backend_addr.batAmp': n,
    ...(c.acIn != null ? { 'hs_yj751_pd_appshow_addr.inAc5p8Pwr': c.acIn } : {}),
    ...(c.inW != null || c.outW != null ? {
      'hs_yj751_pd_appshow_addr.bpNum': 1,
      'hs_yj751_bms_slave_addr.1.soc': c.soc,
      'hs_yj751_bms_slave_addr.1.inputWatts': c.inW ?? 0,
      'hs_yj751_bms_slave_addr.1.outputWatts': c.outW ?? 0,
    } : {}),
  });
  /** The last body each device answered with: what a 'replay' serves again, byte for byte. */
  const lastBody = new Map<string, Record<string, unknown>>();
  const named = new Map<string, Record<string, unknown>>();
  /** One stream message of a Core, as ecoflow/mqtt.ts hands it to the store: cmdId 1 carries the unit percent, cmdId 4
   *  one pack's power (negative: out of the pack) and no unit percent. Each message differs from the one before (the
   *  counter). An answer in full is one of each. */
  const stream = (sn: string, a: Streamed): void => {
    const n = bump(`stream:${sn}`);
    const send = (cmdId: number, param: Record<string, unknown>) => store.setMqttMessage(sn, cmdId, param, translateDpuMqtt(cmdId, param, store.getRaw(sn)));
    const soc = typeof a === 'object' ? a.soc : a;
    if (typeof soc === 'number') send(1, { soc, wattsOutSum: 300 + (n % 50) });
    if (a === 'pack') send(4, { bpInfo: [{ bpNo: 1, bpPwr: -(100 + (n % 50)) }] });
    else if (typeof a === 'object') send(4, { bpInfo: [{ bpNo: 1, bpPwr: (a.inW ?? 0) - a.outW }] });
  };

  const panels = o.garage ? [PANEL, GARAGE] : [PANEL];
  const ownCores: Record<string, string[]> = { [PANEL]: cores, [GARAGE]: [CORE9] };
  const allCores = o.garage ? [...cores, CORE9] : cores;
  let lastStep: PollStep = {};

  /** One poll, one minute later: the device list, then a quota for every device listed online (as refreshAll does). */
  async function poll(step: PollStep = {}): Promise<void> {
    lastStep = {
      ...lastStep, ...step,
      cores: { ...(lastStep.cores ?? {}), ...(step.cores ?? {}) },
      streams: { ...(lastStep.streams ?? {}), ...(step.streams ?? {}) },
    };
    const s = lastStep;
    // v1.221.0 — the streams of the minute now ending: two messages a Core, then the poll on the minute. A process's
    // first poll has no stream before it (a message for a device not yet listed is dropped by the store).
    const streaming = Object.entries(s.streams ?? {}).filter((e): e is [string, Streamed] => e[1] !== 'silent');
    if (store.firstPollSettledAt !== 0 && streaming.length > 0) {
      for (let i = 0; i < 2; i++) {
        clock += 20_000;
        for (const [sn, a] of streaming) stream(sn, a);
        await settle();
      }
      clock += 20_000;
    } else
    clock += store.firstPollSettledAt === 0 ? 1_000 : MIN; // a process's first poll lands a second after its start
    polled += 1;
    const answer = (sn: string): PanelAnswer => (sn === PANEL ? s.panel : s.garage) ?? 'offline';
    store.markDeviceListAttempt();
    store.setDeviceList([
      ...panels.filter((sn) => answer(sn) !== 'unlisted').map((sn) => ({ sn, deviceName: sn === GARAGE ? o.garageName ?? NAMES[sn] : NAMES[sn], productName: 'Smart Home Panel 2', online: answer(sn) === 'offline' ? 0 : 1 })),
      ...allCores.map((sn) => ({ sn, deviceName: `Core ${sn.slice(-1)}`, productName: 'Delta Pro Ultra', online: (s.cores?.[sn] ?? 'offline') === 'offline' ? 0 : 1 })),
    ]);
    if (o.garage && pinned != null && store.housePanelState().sn !== pinned) store.pinHousePanel(pinned);
    const reply = (sn: string): void => {
      const isPanel = panels.includes(sn);
      const a = isPanel ? answer(sn) : s.cores?.[sn] ?? 'offline';
      if (a === 'offline' || a === 'flag' || a === 'unlisted') return;
      if (a === 'fails') { store.setDeviceError(sn, 'EcoFlow API error 1020: Request frequency too fast (trace n/a)'); return; }
      if (typeof a === 'object' && 'again' in a) {
        lastBody.set(sn, { ...named.get(`${sn} ${a.again}`)!, ...a.with });
      } else if (typeof a === 'object' && 'same' in a) {
        lastBody.set(sn, { ...named.get(`${sn} ${a.same}`)!, ...mark(a.uploadedMinAgo), ...a.with });
        if (a.as != null) named.set(`${sn} ${a.as}`, lastBody.get(sn)!);
      } else if (a !== 'replay') {
        lastBody.set(sn, isPanel
          ? panelBody(sn, (typeof a === 'object' ? (a as PanelBody).slots : undefined) ?? ownCores[sn], typeof a === 'number' ? { pool: a } : a as PanelBody, bump(sn))
          : coreBody(typeof a === 'number' ? { soc: a } : a as CoreBody, bump(sn)));
        if (isPanel && typeof a === 'object' && 'as' in a && a.as != null) named.set(`${sn} ${a.as}`, lastBody.get(sn)!);
      } else if (isPanel && !lastBody.has(sn)) lastBody.set(sn, panelBody(sn, ownCores[sn], { pool: null }, 0));
      const body = lastBody.get(sn);
      if (body) store.setDeviceQuota(sn, { ...body });
    };
    const everyone = [...panels, ...allCores];
    if (s.order) await settle(); // the device list is a tick of its own
    for (const sn of [...(s.order ?? []), ...everyone.filter((x) => !s.order?.includes(x))]) {
      reply(sn);
      if (s.order) await settle();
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
  /** The alert set, with the connectivity context the monitor builds from the store (alertMonitor.ts evaluate).
   *  v1.221.0 — `feedOf`: what the monitor is told each ladder was last fed; the ladders' own account by default. */
  function alerts(feedOf: (sn: string) => LadderFeed | null = (sn) => ladders.feedOf(sn)): Alert[] {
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
      // v1.225.0 — the clocks of the error codes. Without them an alarm on a code is raised at the first body that carries it.
      dpuErrOnsetBySn: new Map(Object.keys(devices).flatMap((sn) => { const at = store.dpuErrOnset(sn); return at ? [[sn, at] as const] : []; })),
      shp2SrcErrOnsetBySlot: store.shp2SrcErrOnsets(),
      mpptErrOnsetByKey: store.mpptErrOnsets(),
      ladderFeedOf: feedOf, // v1.221.0 — as index.ts binds it (monitor.setLadderFeedSource)
      // v1.221.0 — as the monitor derives it from that source (alertMonitor.ts evaluate).
      ladderGridOf: (sn) => {
        const pct = coresPctOf(feedOf(sn));
        if (o.realGrid) return ladderCardGrid(devices, sn, pct);
        return pct == null ? null : o.grid?.(sn) ?? { backstopping: false };
      },
      held,
    }, o.realGrid ? liveGridBackstop(devices) : o.grid?.(PANEL) ?? { backstopping: false },
    o.garage ? (sn) => (o.realGrid ? livePoolGridBackstop(devices, sn) : o.grid?.(sn) ?? { backstopping: false }) : undefined);
  }
  const blind = (sn?: string, feedOf?: (sn: string) => LadderFeed | null): Alert | undefined =>
    alerts(feedOf).find((a) => a.id === (sn ? `reserve-alarm-blind-${sn}` : 'reserve-alarm-blind'));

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
    /** v1.221.0 — what the ladder of a pool was fed on its last tick (socLadders.ts feedOf): the house panel's by default. */
    feed: (sn: string = PANEL) => ladders.feedOf(sn),
    /** v1.221.0 — the ladder's state file as it is on disk now (the house panel's by default). */
    file: (sn?: string): Record<string, unknown> | null => {
      const path = sn ? panelPath(sn) : housePath;
      return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown> : null;
    },
    /** v1.221.0 — the house ladder's grid-downgrade records (pct → true priority). */
    records: () => new Map(ladders.houseDowngraded),
    /** v1.221.0 — the resolver's own verdict on a pool over the store's devices now (the house panel's by default). Where
     *  the pool stands at the most is told as that pool's ladder tells it (socLadders.ts gridVerdicts). */
    verdict: (sn: string = PANEL, coresPct: number | null = null) => {
      const feed = ladders.feedOf(sn);
      return livePoolGridBackstop(store.get().devices, sn, coresPct, feed == null ? null : poolAtMostPct(feed, clock));
    },
    /** Every announcement the ladders made, in order: its message. */
    said: () => announced.map((a) => a.message),
    device: (sn: string) => store.get().devices[sn],
    // Read by the tests of the ladder itself (test/ladderStandInOutage.test.ts): every alert of the last evaluation, the
    // announcements with their priority and their minute, and the ladders' log lines.
    alerts, announced, logs,
    /** The minute of the clock. Read by the flag-returns test, which holds a body's age against the three minutes. */
    minute: () => Math.round((clock - t0) / MIN),
    /** v1.221.0 — what the broadcast refused, in order. */
    refused,
    /** v1.221.0 — the ladder's state file (the house panel's by default). */
    statePath: (sn?: string): string => (sn ? panelPath(sn) : housePath),
    /** v1.221.0 — one stream message of a Core now, a second after the last event, and the ladders' tick on it. */
    message: async (sn: string, a: Streamed, afterMs = 1_000): Promise<void> => { clock += afterMs; stream(sn, a); await settle(); },
    /** v1.221.0 — the operator says which panel is the house's (POST /api/house-panel), and the ladders' tick on it. */
    pin: async (sn: string): Promise<void> => { pinned = sn; store.pinHousePanel(sn); await settle(); },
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
export const settle = async (): Promise<void> => {
  await new Promise<void>((r) => setImmediate(r));
  for (let i = 0; i < 500 && refreshing > 0; i++) await new Promise<void>((r) => setImmediate(r));
  if (refreshing > 0) throw new Error('the grid entity was not read');
};

export const core = (soc: CoreAnswer, list: string[] = [CORE1, CORE2, CORE3]): Record<string, CoreAnswer> =>
  Object.fromEntries(list.map((sn) => [sn, soc]));

/** v1.221.0 — the same answer of every listed Core's STREAM. */
export const stream = (a: StreamAnswer, list: string[] = [CORE1, CORE2, CORE3]): Record<string, StreamAnswer> =>
  Object.fromEntries(list.map((sn) => [sn, a]));

/** v1.221.0 — every listed Core at one percent, by its REST body AND by its stream: a Core that is read. */
export const live = (soc: number, list: string[] = [CORE1, CORE2, CORE3]): Pick<PollStep, 'cores' | 'streams'> =>
  ({ cores: core(soc, list), streams: stream(soc, list) });
