/**
 * v1.220.2 — alerts that used to end with "Resolved" when their input stopped being read, through the REAL monitor on a REAL
 * SnapshotStore fed with quotas (helpers/monitorStoreRig), then the pure pieces:
 *   (a) forecast-soc-dip while no forecast has a projected low (the pool percent is unread);
 *   (b) the on-peak idle-pool notice while its inputs are unread;
 *   (c) an MPPT error code when its string stops producing (sunset), or changes code;
 *   (d) a circuit overload when the circuit reads 0 W or is not read.
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, unlinkSync } from 'node:fs';
import { startRig, closeRig, at, holdClock, PANEL, CORE, panelQuota, coreQuota, listed, peak, monitorMod, type Rig } from './helpers/monitorStoreRig.js';

const T = { timeout: 60_000 };
let rig: Rig | null = null;
const stop = () => { rig?.stop(); rig = null; };
after(() => { stop(); closeRig(); });
/** A first start: no state on file. */
const wipe = () => {
  for (const k of ['NOTIFY_STATE_PATH', 'DIGEST_STATE_PATH', 'CLEARED_LOG_PATH', 'IDLE_POOL_STATE_PATH', 'ALERT_ONSET_PATH']) {
    const f = process.env[k]!; if (existsSync(f)) unlinkSync(f);
  }
  const pending = process.env.NOTIFY_STATE_PATH!.replace(/(\.json)?$/, '-pending.json'); // the push-pending sidecar
  if (existsSync(pending)) unlinkSync(pending);
  peak.resetIdlePoolState();
};
const titles = () => rig!.pushes.map((p) => p.title.replace(/^Power · /, ''));
const about = (re: RegExp) => rig!.pushes.filter((p) => re.test(p.title));

// ───────────────────────────── (a) forecast-soc-dip ─────────────────────────────
const H = 3_600_000;
const day = (soc: number | null) => ({
  generatedAt: Date.now(), hasWeather: true, historyDays: 30, reserveSoc: 20, minProjectedSoc: soc, minProjectedSocTs: soc == null ? null : Date.now() + 9 * H,
  hours: Array.from({ length: 24 }, (_, h) => ({ ts: Date.now() + h * H, forecastPvW: 0, forecastLoadW: 1500, cloudCoverPct: 20, ghiWm2: 0, projectedSocPct: soc, modelled: true })),
  forecastPvWhNext24: 0, typicalPvWhPerDay: 0, solarModelSns: [], alarmSolar: { basis: 'cores', why: 'refused', whyText: null },
});
const DIP = /Projected battery dip below reserve/;
function dipHouse() {
  const h = { fc: day(80) as ReturnType<typeof day>, pool: [90, 92_160] as [number, number] | null };
  const feed = () => { rig!.store.setDeviceList(listed([])); rig!.store.setDeviceQuota(PANEL, panelQuota({ pool: h.pool, reserve: 20, gridSta: 0, chWatt: [-500, -500, -500] })); };
  const start = (ms: number) => {
    stop(); holdClock(ms);
    rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? h.fc : []) });
    feed(); rig.store.markFirstPollSettled();
  };
  const go = async (ms: number) => { holdClock(ms); feed(); await rig!.passes(6); };
  return { h, start, go };
}

test('★ (a) a forecast that lost its pool basis does not end the dip; a readable forecast with no dip ends it once, after the 90 min', T, async () => {
  wipe();
  const { h, start, go } = dipHouse();
  start(at(12)); await go(at(12)); await go(at(12, 11));
  h.fc = day(3); await go(at(12, 20));
  assert.deepEqual(titles(), ['[Medium] Projected battery dip below reserve'], 'pushed: the house is off-grid');
  h.pool = null; h.fc = day(null); // the panel answers, its pool percent is unread: the forecast has no projected low
  for (const [hh, mm] of [[12, 30], [13, 0], [13, 59], [14, 2], [14, 30], [16, 0]] as const) await go(at(hh, mm));
  assert.deepEqual(about(DIP).map((p) => p.title), ['Power · [Medium] Projected battery dip below reserve'], '★ no "Resolved" on a forecast that could not be computed');
  // readable again, the dip still forecast: the same episode, no second push
  h.pool = [38, 92_160]; h.fc = day(3); await go(at(16, 10));
  assert.equal(about(DIP).length, 1, 'no second push for the episode that stood');
  // a readable forecast with no dip: one honest end, and only after the dwell
  h.pool = [97, 92_160]; h.fc = day(48); await go(at(16, 20)); await go(at(17, 45));
  assert.equal(about(DIP).length, 1, 'the 90-minute dwell still runs on a readable forecast');
  await go(at(17, 52));
  assert.deepEqual(about(DIP).map((p) => p.title).slice(1), ['Power · Resolved: Projected battery dip below reserve']);
});

