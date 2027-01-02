/**
 * v1.221.0 — THE WHOLE HOUSE ON ONE SET CLOCK: what a speaker PLAYS through a night, from the add-on's own parts joined as
 * index.ts joins them.
 *
 * The SoC ladders, the alert monitor and the broadcast engine have tests of their own, and each stands in for the other two.
 * Three defects of this version's reviews lived between them. A card that the ladder's grid verdict made critical was the
 * one alarm a red condition names, in the place of "Alarm system is blind"; it used up the two minutes in which the voice
 * refuses a second line of its level, and the ladder's next level was never heard; and it was the last alarm on file at a
 * restart, so the one about the panel was announced anew. No test of one part alone could see any of them.
 *
 * Real here: the poll loop with its REST client, the store, the stream translator, the ladders, the grid resolver, the alert
 * monitor with its push path, the broadcast engine with its gates, retries and renderer. Stood in for: EcoFlow's REST and Home
 * Assistant (undici's MockAgent), Piper (a clip that carries its own words), the analytics reports (none). What is HEARD is
 * read out of the WAV file the player is told to play, once it has played to its end.
 *
 * A night is plain data (Night): one process of the add-on, on the state files in `dir`. It runs in a child process with
 * every clock and timer virtual (virtualTime.ts), so a restart is a real one: another night on the same `dir`, which goes on
 * where the last one ended. Serials are made up.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Alert } from '../../src/alerts.js';

/** What changes, and for how many minutes the clock then runs on. What a step leaves out stays as it was. */
export interface NightStep {
  min: number;
  /** The house panel's cloud copy: a new body each poll; listed offline; a quota that fails; its last body served again.
   *  v1.223.0 — 'no-pool': a new body each poll with no pool figure in it. 'older': the body before its last one, served again.
   *  v1.225.0 — 'in-turn': that one and the one before it, in turn. */
  panel?: 'ok' | 'no-pool' | 'offline' | 'fails' | 'replay' | 'older' | 'in-turn';
  /** v1.229.2 — so many seconds into the step the cloud says on the panel's /status topic that it is offline, and `forS` seconds later that it is
   *  back. Seen only if the alert monitor looks in between: it does 18 s into each minute. */
  flip?: { atS: number; forS: number };
  /** v1.223.0 — the Cores: listed online, with their bodies and streams; or listed offline and silent (the plant with none reporting). */
  cores?: 'ok' | 'dark';
  /** The pool: every Core's percent, and the panel's own while it answers. */
  pool?: number;
  /** The pool falls (or rises) to this percent over the step's minutes, a point at a time. */
  to?: number;
  /** What the panel's bodies say of the grid (1 Grid OK, 0 not detected). */
  gridSta?: 0 | 1;
  /** v1.223.0 — watts the house takes from the grid (0 unless a step says so). */
  importW?: number;
  /** v1.231.0 — what the panel meters at its three slots (above 0: the Core takes power in); null: not in the body. */
  chW?: Array<number | null> | null;
  /** Watts each Core's packs give. */
  outW?: number;
  /** The house's internet line: with it down no poll is answered and no Core streams. */
  line?: 'up' | 'down';
  /** v1.225.0 — the error code in Core 1's bodies, and in the panel's for its slot 1; 'unread': they carry none. Left out of the
   *  night: the panel's say nothing of any slot's, and the Core's nothing of its own, as in the nights written before. */
  coreCode?: number | 'unread';
  slotCode?: number | 'unread';
  /** v1.225.0 — Core 1 alone: 'dark', listed offline and silent. And its slot in the panel's bodies: 'out', not connected, its share gone from the pool. */
  core1?: 'ok' | 'dark';
  slot1?: 'in' | 'out';
  /** v1.231.0 — the hottest cell of Core 1's pack (°C), in its bodies. Left out of the night: they say nothing of it. */
  cell1?: number;
  /** v1.230.0 — the same of slot 3: with it, a silent Core 3 is a warning (a unit in a slot that reads as not connected). */
  slot3?: 'in' | 'out';
  /** The night-charge plan holds the panel's reserve raised over this percent of the owner's (index.ts publishes both); null: it does not. */
  raisedOver?: number | null;
  /** v1.230.0 — at the start of the step somebody acknowledges every critical that stands. */
  ack?: true;
}
export interface Night {
  dir: string;
  /** The add-on's options for this process. */
  env?: Record<string, string>;
  /** The panel's reserve (percent). */
  reserve: number;
  steps: NightStep[];
}
/** Minutes are counted from the first night on the same `dir`, to a tenth. */
export interface Evening {
  heard: Array<{ min: number; words: string }>;
  asked: Array<{ min: number; words: string; result: string }>;
  pushed: Array<{ min: number; severity: string; title: string }>;
  /** The alerts that stand at the end of each step. */
  cards: Array<Array<{ id: string; severity: string; title: string }>>;
  log: string[];
  /** Anything thrown with nobody to catch it. */
  unhandled: string[];
}

