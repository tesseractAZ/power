/**
 * v1.227.0 — A RIG FOR AN EVENING, ITS NIGHT AND THE DAY AFTER, as index.ts runs them.
 *
 * What is REAL: the start-up block with its timers, the evening job, the actuation tick, the shadow, the status and the cancel route,
 * cut out of index.ts with everything they call and compiled as a module of their own (cutIndex: no line is retyped); the snapshot
 * store, fed a panel's REST body every minute; the recorder, on a database of its own; the state files, which a restart reads back;
 * the planner, on the inputs of fixtures/decemberEvening.ts.
 *
 * What is MADE UP is outside the add-on: the house (one pool, its load and its sun, a panel that obeys a write after a while and does
 * what the records of the reference install show), the cloud's answers to the writes, the phone and the speakers.
 *
 * TIME is one clock: Date.now is replaced, and the timers index.ts sets are the rig's, fired when the clock reaches them. The panel is
 * polled on the minute; the add-on's own minute falls seventeen seconds later, as a start at any second leaves it. Between two writes of one
 * kind lies the pause of the product's write path (ecoflow/commands.ts), which a start forgets.
 *
 * What the house does, from the records (Smart Home Panel 2, three Cores that do not report):
 *  - with the pool above the reserve the battery carries the house;
 *  - at the reserve the house goes to the grid, and the battery takes it back only some 22 points above;
 *  - a reserve raised above the pool IS a charge of about 18 kW, until the pool reads one point under it;
 *  - Charge Now charges at 6 kW a Core to the panel's ceiling, where the panel switches it off itself;
 *  - with the house on the grid the sun still charges the pool.
 *
 * Serials are made up.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import type { NotifyMessage } from '../../src/notify.js';

const ROOT = mkdtempSync(join(tmpdir(), 'night-index-'));
process.on('exit', () => rmSync(ROOT, { recursive: true, force: true }));

/** The options of the reference install that this subsystem reads, set before any module that reads them at import. */
export const OPTIONS: Record<string, string> = {
  NIGHT_CHARGE_MODE: 'auto', NIGHT_CHARGE_ADVISOR_ENABLED: 'true', NIGHT_CHARGE_NOTIFY_ON_HOLD: 'true',
  NIGHT_CHARGE_NOTIFY_HOUR: '21', NIGHT_CHARGE_NOTIFY_MINUTE: '30', ARB_OBJECTIVE: 'cost', ARB_COST_MAX_SOC_PCT: '90',
  TARIFF_APS_RATES_CONFIRMED: 'true', TARIFF_APS_ONPEAK_SUMMER_CENTS: '39.5', TARIFF_APS_ONPEAK_WINTER_CENTS: '39.5',
  TARIFF_APS_SUPEROFFPEAK_WINTER_CENTS: '8.2', TARIFF_APS_OVERNIGHT_CENTS: '12.59', TARIFF_APS_OFFPEAK_SUMMER_CENTS: '17', TARIFF_APS_OFFPEAK_WINTER_CENTS: '17',
  NOTIFY_CHANNEL: 'ha', NOTIFY_HA_PUSH_TARGETS: 'mobile_app_test', SITE_TIMEZONE: 'America/Phoenix',
};
const SAVED_KEYS = ['ARB_COST_WINDOW', 'ARB_OUTAGE_CUSHION_HOURS', 'NIGHT_CHARGE_CHEAP_PERIOD', 'GRID_PRESENCE_ENTITY', 'GRID_AVAILABLE', 'SUPERVISOR_TOKEN', 'SPARE_DPU_SNS', 'BENCH_SPARE_SNS'];
for (const k of SAVED_KEYS) delete process.env[k];
Object.assign(process.env, OPTIONS, { DB_PATH: join(ROOT, 'first', 'ecoflow.db') });
mkdirSync(join(ROOT, 'first'));

const SRC = fileURLToPath(new URL('../../src/', import.meta.url));
export const MIN = 60_000;
export const HOUR = 60 * MIN;
let clock = Date.UTC(2026, 11, 22, 4, 0, 0);
Date.now = () => clock;

/* ── cutting index.ts ──────────────────────────────────────────────────────── */

interface Decl { st: ts.Statement; names: string[] }

/**
 * The text of index.ts reduced to `roots`, the statements that begin with one of `loose`, and the transitive closure of the top-level
 * names they refer to, in the file's own order. The names in `given` are taken from the rig instead. An import keeps its module, by
 * its absolute path. PURE.
 */