test('★ (a) the same across a restart: the boot sweep holds the record while the forecast has no pool basis', T, async () => {
  wipe();
  const { h, start, go } = dipHouse();
  start(at(12)); await go(at(12)); await go(at(12, 11));
  h.fc = day(3); await go(at(12, 20));
  assert.equal(about(DIP).length, 1);
  h.pool = null; h.fc = day(null);
  start(at(12, 40)); // the add-on restarts; the record of the push is on file
  for (const m of [40, 45, 51, 55]) await go(at(12, m));
  assert.deepEqual(about(/Resolved/).map((p) => p.title), [], '★ no "Resolved … cleared while the add-on was restarting"');
  assert.ok(rig!.record()['forecast-soc-dip'], 'the record is kept for the end that is owed');
  assert.ok(rig!.logs.some((l) => l.includes('orphan resolve HELD — "Projected battery dip below reserve" (the forecast has no pool basis; not a recovery)')));
  // the hold's deadline (start + 10 min + 6 h = 18:50), the pool still unread: the card is closed, and not as a recovery
  await go(at(18, 45));
  assert.deepEqual(about(DIP).map((p) => p.title), []);
  await go(at(18, 51));
  assert.deepEqual(about(DIP).map((p) => [p.title, p.severity]), [['Power · Ended: Projected battery dip below reserve', 'resolved']], '★ the card is not left standing');
  assert.equal(about(DIP)[0].body, 'No forecast with a projected low has been computed since the add-on restarted (the backup pool percentage is unread, or no forecast was delivered), so the dip is unknown. Not a recovery: it was not read as gone. It is reported again if a forecast shows it.');
  assert.equal(rig!.record()['forecast-soc-dip'], undefined);
  assert.equal(rig!.logs.some((l) => l.includes('DROPPED at the hold deadline')), false);
});

