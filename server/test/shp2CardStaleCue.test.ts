/**
 * v1.217.0 — the panel card's stale cue, run against the pure model it renders from (web/src/cards/shp2CardModel.ts),
 * the pill's verdict clause (web/src/freshness.ts), the server's frame refresh (server/src/wsFrameCache.ts), and the
 * card's wiring.
 *
 * Before: the card read no freshness signal. Apart from the online/offline badge, a panel the EcoFlow cloud listed offline,
 * one whose cloud copy was being replayed, and one whose reading had stopped arriving were drawn like a fresh one: circuit
 * watts in green, the frozen discharge estimate as "Remain" (Home Assistant published both timer sensors as unknown in the same state), the
 * last recorded stretch of each sparkline drawn edge to edge under "(1h)", the slot badge saying the panel "still counts"
 * the battery, and "Off-grid (islanded)" whenever the grid's presence was merely unknown. The verdict itself froze in an
 * outage that changed nothing in the store, because frames were built only on a store change.
 *
 * Fixtures carry placeholder serials and only the fields the code reads. Each panel is passed through the server's own
 * panelForClient, so it carries the verdict the server would send.
 */

import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import {
  shp2CardView, panelFreshView, panelReadingCause, gridLineView, legTileView, pairedTileView, slotView, poolView,
  circuitModalNow, circuitModalStaleLine, selectedCircuit, gridVetoText,
  PANEL_STALE_TAIL, PANEL_FLOW_STALE_TITLE, PANEL_SPARK_STALE_NOTE, PANEL_STATE_STALE_TITLE, PANEL_DIM_CLASS,
  CIRCUIT_MODAL_STALE_LINE, GRID_NOT_KNOWN_TITLE, GRID_LAST_READING_TITLE, GRID_COUNTED_ABSENT_TITLE, PANEL_STALE_CHIP,
  POOL_STORED_LABEL_LAST, type CircuitSelection, type GridLineView,
} from '../../web/src/cards/shp2CardModel.js';
import * as cardModel from '../../web/src/cards/shp2CardModel.js';
import { PANEL_CHARGE_TIMER_STALE_TITLE, PANEL_DISCHARGE_TIMER_STALE_TITLE, DISCHARGE_TIMER_TITLE } from '../../web/src/cards/shp2ChargeText.js';
import {
  SLOT_STALE_BADGE, SLOT_STALE_BADGE_LAST, SLOT_STALE_BANNER_TITLE, SLOT_STALE_BANNER_TITLE_LAST, POOL_NAMEPLATE_TITLE, SLOT_NAMEPLATE_TITLE,
  poolEnergyRows, slotEnergyRows,
} from '../../web/src/cards/shp2PoolText.js';
import { coreSlotFallbacks, slotSparkNote } from '../../web/src/cards/cardText.js';
import { energyFlowModel } from '../../web/src/cards/energyFlowModel.js';
import { panelReadingFresh, emsTileView } from '../../web/src/pages/batteryPanelModel.js';
import {
  LINK_PILL_TITLE, PANEL_READBACK_WINDOW_MS, PANEL_VERDICT_GRACE_MS, linkState, panelNotFreshSinceMs, panelVerdictStale,
} from '../../web/src/freshness.js';
import { panelForClient, SHP2_READBACK_STALE_MS } from '../src/shp2Membership.js';
import { resolveGridBackstop, gridEntityReportsAbsent, liveGridEntityAbsent } from '../src/gridState.js';
import { publishReadiness, withholdUnready } from '../src/publishReadiness.js';
import {
  createFrameCache, frameDue, refreshTick, sendFrames, serveFrames, startFrameRefresh, WS_FRAME_MAX_AGE_MS, WS_FRAME_REFRESH_TICK_MS, type FrameSocket,
} from '../src/wsFrameCache.js';
import { SnapshotStore, refreshAll } from '../src/snapshot.js';
import { ecoflow } from '../src/ecoflow/rest.js';

type Any = any; // fixtures carry only the fields the code reads

const here = dirname(fileURLToPath(import.meta.url));
const src = (rel: string) => readFileSync(resolve(here, '..', '..', rel), 'utf8');

const NOW = Date.UTC(2026, 11, 16, 20, 0);
const S = 1000, MIN = 60_000, H = 3_600_000;
const PANEL = 'PANEXXX00XXX0001';
const PANEL_B = 'PANEXXX00XXX0002';
const CORES = ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0003'];

const circuit = (ch: number, name: string, watts: number | null, setAmp: number, link: number | null = null): Any =>
  ({ ch, name, watts, setAmp, linkCh: link, linkMark: link != null, loadPriority: 1, loadIsEnable: true });

/** The house panel as the store holds it: its slots metered (negative = the Core delivering), its clocks as given. */
function rawPanel(o: { sn?: string; online?: boolean; quotaAgo?: number | null; replayAgo?: number; shownAgo?: number; newAgo?: number; flipAgo?: number; house?: boolean } = {}): Any {
  const q = o.quotaAgo === null ? undefined : NOW - (o.quotaAgo ?? 30 * S);
  return {
    sn: o.sn ?? PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: o.online ?? true,
    ...(o.house === false ? {} : { housePanel: true }),
    lastUpdated: NOW - 5 * S,
    ...(q != null ? { lastQuotaAtMs: q, lastTelemetryAtMs: q } : {}),
    contentStaleSinceMs: o.replayAgo != null ? NOW - o.replayAgo : null,
    ...(o.shownAgo != null ? { shownBodySinceMs: NOW - o.shownAgo } : {}),
    ...(o.newAgo != null ? { contentNewAtMs: NOW - o.newAgo } : {}),
    ...(o.flipAgo != null ? { onlineChangedAtMs: NOW - o.flipAgo } : {}),
    projection: {
      kind: 'shp2', area: 'Home', backupBatPercent: 79, backupFullCapWh: 92_160, backupRemainWh: 72_806.4,
      backupChargeTimeMin: 38, backupDischargeTimeMin: 3099, backupReserveSoc: 10, chargeWattPower: 7200, gridWatt: 0,
      circuits: [circuit(1, 'Kitchen', 383.33, 20), circuit(2, 'Well pump L1', 750, 30, 3), circuit(3, 'Well pump L2', 750, 30, 2), circuit(4, 'Garage', 0.4, 15)],
      pairedCircuits: [
        { primaryCh: 1, secondaryCh: null, name: 'Kitchen', watts: 383.33, breakerAmps: 20, loadPriority: 1, loadIsEnable: true, isSplitPhase: false },
        { primaryCh: 2, secondaryCh: 3, name: 'Well pump', watts: 1500, breakerAmps: 30, loadPriority: 1, loadIsEnable: true, isSplitPhase: true },
        { primaryCh: 4, secondaryCh: null, name: 'Garage', watts: 0.4, breakerAmps: 15, loadPriority: 1, loadIsEnable: true, isSplitPhase: false },
      ],
      sources: CORES.map((sn, i) => ({ slot: i + 1, sn, batteryPercentage: 79, isConnected: true, isAcOpen: true, fullCap: 30_720, ratePower: 7200, emsBatTemp: 29, hwConnect: true, errorCodeNum: 0 })),
      sourceWatts: [-383.33, -365.1, -389.9],
      strategy: {},
    },
  };
}
/** A Core the EcoFlow cloud lists offline: listed, no projection (the 2026-12-15 state). */
const darkCore = (sn: string): Any => ({ sn, deviceName: sn, productName: 'DELTA Pro Ultra', online: false, lastUpdated: NOW - 62 * 24 * H });
const devsOf = (...ds: Any[]) => Object.fromEntries(ds.map((d) => [d.sn, d]));
/** The panel as the dashboard receives it: the server's own verdicts stamped (panelForClient), the Cores dark. */
function clientPanel(raw: Any, nowMs = NOW): Any {
  const devices = devsOf(raw, ...CORES.map(darkCore));
  return panelForClient(raw, devices, nowMs);
}
const withCores = (p: Any) => devsOf(p, ...CORES.map(darkCore));

const F = {
  FRESH: clientPanel(rawPanel()),
  OFFLINE: clientPanel(rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H })),
  OFFLINE_JUST_FLIPPED: clientPanel(rawPanel({ online: false, quotaAgo: 40 * S, flipAgo: 40 * S })),
  OFFLINE_NO_READING: clientPanel(rawPanel({ online: false, quotaAgo: null })),
  OFFLINE_LATCHED: clientPanel(rawPanel({ online: false, quotaAgo: 20 * S, replayAgo: 6 * MIN, flipAgo: 30 * S })),
  OUTSIDE_WINDOW: clientPanel(rawPanel({ quotaAgo: 7 * MIN })),
  ONLINE_NO_READING: clientPanel(rawPanel({ quotaAgo: null })),
  REPLAYED: clientPanel(rawPanel({ quotaAgo: 20 * S, replayAgo: 6 * MIN })),
  // The latch's release window: one new body has arrived (contentNewAtMs = its arrival), the latch is still set.
  REPLAY_RELEASING: clientPanel(rawPanel({ quotaAgo: 20 * S, replayAgo: 6 * MIN, newAgo: 20 * S })),
  // v1.225.0 — the cloud goes back to readings of before the one on the card, which came 50 minutes ago; after four minutes of
  // that the server counts it as a replay as well, since the first older one.
  GONE_BACK: clientPanel(rawPanel({ quotaAgo: 20 * S, shownAgo: 50 * MIN })),
  GONE_BACK_LONG: clientPanel(rawPanel({ quotaAgo: 20 * S, shownAgo: 3 * H, replayAgo: 40 * MIN })),
  // A server that sends no verdict (no readbackFresh): online and not replaying counts as fresh.
  OLDER_SERVER_FRESH: rawPanel(),
  OLDER_SERVER_REPLAY: rawPanel({ quotaAgo: 20 * S, replayAgo: 6 * MIN }),
  OLDER_SERVER_OFFLINE: rawPanel({ online: false, quotaAgo: 2 * H }),
} as const;
const NOT_FRESH = ['OFFLINE', 'OFFLINE_JUST_FLIPPED', 'OFFLINE_NO_READING', 'OFFLINE_LATCHED', 'OUTSIDE_WINDOW', 'ONLINE_NO_READING', 'REPLAYED', 'REPLAY_RELEASING', 'GONE_BACK', 'GONE_BACK_LONG', 'OLDER_SERVER_REPLAY', 'OLDER_SERVER_OFFLINE'] as const;
const FRESH_KEYS = ['FRESH', 'OLDER_SERVER_FRESH'] as const;

/* ══ 1. the verdict, its cause and its age ══════════════════════════════════════════════════ */

test('★★★ the server stamps the verdict the card keys on: fresh only online, inside the 5-minute window, not replayed', () => {
  assert.equal(F.FRESH.readbackFresh, true);
  for (const k of ['OFFLINE', 'OFFLINE_JUST_FLIPPED', 'OFFLINE_NO_READING', 'OFFLINE_LATCHED', 'OUTSIDE_WINDOW', 'ONLINE_NO_READING', 'REPLAYED', 'REPLAY_RELEASING', 'GONE_BACK', 'GONE_BACK_LONG'] as const) {
    assert.equal(F[k].readbackFresh, false, k);
  }
  for (const k of FRESH_KEYS) assert.equal(shp2CardView(F[k], NOW).fresh, true, k);
  for (const k of NOT_FRESH) assert.equal(shp2CardView(F[k], NOW).fresh, false, k);
});

test('★★★ fresh: no chip, no banner, nothing dimmed', () => {
  for (const k of FRESH_KEYS) {
    const v = shp2CardView(F[k], NOW);
    assert.equal(v.cause, 'fresh');
    assert.equal(v.chip, null);
    assert.equal(v.banner, null);
    assert.equal(v.dimClass, '');
  }
});

test('★★★ each cause gives its exact banner, in the server’s order (offline, replay, no new reading)', () => {
  const banner = (k: keyof typeof F) => shp2CardView(F[k], NOW).banner?.text;
  assert.equal(banner('OFFLINE'), 'Panel reading not fresh · last known offline in the EcoFlow cloud · last reading received 2h ago');
  assert.equal(banner('OFFLINE_JUST_FLIPPED'), 'Panel reading not fresh · last known offline in the EcoFlow cloud · last reading received 40s ago');
  assert.equal(banner('OFFLINE_NO_READING'), 'Panel reading not fresh · last known offline in the EcoFlow cloud · no reading received since the add-on started');
  assert.equal(banner('OFFLINE_LATCHED'),
    'Panel reading not fresh · last known offline in the EcoFlow cloud · cloud replay detected, first repeated reading received 6m ago or earlier');
  assert.equal(banner('OUTSIDE_WINDOW'), 'Panel reading not fresh · last known online in the EcoFlow cloud · last reading received 7m ago');
  assert.equal(banner('ONLINE_NO_READING'), 'Panel reading not fresh · last known online in the EcoFlow cloud · no reading received since the add-on started');
  assert.equal(banner('REPLAYED'), 'Panel reading not fresh · cloud replay detected · first repeated reading received 6m ago or earlier');
  assert.equal(banner('OLDER_SERVER_REPLAY'), 'Panel reading not fresh · cloud replay detected · first repeated reading received 6m ago or earlier');
  assert.equal(banner('OLDER_SERVER_OFFLINE'), 'Panel reading not fresh · last known offline in the EcoFlow cloud · last reading received 2h ago');
  assert.equal(panelReadingCause(F.OFFLINE_LATCHED), 'offline', 'listed offline outranks the replay, as nightPlanPanelVerdict orders them');
  assert.equal(panelReadingCause(F.REPLAYED), 'replay');
  assert.equal(panelReadingCause(F.OUTSIDE_WINDOW), 'no-new-reading');
});

