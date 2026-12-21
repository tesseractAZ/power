/**
 * v1.218.0 — the forecast cards' words on the PANEL DISPLAY BASIS (GET /api/forecast `panelSolar`): web/src/cards
 * forecastText.ts (panelSolarShown, displaySolarReason, panelSolarBadge, panelWords, panelForecastSentence, the caption
 * and the Solar tab's model-card lines), cardText.ts (forecastView, forecastInfoText, alarmBasisLine) and runwayText.ts
 * (runwayPvNotEvaluated).
 *
 * Every state the decisions name, each pinned to the literal text:
 *  - panelSolar absent (an older server), null, from another build or over other hours: every string is today's;
 *  - present, with weather and a modelled hour, with weather and no modelled hour, with no weather;
 *  - a slot's Core's own records in it, a slot with no reading, a basis last built on an earlier day (no fresh panel
 *    reading since), a response fitted on hours that miss a slot;
 *  - a Core returned (solarModelSns not empty), PV history back (pvForecastUnavailable false), the restored basis:
 *    not shown.
 * The texts are read the way the cards read them (ForecastCard.tsx, ForecastDetail.tsx; pinned by source below).
 * Serials are placeholders.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  solarNotForecastReason, displaySolarReason, panelSolarShown, panelSolarBadge, panelBasisAsOf, panelWords, panelForecastSentence, solarBadge,
  typicalSolarSub, forecastChartCaption, forecastTakeaway, forecastRuntimeNote, modelFallbackText,
  learnedModelNotFittedText, orientationNotInferredText, soilingNotAssessedText, hourSourceBadge,
} from '../../web/src/cards/forecastText.js';
import { forecastView, forecastInfoText, alarmBasisLine, restoredSolarBadge } from '../../web/src/cards/cardText.js';
import { forecastChartRows, anyModelledHour } from '../../web/src/cards/forecastChart.js';
import { runwayPvNotEvaluated, runwayPvStat, RUNWAY_PV_NOT_COUNTED_SUB } from '../../web/src/cards/runwayText.js';

type Any = any;
const H = 3_600_000;
/** Built Wed 2026-12-16 19:30 MST; the first row is stamped 20:00 MST. */
const BUILT = Date.UTC(2026, 11, 17, 2, 30);
const H0 = Date.UTC(2026, 11, 17, 3, 0);
const HOURS = Array.from({ length: 24 }, (_, k) => ({
  ts: H0 + k * H, forecastPvW: 0, forecastLoadW: 1800, projectedSocPct: Math.max(0, 47.5 - 2.5 * k), modelled: false,
  cloudCoverPct: 20, ghiWm2: k >= 10 && k <= 20 ? 500 : 0,
}));
/** The alarm basis in the real state: no Core counted, no Core PV in the window (the v1.216.7 capture's fields). */
const FC: Any = {
  generatedAt: BUILT, hours: HOURS, forecastPvWhNext24: 0, typicalPvWhPerDay: 0, minProjectedSoc: 0, minProjectedSocTs: H0 + 21 * H,
  pvForecastUnavailable: true, solarModelSns: [], homeDpusConnected: 3, homeDpusReporting: 0, restoredCoreCount: 0,
};
const PANEL: Any = {
  forecastTs: BUILT, basisBuiltAt: BUILT - 600_000, asOfDay: '2026-12-16', basisDaysOld: 0, pvWhNext24: 44_308, typicalPvWhPerDay: 48_139,
  typicalPvCurveWhPerHour: new Array(24).fill(2000),
  hours: HOURS.map((h, k) => ({ ts: h.ts, forecastPvW: k >= 10 && k <= 20 ? 4000 : 0, projectedSocPct: 40 - k / 2, modelled: k >= 11 && k <= 20 })),
  minProjectedSoc: 22.1, minProjectedSocTs: H0 + 11 * H, pairCount: 700, panelDays: 30, panelHours: 1080, coreHours: 0,
  slotsConnected: 3, slotsWithReadings: 3, fit: { usedFullCoverageOnly: true, fullHours: 720, unionHours: 720 },
};
const unmodelled = { ...PANEL, hours: PANEL.hours.map((h: Any) => ({ ...h, modelled: false })) };
/** forecastView on a payload of these hours. */
const fv = (fc: Any) => forecastView<(typeof HOURS)[number]>(fc);