// ───────────────────────────── (b) peak-idle-pool ─────────────────────────────
const IDLE = /Buying grid power on-peak/;
test('★ (b) unread inputs do not end the idle-pool notice; read as gone for 10 min does, once', T, async () => {
  wipe();
  process.env.GRID_AVAILABLE = 'true';
  let n = 0; let online = 1;
  let quota: (() => Record<string, unknown>) | null = () => panelQuota({ pool: [26, 92_160], reserve: 16, gridSta: 1, gridWatt: 1301 + (n++ % 7), chWatt: [0, 0, 0] });
  stop(); holdClock(at(15, 40));
  rig = startRig({ analytics: async (name: string) => (name === 'alarmForecast' ? null : []) });
  const feed = () => { rig!.store.setDeviceList(listed([], online)); if (quota) rig!.store.setDeviceQuota(PANEL, quota()); };
  const go = async (ms: number) => { holdClock(ms); feed(); await rig!.passes(6); };
  feed(); rig.store.markFirstPollSettled();
  for (const [h, m] of [[15, 40], [15, 52], [16, 1], [16, 6], [16, 12], [16, 17]] as const) await go(at(h, m));
  assert.equal(about(IDLE).length, 1, 'the notice, after its 10 minutes');
  // the panel answers with no pool percent
  quota = () => panelQuota({ pool: null, reserve: 16, gridSta: 1, gridWatt: 1301 + (n++ % 7), chWatt: [0, 0, 0] });
  for (const [h, m] of [[16, 20], [16, 24], [16, 30], [16, 35], [16, 41]] as const) await go(at(h, m));
  assert.equal(about(IDLE).length, 1, '★ unread pool percent: no "Resolved"');
  assert.ok(!rig.ids(/peak-idle-pool/).length, 'and not shown with "null%"');
  // the panel listed offline
  online = 0; quota = null;
  for (const [h, m] of [[16, 45], [16, 56]] as const) await go(at(h, m));
  assert.equal(about(IDLE).length, 1, '★ panel offline: no "Resolved"');
  // readable again, still buying: the same episode
  online = 1; quota = () => panelQuota({ pool: [26, 92_160], reserve: 16, gridSta: 1, gridWatt: 1301 + (n++ % 7), chWatt: [0, 0, 0] });
  await go(at(17, 0)); await go(at(17, 5));
  assert.equal(about(IDLE).length, 1);
  assert.equal(rig.ids(/peak-idle-pool/).length, 1, 'shown again, with read figures');
  // read as gone: the pool carries the house
  quota = () => panelQuota({ pool: [25, 92_160], reserve: 16, gridSta: 1, gridWatt: 20 + (n++ % 7), chWatt: [-450, -450, -450] });
  for (const [h, m] of [[17, 10], [17, 15], [17, 21], [17, 25]] as const) await go(at(h, m));
  assert.deepEqual(about(IDLE).map((p) => p.title).slice(1), ['Power · Resolved: Buying grid power on-peak while the battery pool sits idle — Smart Home Panel 2']);
  delete process.env.GRID_AVAILABLE;
});

test('★★ (b) v1.225.0 — one answer is no ten minutes of buying: what the cloud sends again, or had sent before, does not count', T, async () => {
  type Quota = Record<string, unknown>;
  process.env.GRID_AVAILABLE = 'true';
  let n = 0;
  const carrying = () => panelQuota({ pool: [60, 92_160], reserve: 16, gridSta: 1, gridWatt: 20, chWatt: [-450 - n++, -450, -450] });
  const onGrid = () => panelQuota({ pool: [60, 92_160], reserve: 16, gridSta: 1, gridWatt: 1301 + n++, chWatt: [0, 0, 0] });
  const AFTER: Array<[string, (own: Quota[], i: number) => Quota]> = [
    ['the two answers before it, in turn', (own, i) => own.at(-2 - (i % 2))!],
    ['the answer before it, again and again', (own) => own.at(-2)!],
    ['the same answer, again and again', (own) => own.at(-1)!],
  ];
  for (const [what, after] of AFTER) {
    wipe(); stop(); holdClock(at(15, 50));
    rig = startRig({ analytics: async (name: string) => (name === 'alarmForecast' ? null : []) });
    const own: Quota[] = [];
    let ms = at(15, 50);
    const say = async (q: Quota) => {
      holdClock(ms); rig!.store.setDeviceList(listed([])); rig!.store.setDeviceQuota(PANEL, q);
      if (ms === at(15, 50)) rig!.store.markFirstPollSettled();
      await rig!.passes(3); ms += 60_000;
    };
    const says = async (q: Quota) => { own.push(q); await say(q); };
    for (let i = 0; i < 12; i++) await says(carrying());
    await says(onGrid()); // 16:02, on-peak: the house on the grid in this one answer
    for (let i = 0; i < 14; i++) await say(after(own, i));
    assert.deepEqual(about(IDLE), [], `${what}: no notice`);
    for (let i = 0; i < 13; i++) await says(onGrid());
    assert.equal(about(IDLE).length, 1, `${what}: ten minutes of the panel's own answers are one`);
    assert.match(about(IDLE)[0]!.body, /for 10 minutes/, what);
  }
  delete process.env.GRID_AVAILABLE;
});