test('★★★ a replay is aged from the frozen body’s first sighting, never from the replayed copy’s arrival', () => {
  for (const k of ['REPLAYED', 'REPLAY_RELEASING', 'OFFLINE_LATCHED'] as const) {
    const v = shp2CardView(F[k], NOW);
    assert.match(v.banner!.text, /first repeated reading received 6m ago or earlier$/, k);
    assert.ok(!v.banner!.text.includes('20s ago'), `${k}: the copy arrived 20 s ago; the reading it repeats is 6 min old`);
    assert.ok(!v.banner!.title.includes('20s ago'), k);
  }
});

test('★★★ the cloud goes back to readings it had served before: the card says replay, and counts from the arrival of the one it shows, not from the last answer nor from the start of the replay', () => {
  const says = (d: Any) => shp2CardView(d, NOW).banner!;
  assert.equal(says(F.GONE_BACK).text, 'Panel reading not fresh · cloud replay detected · first repeated reading received 50m ago or earlier');
  assert.equal(says(F.GONE_BACK_LONG).text, 'Panel reading not fresh · cloud replay detected · first repeated reading received 3h ago or earlier');
  for (const d of [F.GONE_BACK, F.GONE_BACK_LONG]) assert.ok(!/20s|40m|5m ago/.test(says(d).text + says(d).title));
  const offline = clientPanel(rawPanel({ online: false, quotaAgo: 20 * S, shownAgo: 50 * MIN }));
  assert.equal(says(offline).text, 'Panel reading not fresh · last known offline in the EcoFlow cloud · cloud replay detected, first repeated reading received 50m ago or earlier');
  assert.equal(shp2CardView(clientPanel(rawPanel({ quotaAgo: 20 * S, shownAgo: 2 * MIN })), NOW).cause, 'fresh', 'control: two minutes old, and the server counts it as fresh');
});

test('★★ the release window (one new body in, the latch still set) keeps the replay wording and claims no content age', () => {
  const v = shp2CardView(F.REPLAY_RELEASING, NOW);
  assert.equal(v.cause, 'replay');
  assert.equal(v.banner!.text, shp2CardView(F.REPLAYED, NOW).banner!.text);
  for (const s of [v.banner!.text, v.banner!.title]) {
    assert.ok(!/reading from|has not changed|still (repeat|replay)/i.test(s), s);
  }
  assert.match(v.banner!.title, /answered with unchanged copies/, 'past tense: true while the latch is releasing');
  assert.match(v.banner!.title, /its other figures are its latest reading on hand, dimmed\.$/);
});

test('★★★ the titles: the cause in words, then exactly what the card blanks and keeps', () => {
  const t = (k: keyof typeof F) => shp2CardView(F[k], NOW).banner!.title;
  assert.equal(t('OFFLINE'),
    'The panel was offline in the last EcoFlow cloud status the add-on received, so the add-on does not count its reading as fresh (last reading received 2h ago). ' + PANEL_STALE_TAIL);
  assert.equal(t('OFFLINE_NO_READING'),
    'The panel was offline in the last EcoFlow cloud status the add-on received, and no reading of it has reached the add-on since the add-on started. ' + PANEL_STALE_TAIL);
  assert.equal(t('ONLINE_NO_READING'),
    'The panel was online in the last EcoFlow cloud status the add-on received, but no reading of it has reached the add-on since the add-on started. ' + PANEL_STALE_TAIL);
  assert.equal(t('REPLAYED'),
    "The EcoFlow cloud answered with unchanged copies of this panel's reading (a cloud replay; first repeated reading received 6m ago or earlier), so the add-on does not count the panel's reading as fresh. " + PANEL_STALE_TAIL);
  assert.equal(t('OUTSIDE_WINDOW'),
    'The panel was online in the last EcoFlow cloud status the add-on received, but no new reading of it has reached the add-on for more than 5 minutes (last reading received 7m ago), so the add-on does not count its reading as fresh. ' + PANEL_STALE_TAIL);
  assert.equal(t('OFFLINE_LATCHED'),
    'The panel was offline in the last EcoFlow cloud status the add-on received, so the add-on does not count its reading as fresh. A cloud replay was also detected (first repeated reading received 6m ago or earlier). ' + PANEL_STALE_TAIL);
  assert.equal(PANEL_STALE_TAIL,
    "This panel's measured power readings (circuits and slots) and its time estimates read —, and its last-hour charts are not drawn; its other figures are its latest reading on hand, dimmed.");
  for (const k of NOT_FRESH) {
    const v = shp2CardView(F[k], NOW);
    assert.equal(v.chip?.text, PANEL_STALE_CHIP);
    assert.equal(v.chip?.title, v.banner?.title, `${k}: the chip and the banner say the same`);
    // On screen, not only in the tooltip: a wall tablet has no hover.
    assert.equal(v.banner?.detail, PANEL_STALE_TAIL, `${k}: the banner's second line says what is blanked and kept`);
  }
});

test('★★ just past the window, on a clock one tick behind the frame: the age never reads under the 5-minute window', () => {
  // The server built this frame 302 s after the last quota (not fresh); App's 5 s tick is still 4 s behind it.
  const d = clientPanel(rawPanel({ quotaAgo: 5 * MIN + 2 * S }));
  assert.equal(d.readbackFresh, false);
  const v = panelFreshView(d, NOW - 4 * S);
  assert.equal(v.banner!.text, 'Panel reading not fresh · last known online in the EcoFlow cloud · last reading received 5m ago', 'not "4m ago"');
  assert.match(v.banner!.title, /for more than 5 minutes \(last reading received 5m ago\)/);
  assert.match(panelFreshView(d, NOW + 2 * MIN).banner!.text, /last reading received 7m ago$/, 'and it still ages past the window');
  // The other causes are not the window: a panel listed offline 40 s after its last quota reads 40 s.
  assert.match(panelFreshView(F.OFFLINE_JUST_FLIPPED, NOW).banner!.text, /last reading received 40s ago$/);
});

test('the banner ages on the clock it is given (the 5 s tick), and drops the age with no clock', () => {
  assert.match(panelFreshView(F.OUTSIDE_WINDOW, NOW + 3 * MIN).banner!.text, /last reading received 10m ago$/);
  const noClock = panelFreshView(F.OUTSIDE_WINDOW, Number.NaN);
  assert.equal(noClock.banner!.text, 'Panel reading not fresh · last known online in the EcoFlow cloud');
  assert.ok(!noClock.banner!.title.includes('NaN') && !noClock.banner!.title.includes('never'));
  const replay = panelFreshView(F.REPLAYED, Number.NaN).banner!;
  assert.equal(replay.text, 'Panel reading not fresh · cloud replay detected');
  assert.match(replay.title, /this panel's reading \(a cloud replay\), so the add-on/);
  assert.match(panelFreshView(F.OFFLINE_LATCHED, Number.NaN).banner!.title, /A cloud replay was also detected\. This panel's/);
});

/* The real store, polled by the real refreshAll over a scripted EcoFlow cloud. `list` null: the device list cannot be
 * fetched (an internet or cloud outage; refreshAll throws before setDeviceList). `quota` null: the panel's quota fetch fails. */
interface Cloud { list: Any[] | null; quota: Any | null }
const listed = (online = true): Any => ({ sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: online ? 1 : 0 });
const body = (kitchenW: number, gridSta = 1): Any => ({
  'loadInfo.hall1Watt': [kitchenW, 134, 104, 302, 341, 70, 287, 70, 512, 88, 240, 60], 'wattInfo.gridWatt': 0, 'pd303_mc.masterIncreInfo.gridSta': gridSta,
});
class Rig {
  t = NOW;
  store = new SnapshotStore();
  constructor() { this.store.setClock(() => this.t); }
  /** `n` poll cycles, 60 s apart. */
  async poll(cloud: Cloud, n = 1): Promise<void> {
    const api = ecoflow as Any;
    const real = { listDevices: api.listDevices, getQuotaAll: api.getQuotaAll };
    api.listDevices = async () => { if (!cloud.list) throw new Error('getaddrinfo ENOTFOUND'); return cloud.list; };
    api.getQuotaAll = async () => { if (!cloud.quota) throw new Error('HTTP 502 Bad Gateway'); return cloud.quota; };
    try {
      for (let i = 0; i < n; i++) {
        this.t += MIN;
        await refreshAll(this.store).catch((e: Error) => { if (cloud.list) throw e; });
      }
    } finally { Object.assign(api, real); }
  }
  /** The add-on restarts: a new store, the replay witness on disk. */
  restart(): void { this.store = new SnapshotStore(); this.store.setClock(() => this.t); }
  get panel(): Any { return this.store.get().devices[PANEL]; }
  get client(): Any { return panelForClient(this.panel, this.store.get().devices, this.t); }
  get view() { return shp2CardView(this.client, this.t); }
}
async function onRig(run: (rig: Rig) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'ef-card-stale-'));
  const prev = process.env.SHADOW_WITNESS_PATH;
  process.env.SHADOW_WITNESS_PATH = join(dir, 'shadow-witness.json');
  try { await run(new Rig()); } finally {
    if (prev == null) delete process.env.SHADOW_WITNESS_PATH; else process.env.SHADOW_WITNESS_PATH = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('★★★ on the real store, the device list unreachable or without the panel: the words are the last status received, no claim about what the cloud lists', async () => {
  const noPresentClaim = (rig: Rig) => {
    for (const s of [rig.view.banner!.text, rig.view.banner!.title]) assert.ok(!/cloud lists|\blisted\b|is (on|off)line/.test(s), s);
  };
  await onRig(async (rig) => {
    await rig.poll({ list: [listed()], quota: body(100) });
    assert.equal(rig.view.fresh, true);
    await rig.poll({ list: null, quota: null }, 40); // the home internet is down: nothing reaches setDeviceList
    assert.equal(rig.panel.online, true, 'the flag is frozen, not refreshed');
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · last known online in the EcoFlow cloud · last reading received 40m ago');
    assert.match(rig.view.banner!.title, /^The panel was online in the last EcoFlow cloud status the add-on received, but no new reading/);
    noPresentClaim(rig);
  });
  await onRig(async (rig) => {
    await rig.poll({ list: [listed()], quota: body(100) });
    await rig.poll({ list: [], quota: null }, 8); // eight lists in a row leave the panel out
    assert.equal(rig.panel.online, true, 'an absent panel keeps its last flag');
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · last known online in the EcoFlow cloud · last reading received 8m ago');
    noPresentClaim(rig);
  });
  await onRig(async (rig) => {
    await rig.poll({ list: [listed()], quota: body(100) });
    await rig.poll({ list: [listed(false)], quota: null });
    await rig.poll({ list: null, quota: null }, 39);
    assert.equal(rig.panel.online, false);
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · last known offline in the EcoFlow cloud · last reading received 40m ago');
    noPresentClaim(rig);
  });
});

test('★★★ on the real store, the replay’s age holds across a restart and across a second body that froze in turn', async () => {
  await onRig(async (rig) => {
    await rig.poll({ list: [listed()], quota: body(100) });
    const firstReceived = rig.t;
    await rig.poll({ list: [listed()], quota: body(100) }, 14);
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · cloud replay detected · first repeated reading received 14m ago or earlier');
    rig.restart();
    await rig.poll({ list: [listed()], quota: body(100) }, 6); // the cloud keeps replaying; the latch sets again
    assert.ok(rig.t - firstReceived >= 20 * MIN);
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · cloud replay detected · first repeated reading received 5m ago or earlier',
      'a restart re-stamps the first sighting: "5m ago" alone would be false of a body received 20 min ago');
    assert.match(rig.view.banner!.title, /first repeated reading received 5m ago or earlier\)/);
  });
  await onRig(async (rig) => {
    await rig.poll({ list: [listed()], quota: body(100) });
    await rig.poll({ list: [listed()], quota: body(100) }, 7);
    await rig.poll({ list: [listed()], quota: body(200) }, 7); // one new body, then replayed: the latch never released
    assert.equal(rig.panel.contentStaleSinceMs, rig.t - 14 * MIN, 'the onset is the first frozen body’s; the one repeated now came 6 min ago');
    assert.equal(rig.view.banner!.text, 'Panel reading not fresh · cloud replay detected · first repeated reading received 14m ago or earlier');
  });
});

