/**
 * v1.216.7 — the Solar tab says "not evaluated" for what it did not compute.
 *
 * Live on 2026-12-15 (every Core cloud-offline; the panel metering slots 1–3) the tab read:
 *   PRODUCING NOW "0 W · HV 0 W · LV 0 W"        a sum over no Core, 0 W at noon too;
 *   PEAK TODAY "— · no peak yet"                  beside TODAY 27.66 kWh;
 *   HV / LV CHANNELS "3 offline"                  three Cores' cloud link, not three MPPTs;
 *   an empty production chart with no word;       a power flow of BATTERIES only;
 *   "Learning your arrays — needs a bit more …"  beside "30.0 days" (the LOAD history);
 *   Solar curtailment, green NOT CURTAILING, "No SHP2-connected DPUs identified yet.",
 *     "SoC 0%, PV 0 W, load 0 W", 0.00 kWh lost: the server's empty stub printed as readings;
 *   "… quiet on a healthy fleet"                 over diagnostics hidden for want of input.
 * Each pure module is run in both site states: no Core reporting, and the Cores reporting (exactly
 * as before). Source pins check the page passes the count through.
 *
 * Review round (v1.216.7): PRODUCING NOW shows the panel's live slot PV ("via panel") where the
 * dashboard's Energy flow draws it, instead of "not evaluated"; texts whose condition is "no Core
 * with a solar array reports" say that, not "no Core is reporting"; the curtailment totals the
 * server computed from recorded hours stand while no Core reports now, and the histogram is shown
 * or withheld with them; the no-panel stub's caption says there is no panel, not "no data yet".
 *
 * Final review (v1.216.7): with some array Cores reporting and others dark, PRODUCING NOW and PEAK
 * TODAY are sums over the reporting Cores only and say so ("· 1 of 3 Cores"); the chart note says
 * the TODAY total "includes" the panel's readings (a Core's own morning figures count in it too).
 * Round two: PEAK TODAY's note counts the Cores its history read summed, stored with the peak, not
 * the Cores reporting now (a Core gone dark after the read is still in the sum until the next read).
 */

import './helpers/siteZoneIsHostZone.js'; // the server's stub is computed through analytics.ts (first import)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  curtailmentView, inactiveReasonText, CORES_DARK_REASON, NO_ARRAY_CORE_REASON, NO_PANEL_CAPTION, NO_WIRED_CORE_CAPTION, type CurtailmentWire, RECORDED_HOURS_ONLY } from '../../web/src/cards/curtailmentText.js';
import {
  producingNowTile, panelPvNow, peakTodayTile, peakOfRead, peakReadOf, channelSub, productionChartNote, flowEmptyNote, diagnosticsTakeaway,
} from '../../web/src/pages/solarPanelText.js';
import { arrayHistoryLabel, arrayNotReadyText, arrayPreliminaryText } from '../../web/src/cards/solarResponseText.js';
import { computeCurtailment, resetForecastCachesForTesting } from '../src/analytics.js';
import { makeRecorderStub } from './helpers/recorderStub.js';
import type { DayForecast, DeviceSnapshot, SolarResponseModel } from '../../web/src/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const web = (p: string): string => readFileSync(resolve(HERE, '../../web/src', p), 'utf8');

/* ── curtailment ─────────────────────────────────────────────────────────────────────────────── */

/** A computed report (the Cores reporting): every figure overridable. */
function report(over: Partial<CurtailmentWire> = {}, current: Partial<CurtailmentWire['current']> = {}): CurtailmentWire {
  return {
    generatedAt: 1_800_000_000_000,
    active: false,
    currentSurplusW: 0,
    current: {
      socAvg: 72.5, pvActualW: 4120, pvExpectedW: 4300, loadW: 1160, ghiWm2: 640, bayesianSamples: 12,
      chargeCeilingPct: 90, saturationThresholdPct: 87, ...current,
    },
    inactiveReason: 'soc-too-low',
    todayKwh: 1.234,
    todayHours: [
      { hour: 11, surplusW: 900, curtailedKwh: 0.9, socAvg: 89, pvActualW: 3000, pvExpectedW: 3900, loadW: 1000, weatherVerified: true },
      { hour: 12, surplusW: 400, curtailedKwh: 0.334, socAvg: 89, pvActualW: 3100, pvExpectedW: 3500, loadW: 1100, weatherVerified: true },
    ],
    recent7dKwh: 4.567,
    recent7dHoursCount: 5,
    hourlyHistogram: [],
    opportunisticLoads: [],
    basisComplete: true,
    ...over,
  };
}

/** A 7-day hour-of-day histogram with samples at midday (the card draws one when any hour has samples). */
const HIST: CurtailmentWire['hourlyHistogram'] = Array.from({ length: 24 }, (_, hour) => (
  { hour, avgSurplusW: hour === 12 ? 600 : 0, samples: hour === 12 ? 3 : 0 }
)) as CurtailmentWire['hourlyHistogram'];

/** The server's own stub, as it goes over the wire, for a map with no Core reading. */
async function serverStub(): Promise<CurtailmentWire> {
  resetForecastCachesForTesting();
  const r = await computeCurtailment({}, makeRecorderStub());
  return JSON.parse(JSON.stringify(r)) as CurtailmentWire;
}