test('★ (b) pure: an unread tick neither ends an active episode nor counts toward its clear; on-peak ending still ends it', async () => {
  const { stepIdlePool, emptyIdlePoolState, classifyIdlePool, DEFAULT_IDLE_POOL_CONFIG: C } = peak;
  const { buildApsREvModel } = await import('../src/tariff.js');
  const REV = buildApsREvModel({ confirmed: true, onPeak: { summer: 44.2, winter: 30 }, offPeak: { summer: 16.91, winter: 12 }, overnight: { summer: 12.59, winter: 12.59 } });
  const ctx = (nowMs: number, o: object = {}) => ({ nowMs, onPeak: true, gridPresent: true, day: '2026-12-21', ...o });
  let r = stepIdlePool(stepIdlePool(emptyIdlePoolState(), true, ctx(0)).state, true, ctx(C.dwellMs));
  assert.equal(r.active, true);
  const t0 = C.dwellMs;
  r = stepIdlePool(r.state, false, ctx(t0 + 60_000)); // read, not holding: the clear dwell starts
  assert.equal(r.state.clearSinceMs, t0 + 60_000);
  r = stepIdlePool(r.state, false, ctx(t0 + C.clearMs + 120_000, { unread: true }));
  assert.equal(r.active, true, '★ past the clear dwell on an unread tick: still active');
  assert.equal(r.state.clearSinceMs, null, '★ and the dwell starts over');
  assert.equal(stepIdlePool(r.state, false, ctx(t0 + C.clearMs + 180_000, { unread: true, gridPresent: false })).active, true, '★ unread says nothing of the grid');
  assert.equal(stepIdlePool(r.state, false, ctx(t0 + C.clearMs + 180_000, { unread: true, onPeak: false })).active, false, 'on-peak over: ended');
  assert.equal(stepIdlePool(r.state, false, ctx(t0 + C.clearMs + 180_000, { gridPresent: false })).active, false, 'a read outage: ended');
  const i = { nowMs: at(16, 30), gridPresent: false, gridImportW: 1301, socPct: 26, reserveSocPct: 16, sourceWatts: [0, 0, 0], fresh: false, poolFullWh: 92_160 };
  assert.equal(classifyIdlePool(i, REV).suppressed, 'insufficient-data', '★ a panel that is not read: unread, not an outage');
  assert.equal(classifyIdlePool({ ...i, fresh: true }, REV).suppressed, 'outage');
  assert.equal(classifyIdlePool({ ...i, nowMs: at(20) }, REV).suppressed, 'outage', 'off-peak is unchanged');
});