/* ══ 2. one verdict across every surface ═══════════════════════════════════════════════════ */

test('★★★ parity: the panel card, the Core cards, the Battery tab and the Energy flow card agree on the same panel', () => {
  for (const k of Object.keys(F) as Array<keyof typeof F>) {
    const d = F[k];
    const devices = withCores(d);
    const card = shp2CardView(d, NOW).fresh;
    assert.equal(card, panelReadingFresh(d), k);
    assert.equal(coreSlotFallbacks(devices).get(CORES[0])?.panelFresh, card, `${k}: the Core card's slot fallback`);
    assert.equal(!emsTileView(panelReadingFresh(d), true).dim, card, `${k}: the Battery tab's EMS tile`);
    assert.equal(energyFlowModel(devices).panelState === 'frozen', !card, `${k}: the Energy flow card`);
    // And on the figures, not only the flag: the Core card's slot row and sparklines are held back exactly when the
    // panel card blanks its own slot power and sparklines.
    const slot = shp2CardView(d, NOW).sources![0];
    assert.equal(slot.watts === '—', !card, k);
    assert.equal(slotSparkNote(false, coreSlotFallbacks(devices).get(CORES[0])) != null, slot.detail!.soc.note != null, k);
  }
});

test('★★ two panels: the verdict is per panel; the Energy flow card freezes on any panel not fresh', () => {
  const house = F.FRESH;
  const second = clientPanel(rawPanel({ sn: PANEL_B, house: false, online: false, quotaAgo: 2 * H, flipAgo: 2 * H }));
  second.projection = { ...second.projection, sources: [] };
  const devices = devsOf(house, second, ...CORES.map(darkCore));
  assert.equal(shp2CardView(house, NOW).fresh, true, 'the house card is fresh');
  assert.equal(shp2CardView(second, NOW).fresh, false, 'the second card is not');
  assert.equal(shp2CardView(second, NOW).banner!.text, 'Panel reading not fresh · last known offline in the EcoFlow cloud · last reading received 2h ago');
  assert.equal(energyFlowModel(devices).panelState, 'frozen', 'a sum half live and half frozen is neither (energyFlowModel.ts)');
  assert.equal(coreSlotFallbacks(devices).get(CORES[0])?.panelFresh, true, 'the Cores listed by the fresh house panel keep its verdict');
});

/* ══ 3. what the card shows while not fresh ════════════════════════════════════════════════ */

test('★★★ circuit tiles: "—", no green, an empty bar and a note, on every not-fresh fixture; exactly as before while fresh', () => {
  for (const k of NOT_FRESH) {
    const b = shp2CardView(F[k], NOW).body!;
    for (const t of [...b.legs, ...b.paired]) {
      assert.equal(t.watts, '—', `${k} ${t.name}`);
      assert.equal(t.wattsTitle, PANEL_FLOW_STALE_TITLE);
      assert.equal(t.active, false, `${k} ${t.name}: a frozen draw is not drawn as active`);
      assert.equal(t.pct, 0);
    }
    for (const t of b.paired) {
      assert.equal(t.lastHour?.spark, null);
      assert.deepEqual(t.lastHour?.note, PANEL_SPARK_STALE_NOTE);
    }
  }
  const b = shp2CardView(F.FRESH, NOW).body!;
  assert.deepEqual(b.legs.map((t) => [t.watts, t.active, Math.round(t.pct), t.amps, t.chLabel]), [
    ['383 W', true, 16, '20A', 'ch1'], ['750 W', true, 21, '30A', 'ch2↔3'], ['750 W', true, 21, '30A', 'ch3↔2'], ['0 W', false, 0, '15A', 'ch4'],
  ]);
  assert.deepEqual(b.paired.map((t) => [t.watts, t.active, Math.round(t.pct), t.amps, t.chLabel, t.lastHour?.spark?.metric, t.lastHour?.hue]), [
    ['383 W', true, 16, '20A', 'ch1', 'ch1_w', 'soc'],
    ['1.50 kW', true, 21, '30A · 240V', 'ch2+3', 'pair2_w', 'soc'],
    ['0 W', false, 0, '15A', 'ch4', 'ch4_w', 'grid'],
  ]);
  for (const t of [...b.legs, ...b.paired]) assert.equal(t.wattsTitle, undefined);
  const p = F.FRESH.projection;
  for (const [i, t] of b.paired.entries()) {
    assert.equal(t.pair, p.pairedCircuits[i], 'a paired tile opens its pair');
    assert.equal(t.circuit, p.circuits.find((c: Any) => c.ch === p.pairedCircuits[i].primaryCh), 'and its primary leg');
  }
  for (const [i, t] of b.legs.entries()) {
    assert.equal(t.circuit, p.circuits[i], 'a leg tile opens its own leg');
    assert.equal(t.pair, undefined);
  }
});

test('★★★ the pool: the state figures stay (dimmed, titled), both timers read "—", the sparklines give way to the note', () => {
  for (const k of NOT_FRESH) {
    const v = shp2CardView(F[k], NOW);
    const pool = v.body!.pool;
    assert.equal(v.dimClass, PANEL_DIM_CLASS);
    assert.equal(pool.pct, '79%', `${k}: the backup % is kept`);
    assert.equal(pool.pctTitle, PANEL_STATE_STALE_TITLE);
    assert.equal(pool.reserve, '10%');
    assert.equal(pool.reserveTitle, PANEL_STATE_STALE_TITLE);
    assert.deepEqual(pool.energyRows, [
      { label: 'Nameplate capacity (full)', value: '92.16 kWh', title: `${PANEL_STATE_STALE_TITLE} ${POOL_NAMEPLATE_TITLE}` },
      { label: POOL_STORED_LABEL_LAST, value: '72.81 kWh', title: `${PANEL_STATE_STALE_TITLE} ${POOL_NAMEPLATE_TITLE}` },
    ], 'the stored kWh are kept, titled, and the stored row says no "now"');
    assert.deepEqual([pool.barPct, pool.barClass], [79, 'bg-ok'], `${k}: the kept backup % keeps its bar`);
    assert.equal(pool.chargeLimit.value, '7.20 kW', 'a configured limit, not a measured figure: kept');
    assert.equal(pool.discharge.value, '—', `${k}: the frozen estimate is not "Remain"`);
    assert.equal(pool.discharge.valueTitle, PANEL_DISCHARGE_TIMER_STALE_TITLE);
    assert.equal(pool.discharge.rowTitle, DISCHARGE_TIMER_TITLE);
    assert.equal(pool.charge.value, '—');
    assert.equal(pool.charge.valueTitle, PANEL_CHARGE_TIMER_STALE_TITLE);
    assert.deepEqual(pool.pctSpark, { spark: null, note: PANEL_SPARK_STALE_NOTE });
    assert.deepEqual(pool.loadSpark, { spark: null, note: PANEL_SPARK_STALE_NOTE });
  }
  const fresh = shp2CardView(F.FRESH, NOW).body!.pool;
  assert.equal(fresh.pctTitle, undefined);
  assert.equal(fresh.reserveTitle, undefined);
  assert.deepEqual(fresh.energyRows, poolEnergyRows(92_160, 72_806.4), 'fresh: the v1.216.7 rows, byte-identical');
  assert.equal(fresh.energyRows[1].label, 'Stored now (nameplate)');
  assert.deepEqual([fresh.barPct, fresh.barClass], [79, 'bg-ok']);
  const low = poolView(F.FRESH, { ...F.FRESH.projection, backupBatPercent: 30 }, true);
  assert.deepEqual([low.barPct, low.barClass], [30, 'bg-warn'], 'the bar is the backup %, coloured by it');
  const none = poolView(F.FRESH, { ...F.FRESH.projection, backupBatPercent: null }, true);
  assert.deepEqual([none.pct, none.barPct, none.barClass], ['—', 0, 'bg-muted']);
  assert.equal(fresh.discharge.value, '2d 3h', 'the Cores dark and the pool draining: the discharge timer applies (backupTimerGate)');
  assert.equal(fresh.charge.value, '—');
  assert.equal(fresh.discharge.valueTitle, undefined);
  assert.deepEqual(fresh.pctSpark, { spark: { sn: PANEL, metric: 'backup_pct', percent: true }, note: null });
  assert.deepEqual(fresh.loadSpark, { spark: { sn: PANEL, metric: 'panel_load' }, note: null });
  assert.equal(PANEL_CHARGE_TIMER_STALE_TITLE, "The panel's own reading is not fresh, so its last charge-time estimate is not shown as the time to full now.");
  assert.equal(PANEL_DISCHARGE_TIMER_STALE_TITLE, "The panel's own reading is not fresh, so its last discharge-time estimate is not shown as the time left now.");
});

test('★★★ the slots: SoC and temperature kept (titled), power "—", the badge on the panel’s last reading, the Core cards’ note', () => {
  const dark = (k: keyof typeof F) => shp2CardView(F[k], NOW).sources!;
  for (const k of NOT_FRESH.filter((x) => !x.startsWith('OLDER'))) {
    for (const s of dark(k)) {
      assert.equal(s.soc, '79%');
      assert.equal(s.socTitle, PANEL_STATE_STALE_TITLE);
      assert.equal(s.temp, '84°F');
      assert.equal(s.tempTitle, PANEL_STATE_STALE_TITLE);
      assert.equal(s.watts, '—', `${k} slot ${s.slot}`);
      assert.equal(s.wattsTitle, PANEL_FLOW_STALE_TITLE);
      assert.deepEqual(s.staleBadge, { text: SLOT_STALE_BADGE_LAST, title: SLOT_STALE_BANNER_TITLE_LAST }, 'the Cores are dark: dpuStale');
      const note = slotSparkNote(false, { panelFresh: false });
      assert.deepEqual(s.detail!.soc, { spark: null, note });
      assert.deepEqual(s.detail!.watts, { spark: null, note });
      assert.deepEqual(s.detail!.energyRows, slotEnergyRows(30_720, 79).map((r) => ({ ...r, title: `${PANEL_STATE_STALE_TITLE} ${SLOT_NAMEPLATE_TITLE}` })),
        'the nameplate rows are kept, titled');
      assert.deepEqual(s.detail!.energyRows.map((r) => r.value), ['24.27 kWh', '30.72 kWh']);
      assert.equal(s.detail!.ratedPower, '7.20 kW');
      assert.deepEqual([s.socBarPct, s.socBarClass], [79, 'bg-ok'], 'the kept state of charge keeps its bar');
    }
  }
  const fresh = shp2CardView(F.FRESH, NOW).sources!;
  assert.deepEqual(fresh.map((s) => s.watts), ['383 W', '365 W', '390 W'], 'sign-flipped: positive = the Core delivering');
  assert.deepEqual(fresh[0].staleBadge, { text: SLOT_STALE_BADGE, title: SLOT_STALE_BANNER_TITLE });
  assert.equal(SLOT_STALE_BADGE, '⚠ DPU telemetry stale · battery still counted', 'the fresh text is byte-identical');
  assert.deepEqual(fresh[0].detail!.watts, { spark: { sn: PANEL, metric: 'src1_w', negate: true }, note: null });
  assert.deepEqual(fresh[0].detail!.soc, { spark: { sn: PANEL, metric: 'src1_pct', percent: true }, note: null });
  assert.equal(fresh[0].socTitle, undefined);
  for (const s of fresh) {
    assert.deepEqual([s.socTitle, s.wattsTitle, s.tempTitle], [undefined, undefined, undefined], `fresh slot ${s.slot}: no not-fresh tooltip`);
    assert.deepEqual(s.detail!.energyRows, slotEnergyRows(30_720, 79), 'fresh: the v1.216.7 rows, byte-identical');
    assert.deepEqual(s.status, { text: 'active', tone: 'ok' }, 'connected and AC open');
    assert.deepEqual([s.soc, s.temp, s.socBarPct, s.socBarClass], ['79%', '84°F', 79, 'bg-ok']);
  }
  assert.ok(SLOT_STALE_BADGE_LAST.includes("the panel's last reading") && !/still/.test(SLOT_STALE_BADGE_LAST));
  assert.ok(!/still/.test(SLOT_STALE_BANNER_TITLE_LAST), '"still counts" is a present-tense claim a not-fresh reading cannot support');
  assert.match(SLOT_STALE_BANNER_TITLE_LAST, /^In its last reading on hand the panel counted this slot's battery in the backup pool; the panel's own reading is not fresh\. /);
});

test('a spare connector (no serial) has no detail block, fresh or not; a slot with no badge has none', () => {
  const s: Any = { slot: 4, sn: null, batteryPercentage: null, isConnected: false, isAcOpen: false, fullCap: null, ratePower: null, emsBatTemp: null, hwConnect: false, errorCodeNum: null };
  for (const fresh of [true, false]) {
    const v = slotView(s, null, PANEL, fresh);
    assert.equal(v.detail, null);
    assert.equal(v.staleBadge, null);
    assert.deepEqual(v.status, { text: 'disconnected', tone: 'muted' });
    assert.equal(v.soc, '—');
  }
});

