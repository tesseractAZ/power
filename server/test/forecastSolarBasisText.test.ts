/**
 * v1.216.7 — the forecast cards' solar basis, projected-low time and chart rows (web/src/cards/forecastText.ts,
 * web/src/cards/forecastChart.ts), on the payload GET /api/forecast sent on 2026-12-15 with every Core dark
 * (fields as captured, serials synthetic) and on a payload with every Core reporting.
 *
 * Live, all at once: a 0 W "Solar" area across Wednesday's daylight under a "cloud-aware" badge and an
 * "equipment-tuned GHI response model" caption, with no model and no PV history behind it
 * (pvForecastUnavailable, pairCount 0, every hour modelled:false); a projected-SoC curve drawn about 45 min
 * early (the build-time step stamped on the next whole hour); the low as "Wed 7 PM" on the dashboard and
 * "7 PM" (no day) on the Solar tab, and as 33% on one and 32.5% on the other.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  socShiftMs, projectedLowAtMs, lowAtLabel, fmtProjectedSoc, solarNotForecastReason, coresNotReporting, solarBadge,
  solarNotForecastText, forecastChartCaption, modelFallbackText,
  projectedLowTiming, projectedLowSub, forecastRuntimeNote, projectedSocHeader,
  forecastTakeaway, noSolarInfoText, hourSourceBadge, typicalSolarSub,
} from '../../web/src/cards/forecastText.js';
import { forecastChartRows, anyModelledHour } from '../../web/src/cards/forecastChart.js';
import { forecastInfoText, forecastView } from '../../web/src/cards/cardText.js';

const H = 3_600_000;
const ZONE = 'America/Phoenix';
/** Built Tue 2026-12-15 19:45:45.130 MST; the first row is stamped 20:00 MST. */
const BUILT = Date.UTC(2026, 11, 16, 2, 45, 45, 130);
const H0 = Date.UTC(2026, 11, 16, 3, 0);
/** The capture's basis fields with every Core dark (synthetic serials where any are listed). */
const DARK = { pvForecastUnavailable: true, solarModelSns: [] as string[], homeDpusConnected: 3, homeDpusReporting: 0 };
const REPORTING = {
  pvForecastUnavailable: false,
  solarModelSns: ['TESTSN0000000001', 'TESTSN0000000002', 'TESTSN0000000005'],
  homeDpusConnected: 3,
  homeDpusReporting: 3,
};
const web = (f: string) => readFileSync(new URL(`../../web/src/cards/${f}`, import.meta.url), 'utf8');

/* ── when a projected SoC applies ─────────────────────────────────────────────────────────────── */

test('★★★ each projected SoC applies one full step after the build, not on its row stamp', () => {
  assert.equal(socShiftMs(BUILT, H0), 45 * 60_000 + 45_130, 'built 19:45:45.130, first row 20:00: 45 min 45.13 s');
  assert.equal(socShiftMs(Date.UTC(2026, 11, 16, 3, 0), H0), H, 'built on the hour: its first step ends an hour later');
  assert.equal(socShiftMs(undefined, H0), 0, 'an older payload with no build time stays on its stamp');
  assert.equal(socShiftMs(BUILT, H0 + 2 * H), 0, 'a first row not within the hour after the build stays on its stamp');
  assert.equal(socShiftMs(BUILT, undefined), 0);
});

test('★★★ the projected low is labelled with its own instant: weekday and minute, in the site zone', () => {
  const hours = [{ ts: H0 }, { ts: H0 + H }];
  // The Wed 19:00 row the server named. It is the window's LAST row, so the instant is the window's end, worded
  // "by …, the end of the 24-hour window" (projectedLowTiming, below), not as a low point.
  const lowRowTs = H0 + 23 * H;
  assert.equal(projectedLowAtMs(lowRowTs, BUILT, hours), Date.UTC(2026, 11, 17, 2, 45, 45, 130), 'Wed 19:45:45 MST');
  assert.equal(projectedLowAtMs(null, BUILT, hours), null);
  assert.match(lowAtLabel(Date.UTC(2026, 11, 17, 2, 45, 45, 130), ZONE)!, /^Wed 7:45\sPM$/,
    'not "Wed 7 PM" (the hour the step starts in) and not "7 PM" (no day)');
  assert.equal(lowAtLabel(Date.UTC(2026, 11, 17, 2, 45), undefined), null, 'no zone: no time rather than the browser\'s');
});

test('★★ one rounding rule for the projected low on both cards: one decimal', () => {
  assert.equal(fmtProjectedSoc(32.5), '32.5%', 'the dashboard printed 33% for this');
  assert.equal(fmtProjectedSoc(15.6), '15.6%', 'a low just under a 16% floor no longer rounds up onto it');
  assert.equal(fmtProjectedSoc(77), '77.0%');
  assert.equal(fmtProjectedSoc(null), '—');
});