// ───────────────────────────── (c) dpu-pvh-err ─────────────────────────────
function coreHouse() {
  const h = { hv: { hvW: 820, hvA: 2.7, hvV: 303, hvErr: 0 }, n: 0 };
  const feed = () => {
    rig!.store.setDeviceList(listed([[CORE, 1]]));
    rig!.store.setDeviceQuota(PANEL, panelQuota({ pool: [70, 92_160], reserve: 20, gridSta: 1, gridWatt: 100 + (h.n++ % 9), chWatt: [0, 0, 0], cores: [CORE] }));
    rig!.store.setDeviceQuota(CORE, coreQuota({ ...h.hv, hvW: h.hv.hvW + (h.hv.hvW > 100 ? h.n % 5 : 0) }));
  };
  const start = (ms: number) => { stop(); holdClock(ms); rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) }); feed(); rig.store.markFirstPollSettled(); };
  const go = async (ms: number) => { holdClock(ms); feed(); await rig!.passes(6); };
  return { h, start, go };
}
const MPPT = /HV MPPT error code/;
async function raised() {
  wipe(); process.env.GRID_AVAILABLE = 'true';
  const c = coreHouse();
  c.start(at(14)); await c.go(at(14)); await c.go(at(14, 11));
  c.h.hv = { hvW: 820, hvA: 2.7, hvV: 303, hvErr: 457 };
  for (const m of [20, 22, 24]) await c.go(at(14, m));
  assert.deepEqual(about(MPPT).map((p) => p.title), ['Power · [High] HV MPPT error code — Core 1']);
  return c;
}
test('★ (c) the string stops producing with the code still reported: "Ended", what was read, no "condition cleared"', T, async () => {
  const c = await raised();
  c.h.hv = { hvW: 12, hvA: 0.04, hvV: 180, hvErr: 457 };
  await c.go(at(17, 31));
  const end = about(MPPT)[1];
  assert.equal(end?.title, 'Power · Ended: HV MPPT error code — Core 1', '★ not "Resolved"');
  assert.equal(end.body, 'Core 1 HV solar input stopped producing (reads 12 W, error code 457 still reported). Nothing was read as repaired. The error code is checked only while the string produces; it is reported again if a code stands then.');
  assert.equal(end.severity, 'resolved', 'the card it closes is the one it opened');
});
test('(c) the string produces and reports no code: "Resolved", as before', T, async () => {
  const c = await raised();
  c.h.hv = { hvW: 640, hvA: 2.1, hvV: 303, hvErr: 0 };
  await c.go(at(16, 40));
  assert.equal(about(MPPT)[1]?.title, 'Power · Resolved: HV MPPT error code — Core 1');
  assert.match(about(MPPT)[1].body, /\(condition cleared\)$/);
});
test('★ (c) the code changes on a producing string: "Ended", not "Resolved"; the new code is raised after its 3 minutes', T, async () => {
  const c = await raised();
  c.h.hv = { hvW: 820, hvA: 2.7, hvV: 303, hvErr: 458 };
  await c.go(at(16, 40));
  assert.equal(about(MPPT)[1]?.title, 'Power · Ended: HV MPPT error code — Core 1');
  assert.match(about(MPPT)[1].body, /^Core 1 HV solar input now reports error code 458 while producing 82\d W\. Nothing was read as repaired\./);
  await c.go(at(16, 42)); await c.go(at(16, 44));
  assert.equal(about(MPPT)[2]?.title, 'Power · [High] HV MPPT error code — Core 1', 'no alert is lost');
});
test('★ (c) a restart after sunset: the boot sweep says the same, not "cleared while the add-on was restarting"', T, async () => {
  const c = await raised();
  await c.go(at(17, 20));
  c.h.hv = { hvW: 12, hvA: 0.04, hvV: 180, hvErr: 457 };
  c.start(at(17, 35));
  for (const m of [35, 40, 46]) await c.go(at(17, m));
  assert.deepEqual(rig!.pushes.map((p) => p.title), ['Power · Ended: HV MPPT error code']);
  assert.match(rig!.pushes[0].body, /^Core 1 HV solar input stopped producing \(reads 12 W, error code 457 still reported\)\. Nothing was read as repaired\./);
});

