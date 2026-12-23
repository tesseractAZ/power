/**
 * v1.219.0 — the rig of the panel-slot temperature alarm's monitor tests: a REAL SnapshotStore and the REAL alert monitor,
 * Home Assistant mocked at the HTTP layer, the push channel replaced by a recorder of what was sent, a clock that a test
 * sets. The push debounce is read once, when the monitor's module loads, so each test file names its own.
 */
import { beforeEach, after } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';
import { MockAgent, setGlobalDispatcher, getGlobalDispatcher } from 'undici';

export interface Push { title: string; body: string; severity: string }

/** Sets the environment, THEN loads the src modules: call it before any src module is imported. Registers its own
 *  beforeEach (monitors stopped, onsets forgotten) and after. */
export async function slotTempMonitorRig(debounceMs: string) {
  const ROOT = mkdtempSync(resolve(tmpdir(), 'ef-slot-temp-mon-'));
  process.env.DB_PATH = resolve(ROOT, 'ecoflow.db');
  process.env.ALERT_EVAL_MS = '100';
  process.env.ALERT_FEED_BUDGET_MS = '300';
  process.env.ALERT_DEBOUNCE_MS = debounceMs;
  process.env.SITE_TIMEZONE = 'America/Phoenix';
  process.env.SUPERVISOR_TOKEN = 'test-token';
  process.env.NOTIFY_DIGEST_HOUR = '7';
  delete process.env.NOTIFY_CHANNEL;
  delete process.env.NOTIFY_RESOLVED;
  delete process.env.CRITICAL_BREAKS_QUIET_HOURS;
  delete process.env.GRID_PRESENCE_ENTITY;
  delete process.env.GRID_AVAILABLE;
  delete process.env.NOTIFY_MIN_SEVERITY;
  process.env.ALERT_ONSET_PATH = join(ROOT, 'alert-onset.json');
  process.env.IDLE_POOL_STATE_PATH = join(ROOT, 'idle-pool.json');
  process.env.VDIFF_KNEE_STATE_PATH = join(ROOT, 'knee.json');
  process.env.DEFECTIVE_PACK_LATCH_PATH = join(ROOT, 'latch.json');
  process.env.HOST_PRESSURE_STATE_PATH = join(ROOT, 'host-pressure.json');
  process.env.SHADOW_WITNESS_PATH = join(ROOT, 'shadow-witness.json');

  /* ── clock: real time flows from whatever instant `setNow` last named ── */
  const realNow = Date.now.bind(Date);
  let offset = 0;
  Date.now = () => realNow() + offset;
  const setNow = (ms: number): void => { offset = ms - realNow(); };

  const { makeRecorderStub } = await import('./recorderStub.js');
  const { startAlertMonitor } = await import('../../src/alertMonitor.js');
  const { SnapshotStore } = await import('../../src/snapshot.js');
  const { resetAlertOnsetCacheForTests } = await import('../../src/alertOnset.js');
  const S = await import('../../src/panelSlotTemp.js');
  const fx = await import('../fixtures/poolOutFixtures.js');
  const { PANEL_SN, CORE_SNS, MIN, synthBody } = fx;

  const LISTED = [
    { sn: PANEL_SN, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: 1 },
    ...CORE_SNS.map((sn, i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'DELTA Pro Ultra', online: 0 })),
  ] as any[];
  const CORE1 = CORE_SNS[0];
  const idOf = (lvl: string) => `temp-slot-${CORE1}-${lvl}`;
  /** 13:00 and 23:00 at the site, 2026-07-15 (America/Phoenix, UTC−7). */
  const DAY = Date.UTC(2026, 6, 15, 20, 0, 0);
  const NIGHT = Date.UTC(2026, 6, 16, 6, 0, 0);

  /* ── Home Assistant, mocked at the HTTP layer: nothing here may reach a real host ── */
  const agent = new MockAgent();
  agent.disableNetConnect();
  const prevDispatcher = getGlobalDispatcher();
  setGlobalDispatcher(agent);
  const ha = agent.get('http://supervisor');
  ha.intercept({ path: '/core/api/states', method: 'GET' }).reply(200, '[]').persist();
  ha.intercept({ path: (p: string) => p.startsWith('/core/api/'), method: () => true }).reply(200, '{}').persist();

  /* ── rigs ── */
  type Store = InstanceType<typeof SnapshotStore>;
  const stops: Array<() => void> = [];
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  async function until(pred: () => boolean, what: string, logs: string[] = [], ms = 10_000): Promise<void> {
    const start = realNow();
    while (!pred()) {
      if (realNow() - start > ms) throw new Error(`timed out waiting for ${what}\n${logs.filter((l) => /slot|notify|orphan|alerts:/.test(l)).slice(-40).join('\n')}`);
      await sleep(5);
    }
  }
  let seq = 0;
  let bodySeq = 0;
  function storeWith(name: string) {
    const n = ++seq;
    process.env.HOUSE_PANEL_PATH = join(ROOT, `${name}-${n}-house-panel.json`);
    writeFileSync(process.env.HOUSE_PANEL_PATH, JSON.stringify({ sn: PANEL_SN, rosters: {} }));
    process.env.POOL_UNKNOWN_PATH = join(ROOT, `${name}-${n}-pool-unknown.json`);
    process.env.GRID_READING_PATH = join(ROOT, `${name}-${n}-grid-reading.json`);
    let store: Store;
    try {
      store = new SnapshotStore({ poolOutPath: join(ROOT, `${name}-${n}-pool-out.json`), poolEventsDir: join(ROOT, `${name}-${n}-events`) });
    } finally {
      delete process.env.HOUSE_PANEL_PATH; delete process.env.POOL_UNKNOWN_PATH; delete process.env.GRID_READING_PATH;
    }
    let dataMs = Date.now();
    store.setClock(() => dataMs);
    return {
      store,
      /** One poll a minute after the last: the device list, then a NEW panel body with slot 1 at `temp`. */
      feed: (temp: number, opts: { same?: Record<string, unknown> } = {}) => {
        dataMs += MIN;
        setNow(dataMs);
        store.setDeviceList(LISTED);
        const b = opts.same ?? synthBody({ seq: ++bodySeq, slots: [{ temp }, { temp: 25 }, { temp: 25 }] });
        store.setDeviceQuota(PANEL_SN, b);
        return b;
      },
      at: (ms: number) => { dataMs = ms; setNow(ms); },
      now: () => dataMs,
    };
  }
  const SLOT_FILE = join(ROOT, 'panel-slot-temp.json');
  const rigNames = new Set<string>();
  function alertRig(store: Store, opts: { name: string; quietHours?: string; criticalBreaks?: boolean; fails?: (m: Push) => boolean }) {
    process.env.NOTIFY_STATE_PATH = join(ROOT, `${opts.name}-notify-state.json`);
    process.env.DIGEST_STATE_PATH = join(ROOT, `${opts.name}-digest.json`);
    process.env.CLEARED_LOG_PATH = join(ROOT, `${opts.name}-cleared.json`);
    // The state file sits beside the DB with no override (DB_PATH is ROOT/ecoflow.db): a scenario's first start begins with
    // none; a later start under the same name is a restart and reads what the last one wrote.
    if (!rigNames.has(opts.name)) { rigNames.add(opts.name); if (existsSync(SLOT_FILE)) unlinkSync(SLOT_FILE); }
    process.env.NOTIFY_QUIET_HOURS = opts.quietHours ?? '22-06';
    if (opts.criticalBreaks) process.env.CRITICAL_BREAKS_QUIET_HOURS = 'true';
    else delete process.env.CRITICAL_BREAKS_QUIET_HOURS;
    const logs: string[] = [];
    const pushes: Push[] = [];
    const mon = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), (m) => logs.push(m), (m) => logs.push(m), {
      analytics: { report: async (n: string) => (n === 'alarmForecast' ? null : []) } as any,
      stormPrep: async () => [],
      captureLrFeatures: (async () => null) as any,
      send: async (_cfg: unknown, msg: Push) => { if (opts.fails?.(msg)) throw new Error('the channel is down'); pushes.push({ title: msg.title, body: msg.body, severity: msg.severity }); },
    });
    stops.push(() => mon.stop());
    const passes = () => mon.stats().evalPasses;
    return {
      mon, logs, pushes,
      /** Every push about this alarm. */
      slotPushes: () => pushes.filter((p) => /panel slot reading|own cells again/.test(p.title)),
      morePasses: async (k: number) => { const from = passes(); await until(() => passes() >= from + k, `${k} more passes`, logs); },
    };
  }
  const slotAlerts = (store: Store) => (store.get().alerts ?? []).filter((a) => S.isPanelSlotTempId(a.id));

  beforeEach(() => {
    for (const s of stops.splice(0)) s();
    resetAlertOnsetCacheForTests();
    if (existsSync(process.env.ALERT_ONSET_PATH!)) unlinkSync(process.env.ALERT_ONSET_PATH!);
  });
  after(async () => {
    for (const s of stops.splice(0)) s();
    setGlobalDispatcher(prevDispatcher);
    await agent.close();
    rmSync(ROOT, { recursive: true, force: true });
  });

  return { S, MIN, CORE1, idOf, DAY, NIGHT, SLOT_FILE, stops, until, storeWith, alertRig, slotAlerts };
}