export function cutIndex(text: string, o: { roots: readonly string[]; loose: readonly string[]; given: ReadonlySet<string>; reach: readonly string[] }): string {
  const sf = ts.createSourceFile('index.ts', text, ts.ScriptTarget.ES2022, true);
  const decl = new Map<string, Decl>();
  const imported = new Map<string, { from: string; as: string }>();
  const statements: ts.Statement[] = [];
  const bound = (n: ts.BindingName): string[] => (ts.isIdentifier(n) ? [n.text] : n.elements.flatMap((e) => (ts.isOmittedExpression(e) ? [] : bound(e.name))));
  for (const st of sf.statements) {
    if (ts.isImportDeclaration(st)) {
      const from = (st.moduleSpecifier as ts.StringLiteral).text;
      const c = st.importClause;
      if (c == null || c.isTypeOnly) continue;
      if (c.name) imported.set(c.name.text, { from, as: 'default' });
      if (c.namedBindings && ts.isNamedImports(c.namedBindings)) {
        for (const e of c.namedBindings.elements) if (!e.isTypeOnly) imported.set(e.name.text, { from, as: (e.propertyName ?? e.name).text });
      }
      continue;
    }
    if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st)) continue;
    const names = ts.isFunctionDeclaration(st) && st.name ? [st.name.text]
      : ts.isVariableStatement(st) ? st.declarationList.declarations.flatMap((d) => bound(d.name)) : [];
    for (const n of names) decl.set(n, { st, names });
    if (names.length === 0) statements.push(st);
  }
  const refs = (node: ts.Node): Set<string> => {
    const out = new Set<string>();
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n)) return;
      if (ts.isIdentifier(n)) {
        const p = n.parent;
        const key = (ts.isPropertyAccessExpression(p) && p.name === n) || (ts.isPropertyAssignment(p) && p.name === n)
          || (ts.isMethodDeclaration(p) && p.name === n) || (ts.isBindingElement(p) && p.propertyName === n);
        if (!key) out.add(n.text);
      }
      ts.forEachChild(n, visit);
    };
    visit(node);
    return out;
  };
  const kept = new Set<ts.Statement>();
  const used = new Set<string>();
  const queue: string[] = [...o.roots, ...o.reach];
  const take = (st: ts.Statement): void => {
    if (kept.has(st)) return;
    kept.add(st);
    for (const r of refs(st)) {
      if (o.given.has(r)) used.add(r);
      else if (decl.has(r)) queue.push(r);
      else if (imported.has(r)) used.add(r);
    }
  };
  for (const start of o.loose) {
    const hits = [...statements, ...new Set([...decl.values()].map((d) => d.st))].filter((st) => st.getText(sf).startsWith(start));
    if (hits.length !== 1) throw new Error(`index.ts has ${hits.length} statements that begin with: ${start}`);
    take(hits[0]);
  }
  while (queue.length > 0) {
    const n = queue.pop()!;
    if (o.given.has(n)) continue;
    const d = decl.get(n);
    if (d == null) throw new Error(`index.ts declares no ${n}`);
    take(d.st);
  }
  const byModule = new Map<string, string[]>();
  for (const n of used) {
    if (o.given.has(n)) continue;
    const i = imported.get(n)!;
    byModule.set(i.from, [...(byModule.get(i.from) ?? []), i.as === 'default' ? `default as ${n}` : i.as === n ? n : `${i.as} as ${n}`]);
  }
  const imports = [...byModule].map(([from, names]) => `import { ${names.join(', ')} } from ${JSON.stringify(from.startsWith('./') ? join(SRC, from).replace(/\.js$/, '.ts') : from)};`);
  const body = [...kept].sort((a, b) => a.pos - b.pos).map((st) => st.getText(sf));
  // A given name nothing refers to is still a binding: the rig states them all.
  return [
    ...imports,
    `const { ${[...o.given].join(', ')} } = (globalThis as any).__nightRig;`,
    ...body,
    `export const reach = { ${o.reach.map((n) => `get ${n}() { return ${n}; }`).join(', ')} };`,
  ].join('\n\n');
}

/** What the start-up block, the three routes, the undo tick (it runs with night charging switched off) and what is published of the record, at the start
 *  and with each reading of the panel, are found by. */