test('★★★ the server\'s empty stub (no Core reporting) reads NOT EVALUATED, never green "not curtailing" over zeros', async () => {
  const stub = await serverStub();
  assert.equal(stub.inactiveReason, 'no-home-dpus', 'the fixture is the stub the live card received');
  assert.equal(stub.basisComplete, false);
  const v = curtailmentView(stub);
  assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' });
  assert.equal(v.active, false);
  assert.equal(v.liveNotEvaluated, 'not evaluated · Cores not reporting', 'no "SoC 0%, PV 0 W, load 0 W"');
  assert.equal(v.reason, 'Curtailment is computed from the Cores\' own telemetry (SoC, PV and charge limit), and no home Core has a reading of its own.',
    'the stub\'s condition: no panel-wired Core has a projection (an off-panel Core or a spare may report)');
  for (const s of [v.todayLost, v.past7dLost, v.hoursSeen]) {
    assert.deepEqual(s, { value: '—', subtitle: 'not evaluated · Cores not reporting' });
  }
  assert.equal(v.histogram, false, 'no histogram beside withheld totals');
  // The Solar tab's own count says the same thing.
  assert.deepEqual(curtailmentView(stub, 0), v);
  // An older server sends the stub without basisComplete: its zeros are still not totals.
  const { basisComplete: _omit, ...olderStub } = stub;
  assert.deepEqual(curtailmentView(olderStub as CurtailmentWire).todayLost, { value: '—', subtitle: 'not evaluated · Cores not reporting' });
  assert.deepEqual(curtailmentView({ ...olderStub, hourlyHistogram: HIST } as CurtailmentWire).histogram, false);
});

test('★★ the stub while an off-panel array Core reports: the reason and the captions name the panel-wired Cores, not "no Core reporting"', async () => {
  // A Core off the panel that is not a spare keeps its array and reports (the Solar tab counts 1); the
  // panel's Cores have no projection, so the server sends its stub. PRODUCING NOW shows that Core's watts.
  const stub = await serverStub();
  const v = curtailmentView(stub, 1);
  assert.equal(v.reason, CORES_DARK_REASON);
  assert.ok(!/no Core is reporting directly|no Core with a solar array/.test(v.reason), v.reason);
  assert.equal(v.liveNotEvaluated, 'not evaluated · no panel-wired Core reporting');
  assert.equal(NO_WIRED_CORE_CAPTION, 'not evaluated · no panel-wired Core reporting');
  for (const s of [v.todayLost, v.past7dLost, v.hoursSeen]) {
    assert.deepEqual(s, { value: '—', subtitle: 'not evaluated · no panel-wired Core reporting' });
  }
  assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' });
  assert.equal(v.active, false);
  assert.equal(v.histogram, false);
});

test('★★ the stub\'s reason no longer says "no SHP2-connected DPUs" (the panel lists its Cores; they do not report)', () => {
  assert.equal(inactiveReasonText('no-home-dpus', null), CORES_DARK_REASON);
  assert.equal(CORES_DARK_REASON,
    'Curtailment is computed from the Cores\' own telemetry (SoC, PV and charge limit), and no home Core has a reading of its own.');
  assert.ok(!/SHP2-connected DPUs/.test(inactiveReasonText('no-home-dpus', null)));
  // Every other reason is word for word as before.
  assert.equal(inactiveReasonText('soc-too-low', 90), 'Batteries below the 90% charge limit — every watt is being absorbed.');
  assert.equal(inactiveReasonText('soc-too-low', null), 'Batteries below the configured charge limit — every watt is being absorbed.');
  assert.equal(inactiveReasonText('pv-too-low', 90), 'PV is too low to matter right now.');
  assert.equal(inactiveReasonText('no-daylight', 90), 'Outside meaningful daylight — no curtailment possible.');
  assert.equal(inactiveReasonText('small-gap', 90), 'Expected and actual PV are close — no meaningful surplus.');
  assert.equal(inactiveReasonText('pv-exceeds-load', 90), 'PV is meaningfully above load — energy is flowing through to the home, not being rejected.');
  assert.equal(inactiveReasonText('no-shp2', 90), 'No SHP2 in this snapshot — curtailment requires the home panel.');
  assert.equal(inactiveReasonText(null, 90), 'Active.');
});

test('★★★ Cores reporting, complete basis: the card is exactly as before (green badge, readings, kWh totals)', () => {
  const v = curtailmentView(report(), 3);
  assert.deepEqual(v.badge, { label: 'not curtailing', cls: 'badge-ok' });
  assert.equal(v.active, false);
  assert.equal(v.liveNotEvaluated, null, 'the SoC / PV / load readings print');
  assert.equal(v.reason, 'Batteries below the 90% charge limit — every watt is being absorbed.');
  assert.deepEqual(v.todayLost, { value: '1.23 kWh' });
  assert.deepEqual(v.past7dLost, { value: '4.57 kWh' });
  assert.deepEqual(v.hoursSeen, { value: '7', subtitle: 'today + last 7d' });
  assert.equal(v.histogram, false, 'an empty histogram is not drawn, as before');
  assert.equal(curtailmentView(report({ hourlyHistogram: HIST }), 3).histogram, true, 'a histogram with samples is drawn, as before');
  // A caller that does not pass the count gets the same card.
  assert.deepEqual(curtailmentView(report()), v);
  // An older server (no basisComplete) too.
  const { basisComplete: _omit, ...older } = report();
  assert.deepEqual(curtailmentView(older as CurtailmentWire, 3), v);
});