/* ── v1.216.7 (review) — how the low's time is worded: a low point, the window's end, or the 0% clamp ─────────────── */

/** The 2026-12-15 capture's 24 rows (stamped 20:00 MST on), built 19:45:45 MST. */
const DAY = Array.from({ length: 24 }, (_, k) => ({ ts: H0 + k * H }));
const LAST = H0 + 23 * H;
const label = (ms: number | null) => lowAtLabel(ms, ZONE)!.replace(/\s/g, ' ');

test('★★★ a low on the window\'s LAST row is the end of the window, not a low point (the live capture: falling every hour)', () => {
  assert.equal(projectedLowTiming(31.0, LAST, BUILT, DAY), 'window-end');
  const at = label(projectedLowAtMs(LAST, BUILT, DAY));
  assert.equal(at, 'Wed 7:45 PM');
  assert.equal(projectedLowSub(at, 'window-end', DAY.length), 'by Wed 7:45 PM · end of the 24-h window',
    'the dashboard tile read "at Wed 7:45 PM" beside a runway card saying the window ended there');
  // Above the floor (the live state: 31.0% against 16%).
  assert.equal(forecastRuntimeNote({ minSoc: 31.0, reserveSoc: 16, solarReason: 'cores', lowAt: at, timing: 'window-end', windowHours: 24 }),
    'The backup pool does not fall below the 16% reserve floor across the 24-hour window — projected to fall to 31.0% by Wed 7:45 PM, the end of the window.');
  // Below the floor.
  assert.equal(forecastRuntimeNote({ minSoc: 12.4, reserveSoc: 16, solarReason: 'cores', lowAt: at, timing: 'window-end', windowHours: 24 }),
    'With no solar counted — the backup pool is projected to fall to 12.4%, below the 16% reserve floor, by Wed 7:45 PM, the end of the 24-hour window.');
});

test('★★★ a low inside the window keeps "at" / "around": the walk is linear within a step, so a step\'s end is the low point', () => {
  const k = 10;
  assert.equal(projectedLowTiming(42.3, H0 + k * H, BUILT, DAY), 'at');
  const at = label(projectedLowAtMs(H0 + k * H, BUILT, DAY));
  assert.equal(at, 'Wed 6:45 AM');
  assert.equal(projectedLowSub(at, 'at', 24), 'at Wed 6:45 AM');
  assert.equal(forecastRuntimeNote({ minSoc: 42.3, reserveSoc: 16, solarReason: null, lowAt: at, timing: 'at', windowHours: 24 }),
    'The backup pool does not fall below the 16% reserve floor across the 24-hour window — projected low of 42.3% around Wed 6:45 AM.',
    'Cores reporting, a dawn low: the text printed before, word for word');
  assert.equal(forecastRuntimeNote({ minSoc: 9.8, reserveSoc: 16, solarReason: null, lowAt: at, timing: 'at', windowHours: 24 }),
    'The backup pool is projected to fall to 9.8%, below the 16% reserve floor, around Wed 6:45 AM.');
});

test('★★★ a 0% low is the walk\'s clamp: the crossing lies inside the step, so its end is a bound ("by"), never "at"/"around"', () => {
  const k = 6; // the first row whose step ends empty (the server keeps the first of equal lows)
  assert.equal(projectedLowTiming(0, H0 + k * H, BUILT, DAY), 'empty');
  const at = label(projectedLowAtMs(H0 + k * H, BUILT, DAY));
  assert.equal(at, 'Wed 2:45 AM');
  assert.equal(projectedLowSub(at, 'empty', 24), 'by Wed 2:45 AM', 'the step\'s end, up to an hour after the modelled depletion');
  assert.equal(forecastRuntimeNote({ minSoc: 0, reserveSoc: 16, solarReason: 'cores', lowAt: at, timing: 'empty', windowHours: 24 }),
    'With no solar counted — the backup pool is projected to fall to 0.0%, below the 16% reserve floor, by Wed 2:45 AM.');
  assert.equal(forecastRuntimeNote({ minSoc: 0, reserveSoc: 0, solarReason: null, lowAt: at, timing: 'empty', windowHours: 24 }),
    'The backup pool does not fall below the 0% reserve floor across the 24-hour window — projected to fall to 0.0% by Wed 2:45 AM.');
  // Empty only in the last hour: the window's end, which is also a bound.
  assert.equal(projectedLowTiming(0, LAST, BUILT, DAY), 'window-end');
  assert.equal(projectedLowTiming(0.1, H0 + k * H, BUILT, DAY), 'at', 'a low just above empty is a low point');
});