/** Every served string of the two forecast cards and the runway's PV tile, read as the cards read them. */
function texts(fc: Any, hasWeather: boolean) {
  const v = fv(fc);
  const reason = displaySolarReason(fc);
  const anyModelled = anyModelledHour(v.hours);
  const panel = v.panel ? panelWords(v.panel as Any) : null;
  const panelShown = panel ? { anyModelled, hasWeather, coreRecords: panel.coreRecords } : null;
  const modelReason = solarNotForecastReason(fc);
  const pvReason = runwayPvNotEvaluated(fc, { forecastPvUsedKwh: 0 }, { lastOkAt: 1_000, nowMs: 1_000, pollMs: 60_000 });
  return {
    badge: solarBadge(reason, hasWeather, 'history only').label,
    detailBadge: solarBadge(reason, hasWeather, 'typical-day fallback').label,
    basisBadge: v.restored ? restoredSolarBadge(v.restoredCores, v.pending) : v.panel ? panelSolarBadge(v.panel) : null,
    pv: v.pvWh,
    typical: typicalSolarSub(v.typicalWh, reason),
    low: v.minSoc,
    alarmLine: v.alarmBeside ? alarmBasisLine(v.alarm) : null,
    caption: forecastChartCaption({ reason, hasWeather, anyModelled, reserveSoc: 16, restored: v.restored, panel }),
    info: forecastInfoText({ reason, hasWeather, anyModelled, restored: v.restored, panel }),
    takeaway: forecastTakeaway(v.pvWh, 43_200, reason),
    runtime: forecastRuntimeNote({ minSoc: v.minSoc, reserveSoc: 16, solarReason: reason, lowAt: null, timing: 'at', windowHours: 24 }),
    sources: v.hours.map((h: Any) => hourSourceBadge(reason == null, h.modelled).label).join(''),
    fallback: modelFallbackText(modelReason, panelShown),
    notFitted: learnedModelNotFittedText(modelReason, 0, panelShown),
    orientation: orientationNotInferredText(modelReason, panelShown),
    soiling: soilingNotAssessedText(modelReason, panelShown),
    runwayPv: runwayPvStat({ forecastPvUsedKwh: 0, loadHorizonKwh: 43.2 }, pvReason).sub,
    chartSolar: forecastChartRows(v.hours, 0, reason == null).some((r) => 'forecastPvW' in r),
  };
}

/** Today's strings in the real state (v1.216.7, no panel basis). */
const TODAY = {
  badge: 'solar not forecast',
  detailBadge: 'solar not forecast',
  basisBadge: null,
  pv: null,
  typical: 'not evaluated · Cores not reporting',
  low: 0,
  alarmLine: null,
  caption: 'Solar not forecast — no Core PV history (Cores not reporting); load = typical-day curve from history; SoC = current backup pool integrated forward with no solar (red dashed line marks the 16% reserve).',
  info: 'Open-Meteo supplies an hourly cloud-cover and solar-radiation (GHI) forecast for your location. Solar not forecast — no Core PV history (Cores not reporting): no PV is projected, and the SoC track assumes no solar. The SoC track — the runtime forecast — integrates the typical-day load curve alone.',
  takeaway: 'Solar not forecast — no Core PV history (Cores not reporting); 43.2 kWh load over the next 24 h, projected with no solar.',
  runtime: 'With no solar counted — the backup pool is projected to fall to 0.0%, below the 16% reserve floor.',
  sources: 'none'.repeat(24),
  fallback: 'Solar not forecast — no Core PV history (Cores not reporting): there is no response model and no typical-day curve to fall back to.',
  notFitted: 'Not evaluated · Cores not reporting — no hour of PV is paired with sunlight data, so no response is fitted.',
  orientation: 'Not evaluated · Cores not reporting — array orientation is inferred from recorded PV.',
  soiling: 'Not evaluated · Cores not reporting — soiling is assessed from recorded PV on clear-sky days.',
  runwayPv: 'not evaluated · Cores not reporting',
  chartSolar: false,
};