test('★★ curtailing now: amber badge and the active body, as before', () => {
  const v = curtailmentView(report({ active: true, currentSurplusW: 850, inactiveReason: null }), 3);
  assert.deepEqual(v.badge, { label: 'curtailing now', cls: 'badge-warn' });
  assert.equal(v.active, true);
});

test('★★ basis incomplete with the Cores reporting (no weather / no model): readings stay, the kWh totals are not evaluated', () => {
  const v = curtailmentView(report({ basisComplete: false, inactiveReason: 'pv-too-low' }), 3);
  assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' }, 'not green');
  assert.equal(v.liveNotEvaluated, null, 'the live readings are real: the Cores report');
  assert.equal(v.reason, 'PV is too low to matter right now.');
  for (const s of [v.todayLost, v.past7dLost, v.hoursSeen]) {
    assert.deepEqual(s, { value: '—', subtitle: 'not evaluated · no data yet' });
  }
  // The histogram is drawn from the same hours: withheld with the totals, even with frozen days' samples.
  assert.equal(curtailmentView(report({ basisComplete: false, hourlyHistogram: HIST }), 3).histogram, false);
  assert.equal(curtailmentView(report({ basisComplete: false, hourlyHistogram: HIST }), 0).histogram, false);
});

test('★★★ a report the server built from a dark Core\'s retained projection is not shown as live when no Core reports', () => {
  // Projections survive a cloud-offline transition, so the server can still say "curtailing now".
  const v = curtailmentView(report({ active: true, currentSurplusW: 850, inactiveReason: null }), 0);
  assert.equal(v.active, false, 'no "~850 W rejected at the panels right now"');
  assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' });
  assert.equal(v.liveNotEvaluated, 'not evaluated · Cores not reporting');
  assert.equal(v.reason, NO_ARRAY_CORE_REASON);
  assert.equal(v.reason, 'Curtailment is computed from the Cores\' own telemetry (SoC, PV and charge limit), and no Core with a solar array is reporting directly.');
});

test('★★★ the totals the server computed stand while no Core reports now, and the histogram is drawn with them', () => {
  // A cloud blip lists every array Core offline: the server still built the report from recorded
  // hours and frozen settled days (4.57 kWh over 7 hours). The card read "not evaluated" over them
  // while drawing the 7-day histogram from the same hours.
  for (const r of [report({ hourlyHistogram: HIST }), report({ active: true, currentSurplusW: 850, inactiveReason: null, hourlyHistogram: HIST })]) {
    const v = curtailmentView(r, 0);
    // v1.216.7 review — each says it covers only the hours recorded before the Cores went dark: no SoC/PV row is
    // written for a dark Core, so a bare "0.00 kWh" would read as the whole day's figure.
    assert.equal(RECORDED_HOURS_ONLY, 'recorded hours only · Cores not reporting');
    assert.deepEqual(v.todayLost, { value: '1.23 kWh', subtitle: RECORDED_HOURS_ONLY });
    assert.deepEqual(v.past7dLost, { value: '4.57 kWh', subtitle: RECORDED_HOURS_ONLY });
    assert.deepEqual(v.hoursSeen, { value: '7', subtitle: 'today + last 7d · recorded hours only · Cores not reporting' });
    assert.equal(v.histogram, true, 'the histogram and the totals agree');
    // The live state stays not evaluated: no green / amber badge from a dark Core's retained projection.
    assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' });
    assert.equal(v.liveNotEvaluated, 'not evaluated · Cores not reporting');
  }
  // No samples in the 7-day window: no histogram, the totals still print (0 hours seen is a result).
  assert.equal(curtailmentView(report(), 0).histogram, false);
  // With a Core reporting the totals carry no coverage note.
  const live = curtailmentView(report({ hourlyHistogram: HIST }), 3);
  assert.deepEqual([live.todayLost, live.past7dLost, live.hoursSeen], [{ value: '1.23 kWh' }, { value: '4.57 kWh' }, { value: '7', subtitle: 'today + last 7d' }]);
});

test('★ the no-panel stub keeps its own reason, does not blame the Cores, and does not say "no data yet"', () => {
  // Without a panel curtailment is not computed at all: "yet" implied the data would come.
  const noPanel = report({ inactiveReason: 'no-shp2', basisComplete: false, todayKwh: 0, recent7dKwh: 0, todayHours: [], recent7dHoursCount: 0, hourlyHistogram: HIST });
  assert.equal(NO_PANEL_CAPTION, 'not evaluated · no panel in this snapshot');
  for (const count of [2, 0, undefined]) {
    const v = curtailmentView(noPanel, count);
    assert.equal(v.reason, 'No SHP2 in this snapshot — curtailment requires the home panel.');
    assert.equal(v.liveNotEvaluated, 'not evaluated · no panel in this snapshot', `count ${count}`);
    assert.deepEqual(v.badge, { label: 'not evaluated', cls: 'badge-muted' });
    for (const s of [v.todayLost, v.past7dLost, v.hoursSeen]) {
      assert.deepEqual(s, { value: '—', subtitle: 'not evaluated · no panel in this snapshot' }, `count ${count}`);
    }
    assert.equal(v.histogram, false);
  }
});

/* ── the Solar overview tiles ────────────────────────────────────────────────────────────────── */

