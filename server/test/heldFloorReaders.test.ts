/**
 * v1.227.0 — WHILE THE NIGHT CHARGE HOLDS THE RESERVE RAISED, EVERY PROJECTION IS MEASURED AGAINST THE OWNER'S FLOOR.
 *
 * The runway has read the owner's floor since v1.115.0. The day forecast and its alerts, the dispatch plan, the recommender and the lighting posture
 * read the panel's own reserve, which under a raise is the add-on's instruction: for the hours of a hold the forecast card said "Reserve floor 50%"
 * and "Tight" beside a runway card that keeps 16 %.
 *
 * And what is published of a write (posture, floor, hold) starts at the reading that shows it, also where the cloud's confirmation was lost: the tick
 * that adopts such a write comes up to a minute after that reading. scripts/mutate-hold-faults.mjs.
 *
 * The clock is node:test's mocked Date. Test serials are placeholders.
 */
import { test, beforeEach, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeRecorderStub } from './helpers/recorderStub.js';
import type { DayForecast } from '../src/analytics.js';
import {
  asReadByPanel, attemptAdoptable, chargeWriteHold, decideActuation, emptyActuationState, isReserveArbitrageRaised, ownerFloorOr, ownerReserveFloorPct,
  recordInForce, resetOwnerReserveFloorPct, setOwnerReserveFloorPct, type NightActuationState,
} from '../src/nightChargeActuator.js';

const { computeDispatchPlan, computeForecastAlerts, forecastDayAlerts, getDayForecast, resetForecastAlertsCache, resetForecastCachesForTesting, resetWorkerReportCaches } = await import('../src/analytics.js');
const { setWeatherCacheForTesting, clearWeatherTestOverride } = await import('../src/weather.js');

type Any = any;
const H = 3_600_000;
const PANEL = 'PANEXXX00XXX0001';
const T0 = Date.UTC(2027, 0, 5, 17, 5); // Tue 2027-01-05 10:05 in Phoenix, five minutes into a daytime hold

beforeEach(() => resetOwnerReserveFloorPct());

const panel = (pct: number, reserve: number | null): Any => ({
  [PANEL]: {
    sn: PANEL, deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: T0, lastQuotaAtMs: T0,
    projection: {
      kind: 'shp2', backupBatPercent: pct, backupFullCapWh: 92_160, backupRemainWh: Math.round(921.6 * pct), backupReserveSoc: reserve,
      circuits: [{ ch: 1, watts: 1800 }], pairedCircuits: [], sources: [], sourceWatts: [],
    },
  },
});
const series = (w: number, slope = 0) => Array.from({ length: 72 }, (_, k) => ({ ts: T0 - (72 - k) * H, value: w + slope * k }));
const history = makeRecorderStub({
  query: (_sn: string, metric: string) => (metric === 'panel_load' ? series(1800)
    : metric === 'backup_pct' ? Array.from({ length: 13 }, (_, i) => ({ ts: T0 - (12 - i) * 900_000, value: 70 - i })) : []),
  queryMulti: (_sn: string, metrics: string[]) => new Map(metrics.map((m) => [m, []])),
  listMetrics: () => [],
} as Any);
const fresh = (t: TestContext) => {
  t.mock.timers.enable({ apis: ['Date'], now: T0 });
  const cold = () => { resetForecastCachesForTesting(); resetWorkerReportCaches(); resetForecastAlertsCache(); };
  cold(); setWeatherCacheForTesting(null);
  t.after(() => { clearWeatherTestOverride(); cold(); });
  return cold;
};

/** A write as the actuator leaves it: the reserve raised from `prior` to `target`, the cloud's answer on record or lost. */
const write = (over: Partial<NightActuationState> = {}): NightActuationState => ({
  ...emptyActuationState(), day: '2027-01-05', targetPct: 50, windowStartMs: T0 - 5 * 60_000, windowEndMs: T0 + 5 * H - 5 * 60_000,
  announcedAtMs: T0 - 12 * H, applyAttemptedAtMs: T0 - 4 * 60_000, applyLastAttemptMs: T0 - 4 * 60_000, attemptBaselinePct: 16, ...over,
});
const confirmed = write({ appliedAtMs: T0 - 4 * 60_000, priorReservePct: 16 });