/* ── absent, null, another build: today's strings ───────────────────────────────────────────── */

test('★★★ no panel basis (an older server, null, another build, other hours): every string is today\'s', () => {
  assert.deepEqual(texts(FC, true), TODAY, 'an older server: no panelSolar key');
  for (const [name, fc] of Object.entries({
    null: { ...FC, panelSolar: null },
    'another build': { ...FC, panelSolar: { ...PANEL, forecastTs: BUILT - 1_800_000 } },
    'no build time on the forecast': { ...FC, generatedAt: undefined, panelSolar: PANEL },
    'one hour fewer': { ...FC, panelSolar: { ...PANEL, hours: PANEL.hours.slice(1) } },
    'the last hour missing': { ...FC, panelSolar: { ...PANEL, hours: PANEL.hours.slice(0, -1) } },
    'one hour more': { ...FC, panelSolar: { ...PANEL, hours: [...PANEL.hours, { ...PANEL.hours[23], ts: PANEL.hours[23].ts + H }] } },
    'an hour moved': { ...FC, panelSolar: { ...PANEL, hours: PANEL.hours.map((h: Any, k: number) => (k === 5 ? { ...h, ts: h.ts + 60_000 } : h)) } },
    'no hours': { ...FC, hours: [], panelSolar: { ...PANEL, hours: [] } },
  })) {
    const t = texts(fc, true);
    if (name === 'no hours') {
      assert.equal(panelSolarShown(fc), false, name);
      continue;
    }
    assert.deepEqual(t, TODAY, name);
    assert.equal(panelSolarShown(fc), false, name);
    assert.equal(fv(fc).panel, null, name);
    assert.equal(fv(fc).alarmBeside, false, name);
  }
});

/* ── shown ───────────────────────────────────────────────────────────────────────────────────── */

const PANEL_LINE = 'Runway alarm basis (panel-wired Cores the add-on has read since it started): 0.0 kWh solar, low 0.0%';
const INFO_SOURCE = "The solar here is rebuilt from the panel's own readings of each slot's solar over the last 30 days, on days that passed the add-on's checks, among them a 7-day energy balance and a daily solar total. The response model below is fitted on the connected Cores' own PV alone, and none of it is in the forecast's window.";
const DASHED = "The dashed SoC line is the runway alarm's: it counts solar only from the panel-wired Cores the add-on has read since it started, and there are none. Sharpens as more history accumulates.";
const SHOWN_COMMON = {
  basisBadge: "Solar from 30 days of the panel's readings",
  pv: 44_308,
  typical: 'typical 48.1 kWh/day',
  low: 22.1,
  alarmLine: PANEL_LINE,
  takeaway: '≈44.3 kWh solar vs 43.2 kWh load over the next 24 h.',
  runtime: 'The backup pool does not fall below the 16% reserve floor across the 24-hour window — projected low of 22.1%.',
  orientation: "Not evaluated · Cores not reporting — array orientation is inferred from the Cores' own recorded PV.",
  soiling: "Not evaluated · Cores not reporting — soiling is assessed from the Cores' own recorded PV on clear-sky days.",
  runwayPv: RUNWAY_PV_NOT_COUNTED_SUB,
  chartSolar: true,
};