test('★★ no build time (an older payload) or no low: the label is the row stamp and the wording is unchanged', () => {
  assert.equal(projectedLowTiming(31.0, LAST, undefined, DAY), 'at', 'no step end is known: not called the window\'s end');
  assert.equal(projectedLowTiming(0, H0 + 6 * H, undefined, DAY), 'at', 'nor a bound');
  assert.equal(projectedLowTiming(null, LAST, BUILT, DAY), 'at');
  assert.equal(projectedLowTiming(31.0, null, BUILT, DAY), 'at');
  assert.equal(projectedLowTiming(31.0, LAST, BUILT, []), 'at');
  assert.equal(projectedLowSub(null, 'window-end', 24), null, 'no zone: no time');
  assert.equal(forecastRuntimeNote({ minSoc: 31.0, reserveSoc: 16, solarReason: null, lowAt: null, timing: 'window-end', windowHours: 24 }),
    'The backup pool does not fall below the 16% reserve floor across the 24-hour window — projected low of 31.0%.');
  assert.equal(forecastRuntimeNote({ minSoc: 12.0, reserveSoc: 16, solarReason: null, lowAt: null, timing: 'empty', windowHours: 24 }),
    'The backup pool is projected to fall to 12.0%, below the 16% reserve floor.');
  assert.equal(forecastRuntimeNote({ minSoc: null, reserveSoc: 16, solarReason: null, lowAt: 'Wed 7:45 PM', timing: 'at', windowHours: 24 }),
    'Battery SoC projection unavailable — not enough history yet.');
});

test('★★★ the runtime note\'s lead: "With no solar counted" with no PV forecast, and no cause named with one', () => {
  const o = { minSoc: 10, reserveSoc: 16, lowAt: 'Wed 6:45 AM', timing: 'at' as const, windowHours: 24 };
  assert.match(forecastRuntimeNote({ ...o, solarReason: 'cores' }), /^With no solar counted — /);
  assert.match(forecastRuntimeNote({ ...o, solarReason: 'no-data' }), /^With no solar counted — /);
  assert.match(forecastRuntimeNote({ ...o, solarReason: null }), /^The backup pool is projected to fall to 10\.0%, below the 16% reserve floor, around Wed 6:45 AM\.$/,
    'the low can come before sunrise on a day whose solar is over its load');
});

test('★★ the hour table\'s SoC column names the instant its values apply to: the row\'s hour + the shift, as the low tile prints', () => {
  assert.equal(projectedSocHeader(socShiftMs(BUILT, H0)), 'Proj. SoC (hour + 45 min)',
    'built 19:45:45: the "8 PM" row is the 8:45 PM state (the low tile prints 8:45), not "after hour" (9 PM)');
  assert.equal(projectedSocHeader(socShiftMs(Date.UTC(2026, 11, 16, 2, 5), H0)), 'Proj. SoC (hour + 5 min)', 'built 19:05: 55 min before "after hour"');
  assert.equal(projectedSocHeader(socShiftMs(H0, H0)), 'Proj. SoC (hour + 1 h)', 'built on the hour: one full step');
  assert.equal(projectedSocHeader(socShiftMs(undefined, H0)), 'Proj. SoC', 'an older payload: on the stamp, plain');
  assert.equal(projectedSocHeader(20_000), 'Proj. SoC', 'under a minute: the stamp\'s own minute');
  assert.doesNotMatch(projectedSocHeader(socShiftMs(BUILT, H0)), /after hour/);
});

test('★★ the Solar tab\'s takeaway and info: no solar comparison with no PV forecast, and the projection says it counts none', () => {
  assert.equal(forecastTakeaway(45_000, 41_200, null), '≈45.0 kWh solar vs 41.2 kWh load over the next 24 h.');
  assert.equal(forecastTakeaway(null, 41_200, 'cores'),
    'Solar not forecast — no Core PV history (Cores not reporting); 41.2 kWh load over the next 24 h, projected with no solar.');
  assert.equal(forecastTakeaway(null, 41_200, null),
    'Solar not forecast — no PV history; 41.2 kWh load over the next 24 h, projected with no solar.');
  assert.equal(noSolarInfoText('cores'),
    'Solar not forecast — no Core PV history (Cores not reporting): no PV is projected, and the SoC track assumes no solar.');
  assert.equal(noSolarInfoText(null), null);
});

test('★★ the hour rows\' Source badge names no source for a PV figure not shown', () => {
  assert.deepEqual(hourSourceBadge(false, false), { label: 'none', tone: 'muted' }, 'the PV cell is "—": not "typical"');
  assert.deepEqual(hourSourceBadge(false, true), { label: 'none', tone: 'muted' }, 'and never a green badge');
  assert.deepEqual(hourSourceBadge(true, true), { label: 'model', tone: 'ok' });
  assert.deepEqual(hourSourceBadge(true, false), { label: 'typical', tone: 'muted' });
  assert.deepEqual(hourSourceBadge(true, undefined), { label: 'typical', tone: 'muted' });
});