test('★★★ a write whose confirmation was lost is ours from the reading that shows it, not from the tick that adopts it', () => {
  const lost = write();
  assert.equal(decideActuation(lost, T0, { mode: 'auto', writeReady: true, currentReservePct: 50, reserveReadAtMs: T0, socCoherent: true, vitalsRed: false, gridPresent: true }).kind, 'adopt', 'the control: the next tick adopts it');
  assert.equal(isReserveArbitrageRaised(lost), false, 'and until then the record alone does not say it is raised');
  const read = asReadByPanel(lost, 50, T0);
  assert.deepEqual([read.appliedAtMs, read.priorReservePct], [lost.applyAttemptedAtMs, 16], 'what the adoption stamps');
  assert.equal(isReserveArbitrageRaised(read), true, '★ the posture');
  assert.equal(ownerReserveFloorPct(lost, 50, T0), 16, "★ the owner's floor");
  assert.deepEqual([chargeWriteHold(read)?.priorPct, chargeWriteHold(read)?.targetPct], [16, 50], '★ the hold');
  assert.equal(chargeWriteHold(lost), null, 'the control: the record alone gives none');
});

test('★★ and only from that reading: any other reading, or a record that needs nothing, is left as it is', () => {
  const lost = write();
  for (const live of [16, 49, 30, null]) {
    assert.equal(asReadByPanel(lost, live, T0), lost, `a reading of ${live}`);
    assert.equal(ownerReserveFloorPct(lost, live, T0), live, 'the panel\'s own reading is the floor then');
  }
  for (const s of [emptyActuationState(), confirmed, write({ appliedAtMs: 1, revertedAtMs: 2, priorReservePct: 16 }), write({ attemptBaselinePct: null }), write({ attemptBaselinePct: 50 }), write({ applyAttemptedAtMs: null })]) {
    assert.equal(asReadByPanel(s, 50, T0), s);
    assert.equal(attemptAdoptable(s, 50, T0), false);
  }
  assert.equal(ownerReserveFloorPct({ appliedAtMs: null, revertedAtMs: null, priorReservePct: null, targetPct: 50 }, 50, T0), 50, 'a record that names no attempt');
});

test("★★★ a write the panel proved never to have landed: up to the close a reading of its target is still the write's; from the close on it is somebody's setting", () => {
  const close = T0 + 5 * H - 5 * 60_000;
  const never = write({ attemptUnlandedAtMs: T0 + 30 * 60_000 });
  const act = (s: NightActuationState, at: number) => decideActuation(s, at, { mode: 'auto', writeReady: true, currentReservePct: 50, reserveReadAtMs: at, socCoherent: true, vitalsRed: false, gridPresent: true }).kind;
  for (const [at, ours] of [[T0 + H, true], [close - 1, true], [close, false], [close + 3 * 24 * H, false]] as Array<[number, boolean]>) {
    assert.equal(attemptAdoptable(never, 50, at), ours, String(at - T0));
    assert.equal(act(never, at), ours ? 'adopt' : 'none', '★ a 50 set by hand on the Saturday was taken for the write, and set back');
    assert.equal(asReadByPanel(never, 50, at) !== never, ours);
    assert.equal(ownerReserveFloorPct(never, 50, at), ours ? 16 : 50, '★ the floor');
  }
  // One not proven either way (the panel dark since the attempt) is still told by its reading, whenever that comes.
  assert.equal(act(write(), close + 3 * H), 'adopt');
  assert.equal(attemptAdoptable(never, 50), true, 'a caller that names no time');
});