/** One process of the add-on, from its start to the end of its last step. */
export function night(n: Night): Evening {
  const { PATH, HOME, TMPDIR } = process.env; // nothing else of the shell: an option set there is not this house's
  const r = spawnSync(process.execPath, ['--import', 'tsx', fileURLToPath(import.meta.url)], {
    cwd: resolve(import.meta.dirname, '../..'), encoding: 'utf8', timeout: 180_000, maxBuffer: 64 * 1024 * 1024, input: JSON.stringify(n),
    env: { PATH, HOME, TMPDIR, WHOLE_HOUSE: 'night', TZ: 'America/Phoenix', SITE_TIMEZONE: 'America/Phoenix', ...n.env },
  });
  if (r.status !== 0) throw new Error(`the house ended with ${r.status ?? r.signal}: ${r.stderr.slice(-4_000)}`);
  return JSON.parse(r.stdout.slice(r.stdout.lastIndexOf('\n{') + 1)) as Evening;
}

const PANEL = 'PANEXXX00XXX0001';
const CORES = ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0003'];
const CORE_WH = 30_720;
const SPEAKER = 'media_player.alpha';
const MIN = 60_000;
const MARK = 'WORDS:';

/** What the panel, the Cores and the line are doing now. */
interface World { panel: NonNullable<NightStep['panel']>; cores: 'ok' | 'dark'; pool: number; gridSta: 0 | 1; importW?: number; chW?: Array<number | null> | null; outW: number; line: 'up' | 'down'; coreCode?: number | 'unread'; slotCode?: number | 'unread'; core1?: 'ok' | 'dark'; slot1?: 'in' | 'out'; slot3?: 'in' | 'out'; cell1?: number }
/** What outlives the add-on's process: the clock, the world, and the body the cloud last gave of each device. */
interface Kept { t0: number; now: number; seq: number; world: World; last: Array<[string, Record<string, unknown>]>; codeRead?: { code: number; sinceMs: number } }

/** v1.231.0 — the night of `dir` begins at this instant, and not when the rig's nights do (10 AM on 24 December): for what goes by the hour of a working day.
 *  Minutes are counted from it. */
export function beginAt(dir: string, startMs: number): string {
  const world: World = { panel: 'ok', cores: 'ok', pool: 60, gridSta: 1, outW: 700, line: 'up' };
  writeFileSync(join(dir, 'house.json'), JSON.stringify({ t0: startMs, now: startMs - 40_000, seq: 0, last: [], world } satisfies Kept)); // a start takes 40 s
  return dir;
}