test('★★ the dashboard\'s solar tile: the typical day, or the not-evaluated caption with no PV forecast', () => {
  assert.equal(typicalSolarSub(38_460, null), 'typical 38.5 kWh/day');
  assert.equal(typicalSolarSub(null, 'cores'), 'not evaluated · Cores not reporting');
  assert.equal(typicalSolarSub(null, 'no-data'), 'not evaluated · no data yet');
  assert.equal(typicalSolarSub(null, null), 'not evaluated · no data yet');
});

/* ── the solar basis ──────────────────────────────────────────────────────────────────────────── */

test('★★★ no PV history: solar is "not forecast", and why', () => {
  assert.equal(solarNotForecastReason(DARK), 'cores', 'the live state: three Cores listed, none reporting');
  assert.equal(solarNotForecastReason(REPORTING), null, 'with Cores reporting solar IS forecast');
  assert.equal(solarNotForecastReason({ ...DARK, solarModelSns: ['TESTSN0000000001'], homeDpusReporting: 1 }), 'no-data',
    'a Core reporting but no PV history yet (a cold recorder)');
  assert.equal(solarNotForecastReason({ pvForecastUnavailable: true, homeDpusConnected: 3, homeDpusReporting: 0 }), 'cores',
    'an older server without solarModelSns: the reporting count decides');
  assert.equal(solarNotForecastReason({ pvForecastUnavailable: true, solarModelSns: [], homeDpusConnected: 0 }), 'no-data',
    'no Core listed by the panel: "Cores not reporting" is not claimed');
  assert.equal(solarNotForecastReason({}), null, 'an older payload without the flag: as before');
  assert.equal(coresNotReporting({ pvForecastUnavailable: false, solarModelSns: [], homeDpusConnected: 3 }), true);
  assert.equal(coresNotReporting(REPORTING), false);
});

test('★★★ the badge: "solar not forecast" instead of "cloud-aware" with no PV forecast; unchanged otherwise', () => {
  assert.deepEqual(solarBadge('cores', true, 'history only'), { label: 'solar not forecast', tone: 'muted' });
  assert.deepEqual(solarBadge(null, true, 'history only'), { label: 'cloud-aware', tone: 'ok' });
  assert.deepEqual(solarBadge(null, false, 'history only'), { label: 'history only', tone: 'muted' });
  assert.deepEqual(solarBadge(null, false, 'typical-day fallback'), { label: 'typical-day fallback', tone: 'muted' });
});

test('★★★ the chart caption: no model claim and no "sharpens" with no PV forecast; the SoC is said to assume no solar', () => {
  const dark = forecastChartCaption({ reason: 'cores', hasWeather: true, anyModelled: false, reserveSoc: 16, restored: false });
  assert.equal(dark,
    'Solar not forecast — no Core PV history (Cores not reporting); load = typical-day curve from history; SoC = current backup pool integrated forward with no solar (red dashed line marks the 16% reserve).');
  assert.doesNotMatch(dark, /equipment-tuned|Sharpens/);
  assert.equal(solarNotForecastText('no-data'), 'Solar not forecast — no PV history');
});

test('★★★ Cores reporting with a fitted model: the caption is the text printed before, word for word', () => {
  assert.equal(forecastChartCaption({ reason: null, hasWeather: true, anyModelled: true, reserveSoc: 16, restored: false }),
    'Solar = your equipment-tuned GHI response model applied to the Open-Meteo radiation forecast; load = typical-day curve from history; SoC = current backup pool integrated forward (red dashed line marks the 16% reserve). Sharpens as more history accumulates.');
  assert.equal(forecastChartCaption({ reason: null, hasWeather: false, anyModelled: false, reserveSoc: 16, restored: false }),
    'Solar = your typical-day production scaled by the Open-Meteo cloud forecast; load = typical-day curve from history; SoC = current backup pool integrated forward (red dashed line marks the 16% reserve). Sharpens as more history accumulates.');
  assert.equal(forecastChartCaption({ reason: null, hasWeather: true, anyModelled: true, reserveSoc: 16, restored: true }),
    "Solar = your equipment-tuned GHI response model applied to the Open-Meteo radiation forecast; load = typical-day curve from history; SoC = current backup pool integrated forward (red dashed line marks the 16% reserve). While home Cores are offline in the cloud, solar and SoC are rebuilt from each offline Core's own recorded production; the dashed SoC line is the runway alarm's, which counts only the Cores the add-on has read since it started. Sharpens as more history accumulates.");
});