test("★★★ with night charging switched off a record speaks for the reserve only while it is still to be taken back", () => {
  const close = T0 + 5 * H - 5 * 60_000;
  const said = (s: NightActuationState, on: boolean, at: number, live: number | null) => {
    const r = recordInForce(s, on, at);
    return [isReserveArbitrageRaised(asReadByPanel(r, live, at)), ownerReserveFloorPct(r, live, at), chargeWriteHold(r)?.targetPct ?? null];
  };
  assert.deepEqual(said(confirmed, false, T0 + H, 50), [true, 16, 50], 'a raise that is being taken back is ours');
  assert.deepEqual(said(confirmed, false, close + 24 * H, 50), [true, 16, 50]);
  assert.deepEqual(said(confirmed, false, close + 24 * H + 1, 50), [false, 50, null], '★ a day after the close the reserve is whatever the panel reads: nothing ends the record any more');
  assert.deepEqual(said(confirmed, false, close + 24 * H + 1, 20), [false, 20, null]);
  assert.deepEqual(said(write({ attemptUnlandedAtMs: T0 + 30 * 60_000 }), false, T0 + H, 50), [false, 50, null], '★ a write that never landed, and a 50 set by hand after it');
  assert.deepEqual(said(confirmed, true, close + 24 * H + 1, 50), [true, 16, 50], 'the control: with the feature on the record is as it stands, and the normal tick ends it');
  assert.equal(recordInForce(confirmed, true, T0), confirmed);
});

test("★★★ ownerFloorOr: the owner's floor, else the panel's reading, else the fallback", () => {
  assert.equal(ownerFloorOr(50, 15), 50, 'nothing published');
  assert.equal(ownerFloorOr(null, 15), 15);
  assert.equal(ownerFloorOr(undefined, null), null);
  setOwnerReserveFloorPct(16);
  assert.equal(ownerFloorOr(50, 15), 16, '★ under a raise');
  assert.equal(ownerFloorOr(null, 15), 16);
});

test('★★★ the day forecast under a hold: the floor, its dip and its alerts are measured against 16, not against our 50', async (t) => {
  const cold = fresh(t);
  const held = panel(60, 50);
  const wrong = await getDayForecast(held, history, () => {}) as DayForecast;
  assert.equal(wrong.reserveSoc, 50, 'the control: nothing published, the panel\'s own reading');
  assert.ok(wrong.minProjectedSoc != null && wrong.minProjectedSoc > 0 && wrong.minProjectedSoc < 50, `the pool is projected to ${wrong.minProjectedSoc}%`);
  assert.equal(forecastDayAlerts(wrong).filter((a) => a.id === 'forecast-soc-dip').length, 1, 'the defect: "Projected battery dip below reserve"');
  cold();
  setOwnerReserveFloorPct(ownerReserveFloorPct(confirmed, 50, T0)); // what index.ts publishes on every snapshot
  const right = await getDayForecast(held, history, () => {}) as DayForecast;
  assert.equal(right.reserveSoc, 16, '★');
  assert.equal(right.minProjectedSoc, wrong.minProjectedSoc, 'the projection itself is the same');
  // The same house without the raise, as the twin.
  cold(); resetOwnerReserveFloorPct();
  const twin = await getDayForecast(panel(60, 16), history, () => {}) as DayForecast;
  assert.deepEqual(forecastDayAlerts(right).map((a) => [a.id, a.severity, a.title, a.detail]), forecastDayAlerts(twin).map((a) => [a.id, a.severity, a.title, a.detail]), '★ word for word the alerts of the house without the raise');
});

test('★★★ the runtime alert: gated and worded on the owner\'s floor', (t) => {
  fresh(t);
  const fc = (min: number): DayForecast => ({ minProjectedSoc: min } as unknown as DayForecast); // no reserve of its own: the gate's own figure decides
  const runtime = (devices: Any, min: number) => { resetForecastAlertsCache(); return computeForecastAlerts(devices, history, fc(min)).find((a) => a.id.startsWith('forecast-runtime-')); };
  assert.ok(runtime(panel(58, 50), 30), 'the defect: 58 falling to 30 "reaches" a reserve of 50');
  setOwnerReserveFloorPct(16);
  assert.equal(runtime(panel(58, 50), 30), undefined, '★ it does not reach 16');
  const real = runtime(panel(58, 50), 9);
  assert.ok(real, 'one that does is said');
  assert.match(real.detail ?? '', /the 16% reserve floor/);
  assert.doesNotMatch(real.detail ?? '', /50%/);
  assert.ok(runtime(panel(40, 50), 9), '★ and also with the pool under our raise, where the panel\'s own figure had hidden it');
});