test('★★★ PRODUCING NOW: not evaluated with no Core reporting (it read 0 W, at noon too); the sum as before otherwise', () => {
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0), { value: '—', sub: 'not evaluated · Cores not reporting' });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, null), { value: '—', sub: 'not evaluated · Cores not reporting' },
    'neither the Cores nor the panel give a figure');
  assert.deepEqual(producingNowTile({ total: 5234, high: 3900, low: 1334 }, 3), { value: '5.23 kW', sub: 'HV 3.90 kW · LV 1.33 kW' });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 3), { value: '0 W', sub: 'HV 0 W · LV 0 W' }, 'night with the Cores reporting: a real 0 W');
});

test('★★★ PRODUCING NOW with no array Core reporting: the panel\'s live slot PV, marked "via panel", not "not evaluated"', () => {
  // Noon, every Core dark, the panel's PV field trusted: the dashboard's Energy flow drew "Solar 6 kW".
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, { w: 6000, cores: 3, of: 3 }),
    { value: '6.00 kW', sub: 'via panel · no HV / LV split' });
  // The panel reads two of the three array Cores (one slot has no trusted figure, or a Core is off the panel).
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, { w: 3600, cores: 2, of: 3 }),
    { value: '3.60 kW', sub: 'via panel · 2 of 3 Cores · no HV / LV split' });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, { w: 0, cores: 3, of: 3 }),
    { value: '0 W', sub: 'via panel · no HV / LV split' }, 'a measured 0 W at the panel is a reading');
  // An array Core reporting: its own meters, HV / LV split, exactly as before (the panel figure is not added).
  assert.deepEqual(producingNowTile({ total: 5234, high: 3900, low: 1334 }, 3, { w: 6000, cores: 3, of: 3 }),
    { value: '5.23 kW', sub: 'HV 3.90 kW · LV 1.33 kW' });
});

/* The panel's slot PV, through the dashboard Energy flow's own model. Fixture serials are placeholders. */
type Any = any; // fixtures carry only the fields the model reads
const SN = ['COREXXX00XXX0001', 'COREXXX00XXX0002', 'COREXXX00XXX0003'];
const darkCore = (sn: string): Any => ({ sn, deviceName: sn, productName: 'DELTA Pro Ultra', online: false, lastUpdated: 1 });
/** A Core the cloud lists offline whose own stream still arrives (the server's ownReading verdict). */
const ownCore = (sn: string, pv: number): Any => ({
  sn, deviceName: sn, productName: 'DELTA Pro Ultra', online: false, lastUpdated: 1,
  projection: { kind: 'dpu', soc: 60, pvTotalWatts: pv, acInWatts: 0, acOutWatts: 500, packs: [{ num: 1, outputWatts: 0, inputWatts: 1500 }] },
});
interface PvSlot { sn: string; pv?: number | null; own?: boolean }
function pvPanel(slots: PvSlot[], o: { readbackFresh?: boolean } = {}): Any {
  return {
    sn: 'SHP2XXX00XXX0001', deviceName: 'Smart Home Panel 2', productName: 'Smart Home Panel 2', online: true, lastUpdated: 1,
    contentStaleSinceMs: null, readbackFresh: o.readbackFresh ?? true,
    projection: {
      kind: 'shp2', pairedCircuits: [],
      circuits: Array.from({ length: 12 }, (_, i) => ({ ch: i + 1, name: `Circuit ${i + 1}`, watts: i === 0 ? 1500 : 0 })),
      sources: slots.map((s, i) => ({
        slot: i + 1, sn: s.sn, isConnected: true, batteryPercentage: 60, dpuStale: !s.own, ownReading: s.own === true, pvMeasuredW: s.pv ?? null,
      })),
      sourceWatts: slots.map(() => -500),
    },
  };
}
const devsOf = (...ds: Any[]): Record<string, DeviceSnapshot> => Object.fromEntries(ds.map((d) => [d.sn, d]));

test('★★★ the panel\'s slot PV is the dashboard Energy flow\'s Solar figure; none at night, on a stale panel, or mixed with a Core\'s own meter', () => {
  const dark = SN.map(darkCore);
  // Every slot measured: the sum, all three Cores covered.
  const all = devsOf(...dark, pvPanel(SN.map((sn) => ({ sn, pv: 2000 }))));
  assert.deepEqual(panelPvNow(all, 3), { w: 6000, cores: 3, of: 3 });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, panelPvNow(all, 3)), { value: '6.00 kW', sub: 'via panel · no HV / LV split' });
  // One slot without a trusted figure: the sum of the two, "2 of 3 Cores".
  const two = devsOf(...dark, pvPanel([{ sn: SN[0], pv: 1800 }, { sn: SN[1], pv: 1800 }, { sn: SN[2], pv: null }]));
  assert.deepEqual(panelPvNow(two, 3), { w: 3600, cores: 2, of: 3 });
  // An array Core off the panel (the tab counts 4): the panel's figure covers 3 of them.
  assert.deepEqual(panelPvNow(all, 4), { w: 6000, cores: 3, of: 4 });
  assert.equal(producingNowTile({ total: 0, high: 0, low: 0 }, 0, panelPvNow(all, 4)).sub, 'via panel · 3 of 4 Cores · no HV / LV split');
  // Night (no slot read as measured): no figure, so not evaluated.
  assert.equal(panelPvNow(devsOf(...dark, pvPanel(SN.map((sn) => ({ sn, pv: null })))), 3), null);
  // A panel reading the server judges not fresh: no figure.
  assert.equal(panelPvNow(devsOf(...dark, pvPanel(SN.map((sn) => ({ sn, pv: 2000 })), { readbackFresh: false })), 3), null);
  // A Core on its own meter: the flow's figure mixes it with the panel's, so it is not "via panel".
  const mixed = devsOf(ownCore(SN[0], 2500), darkCore(SN[1]), darkCore(SN[2]),
    pvPanel([{ sn: SN[0], own: true }, { sn: SN[1], pv: 1800 }, { sn: SN[2], pv: 1800 }]));
  assert.equal(panelPvNow(mixed, 3), null);
  // No panel at all.
  assert.equal(panelPvNow(devsOf(...dark), 3), null);
});