test('★★ a slot’s status badge and bar: active (AC open), connected (not open), its state of charge coloured', () => {
  const base = F.FRESH.projection.sources[0];
  for (const fresh of [true, false]) {
    assert.deepEqual(slotView(base, -100, PANEL, fresh).status, { text: 'active', tone: 'ok' });
    assert.deepEqual(slotView({ ...base, isAcOpen: false }, -100, PANEL, fresh).status, { text: 'connected', tone: 'warn' });
    assert.deepEqual(slotView({ ...base, isConnected: false }, null, PANEL, fresh).status, { text: 'disconnected', tone: 'muted' });
    const low = slotView({ ...base, batteryPercentage: 20 }, -100, PANEL, fresh);
    assert.deepEqual([low.soc, low.socBarPct, low.socBarClass], ['20%', 20, 'bg-bad']);
    const up = slotView(base, -100, PANEL, fresh).detail!;
    assert.deepEqual([up.hwLink, up.errors], ['connected', 0]);
    const down = slotView({ ...base, hwConnect: false, errorCodeNum: 3 }, -100, PANEL, fresh).detail!;
    assert.deepEqual([down.hwLink, down.errors], ['no link', 3]);
  }
});

test('★★ the online badge is the EcoFlow cloud listing alone; the stale chip carries the verdict', () => {
  for (const k of Object.keys(F) as Array<keyof typeof F>) {
    const d = F[k];
    assert.deepEqual(shp2CardView(d, NOW).online, d.online === true ? { text: 'online', tone: 'ok' } : { text: 'offline', tone: 'bad' }, k);
  }
  assert.deepEqual(shp2CardView(F.FRESH, NOW).online, { text: 'online', tone: 'ok' });
  assert.deepEqual(shp2CardView(F.OFFLINE, NOW).online, { text: 'offline', tone: 'bad' });
  const online = shp2CardView(F.OUTSIDE_WINDOW, NOW);
  assert.deepEqual([online.online.text, online.chip?.text], ['online', PANEL_STALE_CHIP], 'listed online, its reading not fresh');
  const card = src('web/src/cards/Shp2Card.tsx');
  assert.ok(card.includes("<span className={`badge ${v.online.tone === 'ok' ? 'badge-ok' : 'badge-bad'}`}>{v.online.text}</span>"));
});

test('★★ the banner says exactly what is blanked: every power figure still on a not-fresh card is not this panel’s measured reading', () => {
  // A Core reporting and importing on its own ac_in while this panel is not fresh: the grid line still shows the grid
  // charging the Cores (the server's import comes from the Core's own meter), and the tail does not claim it blanked.
  const d = { ...F.OFFLINE, grid: { present: true, backstopping: true, importLive: true, declared: false, importWatts: 1200, homeGridWatts: 0, reason: 'live grid import 1200 W (DPU ac-in)', presenceUnknown: false, panelFresh: false, shp2GridConnected: null, entityAbsent: false }, off_grid: false };
  const v = shp2CardView(d, NOW);
  assert.equal(v.grid?.label, 'Grid 1.2 kW → home');
  assert.equal(v.grid?.detail, 'charging the cores (ac-in)');
  const b = v.body!;
  const shown: string[] = [
    ...b.legs.map((t) => t.watts), ...b.paired.map((t) => t.watts), ...v.sources!.map((s) => s.watts),
    b.pool.discharge.value, b.pool.charge.value,
  ];
  assert.ok(shown.every((x) => x === '—'), `this panel's measured power and its time estimates: ${shown.join(', ')}`);
  // What still carries a W figure: a configured limit and a rating, not measured power.
  const stillW = [b.pool.chargeLimit.value, b.pool.chargeLimit.envelope, ...v.sources!.map((s) => s.detail!.ratedPower)];
  assert.ok(stillW.every((x) => x == null || /W$/.test(x)));
  assert.match(b.pool.chargeLimit.title, /not live charge power/);
  assert.match(v.banner!.title, /This panel's measured power readings \(circuits and slots\) and its time estimates read —/);
});

/* ══ 4. the timers agree with Home Assistant ═══════════════════════════════════════════════ */

test('★★★ the 2026-10-16 dark-Core drain on a not-fresh panel: the gate reads discharge, the card and Home Assistant read unknown', () => {
  for (const k of ['OFFLINE', 'OUTSIDE_WINDOW', 'REPLAYED'] as const) {
    const d = F[k];
    assert.deepEqual(d.backupTimers, { charge: false, discharge: true }, `${k}: every dark slot bounds the pool at +Infinity`);
    const pool = poolView(d, d.projection, panelReadingFresh(d));
    assert.equal(pool.discharge.value, '—');
    assert.equal(pool.charge.value, '—');
    const raw = { ...d };
    delete raw.readbackFresh;
    const r = publishReadiness({
      devices: withCores(raw), alerts: [], speakerLastProbeAt: null, forecast: null, runway: null, clipping: null,
      curtailment: null, carbon: null, tariff: null, degradation: null, nowMs: NOW,
    });
    assert.equal(r.panelLive, false, k);
    const ha = withholdUnready({ backup_discharge_minutes: 3099, backup_charge_minutes: 38 }, r);
    assert.deepEqual(ha, { backup_discharge_minutes: null, backup_charge_minutes: null }, `${k}: Home Assistant reads both unknown`);
  }
  const fresh = poolView(F.FRESH, F.FRESH.projection, true);
  assert.equal(fresh.discharge.value, '2d 3h', 'the fresh path is unchanged');
});

test('★★★ both timers on the card’s own verdict, whatever the server’s gate says', () => {
  const both = { ...F.OUTSIDE_WINDOW, backupTimers: { charge: true, discharge: true } };
  const stale = poolView(both, both.projection, false);
  assert.deepEqual([stale.discharge.value, stale.charge.value], ['—', '—']);
  assert.deepEqual([stale.discharge.valueTitle, stale.charge.valueTitle], [PANEL_DISCHARGE_TIMER_STALE_TITLE, PANEL_CHARGE_TIMER_STALE_TITLE]);
  const fresh = poolView(both, both.projection, true);
  assert.deepEqual([fresh.discharge.value, fresh.charge.value], ['2d 3h', '38 min']);
  assert.deepEqual([fresh.discharge.valueTitle, fresh.charge.valueTitle], [undefined, undefined]);
  assert.equal(fresh.charge.label, 'Charge time');
});

/* ══ 5. the verdict ages without a store change ════════════════════════════════════════════ */

test('★★★ a frame built at T with the panel fresh, read at T + 6 min with no store change: rebuilt, not fresh, timers "—"', () => {
  let t = NOW;
  let builds = 0;
  const raw = rawPanel({ quotaAgo: 30 * S });
  const cache = createFrameCache(() => {
    builds++;
    return JSON.stringify({ devices: { [PANEL]: panelForClient(raw, withCores(raw), t) } });
  }, () => 7, () => t);
  const first = JSON.parse(cache.body()).devices[PANEL];
  assert.equal(first.readbackFresh, true);
  assert.equal(shp2CardView(first, t).body!.pool.discharge.value, '2d 3h');
  t += WS_FRAME_MAX_AGE_MS - 1;
  assert.equal(cache.due(), false);
  cache.body();
  assert.equal(builds, 1, 'inside one frame interval the cached body is shared');
  t = NOW + 6 * MIN; // no quota, no store change (frameSeq still 7)
  assert.equal(cache.due(), true);
  const later = JSON.parse(cache.body()).devices[PANEL];
  assert.equal(builds, 2);
  assert.equal(later.readbackFresh, false, 'the verdict aged on the server clock');
  const v = shp2CardView(later, t);
  assert.equal(v.fresh, false);
  assert.equal(v.body!.pool.discharge.value, '—');
  assert.equal(v.banner!.text, 'Panel reading not fresh · last known online in the EcoFlow cloud · last reading received 6m ago');
});

test('★★ the frame cache: rebuilt on a store change and at one frame interval, never otherwise', () => {
  let t = NOW, seq = 1, builds = 0;
  const cache = createFrameCache(() => String(++builds), () => seq, () => t);
  assert.equal(cache.due(), true, 'never built: due');
  assert.equal(cache.body(), '1');
  assert.equal(cache.body(), '1');
  seq = 2;
  assert.equal(cache.body(), '2', 'a store change rebuilds');
  t += 29_999;
  assert.equal(cache.body(), '2');
  t += 1;
  assert.equal(cache.body(), '3', 'one frame interval rebuilds');
  assert.equal(WS_FRAME_MAX_AGE_MS, 30_000);
  assert.equal(frameDue(0, NOW), true);
  assert.equal(frameDue(NOW, NOW + 29_999), false);
  assert.equal(frameDue(NOW, NOW + 30_000), true);
});

test('★★★ the refresh resends a due frame to every socket and never emits a store change', async () => {
  const store = new EventEmitter();
  let changes = 0;
  store.on('change', () => changes++);
  let t = NOW, sent = 0;
  const cache = createFrameCache(() => 'body', () => 1, () => t);
  cache.body();
  const stop = startFrameRefresh(cache, () => { sent++; }, () => assert.fail('nothing to log'), 5);
  try {
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent, 0, 'not due: nothing sent');
    t += WS_FRAME_MAX_AGE_MS;
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(sent, 1, 'due: sent once, and not due again');
    assert.equal(changes, 0, 'no store change');
  } finally {
    stop();
  }
  assert.equal(WS_FRAME_REFRESH_TICK_MS, 5_000);
});

test('★★★ a client that connects as a frame falls due does not take the other clients’ refresh', () => {
  let t = NOW, builds = 0;
  const cache = createFrameCache(() => `built ${++builds} at ${t}`, () => 1, () => t);
  const a: string[] = [cache.body()]; // display A connects
  const tick = () => refreshTick(cache, () => a.push(cache.body()));
  t += WS_FRAME_MAX_AGE_MS + S;
  const b = cache.body(); // B connects before the tick: the body is due, so its connect rebuilds it, and only B is sent it
  assert.equal(builds, 2);
  t += 2 * S;
  tick();
  assert.equal(a.length, 2, 'A is sent a frame at the next tick');
  assert.equal(a[1], `built 3 at ${t}`, 'rebuilt for that send: the verdicts are as of now, not of B’s connect');
  assert.notEqual(a[1], b);
  tick();
  assert.equal(a.length, 2, 'and not again before it is due');
});

test('★★★ an hour of an outage with other clients reconnecting on any period: display A never goes 35 s without a frame', () => {
  for (const every of [600, 1000, 15_000, 29_000, 31_000]) {
    let t = NOW, lastA = NOW, maxGap = 0;
    const cache = createFrameCache(() => String(t), () => 1, () => t);
    cache.body(); // A connects
    for (let ms = 50; ms <= H; ms += 50) {
      t = NOW + ms;
      if (ms % every === 0) cache.body(); // another client connects
      if (ms % WS_FRAME_REFRESH_TICK_MS === 0) {
        refreshTick(cache, () => {
          assert.equal(cache.body(), String(t), 'rebuilt for the send');
          maxGap = Math.max(maxGap, t - lastA);
          lastA = t;
        });
      }
    }
    assert.ok(maxGap > 0 && maxGap <= WS_FRAME_MAX_AGE_MS + WS_FRAME_REFRESH_TICK_MS && t - lastA <= WS_FRAME_MAX_AGE_MS + WS_FRAME_REFRESH_TICK_MS,
      `reconnecting every ${every} ms: A went ${maxGap} ms without a frame`);
  }
});

test('★★ a store change reaches every open socket, so it restarts the refresh interval', () => {
  let t = NOW, seq = 1;
  const cache = createFrameCache(() => 'body', () => seq, () => t);
  cache.body();
  t += 20 * S;
  seq = 2;
  cache.body(); // the change's own fan-out asks for the body
  t += 20 * S;
  assert.equal(cache.due(), false, '20 s since the change, 40 s since the first frame');
  t += 10 * S;
  assert.equal(cache.due(), true);
});

test('★★★ a refresh that throws is logged and the timer runs on: the next due frame is sent (an exception out of a timer ends the process)', () => {
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: NOW });
  try {
    const cache = createFrameCache(() => String(Date.now()), () => 1);
    cache.body();
    const sent: number[] = [], logged: string[] = [];
    let fail: string | null = null;
    const stop = startFrameRefresh(cache, () => { if (fail) throw new Error(fail); sent.push(Date.now() - NOW); }, (m) => logged.push(m));
    const run = (ms: number) => { for (let i = 0; i < ms; i += WS_FRAME_REFRESH_TICK_MS) mock.timers.tick(WS_FRAME_REFRESH_TICK_MS); };
    const line = (why: string) => `dashboard frame refresh failed (${why}): not every open dashboard was sent the frame that was due`;
    fail = 'database or disk is full';
    run(30 * S);
    assert.deepEqual([sent, logged], [[], [line('database or disk is full')]]);
    fail = null;
    run(25 * S);
    assert.deepEqual(sent, [], 'the failed attempt counts: no retry on every tick');
    run(5 * S);
    assert.deepEqual(sent, [60 * S], 'the next one, a frame interval later');
    fail = 'database or disk is full';
    run(90 * S);
    assert.equal(logged.length, 2, 'a new failure after a good refresh has its line, its repeats none');
    fail = 'disk I/O error';
    run(30 * S);
    assert.deepEqual(logged.slice(2), [line('disk I/O error')]);
    stop();
  } finally {
    mock.timers.reset();
  }
});

