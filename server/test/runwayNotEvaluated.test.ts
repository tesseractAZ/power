/**
 * v1.216.7 — the Runway card's solar figure, its drain terms and its low (web/src/cards/runwayText.ts), on the
 * payloads GET /api/runway and GET /api/forecast sent on 2026-12-15 with every Core dark (figures as captured)
 * and on payloads with every Core reporting.
 *
 * Live the card read "24H FORECAST PV 0.0 kWh" (no PV forecast existed: the forecast card beside it said
 * "—"), "67.2 kWh now … vs 31.7 kWh load" over a low of 27.0 kWh (the 8.5 kWh between them is the inverter
 * loss and the Cores' fixed overhead, neither shown), and "lowest ≈ 27.0 kWh around Wed 8:11 PM" for the
 * last instant of the 24-hour window.
 *
 * "Not forecast" is said only with no PV forecast at all. With a forecast restored from the offline Cores' records
 * (the forecast card shows its solar) the runway still counts none, and says "no solar counted". A runway that
 * counted solar, or a stale forecast-basis poll, is not labelled from the basis.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  holdsLabel, troughAtHorizonEnd, runwayPvNotEvaluated, runwayPvStat, runwayBasisHeader, runwayBasisTitle, runwayDrainCaption,
  type RunwaySolarReason,
} from '../../web/src/cards/runwayText.js';
import { POLL_STALE_MISSES } from '../../web/src/freshness.js';
import { runwayDrainW } from '../src/analytics.js';

const H = 3_600_000;
const G = Date.UTC(2026, 11, 16, 3, 11, 10, 874); // the runway's build, Tue 20:11 MST
/** /api/runway of 2026-12-15 20:11 MST (the fields this card reads). */
const RUNWAY = {
  generatedAt: G, backupRemainingKwh: 67.18, backupReserveKwh: 13.55, backupFullKwh: 84.68,
  forecastPvUsedKwh: 0, loadHorizonKwh: 31.68, horizonHours: 24, loadModelDegraded: false,
  troughKwh: 26.99, troughAtMs: G + 24 * H, endKwh: 26.99, overheadW: 270,
};
const FC_DARK = { pvForecastUnavailable: true, solarModelSns: [] as string[], homeDpusConnected: 3, homeDpusReporting: 0 };
const FC_RESTORED = { pvForecastUnavailable: false, solarModelSns: [] as string[], homeDpusConnected: 3, homeDpusReporting: 0 };
const FC_REPORTING = {
  pvForecastUnavailable: false,
  solarModelSns: ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0005'],
  homeDpusConnected: 3,
  homeDpusReporting: 3,
};
/** The card polls the forecast basis every 5 min; FRESH is a poll answered a minute ago. */
const FC_POLL_MS = 5 * 60_000;
const FRESH = { lastOkAt: G, nowMs: G + 60_000, pollMs: FC_POLL_MS };

test('★★★ no PV forecast at all: the runway\'s solar is "not forecast" — never a 0.0 kWh forecast', () => {
  assert.equal(runwayPvNotEvaluated(FC_DARK, RUNWAY, FRESH), 'cores', 'no PV forecast at all, Cores not reporting');
  assert.deepEqual(runwayPvStat(RUNWAY, 'cores'), { value: '—', sub: 'not evaluated · Cores not reporting' });
  assert.equal(runwayPvNotEvaluated({ ...FC_DARK, solarModelSns: ['COREXXX00XXX0001'], homeDpusReporting: 1 }, RUNWAY, FRESH), 'no-data',
    'a Core reporting with no PV history yet');
  assert.deepEqual(runwayPvStat(RUNWAY, 'no-data'), { value: '—', sub: 'not evaluated · no data yet' });
});