/** A Core reporting directly: online, with its own PV meters. */
const liveCore = (sn: string, pv: { total: number; high: number; low: number }): Any => ({
  sn, deviceName: sn, productName: 'DELTA Pro Ultra', online: true, lastUpdated: 1,
  projection: {
    kind: 'dpu', soc: 60, pvTotalWatts: pv.total, pvHighWatts: pv.high, pvLowWatts: pv.low, acInWatts: 0, acOutWatts: 500,
    packs: [{ num: 1, outputWatts: 0, inputWatts: 1200 }],
  },
});

test('★★★ some array Cores reporting: PRODUCING NOW and PEAK TODAY are their sum and say how many of the array Cores it covers', () => {
  const at = (): string => '12:41 PM';
  // One of three array Cores reports directly; the panel meters the other two slots (2 × 1.80 kW). The Energy flow's
  // figure mixes that Core's meter with the panel's, so there is no "via panel" figure, fresh panel or not: the tile
  // is the one Core's own PV, and it says it covers 1 of the 3 Cores (it read as the whole array's).
  const pv1 = { total: 1200, high: 900, low: 300 };
  for (const readbackFresh of [true, false]) {
    const devs = devsOf(liveCore(SN[0], pv1), darkCore(SN[1]), darkCore(SN[2]),
      pvPanel([{ sn: SN[0], own: true }, { sn: SN[1], pv: 1800 }, { sn: SN[2], pv: 1800 }], { readbackFresh }));
    assert.equal(panelPvNow(devs, 3), null, `panel fresh: ${readbackFresh}`);
    assert.deepEqual(producingNowTile(pv1, 1, panelPvNow(devs, 3), 3), { value: '1.20 kW', sub: 'HV 900 W · LV 300 W · 1 of 3 Cores' });
  }
  assert.deepEqual(producingNowTile({ total: 2400, high: 1800, low: 600 }, 2, null, 3),
    { value: '2.40 kW', sub: 'HV 1.80 kW · LV 600 W · 2 of 3 Cores' });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 1, null, 3), { value: '0 W', sub: 'HV 0 W · LV 0 W · 1 of 3 Cores' },
    'night with one Core reporting: its real 0 W, still said to cover it alone');
  // A panel figure beside a reporting Core is not used: the own-meter sum, with its coverage.
  assert.deepEqual(producingNowTile(pv1, 1, { w: 3600, cores: 2, of: 3 }, 3), { value: '1.20 kW', sub: 'HV 900 W · LV 300 W · 1 of 3 Cores' });
  // Every array Core reporting: no coverage note, as before.
  assert.deepEqual(producingNowTile({ total: 5234, high: 3900, low: 1334 }, 3, null, 3), { value: '5.23 kW', sub: 'HV 3.90 kW · LV 1.33 kW' });
  // None reporting: the panel figure and "not evaluated" keep their own words (no "0 of 3 Cores").
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, null, 3), { value: '—', sub: 'not evaluated · Cores not reporting' });
  assert.deepEqual(producingNowTile({ total: 0, high: 0, low: 0 }, 0, { w: 3600, cores: 2, of: 3 }, 3),
    { value: '3.60 kW', sub: 'via panel · 2 of 3 Cores · no HV / LV split' });
  // PEAK TODAY is summed from the reporting Cores' own pv_total history only (a read over those Cores).
  assert.deepEqual(peakTodayTile({ value: 1500, ts: 1, cores: 1 }, 1, at, 3), { value: '1.50 kW', sub: 'at 12:41 PM · 1 of 3 Cores' });
  assert.deepEqual(peakTodayTile({ value: 0, ts: 0, cores: 2 }, 2, at, 3), { value: '—', sub: 'no peak yet · 2 of 3 Cores' });
  assert.deepEqual(peakTodayTile({ value: 9876, ts: 1, cores: 3 }, 3, at, 3), { value: '9.88 kW', sub: 'at 12:41 PM' });
  assert.deepEqual(peakTodayTile({ value: 0, ts: 0, cores: 3 }, 3, at, 3), { value: '—', sub: 'no peak yet' });
  assert.deepEqual(peakTodayTile({ value: 9876, ts: 1, cores: 3 }, 0, at, 3), { value: '—', sub: 'not evaluated · Cores not reporting' });
});