/** A dashboard's socket: what it was sent, and its close listener. */
class FakeSocket implements FrameSocket {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  private closed: Array<() => void> = [];
  send(data: string): void { this.sent.push(data); }
  on(_event: 'close', listener: () => void): void { this.closed.push(listener); }
  close(): void { this.readyState = 3; for (const l of this.closed) l(); }
}

test('★★★ two dashboards through connect, change, refresh and close: each is sent every frame while open, and nothing once closed', () => {
  const store = new EventEmitter(), sockets = new Set<FrameSocket>(), a = new FakeSocket(), b = new FakeSocket();
  let n = 0;
  const frame = () => `frame ${++n}`;
  serveFrames(a, sockets, store, frame);
  assert.deepEqual(a.sent, ['frame 1'], 'the connect sends one');
  serveFrames(b, sockets, store, frame);
  assert.deepEqual([a.sent, b.sent], [['frame 1'], ['frame 2']], 'to the one connecting alone');
  store.emit('change');
  assert.deepEqual([a.sent.length, b.sent.length], [2, 2], 'a change reaches both');
  sendFrames(sockets, frame);
  assert.deepEqual([a.sent.length, b.sent.length], [3, 3], 'and so does the refresh');
  a.readyState = 2; // closing: ws has not emitted 'close' yet
  store.emit('change');
  sendFrames(sockets, frame);
  assert.deepEqual([a.sent.length, b.sent.length], [3, 5], 'nothing to a socket that is not open');
  a.close();
  assert.deepEqual([store.listenerCount('change'), [...sockets]], [1, [b]], 'a closed socket leaves no listener and no place behind');
  b.close();
  assert.deepEqual([store.listenerCount('change'), sockets.size], [0, 0]);
});

test('★★ the server’s wiring: one cache for the connect send, the change send and the refresh, no emit', () => {
  const idx = src('server/src/index.ts');
  assert.ok(idx.includes('const wsFrameCache = createFrameCache(() => JSON.stringify(snapshotForClient()), () => store.frameSeq);'));
  assert.ok(idx.includes('const wsDataStr = wsFrameCache.body();'));
  assert.ok(idx.includes('return `{"type":"snapshot","serverNowMs":${Date.now()},"data":${wsDataStr}}`;'), 'the stamp is per send');
  assert.ok(idx.includes('const stopWsFrameRefresh = startFrameRefresh(wsFrameCache, () => sendFrames(wsSockets, snapshotFrame), (m) => app.log.warn(m));'));
  assert.ok(idx.includes('}, (socket) => serveFrames(socket, wsSockets, store, snapshotFrame));'), 'the /ws handler');
  assert.ok(idx.includes('stopWsFrameRefresh();'), 'stopped at shutdown');
  const mod = src('server/src/wsFrameCache.ts');
  assert.ok(!/from '\.\/snapshot/.test(mod) && !/\.emit\(/.test(mod), 'the cache module emits nothing');
});

/* ══ 6. the grid line ══════════════════════════════════════════════════════════════════════ */

const grid = (o: Partial<Any>): Any => ({
  present: false, backstopping: false, importLive: false, declared: false, importWatts: 0, homeGridWatts: 0,
  reason: 'off-grid (no grid declared, no import)', presenceUnknown: false, panelFresh: true, shp2GridConnected: null, entityAbsent: false, vetoClearable: false, ...o,
});

test('★★★ presence only unknown: "Grid: not known", never "Off-grid (islanded)" — on the server’s own resolver too', () => {
  // The real resolver: the panel listed offline, no grid declaration, no entity, no import.
  const raw = rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H });
  const g = resolveGridBackstop({ devices: withCores(raw), gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: false, gridEntityStale: false, nowMs: NOW });
  assert.equal(g.present, false);
  assert.equal(g.presenceUnknown, true);
  for (const fresh of [false, true]) {
    const v: GridLineView = gridLineView({ ...g, entityAbsent: false }, !g.present, fresh)!;
    assert.equal(v.state, 'not-known');
    assert.equal(v.label, 'Grid: not known');
    assert.ok(!/Off-grid|islanded|running on battery/.test(`${v.label} ${v.detail} ${v.title}`));
    assert.equal(v.title, GRID_NOT_KNOWN_TITLE);
    assert.equal(v.detail, fresh ? null : 'panel reading not fresh');
  }
  assert.match(GRID_NOT_KNOWN_TITLE, /no grid flow at or above the import threshold/, 'no claim that no flow was measured');
});

test('★★★ a present-tense "Off-grid (islanded)" only from a fresh panel reading or a grid entity', () => {
  const fresh = gridLineView(grid({ shp2GridConnected: false, reason: 'off-grid (no grid declared, no import)' }), true, true)!;
  assert.deepEqual([fresh.state, fresh.label, fresh.detail], ['islanded', 'Off-grid (islanded)', 'no grid — running on battery + PV'], 'the fresh text is unchanged');
  const entity = gridLineView(grid({ entityAbsent: true, reason: 'grid entity reports not present (or unknown)' }), true, false)!;
  assert.deepEqual([entity.state, entity.label, entity.detail], ['islanded', 'Off-grid (islanded)', 'panel reading not fresh'],
    'not fresh: "running on battery + PV" is not measured, so it is dropped');
  // The evidence is a panel's LAST grid reading (the declared-grid veto): not present tense.
  const veto = gridLineView(grid({ declared: false, reason: 'grid declared present but the SHP2 reports grid not detected (gridSta=0) (last reading; panel offline) — not backstopping' }), true, false)!;
  assert.equal(veto.state, 'not-known');
  assert.equal(veto.label, 'Grid: not known');
  assert.equal(veto.detail, 'last panel grid reading was not Grid OK · panel reading not fresh');
  assert.match(veto.title!, /last reading; panel offline/, 'the declared variant names the panel reading: kept');
  // An older server (no entityAbsent): the server's verdict and nothing more; its undeclared "off-grid (…)" reason is not
  // repeated as a present-tense verdict, any other reason is the server's own words.
  const older = gridLineView(grid({ entityAbsent: undefined }), true, false)!;
  assert.deepEqual([older.state, older.label, older.detail, older.title], ['counted-absent', 'No grid counted', 'panel reading not fresh', GRID_COUNTED_ABSENT_TITLE]);
  assert.equal(gridLineView(grid({ entityAbsent: undefined, reason: 'grid entity reports not present (or unknown)' }), true, true)!.title,
    'grid entity reports not present (or unknown)');
  const marked = 'grid declared present but the SHP2 reports grid not detected (gridSta=0) (last reading; panel offline) — not backstopping';
  assert.equal(gridLineView(grid({ entityAbsent: undefined, reason: marked }), true, false)!.title, marked, 'a reading marked as the last one: kept');
  assert.equal(gridLineView(grid({ entityAbsent: undefined, reason: marked.replace(' (last reading; panel offline)', '') }), true, false)!.title,
    GRID_COUNTED_ABSENT_TITLE, 'an unmarked one, from a reading that is not fresh: not repeated');
});

test('★★★ the veto on the real resolver: the panel’s last reading gridSta=0, the panel offline, GRID_AVAILABLE set', () => {
  const raw = rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H });
  raw.projection = { ...raw.projection, gridConnected: false, gridSta: 0 };
  const g = resolveGridBackstop({ devices: withCores(raw), gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: true, gridEntityStale: false, nowMs: NOW });
  assert.equal(g.present, false);
  assert.equal(g.presenceUnknown, false, 'the veto is evidence of absence');
  assert.equal(g.shp2GridConnected, null, 'not a fresh reading');
  const v = gridLineView({ ...g, entityAbsent: gridEntityReportsAbsent(null, false, false) }, true, false)!;
  assert.equal(v.label, 'Grid: not known');
  assert.match(v.detail!, /^last panel grid reading was not Grid OK/);
  assert.match(g.reason, /^grid declared present but the SHP2 reports /);
  assert.equal(v.title, g.reason, 'the resolver’s declared-veto reason names the panel reading: kept');
});

const ent = (state: string): Any => ({ entityId: 'binary_sensor.grid', state, attributes: {}, watts: null, fetchedAt: NOW });

test('★★★ the veto on a panel last known online whose quota keeps failing: no "SHP2 reports", no "islanded", and true with the grid declared either way', async () => {
  for (const sta of [0, 2]) {
    await onRig(async (rig) => {
      await rig.poll({ list: [listed()], quota: body(100, sta) });
      await rig.poll({ list: [listed()], quota: null }, 7); // listed online, every quota fetch failing; the grid may be back
      assert.deepEqual([rig.panel.online, rig.view.fresh, rig.view.cause], [true, false, 'no-new-reading']);
      for (const by of [
        { gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: true }, // GRID_AVAILABLE
        { gridEntity: ent('on'), gridEntityConfigured: true, gridAvailableFallback: false }, // a grid entity reading on
      ]) {
        const g = resolveGridBackstop({ devices: rig.store.get().devices, ...by, gridEntityStale: false, nowMs: rig.t });
        assert.match(g.reason, /^grid declared present but the SHP2 reports grid (not detected|out of spec) \(gridSta=[02][^)]*\) — not backstopping$/, 'the resolver does not mark it a last reading');
        const v = shp2CardView({ ...rig.client, grid: { ...g, entityAbsent: gridEntityReportsAbsent(by.gridEntity, by.gridEntityConfigured, false) }, off_grid: !g.present }, rig.t).grid!;
        assert.deepEqual([v.label, v.detail, v.title], ['Grid: not known', 'last panel grid reading was not Grid OK · panel reading not fresh', GRID_LAST_READING_TITLE]);
      }
    });
  }
  assert.ok(!/islanded|SHP2 reports/.test(GRID_LAST_READING_TITLE));
  assert.ok(!/no (usable )?grid (entity|declaration)/.test(GRID_LAST_READING_TITLE), 'the grid may be declared, or its entity on: the title does not deny it');
});

test('★★★ the Energy flow card says "not known" on the panel card’s own rule, never "islanded" beside "Grid: not known"', () => {
  const dark = { ...rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H }) };
  const withSta = (raw: Any, sta: number) => ({ ...raw, projection: { ...raw.projection, gridConnected: sta === 1, gridSta: sta } });
  const none = { gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: false };
  const cases: Array<[string, Any, Any, string]> = [
    ['the panel dark, nothing declared, its last reading Grid OK', withSta(dark, 1), none, 'unknown'],
    ['the panel dark, its last reading not Grid OK', withSta(dark, 0), none, 'unknown'],
    ['the same, the grid declared', withSta(dark, 2), { ...none, gridAvailableFallback: true }, 'unknown'],
    ['a fresh reading not Grid OK', withSta(rawPanel(), 0), none, 'off'],
    ['the grid entity off', withSta(dark, 1), { gridEntity: ent('off'), gridEntityConfigured: true, gridAvailableFallback: false }, 'off'],
    ['the panel dark, the grid declared', withSta(dark, 1), { ...none, gridAvailableFallback: true }, 'standby'],
  ];
  for (const [what, raw, by, want] of cases) {
    const g = { ...resolveGridBackstop({ devices: withCores(raw), ...by, gridEntityStale: false, nowMs: NOW }), entityAbsent: gridEntityReportsAbsent(by.gridEntity, by.gridEntityConfigured, false) };
    const client = clientPanel(raw);
    assert.equal(energyFlowModel(withCores(client), g).gridState, want, what);
    assert.equal(shp2CardView({ ...client, grid: g, off_grid: !g.present }, NOW).grid!.state === 'not-known', want === 'unknown', `${what}: the panel card agrees`);
  }
  assert.equal(energyFlowModel(withCores(F.OFFLINE), grid({ entityAbsent: undefined })).gridState, 'off', 'an older server: its verdict, as before');
  const card = src('web/src/cards/EnergyFlow.tsx');
  assert.ok(card.includes(`) : gridState === 'unknown' ? (\n            <span className="badge badge-muted">grid not known</span>`));
  assert.ok(card.includes("gridState === 'standby' ? 'available as backup' : gridState === 'unknown' ? 'not known' : 'islanded'}"));
  assert.ok(card.includes("gridState === 'standby' ? 'available' : gridState === 'unknown' ? '—' : 'off'}"));
});