// ───────────────────────────── (d) circuit-overload ─────────────────────────────
function panelHouse() {
  const h = { watts: 900 as number | null, n: 0 };
  const feed = () => {
    rig!.store.setDeviceList(listed([]));
    const w = h.watts == null ? null : h.watts + (h.watts > 0 ? h.n % 4 : 0);
    const q = panelQuota({ pool: [80, 92_160], reserve: 20, gridSta: 1, gridWatt: 100 + (h.n++ % 9), chWatt: [0, 0, 0], circuits: [{ name: 'Dryer', watts: w, amps: 30 }, { name: 'Kitchen', watts: 300, amps: 20 }] });
    if (h.watts == null) q['loadInfo.hall1Watt'] = [null, 300, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    rig!.store.setDeviceQuota(PANEL, q);
  };
  const start = (ms: number) => { stop(); holdClock(ms); rig = startRig({ analytics: async (n: string) => (n === 'alarmForecast' ? null : []) }); feed(); rig.store.markFirstPollSettled(); };
  const go = async (ms: number) => { holdClock(ms); feed(); await rig!.passes(6); };
  return { h, start, go };
}
const CIRCUIT = /Circuit near breaker limit/;
async function overloaded() {
  wipe(); process.env.GRID_AVAILABLE = 'true';
  const p = panelHouse();
  p.start(at(13)); await p.go(at(13)); await p.go(at(13, 11));
  p.h.watts = 3400; await p.go(at(13, 20)); await p.go(at(13, 25));
  assert.deepEqual(about(CIRCUIT).map((x) => x.title), ['Power · [High] Circuit near breaker limit — Smart Home Panel 2']);
  return p;
}
test('★ (d) the circuit reads 0 W: "Ended", the reading, and no claim of a repair', T, async () => {
  const p = await overloaded();
  p.h.watts = 0; await p.go(at(13, 30));
  const end = about(CIRCUIT)[1];
  assert.equal(end?.title, 'Power · Ended: Circuit near breaker limit — Smart Home Panel 2', '★ not "Resolved"');
  assert.match(end.body, /^Dryer now reads 0 W: no load, or the circuit is off\. Not checked: whether its breaker tripped\.\n\nBefore: Dryer drawing 340\d W — over 90% of its 30 A breaker\.$/);
  assert.equal(end.body.includes('condition cleared'), false);
});
test('★ (d) the circuit reads a load under the limit: "Resolved", with the reading', T, async () => {
  const p = await overloaded();
  p.h.watts = 2900; await p.go(at(13, 30));
  const end = about(CIRCUIT)[1];
  assert.equal(end?.title, 'Power · Resolved: Circuit near breaker limit — Smart Home Panel 2');
  assert.match(end.body, /^Dryer now reads 290\d W, under 90% of its 30 A breaker \(3240 W\)\.\n\nBefore: Dryer drawing 340\d W/);
});
test('★ (d) the reply carries no load for the circuit: "Ended … is not read"', T, async () => {
  const p = await overloaded();
  p.h.watts = null; await p.go(at(13, 30));
  const end = about(CIRCUIT)[1];
  assert.equal(end?.title, 'Power · Ended: Circuit near breaker limit — Smart Home Panel 2');
  assert.match(end.body, /^Dryer is not read now\. Not read as under the limit\./);
});

test('★ (d) held for the digest and ended on 0 W overnight: listed as ended with the reading, not as "self-resolved"', T, async () => {
  wipe(); process.env.GRID_AVAILABLE = 'true';
  const p = panelHouse();
  p.start(at(22, 40)); await p.go(at(22, 40)); await p.go(at(22, 51));
  p.h.watts = 3400; await p.go(at(23, 10)); await p.go(at(23, 15)); // inside the quiet hours: held, not pushed
  p.h.watts = 0; await p.go(at(23, 40)); await p.go(at(23, 45));
  await p.go(at(6, 1, 1)); await p.go(at(6, 3, 1));
  const d = rig!.pushes.find((x) => x.title.startsWith('Power · Morning digest'));
  assert.equal(d?.title, 'Power · Morning digest (0 alerts + 1 changed or ended overnight)');
  assert.ok(d.body.includes('• [High] Circuit near breaker limit (Smart Home Panel 2) — fired 23:10, then at 23:40 Ended: Dryer read 0 W (30m)'), d.body);
  assert.equal(d.body.includes('self-resolved'), false);
  assert.deepEqual(titles(), ['Morning digest (0 alerts + 1 changed or ended overnight)'], 'nothing else was sent');
});

// ───────────────────────────── pure ─────────────────────────────
test('★ (a) pure: the evidence gate holds the dip on an unread forecast, and nothing else', () => {
  const { fallingEdgeFrozenByEvidence: frozen, forecastDipUnevaluable } = monitorMod;
  assert.equal(typeof forecastDipUnevaluable, 'function', '★ forecastDipUnevaluable is exported');
  assert.equal(forecastDipUnevaluable(null), true);
  assert.equal(forecastDipUnevaluable({ minProjectedSoc: null }), true);
  assert.equal(forecastDipUnevaluable({ minProjectedSoc: 0 }), false, 'a projected 0 % is a reading');
  const base = { deviceSns: [], devices: {}, nowMs: at(12) };
  assert.equal(frozen({ ...base, id: 'forecast-soc-dip', forecastUnread: true }), true);
  assert.equal(frozen({ ...base, id: 'forecast-soc-dip', forecastUnread: false }), false);
  assert.equal(frozen({ ...base, id: 'forecast-soc-dip' }), false);
  for (const id of ['forecast-low-solar', 'soiling-pv', 'peak-idle-pool', 'telemetry-blind']) assert.equal(frozen({ ...base, id, forecastUnread: true }), false, id);
});
test('★ (c)(d) pure: the end notices', async () => {
  const { mpptErrEndNotice, circuitOverloadEndNotice, readingEndNotice } = await import('../src/endNotices.js');
  const core = (w: number | null, a: number | null, code: number) => ({ [CORE]: { deviceName: 'Core 1', projection: { kind: 'dpu', pvHighWatts: w, pvHighAmps: a, pvHighErrCode: code, pvLowWatts: 300, pvLowAmps: 2, pvLowErrCode: 0 } } });
  const hv = { id: `dpu-pvh-err-${CORE}`, title: 'HV MPPT error code' };
  assert.equal(mpptErrEndNotice(hv, core(640, 2.1, 0)), null, 'producing: the monitor\'s "Resolved"');
  assert.equal(mpptErrEndNotice(hv, core(640, null, 0)), null, 'no current reported: the watts alone, as the alert');
  assert.equal(mpptErrEndNotice(hv, core(55, 0, 457))?.prefix, 'Ended', 'watts with no current is not producing');
  assert.deepEqual(mpptErrEndNotice(hv, core(820, 2.7, 458)), { prefix: 'Ended', title: hv.title, read: 'Core 1 HV solar input reported error code 458', body: 'Core 1 HV solar input now reports error code 458 while producing 820 W. Nothing was read as repaired. A code is reported once it has stood 3 minutes.' }, '★ another code on a producing string is not a repair');
  assert.equal(mpptErrEndNotice(hv, core(null, null, 0))?.body.startsWith('Core 1 HV solar input stopped producing (reads no power).'), true);
  assert.equal(mpptErrEndNotice(hv, {})?.body.startsWith('The Core HV solar input is not read.'), true);
  assert.equal(mpptErrEndNotice({ id: `dpu-pvl-err-${CORE}`, title: 'LV MPPT error code' }, core(12, 0, 457)), null, 'the LV string is read on its own figures');
  assert.equal(mpptErrEndNotice({ id: `dpu-err-${CORE}`, title: 'x' }, core(0, 0, 9)), null, 'no other id');
  const panel = (watts: number | null, sn = PANEL) => ({ [sn]: { projection: { kind: 'shp2', pairedCircuits: [{ primaryCh: 3, name: 'Dryer', watts, breakerAmps: 30, isSplitPhase: true }] } } });
  const a = { id: 'circuit-overload-3', title: 'Circuit near breaker limit', sourceSn: PANEL };
  assert.equal(circuitOverloadEndNotice(a, panel(0))?.prefix, 'Ended');
  assert.equal(circuitOverloadEndNotice(a, panel(0))?.read, 'Dryer read 0 W');
  assert.equal(circuitOverloadEndNotice(a, panel(5000))?.read, undefined, 'a load under the limit is a plain end');
  assert.equal(circuitOverloadEndNotice(a, panel(0.3))?.prefix, 'Ended', 'rounds to 0 W');
  assert.deepEqual(circuitOverloadEndNotice(a, panel(5000)), { title: a.title, body: 'Dryer now reads 5000 W, under 90% of its 30 A breaker (6480 W).' });
  assert.deepEqual(circuitOverloadEndNotice(a, panel(6600)), { prefix: 'Ended', title: a.title, read: 'Dryer read 6600 W', body: 'Dryer now reads 6600 W.' }, 'a later reading over the limit is not called under it');
  assert.equal(circuitOverloadEndNotice(a, panel(null))?.body, 'Dryer is not read now. Not read as under the limit.');
  assert.equal(circuitOverloadEndNotice(a, {})?.body, 'Circuit 3 is not read now. Not read as under the limit.');
  assert.equal(circuitOverloadEndNotice({ id: 'circuit-overload-3-PANEXXX00XXX0002', title: a.title }, panel(0, 'PANEXXX00XXX0002'))?.prefix, 'Ended', 'a second panel, by the serial in its id');
  assert.equal(readingEndNotice({ id: 'shp2-pool-out', title: 'x' }, panel(0)), null);
});
