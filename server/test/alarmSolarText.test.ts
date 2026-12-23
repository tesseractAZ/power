/**
 * v1.220.0 — whose solar the runway alarm counts, in the cards' words (web/src/cards forecastText.ts, cardText.ts, runwayText.ts on the
 * payload's `alarmSolar`, server analytics.ts AlarmSolar). Each state pinned to the literal text:
 *  - the panel's readings counted: one series on both forecast cards (no figure beside it), and the runway card names the
 *    slots, the day and whose records; no text says the alarm counts none of it;
 *  - not counted, with a reason: the alarm line and the runway tooltips give it;
 *  - no `alarmSolar` (an older server): every text is what it was;
 *  - the server's payload as built (panelBasisWorld) carries every field the texts read.
 * Serials are placeholders.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  countedByAlarmText, countedPanelBadge, countedPanelWords, displaySolarReason, forecastRecheckSoon, orientationNotInferredText, panelSolarCounted, soilingNotAssessedText, solarNotForecastReason, solarBadge, forecastChartCaption, modelFallbackText, learnedModelNotFittedText,
} from '../../web/src/cards/forecastText.js';
import { alarmBasisLine, forecastInfoText, forecastView } from '../../web/src/cards/cardText.js';
import {
  runwayBasisTitle, runwayDrainCaption, runwayBasisHeader, runwayPvNotEvaluated, runwayPvStat, RUNWAY_PV_NOT_COUNTED_SUB,
} from '../../web/src/cards/runwayText.js';
import { buildPanelWorld, worldDevices } from './helpers/panelBasisWorld.js';
import { panelSolarRefreshForTesting, resetForecastCachesForTesting, resetRunwayCache, resetWorkerReportCaches, resetWorkerSampleCaches } from '../src/analytics.js';
import {
  resetPanelBasisMemos, setPanelBasisConstantsPathForTesting, setPanelBasisMembershipForTesting, setPanelBasisSunForTesting, setPanelBasisVendorForTesting,
} from '../src/analytics/panelBasisInputs.js';
import { buildReport, resetReportBasisForTesting } from '../src/reports.js';
import { setWeatherCacheForTesting } from '../src/weather.js';
import type { AlarmSolar } from '../../web/src/types.js';

type Any = any;
const H = 3_600_000;
const BUILT = Date.UTC(2026, 11, 21, 19, 30);
const H0 = Date.UTC(2026, 11, 21, 20, 0);
const COUNTED: AlarmSolar = {
  basis: 'panel', why: null, whyText: null, slotsConnected: 3, slotsRead: 0, slotsCounted: 3, leftOutText: null, coresPvUnavailable: true, coresPending: false,
  asOfDay: '2026-12-21', basisDaysOld: 0, panelDays: 30, coreHours: 0, partialFit: false,
};
const REFUSED: AlarmSolar = {
  ...COUNTED, basis: 'cores', why: 'refused', whyText: "they read more solar than the plant's own energy flows account for", slotsCounted: 0,
  asOfDay: null, basisDaysOld: null, panelDays: null, coreHours: null, partialFit: null,
};
const FC: Any = {
  generatedAt: BUILT, forecastPvWhNext24: 42_000, typicalPvWhPerDay: 45_000, minProjectedSoc: 61.2, minProjectedSocTs: H0 + 18 * H,
  hours: Array.from({ length: 24 }, (_, k) => ({ ts: H0 + k * H, forecastPvW: k < 5 ? 5000 : 0, forecastLoadW: 1700, projectedSocPct: 80 - k, modelled: k < 5, cloudCoverPct: 10, ghiWm2: 400 })),
  forecastPvWhNext24Display: 42_000, typicalPvWhPerDayDisplay: 45_000, minProjectedSocDisplay: 61.2, minProjectedSocTsDisplay: H0 + 18 * H, restoredCoreCount: 0,
  pvForecastUnavailable: false, solarModelSns: [], homeDpusConnected: 3, homeDpusReporting: 0, panelSolar: null, alarmSolar: COUNTED,
};
const POLL = { lastOkAt: 1_000, nowMs: 1_000, pollMs: 60_000 };
const RUNWAY: Any = { forecastPvUsedKwh: 41.8, loadHorizonKwh: 42.5, horizonHours: 24, loadModelDegraded: false, overheadW: 520, drainEfficiency: 0.94, alarmSolar: COUNTED };
const texts = (fc: Any, wx = true) => {
  const v = forecastView<Any>(fc);
  const reason = displaySolarReason(fc);
  const o = { reason, hasWeather: wx, anyModelled: v.hours.some((h: Any) => h.modelled), restored: v.restored, panel: v.solarWords };
  return { v, reason, caption: forecastChartCaption({ ...o, reserveSoc: 16 }), info: forecastInfoText(o) };
};

test('★★★ the panel\'s readings counted: one series on the forecast cards, the badge names it, and the caption says the alarm counts it', () => {
  assert.equal(panelSolarCounted(FC), true);
  const { v, reason, caption, info } = texts(FC);
  assert.equal(reason, null, 'solar is forecast');
  assert.equal(solarBadge(reason, true, 'history only').label, 'cloud-aware');
  assert.deepEqual([v.panel, v.restored, v.alarmBeside, v.pvWh, v.typicalWh, v.minSoc], [null, false, false, 42_000, 45_000, 61.2]);
  assert.ok(v.hours.every((h: Any) => h.alarmSocPct === null), 'no dashed line');
  assert.equal(v.solarBadgeText, "Solar from 30 days of the panel's readings");
  assert.deepEqual(v.solarWords, { coreRecords: false, asOf: null, partialFit: false, counted: { slots: 3, of: 3, leftOutText: null, coresPv: 'none' } });
  assert.equal(caption, "Solar = a response model fitted on the panel's own readings of each slot's solar, applied to the Open-Meteo radiation forecast for the hours it covers, and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others; load = typical-day curve from history; SoC = the backup pool at the panel's last reading when this forecast was built, integrated forward (red dashed line marks the 16% reserve). The runway alarm counts this solar. Sharpens as more history accumulates.");
  assert.match(caption, /panel's own readings of each slot's solar/);
  assert.ok(info.endsWith(' The runway alarm counts this solar.'), info);
  for (const t of [caption, info]) assert.doesNotMatch(t, /counts none|there are none|Alarm-basis|dashed SoC line/, t);
  // No Core PV in the window: the model card has nothing to fit, and says so, not that solar is not forecast.
  assert.equal(solarNotForecastReason(FC), 'cores');
  assert.match(info, /The response model below is fitted on the connected Cores' own PV alone, and none of it is in the forecast's window\./);
});

test('★★ slots left out, Core records, an earlier day, hours that miss a slot, a Core read again: each is said', () => {
  const POOL = "the panel's battery pool is too small for every connected Core's battery, so one may be out of it";
  const a: AlarmSolar = { ...COUNTED, slotsCounted: 2, leftOutText: POOL, slotsRead: 1, coresPvUnavailable: false, coreHours: 40, panelDays: 12, asOfDay: '2026-12-19', basisDaysOld: 2, partialFit: true };
  const { v, caption, info } = texts({ ...FC, alarmSolar: a });
  assert.equal(v.solarBadgeText, countedPanelBadge(a));
  assert.match(v.solarBadgeText!, /12 days of the panel's readings/);
  assert.match(v.solarBadgeText!, / · 2 of 3 slots counted/);
  assert.match(v.solarBadgeText!, /Dec 19/);
  const said = `This is the solar of 2 of the panel's 3 connected slots (${POOL}), and the runway alarm counts the same.`;
  assert.equal(countedByAlarmText({ slots: 2, of: 3, leftOutText: POOL, coresPv: 'read' }), said);
  assert.ok(caption.includes(said), caption);
  assert.ok(info.endsWith(said), info);
  // The day is the last accepted basis's: a later one may have been built on a fresh reading and refused.
  assert.match(info, /over the 30 days before Dec 19, the day of the newest check they passed, on days/);
  assert.doesNotMatch(info, /when this basis was last built/);
  assert.match(info, /can read low/);
  assert.match(info, /The response model below is fitted only on PV recorded by the Cores the add-on has read since it started\./);
  assert.equal(solarNotForecastReason({ ...FC, alarmSolar: a }), null, 'the Cores\' own PV is in the window');
  assert.equal(countedPanelWords(REFUSED), null);
  assert.equal(countedPanelWords(undefined), null);
});

test('★★★ a restart with the Cores dark for some days: their records are in the window, none has been read, and the model card says that', () => {
  const a: AlarmSolar = { ...COUNTED, coresPvUnavailable: false, coreHours: 1296, panelDays: 12 };
  const fc = { ...FC, alarmSolar: a };
  const { info } = texts(fc);
  assert.match(info, /from a slot's Core's own records where they cover an hour\. The response model below uses only the Cores the add-on has read since it started, and it has read none\./);
  assert.doesNotMatch(info, /none of it is in the forecast's window/);
  assert.equal(solarNotForecastReason(fc), null);
  const shown = { anyModelled: true, hasWeather: true, coreRecords: true };
  const fitted = learnedModelNotFittedText(null, 0, shown)!;
  assert.match(fitted, /^Not fitted — no hour of PV recorded by the Cores the add-on has read since it started is paired with sunlight data\. The forecast above uses a response fitted on the panel's readings/);
  assert.match(modelFallbackText(null, shown), /^No response model from the Cores the add-on has read since it started: .* The forecast above uses a response fitted on the panel's readings/);
  assert.equal(learnedModelNotFittedText(null, 12, shown), null, 'a fitted model keeps its own line');
  assert.equal(learnedModelNotFittedText(null, 0), null);
  assert.match(modelFallbackText(null), /^Not enough recorded PV paired/);
  assert.ok(runwayBasisHeader({ ...RUNWAY, alarmSolar: a }, null).endsWith(" from the panel's readings and the Cores' records"));
});

test('★★ no series beside the figures: the cards still say why the panel\'s readings are not counted', () => {
  const pending = { ...REFUSED, why: 'pending', whyText: 'the add-on has not finished checking them since it started' };
  const fc = { ...FC, pvForecastUnavailable: true, alarmSolar: pending };
  const { v } = texts(fc);
  assert.equal(v.alarmBeside, false);
  assert.equal(v.notCountedText, "The panel's own solar readings are not counted: the add-on has not finished checking them since it started");
  assert.equal(texts(FC).v.notCountedText, null);
  assert.equal(texts({ ...FC, alarmSolar: undefined }).v.notCountedText, null, 'an older server');
  // Beside a restored basis the alarm line says it.
  assert.equal(texts({ ...FC, restoredCoreCount: 2, hoursDisplay: FC.hours, alarmSolar: pending }).v.notCountedText, null);
  // Source pins: both cards print it, the coverage badge stands down for a counted panel, and a pending forecast is asked again.
  const card = readFileSync(new URL('../../web/src/cards/ForecastCard.tsx', import.meta.url), 'utf8');
  assert.match(card, /\{view!\.notCountedText && <div/);
  assert.match(card, /\{fc && !panelSolarCounted\(fc\) && fc\.homeDpusCoveragePartial/);
  assert.match(card, /recheck = forecastRecheckSoon\(next\);/);
  assert.match(readFileSync(new URL('../../web/src/cards/ForecastDetail.tsx', import.meta.url), 'utf8'), /\{view\.notCountedText && <div/);
});

test('★★★ the runway counted on the panel\'s readings: a figure, never "not counted", whatever the forecast poll says', () => {
  for (const fc of [FC, null, { ...FC, alarmSolar: REFUSED, pvForecastUnavailable: true }]) for (const lastOkAt of [1_000, null]) {
    assert.equal(runwayPvNotEvaluated(fc, RUNWAY, { ...POLL, lastOkAt }), null);
    assert.equal(runwayPvNotEvaluated(fc, { ...RUNWAY, forecastPvUsedKwh: 0 }, { ...POLL, lastOkAt }), null, 'a forecast of none is a figure too');
  }
  assert.equal(runwayPvStat(RUNWAY, null).value, runwayPvStat({ ...RUNWAY, alarmSolar: undefined }, null).value);
  assert.ok(runwayBasisHeader(RUNWAY, null).endsWith(" + next-24h forecast PV from the panel's readings"), runwayBasisHeader(RUNWAY, null));
  assert.ok(runwayBasisTitle(null, COUNTED).includes("PV: the next-24 h forecast, from the panel's own solar readings."), runwayBasisTitle(null, COUNTED));
  const some: AlarmSolar = { ...COUNTED, slotsCounted: 2, leftOutText: 'a slot changed', coreHours: 12, asOfDay: '2026-12-19', basisDaysOld: 2 };
  assert.ok(runwayDrainCaption({ ...RUNWAY, alarmSolar: some }, null).includes(
    " The solar counted comes from the panel's own solar readings and the Cores' own records on 2 of its 3 connected slots (a slot changed), as of "), runwayDrainCaption({ ...RUNWAY, alarmSolar: some }, null));
});

test('★★★ not counted: the reason, on the runway card and beside the forecast; the state is the runway\'s own, not the forecast poll\'s', () => {
  const none = { ...RUNWAY, forecastPvUsedKwh: 0, alarmSolar: REFUSED };
  assert.equal(runwayPvNotEvaluated(FC, none, POLL), 'not-counted', 'the forecast poll shows the counted series of a minute ago');
  assert.equal(runwayPvStat(none, 'not-counted').sub, RUNWAY_PV_NOT_COUNTED_SUB);
  const reason = "the add-on has read no panel-wired Core since it started, and the panel's own solar readings are not counted (they read more solar than the plant's own energy flows account for)";
  assert.ok(runwayBasisTitle('not-counted', REFUSED).includes(`PV: none counted — ${reason}; the projection assumes no solar.`), runwayBasisTitle('not-counted', REFUSED));
  assert.ok(runwayDrainCaption(none, 'not-counted').includes(` No solar counted: ${reason}. The projection assumes no solar.`), runwayDrainCaption(none, 'not-counted'));
  // One Core read, with solar of its own: a figure, with what it leaves out.
  const one = { ...RUNWAY, forecastPvUsedKwh: 14.1, alarmSolar: { ...REFUSED, slotsRead: 1, coresPvUnavailable: false } };
  assert.equal(runwayPvNotEvaluated(null, one, POLL), null);
  assert.ok(runwayDrainCaption(one, null).includes(" The solar counted is the Cores' own; the panel's own solar readings are not counted (they read more"), runwayDrainCaption(one, null));
  // Cores read, with no PV history.
  assert.equal(runwayPvNotEvaluated(null, { ...none, alarmSolar: { ...REFUSED, slotsRead: 3 } }, POLL), 'no-data');
  assert.equal(runwayPvNotEvaluated(null, { ...none, alarmSolar: { ...REFUSED, slotsRead: 3, coresPvUnavailable: false } }, POLL), null, 'Cores read that forecast no sun: 0 kWh is the figure');
  const alarm = { pvWh: 0, minSoc: 22.7, minSocTs: null };
  const line = 'Runway alarm basis (panel-wired Cores the add-on has read since it started): 0.0 kWh solar, low 22.7%';
  assert.equal(alarmBasisLine(alarm, REFUSED), `${line}. The panel's own solar readings are not counted: they read more solar than the plant's own energy flows account for`);
  assert.equal(alarmBasisLine(alarm, { ...REFUSED, why: null, whyText: null }), line);
  assert.equal(alarmBasisLine(alarm), line, 'an older server');
});

test('★★★ no alarmSolar (an older server): the runway\'s texts are what they were', () => {
  const old = { ...RUNWAY, alarmSolar: undefined };
  assert.ok(runwayBasisHeader(old, null).endsWith(' + next-24h forecast PV'));
  assert.equal(runwayBasisTitle(null), runwayBasisTitle(null, undefined));
  assert.doesNotMatch(runwayBasisTitle('not-counted') + runwayDrainCaption(old, null) + runwayDrainCaption(old, 'not-counted'), /panel's own solar readings|from the panel/);
  // The forecast poll answers for it, as before.
  const dark = { ...FC, alarmSolar: undefined, pvForecastUnavailable: true };
  assert.equal(runwayPvNotEvaluated(dark, { ...old, forecastPvUsedKwh: 0 }, POLL), runwayPvNotEvaluated(dark, { forecastPvUsedKwh: 0 }, POLL));
});

/* ── the server's own payload ────────────────────────────────────────────────────────────────── */