const LOOSE = [
  'if (nightChargeEnabled) {',
  'setMiddayShadow((() => {',
  "app.get('/api/night-charge/status'",
  "app.post('/api/night-charge/cancel'",
  "app.post<{ Querystring: { pct?: string } }>(\n  '/api/reserve-floor',",
  'setNightStandDownSource(',
  'setMiddayLegSource(',
  'setDaytimeRaiseSource(',
  'const forceChargeSafetyTick = setInterval(',
  'setReserveArbitrageRaised(effectiveArbitragePosture(night',
  'setOwnerReserveFloorPct(ownerReserveFloorPct(night',
  'setChargeWriteHold(chargeWriteHold(night',
  "store.on('change', (snap: FleetSnapshot) => {\n  const sp = findShp2(snap.devices);",
];
/** What the rig hands to the cut module in place of index.ts's own, or of an import. */
const GIVEN = [
  'app', 'store', 'recorder', 'monitor', 'broadcast', 'maintenance', 'analytics', 'requireWriteAuth', 'latchWriteRateLimit', 'recomputeNightChargePlan',
  'setInterval', 'setTimeout', 'sendNotification', 'sendPushThenCard', 'sendDrawerCard',
  'setBackupReserveSoc', 'setChannelForceCharge', 'setForceChargeCeiling', 'appendWriteLog', 'currentAssessment',
] as const;
/** What a test reads of the module, or calls. */
const REACH = ['nightActuationMem', 'nightChargeLatchMem', 'middayEveningMem', 'pushStandDownNeedIfDue', 'middayRowExtras', 'driftActuatorContext'] as const;

export const INDEX_TEXT = readFileSync(join(SRC, 'index.ts'), 'utf8');

/* ── the real parts ────────────────────────────────────────────────────────── */

const { config } = await import('../../src/config.js');
const { SnapshotStore } = await import('../../src/snapshot.js');
const { createRecorder } = await import('../../src/recorder.js');
const {
  setLatestNightChargePlan, nightChargeStateFields, nightChargeRoleFields, getLatestNightChargePlan, getNightStandDown, overnightStandDownFields,
} = await import('../../src/nightChargeAdvisor.js');
const { setMiddayShadow, middayChargeStateFields, getMiddayShadow } = await import('../../src/middayShadow.js');
const {
  getReserveArbitrageRaised, resetReserveArbitrageRaised, getOwnerReserveFloorPct, resetOwnerReserveFloorPct, getChargeWriteHold, setChargeWriteHold,
  ownerReserveFloorPct, getDaytimeRaise,
} = await import('../../src/nightChargeActuator.js');
const { planOf, depsOf, loadW, pvW, POOL_KWH } = await import('../fixtures/decemberEvening.js');
const { NIGHT_RESERVE_COOLDOWN_MS, FORCE_CHARGE_COOLDOWN_MS, FORCE_CHARGE_CEILING_COOLDOWN_MS } = await import('../../src/ecoflow/commands.js');
const { windowP50Kwh } = await import('../../src/middayShadow.js');
const { haNotifyCall } = await import('../../src/notify.js');

export const PANEL = 'PANEXXX00XXX0001';
export const CORES = ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0003'];

/** One thing the add-on did, at the minute it did it. */
export type Effect =
  | { at: number; kind: 'reserve'; pct: number }
  | { at: number; kind: 'chargeNow'; slot: number; on: boolean }
  | { at: number; kind: 'ceiling'; pct: number }
  | { at: number; kind: 'push' | 'card'; msg: NotifyMessage }
  | { at: number; kind: 'cardGone'; id: string } // the card of that dedupId, taken down (notify.haNotifyCall)
  | { at: number; kind: 'spoken'; priority: string; en: string; es: string };

export interface RigOptions {
  /** The options that differ from OPTIONS (ARB_COST_WINDOW, for one). */
  env?: Record<string, string>;
  /** When the add-on starts. */
  startMs: number;
  /** The pool at the start, percent. */
  pool?: number;
  /** The reserve the owner keeps. */
  reserve?: number;
  /** The rows already in the ledger: the charge measured lately, for one. */
  ledger?: Array<Record<string, unknown> & { plan_date: string }>;
  /** The house's load as a share of the fixture's, and its sun. */
  loadScale?: number;
  sun?: number;
  /** index.ts, for a run of another version of it. */
  indexText?: string;
}