test('★★★ final review: the peak read counts the Cores with a point in the peak\'s bucket, not every Core fetched', () => {
  const at = (): string => '12:41 PM';
  const array = new Set(SN);
  const T1 = 1_000, T2 = 61_000, T3 = 121_000;
  // Core 3 was cloud-dark at noon (the recorder wrote no pv_total for it then) and reports now. The peak is the
  // noon bucket, summed over Cores 1 and 2 only: it covers 2 of the 3, not all 3.
  const read = peakReadOf({
    [SN[0]]: [{ ts: T1, value: 1000 }, { ts: T2, value: 2000 }, { ts: T3, value: 500 }],
    [SN[1]]: [{ ts: T1, value: 1000 }, { ts: T2, value: 2100 }, { ts: T3, value: 500 }],
    [SN[2]]: [{ ts: T3, value: 900 }],
  });
  assert.deepEqual(read, { value: 4100, ts: T2, sns: [SN[0], SN[1]] });
  assert.deepEqual(peakTodayTile(peakOfRead(read, array), 3, at, 3), { value: '4.10 kW', sub: 'at 12:41 PM · 2 of 3 Cores' });
  // Every Core with a point in the peak's bucket: all three, so no coverage note.
  const all = peakReadOf({ [SN[0]]: [{ ts: T2, value: 1000 }], [SN[1]]: [{ ts: T2, value: 1000 }], [SN[2]]: [{ ts: T2, value: 1000 }] });
  assert.deepEqual(all, { value: 3000, ts: T2, sns: [...SN] });
  assert.deepEqual(peakTodayTile(peakOfRead(all, array), 3, at, 3), { value: '3.00 kW', sub: 'at 12:41 PM' });
  // A read with no PV yet: every Core read counts (there is no peak bucket to narrow it to).
  assert.deepEqual(peakReadOf({ [SN[0]]: [{ ts: T1, value: 0 }], [SN[1]]: [] }), { value: 0, ts: 0, sns: [SN[0], SN[1]] });
  assert.deepEqual(peakReadOf({}), { value: 0, ts: 0, sns: [] });
  // The tab stores this read (SOURCE PIN: a React effect no test drives).
  const page = readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'web/src/pages/SolarPanel.tsx'), 'utf8');
  assert.ok(page.includes('setPeakRead(peakReadOf(next));'));
});

test('★★★ PEAK TODAY counts the Cores its history read summed, not the Cores reporting now', () => {
  const at = (): string => '12:41 PM';
  const array = new Set(SN);
  // The read summed all three array Cores' pv_total; then one goes dark. Until the next read (or while it fails and the
  // last good read stays) the peak is still the three-Core sum, so it does not say "2 of 3 Cores".
  const three = peakOfRead({ value: 6000, ts: 1, sns: [...SN] }, array);
  assert.deepEqual(three, { value: 6000, ts: 1, cores: 3 });
  assert.deepEqual(peakTodayTile(three, 2, at, 3), { value: '6.00 kW', sub: 'at 12:41 PM' });
  assert.deepEqual(peakTodayTile(three, 3, at, 3), { value: '6.00 kW', sub: 'at 12:41 PM' });
  // The read summed one Core; then the other two come back. Until the next read the peak is still that one Core's.
  const one = peakOfRead({ value: 1500, ts: 1, sns: [SN[0]] }, array);
  assert.deepEqual(peakTodayTile(one, 3, at, 3), { value: '1.50 kW', sub: 'at 12:41 PM · 1 of 3 Cores' });
  assert.deepEqual(peakTodayTile(one, 2, at, 3), { value: '1.50 kW', sub: 'at 12:41 PM · 1 of 3 Cores' });
  // A read that found no PV yet keeps its own count too.
  const none = peakOfRead({ value: 0, ts: 0, sns: [...SN] }, array);
  assert.deepEqual(peakTodayTile(none, 1, at, 3), { value: '—', sub: 'no peak yet' });
  assert.deepEqual(peakTodayTile(peakOfRead({ value: 0, ts: 0, sns: [SN[0], SN[1]] }, array), 3, at, 3),
    { value: '—', sub: 'no peak yet · 2 of 3 Cores' });
  // A bench spare online in the read has no array: it is not counted as one of the array Cores.
  const SPARE = 'COREXXX00XXX0004';
  const withSpare = peakOfRead({ value: 2400, ts: 1, sns: [SN[0], SN[1], SPARE] }, array);
  assert.deepEqual(withSpare, { value: 2400, ts: 1, cores: 2 });
  assert.deepEqual(peakTodayTile(withSpare, 2, at, 3), { value: '2.40 kW', sub: 'at 12:41 PM · 2 of 3 Cores' });
  // The panel's membership not known yet: every Core in the read counts, as the tab counts every online Core.
  assert.deepEqual(peakOfRead({ value: 2400, ts: 1, sns: [SN[0], SPARE] }, new Set()), { value: 2400, ts: 1, cores: 2 });
  // No read yet, or a read that summed no array Core (an array Core came online after it): no figure, no claim.
  assert.equal(peakOfRead(null, array), null);
  assert.deepEqual(peakTodayTile(null, 3, at, 3), { value: '—', sub: '' });
  assert.deepEqual(peakTodayTile(peakOfRead({ value: 0, ts: 0, sns: [SPARE] }, array), 1, at, 3), { value: '—', sub: '' });
  assert.deepEqual(peakTodayTile(peakOfRead({ value: 0, ts: 0, sns: [] }, array), 1, at, 3), { value: '—', sub: '' });
  // No array Core reporting now: not evaluated whatever the last read summed.
  assert.deepEqual(peakTodayTile(three, 0, at, 3), { value: '—', sub: 'not evaluated · Cores not reporting' });
});