const reset = (): void => {
  resetForecastCachesForTesting(); resetWorkerReportCaches(); resetWorkerSampleCaches(); resetPanelBasisMemos(); resetRunwayCache(); resetReportBasisForTesting();
};
beforeEach(() => { reset(); setPanelBasisConstantsPathForTesting(null); });
test('★★★ the cards ask again in a minute while the forecast waits for a basis or says the alarm counts the panel\'s solar, and only then', () => {
  assert.equal(forecastRecheckSoon({ homeBasisPending: true, alarmSolar: { basis: 'cores' } }), true);
  assert.equal(forecastRecheckSoon({ alarmSolar: { basis: 'panel' } }), true, 'the alarm can stop counting it from one minute to the next');
  assert.equal(forecastRecheckSoon({ homeBasisPending: false, alarmSolar: { basis: 'cores' } }), false);
  assert.equal(forecastRecheckSoon({}), false, 'an older server');
  for (const [card, alive] of [['ForecastCard', '!cancelled'], ['ForecastDetail', 'live']] as const) {
    const src = readFileSync(new URL(`../../web/src/cards/${card}.tsx`, import.meta.url), 'utf8');
    assert.ok(src.includes('recheck = forecastRecheckSoon(next);'), card);
    assert.ok(src.includes(`window.clearTimeout(soon);\n        if (${alive} && recheck) soon = window.setTimeout(load, 60_000);`), card);
    assert.ok(src.includes('window.clearInterval(t);\n      window.clearTimeout(soon);'), `${card} stops on unmount`);
  }
});