test('★★★ a forecast restored from the offline Cores\' records: "no solar counted", never "not forecast"', () => {
  // Cores dark for less than the PV history window: the forecast card shows a solar figure restored from their
  // records ("Solar restored from 3 offline Cores' records"), and the runway counts only the Cores read since the add-on started —
  // none. Solar IS forecast, so "not forecast" would be false; what is true is that the runway counts none.
  const reason = runwayPvNotEvaluated(FC_RESTORED, RUNWAY, FRESH);
  assert.equal(reason, 'not-counted');
  assert.equal(runwayBasisHeader(RUNWAY, reason), 'typical load, no solar counted (no panel-wired Core read since the add-on started)');
  assert.equal(runwayBasisHeader({ ...RUNWAY, loadModelDegraded: true }, reason), 'last-hour load, no solar counted (no panel-wired Core read since the add-on started)');
  assert.match(runwayBasisTitle(reason),
    / PV: none counted — the runway counts only the panel-wired Cores the add-on has read since it started, and there are none; the projection assumes no solar\. Islanded:/);
  assert.deepEqual(runwayPvStat(RUNWAY, reason), { value: '—', sub: 'none counted · no panel-wired Core read since the add-on started' });
  assert.equal(runwayDrainCaption(RUNWAY, reason),
    "Drain over the 24 h: 31.7 kWh load (no predicted EV), plus the inverter's conversion loss on it, plus a fixed 270 W Core overhead (6.5 kWh) that the panel's load does not include. No solar counted (the runway counts only the panel-wired Cores the add-on has read since it started, and there are none); the projection assumes no solar.");
  const shown = [runwayBasisHeader(RUNWAY, reason), runwayBasisTitle(reason), runwayPvStat(RUNWAY, reason).sub, runwayDrainCaption(RUNWAY, reason)];
  for (const t of shown) assert.doesNotMatch(t, /not forecast|not evaluated/, t);
  // An older server without solarModelSns: none reporting by homeDpusReporting, the same state.
  assert.equal(runwayPvNotEvaluated({ pvForecastUnavailable: false, homeDpusConnected: 3, homeDpusReporting: 0 }, RUNWAY, FRESH), 'not-counted');
});

test('★★★ a runway that counted solar is never labelled "no solar", whatever the forecast poll says', () => {
  // After a restart or a Core's return the runway (polled every 60 s) can count solar while the forecast basis
  // (polled every 5 min) still lists no Core: the hours shown already include that solar.
  const counted = { ...RUNWAY, forecastPvUsedKwh: 20 };
  for (const fc of [FC_DARK, FC_RESTORED, { ...FC_DARK, solarModelSns: ['COREXXX00XXX0001'], homeDpusReporting: 1 }]) {
    assert.equal(runwayPvNotEvaluated(fc, counted, FRESH), null, JSON.stringify(fc));
  }
  assert.equal(runwayPvNotEvaluated(FC_RESTORED, { forecastPvUsedKwh: 0.01 }, FRESH), null, 'any counted solar');
  assert.deepEqual(runwayPvStat(counted, null), { value: '20.0 kWh', sub: 'vs 31.7 kWh load, no predicted EV' });
  assert.equal(runwayBasisHeader(counted, null), 'typical load + next-24h forecast PV');
  // A runway that counted none keeps the basis's reason (the two states above).
  assert.equal(runwayPvNotEvaluated(FC_RESTORED, { forecastPvUsedKwh: 0 }, FRESH), 'not-counted');
});

test('★★★ a stale forecast-basis poll labels nothing: the basis is not known (null), as before it loaded', () => {
  const staleAfter = POLL_STALE_MISSES * FC_POLL_MS; // the card's own rule for the runway (pollStale)
  const at = (ageMs: number) => ({ lastOkAt: G, nowMs: G + ageMs, pollMs: FC_POLL_MS });
  for (const fc of [FC_DARK, FC_RESTORED]) {
    assert.notEqual(runwayPvNotEvaluated(fc, RUNWAY, at(staleAfter)), null, 'on the stale line: still current');
    assert.equal(runwayPvNotEvaluated(fc, RUNWAY, at(staleAfter + 1)), null, 'past it: an old payload, not labelled');
    assert.equal(runwayPvNotEvaluated(fc, RUNWAY, at(6 * 3_600_000)), null, 'a fetch failing for hours');
  }
  assert.equal(runwayPvNotEvaluated(FC_RESTORED, RUNWAY, { lastOkAt: null, nowMs: G, pollMs: FC_POLL_MS }), null, 'never fetched');
});