test('★★ weather but no fitted hour: the caption names the typical-day curve, not a response model', () => {
  assert.match(forecastChartCaption({ reason: null, hasWeather: true, anyModelled: false, reserveSoc: 16, restored: false }),
    /^Solar = your typical-day production scaled by the Open-Meteo cloud forecast;/);
  assert.equal(anyModelledHour([{ modelled: false }, { modelled: true }]), true);
  assert.equal(anyModelledHour([{ modelled: false }, { modelled: false }]), false);
});

test('★ the Solar tab\'s model line: no "typical-day curve" fallback is claimed with no PV history', () => {
  assert.equal(modelFallbackText('cores'),
    'Solar not forecast — no Core PV history (Cores not reporting): there is no response model and no typical-day curve to fall back to.');
  assert.equal(modelFallbackText(null),
    'Not enough recorded PV paired with sunlight data yet — the model falls back to a typical-day curve with a cloud derate.');
});

/* ── v1.216.7 (final review): the Solar tab card's info popover ────────────────────────────────── */

const OPEN_METEO = 'Open-Meteo supplies an hourly cloud-cover and solar-radiation (GHI) forecast for your location.';
const NO_WEATHER = 'No Open-Meteo cloud-cover or solar-radiation (GHI) forecast was on hand when this forecast was built.';
const SOC_TRACK = 'That PV is integrated against the typical-day load curve into a battery SoC track — the runtime forecast.';
/** The capture's hour flags: every hour modelled:false (no response fitted with every Core dark). */
const CAPTURE_HOURS_INFO = [{ modelled: false }, { modelled: false }, { modelled: false }];
const TYPICAL_SCALED = "No hour here was projected by a fitted response model: each hour's PV is based on your typical-day production, scaled by the cloud forecast where it covers the hour.";
/** v1.216.7 (final review, round 2) — every hour is also multiplied by the forecast's PV bias correction (analytics.ts
 *  pvBiasFactor), so a typical-day hour is "based on" the typical day, never "is" it. */
const TYPICAL_ONLY = "Each hour's PV is based on your typical-day production.";
const TYPICAL_REST = "every other hour's PV is based on your typical-day production, scaled by the cloud forecast where it covers the hour.";

test('★★★ the info popover, Cores dark with no PV forecast: no model claim, and it says no PV is projected (once, not after a model sentence)', () => {
  for (const hasWeather of [true, false]) {
    const t = forecastInfoText({ reason: 'cores', hasWeather, anyModelled: false, restored: false });
    assert.equal(t,
      `${hasWeather ? OPEN_METEO : NO_WEATHER} Solar not forecast — no Core PV history (Cores not reporting): no PV is projected, and the SoC track assumes no solar. The SoC track — the runtime forecast — integrates the typical-day load curve alone.`);
    assert.doesNotMatch(t, /response model|project PV|typical-day production/);
  }
  assert.equal(forecastInfoText({ reason: 'no-data', hasWeather: true, anyModelled: false, restored: false }),
    `${OPEN_METEO} Solar not forecast — no PV history: no PV is projected, and the SoC track assumes no solar. The SoC track — the runtime forecast — integrates the typical-day load curve alone.`);
  // The live capture (every Core dark, every hour modelled:false): the same popover, built from the payload.
  const reason = solarNotForecastReason(DARK);
  assert.equal(forecastInfoText({ reason, hasWeather: true, anyModelled: anyModelledHour(CAPTURE_HOURS_INFO), restored: false }),
    forecastInfoText({ reason: 'cores', hasWeather: true, anyModelled: false, restored: false }));
});

test('★★★ the info popover, Cores reporting with a fitted model: the model (below) for the hours it made, the typical day for the rest', () => {
  const t = forecastInfoText({ reason: null, hasWeather: true, anyModelled: true, restored: false });
  assert.equal(t,
    `${OPEN_METEO} Each hour the Source column marks "model" has its GHI run through the equipment-tuned response model (below) to project PV; ${TYPICAL_REST} ${SOC_TRACK}`);
  // Cores reporting, PV forecast, no hour modelled (weather but no fitted response): no model claim.
  assert.equal(forecastInfoText({ reason: null, hasWeather: true, anyModelled: false, restored: false }), `${OPEN_METEO} ${TYPICAL_SCALED} ${SOC_TRACK}`);
  // No weather on hand: no GHI, no cloud scaling, no model.
  assert.equal(forecastInfoText({ reason: null, hasWeather: false, anyModelled: false, restored: false }),
    `${NO_WEATHER} ${TYPICAL_ONLY} ${SOC_TRACK}`);
  assert.equal(forecastInfoText({ reason: null, hasWeather: false, anyModelled: true, restored: false }),
    `${NO_WEATHER} ${TYPICAL_ONLY} ${SOC_TRACK}`, 'a model flag with no weather names no GHI model');
});