export interface World {
  /** What the panel holds and shows on its next upload. */
  pool: number;
  reserve: number;
  ceiling: number;
  chargeNow: boolean[];
  /** The grid is there. */
  grid: boolean;
  /** The panel's message with its word on the grid: of the minute; standing still, its upload mark too, in answers whose other figures move; or left out. */
  gridWord: 'moves' | 'stands' | 'leftOut';
  /** What the cloud answers a poll of the panel with: a new body, the one before, nothing, or "offline". */
  answers: 'new' | 'replay' | 'fails' | 'offline';
  /** The battery carries the house (else the grid does). */
  battery: boolean;
  /** Watts through the main, and those between the panel and each Core's slot: into the Core above zero, out of it below. */
  gridW: number;
  slotW: number[];
}

export async function rig(o: RigOptions) {
  const dir = mkdtempSync(join(ROOT, 'run-'));
  const env = { ...OPTIONS, ...o.env };
  const setEnv = (e: Record<string, string>): void => {
    for (const k of SAVED_KEYS) delete process.env[k];
    Object.assign(process.env, e, {
      DB_PATH: join(dir, 'ecoflow.db'), SHADOW_WITNESS_PATH: join(dir, 'shadow-witness.json'), GRID_READING_PATH: join(dir, 'grid-reading.json'),
      HOUSE_PANEL_PATH: join(dir, 'house-panel.json'),
    });
    // config.ts reads DB_PATH once, at its import: the database and every state file beside it are found by this one name.
    (config as { dbPath: string }).dbPath = join(dir, 'ecoflow.db');
  };
  setEnv(env);
  clock = o.startMs;
  setMiddayShadow(null);

  const world: World = {
    pool: o.pool ?? 70, reserve: o.reserve ?? 16, ceiling: 100, chargeNow: [false, false, false], grid: true, gridWord: 'moves', answers: 'new', battery: true, gridW: 0, slotW: [0, 0, 0],
  };
  const effects: Effect[] = [];
  const logs: Array<{ at: number; level: string; msg: string }> = [];
  /** What the phone, the drawer and the speakers answer: a test sets one to a failure ('unconfirmed': spoken, and no speaker said so). `panel`: what becomes of a write — done and
   *  answered; refused; done, and the answer lost on its way back; or answered, and never done. `limit`: the same for the orders of Charge Now's limit alone. */
  type Obeys = 'does' | 'refuses' | 'answerLost' | 'ignores';
  const channels = { push: true, card: true, speakers: true as boolean | 'unconfirmed', panel: 'does' as Obeys, limit: null as Obeys | null };
  const pending: Array<{ at: number; run: () => void }> = [];
  /** How long the panel takes to do what a write asks. */
  const obeysAfterMs = 20_000;
  const lastWrite = new Map<string, number>();
  /** A write, unless one of its kind went less than `pauseMs` ago: that one is not sent, and the caller is told so. */
  const write = (kind: string, pauseMs: number, effect: Effect, run: () => void) => {
    const last = lastWrite.get(kind);
    if (last != null && clock - last < pauseMs) return { outcome: 'failure' as const, code: 'rate-limited', message: 'cooldown', durationMs: 0, rateLimited: true };
    lastWrite.set(kind, clock);
    effects.push(effect);
    return wrote(run, (effect.kind === 'ceiling' ? channels.limit : null) ?? channels.panel);
  };
  const wrote = (run: () => void, panel: Obeys) => {
    if (panel === 'does' || panel === 'answerLost') pending.push({ at: clock + obeysAfterMs, run });
    return panel === 'does' || panel === 'ignores'
      ? { outcome: 'success' as const, code: '0', message: 'Success', durationMs: 250 }
      : { outcome: 'failure' as const, code: 'timeout', message: 'the cloud gave no answer', durationMs: 10_000 };
  };

  // ── the house, minute by minute ──
  const phxHour = (t: number): number => (new Date(t).getUTCHours() + 17) % 24;
  const kwhPct = 100 / (POOL_KWH * 0.944);
  function live(fromMs: number, toMs: number): void {
    const h = (toMs - fromMs) / HOUR;
    const hour = phxHour(fromMs);
    const loadKw = loadW(hour, o.loadScale ?? 0.7) / 1000;
    const sunKw = (pvW(hour) * (o.sun ?? 1)) / 1000;
    const on = world.chargeNow.filter(Boolean).length;
    const reads = Math.floor(world.pool);
    const carries = -Math.max(0, loadKw - sunKw) * 1000 / 3; // each Core's third of a house the battery carries, past what its sun gives
    if (!world.grid) {
      world.battery = true;
      world.gridW = 0;
      world.slotW = [carries, carries, carries];
      world.pool += (sunKw - loadKw / 0.94) * h * kwhPct;
    } else if (on > 0 && world.pool < world.ceiling) {
      world.battery = false;
      world.gridW = (loadKw + 6 * on) * 1000;
      world.slotW = world.chargeNow.map((c) => (c ? 6000 : 0));
      world.pool += (6 * on * 0.927 + sunKw) * h * kwhPct;
    } else if (reads < world.reserve - 1) {
      world.battery = false;
      world.gridW = (loadKw + 18) * 1000;
      world.slotW = [6000, 6000, 6000];
      world.pool = Math.min(world.reserve - 1 + 0.5, world.pool + (18 * 0.927 + sunKw) * h * kwhPct);
    } else {
      if (world.battery && world.pool <= world.reserve) world.battery = false;
      if (!world.battery && world.pool >= world.reserve + 22) world.battery = true;
      world.gridW = world.battery ? 0 : loadKw * 1000;
      world.slotW = world.battery ? [carries, carries, carries] : [0, 0, 0];
      world.pool += (world.battery ? sunKw - loadKw / 0.94 : sunKw) * h * kwhPct;
    }
    world.pool = Math.max(0, Math.min(100, world.pool));
    // At its ceiling the panel switches Charge Now off by itself.
    if (world.pool >= world.ceiling) world.chargeNow = [false, false, false];
  }

  // ── what the panel uploads, and the cloud hands on ──
  let n = 0;
  let lastBody: Record<string, unknown> | null = null;
  let gridMessage: Record<string, number> = {};
  const body = (): Record<string, unknown> => {
    n += 1;
    if (world.gridWord !== 'stands') {
      gridMessage = {
        'pd303_mc.uploadMark.index': 5_000_000 + 24 * n, 'pd303_mc.uploadMark.time': Math.floor(clock / 1000),
        ...(world.gridWord === 'moves' ? { 'pd303_mc.masterIncreInfo.gridSta': world.grid ? 1 : 0 } : {}),
      };
    }
    const wh = 30_720 * CORES.length;
    const pool = Math.floor(world.pool);
    const b: Record<string, unknown> = {
      ...gridMessage,
      'loadInfo.hall1Watt': [n % 97, 134 + (n % 31), 104, 302, 341, 70, 287, 70, 512, 88, 240, 60],
      'wattInfo.gridWatt': Math.round(world.gridW), 'backupInfo.chWatt': world.slotW.map(Math.round),
      backupReserveSoc: world.reserve, foceChargeHight: world.ceiling,
      'backupIncreInfo.backupBatPer': pool, 'backupIncreInfo.backupFullCap': wh, 'backupIncreInfo.backupDischargeRmainBatCap': (pool / 100) * wh,
    };
    CORES.forEach((sn, i) => {
      const at = `pd303_mc.backupIncreInfo.Energy${i + 1}Info.`;
      b[`${at}isConnect`] = 1; b[`${at}hwConnect`] = 1; b[`${at}devInfo.modelInfo.sn`] = sn; b[`${at}devInfo.fullCap`] = 30_720;
      b[`${at}batteryPercentage`] = pool;
      b[`ch${i + 1}ForceCharge`] = world.chargeNow[i] ? 'FORCE_CHARGE_ON' : 'FORCE_CHARGE_OFF';
    });
    return b;
  };

  let store = new SnapshotStore();
  store.setClock(() => clock);
  function poll(): void {
    store.markDeviceListAttempt();
    store.setDeviceList([
      { sn: PANEL, deviceName: 'House Panel', productName: 'Smart Home Panel 2', online: world.answers === 'offline' ? 0 : 1 },
      ...CORES.map((sn, i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'Delta Pro Ultra', online: 0 })),
    ]);
    if (world.answers === 'fails') store.setDeviceError(PANEL, 'EcoFlow API error 1020: Request frequency too fast (trace n/a)');
    if (world.answers === 'new') lastBody = body();
    if (world.answers === 'new' || (world.answers === 'replay' && lastBody != null)) store.setDeviceQuota(PANEL, { ...lastBody! });
    if (store.firstPollSettledAt === 0) store.markFirstPollSettled();
  }

  let recorder = createRecorder(store, () => {}, () => {});
  for (const row of o.ledger ?? []) {
    const { plan_date, ...cols } = row;
    recorder.recordNightPlan({ plan_date, issued_at_ms: Date.parse(`${plan_date}T00:00:00Z`) + 28.5 * HOUR, ...cols } as never);
    recorder.recordNightOutcome(plan_date, cols as never);
  }

  // ── the module, as it starts ──
  interface Timer { at: number; every: number | null; cb: () => void; dead: boolean }
  let timers: Timer[] = [];
  const timer = (cb: () => void, ms: number, every: number | null) => {
    const t: Timer = { at: clock + ms, every, cb, dead: false };
    timers.push(t);
    return { unref() {}, clear() { t.dead = true; } };
  };
  type Handler = (req: { body?: unknown; query?: Record<string, string> }, reply: { code: (c: number) => void }) => Promise<unknown>;
  let routes = new Map<string, Handler>();
  let mod: { reach: Record<(typeof REACH)[number], any> } | null = null;
  const planCalls: Array<{ at: number; leg: string | null }> = [];
  /** A test puts a fault here: what the planner is asked, before it answers. */
  const hooks: { plan?: (leg: string | null) => void | 'panelStale' | null; /** the solar basis the live overnight plan was made on */ basis?: 'planning' | 'published' } = {};
  let boots = 0;

  async function boot(e: Record<string, string> = env): Promise<void> {
    setEnv(e);
    boots += 1;
    lastWrite.clear();
    timers = [];
    routes = new Map();
    // What a process publishes is gone with it.
    resetReserveArbitrageRaised(); resetOwnerReserveFloorPct(); setChargeWriteHold(null);
    const log = (level: string) => (msg: unknown) => { logs.push({ at: clock, level, msg: String(msg) }); };
    const speak = async (priority: string, en: string, es: string) => {
      if (!channels.speakers) return { ok: false, error: 'no speaker answered' };
      effects.push({ at: clock, kind: 'spoken', priority, en, es });
      return { ok: true, verified: channels.speakers !== 'unconfirmed', results: [] };
    };
    const push = (msg: NotifyMessage): void => {
      if (!channels.push) throw new Error('the phone was not reached');
      effects.push({ at: clock, kind: 'push', msg });
    };
    const card = (msg: NotifyMessage): void => {
      if (!channels.card) throw new Error('Home Assistant did not answer');
      effects.push(haNotifyCall(msg).service === 'dismiss' ? { at: clock, kind: 'cardGone', id: msg.dedupId! } : { at: clock, kind: 'card', msg });
    };
    (globalThis as any).__nightRig = {
      app: {
        log: { info: log('info'), warn: log('warn'), error: log('error'), debug: log('debug') },
        get: (path: string, h: Handler) => { routes.set(`GET ${path}`, h); },
        post: (path: string, _o: unknown, h: Handler) => { routes.set(`POST ${path}`, h); },
      },
      store, recorder, monitor: {}, maintenance: { active: () => [] }, requireWriteAuth: null, latchWriteRateLimit: null,
      broadcast: { announce: speak, config: () => ({ enabled: true, quietHours: null }) },
      analytics: { report: async () => ({ loadKwh: 2.62 * 0.7 * 7 * 24 }), pushOwnerFloor: () => {} },
      setInterval: (cb: () => void, ms: number) => timer(cb, ms, ms),
      setTimeout: (cb: () => void, ms: number) => timer(cb, ms, null),
      sendNotification: async (_c: unknown, msg: NotifyMessage) => { card(msg); push(msg); },
      sendPushThenCard: async (_c: unknown, msg: NotifyMessage) => { push(msg); try { card(msg); return { cardError: null }; } catch (err) { return { cardError: (err as Error).message }; } },
      sendDrawerCard: async (_c: unknown, msg: NotifyMessage) => { card(msg); },
      setBackupReserveSoc: async (r: { targetPct: number }) => write('reserve', NIGHT_RESERVE_COOLDOWN_MS, { at: clock, kind: 'reserve', pct: r.targetPct }, () => { world.reserve = r.targetPct; }),
      setChannelForceCharge: async (r: { slot: number; on: boolean }) => {
        const done = write(`slot ${r.slot} ${r.on}`, FORCE_CHARGE_COOLDOWN_MS, { at: clock, kind: 'chargeNow', slot: r.slot, on: r.on }, () => { world.chargeNow[r.slot - 1] = r.on; });
        if (!r.on && done.code !== 'rate-limited') lastWrite.set(`slot ${r.slot} true`, clock); // a switch-off holds back a switch-on too, never the other way round
        return done;
      },
      setForceChargeCeiling: async (r: { pct: number }) => write('ceiling', FORCE_CHARGE_CEILING_COOLDOWN_MS, { at: clock, kind: 'ceiling', pct: r.pct }, () => { world.ceiling = r.pct; }),
      appendWriteLog: () => {}, currentAssessment: () => null,
      recomputeNightChargePlan: async (q: { allowStalePanel?: boolean; shadowLeg?: any } = {}) => {
        const leg = q.shadowLeg?.spec?.role ?? null;
        planCalls.push({ at: clock, leg });
        const forced = hooks.plan?.(leg);
        if (forced !== undefined) return forced;
        const p: any = store.get().devices[PANEL]?.projection;
        if (p?.backupBatPercent == null) return null;
        // The owner's floor as recomputeNightChargePlan reads it, from the record and the panel. A fixed one here showed an evening armed over a restore that
        // never took, which the product refuses.
        const live: number | null = p.backupReserveSoc ?? null;
        const mem = mod?.reach.nightActuationMem;
        const at = {
          nowMs: clock, socPct: p.backupBatPercent, reservePct: (mem != null ? ownerReserveFloorPct(mem, live, clock) : live) ?? o.reserve ?? 16, loadScale: o.loadScale ?? 0.7, costMaxSocPct: Number(process.env.ARB_COST_MAX_SOC_PCT),
          outageCushionHours: Number(process.env.ARB_OUTAGE_CUSHION_HOURS ?? 4),
          ...(q.shadowLeg ? { sizing: q.shadowLeg } : {}),
        };
        const plan = planOf(at);
        const d = depsOf(at);
        if (leg == null) {
          setLatestNightChargePlan(plan);
          mod?.reach.pushStandDownNeedIfDue?.(getLatestNightChargePlan(), clock); // as recomputeNightChargePlan ends
        }
        return {
          plan,
          extras: {
            socNowPct: at.socPct, fullKwh: POOL_KWH, cushionPct: 15, cushionKwh: 10, horizonHours: 24, pvP10Kwh: 20, pvP50Kwh: 30, pvP90Kwh: 40,
            loadP10Kwh: 30, loadP50Kwh: 40, loadP90Kwh: 55, evP90SessionKwh: null, evSessionCount: null, bandSigmaCal: 1, calScoredDays: 30,
            forecastBasis: 'forecast', weatherCovered: 1, tariffSnapshot: '{}', panelSampleAgeS: 20, leadStandInRecorded: true,
            ...(q.shadowLeg?.spec?.window ? windowP50Kwh(d.bandHours, q.shadowLeg.spec.window) : {}),
            ...(leg == null && hooks.basis != null ? { pvSelection: { latch: hooks.basis, asOfDay: new Date(clock - 7 * HOUR).toISOString().slice(0, 10) } } : {}),
          },
        };
      },
    };
    const file = join(dir, `night-index-${boots}.mts`);
    writeFileSync(file, cutIndex(o.indexText ?? INDEX_TEXT, { roots: [], loose: LOOSE, given: new Set(GIVEN), reach: REACH.filter((x) => ['let', 'function'].some((k) => (o.indexText ?? INDEX_TEXT).includes(`\n${k} ${x}`))) }));
    mod = await import(file);
    await settle();
  }

  /** The clock runs to `untilMs`: the house lives, the panel is polled on each minute, the add-on's timers fire when due. */
  async function run(untilMs: number, each?: (atMs: number) => void | Promise<void>): Promise<void> {
    for (;;) {
      const nextPoll = Math.floor(clock / MIN) * MIN + MIN;
      timers = timers.filter((t) => !t.dead);
      const nextTimer = timers.reduce((m, t) => Math.min(m, t.at), Infinity);
      const nextWrite = pending.reduce((m, p) => Math.min(m, p.at), Infinity);
      const at = Math.min(nextPoll, nextTimer, nextWrite);
      if (at > untilMs) { live(clock, untilMs); clock = untilMs; return; }
      live(clock, at);
      clock = at;
      for (const p of pending.filter((x) => x.at <= at)) { pending.splice(pending.indexOf(p), 1); p.run(); }
      if (at === nextPoll) poll();
      for (const t of timers.filter((x) => x.at <= at && !x.dead)) {
        if (t.every == null) t.dead = true; else t.at += t.every;
        t.cb();
        await settle();
      }
      if (each != null && at === nextPoll) await each(clock);
    }
  }

  poll();
  await boot();

  const reply = () => { const r = { status: 200, code: (c: number) => { r.status = c; } }; return r; };
  return {
    world, effects, logs, channels, planCalls, hooks, run, dir,
    now: () => clock,
    at: (from = 0) => effects.filter((e) => e.at >= from),
    get mem() { return mod!.reach; },
    /** What the add-on publishes of the record: the reserve counts as raised by it, the owner's floor, and the hold of a write of its own. */
    published: () => ({ raised: getReserveArbitrageRaised(), floor: getOwnerReserveFloorPct(), hold: getChargeWriteHold() }),
    /** What the grid's verdict asks (gridState.floorLevelPct): is it a daytime charge that holds the reserve up? */
    daytimeRaise: () => getDaytimeRaise(),
    get recorder() { return recorder; },
    get store() { return store; },
    status: async (): Promise<any> => JSON.parse(JSON.stringify(await routes.get('GET /api/night-charge/status')!({}, reply()))),
    cancel: async (leg?: string): Promise<{ status: number; body: any }> => {
      const r = reply();
      const body = await routes.get('POST /api/night-charge/cancel')!({ body: leg == null ? undefined : { leg } }, r);
      await settle();
      return { status: r.status, body };
    },
    /** The owner sets the reserve through the add-on. */
    setReserve: async (pct: number): Promise<{ status: number; body: any }> => {
      const r = reply();
      const body = await routes.get('POST /api/reserve-floor')!({ query: { pct: String(pct) } }, r);
      await settle();
      return { status: r.status, body };
    },
    /** What Home Assistant's entities read, put together as mqttDiscovery.ts and /api/ha-state do. */
    entities: () => ({
      ...nightChargeStateFields(getLatestNightChargePlan()), ...nightChargeRoleFields(getLatestNightChargePlan()),
      ...overnightStandDownFields(getNightStandDown(), getLatestNightChargePlan(), clock), ...middayChargeStateFields(getMiddayShadow(), clock),
    }),
    row: (day: string): any => recorder.readNightLedger(400).find((r) => r.plan_date === day) ?? null,
    /** The add-on stops and starts again on the same files, `afterMs` later; `e`: with these options. */
    restart: async (afterMs = 45_000, e: Record<string, string> = env): Promise<void> => {
      timers = [];
      live(clock, clock + afterMs);
      clock += afterMs;
      for (const p of pending.splice(0)) p.run();
      setMiddayShadow(null);
      recorder.close?.();
      setEnv(e);
      store = new SnapshotStore();
      store.setClock(() => clock);
      recorder = createRecorder(store, () => {}, () => {});
      poll();
      await boot(e);
    },
    end: (): void => { timers = []; recorder.close?.(); },
  };
}