test('★★★ the veto with no grid declaration, on the real resolver: no off-grid claim in the line, its detail or its title', () => {
  // No GRID_AVAILABLE; the house panel's last quota read gridSta=0, then it dropped offline in the cloud. With no entity,
  // an entity reading unavailable, and an entity reading off from a stale cache, the resolver's reason is its fallback.
  const raw = rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H });
  raw.projection = { ...raw.projection, gridConnected: false, gridSta: 0 };
  for (const e of [{ configured: false, entity: null, stale: false }, { configured: true, entity: ent('unavailable'), stale: false }, { configured: true, entity: ent('off'), stale: true }]) {
    const g = resolveGridBackstop({ devices: withCores(raw), gridEntity: e.entity, gridEntityConfigured: e.configured, gridAvailableFallback: false, gridEntityStale: e.stale, nowMs: NOW });
    assert.equal(g.present, false);
    assert.equal(g.presenceUnknown, false, 'the panel’s last reading is evidence of absence');
    assert.equal(g.shp2GridConnected, null);
    assert.ok(['off-grid (no grid declared, no import)', 'grid entity reports not present (or unknown)'].includes(g.reason), g.reason);
    const d = { ...clientPanel(raw), grid: { ...g, entityAbsent: gridEntityReportsAbsent(e.entity, e.configured, e.stale) }, off_grid: !g.present };
    const v = shp2CardView(d, NOW).grid!;
    assert.deepEqual([v.state, v.label, v.detail, v.title], ['not-known', 'Grid: not known', 'last panel grid reading was not Grid OK · panel reading not fresh', GRID_LAST_READING_TITLE]);
    assert.ok(!/off-grid|islanded|running on battery/i.test(`${v.label} ${v.detail} ${v.title}`), `${v.label} ${v.detail} ${v.title}`);
  }
  // A FRESH panel whose latest reply omitted gridSta: the veto rests on its last reply that carried it (lastGridReading).
  // The title makes no not-fresh claim, and the card no not-fresh detail.
  const fresh = rawPanel();
  fresh.projection = { ...fresh.projection, gridConnected: null };
  fresh.lastGridReading = { connected: false, sta: 0, atMs: NOW - 10 * MIN };
  const g = resolveGridBackstop({ devices: withCores(fresh), gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: false, gridEntityStale: false, nowMs: NOW });
  assert.deepEqual([g.present, g.presenceUnknown, g.shp2GridConnected], [false, false, null]);
  const v = shp2CardView({ ...clientPanel(fresh), grid: { ...g, entityAbsent: false }, off_grid: true }, NOW);
  assert.equal(v.fresh, true);
  assert.deepEqual([v.grid!.label, v.grid!.detail, v.grid!.title], ['Grid: not known', 'last panel grid reading was not Grid OK', GRID_LAST_READING_TITLE]);
  assert.ok(!/not fresh|offline/.test(GRID_LAST_READING_TITLE));
});

test('★★★ every grid line state: its dot, each part’s words, tone and weight, its detail and its title', () => {
  const view = (g: Any, fresh: boolean) => {
    const v = gridLineView(g, !g.present, fresh)!;
    return { state: v.state, dot: v.dot, parts: v.parts, label: v.label, detail: v.detail, title: v.title };
  };
  const notKnown = [{ text: 'Grid: ', tone: 'muted' }, { text: 'not known', tone: 'ink', weight: 'medium' }];
  const islanded = [{ text: 'Off-grid (islanded)', tone: 'bad', weight: 'semibold' }];
  assert.deepEqual(view(grid({ shp2GridConnected: false }), true), {
    state: 'islanded', dot: 'bad', parts: islanded, label: 'Off-grid (islanded)', detail: 'no grid — running on battery + PV',
    title: 'off-grid (no grid declared, no import)',
  }, 'islanded on a fresh panel reading: red, the resolver’s reason');
  assert.deepEqual(view(grid({ entityAbsent: true, reason: 'grid entity reports not present (or unknown)' }), false), {
    state: 'islanded', dot: 'bad', parts: islanded, label: 'Off-grid (islanded)', detail: 'panel reading not fresh',
    title: 'grid entity reports not present (or unknown)',
  }, 'islanded on the entity: red');
  assert.deepEqual(view(grid({ presenceUnknown: true }), false), {
    state: 'not-known', dot: 'muted', parts: notKnown, label: 'Grid: not known', detail: 'panel reading not fresh', title: GRID_NOT_KNOWN_TITLE,
  }, 'nothing reports either way: muted, no alarm colour');
  assert.deepEqual(view(grid({}), true), {
    state: 'not-known', dot: 'bad', parts: notKnown, label: 'Grid: not known', detail: 'last panel grid reading was not Grid OK', title: GRID_LAST_READING_TITLE,
  }, 'a panel’s last reading not Grid OK: a red dot, the words not present tense');
  assert.deepEqual(view(grid({ entityAbsent: undefined }), false), {
    state: 'counted-absent', dot: 'bad', parts: [{ text: 'No grid counted', tone: 'bad', weight: 'semibold' }], label: 'No grid counted',
    detail: 'panel reading not fresh', title: GRID_COUNTED_ABSENT_TITLE,
  }, 'an older server: red');
  const standbyParts = [{ text: 'Grid: ', tone: 'muted' }, { text: 'available', tone: 'ink', weight: 'medium' }, { text: ' (standby backup)', tone: 'muted' }];
  assert.deepEqual(view(grid({ present: true, declared: true, reason: 'grid declared present' }), true), {
    state: 'standby', dot: 'grid', parts: standbyParts, label: 'Grid: available (standby backup)', detail: 'connected, not needed — battery/PV covering',
    title: 'grid declared present',
  });
  assert.deepEqual(view(grid({ present: true, importLive: true, homeGridWatts: 2400, reason: 'live home-grid 2400 W (SHP2 main)' }), false), {
    state: 'active', dot: 'grid', parts: [{ text: 'Grid 2.4 kW', tone: 'ink', weight: 'semibold' }, { text: ' → home', tone: 'muted' }],
    label: 'Grid 2.4 kW → home', detail: 'supplying the home now', title: 'live home-grid 2400 W (SHP2 main)',
  });
  // The card maps the model's dot and tones to the theme, and nothing else.
  const card = src('web/src/cards/Shp2Card.tsx');
  assert.ok(card.includes("const dot = view.dot === 'grid' ? HUES.grid : view.dot === 'bad' ? UI.bad : UI.muted;"));
  assert.ok(card.includes("const tone = (t: 'ink' | 'muted' | 'bad') => (t === 'ink' ? UI.ink : t === 'bad' ? UI.bad : UI.muted);"));
  assert.ok(card.includes("className={part.weight === 'semibold' ? 'font-semibold' : part.weight === 'medium' ? 'font-medium' : undefined} style={{ color: tone(part.tone) }}"));
});

test('★★ the two new grid titles hold in every state that reaches them', () => {
  // GRID_LAST_READING_TITLE: present false, no fresh Grid OK and no fresh not-OK, no entity absent, presence not unknown;
  // the grid declared, its entity on, or neither.
  // GRID_COUNTED_ABSENT_TITLE: present false, whatever the evidence. Neither claims what the grid is doing, nor the future.
  for (const t of [GRID_LAST_READING_TITLE, GRID_COUNTED_ABSENT_TITLE]) {
    assert.ok(!/off-grid|islanded|running on|\bnow\b|\bwill\b|until/i.test(t), t);
    assert.match(t, /^The add-on counts no grid \(off_grid on\)/);
    assert.match(t, /no grid flow at or above the import threshold/);
  }
  assert.match(GRID_LAST_READING_TITLE, /because a panel's last grid reading was not Grid OK; a grid declaration or a grid entity does not override that reading\./);
});

test('★★ the whole-card view hands the grid line the card’s own verdict', () => {
  const unknown = grid({ presenceUnknown: true });
  assert.equal(shp2CardView({ ...F.OFFLINE, grid: unknown, off_grid: true }, NOW).grid?.detail, 'panel reading not fresh');
  assert.equal(shp2CardView({ ...F.FRESH, grid: unknown, off_grid: true }, NOW).grid?.detail, null);
  const standby = grid({ present: true, declared: true, reason: 'grid declared present' });
  assert.equal(shp2CardView({ ...F.REPLAYED, grid: standby, off_grid: false }, NOW).grid?.detail, 'panel reading not fresh');
});

test('★★ standby while not fresh: the label, the server’s reason, and no inferred detail', () => {
  const g = grid({ present: true, declared: true, backstopping: true, reason: 'grid declared present' });
  assert.equal(gridLineView(g, false, true)!.detail, 'connected, not needed — battery/PV covering', 'fresh: unchanged');
  const v = gridLineView(g, false, false)!;
  assert.equal(v.label, 'Grid: available (standby backup)');
  assert.equal(v.detail, 'panel reading not fresh');
  assert.ok(!/battery\/PV covering|not measured|no measured/.test(`${v.detail} ${v.title}`));
  assert.equal(v.title, 'grid declared present');
});

test('★★ two panels: the house panel stale, the second fresh reading Grid OK with 0 W: standby, no claim about the flow', () => {
  const house = rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H });
  const second = rawPanel({ sn: PANEL_B, house: false });
  second.projection = { ...second.projection, gridConnected: true, gridSta: 1, gridWatt: 0, sources: [] };
  const g = resolveGridBackstop({ devices: devsOf(house, second, ...CORES.map(darkCore)), gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: false, gridEntityStale: false, nowMs: NOW });
  assert.equal(g.present, true, 'the fresh second panel reads Grid OK');
  const v = gridLineView({ ...g, entityAbsent: false }, !g.present, panelReadingFresh(clientPanel(house)))!;
  assert.equal(v.state, 'standby');
  assert.equal(v.detail, 'panel reading not fresh');
});

test('★★ a sub-threshold flow beside an unknown presence: the line keeps "not known" and its title claims no absent flow', () => {
  const v = gridLineView(grid({ presenceUnknown: true, homeGridWatts: 10 }), true, true)!;
  assert.equal(v.state, 'not-known', 'off_grid is on: a 10 W reading is not drawn as the grid supplying the home');
  assert.match(v.title!, /no grid flow at or above the import threshold/);
});

test('★★ active is unchanged in every state: its watts come only from fresh meters', () => {
  for (const fresh of [true, false]) {
    const home = gridLineView(grid({ present: true, importLive: true, homeGridWatts: 2400, reason: 'live home-grid 2400 W (SHP2 main)' }), false, fresh)!;
    assert.deepEqual([home.label, home.detail], ['Grid 2.4 kW → home', 'supplying the home now']);
    const ac = gridLineView(grid({ present: true, importLive: true, importWatts: 1200 }), false, fresh)!;
    assert.deepEqual([ac.label, ac.detail], ['Grid 1.2 kW → home', 'charging the cores (ac-in)']);
  }
  assert.equal(gridLineView(undefined, undefined, true), null, 'a second panel’s card carries no grid: no line');
});

test('★★ gridEntityReportsAbsent restates the resolver’s entity term exactly', () => {
  const ent = (state: string): Any => ({ entityId: 'binary_sensor.grid', state, attributes: {}, watts: null, fetchedAt: NOW });
  for (const state of ['off', 'on', 'unavailable', '0', '240', 'islanded', 'weird']) {
    for (const stale of [false, true]) {
      const g = resolveGridBackstop({ devices: {}, gridEntity: ent(state), gridEntityConfigured: true, gridAvailableFallback: false, gridEntityStale: stale, nowMs: NOW });
      const absentByResolver = !g.present && !g.presenceUnknown;
      assert.equal(gridEntityReportsAbsent(ent(state), true, stale), absentByResolver, `${state} stale=${stale}`);
    }
  }
  assert.equal(gridEntityReportsAbsent(ent('off'), false, false), false, 'no entity configured');
});

test('★★ liveGridEntityAbsent reads the live entity as the live resolver does: no entity or a stale cache is not absence', () => {
  const prev = process.env.GRID_PRESENCE_ENTITY;
  try {
    delete process.env.GRID_PRESENCE_ENTITY;
    assert.equal(liveGridEntityAbsent(), false, 'no entity configured');
    process.env.GRID_PRESENCE_ENTITY = 'binary_sensor.grid';
    assert.equal(liveGridEntityAbsent(), false, 'configured, never fetched: stale');
  } finally {
    if (prev === undefined) delete process.env.GRID_PRESENCE_ENTITY; else process.env.GRID_PRESENCE_ENTITY = prev;
  }
  const gs = src('server/src/gridState.ts');
  const live = gs.slice(gs.indexOf('export function liveGridEntityAbsent('));
  const body = live.slice(0, live.indexOf('\n}\n'));
  assert.ok(body.includes('const stale = haStateCache.getCacheAgeMs() > GRID_ENTITY_MAX_AGE_MS;'), 'the resolver wrapper’s staleness rule');
  assert.ok(body.includes('return gridEntityReportsAbsent(haStateCache.getCachedEntity(entityId), true, stale);'));
  assert.ok(gs.includes('const stale = entityId.length > 0 && haStateCache.getCacheAgeMs() > GRID_ENTITY_MAX_AGE_MS;'), 'liveGridBackstopOver: the same rule');
});