test('★★★ shown, with weather and a modelled hour', () => {
  const fc = { ...FC, panelSolar: PANEL };
  assert.equal(panelSolarShown(fc), true);
  assert.equal(displaySolarReason(fc), null, 'solar is forecast on the cards');
  assert.equal(solarNotForecastReason(fc), 'cores', 'solarNotForecastReason keeps its meaning (no Core PV)');
  const model = 'The forecast above uses a response fitted on the panel\'s readings for the hours marked "model", and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others.';
  assert.deepEqual(texts(fc, true), {
    ...SHOWN_COMMON,
    badge: 'cloud-aware',
    detailBadge: 'cloud-aware',
    caption: "Solar = a response model fitted on the panel's own readings of each slot's solar, applied to the Open-Meteo radiation forecast for the hours it covers, and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others; load = typical-day curve from history; SoC = the backup pool at the panel's last reading when this forecast was built, integrated forward (red dashed line marks the 16% reserve). " + DASHED,
    info: `Open-Meteo supplies an hourly cloud-cover and solar-radiation (GHI) forecast for your location. ${INFO_SOURCE} Each hour the Source column marks "model" has its GHI run through a response fitted on those readings, not the model below; every other hour's PV is based on the typical-day production of those readings, scaled by the cloud forecast where it covers the hour. That PV is integrated against the typical-day load curve into a battery SoC track. The runway alarm counts none of it: its own SoC track is the Alarm-basis SoC column.`,
    sources: PANEL.hours.map((h: Any) => (h.modelled ? 'model' : 'typical')).join(''),
    fallback: `No response model from the connected Cores' own PV: none of it is in the forecast's window. ${model}`,
    notFitted: `Not evaluated · Cores not reporting — no hour of the Cores' own PV is paired with sunlight data, so this model is not fitted. ${model}`,
  });
  assert.equal(panelForecastSentence({ anyModelled: true, hasWeather: true, coreRecords: false }), model);
});

test('★★★ shown, with weather and NO modelled hour: no fitted response is claimed', () => {
  const fc = { ...FC, panelSolar: unmodelled };
  const model = "The forecast above uses the typical-day production of the panel's readings, scaled by the cloud forecast where it covers the hour.";
  const t = texts(fc, true);
  assert.deepEqual(t, {
    ...SHOWN_COMMON,
    badge: 'cloud-aware',
    detailBadge: 'cloud-aware',
    caption: "Solar = the typical-day production of the panel's own readings of each slot's solar, scaled by the Open-Meteo cloud forecast where it covers the hour; load = typical-day curve from history; SoC = the backup pool at the panel's last reading when this forecast was built, integrated forward (red dashed line marks the 16% reserve). " + DASHED,
    info: `Open-Meteo supplies an hourly cloud-cover and solar-radiation (GHI) forecast for your location. ${INFO_SOURCE} No hour here was projected by a fitted response: each hour's PV is based on the typical-day production of those readings, scaled by the cloud forecast where it covers the hour. That PV is integrated against the typical-day load curve into a battery SoC track. The runway alarm counts none of it: its own SoC track is the Alarm-basis SoC column.`,
    sources: 'typical'.repeat(24),
    fallback: `No response model from the connected Cores' own PV: none of it is in the forecast's window. ${model}`,
    notFitted: `Not evaluated · Cores not reporting — no hour of the Cores' own PV is paired with sunlight data, so this model is not fitted. ${model}`,
  });
  for (const s of [t.caption, t.info, t.fallback, t.notFitted]) assert.doesNotMatch(s!, /response (model )?fitted on the panel|"model"/, s!);
});

test('★★★ shown, with NO weather: no cloud forecast or fitted response is claimed', () => {
  for (const p of [PANEL, unmodelled]) {
    const fc = { ...FC, panelSolar: p };
    const model = "The forecast above uses the typical-day production of the panel's readings.";
    const t = texts(fc, false);
    assert.deepEqual({ ...t, sources: undefined }, {
      ...SHOWN_COMMON,
      badge: 'history only',
      detailBadge: 'typical-day fallback',
      caption: "Solar = the typical-day production of the panel's own readings of each slot's solar; load = typical-day curve from history; SoC = the backup pool at the panel's last reading when this forecast was built, integrated forward (red dashed line marks the 16% reserve). " + DASHED,
      info: `No Open-Meteo cloud-cover or solar-radiation (GHI) forecast was on hand when this forecast was built. ${INFO_SOURCE} Each hour's PV is based on the typical-day production of those readings. That PV is integrated against the typical-day load curve into a battery SoC track. The runway alarm counts none of it: its own SoC track is the Alarm-basis SoC column.`,
      sources: undefined,
      fallback: `No response model from the connected Cores' own PV: none of it is in the forecast's window. ${model}`,
      notFitted: `Not evaluated · Cores not reporting — no hour of the Cores' own PV is paired with sunlight data, so this model is not fitted. ${model}`,
    });
    for (const s of [t.caption, t.fallback, t.notFitted]) assert.doesNotMatch(s!, /cloud|fitted on the panel/, s!);
  }
});

