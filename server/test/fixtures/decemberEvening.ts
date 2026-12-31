import {
  buildNightChargeInputs, computeNightChargePlan, type NightChargeInputDeps, type NightChargePlan, type NightForecastHour,
} from '../../src/nightChargeAdvisor.js';
import { nextChargeableOpenMs } from '../../src/chargeWindows.js';
import { pvSurplusFromBand } from '../../src/chargeTaper.js';
import { buildApsREvModel, rateAt, type TariffModel } from '../../src/tariff.js';
import type { ShadowLegSizing } from '../../src/middayShadow.js';

/**
 * v1.227.0 — ONE DECEMBER EVENING, PLANNED BY THE REAL ENGINE: Monday 2026-12-21 21:30, on the reference install's tariff, with the band of
 * middayShadow.test.ts's day and the house load at 70 %. Read by the end-to-end rig (helpers/nightIndexRig.ts). At 70 % in the pool tonight's plan
 * buys about 18 kWh; at 20 % about 54.
 */

const H = 3_600_000;
export const POOL_KWH = 92.16;
/** A clock time of the reference install (UTC−7, no daylight saving). */
export const phx = (y: number, mo: number, d: number, h: number, mi = 0): number => Date.UTC(y, mo - 1, d, h + 7, mi);
const phxHour = (ts: number): number => (new Date(ts).getUTCHours() + 17) % 24;

export const rated = (o: { superOffPeak?: number | null; overnight?: number | null; confirmed?: boolean } = {}): TariffModel => buildApsREvModel({
  confirmed: o.confirmed ?? true,
  onPeak: { summer: 39.5, winter: 39.5 }, superOffPeak: { summer: null, winter: o.superOffPeak === undefined ? 8.2 : o.superOffPeak },
  overnight: { summer: 12.59, winter: o.overnight === undefined ? 12.59 : o.overnight }, offPeak: { summer: 17, winter: 17 },
});
export const RATED = rated();

export const NOW = phx(2026, 12, 21, 21, 30);
export const DAY = '2026-12-21';
export const NIGHT = { startMs: phx(2026, 12, 21, 23), endMs: phx(2026, 12, 22, 5) };

const P50_W = [0, 94, 608, 2647, 4725, 6276, 6635, 6695, 6243, 5274, 3938, 2057, 573, 21];
const LOAD_W = [2188, 1864, 1646, 2068, 1851, 2158, 2202, 2927, 3228, 4020, 3435, 3738, 3205, 2978];
const houseKw = (h: number): number => (h >= 21 ? 2.8 : h < 5 ? 2.2 : h < 17 ? 2.6 : 3.4);
export const loadW = (h: number, scale = 0.7): number => scale * (h >= 5 && h <= 18 ? LOAD_W[h - 5] : houseKw(h) * 1000);
export const pvW = (h: number): number => (h >= 5 && h <= 18 ? P50_W[h - 5] : 0);

export interface CaseOpts { nowMs?: number; socPct?: number; loadScale?: number; reservePct?: number; costMaxSocPct?: number; model?: TariffModel; outageCushionHours?: number }

function band(nowMs: number, untilMs: number, scale: number): NightForecastHour[] {
  const out: NightForecastHour[] = [];
  for (let ts = Math.floor(nowMs / H) * H; ts < untilMs; ts += H) {
    const h = phxHour(ts);
    out.push({ ts, pvP10W: pvW(h) * 0.8, loadP90W: loadW(h, scale) * 1.35, embeddedEvW: 0, loadP50W: loadW(h, scale), pvP50W: pvW(h) });
  }
  return out;
}

/** What the planner is handed: tonight's overnight plan (no sizing), or one leg of the daytime cycle. */
export function depsOf(o: CaseOpts & { sizing?: ShadowLegSizing } = {}): NightChargeInputDeps {
  const nowMs = o.nowMs ?? NOW;
  const model = o.model ?? RATED;
  const scale = o.loadScale ?? 0.7;
  const sz = o.sizing;
  // v1.229.1 — a Saturday's plan is for the night that opens on Monday: the band and the night then reach it. Every other evening is as it was.
  const open = nextChargeableOpenMs(model, nowMs) ?? nowMs;
  const far = open - nowMs >= 24 * H;
  const nightEnd = far ? open + 5 * H : nowMs + 7.5 * H;
  const winEnd = sz?.spec.window?.endMs ?? nightEnd;
  const hours = band(nowMs, (far ? open : nowMs) + 25.5 * H, scale);
  const loads = new Map(hours.map((x) => [x.ts, x.loadP50W ?? 0]));
  const s = pvSurplusFromBand({
    hours: hours.map((x) => ({ ts: x.ts, p50W: x.pvP50W ?? 0, p90W: (x.pvP50W ?? 0) * 1.3 })),
    loadAt: (ts) => loads.get(ts), fromMs: winEnd, toMs: sz?.surplusEndMs ?? winEnd + 14 * H,
  });
  return {
    nowMs, fullKwh: POOL_KWH, socNowPct: o.socPct ?? 70, reserveFloorPct: o.reservePct ?? 16, cushionPct: 15, socCoherent: true,
    islandedLoadKw: 2.62 * scale, outageCushionHours: o.outageCushionHours ?? 4, islandedLoadSafety: 1.25,
    objectiveMode: 'cost', costMaxSocPct: o.costMaxSocPct ?? 90,
    legEff: 0.927, dischargeEff: 0.94, chargeCapKw: 17.8, gridInputCapKw: 17,
    periodIdAt: (ts) => rateAt(model, ts).periodId, cheapPeriodId: 'overnight', windowScanHours: 30,
    bandHours: hours, dayRollups: [], realizedDailyErrHalfFrac: 0.1,
    nextRechargeMs: sz ? sz.nextRechargeMs : nextChargeableOpenMs(model, nightEnd + H),
    ev: { p90SessionKwh: null, chargeStartMs: null, sessionCount: 0 }, evMaxLoadW: 11520,
    confidenceTier: 'forecast', forecastPresent: true, calScoredDays: 30, minCalScoredDays: 14, bandCoverageFrac: 0.85,
    morningPvSurplusP90Kwh: s.p90Kwh, morningPvSurplusP50Kwh: s.p50Kwh, longGapAhead: false, prePeakPvSurplusP10Kwh: null,
    minBuyKwh: 1, buyDebiasFactor: 1, buyDebiasBasis: 'default', buyDebiasSamples: 0,
    forceChargeEligible: sz == null || sz.spec.role === 'cost',
    ...(sz ? { windowSpec: sz.spec } : {}),
  };
}
export const planOf = (o: CaseOpts & { sizing?: ShadowLegSizing } = {}): NightChargePlan => computeNightChargePlan(buildNightChargeInputs(depsOf(o)));