test('★★★ PEAK TODAY: not evaluated with no Core reporting (not "no peak yet" beside a 27 kWh day)', () => {
  const at = (): string => '12:41 PM';
  assert.deepEqual(peakTodayTile(null, 0, at), { value: '—', sub: 'not evaluated · Cores not reporting' });
  // The tab fetches no panel PV history: the peak stays not evaluated beside a PRODUCING NOW read via the panel.
  assert.deepEqual(peakTodayTile({ value: 9876, ts: 1, cores: 3 }, 0, at), { value: '—', sub: 'not evaluated · Cores not reporting' });
  assert.deepEqual(peakTodayTile({ value: 0, ts: 0, cores: 3 }, 3, at), { value: '—', sub: 'no peak yet' }, 'before sunrise with the Cores reporting');
  assert.deepEqual(peakTodayTile({ value: 9876, ts: 1, cores: 3 }, 3, at), { value: '9.88 kW', sub: 'at 12:41 PM' });
});

test('★★ HV / LV CHANNELS count Cores without telemetry, not channels "offline"', () => {
  assert.equal(channelSub('hv', 3, 0), 'high-voltage MPPT · 3 Cores not reporting');
  assert.equal(channelSub('lv', 3, 0), 'low-voltage MPPT · 3 Cores not reporting');
  assert.equal(channelSub('hv', 3, 2), 'high-voltage MPPT · 1 Core not reporting');
  assert.equal(channelSub('hv', 3, 3), 'high-voltage MPPT');
  assert.equal(channelSub('lv', 3, 3), 'low-voltage MPPT');
  assert.equal(channelSub('hv', 0, 0), 'high-voltage MPPT', 'nothing equipped: nothing to count');
});

test('★★ the production chart says why it has no curve; with the Cores reporting it says nothing', () => {
  assert.equal(productionChartNote(0, 0, 'via panel'),
    'No Core is reporting directly; this chart is drawn from each Core\'s own PV readings. Today\'s solar total (TODAY, above) includes the panel\'s readings.');
  // The array Cores reported in the morning and went dark at midday: TODAY is their own morning figures plus the
  // afternoon read at the panel, so the note says the total includes the panel's readings, not that it comes from them.
  const midday = productionChartNote(0, 1, 'via panel · partly a lower bound');
  assert.equal(midday, 'No Core with a solar array is reporting directly; this chart is drawn from each Core\'s own PV readings. '
    + 'Today\'s solar total (TODAY, above) includes the panel\'s readings.');
  assert.ok(!/comes from the panel/.test(midday ?? ''), String(midday));
  assert.equal(productionChartNote(0, 0, null), 'No Core is reporting directly; this chart is drawn from each Core\'s own PV readings.',
    'no panel share on the TODAY tile (e.g. before sunrise): no claim about it');
  assert.equal(productionChartNote(0, 1, null), 'No Core with a solar array is reporting directly; this chart is drawn from each Core\'s own PV readings.',
    'a bench spare online is a Core reporting, but not one with an array');
  assert.equal(productionChartNote(3, 3, 'via panel'), null);
  assert.equal(productionChartNote(1, 1, null), null);
});

test('★★ a power flow with no row drawn says the rows need the Cores\' own telemetry', () => {
  assert.equal(flowEmptyNote(0, 0), 'No Core is reporting directly; each row of this flow is drawn from a Core\'s own PV telemetry.');
  assert.equal(flowEmptyNote(0, 1), 'No Core with a solar array is reporting directly; each row of this flow is drawn from a Core\'s own PV telemetry.');
  assert.equal(flowEmptyNote(2, 2), null);
  assert.equal(flowEmptyNote(3, 4), null);
});

test('★★ the diagnostics takeaway: "quiet on a healthy fleet" only while a Core reports', () => {
  assert.equal(diagnosticsTakeaway(3), 'Day-ahead projection and model-driven diagnostics — quiet on a healthy fleet.');
  assert.equal(diagnosticsTakeaway(1), 'Day-ahead projection and model-driven diagnostics — quiet on a healthy fleet.');
  const dark = diagnosticsTakeaway(0);
  assert.equal(dark, 'Day-ahead projection and model-driven diagnostics. The diagnostics are built from the Cores\' own telemetry '
    + 'and no Core with a solar array is reporting directly, so a section missing below was not evaluated; it is not a clean result.');
  assert.ok(!/healthy/.test(dark));
});

test('★★ bench spares online, array Cores dark: no text says "no Core is reporting" beside the chart note that says "no Core with a solar array"', () => {
  // Spares 3 and 4 online (no array), the wired Cores dark: the tab counts 0 array Cores reporting, 2 online.
  const reporting = 0;
  const online = 2;
  assert.equal(productionChartNote(reporting, online, null)?.startsWith('No Core with a solar array is reporting directly'), true);
  for (const text of [diagnosticsTakeaway(reporting), arrayPreliminaryText(reporting), curtailmentView(report(), reporting).reason]) {
    assert.ok(!/no Core is reporting directly/i.test(text), text);
    assert.ok(/no Core with a solar array is reporting directly/i.test(text), text);
  }
});