test('★★ orientation and soiling under the panel\'s solar, none of the Cores\' own in the window: they name whose PV they read', () => {
  const panel = { anyModelled: true, hasWeather: true, coreRecords: false };
  assert.equal(orientationNotInferredText(null, panel), 'Not inferred — array orientation is inferred from PV recorded by the Cores the add-on has read since it started.');
  assert.equal(soilingNotAssessedText(null, panel), 'Not assessed — soiling needs at least 6 clear-sky days of PV from each of two or more Cores the add-on has read since it started.');
  assert.equal(orientationNotInferredText(null), 'Not enough recorded PV yet to infer array orientation.');
  assert.equal(soilingNotAssessedText(null), 'Needs at least 6 clear-sky days of recorded history to assess panel soiling.');
});

afterEach(async () => {
  // Bounded: a test that failed while a build was held must fail, not hang the file.
  await Promise.race([panelSolarRefreshForTesting(), new Promise<void>((r) => { setTimeout(r, 10_000).unref(); })]);
  setPanelBasisMembershipForTesting(undefined); setPanelBasisVendorForTesting(undefined); setPanelBasisSunForTesting(undefined); setPanelBasisConstantsPathForTesting(undefined);
  setWeatherCacheForTesting(null as Any);
});

test('★★★ the payloads GET /api/forecast and /api/runway send carry every field the texts read, pending and counted, and no serial', async () => {
  const now = Date.now();
  const world = buildPanelWorld({ now, startDays: 60, darkFromDays: [31, 31, 31] });
  setPanelBasisMembershipForTesting(world.membership); setPanelBasisVendorForTesting(world.vendor); setPanelBasisSunForTesting(world.sun);
  setWeatherCacheForTesting(world.weather(now) as Any);
  const ctx: Any = { recorder: world.recorder, snapshot: { generatedAt: now, devices: worldDevices({ now }) }, log: () => {} };
  const FIELDS = Object.keys(COUNTED);
  for (const want of ['pending', null]) {
    const fc = JSON.parse(JSON.stringify(await buildReport('forecastCards', ctx))) as Any;
    const r = JSON.parse(JSON.stringify(await buildReport('runway', ctx))) as Any;
    for (const x of [fc, r]) {
      assert.equal(x.alarmSolar.why, want);
      for (const k of FIELDS) assert.ok(k in x.alarmSolar, k);
      assert.doesNotMatch(JSON.stringify(x.alarmSolar), /XXX/);
    }
    if (want === 'pending') {
      const v = forecastView<Any>(fc);
      assert.equal(v.solarBadgeText, null);
      assert.equal(runwayPvNotEvaluated(null, r, POLL), 'not-counted');
      assert.ok(runwayDrainCaption(r, 'not-counted').includes('not counted (the add-on has not finished checking them since it started)'));
      await panelSolarRefreshForTesting();
    } else {
      assert.equal(texts(fc).v.solarBadgeText, "Solar from 30 days of the panel's readings");
      assert.ok(r.forecastPvUsedKwh > 5);
      assert.equal(runwayPvNotEvaluated(null, r, POLL), null);
    }
  }
});