test('★★ a slot\'s Core\'s own records in the basis, one day, and a slot with no reading: the badge, the caption, the popover and the model card say so', () => {
  const today = { asOfDay: '2026-12-16', basisDaysOld: 0 };
  assert.equal(panelSolarBadge({ ...today, panelDays: 30, coreHours: 0, slotsConnected: 3, slotsWithReadings: 3 }), "Solar from 30 days of the panel's readings");
  assert.equal(panelSolarBadge({ ...today, panelDays: 1, coreHours: 0, slotsConnected: 3, slotsWithReadings: 3 }), "Solar from 1 day of the panel's readings");
  assert.equal(panelSolarBadge({ ...today, panelDays: 12, coreHours: 40, slotsConnected: 3, slotsWithReadings: 3 }), "Solar from 12 days of the panel's readings and the Cores' own records");
  assert.equal(panelSolarBadge({ ...today, panelDays: 30, coreHours: 0, slotsConnected: 3, slotsWithReadings: 2 }), "Solar from 30 days of the panel's readings · readings from 2 of 3 slots");
  const t = texts({ ...FC, panelSolar: { ...PANEL, coreHours: 40 } }, true);
  assert.match(t.caption, /each slot's solar \(a slot's Core's own records where they cover an hour\), applied/);
  assert.match(t.info, /over the last 30 days, on days that passed the add-on's checks, among them a 7-day energy balance and a daily solar total, and from a slot's Core's own records where they cover an hour\. The response model below/);
  assert.equal(t.basisBadge, "Solar from 30 days of the panel's readings and the Cores' own records");
  // The model card's lines on the forecast above: with a modelled hour, with none, and with no weather.
  const readings = "the panel's readings (a slot's Core's own records where they cover an hour)";
  const scaled = 'scaled by the cloud forecast where it covers the hour';
  for (const [p, wx, says] of [
    [PANEL, true, `The forecast above uses a response fitted on ${readings} for the hours marked "model", and the typical-day production of those readings, ${scaled}, for the others.`],
    [unmodelled, true, `The forecast above uses the typical-day production of ${readings}, ${scaled}.`],
    [PANEL, false, `The forecast above uses the typical-day production of ${readings}.`],
  ] as Array<[Any, boolean, string]>) {
    const c = texts({ ...FC, panelSolar: { ...p, coreHours: 40 } }, wx);
    assert.equal(c.fallback, `No response model from the connected Cores' own PV: none of it is in the forecast's window. ${says}`);
    assert.equal(c.notFitted, `Not evaluated · Cores not reporting — no hour of the Cores' own PV is paired with sunlight data, so this model is not fitted. ${says}`);
  }
});

test('★★★ a basis last built on an earlier day (no fresh panel reading since): the badge and the popover name the day', () => {
  const old = { ...PANEL, asOfDay: '2026-12-14', basisDaysOld: 2, basisBuiltAt: BUILT - 2 * 24 * H };
  const t = texts({ ...FC, panelSolar: old }, true);
  const now = texts({ ...FC, panelSolar: PANEL }, true);
  assert.equal(t.basisBadge, "Solar from 30 days of the panel's readings · as of Dec 14");
  assert.ok(t.info.includes("readings of each slot's solar over the 30 days before Dec 14, when this basis was last built (it is built only on a fresh panel reading), on days that passed"), t.info);
  assert.doesNotMatch(t.info, /last 30 days/, 'its 30 days did not end today');
  assert.doesNotMatch(t.caption, /current/, 'the walk starts from the last reading, two days old here');
  // Nothing else moves, and on the forecast's own day neither says it.
  assert.deepEqual({ ...t, basisBadge: null, info: null }, { ...now, basisBadge: null, info: null });
  assert.equal(panelBasisAsOf({ asOfDay: '2026-12-16', basisDaysOld: 0 }), null);
  assert.equal(panelBasisAsOf({ asOfDay: '2026-12-15', basisDaysOld: 1 }), 'Dec 15');
  assert.equal(panelBasisAsOf({ asOfDay: '2027-01-01', basisDaysOld: 40 }), 'Jan 1', 'a site day, whatever the viewer\'s zone');
  assert.equal(panelSolarBadge({ ...old, coreHours: 40, slotsWithReadings: 2 }), "Solar from 30 days of the panel's readings and the Cores' own records · readings from 2 of 3 slots · as of Dec 14");
});

test('★★ a response fitted on hours that miss a slot: the popover says its hours can read low, only where it claims one', () => {
  const says = ' The response is fitted in part on hours when not every slot had a reading, so its hours can read low.';
  const partial = { usedFullCoverageOnly: false, fullHours: 40, unionHours: 300 };
  const t = texts({ ...FC, panelSolar: { ...PANEL, fit: partial } }, true);
  assert.ok(t.info.includes(`scaled by the cloud forecast where it covers the hour.${says} That PV is integrated`), t.info);
  assert.equal(t.info.replace(says, ''), texts({ ...FC, panelSolar: PANEL }, true).info);
  // Every slot in each fitted hour (one slot alone, or enough full hours), no fitted hour, or no weather: not said.
  for (const [p, wx] of [
    [{ ...PANEL, fit: { usedFullCoverageOnly: false, fullHours: 300, unionHours: 300 } }, true],
    [{ ...PANEL, fit: { usedFullCoverageOnly: true, fullHours: 200, unionHours: 300 } }, true],
    [{ ...unmodelled, fit: partial }, true],
    [{ ...PANEL, fit: partial }, false],
  ] as Array<[Any, boolean]>) assert.ok(!texts({ ...FC, panelSolar: p }, wx).info.includes('read low'));
  assert.deepEqual(panelWords({ ...PANEL, coreHours: 1, fit: partial }), { coreRecords: true, asOf: null, partialFit: true, counted: null });
  assert.equal(panelWords(null), null);
});

test('★★★ the panel view: its figures shown, the alarm basis beside them', () => {
  const fc = { ...FC, panelSolar: PANEL };
  const v = fv(fc);
  assert.equal(v.restored, false);
  assert.equal(v.panel, PANEL);
  assert.equal(v.alarmBeside, true);
  assert.equal(v.pvWh, 44_308);
  assert.equal(v.typicalWh, 48_139);
  assert.equal(v.minSoc, 22.1);
  assert.equal(v.minSocTs, H0 + 11 * H);
  assert.deepEqual(v.alarm, { pvWh: 0, minSoc: 0, minSocTs: H0 + 21 * H }, 'the alarm basis, untouched');
  assert.deepEqual(v.hours.map((h) => h.forecastPvW), PANEL.hours.map((h: Any) => h.forecastPvW));
  assert.deepEqual(v.hours.map((h) => h.projectedSocPct), PANEL.hours.map((h: Any) => h.projectedSocPct));
  assert.deepEqual(v.hours.map((h) => (h as Any).modelled), PANEL.hours.map((h: Any) => h.modelled));
  assert.deepEqual(v.hours.map((h) => h.alarmSocPct), HOURS.map((h) => h.projectedSocPct), 'the dashed line: the alarm SoC path');
  assert.deepEqual(v.hours.map((h) => h.alarmPvW), HOURS.map((h) => h.forecastPvW));
  assert.deepEqual(v.hours.map((h) => h.forecastLoadW), HOURS.map((h) => h.forecastLoadW), 'load from the forecast');
  const rows = forecastChartRows(v.hours, 0, true);
  assert.deepEqual(rows.map((r) => r.alarmSocPct), HOURS.map((h) => h.projectedSocPct));
  assert.deepEqual(rows.map((r) => r.forecastPvW), PANEL.hours.map((h: Any) => h.forecastPvW));
  // Not shown: the view is the alarm basis exactly as before, with no alarm path beside it.
  const off = fv(FC);
  assert.equal(off.panel, null);
  assert.equal(off.alarmBeside, false);
  assert.equal(off.pvWh, null);
  assert.equal(off.minSoc, 0);
  assert.ok(off.hours.every((h) => h.alarmSocPct === null));
});

/* ── not shown: a Core back, PV history back, the restored basis ────────────────────────────── */

test('★★★ a Core returned: not shown (the payload\'s panelSolar is ignored), strings as without it', () => {
  const back = { ...FC, solarModelSns: ['TESTSN0000000001'], homeDpusReporting: 1 };
  assert.equal(panelSolarShown({ ...back, panelSolar: PANEL }), false);
  assert.deepEqual(texts({ ...back, panelSolar: PANEL }, true), texts(back, true));
  assert.equal(solarNotForecastReason(back), 'no-data');
});

test('★★★ PV history in the window: not shown', () => {
  const pv = { ...FC, pvForecastUnavailable: false, forecastPvWhNext24: 12_000, typicalPvWhPerDay: 20_000 };
  assert.equal(panelSolarShown({ ...pv, panelSolar: PANEL }), false);
  assert.deepEqual(texts({ ...pv, panelSolar: PANEL }, true), texts(pv, true));
});

test('★★★ the restored basis wins over a panel basis', () => {
  const restored = {
    ...FC, pvForecastUnavailable: false, restoredCoreCount: 3, forecastPvWhNext24Display: 45_000, typicalPvWhPerDayDisplay: 46_000,
    hoursDisplay: HOURS.map((h) => ({ ts: h.ts, forecastPvW: 1875, projectedSocPct: 60, modelled: true })), minProjectedSocDisplay: 60, minProjectedSocTsDisplay: H0,
  };
  const v = fv({ ...restored, panelSolar: PANEL });
  assert.equal(v.restored, true);
  assert.equal(v.panel, null);
  assert.equal(v.alarmBeside, true);
  assert.equal(v.pvWh, 45_000);
  assert.deepEqual(texts({ ...restored, panelSolar: PANEL }, true), texts(restored, true));
  // No server sends both (a restored Core has PV in the window), but the view's precedence does not rest on that.
  const both = { ...restored, pvForecastUnavailable: true, panelSolar: PANEL };
  assert.equal(panelSolarShown(both), true, 'the panel basis alone would be shown');
  assert.equal(fv(both).panel, null, 'the restored basis still wins');
  assert.equal(fv(both).restored, true);
});

test('★★ the runway tile: "not counted" beside a shown panel basis, "not forecast" otherwise, nothing on a stale poll', () => {
  const poll = { lastOkAt: 1_000, nowMs: 1_000, pollMs: 60_000 };
  assert.equal(runwayPvNotEvaluated({ ...FC, panelSolar: PANEL }, { forecastPvUsedKwh: 0 }, poll), 'not-counted');
  assert.equal(runwayPvNotEvaluated(FC, { forecastPvUsedKwh: 0 }, poll), 'cores');
  assert.equal(runwayPvNotEvaluated({ ...FC, panelSolar: PANEL }, { forecastPvUsedKwh: 2.5 }, poll), null, 'a runway that counts solar');
  assert.equal(runwayPvNotEvaluated({ ...FC, panelSolar: PANEL }, { forecastPvUsedKwh: 0 }, { lastOkAt: 0, nowMs: 10 * 60_000, pollMs: 60_000 }), null);
});

test('★★ the alarm line names whose solar the alarm counts', () => {
  assert.equal(alarmBasisLine({ pvWh: 0, minSoc: 0, minSocTs: null }), PANEL_LINE);
  assert.doesNotMatch(PANEL_LINE, /reporting Cores only/);
});

test('★★ the solar tiles\' hover text (the glossary scanner sets it by label): true on every basis, naming no source', () => {
  // Read off the sources (glossary.ts needs a DOM): the terms, and the labels as the cards write them.
  const terms = new Map([...web('../glossary.ts').matchAll(/^def\('([^']+)', '([^']+)'\);$/gm)].flatMap((m) => m[1].split('|').map((k) => [k.trim(), m[2]] as const)));
  const hintFor = (label: string) => terms.get(label.toLowerCase());
  const labels = [...`${web('ForecastCard.tsx')}${web('ForecastDetail.tsx')}`.matchAll(/label="((?:Solar next|Typical solar)[^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual(labels, ['Solar next 24h', 'Solar next 24 h', 'Typical solar / day']);
  assert.deepEqual(labels.map(hintFor), [
    'Projected solar production over the next 24 hours.',
    'Projected solar production over the next 24 hours.',
    'Recorded solar production of a typical day: the average for each clock hour, added up.',
  ]);
  assert.equal(hintFor('Forecast load 24 h'), 'Projected household load from the typical-day consumption curve.');
});

/* ── the cards read them ─────────────────────────────────────────────────────────────────────── */

const web = (f: string) => readFileSync(new URL(`../../web/src/cards/${f}`, import.meta.url), 'utf8');

test('★★ the cards read the shown reason, the panel badge and the alarm basis beside the panel view', () => {
  const card = web('ForecastCard.tsx');
  assert.match(card, /const solarReason = fc \? displaySolarReason\(fc\) : null;/);
  assert.match(card, /\{view\?\.solarBadgeText && \(\s*<span className="badge badge-muted normal-case tracking-normal">\{view\.solarBadgeText\}<\/span>/);
  assert.equal((card.match(/view!\.alarmBeside && \(/g) ?? []).length, 2, 'the alarm line and the dashed SoC line');
  assert.doesNotMatch(card, /view!\.restored && \(/);
  assert.match(card, /panel: view!\.solarWords,/);
  const detail = web('ForecastDetail.tsx');
  assert.match(detail, /const solarReason = displaySolarReason\(fc\);/);
  assert.match(detail, /\{view\.alarmBeside && <div className="text-xs text-muted mt-1">\{alarmBasisLine\(view\.alarm, fc\.alarmSolar\)\}\.<\/div>\}/);
  assert.match(detail, /\{view\.alarmBeside && <Th>Alarm-basis SoC<\/Th>\}/);
  assert.match(detail, /alarmSocPct=\{view\.alarmBeside \? h\.alarmSocPct : undefined\}/);
  assert.match(detail, /\{view\.solarBadgeText && <span className="badge badge-muted">\{view\.solarBadgeText\}<\/span>\}/);
  assert.match(detail, /panel: view\.solarWords,/);
  // The model card stays the Cores' own fit: its reason is solarNotForecastReason, with the panel sentence added.
  for (const f of ['learnedModelNotFittedText(solarNotForecastReason(fc), m.pairCount, panel)', 'modelFallbackText(solarNotForecastReason(fc), panel)',
    'orientationNotInferredText(solarNotForecastReason(fc), panel)', 'soilingNotAssessedText(solarNotForecastReason(fc), panel)', '<SoilingNote fc={fc} panel={panel} />']) {
    assert.ok(detail.includes(f), f);
  }
  assert.match(detail, /const words = shownView\.solarWords;\s*const panel: PanelShown \| null = words\s*\? \{ anyModelled: anyModelledHour\(shownView\.hours\), hasWeather: fc\.hasWeather, coreRecords: words\.coreRecords \}\s*: null;/);
});