/** The child: joins the parts, runs the steps, and prints the evening. */
async function child(): Promise<void> {
  const { advance, drain, nowIs, setNow } = await import('./virtualTime.js'); // before anything of the product
  const plan = JSON.parse(readFileSync(0, 'utf8')) as Night;
  const file = (name: string): string => join(plan.dir, name);
  mkdirSync(plan.dir, { recursive: true });
  const kept = existsSync(file('house.json')) ? JSON.parse(readFileSync(file('house.json'), 'utf8')) as Kept : null;
  const t0 = kept?.t0 ?? nowIs();
  if (kept) setNow(kept.now + 40_000); // the restart itself
  const minute = (): number => Math.round((nowIs() - t0) / 6_000) / 10;

  Object.assign(process.env, {
    DB_PATH: file('ecoflow.db'), DATA_DIR: plan.dir,
    ECOFLOW_ACCESS_KEY: 'made-up', ECOFLOW_SECRET_KEY: 'made-up', ECOFLOW_API_HOST: 'http://ecoflow.test', SUPERVISOR_TOKEN: 'made-up',
    BROADCAST_ENABLED: 'true', BROADCAST_TARGETS: SPEAKER, BROADCAST_SIP_TARGETS: '', BROADCAST_ANNOUNCE_VOLUME: 'standing',
    BROADCAST_MIN_SEVERITY: 'critical', BROADCAST_BILINGUAL: 'false', BROADCAST_END_OF_MESSAGE: 'false', BROADCAST_REPEAT: '1',
    BROADCAST_LEAD_SILENCE_MS: '0', NOTIFY_QUIET_HOURS: '', NOTIFY_DIGEST_HOUR: '6',
    ...Object.fromEntries(['ALERT_ONSET', 'NOTIFY_STATE', 'DIGEST_STATE', 'CLEARED_LOG', 'IDLE_POOL_STATE', 'VDIFF_KNEE_STATE', 'DEFECTIVE_PACK_LATCH',
      'POOL_UNKNOWN', 'HOUSE_PANEL', 'SHADOW_WITNESS', 'GRID_READING', 'CHIME_CONFIG', 'BROADCAST_RED_REPLAY_STATE'].map((k) => [`${k}_PATH`, file(`${k.toLowerCase()}.json`)])),
    BROADCAST_QUIET_HOURS: '', ...plan.env,
  });

  const world: World = kept?.world ?? { panel: 'ok', cores: 'ok', pool: 60, gridSta: 1, outW: 700, line: 'up' };
  const reserve = plan.reserve;

  /* ── EcoFlow's REST, and Home Assistant ── */
  const { MockAgent, setGlobalDispatcher } = await import('undici');
  const agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  let seq = kept?.seq ?? 0;
  let codeRead = kept?.codeRead; // v1.230.1 — since when the add-on has read slot 1's code, as its recorder has it
  let turn = 0; // 'in-turn': the panel's answers so far
  const last = new Map<string, Record<string, unknown>>(kept?.last ?? []);
  const panelBody = (): Record<string, unknown> => {
    seq += 1; // a new body is new content: the twelve channels move
    const wh = (CORES.length - (world.slot1 === 'out' ? 1 : 0) - (world.slot3 === 'out' ? 1 : 0)) * CORE_WH;
    const body: Record<string, unknown> = {
      'pd303_mc.uploadMark.index': 5_000_000 + seq, 'pd303_mc.uploadMark.time': Math.floor(Date.now() / 1000), // v1.225.0
      'loadInfo.hall1Watt': [seq % 700, 134 + (seq % 91), 104, 302, 341, 70, 287, 70, 512, 88, 240, 60], 'wattInfo.gridWatt': world.importW ?? 0,
      ...(world.chW ? { 'backupInfo.chWatt': world.chW } : {}),
      backupReserveSoc: reserve, 'pd303_mc.masterIncreInfo.gridSta': world.gridSta, 'backupIncreInfo.backupFullCap': wh,
    };
    if (world.panel !== 'no-pool') Object.assign(body, { 'backupIncreInfo.backupBatPer': world.pool, 'backupIncreInfo.backupDischargeRmainBatCap': Math.round((world.pool / 100) * wh) });
    CORES.forEach((sn, i) => {
      const slot = `pd303_mc.backupIncreInfo.Energy${i + 1}Info.`;
      Object.assign(body, { [`${slot}isConnect`]: (i === 0 && world.slot1 === 'out') || (i === 2 && world.slot3 === 'out') ? 0 : 1, [`${slot}hwConnect`]: 1, [`${slot}devInfo.modelInfo.sn`]: sn, [`${slot}devInfo.fullCap`]: CORE_WH });
    });
    if (typeof world.slotCode === 'number') {
      body['pd303_mc.backupIncreInfo.Energy1Info.errorCodeNum'] = world.slotCode;
      if (codeRead?.code !== world.slotCode) codeRead = { code: world.slotCode, sinceMs: nowIs() };
    }
    return body;
  };
  const coreBody = (sn: string): Record<string, unknown> => {
    seq += 1;
    return {
      ...(sn === CORES[0] && typeof world.coreCode === 'number' ? { 'hs_yj751_pd_appshow_addr.sysErrCode': world.coreCode } : {}),
      ...(sn === CORES[0] && world.cell1 != null ? { 'hs_yj751_bms_slave_addr.1.maxCellTemp': world.cell1 } : {}),
      'hs_yj751_pd_appshow_addr.soc': world.pool, 'hs_yj751_pd_appshow_addr.bpNum': 1, 'hs_yj751_pd_appshow_addr.wattsOutSum': world.outW,
      'hs_yj751_pd_backend_addr.batVol': 52_000 + (seq % 500), 'hs_yj751_pd_backend_addr.batAmp': seq % 50,
      'hs_yj751_bms_slave_addr.1.soc': world.pool, 'hs_yj751_bms_slave_addr.1.outputWatts': world.outW, 'hs_yj751_bms_slave_addr.1.inputWatts': 0,
    };
  };
  const json = { headers: { 'content-type': 'application/json' } };
  /** An answer that takes its time on the set clock. */
  const after = (ms: number, body: () => string) => (() => new Promise<string>((done) => { setTimeout(() => done(body()), ms); })) as unknown as string;
  const success = (data: unknown): string => JSON.stringify({ code: '0', message: 'Success', data });
  agent.get('http://ecoflow.test').intercept({ path: () => true, method: 'GET' }).reply((o) => {
    if (world.line === 'down') return { statusCode: 503, data: after(300, () => 'unreachable'), responseOptions: json };
    const url = new URL(o.path, 'http://ecoflow.test');
    if (url.pathname.endsWith('/device/list')) {
      return { statusCode: 200, responseOptions: json, data: after(250, () => success([
        { sn: PANEL, deviceName: 'House Panel', productName: 'Smart Home Panel 2', online: world.panel === 'offline' ? 0 : 1 },
        ...CORES.map((sn, i) => ({ sn, deviceName: `Core ${i + 1}`, productName: 'Delta Pro Ultra', online: world.cores === 'dark' || (i === 0 && world.core1 === 'dark') ? 0 : 1 })),
      ])) };
    }
    const sn = url.searchParams.get('sn') ?? '';
    if (sn === PANEL && world.panel === 'fails') return { statusCode: 200, responseOptions: json, data: after(420, () => JSON.stringify({ code: '1020', message: 'Request frequency too fast', data: null })) };
    const again = sn === PANEL && last.has(sn) && (world.panel === 'replay' || world.panel === 'older' || world.panel === 'in-turn');
    if (!again) {
      if (sn === PANEL && last.has('older')) last.set('oldest', last.get('older')!);
      if (sn === PANEL && last.has(sn)) last.set('older', last.get(sn)!);
      last.set(sn, sn === PANEL ? panelBody() : coreBody(sn));
    }
    if (sn === PANEL) turn += 1;
    const which = world.panel === 'in-turn' && turn % 2 === 0 ? 'oldest' : 'older';
    const body = last.get(again && world.panel !== 'replay' && last.has(which) ? which : sn);
    return { statusCode: 200, responseOptions: json, data: after(sn === PANEL ? 420 : 300 + 60 * CORES.indexOf(sn), () => success(body)) };
  }).persist();

  const evening: Evening = { heard: [], asked: [], pushed: [], cards: [], log: [], unhandled: [] };
  const wordsOf = (path: string): string => {
    const wav = readFileSync(path);
    const i = wav.indexOf(MARK, 0, 'latin1');
    return i < 0 ? '(a chime)' : wav.subarray(i + MARK.length, wav.indexOf(0, i + MARK.length)).toString('utf8');
  };
  const states = JSON.stringify([{ entity_id: SPEAKER, state: 'idle', attributes: {} }]);
  const supervisor = agent.get('http://supervisor');
  supervisor.intercept({ path: () => true, method: 'GET' }).reply((o) => {
    if (o.path === '/core/api/services') return { statusCode: 200, data: JSON.stringify([{ domain: 'music_assistant', services: { play_announcement: {} } }]) };
    if (o.path === '/core/api/states') return { statusCode: 200, data: states };
    return o.path === `/core/api/states/${SPEAKER}` ? { statusCode: 200, data: JSON.stringify(JSON.parse(states)[0]) } : { statusCode: 404, data: '{}' };
  }).persist();
  supervisor.intercept({ path: () => true, method: 'POST' }).reply((o) => {
    if (!o.path.endsWith('/music_assistant/play_announcement')) return { statusCode: 200, data: '[]' };
    const words = wordsOf(join(file('audio-render'), basename(String((JSON.parse(String(o.body)) as { url: string }).url))));
    // Music Assistant answers when the clip has played to its end.
    return { statusCode: 200, data: after(25_000, () => { evening.heard.push({ min: minute(), words }); return '[]'; }) };
  }).persist();

  /* ── the add-on, as index.ts joins it ── */
  process.on('unhandledRejection', (e) => { evening.unhandled.push(`${minute()} ${e instanceof Error ? e.stack : String(e)}`); });
  const log = (m: string): void => { evening.log.push(`${minute()} ${m}`); };
  const { SnapshotStore, startPollLoop } = await import('../../src/snapshot.js');
  const { translateDpuMqtt } = await import('../../src/ecoflow/mqttTranslate.js');
  const { startSocLadders } = await import('../../src/socLadders.js');
  const { startAlertMonitor } = await import('../../src/alertMonitor.js');
  const { startBroadcastMonitor } = await import('../../src/broadcast.js');
  const { isPriorityEnabled } = await import('../../src/alertSettings.js');
  const { priorityOf } = await import('../../src/alertPriority.js');
  const { livePoolGridBackstop, setPersistedGridAbsentSource, gridPresenceEntityId } = await import('../../src/gridState.js');
  const { setLastKnownHomeRoster } = await import('../../src/shp2Membership.js');
  const { setReserveArbitrageRaised, setOwnerReserveFloorPct } = await import('../../src/nightChargeActuator.js');
  const haStateCache = await import('../../src/haStateCache.js');
  const { generateAudioAssets } = await import('../../src/audioAssets.js');
  const { pcmToWav } = await import('../../src/wyomingTts.js');
  const { createCriticalAck, slotCodeSeries } = await import('../../src/criticalAck.js');
  const { startStandingAlarms } = await import('../../src/standingAlarms.js');
  const { voiceOnset } = await import('../../src/voiceNews.js');
  const { siteYmd, siteHour, siteTimeZone, zonedWallTimeMs } = await import('../../src/siteTime.js');
  const { makeRecorderStub } = await import('./recorderStub.js');
  mkdirSync(file('klaxon'), { recursive: true });
  await generateAudioAssets(file('klaxon'), () => {});

  const store = new SnapshotStore();
  setPersistedGridAbsentSource(() => store.persistedGridAbsent());
  startPollLoop(store, MIN, log, log, () => {});
  const monitor = startAlertMonitor(store, makeRecorderStub({ telemetryGaps: () => [] }), log, log, {
    analytics: { report: async (name: string) => (name === 'alarmForecast' ? null : []) } as never,
    stormPrep: async () => [],
    captureLrFeatures: (async () => null) as never,
    send: (async (_channel: unknown, m: { title: string; severity: string }) => { evening.pushed.push({ min: minute(), severity: m.severity, title: m.title }); }) as never,
  });
  let counted: readonly Alert[] | null = null;
  const broadcast = startBroadcastMonitor(store, log, {
    onCounted: (c) => { counted = c; },
    klaxonDir: file('klaxon'), cacheDir: file('audio-render'), cacheUrlPath: '/audio-render',
    alertSetSettledSince: () => monitor.alertSetSettledSince(),
    renderTts: (async ({ text }: { text: string }) => {
      await new Promise<void>((done) => { setTimeout(done, 1_500); });
      const pcm = Buffer.alloc(8_820);
      pcm.write(MARK + text, 100, 'utf8');
      return { ok: true as const, wav: pcmToWav(pcm, 22_050, 2, 1), durationMs: 1_500 };
    }) as never,
  });
  // v1.230.0 — what is said of an alarm after its first announcement.
  const ack = createCriticalAck({
    path: file('critical-ack.json'), now: Date.now, onsetOf: voiceOnset, log: { info: log, warn: log },
    readSince: (a) => { const q = slotCodeSeries(a); return q != null && q.code === codeRead?.code ? codeRead.sinceMs : null; },
  });
  const push = async (m: { title: string; severity: string }): Promise<void> => { evening.pushed.push({ min: minute(), severity: m.severity, title: m.title }); };
  startStandingAlarms({
    ack, alerts: () => store.get().alerts ?? [], counted: () => counted, namedAloudAt: (fp) => broadcast.namedAloudAt(fp), onsetOf: voiceOnset,
    speaks: () => { const c = broadcast.config(); return { criticals: c.enabled, warnings: c.enabled && c.minSeverity === 'warning' }; },
    pushesWarnings: () => true, canPush: () => true, allowed: (a) => isPriorityEnabled(priorityOf(a)),
    announce: (p, en, es, breaksQuiet) => broadcast.announce(p, en, es, { selfRetried: true, quietHeld: !breaksQuiet }),
    push, closeCard: async () => {},
    clock: { ymd: siteYmd, hour: siteHour, at: (ymd, hour) => zonedWallTimeMs(ymd, hour, 0, siteTimeZone()) },
    now: Date.now, bootMs: Date.now(), path: file('said-alarms.json'), log,
  });
  let roster: ReadonlySet<string> = new Set();
  const ladders = startSocLadders(store, {
    enabled: true,
    announce: async (priority, message, messageEs) => {
      const line = { min: minute(), words: message, result: '' };
      evening.asked.push(line);
      const r = await broadcast.announce(priority, message, messageEs);
      line.result = r.ok ? 'played' : String(r.error);
      return r;
    },
    isPriorityEnabled,
    refreshGrid: async () => { if (gridPresenceEntityId()) await haStateCache.refreshIfStale(); },
    poolGrid: livePoolGridBackstop,
    noteLiveRoster: (r) => { if (r.size > 0) roster = new Set(r); setLastKnownHomeRoster(roster); },
    lastKnownRoster: () => roster,
    log, warn: log,
  });
  monitor.setLadderFeedSource((sn) => ladders.feedOf(sn));
  // Each Core's stream: its percent every twenty seconds, its pack's power every thirty, the Cores a few seconds apart.
  CORES.forEach((sn, i) => {
    let n = 0;
    const send = (cmdId: number, param: Record<string, unknown>): void => {
      if (world.line === 'up' && world.cores === 'ok' && !(i === 0 && world.core1 === 'dark') && store.get().devices[sn]) store.setMqttMessage(sn, cmdId, param, translateDpuMqtt(cmdId, param, store.getRaw(sn)));
    };
    setTimeout(() => {
      setInterval(() => { n += 1; send(1, { soc: world.pool, wattsOutSum: world.outW + (n % 40) }); }, 20_000);
      setInterval(() => { n += 1; send(4, { bpInfo: [{ bpNo: 1, bpPwr: -world.outW - (n % 3) }] }); }, 30_000);
    }, 3_000 + 2_500 * i);
  });
  await drain();

  /* ── the night ── */
  for (const step of plan.steps) {
    const { to, raisedOver, flip, ack: acknowledge, ...now } = step;
    if (acknowledge) ack.ack(null, 'web', store.get().alerts ?? []);
    const min = step.min - (flip == null ? 0 : (flip.atS + flip.forS) * 1000 / MIN);
    Object.assign(world, now);
    if (flip != null) {
      await advance(flip.atS * 1000); store.setDeviceOnline(PANEL, false);
      await advance(flip.forS * 1000); store.setDeviceOnline(PANEL, true);
    }
    if (raisedOver !== undefined) { setReserveArbitrageRaised(raisedOver != null); setOwnerReserveFloorPct(raisedOver); }
    const points = to == null ? 0 : Math.abs(to - world.pool);
    if (to == null || points === 0) await advance(min * MIN);
    for (let i = 0; i < points; i++) { world.pool += Math.sign(to! - world.pool); await advance((min * MIN) / points); }
    evening.cards.push((store.get().alerts ?? []).map((a) => ({ id: a.id, severity: a.severity, title: a.title })));
  }
  writeFileSync(file('house.json'), JSON.stringify({ t0, now: nowIs(), seq, world, last: [...last], codeRead } satisfies Kept));
  process.stdout.write(`\n${JSON.stringify(evening)}`, () => process.exit(0)); // as an add-on is stopped: with whatever it was doing
}

if (process.env.WHOLE_HOUSE === 'night') await child();