test('★★ the info popover on the restored basis (Cores dark, records restored): the hours marked "model" are the refit\'s, not the card below', () => {
  assert.equal(forecastInfoText({ reason: null, hasWeather: true, anyModelled: true, restored: true }),
    `${OPEN_METEO} Each hour the Source column marks "model" has its GHI run through the equipment-tuned response model refitted with the restored Cores' own recorded production to project PV; ${TYPICAL_REST} ${SOC_TRACK}`);
  assert.doesNotMatch(forecastInfoText({ reason: null, hasWeather: true, anyModelled: true, restored: true }), /\(below\)/);
  assert.equal(forecastInfoText({ reason: null, hasWeather: true, anyModelled: false, restored: true }), `${OPEN_METEO} ${TYPICAL_SCALED} ${SOC_TRACK}`);
  // The flag is read from the hours SHOWN: on the restored basis, the restored model's own (forecastView).
  const fc = {
    hours: [{ ts: H0, forecastPvW: 0, projectedSocPct: 50, modelled: false }],
    forecastPvWhNext24: 0, typicalPvWhPerDay: 0, minProjectedSoc: 50, minProjectedSocTs: H0,
    hoursDisplay: [{ ts: H0, forecastPvW: 900, projectedSocPct: 60, modelled: true }],
    restoredCoreCount: 2,
  };
  const v = forecastView(fc);
  assert.equal(anyModelledHour(v.hours), true, 'the restored hour was modelled');
  assert.equal(anyModelledHour(forecastView({ ...fc, restoredCoreCount: 0 }).hours), false, 'the alarm hour was not');
});

test('★★★ the info popover never says an hour\'s PV IS the typical day: every hour carries the bias correction too (final review, round 2)', () => {
  for (const restored of [false, true]) {
    for (const hasWeather of [true, false]) {
      for (const anyModelled of [true, false]) {
        const t = forecastInfoText({ reason: null, hasWeather, anyModelled, restored });
        const at = JSON.stringify({ restored, hasWeather, anyModelled });
        assert.doesNotMatch(t, /PV is your typical-day|uses your typical-day/, at);
        assert.match(t, /PV is based on your typical-day production/, at);
      }
    }
  }
});