test('★★★ Home Assistant’s off_grid and the resolver are untouched: the card’s words are display only', () => {
  const idx = src('server/src/index.ts');
  assert.ok(idx.includes('off_grid: !liveGridBackstop(snap.devices).present,'), 'the HA entity is still the resolver’s present');
  assert.ok(idx.includes('const grid = { ...liveGridBackstop(s.devices), entityAbsent: liveGridEntityAbsent() };') && idx.includes('const off_grid = !grid.present;'));
  const g = resolveGridBackstop({ devices: {}, gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: false, gridEntityStale: false, nowMs: NOW });
  assert.deepEqual(Object.keys(g).sort(), ['backstopping', 'declared', 'goneNow', 'homeGridWatts', 'importLive', 'importWatts', 'knownGone', 'okUndisputed', 'oldWord', 'panelFresh', 'presenceUnknown', 'present', 'reason', 'shp2GridConnected', 'staleWord', 'vetoClearable']);
  const gs = src('server/src/gridState.ts');
  const resolver = gs.slice(gs.indexOf('export function resolveGridBackstop('), gs.indexOf('function identityShp2s('));
  assert.ok(!resolver.includes('entityAbsent') && !resolver.includes('gridEntityReportsAbsent'), 'the resolver does not read the display flag');
});

/* ══ 7. the circuit pop-up ═════════════════════════════════════════════════════════════════ */

test('★★ the circuit pop-up: "Now" reads "—" and one muted line says the rest is recorded history', () => {
  assert.deepEqual(circuitModalNow(383.33, true), { value: '383 W' });
  assert.deepEqual(circuitModalNow(383.33, false), { value: '—', title: PANEL_FLOW_STALE_TITLE });
  assert.equal(circuitModalStaleLine(true), null);
  assert.equal(circuitModalStaleLine(false), CIRCUIT_MODAL_STALE_LINE);
  assert.equal(CIRCUIT_MODAL_STALE_LINE,
    "Panel reading not fresh · Peak, Average, Today and the charts are recorded history and hold no reading newer than the panel's last one received.");
});

test('★★★ an open pop-up follows the current view: opened while not fresh, it never shows the click’s watts as "Now"', () => {
  const frozen = rawPanel({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H });
  const now = (d: Any, sel: CircuitSelection) => {
    const v = shp2CardView(d, NOW);
    const x = selectedCircuit(v.body, sel)!;
    return circuitModalNow(x.pair ? x.pair.watts : x.circuit.watts, v.fresh).value;
  };
  const kitchen: CircuitSelection = { ch: 1, paired: true };
  assert.equal(now(clientPanel(frozen), kitchen), '—');
  // The panel is back, and the Kitchen draws nothing.
  const back = rawPanel();
  back.projection = {
    ...back.projection,
    circuits: back.projection.circuits.map((c: Any) => (c.ch === 1 ? { ...c, watts: 0 } : c)),
    pairedCircuits: back.projection.pairedCircuits.map((p: Any) => (p.primaryCh === 1 ? { ...p, watts: 0 } : p)),
  };
  const fresh = clientPanel(back);
  assert.equal(now(fresh, kitchen), '0 W', 'not the 383 W on hand at the click');
  const v = shp2CardView(fresh, NOW);
  assert.deepEqual(selectedCircuit(v.body, { ch: 2, paired: true }), { circuit: back.projection.circuits[1], pair: back.projection.pairedCircuits[1] }, 'a paired tile: its primary leg and the pair');
  assert.equal(now(fresh, { ch: 2, paired: true }), '1.50 kW', 'the pair’s sum');
  assert.deepEqual(selectedCircuit(v.body, { ch: 3, paired: false }), { circuit: back.projection.circuits[2], pair: undefined }, 'a leg tile: that leg alone');
  assert.equal(selectedCircuit(v.body, null), null);
  assert.equal(selectedCircuit(null, kitchen), null, 'no projection: no pop-up');
  assert.equal(selectedCircuit(v.body, { ch: 3, paired: true }), null, 'no such tile in that view: no pop-up');
});

/* ══ 8. the pill ═══════════════════════════════════════════════════════════════════════════ */

test('★★ the pill’s constants are the server’s: the 5-minute window and one frame interval', () => {
  assert.equal(PANEL_READBACK_WINDOW_MS, SHP2_READBACK_STALE_MS);
  assert.equal(PANEL_VERDICT_GRACE_MS, WS_FRAME_MAX_AGE_MS);
});