/** Lets a tick's async body run to its end: nothing in it waits for anything but answers that are already there. */
export const settle = async (): Promise<void> => { for (let i = 0; i < 12; i++) await new Promise<void>((r) => setImmediate(r)); };

/** What the add-on did, a line for each thing at its minute: "Tue 10:00 reserve 50". A push and the card that carries the same words are
 *  one line, as are the slots one write follows another to. */
export function story(effects: readonly Effect[]): string[] {
  const out: string[] = [];
  const told = new Set<Effect>();
  for (const e of effects) {
    if (told.has(e)) continue;
    const beside = effects.filter((x) => x.at === e.at && !told.has(x));
    const t = hm(e.at).slice(0, 9);
    if (e.kind === 'reserve' || e.kind === 'ceiling') out.push(`${t} ${e.kind} ${e.pct}`);
    else if (e.kind === 'spoken') out.push(`${t} spoken: ${e.en}`);
    else if (e.kind === 'cardGone') out.push(`${t} card gone: ${e.id}`);
    else if (e.kind === 'chargeNow') {
      const same = beside.filter((x): x is Extract<Effect, { kind: 'chargeNow' }> => x.kind === 'chargeNow' && x.on === e.on);
      same.forEach((x) => told.add(x));
      out.push(`${t} Charge Now ${e.on ? 'on' : 'off'} ${same.map((x) => x.slot).join()}`);
    } else {
      const same = beside.filter((x): x is Extract<Effect, { kind: 'push' | 'card' }> => (x.kind === 'push' || x.kind === 'card') && x.kind !== e.kind && x.msg === e.msg);
      same.forEach((x) => told.add(x));
      out.push(`${t} ${[e.kind, ...same.map((x) => x.kind)].sort().reverse().join('+')}: ${e.msg.title} | ${e.msg.body}`);
    }
    told.add(e);
  }
  return out;
}

/** A clock time of the reference install (UTC−7, no daylight saving), "Tue 10:00:17". */
export const hm = (ms: number): string => {
  const d = new Date(ms - 7 * HOUR);
  return `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getUTCDay()]} ${d.toISOString().slice(11, 19)}`;
};