test('★★★ the restored-basis popover does not call the restored Cores offline: some may be listed online with a first reading pending (final review, round 2)', () => {
  const fc = {
    hours: [{ ts: H0, forecastPvW: 0, projectedSocPct: 50, modelled: false }],
    forecastPvWhNext24: 0, typicalPvWhPerDay: 0, minProjectedSoc: 50, minProjectedSocTs: H0,
    hoursDisplay: [{ ts: H0, forecastPvW: 900, projectedSocPct: 60, modelled: true }],
    restoredCoreCount: 2,
  };
  for (const homeBasisPending of [false, true]) {
    const v = forecastView({ ...fc, homeBasisPending });
    assert.equal(v.restored, true);
    assert.equal(v.pending, homeBasisPending);
    const t = forecastInfoText({ reason: null, hasWeather: true, anyModelled: anyModelledHour(v.hours), restored: v.restored });
    assert.match(t, /refitted with the restored Cores' own recorded production/, `pending ${homeBasisPending}`);
    assert.doesNotMatch(t, /offline/, `pending ${homeBasisPending}`);
  }
});

/* ── the chart's rows ─────────────────────────────────────────────────────────────────────────── */

const CAPTURE_HOURS = [
  { ts: H0, forecastPvW: 0, forecastLoadW: 1725, projectedSocPct: 77.5, alarmSocPct: null },
  { ts: H0 + H, forecastPvW: 0, forecastLoadW: 1549, projectedSocPct: 75.2, alarmSocPct: null },
  { ts: H0 + 2 * H, forecastPvW: 0, forecastLoadW: 1477, projectedSocPct: 73.1, alarmSocPct: null },
];

test('★★★ the dark fleet: no Solar key in any row, and each SoC drawn where it applies', () => {
  const shift = socShiftMs(BUILT, H0);
  const rows = forecastChartRows(CAPTURE_HOURS, shift, false);
  assert.deepEqual(rows, [
    { ts: H0, forecastLoadW: 1725 },
    { ts: Date.UTC(2026, 11, 16, 3, 45, 45, 130), projectedSocPct: 77.5, alarmSocPct: null },
    { ts: H0 + H, forecastLoadW: 1549 },
    { ts: Date.UTC(2026, 11, 16, 4, 45, 45, 130), projectedSocPct: 75.2, alarmSocPct: null },
    { ts: H0 + 2 * H, forecastLoadW: 1477 },
    { ts: Date.UTC(2026, 11, 16, 5, 45, 45, 130), projectedSocPct: 73.1, alarmSocPct: null },
  ]);
  assert.ok(rows.every((r) => !('forecastPvW' in r)), 'no 0 W solar area is drawn as if forecast');
  assert.notEqual(rows.find((r) => r.projectedSocPct === 77.5)!.ts, H0, 'the 77.5% point is the 20:45 state, not 20:00');
});

test('★★★ Cores reporting, older payload (no shift): one row per hour with every figure, as drawn before', () => {
  const hours = CAPTURE_HOURS.map((h, i) => ({ ...h, forecastPvW: [0, 850, 2400][i] }));
  assert.deepEqual(forecastChartRows(hours, 0, true), [
    { ts: H0, forecastLoadW: 1725, forecastPvW: 0, projectedSocPct: 77.5, alarmSocPct: null },
    { ts: H0 + H, forecastLoadW: 1549, forecastPvW: 850, projectedSocPct: 75.2, alarmSocPct: null },
    { ts: H0 + 2 * H, forecastLoadW: 1477, forecastPvW: 2400, projectedSocPct: 73.1, alarmSocPct: null },
  ]);
});

test('★★ built on the hour: each SoC lands on the next hour\'s row (merged), the last one past the hours', () => {
  const rows = forecastChartRows(CAPTURE_HOURS.map((h) => ({ ...h, alarmSocPct: 70 })), H, true);
  assert.deepEqual(rows.map((r) => r.ts), [H0, H0 + H, H0 + 2 * H, H0 + 3 * H]);
  assert.deepEqual(rows[1], { ts: H0 + H, forecastLoadW: 1549, forecastPvW: 0, projectedSocPct: 77.5, alarmSocPct: 70 });
  assert.equal(rows[0].projectedSocPct, undefined, 'no SoC is drawn at the build\'s own hour');
});

/* ── wiring (SOURCE PINS, a last resort: no React render here) ────────────────────────────────── */

test('SOURCE PIN: both cards render the basis, the low and the rows through the helpers', () => {
  const card = web('ForecastCard.tsx');
  // v1.218.0 — the reason ON THE CARDS: null while they show the panel display basis (forecastText.displaySolarReason).
  assert.ok(card.includes('const solarReason = fc ? displaySolarReason(fc) : null;'));
  assert.ok(card.includes("solarBadge(solarReason, fc.hasWeather, 'history only')") && card.includes('{badge.label}'));
  assert.match(card, /\{solarReason == null && \(\s*<Area yAxisId="w" type="monotone" dataKey="forecastPvW" name="Solar"/, 'no Solar series with no PV forecast');
  assert.ok(card.includes('forecastChartCaption({'), 'the caption');
  assert.ok(card.includes('const shift = fc && fc.hours.length > 0 ? socShiftMs(fc.generatedAt, fc.hours[0].ts) : 0;'));
  assert.match(card, /dataKey="forecastLoadW" name="Load"[^>]*connectNulls/, 'the load line is not broken by the SoC-only rows');
  const detail = web('ForecastDetail.tsx');
  assert.ok(detail.includes('const solarReason = displaySolarReason(fc);'));
  assert.ok(detail.includes("solarBadge(solarReason, fc.hasWeather, 'typical-day fallback')"));
  assert.ok(detail.includes("value={view.minSoc != null ? lowSoc : '—'}") && detail.includes('const lowSoc = fmtProjectedSoc(view.minSoc);'));
  assert.ok(detail.includes("{solarShown ? fmtW(h.forecastPvW) : '—'}"), 'no "0 W" per hour with no PV forecast');
  // v1.216.7 (review) — the low's wording, the runtime note, the hour table and the solar texts through the helpers.
  assert.ok(card.includes('const lowTiming = view && fc ? projectedLowTiming(view.minSoc, view.minSocTs, fc.generatedAt, fc.hours) : \'at\';'));
  assert.ok(card.includes("sub={projectedLowSub(lowAt, lowTiming, fc!.hours.length) ?? ''}"), 'the dashboard low tile');
  assert.ok(card.includes('sub={typicalSolarSub(view!.typicalWh, solarReason)}'), 'the dashboard solar tile');
  assert.ok(!/`at \$\{lowAt\}`/.test(card), 'no inline "at <time>" left on the dashboard card');
  assert.ok(detail.includes('const lowTiming = projectedLowTiming(view.minSoc, view.minSocTs, fc.generatedAt, fc.hours);'));
  assert.ok(detail.includes('const lowSub = projectedLowSub(lowAt, lowTiming, fc.hours.length);'));
  assert.ok(detail.includes("sub={lowSub != null ? `${lowSub}${evBeforeLowWh > 0 ? ' · incl. predicted EV' : ''}` : undefined}"), 'the Solar tab low tile');
  assert.match(detail, /const runtimeNote = forecastRuntimeNote\(\{\s*minSoc: view\.minSoc, reserveSoc: fc\.reserveSoc, solarReason, lowAt, timing: lowTiming, windowHours: fc\.hours\.length,\s*\}\);/);
  assert.ok(detail.includes('{runtimeNote}'), 'the note is printed');
  assert.ok(!/around \$\{lowAt\}|`at \$\{lowAt\}/.test(detail), 'no inline "at"/"around" <time> left on the Solar tab card');
  assert.ok(detail.includes('const socShift = fc.hours.length > 0 ? socShiftMs(fc.generatedAt, fc.hours[0].ts) : 0;'));
  assert.ok(detail.includes('<Th>{projectedSocHeader(socShift)}</Th>') && !detail.includes('after hour'), 'the SoC column header');
  assert.ok(detail.includes('takeaway={forecastTakeaway(view.pvWh, loadWh, solarReason)}'), 'the takeaway');
  // v1.216.7 (final review) — the info popover through cardText.forecastInfoText, on the hours SHOWN (the view's).
  assert.match(detail, /const infoText = forecastInfoText\(\{\s*reason: solarReason, hasWeather: fc\.hasWeather, anyModelled: anyModelledHour\(view\.hours\), restored: view\.restored,\s*panel: panelWords\(view\.panel\),\s*\}\);/);
  assert.ok(detail.includes('info={infoText}'), 'the info popover');
  assert.ok(!detail.includes("Each hour's GHI is run through"), 'no unconditional model claim left in the card');
  assert.ok(detail.includes('const source = hourSourceBadge(solarShown, h.modelled);')
    && detail.includes("${source.tone === 'ok' ? 'badge-ok' : 'badge-muted'}`}>{source.label}</span>"), 'the Source badge');
});

/* ── v1.216.7 (integration): the Solar tab's learned-model, orientation and soiling lines ─────────────── */

const fcText = await import('../../web/src/cards/forecastText.js');

test('★★ with no Core PV history the learned-model line says no response is fitted — not "Fit from 0 pairs … still calibrating"', () => {
  assert.equal(fcText.learnedModelNotFittedText('cores', 0),
    'Not evaluated · Cores not reporting — no hour of PV is paired with sunlight data, so no response is fitted.');
  assert.equal(fcText.learnedModelNotFittedText('no-data', 0),
    'Not evaluated · no data yet — no hour of PV is paired with sunlight data, so no response is fitted.');
  // A forecast with solar, or a model that has pairs, keeps the card's own "Fit from N pairs" takeaway.
  assert.equal(fcText.learnedModelNotFittedText(null, 0), null);
  assert.equal(fcText.learnedModelNotFittedText('cores', 12), null);
});

test('★★ orientation and soiling say why there is nothing to assess while solar is not forecast, and keep their wording otherwise', () => {
  assert.equal(fcText.orientationNotInferredText('cores'),
    'Not evaluated · Cores not reporting — array orientation is inferred from recorded PV.');
  assert.equal(fcText.orientationNotInferredText(null), 'Not enough recorded PV yet to infer array orientation.');
  assert.equal(fcText.soilingNotAssessedText('cores'),
    'Not evaluated · Cores not reporting — soiling is assessed from recorded PV on clear-sky days.');
  assert.equal(fcText.soilingNotAssessedText(null), 'Needs at least 6 clear-sky days of recorded history to assess panel soiling.');
});

test('★ ForecastDetail wires the three lines to the forecast\'s own reason (SOURCE PIN: a React render no test drives)', () => {
  const src = readFileSync(new URL('../../web/src/cards/ForecastDetail.tsx', import.meta.url), 'utf8');
  // v1.218.0 — with the panel sentence (PanelShown) while the forecast above shows the panel display basis.
  assert.match(src, /\{learnedModelNotFittedText\(solarNotForecastReason\(fc\), m\.pairCount, panel\) \?\? <>/);
  assert.match(src, /\{orientationNotInferredText\(solarNotForecastReason\(fc\), panel\)\}/);
  assert.match(src, /\? soilingNotAssessedText\(solarNotForecastReason\(fc\), panel\)/);
  // v1.216.7 review — the two solar tiles say why there is no figure (not "no PV history" while Cores are the cause).
  assert.ok(src.includes(`<Tile label="Solar next 24 h" value={pvText} accent="text-accent" sub={view.pvWh == null ? notEvaluatedCaption(solarReason ?? 'no-data') : undefined} />`), 'Solar next 24 h');
  assert.ok(src.includes(`sub={view.typicalWh == null ? notEvaluatedCaption(solarReason ?? 'no-data') : undefined}`), 'Typical solar / day');
});