test('★★★ the pill’s verdict clause on every fixture: STALE once the server’s not-fresh verdict is a frame interval old', () => {
  const pill = (d: Any) => linkState('open', devsOf(d), NOW);
  assert.equal(pill(F.FRESH), 'live');
  assert.equal(pill(F.OLDER_SERVER_FRESH), 'live');
  assert.equal(pill(F.OFFLINE_JUST_FLIPPED), 'stale', 'listed offline 40 s ago: the pill no longer reads LIVE above a card flagged offline');
  assert.equal(pill(F.OFFLINE), 'stale');
  assert.equal(pill(F.REPLAYED), 'stale');
  assert.equal(pill(F.OUTSIDE_WINDOW), 'stale');
  // The blip: offline 6 s, its last quota 40 s old.
  const blip = clientPanel(rawPanel({ online: false, quotaAgo: 40 * S, flipAgo: 6 * S }));
  assert.equal(shp2CardView(blip, NOW).fresh, false, 'the card flags it at once, as the Core cards and the Battery tab do');
  assert.equal(pill(blip), 'live', 'the pill waits one frame interval');
  assert.equal(panelNotFreshSinceMs(blip, NOW), NOW - 6 * S);
  assert.equal(panelVerdictStale(blip, NOW + 24 * S), true);
  // The onset of a quota that aged out is its arrival + the window.
  assert.equal(panelNotFreshSinceMs(F.OUTSIDE_WINDOW, NOW), NOW - 7 * MIN + SHP2_READBACK_STALE_MS);
  assert.equal(panelNotFreshSinceMs(F.FRESH, NOW), null);
  assert.equal(panelNotFreshSinceMs(F.OLDER_SERVER_OFFLINE, NOW), null, 'no verdict sent: the clause does not apply');
  assert.equal(panelNotFreshSinceMs(F.OFFLINE_NO_READING, NOW), 0, 'no onset known: long ago');
  assert.match(LINK_PILL_TITLE, /the panel last known offline in the EcoFlow cloud, a replayed cloud copy, or no new reading within the server's 5-minute window/);
  assert.match(src('ecoflow_panel/DOCS.md'), /\(the panel last known offline in\s+the EcoFlow cloud, a replayed cloud copy, or no new reading for 5 minutes\)/, 'the same cause, in the same words');
});

test('★★ the onset is the EARLIEST cause in force: a blip on top of a replay or of no reading at all does not reset it', () => {
  const pill = (d: Any) => linkState('open', devsOf(d), NOW);
  const blipOnReplay = clientPanel(rawPanel({ online: false, quotaAgo: 20 * S, replayAgo: 6 * MIN, flipAgo: 6 * S }));
  assert.equal(panelNotFreshSinceMs(blipOnReplay, NOW), NOW - 6 * MIN);
  assert.equal(pill(blipOnReplay), 'stale', 'a replay already in force: a fresh offline flip does not restart the grace');
  const blipOnOld = clientPanel(rawPanel({ online: false, quotaAgo: 20 * S, shownAgo: 50 * MIN, flipAgo: 6 * S }));
  assert.equal(panelNotFreshSinceMs(blipOnOld, NOW), NOW - 45 * MIN, 'v1.225.0: nor over a reading on screen that was past the window');
  assert.equal(panelNotFreshSinceMs(clientPanel(rawPanel({ online: false, quotaAgo: 20 * S, shownAgo: 2 * MIN, flipAgo: 6 * S })), NOW), NOW - 6 * S, 'one inside it is no cause');
  const ahead = clientPanel(rawPanel({ quotaAgo: 20 * S, shownAgo: -55 * MIN }));
  assert.deepEqual([ahead.readbackFresh, panelNotFreshSinceMs(ahead, NOW), panelVerdictStale(ahead, NOW)], [false, 0, true], 'the host clock was set back an hour: not fresh, since nobody knows when');
  const blipNoReading = clientPanel(rawPanel({ online: false, quotaAgo: null, flipAgo: 6 * S }));
  assert.equal(panelNotFreshSinceMs(blipNoReading, NOW), 0, 'no reading since the add-on started: long ago');
  assert.equal(pill(blipNoReading), 'stale');
  // A not-fresh verdict none of the frame's fields explains counts as long ago, not as "never".
  const unexplained: Any = { ...F.FRESH, readbackFresh: false };
  assert.equal(panelNotFreshSinceMs(unexplained, NOW), 0);
  assert.equal(pill(unexplained), 'stale');
});

/* ══ 9. served-text guards ═════════════════════════════════════════════════════════════════ */

function servedTexts(): string[] {
  const out = new Set<string>();
  for (const k of NOT_FRESH) {
    const v = shp2CardView(F[k], NOW);
    out.add(v.banner!.text); out.add(v.banner!.title);
    const b = v.body!;
    for (const t of [...b.legs, ...b.paired]) { out.add(t.wattsTitle!); if (t.lastHour?.note) { out.add(t.lastHour.note.text); out.add(t.lastHour.note.title); } }
    out.add(b.pool.discharge.valueTitle!); out.add(b.pool.charge.valueTitle!); out.add(b.pool.pctTitle!); out.add(b.pool.reserveTitle!);
    out.add(v.banner!.detail);
    for (const r of b.pool.energyRows) { out.add(r.label); out.add(r.title); }
    for (const s of v.sources!) {
      if (s.staleBadge) { out.add(s.staleBadge.text); out.add(s.staleBadge.title); }
      out.add(s.socTitle!); out.add(s.tempTitle!);
      for (const r of s.detail!.energyRows) { out.add(r.label); out.add(r.title); }
    }
  }
  for (const g of [
    grid({ presenceUnknown: true }), grid({ entityAbsent: true }), grid({}), grid({ entityAbsent: undefined }),
    grid({ reason: 'grid entity reports not present (or unknown)' }),
    grid({ present: true, declared: true, reason: 'grid declared present' }),
  ]) {
    const v = gridLineView(g, !g.present, false)!;
    out.add(v.label); if (v.detail) out.add(v.detail); if (v.title) out.add(v.title);
  }
  out.add(gridVetoText({ reason: 'grid declared present' }));
  out.add(CIRCUIT_MODAL_STALE_LINE); out.add(PANEL_FLOW_STALE_TITLE); out.add(DISCHARGE_TIMER_TITLE); out.add(LINK_PILL_TITLE);
  return [...out];
}

test('★★★ every new served text: no claim about the future, no "live", "now" only as "not shown as … now"', () => {
  const texts = servedTexts();
  assert.ok(texts.length > 30);
  for (const t of texts) {
    assert.ok(!/\b(will|until|yet|soon|resum|expect)/i.test(t), `future claim: ${t}`);
    assert.ok(!/listed offline/i.test(t), `the panel's status is the last one received, not the listing now: ${t}`);
    const withoutLive = t.replace(/^LIVE = |LIVE\b/g, '');
    assert.ok(!/\blive\b/i.test(withoutLive.replace(/live grid import|live home-grid/g, '')), `"live": ${t}`);
    const nowFree = t.replace(/not shown as the [a-z -]+ now/g, '');
    assert.ok(!/\bnow\b/i.test(nowFree), `"now": ${t}`);
  }
});

test('★★ no serial, address or token in a served text; no new label is a glossary term', () => {
  for (const t of servedTexts()) {
    assert.ok(!/[A-Z0-9]{12,}/.test(t), `serial-shaped: ${t}`);
    assert.ok(!/\b\d{1,3}(\.\d{1,3}){3}\b/.test(t), `address: ${t}`);
  }
  const glossary = src('web/src/glossary.ts');
  const terms = new Set([...glossary.matchAll(/def\('([^']+)'/g)].flatMap((m) => m[1].split('|')));
  const normalize = (s: string) => s.split('·')[0].split('(')[0].replace(/\s+/g, ' ').trim().toLowerCase();
  for (const leaf of [PANEL_STALE_CHIP, PANEL_SPARK_STALE_NOTE.text, SLOT_STALE_BADGE_LAST, POOL_STORED_LABEL_LAST, 'Grid: not known', 'not known', 'No grid counted', '—']) {
    assert.ok(!terms.has(normalize(leaf)), `${leaf} is not a glossary term`);
  }
});

/* ══ 10. the wiring ════════════════════════════════════════════════════════════════════════ */

test('★★ the card lays out the model, once per render, on the server clock App passes to both panel cards', () => {
  const card = src('web/src/cards/Shp2Card.tsx');
  assert.equal(card.match(/shp2CardView\(/g)?.length, 1);
  assert.ok(card.includes('const v = shp2CardView(d, serverNowMs);'));
  assert.ok(card.includes('<div className={`grid lg:grid-cols-[1fr_2fr] gap-6 ${v.dimClass}`}>'), 'the pool and circuits dim');
  assert.ok(card.includes('<div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 ${v.dimClass}`}>'), 'the slots dim');
  assert.ok(card.includes('{v.chip && <span className="badge badge-warn" title={v.chip.title}>{v.chip.text}</span>}'));
  assert.ok(card.includes('title={v.banner.title}') && card.includes('<div>{v.banner.text}</div>'));
  assert.ok(card.includes('<div className="mt-0.5 text-[10px]">{v.banner.detail}</div>'), 'the banner’s second line is drawn');
  assert.ok(card.includes('<span className="text-xs text-muted" title={pool.reserveTitle}>reserve {pool.reserve}</span>'));
  // Every kept figure's tooltip, each list of kept rows on its own (the same markup stands twice in the card).
  assert.ok(card.includes('title={pool.pctTitle}>{pool.pct}</span>') && card.includes('title={s.socTitle}>{s.soc}</span>'));
  const row = '<div key={r.label} className="kv" title={r.title}><span className="kv-k">{r.label}</span><span className="kv-v">{r.value}</span></div>';
  assert.ok(card.includes(`{pool.energyRows.map((r) => (\n                ${row}`), 'each kept pool row carries its title');
  assert.ok(card.includes(`{detail.energyRows.map((r) => (\n          ${row}`), 'each kept slot row carries its title');
  // The grid line's tooltip and detail.
  assert.ok(card.includes('      title={view.title}\n    >'));
  assert.ok(card.includes('{view.detail ? <span className="text-[10px] ml-auto text-right" style={{ color: UI.muted }}>{view.detail}</span> : null}'));
  // The pop-up: the tile's channel and view kept at the click, the circuit and pair looked up in the current view.
  assert.ok(card.includes('onSelect={() => t.circuit && setSelected({ ch: t.key, paired: !showLegs })}'));
  assert.ok(card.includes('const opened = selectedCircuit(v.body, selected);') && card.includes('{opened && ('));
  assert.ok(card.includes('            circuit={opened.circuit}\n            pair={opened.pair}\n'));
  assert.ok(card.includes('<GridStatusLine view={v.grid} />'));
  assert.ok(card.includes('panelFresh={v.fresh}'), 'the circuit pop-up gets the card’s verdict');
  assert.ok(card.includes('{(showLegs ? body.legs : body.paired).map((t) => ('));
  assert.ok(card.includes('title={t.wattsTitle}>{t.watts}</span>') && card.includes("${t.active ? 'text-ok' : 'text-muted'}"));
  assert.ok(card.includes('style={{ width: `${t.pct}%` }}'));
  assert.ok(card.includes('<span title={s.wattsTitle}>{s.watts}</span> · <span title={s.tempTitle}>{s.temp}</span>'));
  assert.ok(card.includes('<SparkSlot v={pool.pctSpark} color={HUES.battery} height={36} />') && card.includes('<SparkSlot v={pool.loadSpark} color={HUES.soc} height={36} />'));
  assert.ok(card.includes('<SparkSlot v={t.lastHour}') && card.includes('<SparkSlot v={detail.soc} color={HUES.violet} />'));
  assert.ok(card.includes('  if (v.note) {\n    return <div className="text-[10px] text-muted" style={{ height: height ?? 40 }} title={v.note.title}>{v.note.text}</div>;'),
    'the note takes the sparkline’s place at its height');
  assert.ok(card.includes('{pool.discharge.value}') && card.includes('title={pool.discharge.valueTitle}') && card.includes('title={pool.charge.valueTitle}'));
  assert.ok(!/fmtW\(|fmtPct\(|backupTimerText\(|resolveGridStatus/.test(card), 'no figure is formatted outside the model');
  const app = src('web/src/App.tsx');
  assert.equal(app.match(/serverNowMs=\{serverNow\}/g)?.length, 2, 'both panel cards get the server clock');
  // Every output of the model is named in the card: a field added to a view and not drawn fails here (section 11 draws it).
  const v = shp2CardView({ ...F.OFFLINE, grid: grid({}), off_grid: true }, NOW);
  const drawn = (prefix: string, view: object, not: string[] = []) => {
    for (const k of Object.keys(view)) if (!not.includes(k)) assert.ok(new RegExp(`\\b${prefix}\\.${k}\\b`).test(card), `${prefix}.${k} is not drawn`);
  };
  drawn('v', v, ['cause']);
  drawn('v.banner', v.banner!);
  drawn('view', v.grid!, ['state', 'label']); // label: the parts joined
  drawn('pool', v.body!.pool);
  drawn('t', v.body!.paired[0], ['pair']); // looked up again by selectedCircuit
  drawn('s', v.sources![0]);
  drawn('detail', v.sources![0].detail!);
  const modal = src('web/src/components/CircuitModal.tsx');
  assert.ok(modal.includes('const now = circuitModalNow(useCombined ? pair!.watts : circuit.watts, panelFresh);'));
  assert.ok(modal.includes('<Stat label="Now" value={now.value} title={now.title} />'));
  assert.ok(modal.includes('{staleLine && <div className="text-xs text-muted mb-2">{staleLine}</div>}'));
  assert.ok(modal.includes('panelFresh: boolean;'), 'required: no default that reads fresh');
});

/* ══ 11. the card and the strip, drawn ═════════════════════════════════════════════════════ */

/**
 * A web component drawn to text: its real JSX, compiled by the server's TypeScript and run on stand-ins for React and for
 * the imports named in `modules` (the CI job that runs this suite installs no web dependency). An element is its tag, its
 * title and its children; a component is called; state keeps its first value.
 */
const element = (type: Any, props: Any, ...children: Any[]): string => {
  const inner = children.flat(Infinity).filter((c) => c != null && typeof c !== 'boolean').join('');
  return typeof type === 'function' ? type({ ...props, children: inner }) ?? '' : `<${type}${props?.title ? ` title="${props.title}"` : ''}>${inner}</${type}>`;
};
const REACT = {
  createElement: element, memo: (c: Any) => c, lazy: () => () => '', Suspense: (p: Any) => p.children,
  useState: (init: Any) => [typeof init === 'function' ? init() : init, () => {}], useEffect: () => {},
};
const THEME = { UI: {}, HUES: {} };
function draw(rel: string, name: string, modules: Record<string, Any>, props: Any): string {
  const js = ts.transpileModule(src(rel), { compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const from: Record<string, Any> = { react: REACT, '../theme': THEME, ...modules };
  const exports: Any = {};
  new Function('React', 'require', 'exports', js)(REACT, (id: string) => from[id] ?? assert.fail(`${rel} imports ${id}: give it a stand-in`), exports);
  return element(exports[name], props);
}
const drawCard = (d: Any) => draw('web/src/cards/Shp2Card.tsx', 'Shp2Card', {
  './shp2CardModel': cardModel,
  '../charts/LazySparkline': { LazySparkline: (p: Any) => `[chart ${p.metric}]` },
  '../components/RefreshCloudButton': { RefreshCloudButton: () => '' },
}, { d, serverNowMs: NOW }).replace(/ title="[^"]*"/g, ''); // what is on screen without hover

test('★★★ the card as drawn, fresh and on every cause: every figure, badge, note and line of the model is on it', () => {
  for (const k of [...FRESH_KEYS, ...NOT_FRESH]) {
    const d = { ...F[k], grid: grid({ presenceUnknown: true }), off_grid: true };
    const v = shp2CardView(d, NOW), pool = v.body!.pool;
    const html = drawCard(d);
    const has = (text: string | null | undefined, what: string) => assert.ok(text != null && html.includes(`>${text}<`), `${k}: ${what} (${text}) is not drawn`);
    assert.ok(!html.includes('No telemetry yet.'), `${k}: the kept figures stay`);
    if (v.fresh) assert.ok(!/not fresh/.test(html), `${k}: no cue on a fresh card`);
    else { has(v.chip!.text, 'the chip'); has(v.banner!.text, 'the banner'); has(v.banner!.detail, 'its second line'); }
    has(v.online.text, 'the online badge');
    for (const part of v.grid!.parts) has(part.text, 'the grid line');
    if (v.grid!.detail) has(v.grid!.detail, 'the grid line’s detail');
    has('79%', 'the backup %'); assert.equal(pool.pct, '79%');
    has(`reserve ${pool.reserve}`, 'the reserve');
    has(pool.discharge.value, 'the discharge timer'); has(pool.charge.value, 'the charge timer');
    assert.equal(pool.energyRows.length, 2);
    for (const r of pool.energyRows) { has(r.label, 'a pool row'); has(r.value, r.label); }
    has(pool.chargeLimit.label, 'the charge limit');
    assert.equal(v.body!.paired.length, 3);
    for (const t of v.body!.paired) for (const x of [t.name, t.amps, t.watts, t.chLabel]) has(x, `circuit ${t.name}`);
    // Each slot on its own: the three hold the same figures.
    const slots = html.slice(html.indexOf('Energy sources (3)')).split('Slot ').slice(1);
    assert.equal(slots.length, 3, `${k}: three slots`);
    v.sources!.forEach((s, i) => {
      const { energyRows, ratedPower, hwLink } = s.detail!;
      for (const x of [s.sn, s.status.text, s.staleBadge?.text ?? s.status.text, s.soc, s.watts, s.temp, ...energyRows.flatMap((r) => [r.label, r.value]), ratedPower, hwLink]) {
        assert.ok(slots[i].includes(`>${x}<`), `${k}: slot ${s.slot}: ${x} is not drawn`);
      }
    });
    // Two pool charts, one per paired circuit, two per slot: each a chart, or the note in its place.
    assert.equal(html.match(/\[chart /g)?.length ?? 0, v.fresh ? 11 : 0, `${k}: charts`);
    assert.equal(html.match(/>panel reading not fresh<\/div>/g)?.length ?? 0, v.fresh ? 0 : 11, `${k}: notes`);
  }
  const none = drawCard({ ...F.OFFLINE_NO_READING, projection: undefined });
  assert.ok(none.includes('>No telemetry yet.<') && !none.includes('Energy sources'), 'a panel never read: no body, no slots');
});

test('★★★ the "Grid is back — clear" strip: one sentence, true in every state that offers the button, on the real resolver', () => {
  const strip = (g: Any) => draw('web/src/components/GridVetoClear.tsx', 'GridVetoClear', { '../api': {}, '../cards/shp2CardModel': cardModel }, { grid: g });
  const SAYS = "Declared grid not counted: a panel's last grid reading was not Grid OK, and no fresh reading has replaced it";
  const read = (o: Parameters<typeof rawPanel>[0], sta: number, gridWatt = 0): Any => {
    const raw = rawPanel(o);
    return { ...raw, projection: { ...raw.projection, gridConnected: sta === 1, gridSta: sta, gridWatt } };
  };
  const verdict = (devices: Any, o: Any = {}) => resolveGridBackstop({ devices, gridEntity: null, gridEntityConfigured: false, gridAvailableFallback: true, gridEntityStale: false, nowMs: NOW, ...o });
  const dark = read({ online: false, quotaAgo: 2 * H, flipAgo: 2 * H }, 0);
  const cases: Array<[string, Any, boolean, string]> = [
    ['the panel offline', verdict(withCores(dark)), false, ' (grid declared present but the SHP2 reports grid not detected (gridSta=0) (last reading; panel offline) — not backstopping)'],
    ['the same, the grid entity on', verdict(withCores(dark), { gridEntity: ent('on'), gridEntityConfigured: true, gridAvailableFallback: false }), false,
      ' (grid declared present but the SHP2 reports grid not detected (gridSta=0) (last reading; panel offline) — not backstopping)'],
    ['no device list since a restart', verdict({}, { persistedGridAbsent: { sta: 0, atMs: NOW - H } }), false,
      ' (grid declared present but the SHP2 reports grid not detected (gridSta=0) (last reading from before a restart; the device list is unreachable) — not backstopping)'],
    // The resolver does not mark these two as last readings, and the third is not about the veto at all.
    ['the panel last known online, its quota failing', verdict(withCores(read({ quotaAgo: 7 * MIN }, 2))), false, ''],
    ['a second panel reading Grid OK now', verdict(devsOf(dark, read({ sn: PANEL_B, house: false }, 1))), true, ''],
    ['a second panel drawing from the grid now', verdict(devsOf(dark, read({ sn: PANEL_B, house: false }, 1, 2400))), true, ''],
  ];
  for (const [what, g, present, reason] of cases) {
    assert.deepEqual([g.vetoClearable, g.declared, g.present], [true, false, present], what);
    const html = strip(g);
    assert.ok(html.includes(`<span>${SAYS}${reason}.</span>`), `${what}: ${html}`);
    assert.ok(html.includes('Grid is back — clear'), what);
  }
  assert.ok(!/off-grid|islanded|no grid counted/i.test(SAYS), 'no claim about the grid: another panel can show it present');
  assert.equal(strip(verdict(withCores(read({}, 0)))), '', 'a fresh reading of no grid: no strip');
});