test("★★★ the dispatch plan under a hold spends the pool to the owner's floor, as it does without the raise", (t) => {
  fresh(t);
  const horizon: Any = {
    generatedAt: T0, hasWeather: true, historyDays: 30, reserveSoc: 16, forecastPvWhNext24: 0, typicalPvWhPerDay: 0, minProjectedSoc: null, minProjectedSocTs: null,
    hours: Array.from({ length: 24 }, (_, k) => ({ ts: T0 + k * H, forecastPvW: 0, forecastLoadW: 4_000, cloudCoverPct: 0, ghiWm2: 0, projectedSocPct: null, modelled: true })),
  };
  const lowest = (reserve: number) => { resetForecastCachesForTesting(); return Math.min(...computeDispatchPlan(panel(60, reserve), horizon).hours.map((h) => h.socEndPct)); };
  const twin = lowest(16);
  assert.ok(twin < 40, `the control: without the raise the plan goes down to ${twin}%`);
  assert.ok(lowest(50) >= 50, 'the defect: our raise as its floor');
  setOwnerReserveFloorPct(16);
  assert.equal(lowest(50), twin, '★');
});

/* ══ SOURCE PINS (index.ts and mqttDiscovery.ts have no seam a unit test can drive) ══ */
test('★★ SOURCE PIN: every snapshot publishes the floor to both threads, the posture and the hold off the record as the panel reads it', () => {
  const src = (f: string) => readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src', f), 'utf8');
  const idx = src('index.ts');
  const at = idx.indexOf("store.on('change', (snap: FleetSnapshot) => {");
  const handler = idx.slice(at, idx.indexOf('\n});', at));
  for (const line of [
    'analytics.pushOwnerFloor(ownerReserveFloorPct(nightRecord(), live, Date.now()));',
    'setOwnerReserveFloorPct(ownerReserveFloorPct(nightRecord(), live, Date.now()));',
    'setReserveArbitrageRaised(effectiveArbitragePosture(nightRecord(), live, Date.now()));',
    'setChargeWriteHold(chargeWriteHold(asReadByPanel(nightRecord(), live, Date.now())));',
  ]) assert.ok(handler.includes(line), line);
  assert.ok(idx.includes('return isReserveArbitrageRaised(asReadByPanel(s, liveReservePct, nowMs)) || isRevertSettling(s, liveReservePct, nowMs);'));
  assert.ok(idx.includes('  return recordInForce(s, nightChargeEnabled, Date.now());\n'), 'and only while the record is in force');
  // Every reader of the record's floor, posture or hold in index.ts goes through it.
  for (const direct of ['ownerReserveFloorPct(nightActuationMem', 'effectiveArbitragePosture(nightActuationMem', 'chargeWriteHold(nightActuationMem', 'isReserveArbitrageRaised(nightActuationMem', 'asReadByPanel(nightActuationMem']) {
    assert.ok(!idx.includes(direct), direct);
  }
  assert.ok(idx.includes('reserveFloorPct: ownerFloorOr(sp.backupReserveSoc, MPC_RESERVE_FALLBACK_PCT)'), 'the recommender');
  assert.ok(src('mqttDiscovery.ts').includes('reservePct: ownerFloorOr(shp2?.projection.backupReserveSoc, null)'), 'the lighting posture');
  assert.ok(src('../../web/src/cards/ForecastCard.tsx').includes('<Tile label="Reserve floor" value={fmtPct(fc!.reserveSoc, 0)} sub="kept for an outage" />'), 'the card names it for what it is: the panel may read another');
});