test('★★★ Cores reporting (or the forecast not loaded): the figure and its load line, exactly as before', () => {
  assert.equal(runwayPvNotEvaluated(FC_REPORTING, RUNWAY, FRESH), null);
  assert.equal(runwayPvNotEvaluated({ ...FC_REPORTING, solarModelSns: ['COREXXX00XXX0001'], homeDpusReporting: 1 }, RUNWAY, FRESH), null,
    'one of three reporting: its solar IS counted (the forecast card shows the partial basis)');
  assert.equal(runwayPvNotEvaluated(null, RUNWAY, FRESH), null, 'no forecast fetched yet: the runway\'s own figure, as before');
  assert.equal(runwayPvNotEvaluated({}, RUNWAY, FRESH), null, 'an older forecast payload without the basis fields');
  assert.equal(runwayPvNotEvaluated({ pvForecastUnavailable: false, solarModelSns: [], homeDpusConnected: 0 }, RUNWAY, FRESH), null,
    'a panel-less install with a forecast: nothing listed as connected, so nothing to call not counted');
  assert.deepEqual(runwayPvStat({ ...RUNWAY, forecastPvUsedKwh: 28.46 }, null), { value: '28.5 kWh', sub: 'vs 31.7 kWh load, no predicted EV' });
});

test('★★ the header and its tooltip drop "forecast PV" while no solar is counted; "not forecast" only with no forecast', () => {
  assert.equal(runwayBasisHeader(RUNWAY, 'cores'), 'typical load, no solar (not forecast)');
  assert.equal(runwayBasisHeader(RUNWAY, 'no-data'), 'typical load, no solar (not forecast)');
  assert.equal(runwayBasisHeader(RUNWAY, null), 'typical load + next-24h forecast PV');
  assert.equal(runwayBasisTitle(null),
    "Load: the day-of-week load curve without predicted EV charging, with the last hour's load blended into the first 4 hours. PV: the next-24 h forecast. Islanded: as if the grid vanished now.");
  assert.match(runwayBasisTitle('cores'), /PV: not forecast — the projection assumes no solar\./);
  const reasons: Array<RunwaySolarReason | null> = ['cores', 'no-data', 'not-counted', null];
  for (const reason of reasons) {
    const header = runwayBasisHeader(RUNWAY, reason);
    assert.equal(/forecast PV/.test(header), reason == null, header);
  }
});

test('★★★ the drain line names the overhead and the inverter loss from the payload, so the low adds up', () => {
  assert.equal(runwayDrainCaption({ ...RUNWAY, drainEfficiency: 0.94 }, null),
    "Drain over the 24 h: 31.7 kWh load (no predicted EV) at 94% inverter efficiency, plus a fixed 270 W Core overhead (6.5 kWh) that the panel's load does not include.");
  // The card's own figures now give its low as printed: 67.18 − 24 h × (270 W + 1320 W / 0.94) ≈ 27.0, where the tiles
  // alone gave 67.18 − 31.68 = 35.5. Walked with the server's own drain (runwayDrainW, the function the trough is walked
  // with) on the terms the caption prints, a flat load and no solar: what the caption names is what the low deducts.
  const caption = runwayDrainCaption({ ...RUNWAY, drainEfficiency: 0.94 }, null);
  const terms = /: (\d+\.\d) kWh load .* at (\d+)% inverter efficiency, plus a fixed (\d+) W Core overhead/.exec(caption);
  assert.ok(terms, caption);
  const [loadKwh, etaPct, overheadW] = [Number(terms[1]), Number(terms[2]), Number(terms[3])];
  const drainW = runwayDrainW((loadKwh * 1000) / RUNWAY.horizonHours, overheadW, etaPct / 100);
  const lowKwh = RUNWAY.backupRemainingKwh - (drainW * RUNWAY.horizonHours) / 1000;
  assert.match(holdsLabel(RUNWAY), new RegExp(`^falls to ≈ ${lowKwh.toFixed(1).replace('.', '\\.')} kWh `), 'the low the card prints');
  // The server sends η only where the drain has that form (runwayDrainEfficiencyShown: η_marginal ≤ η_discharge, covered
  // in runwayDischargeEfficiency.test.ts), so the walk above is the server's whenever the caption names an η.
  assert.equal(runwayDrainCaption({ ...RUNWAY, overheadW: 180, drainEfficiency: 0.9 }, null),
    "Drain over the 24 h: 31.7 kWh load (no predicted EV) at 90% inverter efficiency, plus a fixed 180 W Core overhead (4.3 kWh) that the panel's load does not include.",
    'the figures come from the payload, not from constants');
});