/* ── the array response card ─────────────────────────────────────────────────────────────────── */

function model(historyDays: number, pairCount = 0): SolarResponseModel {
  return { hourly: [], peakCoeff: 0, peakGateMinGhiWm2: 300, pairCount, historyDays };
}

test('★★★ the array card\'s day count is the fit\'s PV span, not the load history', () => {
  // Live: historyDays 30 (= the load curve's span), solarModel.historyDays 0.
  const live = { historyDays: 30, solarModel: model(0) } as Pick<DayForecast, 'historyDays' | 'solarModel'>;
  assert.equal(arrayHistoryLabel(live), '0.0 days of PV');
  assert.equal(arrayHistoryLabel({ solarModel: model(27.04, 420) }), '27.0 days of PV');
  assert.equal(arrayHistoryLabel(null), '—', 'not loaded');
  assert.equal(arrayHistoryLabel({ solarModel: { hourly: [], peakCoeff: 0, pairCount: 0 } as unknown as SolarResponseModel }), '',
    'a payload without the PV span: no day count');
});

test('★★★ an empty model says it is not evaluated while no Core reports; "learning" only while one does', () => {
  assert.equal(arrayNotReadyText(true, 0),
    'Not evaluated · Cores not reporting — the response is fitted from each Core\'s own PV output paired with sunlight data.');
  assert.equal(arrayNotReadyText(true, 3), 'Learning your arrays — needs a bit more paired sunlight + output history.');
  assert.equal(arrayNotReadyText(true, undefined), 'Learning your arrays — needs a bit more paired sunlight + output history.');
  assert.equal(arrayNotReadyText(false, 0), 'Loading…');
});

test('★★ a preliminary model makes no "firms up over the next couple of weeks" claim while nothing accrues', () => {
  assert.equal(arrayPreliminaryText(0),
    'Still preliminary — fewer than 5 samples in at least one fitted hour. No Core with a solar array is reporting directly, so no new pairs are being added.');
  assert.equal(arrayPreliminaryText(3),
    'Still preliminary — the curves firm up over the next couple of weeks as more paired sunlight + output history accrues.');
});

/* ── wiring (source pins) ────────────────────────────────────────────────────────────────────── */

test('the Solar page passes its count of reporting array Cores to every tile and card that needs it', () => {
  const page = web('pages/SolarPanel.tsx');
  for (const pin of [
    'const producingNow = producingNowTile({ total: pvNow, high: pvHighNow, low: pvLowNow }, equippedOnline, panelPvNow(devices, equippedCores), equippedCores);',
    '<SummaryTile label="Producing now" value={producingNow.value} accent="text-warn" sub={producingNow.sub} />',
    "const peakTile = peakTodayTile(peakToday, equippedOnline, (ts) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), equippedCores);",
    // The peak is stored with the Cores its read summed, and counted against the panel's membership.
    'const peakToday = peakOfRead(peakRead, arraySns);',
    'setPeakRead(peakReadOf(next));',
    '<SummaryTile label="Peak today" value={peakTile.value} sub={peakTile.sub} />',
    "sub={channelSub('hv', equippedCores, equippedOnline)}",
    "sub={channelSub('lv', equippedCores, equippedOnline)}",
    'const chartNote = productionChartNote(equippedOnline, onlineDpus.length, solarNote);',
    '{chartNote && <div className="text-xs text-muted mb-2">{chartNote}</div>}',
    '{onlineDpus.length > 0 && (',
    'const emptyNote = flowEmptyNote(drawn.length, onlineCount);',
    '<FlowDiagram dpus={onlineDpus} onlineCount={onlineDpus.length}',
    '<SolarResponseCard coresReporting={equippedOnline} />',
    '<CurtailmentCard coresReporting={equippedOnline} />',
    'takeaway={diagnosticsTakeaway(equippedOnline)}',
  ]) assert.ok(page.includes(pin), `SolarPanel.tsx: missing ${pin}`);
  for (const gone of ['offline` : \'high-voltage MPPT\'', "'no peak yet'", 'quiet on a healthy fleet."', 'setPeakToday(']) {
    assert.ok(!page.includes(gone), `SolarPanel.tsx still has ${gone}`);
  }
  const curt = web('cards/CurtailmentCard.tsx');
  assert.ok(curt.includes('const view = curtailmentView(r as CurtailmentWire, coresReporting);'));
  assert.ok(curt.includes('{view.active ? (') && curt.includes('{view.liveNotEvaluated != null ? ('));
  assert.ok(!curt.includes("r.active ? 'badge-warn' : 'badge-ok'"), 'the badge comes from the view');
  assert.ok(curt.includes('{view.histogram && (') && curt.includes('<Histogram histogram={r.hourlyHistogram} />'),
    'the histogram is drawn only with the totals (the view decides)');
  assert.ok(!curt.includes('r.hourlyHistogram.some('), 'the card does not decide the histogram from the raw report');
  const resp = web('cards/SolarResponseCard.tsx');
  assert.ok(resp.includes('const historyLabel = arrayHistoryLabel(fc);'));
  assert.ok(resp.includes('{arrayNotReadyText(fc != null, coresReporting)}') && resp.includes('{arrayPreliminaryText(coresReporting)}'));
  assert.ok(!resp.includes('fc.historyDays'), 'the array card never shows the load-inclusive history');
});