test('★★ with no efficiency in the payload the loss is named, not quantified; with solar not evaluated it says the projection assumes none', () => {
  assert.equal(runwayDrainCaption(RUNWAY, 'cores'),
    "Drain over the 24 h: 31.7 kWh load (no predicted EV), plus the inverter's conversion loss on it, plus a fixed 270 W Core overhead (6.5 kWh) that the panel's load does not include. Solar is not forecast (Cores not reporting); the projection assumes no solar.");
  assert.equal(runwayDrainCaption({ ...RUNWAY, overheadW: null }, null),
    "Drain over the 24 h: 31.7 kWh load (no predicted EV), plus the inverter's conversion loss on it.");
  assert.match(runwayDrainCaption(RUNWAY, 'no-data'), / Solar is not forecast \(no PV history\); the projection assumes no solar\.$/);
});

test('★★★ a low on the window\'s last instant is the end of the window, not a trough', () => {
  assert.equal(troughAtHorizonEnd(RUNWAY), true);
  assert.match(holdsLabel(RUNWAY),
    /^falls to ≈ 27\.0 kWh by \w{3} \d{1,2}:\d{2}\s[AP]M, the end of the 24-hour window, 13\.4 kWh above the reserve floor$/);
  assert.doesNotMatch(holdsLabel(RUNWAY), /lowest/);
  // A low inside the window (Cores reporting, solar lifting the pool in the morning) is still named as one.
  const interior = { ...RUNWAY, troughKwh: 48.1, troughAtMs: G + 11 * H, endKwh: 60.2 };
  assert.equal(troughAtHorizonEnd(interior), false);
  assert.match(holdsLabel(interior), /^lowest ≈ 48\.1 kWh around \w{3} .*, 34\.5 kWh above the reserve floor$/);
  // An older payload without the build time: as before.
  assert.equal(troughAtHorizonEnd({ troughAtMs: G + 24 * H }), false);
});

test('SOURCE PIN: the card fetches the forecast basis and renders the four helpers', () => {
  const card = readFileSync(new URL('../../web/src/cards/RunwayCard.tsx', import.meta.url), 'utf8');
  assert.ok(card.includes("const { data: fcBasis, lastOkAt: fcLastOkAt } = usePolled<SolarBasisInput>('api/forecast', FORECAST_BASIS_POLL_MS);"));
  // The reason reads the runway it labels (its counted solar) and the basis poll's age on the basis poll's own interval.
  assert.ok(card.includes('const pvReason = runwayPvNotEvaluated(fcBasis, runway, { lastOkAt: fcLastOkAt, nowMs: now, pollMs: FORECAST_BASIS_POLL_MS });'));
  assert.ok(card.includes('const pvStat = runwayPvStat(runway, pvReason);') && card.includes('value={pvStat.value}'));
  assert.ok(card.includes('title={runwayBasisTitle(pvReason, runway.alarmSolar)}'));
  assert.ok(card.includes('{runwayDrainCaption(runway, pvReason)}'));
});

test('★ v1.216.7 review: every "not counted" text names the panel-wired Cores — an off-panel Core reporting does not feed the runway\'s solar', () => {
  const r = 'not-counted' as const;
  for (const t of [runwayBasisHeader(RUNWAY, r), runwayPvStat(RUNWAY, r).sub ?? '', runwayDrainCaption(RUNWAY, r)]) {
    assert.match(t, /panel-wired/, t);
  }
});
