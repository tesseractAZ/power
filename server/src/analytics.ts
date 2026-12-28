import type { DeviceSnapshot } from './snapshot.js';
import { rateAt, tariffModelFromEnv, resolveTariffFromEnv, seasonAt, onPeakWindowStrings, legacyTariffFromEnv, legacyOnPeakWindow, twoTierPairOf, positiveCents, APS_PERIOD, type TariffModel } from './tariff.js';
import { DISPATCH_ROUND_TRIP_EFFICIENCY } from './limits.js';
import { chargeLegStep } from './physics/chargeLeg.js';
import { saturationThresholdPct, meanChargeCeilingPct } from './chargeTaper.js';
import { getOwnerReserveFloorPct, ownerFloorOr } from './nightChargeActuator.js';
import type { DpuPack, DpuProjection, Shp2Projection } from './ecoflow/project.js';
import type { Alert } from './alerts.js';
import type { Recorder } from './recorder.js';
import { config } from './config.js';
import {
  limits, evCircuitScanned, EV_SESSION_FALLBACK_KWH, EV_LIVE_MAX_REMAINING_H, RESERVE_FALLBACK_PCT,
} from './limits.js';
import { DPU_MAX_PACKS, DPU_PACK_NAMEPLATE_WH } from './hwSpec.js';
import { getWeather, coveringRadiationEpoch, RADIATION_LABEL_LAG_HOURS, type WeatherHour, type WeatherForecast } from './weather.js';
import { shp2ConnectedDpuSns, isShp2Connected, shp2Panels, findShp2, secondaryShp2s, shp2ReadbackFresh } from './shp2Membership.js';
// v1.195.0 — the recorder's gate on a panel reading, for the runway's live-load rung (computeRunway).
import { projectionRecordable } from './heldSamples.js';
import { sliceByTsInclusive } from './backtest.js';
import { integrateWh, startOfLocalDayMs, windowIntegrator } from './aggregator.js';
// v1.191.0 (lane A, T13/T15/CA26) — every local hour, weekday, date and day step in the site zone.
import {
  siteHour, siteDow, siteLocalParts, siteYmd, siteDayStartMs, siteShiftDaysMs, siteTimeZone, addDaysYmd, zonedWallTimeMs,
} from './siteTime.js';
import { getNwsAlerts, isNwsEnabled, nwsEventWindow, TTL_MS as NWS_ALERTS_TTL_MS, type NwsAlert } from './nws.js';
import { pvSite, curtailGhiCapWm2 } from './site.js';
import { cToF, dpuNum, cap, median, mad, robustZ, linregress, mean, round1, round2, clamp01, type LinFit } from './analytics/mathHelpers.js';
import { allDpus, homeConnectedDpus, reportBasisKey } from './analytics/fleet.js';
import { cacheWritable, basisGeneration, runInBasisGeneration } from './analytics/flightBasis.js';
import { WARM_INTERVAL_MS } from './analytics/warmCadence.js';
import { coherentRunwayPair } from './nightChargeAdvisor.js';
import { middayChargeHourEpochs, withoutHourEpochs } from './nightLedgerScoring.js';
import { PoolEnergyBasisTracker, defaultPoolEnergyBasisPath, NAMEPLATE_BASIS, type PoolEnergyBasis, type CapacityBasis } from './poolEnergyBasis.js';
import {
  curtailmentDaySettled, frozenCurtailmentDay, freezeCurtailmentDay, pruneFrozenCurtailmentDays, persistFrozenCurtailmentDays,
  curtailmentMembershipSound, curtailmentMembershipHistory,
} from './curtailmentFreeze.js';
import { stormAlertId, stormTitleEs } from './stormHandoff.js';
// v1.196.0 — the forecast-skill hindcast measures each past day on that day's recorded Cores.
import { membershipsDuring, membershipConfirmedDuring, latestSlotOf, standInCores, type MembershipHistory } from './membershipHistory.js';
// v1.204.0 — the panel-measured solar basis (the planning layer, getPlanningForecast).
import { PLANNING_WINDOW_DAYS, panelSlotsAccepted, type HourSource, type UcReason, type UcVerdict } from './panelPvBasis.js';
import { POOL_OUT_CAP_TOLERANCE_WH } from './poolOut.js';
import { panelBasisInputs, panelBasisForSlots, prewarmPanelBasisMemos, slotMapPoints, resetPanelBasisMemos, type PanelBasisInputs } from './analytics/panelBasisInputs.js';

/**
 * Learned alerting — phase 1: peer-comparison anomaly detection.
 *
 * The battery packs inside a DPU (one to five) are wired in parallel, identical age and
 * identical duty — so they SHOULD read nearly the same. A pack that deviates
 * from its siblings is a strong early-failure signal that static thresholds
 * miss (a pack 8°F hotter than its peers isn't "hot" by an absolute limit, but
 * it's clearly the odd one out).
 *
 * Method: robust statistics — median + MAD (median absolute deviation) and a
 * modified z-score. Robust to the very outlier we're hunting, unlike mean/stdev.
 * An absolute floor per metric suppresses noise when all packs are nearly equal.
 *
 * Peer anomalies cap at "warning" severity — an outlier means "investigate,"
 * not "emergency." Genuine danger is still caught by the static thresholds.
 */

// v1.88.0 — pv-bias exclusion dedupe (see the exclusion log site).
const pvBiasExclusionLogged = new Set<string>();
/** Test seam. */
/** v1.145.0 — dedupe key for the solar-fit line. */
let lastSolarFitKey = '';
/** v1.187.19 — dedupe key for the runway-basis line (logged on change only). */
let lastPoolBasisKey = '';

export function resetPvBiasExclusionLogForTesting(): void { pvBiasExclusionLogged.clear(); }
const Z_INFO = 3.5;
const Z_WARN = 5;

interface PeerMetric {
  key: string;
  label: string;
  category: Alert['category'];
  floor: number; // minimum absolute deviation (display units) worth flagging
  get: (pk: DpuPack) => number | null;
  fmt: (v: number) => string;
}

// Getters return DISPLAY units so medians/deviations are uniform (temp in °F).
const PEER_METRICS: PeerMetric[] = [
  {
    key: 'temp',
    label: 'temperature',
    category: 'Thermal',
    // v1.17.0 (engine-review F18) — 5°F was far below any thermally meaningful
    // sibling delta: 1407 rises in 30 days (52.6% short-clear, the fleet's #1
    // event source) with a 400-rise ground-truth join showing EVERY fired delta
    // ≤4.5°C (8.1°F) at absolute temps ≤37°C — 0 of 400 actionable, while the
    // absolute thermal engine (40°C info band) stayed quiet and correct. 9°F
    // (5°C) sits just above the observed benign-spread envelope; the peer-SoC
    // floor got the identical treatment (5→8) in v0.13.2. NOTE: `floor` also
    // feeds robustZ() as the MAD-floor, so in a zero-scatter fleet (identical
    // siblings — the normal state) the z-scale moves with it: the warning
    // boundary shifts from ~7.1°F to ~12.9°F sibling delta. That rescaling is
    // INTENTIONAL and consistent with the metric's design (the floor defines
    // "noteworthy" and z is expressed in floor units); Z_INFO/Z_WARN constants
    // and every absolute thermal threshold are unchanged.
    floor: 9,
    get: (pk) => {
      const c = pk.maxCellTemp ?? pk.temp;
      return c == null ? null : cToF(c);
    },
    fmt: (v) => `${Math.round(v)}°F`,
  },
  {
    key: 'voldiff',
    label: 'cell-voltage spread',
    category: 'Battery',
    floor: 10,
    get: (pk) => pk.maxVolDiffMv,
    fmt: (v) => `${Math.round(v)} mV`,
  },
  {
    key: 'soh',
    label: 'state of health',
    category: 'Battery',
    floor: 2,
    get: (pk) => pk.actSoh ?? pk.soh,
    fmt: (v) => `${v.toFixed(1)}%`,
  },
  {
    key: 'soc',
    label: 'state of charge',
    category: 'Battery',
    // v0.13.2 — raised 5 → 8. Normal parallel-pack rebalancing scatters
    // SoC by 5-6% during/after a charge or discharge cycle; the old 5%
    // floor caught that routine spread as an "outlier", which (combined
    // with the MAD-zero shortcut below) flapped 1103× over a 7-day audit,
    // clearing in 2-9 min each time. 8% sits above normal rebalance noise.
    floor: 8,
    get: (pk) => pk.soc,
    fmt: (v) => `${Math.round(v)}%`,
  },
];

/** v1.187.1 — the muteReason of a cell-spread outlier on the LOW side (diagnostic only). */
export const PEER_SPREAD_LOW_MUTE_REASON = 'a lower cell spread than its siblings, not a fault';

/**
 * v0.13.2 — hysteresis for the learned peer-outlier path.
 *
 * The learned path had NO debounce/hysteresis of its own (unlike the
 * baseline dpu-imbalance/vdiff families, which use the v0.9.80 'sustained'
 * gate). Combined with the MAD-zero shortcut, a single cycle past the floor
 * with zero peer scatter fired a warning that cleared minutes later — the
 * peer-SoC family flapped 1103× over a 7-day audit. We now require the same
 * outlier to persist for >=3 consecutive eval cycles (~60s at the 20s cadence)
 * before EMITTING. A key that misses a cycle resets to zero, so a normal
 * rebalance blip never accumulates to the emit threshold.
 *
 * Keyed per (metric.key, sn, packNum). State lives at module scope because
 * computeLearnedAlerts is called fresh each eval cycle.
 */
const PEER_HIT_EMIT_MIN = 3;
const peerHitCounts = new Map<string, number>();

/** v0.13.2 — exported for tests. The smallest unit of the hysteresis gate:
 * bump the consecutive-hit count for `key` and report whether it has reached
 * the emit threshold (>=3 consecutive cycles). Callers must also call
 * `prunePeerHitCounts` once per cycle to reset keys that did NOT hit. */
export function bumpPeerHit(key: string): { count: number; emit: boolean } {
  const count = (peerHitCounts.get(key) ?? 0) + 1;
  peerHitCounts.set(key, count);
  return { count, emit: count >= PEER_HIT_EMIT_MIN };
}

/** v0.13.2 — drop any peer-hit key NOT in `seen` this cycle, so a condition
 * that lapses for even one cycle has to re-earn its >=3 consecutive hits. */
export function prunePeerHitCounts(seen: Set<string>): void {
  for (const key of peerHitCounts.keys()) {
    if (!seen.has(key)) peerHitCounts.delete(key);
  }
}

/** v0.13.2 — test seam: clear all hysteresis state between test cases. */
export function _resetPeerHitCounts(): void {
  peerHitCounts.clear();
}

/** Phase 1 learned alerts: per-DPU pack peer comparison. */
export function computeLearnedAlerts(devices: Record<string, DeviceSnapshot>): Alert[] {
  const out: Alert[] = [];
  // v0.13.2 — keys that crossed the floor+z gate THIS cycle. Used to advance
  // the consecutive-hit hysteresis and to prune lapsed keys afterward.
  const seenHits = new Set<string>();
  const dpus = Object.values(devices).filter(
    (d) => d.online && d.projection?.kind === 'dpu',
  ) as Array<DeviceSnapshot & { projection: DpuProjection }>;

  for (const d of dpus) {
    const packs = d.projection.packs;
    if (packs.length < 3) continue; // need a real peer group

    for (const metric of PEER_METRICS) {
      const sample = packs
        .map((pk) => ({ pk, v: metric.get(pk) }))
        .filter((x): x is { pk: DpuPack; v: number } => x.v != null && Number.isFinite(x.v));
      if (sample.length < 3) continue;

      const values = sample.map((x) => x.v);
      const med = median(values);
      const m = mad(values, med);

      for (const { pk, v } of sample) {
        const absDev = Math.abs(v - med);
        if (absDev < metric.floor) continue; // within normal scatter — ignore

        // Modified z-score; when MAD is ~0 (siblings identical) a past-floor
        // deviation is itself the signal.
        // v0.13.2 — MAD-zero fallback Z_WARN → Z_INFO. With zero peer scatter,
        // ANY deviation past the floor was forced to z=Z_WARN=5 and emitted as
        // a *warning*; a bare floor-cross with no sibling spread isn't strong
        // enough for warning. Starting it at Z_INFO makes it surface as INFO
        // (still visible) until real scatter pushes the true z-score up.
        // v1.1.0 — that only patched MAD === 0 exactly; MAD → 0⁺ still blew z up to the
        // hundreds. robustZ() floors MAD so a floor-sized deviation with no scatter scores
        // exactly Z_INFO — the continuous form of the same rule (see mathHelpers.robustZ).
        const z = robustZ(v, med, m, metric.floor, Z_INFO);
        if (z < Z_INFO) continue;

        // v0.13.2 — hysteresis: this pack crossed the gate, but the learned
        // path lacks the baseline 'sustained' protection. Require >=3
        // consecutive cycles before emitting so normal rebalance transients
        // (which clear within a cycle or two) never reach the user. The
        // baseline dpu-imbalance/vdiff families are untouched — this gate
        // lives only on the peer-outlier path.
        // v1.173.0 — a different pack in the slot re-earns its 3 consecutive cycles.
        const hitKey = `${metric.key}-${d.sn}-${pk.num}-${pk.packSn ?? ''}`;
        seenHits.add(hitKey);
        const gate = bumpPeerHit(hitKey);
        if (!gate.emit) continue;

        const dir = v > med ? 'higher than' : 'lower than';
        // v0.93.0 (audit #14) — thermal peer-outlier warnings gate to the HOT
        // side only. A below-typical temperature on a heat-generating MPPT/pack
        // is benign (better cooling / lower duty), so the direction-agnostic |z|
        // must not raise a WARNING for a cold excursion. Demote cold-side thermal
        // outliers to INFO (still surfaced); non-thermal metrics keep the
        // symmetric |z| rule. Diagnostic path only — no alarm/safety consumer.
        const isThermal = metric.category === 'Thermal';
        // v1.187.1 — the cell-spread outlier is one-sided too. A spread LOWER than the siblings' is
        // the healthy direction: a better-balanced pack, or simply the first pack to report after
        // the knee relaxes. On 2026-09-30 14:00 Core 2 pack 3 had relaxed to 23 mV against a median
        // of 51 mV built from staler knee readings and was carded a WARNING at z 9.4; it ended the
        // charge as the best-balanced pack of five. The low side stays visible at info with
        // annunciate:false — not pushed, not spoken, not counted toward the condition, and through
        // autoTuneCounts not fed to the auto-tune rollups, so its benign short clears cannot help
        // demote the high side. This rule leaves the high side alone, and vdiff-warn / vdiff-crit judge every
        // pack against fixed limits whatever its siblings read. SoC and SoH keep the symmetric rule.
        const lowSpread = metric.key === 'voldiff' && v < med;
        const warnEligible = isThermal ? v > med : !lowSpread;
        const severity = z >= Z_WARN && warnEligible ? 'warning' : 'info';
        // v1.187.21 — A CELL-SPREAD WARNING IS PUSHED, NOT ANNOUNCED. Since v1.187.12 the pack's own
        // warning-level spread (vdiff-warn) is audible:false — a pack-health trend, not an event to
        // announce — and the critical line (vdiff-crit, at fixed limits) is the audible signal for a
        // cell spread. This outlier reports the same physical signal and was still an audible
        // warning. On 2026-10-12 it was the only speakable alert live and spoke a yellow at 18:31:59:
        // Core 2 pack 4 on an evening discharge at 63-65% SoC, raised 18:21:59 at 17 mV against a
        // sibling median of 4 mV (z 4.5, info), a warning once it read 20 mV (z 5.6), voiced when its
        // 10-minute speak hold ran out; the same pack's vdiff-warn rose at 18:36:59 and stayed off
        // the speakers. In the cleared ledger the family reached warning 7 times from 10-04 to 10-12. At
        // warning it now carries audible:false: the card and the PUSH stay (annunciate untouched —
        // v1.45.0 quieted vdiff-warn's push at the top of charge, widened to the whole plateau in
        // v1.187.14, on the premise that this engine still tracks a diverging pack). Info and the
        // low side are unchanged, and so are the thermal, SoC and SoH outliers, which still speak.
        //
        // This retires two v1.187.0 mechanisms that took this outlier off the speakers only in
        // specific windows. The TOP-OF-CHARGE gate (cellSpread.topOfChargeQuietSpread on the outlier
        // pack's own SoC and spread): on 2026-09-29 15:06-15:27 packs entered the knee one at a time,
        // whichever arrived first was an outlier at a 14 mV deviation (Core 5 pack 1 at 28 mV vs
        // 12-16; Core 1 pack 1 at 39 mV vs 12-19; both at 99% and charging), and it spoke four yellows
        // and an all-clear while the pack's own vdiff-warn was quiet under v1.45.0's plateauQuietWarn.
        // And alertMonitor.quietPeerSpreadUnderHeldCritical, which kept it quiet at the critical line
        // while the pack's vdiff-crit was held by a bounded cell-spread mute (the 09-29 Core 1 knee
        // voiced yellow / all-clear in place of the suppressed red). With the warning never audible
        // both were redundant, and they were removed rather than kept as gates that decide nothing.
        const spreadWarning = metric.key === 'voldiff' && severity === 'warning';
        out.push({
          id: `peer-${metric.key}-${d.sn}-${pk.num}`,
          severity,
          category: metric.category,
          source: 'learned',
          device: d.deviceName,
          coreNum: dpuNum(d.deviceName),
          packNum: pk.num,
          ...(pk.packSn ? { sourcePackSn: pk.packSn } : {}), // v1.173.0 — lets the residency check see a new pack under this id
          title: `${cap(metric.label)} — peer outlier`,
          detail: `${d.deviceName} Pack ${pk.num} ${metric.label} is ${metric.fmt(v)}, ${metric.fmt(absDev)} ${dir} the sibling-pack median of ${metric.fmt(med)} (peer z-score ${z.toFixed(1)}).${spreadWarning ? ' Cell-spread warnings are pushed, not announced; a cell imbalance at the critical line is announced.' : ''}${lowSpread ? ' A lower spread than its siblings is not a fault: shown for reference; not pushed or announced.' : ''}`,
          ...(spreadWarning ? { audible: false } : {}), // v1.187.21 — see spreadWarning above.
          // v1.187.1 — see lowSpread above.
          ...(lowSpread ? { annunciate: false, muteReason: PEER_SPREAD_LOW_MUTE_REASON } : {}),
          facts: [
            { label: 'This pack', value: metric.fmt(v) },
            { label: 'Sibling median', value: metric.fmt(med) },
            { label: 'Deviation', value: `${v > med ? '+' : '-'}${metric.fmt(absDev)}` },
            { label: 'Peer z-score', value: z.toFixed(1) },
            { label: 'Flag threshold', value: `info z≥${Z_INFO} · warning z≥${Z_WARN}` },
          ],
        });
      }
    }
  }
  // v0.13.2 — reset hysteresis for any (metric,sn,pack) that did NOT cross the
  // gate this cycle, so a lapsed condition must re-earn its 3 consecutive hits.
  prunePeerHitCounts(seenHits);
  return out;
}

/* ===================================================================
 * Learned alerting — phase 2: self-baseline anomaly detection.
 *
 * Each sensor learns its OWN normal range from history, bucketed by
 * hour-of-day (a ±1-hour window) so daily cycles don't false-alarm.
 * The current reading is compared to that sensor's typical value for
 * this time of day — catching "unusual for itself" deviations the
 * static thresholds and peer comparison both miss. Naturally cancels
 * positional bias (a pack that's always warm has a warm baseline).
 * =================================================================== */

const BASELINE_TTL_MS = 5 * 60 * 1000;        // recompute at most every 5 min
const BASELINE_HISTORY_MS = 14 * 24 * 60 * 60 * 1000;
const BASELINE_MIN_SPAN_MS = 2 * 24 * 60 * 60 * 1000; // need ≥2 days to baseline
const BASELINE_MIN_SAMPLES = 8;               // min samples in the hour-window
// v0.9.80 — sustained-excursion gate for duty-cycled load circuits. Bimodal
// loads (AC compressors) and the May→summer seasonal ramp leave the hour-of-
// day baseline dominated by the off/low state, so a single instantaneous
// compressor-on reading lands far outside it and the detector re-fired on
// every cycle (42h log: "East Air conditioner load unusual for the hour" ×13,
// West ×8). For flagged load targets, require the excursion to PERSIST across
// the recent real-time window before flagging: a stuck/faulted circuit holds;
// a normal compressor cycle does not. Thermal/SoC targets are unaffected.
const BASELINE_SUSTAINED_MS = 30 * 60 * 1000;   // excursion must hold this long
const BASELINE_SUSTAINED_FRAC = 0.6;            // ≥60% of recent samples past floor
const BASELINE_SUSTAINED_MIN_RECENT = 3;        // need ≥N recent samples to gate

interface BaselineTarget {
  sn: string;
  metric: string;                    // recorder metric name
  device: string;
  label: string;
  category: Alert['category'];
  coreNum: number | null;            // Core (DPU) number when applicable
  packNum: number | null;            // pack number when pack-scoped
  /** v1.173.0 — the physical pack (pack targets only), stamped on the alert as sourcePackSn. */
  packSn?: string | null;
  live: number | null;               // current value, in DISPLAY units
  floor: number;                     // min deviation worth flagging (display units)
  transform: (raw: number) => number; // history raw value → display units
  fmt: (v: number) => string;
  // v0.9.80 — when true, require the excursion to be SUSTAINED over the recent
  // real-time window (BASELINE_SUSTAINED_MS) before flagging. Set on bursty
  // duty-cycled SHP2 load circuits so AC compressor cycling doesn't re-fire.
  sustained?: boolean;
  /** v1.187.0 — the reading follows the Core's electrical load (an MPPT heatsink); see mpptBaselineVerdict. */
  loadCoupled?: boolean;
  /** v1.187.0 — the Core's live |in| + |out| watts (loadCoupled targets), or null when either reads null. */
  liveActivityW?: number | null;
}

/* v1.187.0 — THE MPPT SELF-BASELINE IS A LOAD-COUPLED READING.
 *
 * Measured on the house Cores over 16 days (10-minute buckets): an MPPT sits near 90 °F while
 * the Core is idle (|in| + |out| < 30 W) and near 120 °F whenever it carries 300 W or more,
 * whatever the load above that (300 W-1 kW, 1-3 kW and > 3 kW all have medians of 117-122 °F).
 * The temperature is a step function of the Core's OPERATING STATE, and the hour-of-day bucket
 * mixes both states. So the two-sided test raised a warning whenever the Core's state differed
 * from the bucket's majority: a Core idle at the reserve read "32 °F below its typical 118 °F"
 * (09-28: 14 of the 16 pushes before 15:00, the condition held yellow from 04:03, and the
 * rollup latched Rule 3 on the whole family), and a Core carrying a night charge against idle
 * nights read "36 °F above its typical 81 °F". Replaying the rule over those 16 days: 57
 * warning episodes on five Cores, every one of them cooler-than-typical or hotter under more
 * load than the hour usually sees.
 *
 * The test is kept only where it means something — an MPPT HOTTER than its typical beyond what
 * the Core's load can explain (a cooling or component fault):
 *   - cooler than typical: never a hazard (less heat than usual, almost always a lighter load).
 *     The peer path has demoted cold thermal outliers since v0.93.0 (audit #14); the
 *     self-baseline was never given the same rule.
 *   - hotter, with the load to explain it: the hour's typical load sits below the loaded
 *     plateau (MPPT_LOAD_PLATEAU_W), the Core stepped up by at least MPPT_LOAD_EXPLAINS_MIN_W
 *     within MPPT_LOAD_RECENT_MS, AND the reading is no hotter than that load can make it:
 *     at or below mpptLoadCeiling — the MPPT's OWN loaded temperature (the upper quartile of its
 *     14-day buckets settled at MPPT_LOAD_PLATEAU_W or more; MPPT_LOADED_REF_FALLBACK_F on thin
 *     history) plus the floor while the load runs, decaying back toward the hour's typical with
 *     the heatsink's cool-down (MPPT_COOL_TAU_MS) once it stops.
 *     v1.187.0 review — the first cut had NO temperature bound: any hot reading on an idle-typical
 *     hour with 300 W of recent load was quieted, so a failed MPPT fan at 144 °F during an
 *     outage-night 5 kW charge — the life-safety case — would have been info and silent. Nor was
 *     "the typical is already on the plateau" a sound proxy: `med` is a median over RAW
 *     change-detected samples, which over-weights a fluctuating loaded MPPT, so the temperature
 *     typical can sit on the plateau while the (time-weighted) load typical still reads idle.
 *     The ceiling judges the reading in the quantity that matters: a typical already at the
 *     loaded reference leaves no room above the floor at all. And a fixed 2 h load window was
 *     shorter than the cool-down it stood for (measured: 120 °F falls to ~105 °F one hour after
 *     the load stops, ~97 °F after two, with τ ≈ 1.5-2 h toward an idle ~88 °F): the envelope
 *     follows the decay instead of switching off at a cliff.
 * Both stay VISIBLE at info with the reason in the detail, and are annunciate:false: not pushed,
 * not spoken, not counted toward the broadcast condition, and — through autoTuneCounts — not
 * fed to the auto-tune rollups, so benign episodes cannot latch a silence on the hot side.
 * No activity evidence (no history, a null reading) leaves the hot side as it was: annunciating.
 * The absolute MPPT_TEMP band (alerts.ts) is untouched and covers heat under any load.
 * Pack cell and BMS-board targets are deliberately NOT load-gated: a pack warming while
 * electrically idle is exactly the internal-fault signature their baseline exists to catch. */
/** v1.187.0 — the load above the hour's typical that explains a hotter MPPT (the idle→active step). */
export const MPPT_LOAD_EXPLAINS_MIN_W = 300;
/** v1.187.0 — the loaded plateau: at or above this typical load, more load explains no extra heat;
 *  also the load at which a bucket counts toward the MPPT's own loaded reference. */
export const MPPT_LOAD_PLATEAU_W = 300;
/** v1.187.0 — the heatsink's cool-down time constant once the load stops (measured τ ≈ 1.5-2 h;
 *  the slower end, so a normal cool-down tail never reads as a fault). */
export const MPPT_COOL_TAU_MS = 2 * 60 * 60 * 1000;
/** v1.187.0 — how far back a load step still explains MPPT heat: 3 τ, where the cool-down
 *  allowance has fallen under 5 % of the loaded-to-typical span. */
export const MPPT_LOAD_RECENT_MS = 3 * MPPT_COOL_TAU_MS;
/** v1.187.0 — the loaded reference when the MPPT has fewer than BASELINE_MIN_SAMPLES settled loaded
 *  buckets in 14 days: the house Cores' measured settled upper quartile (121-123 °F), rounded down. */
export const MPPT_LOADED_REF_FALLBACK_F = 122;
/** v1.187.0 — consecutive plateau-load buckets (this one included) before an MPPT reading counts
 *  toward its loaded reference: 20-30 min under load, past the heat-up. */
export const MPPT_LOADED_SETTLE_BUCKETS = 3;
/** v1.187.0 — the MPPT metrics the one per-Core read fetches alongside the load. */
const MPPT_BASELINE_METRICS = ['mppt_hv_temp', 'mppt_lv_temp'] as const;
/** v1.187.0 — activity history bucket (the recorder writes each metric at least every 5 min). */
const MPPT_ACTIVITY_BUCKET_SEC = 600;

export type MpptBaselineVerdict = 'anomalous' | 'cooler' | 'load-explained';
/**
 * v1.187.0 — the hottest reading a load step explains, in display units: the MPPT's own loaded
 * reference plus the floor while the load runs (`loadAgoMs` 0), decaying toward `typical` + the
 * floor with MPPT_COOL_TAU_MS once it stops. A reference at or below the typical explains
 * nothing above the floor. Pure.
 */
export function mpptLoadCeiling(p: { typical: number; floor: number; loadedRef: number; loadAgoMs: number }): number {
  const span = Math.max(0, p.loadedRef - p.typical);
  return p.typical + span * Math.exp(-Math.max(0, p.loadAgoMs) / MPPT_COOL_TAU_MS) + p.floor;
}
/**
 * v1.187.0 — what a past-floor MPPT self-baseline deviation means. `anomalous` keeps the
 * normal severity rule and annunciates; the other two are on-screen only. Null activity is
 * never read as "explained": missing evidence must not quiet the hot side. `live`, `typical`,
 * `floor` and `loadedRef` are in display units (°F). Pure.
 */
export function mpptBaselineVerdict(p: {
  dirSign: number;
  typicalActivityW: number | null;
  /** ms since the Core last carried its typical + MPPT_LOAD_EXPLAINS_MIN_W (0 = it does now); null = no such step. */
  loadAgoMs: number | null;
  live: number;
  typical: number;
  floor: number;
  loadedRef: number;
}): MpptBaselineVerdict {
  if (p.dirSign < 0) return 'cooler';
  if (p.typicalActivityW == null || p.loadAgoMs == null) return 'anomalous';
  if (p.typicalActivityW >= MPPT_LOAD_PLATEAU_W) return 'anomalous';
  if (p.loadAgoMs > MPPT_LOAD_RECENT_MS) return 'anomalous';
  const ceiling = mpptLoadCeiling({ typical: p.typical, floor: p.floor, loadedRef: p.loadedRef, loadAgoMs: p.loadAgoMs });
  return p.live <= ceiling ? 'load-explained' : 'anomalous';
}

/** v1.187.0 — a Core's load context for its MPPT verdicts (coreActivityContext). */
export interface CoreActivityContext {
  /** Median |in| + |out| over the hour window's buckets; null below BASELINE_MIN_SAMPLES. */
  typicalW: number | null;
  /** Peak |in| + |out| over the last MPPT_LOAD_RECENT_MS, the live reading included. */
  recentMaxW: number | null;
  /** ms since the Core last carried typicalW + MPPT_LOAD_EXPLAINS_MIN_W or more: 0 when the live
   *  reading does, else from the END of the latest such bucket; null with no typical or no step. */
  loadAgoMs: number | null;
  /** Per MPPT metric (raw units): the upper quartile of its buckets where the Core had carried
   *  MPPT_LOAD_PLATEAU_W or more for MPPT_LOADED_SETTLE_BUCKETS buckets; null below
   *  BASELINE_MIN_SAMPLES such buckets. */
  loadedRaw: ReadonlyMap<string, number | null>;
}

/**
 * v1.187.0 — a Core's load context from one bucketed read of `total_in` / `total_out` (|in| +
 * |out|, the v1.108.0 idle measure) and its MPPT temperatures: the typical load for the current
 * hour window, the peak load over the last MPPT_LOAD_RECENT_MS, how long ago the last load step
 * was, and each MPPT's own loaded reference. A bucket counts only where both load metrics have
 * a value. The typical needs BASELINE_MIN_SAMPLES buckets, like the temperature bucket it is
 * compared with; the live reading joins the recent window. Pure.
 */
export function coreActivityContext(
  rows: ReadonlyMap<string, ReadonlyArray<{ ts: number; value: number }>>,
  windowHours: ReadonlySet<number>,
  nowMs: number,
  liveW: number | null,
  bucketMs: number,
): CoreActivityContext {
  const inByTs = new Map<number, number>();
  for (const p of rows.get('total_in') ?? []) if (Number.isFinite(p.value)) inByTs.set(p.ts, p.value);
  const activityByTs = new Map<number, number>();
  const hourly: number[] = [];
  const live = liveW != null && Number.isFinite(liveW) ? liveW : null;
  let recentMaxW: number | null = live;
  for (const p of rows.get('total_out') ?? []) {
    const vin = inByTs.get(p.ts);
    if (vin == null || !Number.isFinite(p.value)) continue;
    const w = Math.abs(vin) + Math.abs(p.value);
    activityByTs.set(p.ts, w);
    if (windowHours.has(siteHour(p.ts))) hourly.push(w);
    if (p.ts + bucketMs > nowMs - MPPT_LOAD_RECENT_MS) recentMaxW = recentMaxW == null ? w : Math.max(recentMaxW, w);
  }
  const typicalW = hourly.length >= BASELINE_MIN_SAMPLES ? median(hourly) : null;
  let loadAgoMs: number | null = null;
  if (typicalW != null) {
    const step = typicalW + MPPT_LOAD_EXPLAINS_MIN_W;
    if (live != null && live >= step) loadAgoMs = 0;
    else {
      let lastTs: number | null = null;
      for (const [ts, w] of activityByTs) if (w >= step && (lastTs == null || ts > lastTs)) lastTs = ts;
      if (lastTs != null) loadAgoMs = Math.max(0, nowMs - (lastTs + bucketMs));
    }
  }
  // The loaded reference is the UPPER QUARTILE of the SETTLED buckets: the bucket and the
  // MPPT_LOADED_SETTLE_BUCKETS - 1 before it all carried the plateau load, so the heat-up of a
  // short load does not drag it down, and the top of the normal loaded range rather than its
  // middle. Replayed over 14 days (5 min steps, raw samples): the median of ALL loaded buckets
  // (101 °F on a Core cycling short 600 W loads, 118 °F once settled) left 18 warning episodes on
  // two Cores; the settled median 7 (one Core whose top-of-cycle 126-127 °F sat 1 °F over); the
  // settled upper quartile none. On the house Cores it is 121-123 °F, 0-2 °F above the median.
  const settled = (ts: number): boolean => {
    for (let k = 0; k < MPPT_LOADED_SETTLE_BUCKETS; k++) {
      if ((activityByTs.get(ts - k * bucketMs) ?? 0) < MPPT_LOAD_PLATEAU_W) return false;
    }
    return true;
  };
  const loadedRaw = new Map<string, number | null>();
  for (const metric of MPPT_BASELINE_METRICS) {
    const loaded: number[] = [];
    for (const p of rows.get(metric) ?? []) if (Number.isFinite(p.value) && settled(p.ts)) loaded.push(p.value);
    loadedRaw.set(metric, loaded.length >= BASELINE_MIN_SAMPLES ? upperQuartile(loaded) : null);
  }
  return { typicalW, recentMaxW, loadAgoMs, loadedRaw };
}

/** v1.187.0 — the upper quartile (nearest rank below) of a non-empty list. Pure. */
function upperQuartile(xs: readonly number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(0.75 * (s.length - 1))];
}

/** v1.187.0 — the Core's live load for the MPPT gate, or null when either side is unknown. */
function liveCoreActivityW(inW: number | null, outW: number | null): number | null {
  return inW == null || outW == null ? null : Math.abs(inW) + Math.abs(outW);
}

const tempFmt = (v: number) => `${Math.round(v)}°F`;
const wattFmt = (v: number) => `${Math.round(v)} W`;

function buildBaselineTargets(devices: Record<string, DeviceSnapshot>): BaselineTarget[] {
  const targets: BaselineTarget[] = [];
  for (const d of Object.values(devices)) {
    if (!d.online || !d.projection) continue;
    if (d.projection.kind === 'dpu') {
      const p = d.projection;
      const core = dpuNum(d.deviceName);
      // v1.187.0 — load-coupled: see mpptBaselineVerdict.
      const mppt = (metric: string, label: string, c: number | null) =>
        targets.push({ sn: d.sn, metric, device: d.deviceName, label, category: 'Thermal', coreNum: core, packNum: null, live: c == null ? null : cToF(c), floor: 9, transform: cToF, fmt: tempFmt, loadCoupled: true, liveActivityW: liveCoreActivityW(p.totalInWatts, p.totalOutWatts) });
      mppt('mppt_hv_temp', 'HV MPPT temperature', p.mpptHvTemp);
      mppt('mppt_lv_temp', 'LV MPPT temperature', p.mpptLvTemp);
      for (const pk of p.packs) {
        targets.push({ sn: d.sn, metric: `pack${pk.num}_temp`, device: d.deviceName, label: 'cell temperature', category: 'Thermal', coreNum: core, packNum: pk.num, packSn: pk.packSn, live: pk.temp == null ? null : cToF(pk.temp), floor: 9, transform: cToF, fmt: tempFmt });
        targets.push({ sn: d.sn, metric: `pack${pk.num}_board`, device: d.deviceName, label: 'BMS board temperature', category: 'Thermal', coreNum: core, packNum: pk.num, packSn: pk.packSn, live: pk.hwBoardTemp == null ? null : cToF(pk.hwBoardTemp), floor: 11, transform: cToF, fmt: tempFmt });
      }
    } else if (d.projection.kind === 'shp2') {
      const sp = d.projection as Shp2Projection;
      for (const pc of sp.pairedCircuits) {
        targets.push({ sn: d.sn, metric: `pair${pc.primaryCh}_w`, device: d.deviceName, label: `${pc.name} load`, category: 'SHP2', coreNum: null, packNum: null, live: pc.watts, floor: 500, transform: (x) => x, fmt: wattFmt, sustained: true });
      }
      // v0.6.0 — per-circuit baseline anomaly. Skip circuits already covered
      // by a paired-circuit aggregate target. Same robust median+MAD test
      // against each circuit's own hour-of-day history; catches operational
      // anomalies like "fridge running 3 kW for 6 h when typical is 200 W"
      // without per-circuit thresholds.
      const pairedChs = new Set<number>();
      for (const pc of sp.pairedCircuits) {
        pairedChs.add(pc.primaryCh);
        if (pc.secondaryCh != null) pairedChs.add(pc.secondaryCh);
      }
      for (const c of sp.circuits) {
        if (pairedChs.has(c.ch)) continue;
        if (c.watts == null) continue;
        targets.push({
          sn: d.sn,
          metric: `ch${c.ch}_w`,
          device: d.deviceName,
          label: `${c.name || `Circuit ${c.ch}`} load`,
          category: 'SHP2',
          coreNum: null,
          packNum: null,
          live: c.watts,
          floor: 500,
          transform: (x) => x,
          fmt: wattFmt,
          sustained: true,
        });
      }
    }
  }
  return targets;
}

let baselineCache: { ts: number; alerts: Alert[] } | null = null;


/** v1.42.0 — regime-shift detector for the self-baseline family. The baseline
 *  is a ROLLING 14-day hour-of-day median with no stored model, so a persistent
 *  behavior change (e.g. two AC zones swapping duty) is fully absorbed once the
 *  new pattern is the window majority (~7 days) — but until then the family
 *  re-fires "unusual for the hour" on a pattern that is plainly the new normal.
 *  This counts TRAILING consecutive days whose daily bucket-median deviates in
 *  the same direction past the floor; at ≥ REGIME_SHIFT_MIN_DAYS the alert
 *  says what is happening and stops annunciating while absorption completes.
 *  PURE. */
export const REGIME_SHIFT_MIN_DAYS = 5;
export function regimeShiftDays(
  bucketPts: ReadonlyArray<{ ts: number; v: number }>,
  med: number,
  floor: number,
  dirSign: number,
  nowMs: number,
): number {
  const DAY = 86_400_000;
  let days = 0;
  for (let d = 0; d < 14; d++) {
    const lo = nowMs - (d + 1) * DAY;
    const hi = nowMs - d * DAY;
    const vals = bucketPts.filter((p) => p.ts >= lo && p.ts < hi).map((p) => p.v).sort((a, b) => a - b);
    if (vals.length === 0) {
      if (d === 0) continue; // today's bucket may simply not have samples yet
      break;
    }
    const dayMed = vals[vals.length >> 1];
    if (Math.sign(dayMed - med) === dirSign && Math.abs(dayMed - med) >= floor) days++;
    else break;
  }
  return days;
}

/** Phase 2 learned alerts: per-sensor self-baseline. Cached ~5 min. */
/**
 * v1.184.0 — the v1.79.0 starved-feed rule, on the MAIN thread where the message-rate-floor state
 * lives: drop a `baseline-*` anomaly whose device's feed has collapsed — its spot values are
 * minutes old against a healthy-cadence baseline — EXCEPT a collapse held only because the device
 * is electrically idle (v1.158.0 idle-held: its session is healthy, idle packs just report slowly),
 * which must not blind anomaly detection on that Core for the whole idle night. Pure.
 */
export function starvedFeedSns(collapsedSns: readonly string[], idleHeldSns: ReadonlySet<string>): Set<string> {
  return new Set(collapsedSns.filter((sn) => !idleHeldSns.has(sn)));
}

export function applyStarvedFeedFilter(alerts: Alert[], collapsedSns: readonly string[], idleHeldSns: ReadonlySet<string>): Alert[] {
  const starved = starvedFeedSns(collapsedSns, idleHeldSns);
  if (starved.size === 0) return alerts;
  return alerts.filter((a) => !(a.id.startsWith('baseline-') && a.sourceSn != null && starved.has(a.sourceSn)));
}

export function computeBaselineAlerts(devices: Record<string, DeviceSnapshot>, recorder: Recorder): Alert[] {
  if (baselineCache && Date.now() - baselineCache.ts < BASELINE_TTL_MS) {
    return baselineCache.alerts;
  }
  const out: Alert[] = [];
  const now = Date.now();
  const curHour = siteHour(now);
  const windowHours = new Set([(curHour + 23) % 24, curHour, (curHour + 1) % 24]);

  // v1.79.0 — suppress baseline anomalies on a starved feed (spot values minutes old against
  // a healthy-cadence baseline). v1.158.0 NOTE, deliberately UNCHANGED: this reads the raw
  // collapse set, so a collapse held on an idle pack also holds this family for the life of the
  // hold (9h30m on 2026-09-13/14). Filtering it to the quorum's active set would resume raises
  // on a pack whose feed really is low-cadence; that needs evidence the raises are meaningful
  // there, not a same-day change to a life-safety alert path.
  // v1.187.0 — each Core's activity context, fetched only for a HOT MPPT excursion (the one case
  // the verdict reads it) and at most once per Core per pass: one bucketed read of the load and
  // both MPPT temperatures (the loaded reference behind mpptLoadCeiling).
  const activityBySn = new Map<string, CoreActivityContext>();
  const activityFor = (sn: string, liveW: number | null) => {
    let a = activityBySn.get(sn);
    if (!a) {
      try {
        const rows = recorder.queryMulti(sn, ['total_in', 'total_out', ...MPPT_BASELINE_METRICS], now - BASELINE_HISTORY_MS, now, MPPT_ACTIVITY_BUCKET_SEC);
        a = coreActivityContext(rows, windowHours, now, liveW, MPPT_ACTIVITY_BUCKET_SEC * 1000);
      } catch {
        // no evidence: the hot side stays annunciating
        a = { typicalW: null, recentMaxW: null, loadAgoMs: null, loadedRaw: new Map() };
      }
      activityBySn.set(sn, a);
    }
    return a;
  };
  for (const t of buildBaselineTargets(devices)) {
    if (t.live == null || !Number.isFinite(t.live)) continue;
    const pts = recorder.query(t.sn, t.metric, now - BASELINE_HISTORY_MS, now);
    if (pts.length < BASELINE_MIN_SAMPLES) continue;
    if (pts[pts.length - 1].ts - pts[0].ts < BASELINE_MIN_SPAN_MS) continue; // not enough span

    // Samples within ±1 hour of the current hour-of-day (timestamps kept for
    // the v1.42.0 regime-shift check below).
    const bucketPts = pts
      .filter((p) => windowHours.has(siteHour(p.ts)))
      .map((p) => ({ ts: p.ts, v: t.transform(p.value) }))
      .filter((p) => Number.isFinite(p.v));
    const bucket = bucketPts.map((p) => p.v);
    if (bucket.length < BASELINE_MIN_SAMPLES) continue;

    const med = median(bucket);
    const m = mad(bucket, med);
    const absDev = Math.abs(t.live - med);
    if (absDev < t.floor) continue;

    // v0.9.80 — sustained-excursion gate for bursty load circuits. The hour-of-
    // day bucket is dominated by the off/low state, so a single compressor-on
    // reading reads as a huge outlier and re-fires every cycle. Require the
    // excursion to PERSIST: a majority of the recent real-time samples (NOT the
    // hour-of-day bucket — the actual last BASELINE_SUSTAINED_MS of readings)
    // must sit on the same side of the median, past the floor. A stuck/faulted
    // circuit clears this; a normal AC compressor cycle does not. Filtered by
    // timestamp so recorder row order is irrelevant.
    if (t.sustained) {
      const dirSign = Math.sign(t.live - med);
      const recent = pts.filter((p) => p.ts >= now - BASELINE_SUSTAINED_MS);
      if (recent.length >= BASELINE_SUSTAINED_MIN_RECENT) {
        const agree = recent.filter((p) => {
          const v = t.transform(p.value);
          return Number.isFinite(v) && Math.sign(v - med) === dirSign && Math.abs(v - med) >= t.floor;
        }).length;
        if (agree < Math.ceil(recent.length * BASELINE_SUSTAINED_FRAC)) continue;
      }
    }

    // v1.1.0 — MAD-floored modified z. The hour-of-day bucket for a steady circuit has a
    // near-zero MAD (an AC idling at 135 W), so the raw statistic blew up: an operator-facing
    // HA notification literally read "z 610.4". That also COLLAPSED this severity gate —
    // every past-floor deviation landed far above Z_WARN, so `z` stopped discriminating and
    // only `t.floor` did any work. Flooring MAD makes a floor-sized deviation with zero
    // scatter score exactly Z_INFO (matching the peer path's v0.13.2 reasoning: a bare
    // floor-cross is INFO, not a warning), and a warning now needs ~1.43× the floor — or
    // real scatter. Absolute-threshold alarms (alerts.ts CELL_TEMP etc.) are untouched.
    const z = robustZ(t.live, med, m, t.floor, Z_INFO);
    if (z < Z_INFO) continue;

    // t_selfbaseline — cap severity at INFO for sustained/bursty duty-cycled
    // load circuits (t.sustained: AC compressors etc, set in buildBaselineTargets
    // on SHP2 pairedCircuits/per-circuit loads). The BASELINE_SUSTAINED_* gate
    // above already proves the excursion is real, but for a bimodal on/off
    // circuit the hour-of-day median sits near the OFF state, so a normal
    // on-cycle during hot weather scores a huge z (observed 19-48 in
    // production, EVERY compressor cycle) and always clears Z_WARN. A
    // duration-based gate cannot fix this: a genuinely long hot-day AC run
    // duty-cycles identically to a stuck circuit, so widening the sustain
    // window only delays the same flood, it doesn't stop it. Circuit-level
    // faults on these same circuits are already covered by the dedicated
    // absolute-threshold `circuit-overload-<ch>` alert (alerts.ts, breaker-
    // capacity based, duty-cycle agnostic), so demoting this statistical
    // family to INFO for bursty targets loses no safety coverage — the
    // anomaly stays fully visible (facts + z-score intact) at INFO, it just
    // stops competing for warning-severity attention. Thermal/SoC
    // self-baseline targets (t.sustained unset) are unaffected and keep the
    // normal z >= Z_WARN rule.
    // v1.187.0 — MPPT targets: cooler-than-typical and load-explained heat are info and
    // on-screen only (mpptBaselineVerdict); only an unexplained hot excursion keeps the rule.
    const activity = t.loadCoupled && t.live > med ? activityFor(t.sn, t.liveActivityW ?? null) : null;
    // v1.187.0 review — the MPPT's own loaded temperature bounds what its load can explain.
    // loadCoupled targets are the MPPTs, so the fallback is in their display unit (°F).
    const loadedRaw = activity?.loadedRaw.get(t.metric) ?? null;
    const loadedFromHistory = loadedRaw != null && Number.isFinite(t.transform(loadedRaw));
    const loadedRef = loadedFromHistory ? t.transform(loadedRaw!) : MPPT_LOADED_REF_FALLBACK_F;
    const mpptVerdict: MpptBaselineVerdict | null = t.loadCoupled
      ? mpptBaselineVerdict({
        dirSign: Math.sign(t.live - med), typicalActivityW: activity?.typicalW ?? null, loadAgoMs: activity?.loadAgoMs ?? null,
        live: t.live, typical: med, floor: t.floor, loadedRef,
      })
      : null;
    const loadCeiling = activity?.loadAgoMs != null && activity.loadAgoMs <= MPPT_LOAD_RECENT_MS
      ? mpptLoadCeiling({ typical: med, floor: t.floor, loadedRef, loadAgoMs: activity.loadAgoMs })
      : null; // shown only while a load step is within the lookback
    const mpptQuiet = mpptVerdict === 'cooler' || mpptVerdict === 'load-explained';
    const severity = t.sustained || mpptQuiet ? 'info' : (z >= Z_WARN ? 'warning' : 'info');
    // Finding #31 — the printed deviation must reconcile with the printed live/
    // typical figures. absDev is full-precision, but t.fmt() (tempFmt/wattFmt)
    // rounds live and med INDEPENDENTLY for display, so |round(live)-round(med)|
    // can differ from round(absDev) by ±1 (e.g. "101°F — 12°F above … 90°F"
    // where 101-90=11). Derive the displayed deviation from the SAME rounded
    // figures the reader sees, not from the unrounded absDev, so the three
    // numbers always add up. Detection (the floor gate above and z-score) still
    // uses the full-precision absDev/med — only display changes here.
    // v1.79.0 — no anomaly raises from a starved feed (2026-08-16 07:01: the MPPT-temp family
    // fired off devices in msg-rate collapse). v1.184.0 — applied by the alert monitor on the MAIN
    // thread (applyStarvedFeedFilter): this runs in the analytics worker, where the rate-floor
    // collapse state is never set, so the check here was always empty and the guard never fired.
    const dispLive = Math.round(t.live);
    const dispMed = Math.round(med);
    const dispAbsDev = Math.abs(dispLive - dispMed);
    const dir = dispLive >= dispMed ? 'above' : 'below';
    const spanDays = ((pts[pts.length - 1].ts - pts[0].ts) / 86_400_000).toFixed(1);
    const subj = t.packNum != null ? `${t.device} Pack ${t.packNum}` : t.device;
    // v1.42.0 — a deviation that has held the same direction for days is a NEW
    // NORMAL the rolling baseline is still absorbing, not an anomaly worth
    // annunciating. Say so and go quiet; full absorption ≈ half the 14-day
    // window after the change.
    const shiftDays = regimeShiftDays(bucketPts, med, t.floor, Math.sign(t.live - med), now);
    const regime = shiftDays >= REGIME_SHIFT_MIN_DAYS;
    const regimeNote = regime
      ? ` This deviation has persisted ${shiftDays} consecutive days — reading as a new normal pattern the rolling baseline is absorbing (~${Math.max(1, 8 - shiftDays)} day(s) to full absorption); silenced meanwhile.`
      : '';
    // v1.187.0 — say WHY an MPPT deviation is on-screen only, in the detail and in muteReason
    // (diagnostic only — the log line names it; nothing reads it to decide a mute).
    const loadAgoMin = activity?.loadAgoMs != null ? Math.round(activity.loadAgoMs / 60_000) : null;
    const mpptNote = mpptVerdict === 'cooler'
      ? ' A cooler MPPT is not a hazard: it is producing less heat than usual for this hour, almost always because the Core is carrying less load. Shown for reference; not pushed or announced.'
      : mpptVerdict === 'load-explained' && activity?.recentMaxW != null && activity.typicalW != null && loadCeiling != null
        ? ` The Core has carried up to ${Math.round(activity.recentMaxW)} W in the last ${MPPT_LOAD_RECENT_MS / 3_600_000} h against a typical ${Math.round(activity.typicalW)} W for this hour${loadAgoMin ? ` (the load stepped down ${loadAgoMin} min ago)` : ''}, and the reading is within what that load explains: up to ${t.fmt(loadCeiling)} (this MPPT runs ${t.fmt(loadedRef)} under load${loadedFromHistory ? '' : ', a measured default — too little loaded history'}, cooling toward ${t.fmt(med)} once the load stops). Shown for reference; not pushed or announced. The absolute MPPT temperature alarm still applies.`
        : '';
    const muteReason = mpptVerdict === 'cooler' ? 'cooler than typical, not a hazard'
      : mpptVerdict === 'load-explained' ? "heat explained by the Core's load"
      : regime ? 'a new normal the baseline is absorbing' : null;
    out.push({
      id: `baseline-${t.metric}-${t.sn}`,
      sourceSn: t.sn, // v1.184.0 — for the main-thread starved-feed filter
      severity,
      ...(regime || mpptQuiet ? { annunciate: false } : {}),
      ...(muteReason != null ? { muteReason } : {}),
      category: t.category,
      source: 'learned',
      device: t.device,
      coreNum: t.coreNum,
      packNum: t.packNum,
      ...(t.packSn ? { sourcePackSn: t.packSn } : {}),
      title: `${cap(t.label)} unusual for the hour`,
      detail: `${subj} ${t.label} is ${t.fmt(t.live)} — ${t.fmt(dispAbsDev)} ${dir} its typical ${t.fmt(med)} for this hour (baseline: ${spanDays} days of history, ${bucket.length} samples; z ${z.toFixed(1)}).${mpptNote}${regimeNote}`,
      facts: [
        { label: 'Current reading', value: t.fmt(t.live) },
        { label: 'Typical (this hour)', value: t.fmt(med) },
        { label: 'Deviation', value: `${dispLive >= dispMed ? '+' : '-'}${t.fmt(dispAbsDev)}` },
        { label: 'Baseline window', value: `${spanDays} d, ${bucket.length} samples` },
        { label: 'z-score', value: z.toFixed(1) },
        // v1.187.0 — the load evidence a hot MPPT verdict read.
        ...(activity?.recentMaxW != null ? [{ label: `Core load (peak, last ${MPPT_LOAD_RECENT_MS / 3_600_000} h)`, value: wattFmt(activity.recentMaxW) }] : []),
        ...(activity?.typicalW != null ? [{ label: 'Core load (typical, this hour)', value: wattFmt(activity.typicalW) }] : []),
        // v1.187.0 review — and the temperature bound it was judged against.
        ...(activity != null ? [{ label: `MPPT under load${loadedFromHistory ? '' : ' (default)'}`, value: t.fmt(loadedRef) }] : []),
        ...(loadCeiling != null ? [{ label: 'Load-explained ceiling', value: t.fmt(loadCeiling) }] : []),
      ],
    });
  }

  // Don't cache a result computed before any device projections exist.
  if (Object.values(devices).some((d) => d.projection) && cacheWritable()) baselineCache = { ts: now, alerts: out };
  return out;
}

/* ===================================================================
 * Learned alerting — phase 3: degradation & runtime forecasting.
 *
 * Runtime: regress the SHP2 backup % over a trailing window → a depletion
 * forecast based on the actual recent average draw (steadier than EcoFlow's
 * instantaneous estimate). Degradation: regress per-pack SoH and cell-imbalance
 * history → project when each crosses a threshold. Degradation needs weeks of
 * data; it is hard-gated and stays silent until the trend is real.
 * =================================================================== */

const FORECAST_TTL_MS = 10 * 60 * 1000;
const FORECAST_HISTORY_MS = 14 * 24 * 60 * 60 * 1000;
const RUNTIME_TRAIL_MS = 3 * 60 * 60 * 1000;        // trailing window for discharge rate
const DEGRADE_MIN_SPAN_MS = 5 * 24 * 60 * 60 * 1000; // need ≥5 days for a degradation trend
const DEGRADE_MIN_R2 = 0.25;                         // trend must explain ≥25% of variance
// v0.54.3 — the SoH-decline forecast (forecast-soh) uses its OWN, tighter gates than the
// shared ones above. The shared gates still drive the cell-imbalance forecast — a faster-
// moving signal that must KEEP its 5-day early-warning span (a rising imbalance can cross
// 50 mV in weeks). SoH/EOL is the opposite: it must NOT be projected from a fortnight of
// early-life BMS fullCap settling, so it needs a long baseline + a clear fit.
const SOH_FORECAST_HISTORY_MS = 120 * 24 * 60 * 60 * 1000; // 120d baseline (vs 14d) — a real LFP fade (~2-3%/yr) is far below the SoH quantization noise over a fortnight
const SOH_DEGRADE_MIN_SPAN_MS = 45 * 24 * 60 * 60 * 1000;  // ≥45 days of span before any EOL projection (vs 5d)
const SOH_DEGRADE_MIN_R2 = 0.5;                            // the decline must explain ≥50% of variance (vs 0.25)
// Physically-plausible SoH fade ceiling. Real LFP degrades ~2-3 %/yr; a regression implying a
// faster fade is BMS fullCap-recalibration settling / quantization noise, not a trustworthy EOL
// trajectory. With this ceiling + the noise floor (sohSignalBelowFloor) + the <3yr-to-85% gate,
// forecast-soh fires only on an ABNORMAL, sustained ~6-10 %/yr decline. By design it does NOT
// alert on a pack's normal, healthy 2-3 %/yr aging — that would be alarm fatigue, the SoH
// threshold alarm backstops the absolute level, and a >10 %/yr "fade" is settling/noise.
const MAX_SOH_FADE_PCT_PER_YEAR = 10;

/** v0.55.0 — physical ceiling on predicted EV-charging load per hour, per charger: a residential
 *  charger tops out near 11.5 kW (48 A × 240 V). v1.191.0 — the EV_MAX_LOAD_W option (limits.ts),
 *  11520 W while unset; EV_CHARGER_COUNT says how many chargers share the site (1 while unset). */
const EV_MAX_LOAD_W = limits.evMaxLoadW;
const EV_CHARGER_COUNT = limits.evChargerCount;

/**
 * v0.55.0 — fold predicted EV-charging sessions into a per-hour watt map for the load forecast.
 * The home has ONE EVSE, so overlapping predicted sessions are ALTERNATIVES (uncertainty about
 * which recurring window fires), not two cars at once — so each covered hour takes the MAX
 * single-session watts, not the SUM. The old SUM stacked long overlapping windows into a
 * physically-impossible ~17 kW (one Tesla session is ≤11.5 kW), which projected the overnight
 * pool to 0% and inflated the forecast-soc-dip warning (latent false runway-critical if islanded).
 * Each session is also hard-capped at `maxW` so a single anomalous recorded session can't inflate it.
 * v0.56.0 — each session is also weighted by its recurrence `probability` (expected-value load):
 * a charger seen on only 3 of ~28 days contributes ~11% of its watts, so a sometimes-charger no
 * longer hard-projects an overnight 0%. (Omitted probability ⇒ 1.0, so existing callers/tests are
 * unchanged.) The cap is applied to the REAL session first (a physical ceiling), THEN the weight.
 */
export function evLoadByHour(
  sessions: Array<{ ts: number; durationHours: number; watts: number; probability?: number }>,
  maxW: number = EV_MAX_LOAD_W,
  chargers: number = EV_CHARGER_COUNT,
): Map<number, number> {
  // v1.191.0 (E2) — with two or more chargers, overlapping sessions can be two cars at once: each
  // hour takes the SUM, capped at chargers × maxW. One charger (or none) keeps the MAX.
  const sum = Number.isInteger(chargers) && chargers >= 2;
  const byHour = new Map<number, number>();
  for (const sess of sessions) {
    const wholeHours = Math.max(1, Math.ceil(sess.durationHours));
    const w = Math.min(sess.watts, maxW) * clamp01(sess.probability ?? 1);
    for (let i = 0; i < wholeHours; i++) {
      const heKey = Math.floor((sess.ts + i * 3_600_000) / 3_600_000);
      const prev = byHour.get(heKey) ?? 0;
      byHour.set(heKey, sum ? Math.min(chargers * maxW, prev + w) : Math.max(prev, w));
    }
  }
  return byHour;
}

let forecastCache: { ts: number; alerts: Alert[]; depletionGate: boolean; basisId: string; poolRead: boolean } | null = null;
/** Test seam — clear the forecast-alert cache so successive scenarios recompute. */
export function resetForecastAlertsCache(): void { forecastCache = null; }

/** Phase 3 learned alerts: runtime forecast + degradation projections. Cached ~10 min. */
/** v1.181.0 — the grid rule for `forecast-runtime-*`, applied on the MAIN thread with the live
 *  resolver: while the grid is backstopping, a warning becomes info and the detail says why.
 *  Pure; returns new objects (the worker's cached alerts are never mutated). */
// v1.186.3 — "available as backup": `backstopping` does not mean the grid is supplying the house.
export const RUNTIME_GRID_NOTE = ' The grid is available as backup, so this is informational — it applies only if you island.';
export function applyRuntimeGrid(alerts: Alert[], gridBackstopping: boolean): Alert[] {
  if (!gridBackstopping) return alerts;
  return alerts.map((a) => !a.id.startsWith('forecast-runtime-') ? a : {
    ...a,
    severity: a.severity === 'warning' ? 'info' : a.severity,
    detail: `${a.detail ?? ''}${RUNTIME_GRID_NOTE}`,
  });
}

export function computeForecastAlerts(devices: Record<string, DeviceSnapshot>, recorder: Recorder, forecast?: DayForecast): Alert[] {
  const list = Object.values(devices);
  // v1.185.0 — the HOUSE panel, and only while it is online (unchanged gate).
  const housePanel = findShp2(devices);
  const shp2 = housePanel?.online ? housePanel : undefined;
  // v0.41.0 — the runtime depletion alert is gated on whether the diurnal day-forecast
  // ALSO projects reaching the reserve floor, so the emitted alert set now depends on
  // `forecast`. The time-based cache therefore has to key on that gate too: without it, a
  // call within the TTL carrying a different forecast (or `undefined`) would return alerts
  // computed under the PREVIOUS forecast and wrongly suppress/emit the runtime alert
  // (flagged in the v0.41.0 Copilot review). We key on the gate BOOLEAN — not the raw
  // minProjectedSoc — so the cache still survives the per-cycle forecast jitter and only
  // invalidates when the depletion verdict actually flips.
  const reserveForGate = ownerFloorOr(shp2?.projection.backupReserveSoc, RESERVE_FALLBACK_PCT); // v1.227.0 — the owner's, as the runway's
  // v0.41.0 (Copilot follow-up) — compare against the forecast's OWN reserve floor when it
  // carries one: `minProjectedSoc` was projected relative to `forecast.reserveSoc` (see
  // getDayForecast, which sets reserveSoc = backupReserveSoc ?? 15). Falling back to the live
  // SHP2 reserve keeps the gate self-consistent even if a caller passes a forecast that
  // doesn't exactly match the current SHP2 snapshot (stale/synthetic inputs). The comparison
  // is STRICTLY below reserve (`<`) — matching getDayForecast's own depletion alert
  // (`df.minProjectedSoc < df.reserveSoc`); a projection that merely touches the floor must
  // NOT flip this gate while the forecast card still reads "stays above the reserve floor"
  // (that exact-boundary mismatch would re-introduce the cross-card contradiction this fixes).
  const diurnalConfirmsDepletion =
    forecast != null &&
    forecast.minProjectedSoc != null &&
    forecast.minProjectedSoc < (forecast.reserveSoc ?? reserveForGate);
  // v1.220.0 — and on the series the forecast counts: the texts quote its figures.
  const basisId = alarmBasisId(forecast);
  // v1.220.1 — and on a readable pool percent: a list made without one has no runtime alert, and served from here once the
  // percent was back it read as that alert having ended.
  const poolRead = shp2?.projection.backupBatPercent != null;
  if (
    forecastCache &&
    forecastCache.poolRead === poolRead &&
    forecastCache.depletionGate === diurnalConfirmsDepletion &&
    forecastCache.basisId === basisId &&
    Date.now() - forecastCache.ts < FORECAST_TTL_MS
  ) {
    return forecastCache.alerts;
  }
  const out: Alert[] = [];
  const now = Date.now();
  const dpus = list.filter((d) => d.online && d.projection?.kind === 'dpu') as Array<
    DeviceSnapshot & { projection: DpuProjection }
  >;

  // --- Runtime forecast — trailing backup-% decline rate ---
  if (shp2 && shp2.projection.backupBatPercent != null) {
    const sp = shp2.projection;
    const pts = recorder.query(shp2.sn, 'backup_pct', now - RUNTIME_TRAIL_MS, now);
    const fit = linregress(pts);
    if (fit) {
      const pctPerHour = fit.slopePerMs * 3_600_000;
      const reserve = ownerFloorOr(sp.backupReserveSoc, RESERVE_FALLBACK_PCT);
      const cur = sp.backupBatPercent;
      // v0.41.0 — gate the trailing-3h runtime alert on the DEPLETION-AWARE diurnal
      // forecast (`diurnalConfirmsDepletion`, computed above so it can also key the
      // cache). The flat trailing-decline extrapolation projects a false overnight
      // depletion (it ignores dawn solar recovery); only surface this alert when the
      // hour-by-hour PV-minus-load forecast ALSO projects reaching the reserve floor.
      // (Audit fix: removed the "reserve at 3 AM" / bogus "implied draw" false positive
      // that contradicted /api/runway hoursToReserve=null on the same page.)
      // NB: `reserve` here == `reserveForGate` above (same SHP2 reserve) — kept local for
      // the alert content (hoursToReserve / detail text).
      if (cur != null && pctPerHour < -0.05 && cur > reserve && diurnalConfirmsDepletion) {
        // v1.24.0 (system audit) — the trailing-3h backup_pct slope is
        // flat-extrapolated across the solar boundary (afternoon peak → evening
        // rolloff → overnight), so it can read ~4x the authoritative diurnal
        // projection (live: 17h39m vs /api/runway 4.2h) — an UNDER-warning
        // contradiction with the runway tile on the same page. BOUND the displayed
        // time by the daily-cycle forecast's own reserve crossing (the first hour
        // projectedSocPct dips to/below reserve, which already gated this card via
        // diurnalConfirmsDepletion), so it can never read longer than the
        // hour-by-hour projection. Severity is then keyed on the bounded value.
        const fcReserve = forecast.reserveSoc ?? reserve;
        const cross = forecast.hours?.find(
          (hh) => hh.projectedSocPct != null && hh.projectedSocPct <= fcReserve && hh.ts > now,
        );
        const trailingHrs = (cur - reserve) / -pctPerHour;
        const diurnalHrs = cross ? Math.max(0, (cross.ts - now) / 3_600_000) : Infinity;
        const bounded = diurnalHrs < trailingHrs;
        const hoursToReserve = bounded ? diurnalHrs : trailingHrs;
        let severity: 'warning' | 'info' | null = null;
        if (hoursToReserve < 6) severity = 'warning';
        else if (hoursToReserve <= 18) severity = 'info';
        // v0.95.0 (re-audit #3) — grid-aware: while the grid is backstopping, a projected
        // runtime to the reserve floor is INFORMATIONAL. v1.181.0 — applied by the alert
        // monitor on the MAIN thread (applyRuntimeGrid), not here: this runs in the analytics
        // worker, whose HA state cache is never refreshed and which has no persisted-reading
        // source, and its result is cached FORECAST_TTL_MS — the grid verdict baked in here
        // was the worker's (wrong) view and up to 10 min old.
        if (severity) {
          // v0.26.0 — derive hrs+mins from ONE rounding so a fractional hour
          // ≥ 59.5/60 carries into the hour instead of rendering "14h 60m"
          // (the old independent floor + round produced mins=60 with no carry).
          const totalMin = Math.round(hoursToReserve * 60);
          const hrs = Math.floor(totalMin / 60);
          const mins = totalMin % 60;
          out.push({
            id: `forecast-runtime-${shp2.sn}`,
            severity,
            category: 'SHP2',
            source: 'learned',
            device: shp2.deviceName,
            title: `Projected runtime ≈ ${hrs}h ${mins}m to reserve`,
            detail: `Backup pool ${cur}% draining ${(-pctPerHour).toFixed(1)}%/h (3h average) — projected to reach the ${reserve}% reserve floor in about ${hrs}h ${mins}m. ${bounded ? 'Capped at the daily-cycle solar/load forecast’s reserve crossing (the trailing 3h rate alone would read longer but ignores dawn recovery / evening rolloff).' : 'Forecast assumes current load continues; daily-cycle modelling comes with solar/load forecasting.'}`,
            facts: [
              { label: 'Backup pool now', value: `${cur}%` },
              { label: 'Decline rate', value: `${(-pctPerHour).toFixed(2)} %/h` },
              // v1.187.19 — the percent is a fraction of the packs' measured capacity: the
              // draw it implies uses the forecast's capacity scale (nameplate without one).
              ...(sp.backupFullCapWh != null
                ? [{ label: 'Implied draw', value: `${Math.round((-pctPerHour / 100) * sp.backupFullCapWh * (forecast.poolCapacityScale ?? 1))} W avg` }]
                : []),
              { label: 'Trailing window', value: '3 h regression' },
              // v1.81.0 — the alert is served from a cache (up to FORECAST_TTL_MS
              // old); the facts are self-consistent but can trail generatedAt.
              { label: 'As of', value: new Date(now).toISOString() },
              { label: 'Fit quality (R²)', value: fit.r2.toFixed(2) },
              { label: 'Reserve floor', value: `${reserve}%` },
              { label: 'Time to reserve', value: `${hrs}h ${mins}m` },
              {
                label: 'Reaches reserve at',
                value: new Date(now + hoursToReserve * 3_600_000).toLocaleString([], {
                  timeZone: siteTimeZone(),
                  weekday: 'short',
                  hour: 'numeric',
                  minute: '2-digit',
                }),
              },
              { label: 'Regression samples', value: String(fit.n) },
            ],
          });
        }
      }
    }
  }

  // --- Degradation projections — per pack, hard-gated on data span + fit quality ---
  for (const d of dpus) {
    for (const pk of d.projection.packs) {
      const tag = `${d.deviceName} Pack ${pk.num}`;
      const subject = { coreNum: dpuNum(d.deviceName), packNum: pk.num };

      // SoH decline → projected date to reach 85%
      const sohPts = recorder.query(d.sn, `pack${pk.num}_soh`, now - SOH_FORECAST_HISTORY_MS, now);
      const curSoh = pk.actSoh ?? pk.soh;
      if (
        sohPts.length >= 8 && curSoh != null
        // v0.54.3 — reuse the dated-EOL path's BMS-recalibration guards. A near-new pack
        // settling its measured fullCap over the first weeks reads as a clean linear "fade";
        // without these, the Predictive tab filled with false "declining → 85% in ~1.5 mo"
        // alerts on packs sitting at 97–100% SoH. sohStepDominated rejects a quantization
        // staircase; sohSignalBelowFloor rejects a net move under the SoH quantization noise.
        && !sohStepDominated(sohPts) && !sohSignalBelowFloor(sohPts)
      ) {
        const span = sohPts[sohPts.length - 1].ts - sohPts[0].ts;
        const fit = linregress(sohPts);
        if (span >= SOH_DEGRADE_MIN_SPAN_MS && fit && fit.r2 >= SOH_DEGRADE_MIN_R2) {
          const sohPerDay = fit.slopePerMs * 86_400_000;
          // v0.54.3 — reject an implausibly-fast fade. Real LFP degrades ~2–3 %/yr; a slope
          // implying more than MAX_SOH_FADE_PCT_PER_YEAR is settling/noise, not a trustworthy
          // EOL trajectory (a genuine fast failure trips the SoH threshold alarm separately).
          if (sohPerDay < -0.001 && -sohPerDay * 365.25 <= MAX_SOH_FADE_PCT_PER_YEAR) {
            const daysTo85 = (curSoh - 85) / -sohPerDay;
            if (daysTo85 > 0 && daysTo85 < 365 * 3) {
              const months = (daysTo85 / 30.4).toFixed(daysTo85 < 90 ? 1 : 0);
              out.push({
                id: `forecast-soh-${d.sn}-${pk.num}`,
                severity: 'info',
                category: 'Battery',
                source: 'learned',
                device: d.deviceName,
                coreNum: subject.coreNum,
                packNum: subject.packNum,
                // v1.173.0 — the physical pack, so the v1.102.0 residency check can see a renumber.
                ...(pk.packSn ? { sourcePackSn: pk.packSn } : {}),
                title: 'State of health declining',
                detail: `${tag} SoH ${curSoh.toFixed(1)}% declining ~${(-sohPerDay * 30.4).toFixed(2)}%/month — projected to reach 85% in about ${months} month(s). (R² ${fit.r2.toFixed(2)}, ${(span / 86_400_000).toFixed(0)} days of data.)`,
                facts: [
                  { label: 'Current SoH', value: `${curSoh.toFixed(1)}%` },
                  { label: 'Decline rate', value: `${(-sohPerDay * 30.4).toFixed(2)} %/month` },
                  { label: 'Projected to 85%', value: `~${months} month(s)` },
                  { label: 'Fit quality (R²)', value: fit.r2.toFixed(2) },
                  { label: 'Data span', value: `${(span / 86_400_000).toFixed(0)} days` },
                ],
              });
            }
          }
        }
      }

      // Cell-imbalance rising → projected date to reach 50 mV
      const imbPts = recorder.query(d.sn, `pack${pk.num}_vol_diff_mv`, now - FORECAST_HISTORY_MS, now);
      if (imbPts.length >= 8 && pk.maxVolDiffMv != null) {
        const span = imbPts[imbPts.length - 1].ts - imbPts[0].ts;
        const fit = linregress(imbPts);
        if (span >= DEGRADE_MIN_SPAN_MS && fit && fit.r2 >= DEGRADE_MIN_R2) {
          const mvPerWeek = fit.slopePerMs * 604_800_000;
          if (mvPerWeek > 0.5 && pk.maxVolDiffMv < 50) {
            const weeksTo50 = (50 - pk.maxVolDiffMv) / mvPerWeek;
            if (weeksTo50 > 0 && weeksTo50 < 52) {
              out.push({
                id: `forecast-imbalance-${d.sn}-${pk.num}`,
                severity: 'warning',
                category: 'Battery',
                source: 'learned',
                device: d.deviceName,
                coreNum: subject.coreNum,
                packNum: subject.packNum,
                // v1.173.0 — the physical pack, so the v1.102.0 residency check can see a renumber.
                ...(pk.packSn ? { sourcePackSn: pk.packSn } : {}),
                title: 'Cell imbalance trending up',
                detail: `${tag} cell spread ${pk.maxVolDiffMv} mV rising ~${mvPerWeek.toFixed(1)} mV/week — projected to reach 50 mV in about ${Math.round(weeksTo50)} week(s). (R² ${fit.r2.toFixed(2)}, ${(span / 86_400_000).toFixed(0)} days of data.)`,
                facts: [
                  { label: 'Cell spread now', value: `${pk.maxVolDiffMv} mV` },
                  { label: 'Rise rate', value: `${mvPerWeek.toFixed(1)} mV/week` },
                  { label: 'Projected to 50 mV', value: `~${Math.round(weeksTo50)} week(s)` },
                  { label: 'Fit quality (R²)', value: fit.r2.toFixed(2) },
                  { label: 'Data span', value: `${(span / 86_400_000).toFixed(0)} days` },
                ],
              });
            }
          }
        }
      }
    }
  }

  if (Object.values(devices).some((d) => d.projection) && cacheWritable()) forecastCache = { ts: now, alerts: out, depletionGate: diurnalConfirmsDepletion, basisId, poolRead };
  return out;
}

/* ===================================================================
 * Learned alerting — phase 4: solar & load day-ahead forecasting,
 * tuned to YOUR equipment.
 *
 * Rather than a generic cloud-derate, this learns each array's actual
 * response: it pairs historical PV output with Open-Meteo's historical
 * solar radiation (GHI), per hour-of-day, and fits a response coefficient
 * — watts produced per W/m² of sunlight. That coefficient empirically
 * captures panel size, orientation, inverter clipping, AND time-of-day
 * shading (a tree that shades the array at 8 AM gives 8 AM a low
 * coefficient even on clear days). The forecast then applies the learned
 * per-hour coefficient to the forecast GHI.
 * =================================================================== */

export interface ForecastHour {
  ts: number;
  forecastPvW: number;
  forecastLoadW: number;
  cloudCoverPct: number | null;
  ghiWm2: number | null;
  projectedSocPct: number | null;
  modelled: boolean; // true = used the learned response model; false = fallback
  // v0.9.3 — predicted EV-charging load lifted from computeEvWindowPrediction
  // and folded into the load curve. 0 when no EV session is predicted.
  // v0.56.0 — this is the EXPECTED-VALUE (recurrence-weighted) EV load: a session's full
  // watts × its P(fires). The raw full-confidence watts + probability stay in /api/ev-window-prediction.
  predictedEvLoadW?: number;
}

export interface HourResponse {
  hour: number;             // 0-23 hour-of-day in the site zone (siteHour)
  coeff: number | null;     // learned W of PV per W/m² of GHI; null = insufficient data
  /** Within-slot Pearson r². DIAGNOSTIC ONLY (v1.20.0, F21): in a low-variance
   *  climate this is degenerate by construction (near-constant per-slot GHI ⇒
   *  r²≈0 even for an excellent model) — nothing may gate on it. */
  r2: number;
  samples: number;
  observedMaxPvW: number;   // historical peak PV at this hour (clipping clamp)
  /** v1.20.0 (F21) — mean daylight GHI of the slot's samples; feeds the
   *  peak-coefficient brightness gate here and its frontend mirror. */
  meanGhiWm2?: number;
}

export interface SolarResponseModel {
  hourly: HourResponse[];   // length 24
  peakCoeff: number;        // best (brightness/sample-gated, v1.20.0 F21) hourly coefficient — diagnostic headline only
  /** v1.20.0 (F21) — the effective brightness floor (W/m²) the peak gate used.
   *  Published so frontend mirrors gate on the SAME threshold instead of
   *  hardcoding 300 (which would silently diverge if the env knob is ever set). */
  peakGateMinGhiWm2: number;
  pairCount: number;        // total (GHI, PV) hourly pairs the fit used
  historyDays: number;
}

export interface DeviceSolarModel {
  sn: string;
  device: string;
  model: SolarResponseModel; // whole-inverter PV (pv_total)
  hv: SolarResponseModel;    // high-voltage MPPT string
  lv: SolarResponseModel;    // low-voltage MPPT string
}

/** PV soiling estimate — recent clear-sky response vs the cleanest day on record. */
export interface SoilingEstimate {
  dropPct: number;        // % the recent clear-sky coefficient is below baseline
  baselineCoeff: number;  // best clear-sky W per W/m² observed (≈ clean panels)
  recentCoeff: number;    // recent clear-sky W per W/m²
  cleanDays: number;      // number of clear-sky days the estimate used
  recentCovered?: boolean; // v0.54.0 — recent window has clear-hour coverage ~ the cleanest days. When false, recentCoeff is built from a data-gap-thinned window and the soiling alert is suppressed (estimate still shown). v1.187.1 — also false when fewer than 3 of the recent pool's days began in the last 10 days (a stale pool).
  // v0.54.1 — read-only diagnostics (surfaced by /api/debug/soiling, NOT on the
  // MQTT/ha-state path). Lets the operator see WHY dropPct is what it is: the
  // full per-day clear-sky coeff distribution + matching clear-hour counts and
  // the coverage bar, so an inflated baseline (one outlier "best day") vs a
  // genuinely depressed recent window can be told apart.
  dayCoeffs?: number[];
  dayHours?: number[];
  covBar?: number;
  // v1.187.1 — clear hours left out because the Core's own pack was in its charge taper (or no
  // SoC was recorded for the hour): chargeTaperHoursFromPts. Diagnostic only.
  taperHours?: number;
}

export interface DayForecast {
  generatedAt: number;
  hasWeather: boolean;
  historyDays: number;
  /** v0.77.0 — true when the forecast was built on an incomplete basis (cold
   *  load/PV history, no SoC basis because the SHP2/backup pool is absent or
   *  incoherent, or zero history days). Surfaced as a diagnostic sensor so a
   *  degraded projection (e.g. while home Cores are cloud-wedged) is
   *  operator-visible; the runway/projected-SoC numbers should be read with
   *  appropriate skepticism when this is true. */
  structurallyIncomplete?: boolean;
  /** v1.186.5 — the SNs (sorted) of the home Cores whose PV the solarModel was fitted on.
   *  computeForecastSkill scores the model only against the actual PV of the SAME Cores:
   *  a boot-time map missing a Core fits a partial model that no incompleteness flag
   *  catches while the SHP2 is present. Absent on hand-built forecasts (no check). */
  solarModelSns?: string[];
  /** v1.187.18 — the backup pool's full capacity (Wh) the SoC trajectory was integrated
   *  against. v1.187.19: the SHP2's nameplate `backupFullCapWh` × poolCapacityScale, i.e. the
   *  packs' measured full-charge capacity (≈ 87.0 of 92.16 kWh at 2026-10). null when there is
   *  no SHP2 or the pool readings are untrusted (projectedSocPct is then null throughout).
   *  computeProbabilisticForecast reads it directly instead of guessing a fleet size.
   *  Absent on hand-built forecasts (the trajectory inversion stays as their fallback). */
  poolFullWh?: number | null;
  /** v1.187.19 — the measured capacity scale and its basis the trajectory used
   *  (poolEnergyBasis.ts); null without an SHP2. Absent on hand-built forecasts. */
  poolCapacityScale?: number | null;
  poolCapacityBasis?: CapacityBasis | null;
  /** v1.187.19 — the fixed pool overhead (W) runwayDrainW added to every hour's load. The
   *  probabilistic band inverts and seeds with the same figure; a forecast without it (hand-built)
   *  is read as 0, the pre-v1.187.19 drain it was built with. */
  poolOverheadW?: number;
  /** R5 (v1.189.0) — when the weather this forecast was built on was fetched (weather.ts
   *  `fetchedAt`); null with no weather. The morning refresh judges the forecast's freshness by it
   *  (getDayForecast's `maxWeatherAgeMs`). Absent on hand-built forecasts. */
  weatherFetchedAtMs?: number | null;
  /** v1.178.0 — true when the published (display) basis has NO PV history to project from:
   *  neither a projected home Core nor a connected-but-unprojected one has recorded pv_total
   *  (before the first poll, or a cold recorder). The PV figures are then a
   *  model-less 0, not a forecast: at every restart the first forecast is built ~1 s after
   *  boot, before any Core has reported, and its 0 kWh was published to Home Assistant as
   *  a real value for ~75 s (a fabricated dip in the sensor history). Publishers send null
   *  (HA "unknown") while this is set. Narrower than structurallyIncomplete, which is also
   *  set by a cold load curve or a missing SoC basis while the PV forecast is perfectly
   *  good. */
  pvForecastUnavailable?: boolean;
  /** v1.187.10 — built while a home Core's first reading was pending (homeBasisPending): the
   *  panel lists it as a connected source and the device list reports it ONLINE, but no quota of
   *  it has landed yet, so its PV is missing from the alarm-facing series. Sets
   *  structurallyIncomplete; the publishers send the PV pair and Projected Low SoC as null while
   *  it is set. */
  homeBasisPending?: boolean;
  reserveSoc: number;
  hours: ForecastHour[];
  forecastPvWhNext24: number;
  typicalPvWhPerDay: number;
  // v1.4.3 (audit #22) — the SAME alarm-facing bias-correction factor (v0.93.0
  // computePvBiasCorrection) that was folded into forecastPvWhNext24/hours[].forecastPvW
  // above. 1.0 (no-op) until the hindcast has ≥3 mature weather-covered days; clamped
  // [0.5, 1.2] otherwise. typicalPvWhPerDay (above) is a RAW historical hour-of-day
  // average and is NEVER bias-corrected — surfaced here so forecastDayAlerts'
  // forecast-low-solar narrative can put both sides of its comparison on the same
  // basis instead of comparing a bias-corrected figure against a non-bias-corrected one.
  pvBiasFactor?: number;
  // v0.13.1 — 24-slot typical-day PV curve (Wh per hour-of-day, index 0=midnight).
  // Sums to typicalPvWhPerDay. Exposed so the forecast backtest can use a diurnal
  // baseline (night≈0, noon≈peak) via diurnalBaselinePredictor() instead of a flat
  // typicalPvWhPerDay/24 — the flat line scored R²≈0 against real diurnal PV (P3-4).
  // Optional: getDayForecast always sets it; consumers fall back to a flat curve.
  typicalPvCurveWhPerHour?: number[];
  // v0.14.1 — the array's clear-sky PV ceiling (W): the max over the day's
  // modelled hours of observedMaxPvW × 1.05. The probabilistic P90 band is clamped
  // to this so the best-case band can't exceed what the panels can physically
  // produce. Undefined when no hour was equipment-modelled (fallback curve only).
  pvCeilingW?: number;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
  solarModel: SolarResponseModel;       // fleet-wide learned response
  deviceModels: DeviceSolarModel[];     // per-DPU — reveals placement/shading differences
  soiling: SoilingEstimate | null;      // null until ≥6 clear-sky days are recorded
  // v0.75.0 — home-core coverage basis for this forecast (same counts the
  // SelfConsumption KPI surfaces). When a wired home Core is cloud-offline the
  // day-ahead PV / projected-low-SoC is computed from a degraded basis (e.g. 1 of
  // 3 Cores reporting); the web surfaces a calm "Forecast basis: N of M home Cores
  // reporting" caveat when homeDpusCoveragePartial is true. Mirrors
  // selfConsumptionCoverage(); display-only, never gates a number.
  homeDpusConnected: number;
  homeDpusReporting: number;
  homeDpusCoveragePartial: boolean;
  // v0.78.0 — RESTORED display-only PV basis. When a wired home Core is cloud-wedged
  // it drops out of the LIVE device map, so the alarm-facing fields above
  // (forecastPvWhNext24 / typicalPvWhPerDay / typicalPvCurveWhPerHour / solarModel /
  // hours[].forecastPvW) collapse to the reporting cores' PV — deflating the DISPLAY
  // tiles to ~1 of 3 Cores. These parallel *Display fields sum each SHP2-CONNECTED SN's
  // OWN recorder history (all 3 authoritative home Cores, present or wedged) so the
  // dashboard shows the true full-fleet PV. They NEVER feed the runway alarm: computeRunway
  // reads ONLY hours[].forecastPvW (the conservative reporting-only series), which is left
  // untouched. `restoredSolarModel` carries the restored fleet fit so computeClipping can
  // publish a full-fleet arrayPeak / observedW without disturbing the alarm's solarModel.
  // Anti-fabrication: built by SUMMING real recorded values by SN only — never scaled,
  // multiplied, or extrapolated. A connected SN with no recorder history contributes 0. When
  // the connected set equals the live-present set (all Cores reporting) or the SHP2 is
  // absent (empty connected set), these equal the reporting-basis fields exactly.
  forecastPvWhNext24Display: number;
  typicalPvWhPerDayDisplay: number;
  typicalPvCurveWhPerHourDisplay?: number[];
  restoredSolarModel: SolarResponseModel;
  // v1.195.0 — the RESTORED display basis PER HOUR, and a projected SoC on it, for the dashboard's
  // forecast card. With every home Core cloud-dark the alarm-facing series is 0 W in every hour and
  // its SoC walk drains toward 0%, and the card showed exactly that; these show what the restored
  // basis projects, labelled as restored, with the alarm-basis figures beside it. Same anti-
  // fabrication rule as the sums above (real recorded PV summed by SN, the same bias correction and
  // ceiling), and the SoC walk starts where the alarm walk does and steps through the same function
  // (stepSocWh) with the same hourly load. With every home Core reporting they equal hours[] (PV,
  // SoC and the model flag) and minProjectedSoc exactly, except that minProjectedSocDisplay is null
  // with no PV history at all (pvForecastUnavailable). They NEVER feed the runway alarm or any alert:
  // computeRunway, computeForecastAlerts, forecastDayAlerts, the multi-day and probabilistic
  // forecasts, the dispatch plan, the night-charge planner, Home Assistant's projected-low sensors
  // and the calendar's dip event read the alarm basis only (forecastDisplayBasis.test.ts pins it).
  // Kept OUT of hours[] so hours[].forecastPvW stays the one alarm series. Absent on hand-built
  // forecasts.
  hoursDisplay?: ForecastHourDisplay[];
  /** v1.195.0 — the restored walk's lowest projected SoC (%, one decimal) and its hour; null when
   *  the restored PV is no forecast (pvForecastUnavailable) or there is no SoC basis. */
  minProjectedSocDisplay?: number | null;
  minProjectedSocTsDisplay?: number | null;
  /** v1.220.0 — whose solar the alarm-facing fields above count, and why the panel's readings are not counted for a Core
   *  they miss. Set by alarmDayForecast alone (the 'alarmForecast' report and what the 'runway', 'forecastAlerts' and
   *  'forecastCards' reports are built on); absent on the 'forecast' report, which every planning reader keeps. */
  alarmSolar?: AlarmSolar;
  /** v1.195.0 — how many connected home Cores the display basis restored from their own recorded
   *  PV: listed connected by the panel, not projected, and with a recorded PV history in the window
   *  (more than one reading, the test pvForecastUnavailable applies). An offline Core with none adds
   *  nothing and is not counted. 0: nothing was restored, and the cards show the alarm basis. */
  restoredCoreCount?: number;
}

/** v1.195.0 — one hour of the restored display basis (DayForecast.hoursDisplay). Display only. */
export interface ForecastHourDisplay {
  ts: number;
  forecastPvW: number;
  projectedSocPct: number | null;
  /** The restored model's own flag for the hour (forecastHourPvW on restoredSolarModel): a fitted
   *  model, or the typical-day fallback. hours[].modelled is the alarm model's, which with every
   *  home Core dark has no coefficients and reads the fallback in every hour. */
  modelled: boolean;
}

const FORECAST_DAY_TTL_MS = 30 * 60 * 1000;
// v0.73.0 — short negative-cache TTL for a STRUCTURALLY-INCOMPLETE forecast (audit
// finding #1). When the SHP2 is cloud-offline the forecast comes back incomplete
// (socBasisMissing / loadCold) and the full-TTL cache gate below NEVER populates,
// so every /api/ha-state poll re-ran the >30 s cold recorder scan on the single
// analytics worker → 30 s client timeout → retry → ~60 s → HTTP 500. We now STILL
// cache the incomplete value but tag it `incomplete:true` and only serve it for this
// short window, bounding the cold re-scan to once per ~150 s instead of every call.
// CRUCIAL: this is alarm-neutral — the SoC/floor alarms read backupBatPercent off the
// LIVE snapshot (not the forecast) and computeRunway short-circuits to emptyRunway when
// the SHP2 is absent regardless of forecast content, so serving an incomplete forecast
// from cache feeds the SAME alarm decision the uncached one would. And it self-heals:
// once the SHP2 returns, the next call is structurally complete → it recomputes and
// overwrites the cache with incomplete:false + full TTL (see the cache-write gate).
// Read lazily (per call) so a test can flip the window to 0 to exercise expiry without a
// module reload; production sets it once via env (or the 150 s default).
function incompleteForecastTtlMs(): number {
  return Math.max(0, Number(process.env.INCOMPLETE_FORECAST_TTL_MS ?? 150 * 1000));
}
const TYPICAL_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;

/** R4 (v1.189.0) — how far back the ledger is read for the mid-day charge hours: past the longest
 *  learner window that drops them (the Bayesian posterior's 60 days). */
const CHARGE_HOURS_LEDGER_DAYS = 62;
/**
 * R4 (v1.189.0) — plan §4 item 9, the accounting part: the hour epochs a mid-day charge of ours held
 * the pool (nightLedgerScoring.middayChargeHourEpochs over the ledger). The soiling estimate, the
 * Bayesian solar posterior and the PV bias hindcast drop them. Overnight rows contribute none, so
 * the set is empty until the mid-day switch. A recorder without the ledger (a test double) or a
 * failed read is an empty set: dropping nothing is what every learner did before.
 */
function middayChargeHoursFromLedger(recorder: Recorder): Set<number> {
  try {
    const read = (recorder as Partial<Recorder>).readNightLedger;
    return typeof read === 'function' ? middayChargeHourEpochs(read.call(recorder, CHARGE_HOURS_LEDGER_DAYS)) : new Set<number>();
  } catch {
    return new Set<number>();
  }
}
/** `pts` without the samples inside `drop`'s hour epochs; the same array when there is nothing to drop. */
function withoutChargeHourPoints<P extends { ts: number }>(pts: P[], drop: ReadonlySet<number>): P[] {
  return drop.size === 0 ? pts : pts.filter((p) => !drop.has(Math.floor(p.ts / 3_600_000)));
}
const MIN_RESPONSE_PAIRS = 2;   // min daylight (GHI,PV) pairs to fit an hour
const DAYLIGHT_GHI = 20;        // W/m² — below this is night/near-night
/* v1.20.0 (engine-review F21) — minimum slot MEAN GHI for the headline peak
 * coefficient. The v0.41.0 r²≥0.2 gate was a proxy for "don't let a
 * numerically unstable low-GHI dawn slope win peak", but within-slot Pearson
 * r² is degenerate BY CONSTRUCTION in a low-variance climate (Phoenix summer
 * GHI CV is 5-26% per slot, so slot r² reads ~0.00-0.15 while the model's
 * day-level replay scores r²≈0.94) — the gate could never pass and the fleet
 * "Peak response" headline rendered a confident 0.0 W per W/m² against an
 * observed ~8-11. Gate directly on what actually conditions the
 * through-origin slope: a bright slot (slope noise ∝ 1/ΣGHI²) with enough
 * samples. 300 W/m² is far above the dawn-instability regime (~25 W/m²) and
 * below any productive mid-morning slot. NaN/empty-safe env override. */
const PEAK_RESPONSE_MIN_GHI_WM2 = (() => {
  const raw = process.env.PEAK_RESPONSE_MIN_GHI_WM2;
  if (raw == null || raw.trim() === '') return 300;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 300;
})();

// v0.9.29 — 5-min SQL bucketing on long-window hour-of-day helpers. All
// three (hourCurve, hourCurveByWeekday, pvHourlyByEpoch) feed per-hour
// means/medians, where the within-hour distribution is dominated by
// natural variance, not by which 10 s sample we hit. 5-min pre-averaging
// drops query rowcount ~30× without measurable change in the output
// curve. Saves ~250 ms on cold-start of the day-forecast cache.
const HOUR_CURVE_BUCKET_SEC = 300;

/** Hour-of-day average curve (24 values) for a metric, plus the history span. */
function hourCurve(
  recorder: Recorder,
  sn: string,
  metric: string,
  sinceMs: number,
  nowMs: number,
): { curve: number[]; spanMs: number } {
  return hourCurveFromPts(recorder.query(sn, metric, sinceMs, nowMs, HOUR_CURVE_BUCKET_SEC));
}

/** v1.191.2 — hourCurve on an already-fetched bucketed series, so one read can serve the
 *  restored display curve and the restored fleet model (pvHourlyFromPts) of the same build. */
function hourCurveFromPts(pts: Array<{ ts: number; value: number }>): { curve: number[]; spanMs: number } {
  const buckets: number[][] = Array.from({ length: 24 }, () => []);
  for (const p of pts) buckets[siteHour(p.ts)].push(p.value);
  return {
    curve: buckets.map((b) => mean(b)),
    spanMs: pts.length > 1 ? pts[pts.length - 1].ts - pts[0].ts : 0,
  };
}

/**
 * Day-of-week-aware hourly curve. Returns separate 24-hour profiles for
 * weekdays (Mon–Fri) and weekends (Sat–Sun) so forecasts pick up the obvious
 * pattern that EV charging / HVAC duty / appliances run on a different
 * schedule when nobody's at work. Falls back to the combined curve when
 * either bucket is too thin to trust.
 */
// v1.9.0 (review F5) — recency half-life for the LOAD curve, in days. The
// 30-day ground-truth review measured the trailing-mean curve lagging the
// June→July summer load ramp by ~13-17% at daytime hours (worst -1.5 to -1.8 kW
// at 13:00-15:00) — an optimistic lean on the runway 4-8h tiers. Exponentially
// down-weighting old samples (weight = 2^(-ageDays/halfLife)) makes the curve
// track a regime shift within ~1-2 half-lives while still smoothing day-to-day
// noise. 7 days ≈ last week dominates but the month still stabilizes the shape.
// ≤ 0 disables (plain mean, the pre-v1.9.0 behaviour). Env-tunable.
const FORECAST_LOAD_HALF_LIFE_DAYS = Number(process.env.FORECAST_LOAD_HALF_LIFE_DAYS ?? 7);

/** v1.9.0 (review F5) — pure core of hourCurveByWeekday: recency-weighted
 *  hour-of-day curves from raw points. weight = 2^(-ageDays/halfLifeDays);
 *  halfLifeDays <= 0 (or non-finite) degrades to the plain mean. Exported for
 *  tests. Sample COUNTS stay raw (they gate the weekday/weekend split, which is
 *  about coverage, not recency). */
export function weightedHourCurveByWeekday(
  pts: Array<{ ts: number; value: number }>,
  nowMs: number,
  halfLifeDays: number,
): { weekday: number[]; weekend: number[]; combined: number[]; spanMs: number; weekdaySamples: number; weekendSamples: number } {
  const useWeights = Number.isFinite(halfLifeDays) && halfLifeDays > 0;
  const halfLifeMs = halfLifeDays * 86_400_000;
  type WB = { wSum: number; wvSum: number; n: number };
  const mk = (): WB[] => Array.from({ length: 24 }, () => ({ wSum: 0, wvSum: 0, n: 0 }));
  const weekdayB = mk();
  const weekendB = mk();
  const combinedB = mk();
  let weekdaySamples = 0;
  let weekendSamples = 0;
  const add = (b: WB, w: number, v: number) => { b.wSum += w; b.wvSum += w * v; b.n++; };
  for (const p of pts) {
    const lp = siteLocalParts(p.ts);
    const h = lp.hour;
    const dow = lp.dow; // 0 = Sun, 6 = Sat
    const w = useWeights ? Math.pow(2, -Math.max(0, nowMs - p.ts) / halfLifeMs) : 1;
    add(combinedB[h], w, p.value);
    if (dow === 0 || dow === 6) {
      add(weekendB[h], w, p.value);
      weekendSamples++;
    } else {
      add(weekdayB[h], w, p.value);
      weekdaySamples++;
    }
  }
  const avg = (b: WB): number => (b.wSum > 0 ? b.wvSum / b.wSum : NaN);
  const combined = combinedB.map(avg);
  // If a bucket has no samples for a given hour, fall back to the combined
  // hour — keeps the curve continuous when one weekday/weekend group is thin.
  const weekday = weekdayB.map((b, h) => (b.n ? avg(b) : combined[h]));
  const weekend = weekendB.map((b, h) => (b.n ? avg(b) : combined[h]));
  return {
    weekday,
    weekend,
    combined,
    spanMs: pts.length > 1 ? pts[pts.length - 1].ts - pts[0].ts : 0,
    weekdaySamples,
    weekendSamples,
  };
}

function hourCurveByWeekday(
  recorder: Recorder,
  sn: string,
  metric: string,
  sinceMs: number,
  nowMs: number,
): { weekday: number[]; weekend: number[]; combined: number[]; spanMs: number; weekdaySamples: number; weekendSamples: number } {
  const pts = recorder.query(sn, metric, sinceMs, nowMs, HOUR_CURVE_BUCKET_SEC);
  // v1.9.0 (review F5) — recency-weighted so the curve tracks the seasonal load
  // regime instead of lagging it by half the window. Both consumers (the 24h
  // day-ahead forecast AND the multi-day rollup) share this path.
  return weightedHourCurveByWeekday(pts, nowMs, FORECAST_LOAD_HALF_LIFE_DAYS);
}

/** Average an already-fetched bucketed PV series into hourly buckets keyed by
 *  hour-epoch (floor(ts/1h)). Split out of pvHourlyByEpoch (v0.25.0) so a caller
 *  that batched several metrics through ONE queryMulti can reuse this without a
 *  second query — the bucketing is byte-identical to the single-query path. */
function pvHourlyFromPts(pts: Array<{ ts: number; value: number }>): Map<number, number> {
  const buckets = new Map<number, number[]>();
  for (const p of pts) {
    const he = Math.floor(p.ts / 3_600_000);
    let arr = buckets.get(he);
    if (!arr) buckets.set(he, (arr = []));
    arr.push(p.value);
  }
  const out = new Map<number, number>();
  for (const [he, vs] of buckets) out.set(he, mean(vs));
  return out;
}

/** Average a PV metric into hourly buckets keyed by hour-epoch (floor(ts/1h)). */
function pvHourlyByEpoch(
  recorder: Recorder,
  sn: string,
  metric: string,
  sinceMs: number,
  nowMs: number,
): Map<number, number> {
  return pvHourlyFromPts(recorder.query(sn, metric, sinceMs, nowMs, HOUR_CURVE_BUCKET_SEC));
}

/**
 * Fit the learned solar-response model: pair hourly PV with hourly GHI, group
 * by hour-of-day, fit a through-origin slope (W per W/m²) for each hour.
 */
export function buildSolarResponse( // exported v1.20.0 for the F21 gate tests
  pvByEpoch: Map<number, number>,
  ghiByEpoch: Map<number, number>,
): SolarResponseModel {
  const groups: Array<Array<{ ghi: number; pv: number }>> = Array.from({ length: 24 }, () => []);
  let minEpoch = Infinity;
  let maxEpoch = -Infinity;
  for (const [he, pv] of pvByEpoch) {
    const ghi = ghiByEpoch.get(he);
    if (ghi == null) continue;
    groups[siteHour(he * 3_600_000)].push({ ghi, pv });
    if (he < minEpoch) minEpoch = he;
    if (he > maxEpoch) maxEpoch = he;
  }
  const hourly: HourResponse[] = [];
  let peakCoeff = 0;
  let pairCount = 0;
  for (let h = 0; h < 24; h++) {
    const g = groups[h];
    pairCount += g.length;
    const observedMax = g.length ? Math.max(...g.map((p) => p.pv)) : 0;
    const day = g.filter((p) => p.ghi > DAYLIGHT_GHI);
    if (day.length < MIN_RESPONSE_PAIRS) {
      hourly.push({ hour: h, coeff: null, r2: 0, samples: day.length, observedMaxPvW: Math.round(observedMax), meanGhiWm2: 0 });
      continue;
    }
    // Through-origin least squares: coeff = Σ(pv·ghi) / Σ(ghi²)
    let sgg = 0, spg = 0;
    for (const p of day) {
      sgg += p.ghi * p.ghi;
      spg += p.pv * p.ghi;
    }
    const coeff = sgg > 0 ? spg / sgg : 0;
    // Fit quality via Pearson correlation²
    const mg = mean(day.map((p) => p.ghi));
    const mp = mean(day.map((p) => p.pv));
    let cov = 0, vg = 0, vp = 0;
    for (const p of day) {
      cov += (p.ghi - mg) * (p.pv - mp);
      vg += (p.ghi - mg) ** 2;
      vp += (p.pv - mp) ** 2;
    }
    // r² is only meaningful with ≥3 points (2 points always fit a line perfectly).
    const r2 = day.length >= 3 && vg > 0 && vp > 0 ? (cov * cov) / (vg * vp) : 0;
    // v1.20.0 (engine-review F21) — the v0.41.0 r²≥0.2 gate here was a proxy
    // for "no unstable low-GHI dawn slopes", but within-slot r² tracks the
    // WEATHER REGIME, not the array: under clear-sky stretches (most of the
    // year here) day-to-day slot GHI is near-constant, r² degenerates to
    // ~0-0.15, and the fleet peak read a confident 0.0 against an observed
    // ~8-11 W per W/m² (the state at engine-review time); monsoon variability
    // intermittently revives it — a headline that flaps with the sky. Gate on
    // the slope's actual conditioning instead: a BRIGHT slot with enough
    // samples. Ground-truthed 2026-07-13 vs the 30d Open-Meteo archive: dawn/
    // dusk slot means are ≤ ~170 W/m² under either hour-labeling convention
    // (the inflated hour-6 slope misses the floor ≥2×), midday means are
    // 337-974, and old/new gates pick the SAME 8.76 peak on live data. r²
    // stays published as a diagnostic. Mirrored in web ForecastDetail.
    if (mg >= PEAK_RESPONSE_MIN_GHI_WM2 && day.length >= 3 && coeff > peakCoeff) peakCoeff = coeff;
    hourly.push({ hour: h, coeff, r2, samples: day.length, observedMaxPvW: Math.round(observedMax), meanGhiWm2: Math.round(mg) });
  }
  const historyDays = maxEpoch > minEpoch ? (maxEpoch - minEpoch) / 24 : 0;
  return { hourly, peakCoeff, peakGateMinGhiWm2: PEAK_RESPONSE_MIN_GHI_WM2, pairCount, historyDays };
}

/** v1.187.1 — the clear-sky gate's cloud ceiling for the soiling estimate (unchanged value). */
const SOILING_MAX_CLOUD_PCT = 25;
/** v1.187.1 — a home Core's forecast query: the PV metrics plus what its taper hours read. */
const SOILING_CORE_METRICS = ['pv_total', 'pv_high', 'pv_low', 'soc', 'chg_max_soc'];
/**
 * v1.187.1 — the recent pool must be recent: at least SOILING_RECENT_MIN_DAYS of its days began
 * within the last SOILING_RECENT_WINDOW_DAYS, else `recentCovered` is false (computeSoiling).
 * Three distinct days inside ten calendar days also put the newest within seven.
 */
const SOILING_RECENT_WINDOW_DAYS = 10;
const SOILING_RECENT_MIN_DAYS = 3;

/**
 * v1.187.1 — the instant up to which a soiling hour may pair with radiation. The live weather
 * cache overlays the recorder rows (the forecast and the decomposition both let it win), and it
 * is refetched every 2 h: its row at a label after its own fetch was a forecast when fetched, and
 * no realized row exists for that label yet either (the capture runs at a fetch). So an hour pairs
 * only once its covering label is at or before the last fetch; with no cache, the wall clock.
 * The soiling callers only — the alarm-facing solar model and its GHI map are unchanged.
 */
export function soilingPairedUntil(nowMs: number, weather: { fetchedAt: number } | null): number {
  return weather ? Math.min(nowMs, weather.fetchedAt) : nowMs;
}

/**
 * v1.187.1 — the weather row whose radiation covers the recorder hour starting at hour-epoch
 * `he`, when that hour is a clear-sky measurement hour; otherwise null. Shared by computeSoiling
 * and the decomposition's per-hour shape.
 *
 * Open-Meteo's radiation labelled H is the average of [H − 1 h, H) (weather.ts
 * coveringRadiationEpoch, v1.186.2), so the PV of [he, he + 1) pairs with the label he + 1. The
 * soiling fits read the label he — the previous hour's sun — which on the recorded September
 * hours inflated morning coefficients ×1.2-1.4 and deflated afternoon ones ×0.6-0.9; paired by
 * the covering label the unshed per-hour coefficients are nearly flat (within about ±5% from
 * 09:00 to 14:00 on every home Core).
 * Cloud cover is an instant reading at its label, so the hour is clear only when the readings at
 * both of its ends (labels he and he + 1) are at most SOILING_MAX_CLOUD_PCT; a missing end is not
 * clear. The hour pairs only once its covering label is at or before `pairedUntilMs`
 * (soilingPairedUntil: the wall clock, or the last weather fetch when earlier): the label
 * covering the hour in progress, or one the live cache fetched before it had passed, is still a
 * forecast.
 */
export function soilingClearSkyHour(
  wxByHour: ReadonlyMap<number, WeatherHour>,
  he: number,
  pairedUntilMs: number,
): WeatherHour | null {
  if ((he + 1) * 3_600_000 > pairedUntilMs) return null;
  const start = wxByHour.get(he);
  const covering = wxByHour.get(coveringRadiationEpoch(he));
  if (!start || !covering) return null;
  if (start.cloudCoverPct > SOILING_MAX_CLOUD_PCT) return null;
  if (covering.cloudCoverPct > SOILING_MAX_CLOUD_PCT) return null;
  return covering;
}

/**
 * v1.187.1 — the hours of one Core's PV map that do not measure its array, for computeSoiling:
 * the Core's own pack reached the charge-taper band at any point in the hour — its highest
 * bucketed SoC at or above saturationThresholdPct(ceiling), the curtailment engine's predicate
 * (ceiling − CURTAIL_TAPER_BAND_PCT, 90 at a 100% ceiling) — or no SoC was recorded for the
 * hour (unknown is not evidence of headroom). The ceiling is the hour's recorded `chg_max_soc`,
 * else the Core's live one, else 100. Per Core, not the pool: each DPU sheds on its own pack
 * (2026-09-30 13:00 Cores 1 and 5 at 100% fell to ~600 W while Core 2 at 97.6% held 2230 W).
 * Leaving an hour out only loses a sample; a real fault that lowers PV keeps the packs further
 * from full, so it yields more measurement hours, not fewer. Pure + exported for tests.
 */
export function chargeTaperHoursFromPts(
  pvByEpoch: ReadonlyMap<number, number>,
  socPts: ReadonlyArray<{ ts: number; value: number }>,
  ceilingPts: ReadonlyArray<{ ts: number; value: number }>,
  liveCeilingPct: number | null,
): Set<number> {
  const socPeak = new Map<number, number>();
  for (const p of socPts) {
    const he = Math.floor(p.ts / 3_600_000);
    const prev = socPeak.get(he);
    if (prev == null || p.value > prev) socPeak.set(he, p.value);
  }
  const ceilingByEpoch = pvHourlyFromPts([...ceilingPts]);
  const out = new Set<number>();
  for (const he of pvByEpoch.keys()) {
    const soc = socPeak.get(he);
    const recorded = ceilingByEpoch.get(he);
    const ceiling = recorded != null && recorded > 0 ? recorded : liveCeilingPct;
    if (soc == null || soc >= saturationThresholdPct(ceiling)) out.add(he);
  }
  return out;
}

/**
 * PV soiling detection. The learned GHI→PV response should be stable on clear
 * days; a sustained drop means the panels are producing less per unit of
 * sunlight than they physically can — almost always dust/soiling (Phoenix).
 * Compares the recent clear-sky coefficient to the best (cleanest) day on
 * record. Only clear daytime hours (low cloud, real sun) are used.
 *
 * v1.187.1 — and only hours that measure the array: `taperHours` (chargeTaperHoursFromPts) are
 * the hours this Core's own pack was in its charge taper, when the DPU backs its MPPTs off to the
 * load and the PV it reports is what the pack and the house would take, not what the panels can
 * make. 2026-09-30 the packs reached 100% at 13:00 and Core 1 fell 2766 → 643 W under a clear
 * 786 W/m²; with every hour counted, three such days in the last five read as a 47.9% "soiling"
 * drop, spoken as a Medium alarm, while the same array's unshed morning hours sat within ±5% of
 * their baseline. Those hours are left out like cloudy ones, and a day that lost any is a
 * measurement day (in the baseline or the recent pool) only when the hours left still reach the
 * coverage bar: a morning sliver is not a day. When too few days remain the estimate is null or
 * `recentCovered` false, and the alert stays quiet — acceptable for a maintenance estimate, never
 * for a safety alarm. Pairing is soilingClearSkyHour's (completed hours, the covering label), up to
 * `pairedUntilMs` (soilingPairedUntil); the recent pool's age is judged against `nowMs`.
 */
export function computeSoiling(
  pvByEpoch: Map<number, number>,
  wxByHour: Map<number, WeatherHour>,
  taperHours: ReadonlySet<number> = new Set<number>(),
  nowMs: number = Date.now(),
  pairedUntilMs: number = nowMs,
): SoilingEstimate | null {
  const byDay = new Map<string, number[]>();
  const taperDays = new Set<string>();
  let taperCount = 0;
  for (const [he, pv] of pvByEpoch) {
    const wx = soilingClearSkyHour(wxByHour, he, pairedUntilMs);
    if (!wx || wx.radiationWm2 < 250) continue; // clear daytime only
    const day = siteYmd(he * 3_600_000);
    if (taperHours.has(he)) { taperDays.add(day); taperCount++; continue; }
    const coeff = pv / wx.radiationWm2;
    if (!Number.isFinite(coeff) || coeff <= 0) continue;
    const arr = byDay.get(day);
    if (arr) arr.push(coeff);
    else byDay.set(day, [coeff]);
  }
  const candidates = [...byDay.entries()]
    .filter(([, v]) => v.length >= 3) // ≥3 clear hours to trust the day
    .map(([day, v]) => ({ day, t: siteDayStartMs(day), coeff: median(v), hours: v.length }))
    .sort((a, b) => a.t - b.t);
  const covBar = Math.max(3, Math.round(Math.max(...candidates.map((d) => d.hours)) * 0.5));
  // v1.187.1 — a day that lost clear hours to the taper counts only if the rest reach covBar (the
  // bar is set by the best-covered day, which always passes it, so dropping a sliver moves no bar).
  const days = candidates.filter((d) => d.hours >= covBar || !taperDays.has(d.day));
  if (days.length < 6) return null;
  // v0.54.2 — clean-panel baseline = the 90th-percentile clear-day response, NOT
  // the single all-time MAX. A freak cool-clear-day peak (live: 11.16 vs a 9.8
  // median) inflated dropPct; p90 is a robust "best clean day" reference.
  const sortedAsc = days.map((d) => d.coeff).sort((a, b) => a - b);
  const baselineCoeff = sortedAsc[Math.floor(0.9 * (sortedAsc.length - 1))];
  // recentCoeff is built from well-covered recent days only (v0.54.0: a data-gap
  // day with few clear hours has a sparse/partial coeff and is excluded via the
  // coverage bar; recentCovered=false suppresses the alert when we can't build a
  // trustworthy window). v0.54.2: widen the window to the last 5 well-covered
  // days (was 3) — two transient/gap-depressed FULL-coverage days (live: 6.68,
  // 6.65 vs a 9.8 norm, NOT real fleet-wide soiling) swung the last-3 median to
  // a false 40% drop. A 5-day median rejects 1–2 low outliers; a SUSTAINED real
  // drop (most recent days all low) still lowers the median and fires.
  // (covBar is computed above, v1.187.1: the taper rule reads it too.)
  const wellCovered = days.filter((d) => d.hours >= covBar);
  const coveredEnough = wellCovered.length >= 3;
  const recentPool = (coveredEnough ? wellCovered : days).slice(-5);
  // v1.187.1 — and recent. With full-pack days left out, "the last five well-covered days" can
  // reach weeks back: 2026-09-30 Core 1's were 09-03, 09-08, 09-13, 09-19 and 09-26, mostly from
  // before the 09-15..17 rain, so the 60-day decomposition read a 13.9% drop and raised a wash
  // card for panels the rain had already washed; a stale pool equally reads a newly dimmed array
  // as clean. Fewer than SOILING_RECENT_MIN_DAYS of the pool in the last
  // SOILING_RECENT_WINDOW_DAYS → not covered: the alert and the wash card stay quiet, and dropPct
  // is still reported for display. With three of up to five days inside the window the median
  // lies within the range of those three.
  const recentSince = nowMs - SOILING_RECENT_WINDOW_DAYS * 86_400_000;
  const inWindow = recentPool.filter((d) => d.t >= recentSince).length;
  const recentCovered = coveredEnough && inWindow >= SOILING_RECENT_MIN_DAYS;
  const recentCoeff = median(recentPool.map((d) => d.coeff));
  const dropPct = baselineCoeff > 0 ? Math.round(((baselineCoeff - recentCoeff) / baselineCoeff) * 1000) / 10 : 0;
  return {
    dropPct, baselineCoeff, recentCoeff, cleanDays: days.length, recentCovered,
    dayCoeffs: days.map((d) => Math.round(d.coeff * 1000) / 1000),
    dayHours: days.map((d) => d.hours),
    covBar,
    taperHours: taperCount,
  };
}

/**
 * v0.63.0 — fleet soiling derived from the PER-CORE estimates (median of each
 * home Core's own clear-sky drop), NOT the summed-fleet coefficient.
 *
 * Why this exists: `computeSoiling(fleetPvByEpoch)` DEFLATES the fleet coefficient
 * when one home Core has a zero/missing `pv_total` on a clear hour (an EcoFlow-
 * cloud telemetry gap — these Cores drop cloud session intermittently). The
 * PER-CORE path discards that Core's own zero hour via the `coeff <= 0` filter,
 * but the FLEET SUM stays positive (the other Cores still produce), so the hour
 * is NOT discarded — it is merely counted ~1/N short, which reads as a false
 * fleet-wide ~(1/N) "soiling". Live: three home Cores, one with recent cloud-gap
 * clear hours → a phantom ~35% fleet drop while every array was really ~3-6%.
 *
 * Real soiling dims every array roughly uniformly and shows up EQUALLY per-Core,
 * so the per-Core median is the trustworthy fleet figure and is immune to the
 * coverage-deflation artifact. Coverage gate: only Cores with a trustworthy
 * (recentCovered) estimate contribute, and ≥2 must contribute (a single Core
 * can't represent the fleet) — otherwise null (no alert). Pure + exported for tests.
 *
 * v1.187.1 — `taperHoursByCore[i]` is the charge-taper hour set of `homeCorePvMaps[i]`
 * (chargeTaperHoursFromPts); each Core is judged on its own pack's hours. `pairedUntilMs` is
 * soilingPairedUntil's bound, passed through to computeSoiling.
 */
export function fleetSoilingFromDevices(
  homeCorePvMaps: ReadonlyArray<Map<number, number>>,
  wxByHour: Map<number, WeatherHour>,
  taperHoursByCore: ReadonlyArray<ReadonlySet<number>> = [],
  nowMs: number = Date.now(),
  pairedUntilMs: number = nowMs,
): SoilingEstimate | null {
  const ests = homeCorePvMaps
    .map((m, i) => computeSoiling(m, wxByHour, taperHoursByCore[i], nowMs, pairedUntilMs))
    .filter((e): e is SoilingEstimate => e != null);
  if (ests.length === 0) return null;
  // Prefer the well-covered estimates; fall back to all valid ones only if fewer
  // than two are well-covered (so a transient gap doesn't drop us to one Core).
  const covered = ests.filter((e) => e.recentCovered);
  const pool = covered.length >= 2 ? covered : ests;
  if (pool.length < 2) return null; // need ≥2 home Cores for a fleet view
  // Median per-Core drop = the typical array's soiling, robust to one odd Core.
  const dropPct = Math.round(median(pool.map((e) => e.dropPct)) * 10) / 10;
  // Representative coeffs + diagnostics from the median-drop Core, for display.
  const repr = [...pool].sort((a, b) => a.dropPct - b.dropPct)[Math.floor((pool.length - 1) / 2)];
  return {
    dropPct,
    baselineCoeff: repr.baselineCoeff,
    recentCoeff: repr.recentCoeff,
    cleanDays: Math.min(...pool.map((e) => e.cleanDays)),
    recentCovered: pool.every((e) => e.recentCovered),
    dayCoeffs: repr.dayCoeffs,
    dayHours: repr.dayHours,
    covBar: repr.covBar,
    taperHours: repr.taperHours,
  };
}

// v0.73.0 — `incomplete` tags a structurally-incomplete forecast (SHP2 cloud-offline:
// no SoC basis / cold load history). A complete forecast (incomplete:false) is served
// for the full FORECAST_DAY_TTL_MS; an incomplete one only for INCOMPLETE_FORECAST_TTL_MS,
// so the cold re-scan is bounded to once per short window rather than every call, and a
// complete forecast supersedes it the moment real data returns.
// v1.191.2 — `restoredSns` and `basisPending` are the dark-Core basis the entry was built on, kept
// here rather than on the published forecast: the connected home Cores with no projection whose own
// recorded PV the display figures re-add (homeRestoredSns), and whether a home Core's first reading
// was pending (homeBasisPending). dayForecastCacheUsable compares both with the current map.
let dayForecastCache: { ts: number; value: DayForecast; incomplete: boolean; restoredSns: string[]; basisPending: boolean } | null = null;
// v0.73.0 — true while the current cache entry is still fresh for its TTL. A complete
// entry uses the full 30-min TTL; an incomplete one decays after INCOMPLETE_FORECAST_TTL_MS
// (a short negative-cache window). Centralising the rule keeps getDayForecast and the
// inside-flight re-check in lock-step.
function dayForecastCacheFresh(now: number): boolean {
  if (!dayForecastCache) return false;
  const ttl = dayForecastCache.incomplete ? incompleteForecastTtlMs() : FORECAST_DAY_TTL_MS;
  return now - dayForecastCache.ts < ttl;
}
// v0.69.0 — coalesce concurrent cold-cache callers onto one forecast scan (the
// heaviest analytics computation; see singleFlight.ts).
// v1.187.18 — one flight per device basis (reportBasisKey). The report chokepoint (reports.ts
// buildReport) never lets a request on a new device map join a flight that started on an older
// one; this inner flight was unkeyed, so a 'runway' or 'forecast' request on the hydrated map
// could still be handed the forecast a boot-time flight was computing on the partial map.
const dayForecastFlights = new Map<string, Promise<DayForecast>>();
/** v1.204.0 — each built DayForecast's own walk inputs, for the planning layer (getPlanningForecast):
 *  it walks the SAME hours, loads and SoC basis on the panel-measured solar model. A WeakMap beside
 *  the value (never on it, so nothing published changes); a hand-built forecast has none. */
interface ForecastBuildInputs {
  ghiByEpoch: Map<number, number>;
  wxByHour: Map<number, WeatherHour>;
  clearnessHist: number;
  loadWs: number[];
  socWhStart: number | null;
  fullWh: number | null;
  overheadW: number;
  /** v1.220.0 — the hours of the PV history window with sunlight data in daylight, and the panel's pool capacity (nameplate, Wh)
   *  the build read (the alarm basis's pool rule while the live figure is null). */
  windowDaylightHours: number;
  poolNameplateWh: number | null;
}
const forecastBuildInputs = new WeakMap<DayForecast, ForecastBuildInputs>();
// v0.60.0 — throttle the "structurally incomplete" rebuild log. A cold post-boot
// worker can hit this on every read for several minutes (the 4-min warm cycle +
// per-request rebuilds), flooding the log with ~70 identical lines; the gate is
// working as designed, so log it at most once per window.
let lastForecastIncompleteLogMs = 0;
const FORECAST_INCOMPLETE_LOG_THROTTLE_MS = 5 * 60 * 1000;

// v0.59.0 — overnight-load realism. The typical-day load curve over-predicts the
// idle/overnight floor ~2x on this house (curve ~6kW vs ~3.2kW actually drawn),
// which pinned projected_low_soc at 0%. When a projected hour's curve value is
// implausibly above the RECENT measured load, pull it partway toward recent
// actual — only ever TRIMS an over-prediction, never raises load (so a real
// daytime peak or a legitimately busy night is untouched). Env-tunable; same
// trailing-hour window the runway projection already uses (RUNWAY_LOAD_WINDOW_MS).
// v0.59.0 — trailing window for the recent-load anchor. 3h (not 1h) so a brief
// gap between cycling loads (e.g. the pool pump finishing) doesn't make a busy
// night look idle and mis-trim the curve. Env-tunable.
const FORECAST_RECENT_LOAD_WINDOW_MS = Math.max(0, Number(process.env.FORECAST_RECENT_LOAD_WINDOW_MS ?? 3 * 60 * 60 * 1000));
const FORECAST_NIGHT_OVERPREDICT_RATIO = Math.max(1, Number(process.env.FORECAST_NIGHT_OVERPREDICT_RATIO ?? 1.5));
const FORECAST_NIGHT_BLEND = Math.min(1, Math.max(0, Number(process.env.FORECAST_NIGHT_BLEND ?? 0.6)));
// Cap the downward trim: blendNightLoad never reduces the curve below
// (1 - MAX_TRIM)×raw. 0.5 fully corrects the observed ~2x over-prediction (curve
// → recent actual) but no further, so a pathologically-quiet recent window can't
// gut a well-calibrated curve. Env-tunable.
const FORECAST_NIGHT_MAX_TRIM = Math.min(1, Math.max(0, Number(process.env.FORECAST_NIGHT_MAX_TRIM ?? 0.5)));
// v0.59.0 — the blend is GATED to overnight/idle hours only. The ~2x over-predict
// it corrects is the idle floor; during the day a curve hour legitimately runs
// >1.5x a brief recent dip (a cloud cutting AC), so applying the trim there would
// under-predict the real afternoon peak. Overnight band = [START..23] ∪ [0..END].
// v1.191.0 (Z2) — the FORECAST_NIGHT_START_HOUR / _END_HOUR options (limits.ts), 21 and 5 while unset.
const FORECAST_NIGHT_START_HOUR = limits.forecastNightStartHour;
const FORECAST_NIGHT_END_HOUR = limits.forecastNightEndHour;

/** v0.59.0 — trim a stale-high forecast load-curve hour toward recent measured
 *  load. Only ever REDUCES load (an over-prediction); returns rawBase unchanged
 *  when recent load is unknown (null) or the curve is plausibly close to actual
 *  (<= ratio×recent). The trim is FLOOR-CAPPED at (1 - FORECAST_NIGHT_MAX_TRIM)×raw
 *  so a pathologically-quiet recent window can't gut a well-calibrated curve. The
 *  caller gates this to overnight hours (see FORECAST_NIGHT_START/END_HOUR). Pure
 *  + exported for tests. */
export function blendNightLoad(
  rawBase: number,
  recentLoadW: number | null,
  ratio = FORECAST_NIGHT_OVERPREDICT_RATIO,
  blend = FORECAST_NIGHT_BLEND,
  maxTrim = FORECAST_NIGHT_MAX_TRIM,
): number {
  if (recentLoadW == null || rawBase <= recentLoadW * ratio) return rawBase;
  const blended = rawBase * (1 - blend) + recentLoadW * blend;
  // v1.9.0 (review F12) — explicit floor at the OBSERVED load: the trim exists to
  // pull an over-predicting curve toward reality, so it must never land BELOW what
  // the house is measurably drawing right now. With the default params the blend
  // already sits above recentLoadW whenever the trim fires; this floor makes the
  // invariant structural rather than parameter-dependent. (min with rawBase keeps
  // the "only ever reduces" contract when recent load exceeds the curve.)
  return Math.max(blended, rawBase * (1 - maxTrim), Math.min(rawBase, recentLoadW));
}

/** v1.9.0 (review F12) — the night trim may only use its generation-time anchor
 *  on hours of the SAME ongoing night. The 3h recentLoad anchor measured at an
 *  early-morning origin (e.g. 04:00, idle) was being applied to the NEXT
 *  evening's 21:00-23:00 hours ~17h away, gutting the forecast evening AC load
 *  by 26-37%. Same-night = the anchor hour is itself in the night band, the
 *  target hour is in the night band, and the target is at most 9h ahead (the
 *  21:00→05:00 band is 9h long, so anything farther is a DIFFERENT night).
 *  Pure + exported for tests. */
export function isSameNightTrimWindow(anchorClock: number, targetClock: number, hoursAhead: number): boolean {
  return (
    isForecastNightHour(anchorClock) &&
    isForecastNightHour(targetClock) &&
    hoursAhead >= 0 &&
    hoursAhead <= 9
  );
}

// v1.9.0 (review F12) — the trim's premise ("the curve over-predicts nights ~2x",
// v0.59.0) is checked empirically before every forecast build instead of assumed
// forever. The review measured the premise EXPIRED: the raw night curve is now
// near-unbiased (-77W), and an unconditional trim was converting a +957W raw
// bias into a -462W UNDER-prediction (mean trim 1419W) on the runway 4-8h tiers.
const NIGHT_TRIM_MIN_PAIRS = 12;          // < 12 hindcast night-hours → keep the trim (cold curve = original v0.59 stale-curve regime)
const NIGHT_TRIM_MIN_BIAS_FRAC = 0.25;    // enable only when the curve over-predicts nights by > 25% of actual…
const NIGHT_TRIM_MIN_BIAS_ABS_W = 150;    // …and by > 150 W absolute (a near-zero night can't enable it on noise)

/** v1.9.0 (review F12) — should the overnight curve trim be active at all?
 *  `pairs` is the trailing hindcast: for each recorded night-band hour, the
 *  curve's prediction vs the actual hourly mean load. Enabled only when the
 *  curve MATERIALLY over-predicts nights (the condition the trim was built
 *  for); a near-unbiased or under-predicting curve disables it. Pure +
 *  exported for tests. */
export function shouldTrimNightCurve(
  pairs: Array<{ predictedW: number; actualW: number }>,
  minPairs = NIGHT_TRIM_MIN_PAIRS,
  minBiasFrac = NIGHT_TRIM_MIN_BIAS_FRAC,
  minBiasAbsW = NIGHT_TRIM_MIN_BIAS_ABS_W,
): boolean {
  if (pairs.length < minPairs) return true; // too little history to refute the stale-curve premise
  const meanBias = mean(pairs.map((p) => p.predictedW - p.actualW));
  const meanActual = mean(pairs.map((p) => p.actualW));
  return meanBias > Math.max(minBiasAbsW, meanActual * minBiasFrac);
}

/**
 * v1.4.2 (daytime-review) — anchor the projected-SoC sim's near-term hours UPWARD to the
 * observed load, the same fix computeRunway got in v0.15.17. `hoursAhead` is the hour index
 * from now (0 = current hour); only the first `blendHours` are anchored, with a linearly
 * decaying weight (1, .75, .5, .25 for blendHours=4). `Math.max` so a lighter-than-modelled
 * day never becomes MORE optimistic, and a brief burst decays out of the far horizon. Units
 * are whatever the caller uses (whole-panel watts here); returns baseLoad unchanged past the
 * window or with no recent sample. Pure + exported for tests, mirroring blendNightLoad.
 */
export function anchorNearTermLoad(
  baseLoad: number,
  recentLoadW: number | null,
  hoursAhead: number,
  blendHours: number,
): number {
  if (recentLoadW == null || hoursAhead >= blendHours || hoursAhead < 0) return baseLoad;
  const w = 1 - hoursAhead / blendHours;
  return Math.max(baseLoad, recentLoadW * w + baseLoad * (1 - w));
}

/** v0.59.0 — true for the overnight/idle band the load-blend is restricted to. */
export function isForecastNightHour(clockHour: number): boolean {
  return clockHour >= FORECAST_NIGHT_START_HOUR || clockHour <= FORECAST_NIGHT_END_HOUR;
}

/**
 * v0.78.0 — the single per-hour PV projection, extracted VERBATIM from
 * getDayForecast's main loop so the alarm-facing series and the restored
 * display-basis 24 h PV sum use byte-identical math. Given the hour's learned
 * response, forecast GHI + cloud, the fallback typical-day curve value, and the
 * historical clearness, returns the projected PV watts and whether it was
 * equipment-modelled. Pure — no I/O.
 */
export function forecastHourPvW(
  resp: HourResponse,
  ghi: number | null,
  cloud: number | null,
  fallbackCurveW: number,
  clearnessHist: number,
): { pv: number; modelled: boolean } {
  if (resp.coeff != null && ghi != null) {
    // Equipment-tuned: learned response × forecast sunlight, capped at observed peak.
    const hourCeil = resp.observedMaxPvW * 1.05;
    return { pv: Math.min(resp.coeff * ghi, hourCeil), modelled: true };
  }
  // Fallback: typical-day curve × cloud derate.
  const pv =
    cloud != null
      ? fallbackCurveW * Math.max(0.1, Math.min(1.3, (1 - (0.75 * cloud) / 100) / clearnessHist))
      : fallbackCurveW;
  return { pv, modelled: false };
}

/**
 * ★★★ v1.210.0 — the hours of a forecast whose PV is not the fitted per-clock-hour response (forecastHourPvW's typical-day fallback:
 * no slope for that clock hour, or no GHI) while the sun may be up: its GHI unknown, or above DAYLIGHT_GHI, the fit's own daylight
 * line. A figure there is no fitted solar figure (a clock hour with no rows reads 0 W). The mid-day shadow sizes on no leg whose
 * hours fall on one (panelPvSelection.shadowPvBasis). PURE.
 */
export function unfittedDaylightHourTs(hours: ReadonlyArray<Pick<ForecastHour, 'ts' | 'modelled' | 'ghiWm2'>>): number[] {
  return hours.filter((h) => h.modelled !== true && !(h.ghiWm2 != null && h.ghiWm2 <= DAYLIGHT_GHI)).map((h) => h.ts);
}

/**
 * v1.186.5 — the home Cores a forecast built from `devices` fits its solar model on
 * (sorted SNs): projected DPUs listed as connected by any SHP2 (every DPU when none lists
 * any). ONE definition for DayForecast.solarModelSns, the day-forecast cache check and
 * computeForecastSkill's actuals, so the three can never disagree on a steady map.
 */
export function homeModelSns(devices: Record<string, DeviceSnapshot>): string[] {
  const connected = shp2ConnectedDpuSns(devices);
  return Object.values(devices)
    .filter((d) => d.projection?.kind === 'dpu' && isShp2Connected(d.sn, connected))
    .map((d) => d.sn)
    .sort();
}

/**
 * v1.191.2 — the home Cores (sorted SNs) a forecast built from `devices` restores from their own
 * recorded PV: listed as connected by a panel, with no projection (computeDayForecastUncached's
 * missingConnectedSns, as a set). ONE definition for the day-forecast cache entry and its check.
 */
function homeRestoredSns(devices: Record<string, DeviceSnapshot>): string[] {
  const model = new Set(homeModelSns(devices));
  return [...shp2ConnectedDpuSns(devices)].filter((sn) => !model.has(sn)).sort();
}

/**
 * v1.187.10 — the panel lists a home Core that the device list reports ONLINE but that has no
 * projection yet: its first quota has not landed. That is the boot race, not a cloud wedge (a
 * wedged Core is listed offline, and keeps its conservative figures). The analytics worker is
 * released on the first snapshot with ANY projection, at a restart often the panel's alone, so the
 * first forecast and runway were built with every Core's PV missing; published as definite values
 * they read Projected Low SoC 0 % and a finite runway to reserve and to empty (2026-10-02 19:24,
 * 2026-10-03 12:08), forecast_basis_incomplete reading OFF. A forecast built on such a map is
 * structurally incomplete, a runway computed on it neither arms the to-empty hysteresis nor is
 * cached, and the publishers withhold both. The alarm path still reads the conservative figures.
 *
 * Bounded by HOME_BASIS_PENDING_MAX_MS from this module's load (the worker's spawn): a Core whose
 * quota keeps failing while it stays listed online stops counting as pending, so the figures are
 * published again rather than reading unknown indefinitely.
 */
export const HOME_BASIS_PENDING_MAX_MS = 10 * 60_000;
const ANALYTICS_MODULE_LOADED_AT_MS = Date.now();
export function homeBasisPending(
  devices: Record<string, DeviceSnapshot>,
  nowMs: number = Date.now(),
  sinceMs: number = ANALYTICS_MODULE_LOADED_AT_MS,
): boolean {
  if (nowMs - sinceMs > HOME_BASIS_PENDING_MAX_MS) return false;
  for (const sn of shp2ConnectedDpuSns(devices)) {
    const d = devices[sn];
    if (d?.online === true && d.projection?.kind !== 'dpu') return true;
  }
  return false;
}

/** v1.186.5 — the cached forecast is usable only while its model covers the Cores the
 *  current map has: a forecast built on a boot-time map that had not yet seen every Core
 *  is not structurally incomplete while the SHP2 is present, and would otherwise stand
 *  for its full 30-min TTL (feeding runway, the band and a 22:30 night-charge decision).
 *
 *  v1.191.2 — nor while the dark-Core basis it was built on has moved. With every home Core
 *  cloud-dark the model is empty on both sides, so the check above cannot see a dark Core join or
 *  leave the panel's source list (or return to it inside the chokepoint's re-arrival window, when
 *  the reset is deferred): the restored Cores must match. And a map on which a home Core's first
 *  reading is now pending (homeBasisPending) is never served an entry built while none was: built
 *  now, the forecast would be structurally incomplete and withheld by the publishers. An entry
 *  built pending is itself incomplete, so the short negative-cache TTL bounds the reverse. */
function dayForecastCacheUsable(devices: Record<string, DeviceSnapshot>, now: number): boolean {
  if (!dayForecastCache || !dayForecastCacheFresh(now)) return false;
  const sns = dayForecastCache.value.solarModelSns;
  if (sns != null && sns.join(',') !== homeModelSns(devices).join(',')) return false;
  if (dayForecastCache.restoredSns.join(',') !== homeRestoredSns(devices).join(',')) return false;
  if (!dayForecastCache.basisPending && homeBasisPending(devices, now)) return false;
  return true;
}

/** Phase 4: equipment-tuned day-ahead PV / load / SoC forecast. Cached ~30 min.
 *
 *  R5 (v1.189.0) — `maxWeatherAgeMs`: a caller that needs the forecast built on weather at most that
 *  old (the morning refresh, plan §3.4). The weather is re-fetched first when it is older
 *  (getWeather's own cache is 2 h), and a cached or in-flight forecast is served only when it was
 *  built on that same weather; otherwise the forecast is rebuilt on it. A failed fetch leaves the
 *  stale weather in place, and the forecast says so (`weatherFetchedAtMs`): the caller judges it.
 *  Absent — every caller but the morning refresh — the path is exactly as before. */
export async function getDayForecast(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  log: (m: string) => void = () => {},
  opts: { maxWeatherAgeMs?: number } = {},
): Promise<DayForecast> {
  if (opts.maxWeatherAgeMs != null) return getDayForecastOnWeather(devices, recorder, log, opts.maxWeatherAgeMs);
  if (dayForecastCacheUsable(devices, Date.now())) {
    return dayForecastCache!.value;
  }
  // v0.69.0 — coalesce concurrent cold-cache callers. The 30-min TTL cache above
  // memoizes the value but not the in-flight promise; during a cold boot every
  // concurrent caller re-ran this full multi-device scan + weather fetch (the
  // analytics worker timed out 9x). The forecast is a slowly-varying day-ahead
  // projection, so callers within one cold window safely share one computation —
  // exactly the semantics the 30-min TTL already implies once warm.
  const basis = reportBasisKey(devices);
  const flying = dayForecastFlights.get(basis);
  if (flying) return flying;
  const p: Promise<DayForecast> = computeDayForecastUncached(devices, recorder, log)
    .finally(() => { if (dayForecastFlights.get(basis) === p) dayForecastFlights.delete(basis); });
  dayForecastFlights.set(basis, p);
  return p;
}

/** R5 — the forecast built on the weather a `maxWeatherAgeMs` caller accepts (getDayForecast). */
async function getDayForecastOnWeather(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  log: (m: string) => void,
  maxWeatherAgeMs: number,
): Promise<DayForecast> {
  const wx = await getWeather(log, { maxAgeMs: maxWeatherAgeMs });
  const wxAt = wx?.fetchedAt ?? null;
  const onIt = (f: DayForecast): boolean => (f.weatherFetchedAtMs ?? null) === wxAt;
  if (dayForecastCacheUsable(devices, Date.now()) && onIt(dayForecastCache!.value)) return dayForecastCache!.value;
  // A flight in progress is joined, and kept only when it was built on that weather.
  const flightKey = reportBasisKey(devices);
  const joined = dayForecastFlights.get(flightKey);
  if (joined) {
    const v = await joined;
    if (onIt(v)) return v;
  }
  const p: Promise<DayForecast> = computeDayForecastUncached(devices, recorder, log, wxAt)
    .finally(() => { if (dayForecastFlights.get(flightKey) === p) dayForecastFlights.delete(flightKey); });
  dayForecastFlights.set(flightKey, p);
  return p;
}

async function computeDayForecastUncached(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  log: (m: string) => void,
  /** R5 — a cached forecast is reused only when built on the weather fetched at this instant
   *  (getDayForecastOnWeather); undefined: any cached forecast, as before. */
  onWeatherAtMs?: number | null,
): Promise<DayForecast> {
  if (dayForecastCacheUsable(devices, Date.now())
    && (onWeatherAtMs === undefined || (dayForecastCache!.value.weatherFetchedAtMs ?? null) === onWeatherAtMs)) {
    return dayForecastCache!.value; // a prior flight may have populated it while we queued
  }
  const now = Date.now();
  const since = now - TYPICAL_HISTORY_MS;
  const list = Object.values(devices);
  const shp2 = findShp2(devices);
  const dpus = list.filter((d) => d.projection?.kind === 'dpu') as Array<
    DeviceSnapshot & { projection: DpuProjection }
  >;
  // v0.9.76 — only DPUs wired into the SHP2 contribute PV to the home.
  // Spare cores may have panels for bench-charging but their PV doesn't
  // reach the home power bus, so they shouldn't inflate forecasts that
  // drive runway / MPC / projected SoC / clipping detection.
  // `homeDpus` is used for fleet PV sums; `dpus` stays for per-device
  // diagnostic models below (the operator still wants spare-array visibility
  // per-Core, just not contaminating the fleet model).
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  // v0.75.0 — home-core coverage basis for this forecast. Same counts the
  // SelfConsumption KPI uses; threaded onto DayForecast so the web can show a calm
  // "Forecast basis: N of M home Cores reporting" caveat when a wired Core is
  // cloud-offline (degraded PV/projected-SoC basis). Display-only; gates no number.
  const forecastCoverage = selfConsumptionCoverage(connected, homeDpus, devices, shp2 != null);

  // Typical-day fleet PV curve (fallback when the model lacks an hour) + load curve.
  const pvCurve = new Array(24).fill(0);
  let pvSpan = 0;
  for (const d of homeDpus) {
    const { curve, spanMs } = hourCurve(recorder, d.sn, 'pv_total', since, now);
    for (let h = 0; h < 24; h++) pvCurve[h] += curve[h];
    pvSpan = Math.max(pvSpan, spanMs);
  }

  // v0.78.0 — RESTORED display-basis PV curve. `pvCurve` above only sums home Cores
  // that are LIVE-present in the device map, so a cloud-wedged Core (absent from the
  // map but still an authoritative SHP2-connected source) silently deflates the
  // display tiles to ~1 of 3 Cores. Start from a copy of the reporting curve and ADD
  // each CONNECTED-but-ABSENT SN's OWN recorder pv_total history (anti-fabrication: a
  // real recorded sum, read by SN; an absent Core with no recorder history adds 0).
  // When the connected set equals the live-present set (all Cores reporting) OR the
  // SHP2 is absent (empty connected set → isShp2Connected true for all, so every home
  // DPU is already in homeDpus and there are no missing SNs), this equals pvCurve
  // exactly — edge cases (a)+(b) are byte-identical. Never feeds the alarm.
  const presentHomeSns = new Set(homeDpus.map((d) => d.sn));
  const missingConnectedSns = [...connected].filter((sn) => !presentHomeSns.has(sn));
  const restoredPvCurve = pvCurve.slice();
  let restoredPvSpan = pvSpan;
  // v1.191.2 — each such Core's series is read ONCE per build and kept for the restored fleet
  // model below, which read the identical (SN, pv_total, 30 days, 300 s) series a second time:
  // with three home Cores cloud-dark, three of the build's six 30-day pv_total scans.
  const restoredPvPts = new Map<string, Array<{ ts: number; value: number }>>();
  // v1.195.0 — the offline Cores this actually restores: those with a recorded PV history (the span
  // test pvForecastUnavailable applies). The forecast cards label their restored view with it, so a
  // Core with no records is not counted as "restored from its records".
  let restoredCoreCount = 0;
  for (const sn of missingConnectedSns) {
    const pts = recorder.query(sn, 'pv_total', since, now, HOUR_CURVE_BUCKET_SEC);
    restoredPvPts.set(sn, pts);
    const { curve, spanMs } = hourCurveFromPts(pts);
    for (let h = 0; h < 24; h++) restoredPvCurve[h] += curve[h];
    restoredPvSpan = Math.max(restoredPvSpan, spanMs);
    if (spanMs > 0) restoredCoreCount++;
  }
  // v0.6.0 — separate weekday vs weekend load curves. EV charging,
  // dishwasher, laundry, and home-office HVAC duty all run on visibly
  // different schedules; collapsing them into a single 24h average blurs
  // both. Fall back to the combined curve when a bucket is too thin.
  const loadRes = shp2
    ? hourCurveByWeekday(recorder, shp2.sn, 'panel_load', since, now)
    : {
        weekday: new Array(24).fill(0),
        weekend: new Array(24).fill(0),
        combined: new Array(24).fill(0),
        spanMs: 0,
        weekdaySamples: 0,
        weekendSamples: 0,
      };
  // Need at least ~24 weekday and ~24 weekend hourly samples to trust the
  // split (one rep of every hour); otherwise project from the combined curve.
  const WEEKDAY_MIN_SAMPLES = 24;
  const useSplitLoad =
    loadRes.weekdaySamples >= WEEKDAY_MIN_SAMPLES &&
    loadRes.weekendSamples >= WEEKDAY_MIN_SAMPLES;
  const historyDays = Math.max(pvSpan, loadRes.spanMs) / 86_400_000;

  const weather = await getWeather(log);
  const hasWeather = !!weather && weather.hours.length > 0;
  const wxByHour = new Map<number, WeatherHour>();
  const ghiByEpoch = new Map<number, number>();
  // v0.13.1 — durable GHI backfill. The solar-model training and soiling both
  // run over TYPICAL_HISTORY_MS (30 days), but the in-memory weather cache only
  // spans `past_days` (7) — so PV from days 8-30 had no GHI to pair with and was
  // silently dropped from the fit. Seed from the recorder-persisted ghi_wm2 /
  // cloud_pct series first (whole window), then let the live cache OVERWRITE
  // recent hours (it's the freshest, with tempC + ensemble metadata).
  // v1.173.0 (GHI stage 2) — the recorder layer is REALIZED-first: `ghi_wm2` is the
  // first-write ~3-4-day-lead forecast, so training days 8-30 paired actual PV with a
  // forecast (09-11: 0.67x the past-hour sum). Cache precedence is unchanged.
  mergeRecorderWeather(
    wxByHour, ghiByEpoch,
    preferRealizedGhiRows(
      recorder.query('weather', 'ghi_wm2', since, now, 3600),
      queryRealizedGhi(recorder, since, now),
    ),
    recorder.query('weather', 'cloud_pct', since, now, 3600),
  );
  if (weather)
    for (const wh of weather.hours) {
      const he = Math.floor(wh.ts / 3_600_000);
      wxByHour.set(he, wh);
      ghiByEpoch.set(he, wh.radiationWm2);
    }

  // Learn each array's GHI→PV response from history — whole-inverter and per
  // MPPT string (HV / LV), which can face different directions.
  // v0.9.76 — fleetPvByEpoch sums ONLY home-connected DPUs (drives the
  // solarModel used by forecast/runway/MPC). deviceModels still iterates
  // every DPU so spares get per-Core diagnostics on the Solar page.
  const fleetPvByEpoch = new Map<number, number>();
  // v0.63.0 — keep each home Core's OWN pv map so soiling is derived from the
  // per-Core estimates (immune to the fleet-sum coverage-deflation artifact),
  // not the summed-fleet coefficient. See fleetSoilingFromDevices.
  const homeCorePvMaps: Map<number, number>[] = [];
  // v1.187.1 — each home Core's charge-taper hours, index-aligned with homeCorePvMaps.
  const homeCoreTaperHours: Set<number>[] = [];
  const deviceModels: DeviceSolarModel[] = [];
  for (const d of dpus) {
    // v0.25.0 — one queryMulti for all three PV metrics over the IDENTICAL
    // (sn, since, now, HOUR_CURVE_BUCKET_SEC) window instead of three separate
    // recorder.query round-trips. queryMulti is the proven batched-equivalent
    // primitive (byte-identical bucketed SQL — see recorderQueryMultiEquivalence
    // test); pv_total is fetched once and reused for the fleet sum + the model,
    // and the fleetPvByEpoch accumulation order is unchanged (dpus order, pv_total).
    // v1.187.1 — a home Core's soc and chg_max_soc ride the same query, for the soiling
    // estimate's charge-taper hours (chargeTaperHoursFromPts).
    const home = isShp2Connected(d.sn, connected);
    const pvM = recorder.queryMulti(d.sn, home ? SOILING_CORE_METRICS : ['pv_total', 'pv_high', 'pv_low'], since, now, HOUR_CURVE_BUCKET_SEC);
    const pvE = pvHourlyFromPts(pvM.get('pv_total') ?? []);
    if (home) {
      for (const [he, pv] of pvE) fleetPvByEpoch.set(he, (fleetPvByEpoch.get(he) ?? 0) + pv);
      homeCorePvMaps.push(pvE); // v0.63.0 — per-Core soiling source
      homeCoreTaperHours.push(chargeTaperHoursFromPts(pvE, pvM.get('soc') ?? [], pvM.get('chg_max_soc') ?? [], d.projection.chgMaxSoc ?? null));
    }
    deviceModels.push({
      sn: d.sn,
      device: d.deviceName,
      model: buildSolarResponse(pvE, ghiByEpoch),
      hv: buildSolarResponse(pvHourlyFromPts(pvM.get('pv_high') ?? []), ghiByEpoch),
      lv: buildSolarResponse(pvHourlyFromPts(pvM.get('pv_low') ?? []), ghiByEpoch),
    });
  }
  // v1.10.0 (review F11) — train the ALARM-facing model on FULL-COVERAGE hours
  // only: 31% of the last 30 days' daylight training pairs were missing ≥1 home
  // Core (the 06-29→07-02 cloud blackout), and pairing full GHI with a
  // partial-fleet PV sum deflated the fitted coefficients 11-23% (noon 8.25 vs
  // 9.44 full-coverage) — a chronic -21% clear-day under-forecast the clamped
  // bias correction could not fully repair. Hours where any reporting Core is
  // absent are telemetry gaps, not low-output observations. Falls back to the
  // ungated union (pre-v1.10.0 behaviour) when too few full-coverage hours
  // exist; the ungated `fleetPvByEpoch` still feeds the RESTORED display model
  // below (its charter is completeness, and it re-adds the missing Cores' own
  // recorded PV anyway).
  const fleetFit = fullCoverageFleetPv(homeCorePvMaps);
  if (fleetFit.usedFullCoverageOnly && fleetFit.fullHours < fleetFit.unionHours) {
    // v1.145.0 — on CHANGE. 109 emissions in 53 h with 54 of them exact
    // consecutive repeats: the fit only moves when the hour count does, and
    // re-stating an unchanged ratio costs forensic reach on a ~53 h ring.
    const fitKey = `${fleetFit.fullHours}/${fleetFit.unionHours}`;
    if (fitKey !== lastSolarFitKey) {
      lastSolarFitKey = fitKey;
      log(`solar-model: fitted on ${fleetFit.fullHours}/${fleetFit.unionHours} full-coverage hours (F11 gate — partial-fleet hours excluded)`);
    }
  } else if (!fleetFit.usedFullCoverageOnly && homeCorePvMaps.length > 1) {
    log(`solar-model: only ${fleetFit.fullHours} full-coverage hours (<${SOLAR_FIT_MIN_FULL_COVERAGE_HOURS}) — falling back to the ungated fit`);
  }
  const solarModel = buildSolarResponse(fleetFit.map, ghiByEpoch);

  // v0.78.0 — RESTORED display-basis fleet solar model. `fleetPvByEpoch` above only
  // sums LIVE-present home Cores (the loop iterates `dpus`), so a cloud-wedged Core
  // is absent and the fleet model — and thus the pv_array_peak / clipping tiles that
  // read solarModel.hourly[].observedMaxPvW — collapses to the reporting Cores. Add
  // each CONNECTED-but-ABSENT SN's OWN recorded pv_total epochs onto a copy of the
  // reporting map and refit (anti-fabrication: real recorded PV summed by SN only).
  // `solarModel` (above) stays reporting-only and remains the ALARM-facing model that
  // hours[].forecastPvW is built from; `restoredSolarModel` is display/clipping-only.
  // With no missing SNs this refits an identical map → equals solarModel.
  const restoredFleetPvByEpoch = new Map(fleetPvByEpoch);
  for (const sn of missingConnectedSns) {
    const pvE = pvHourlyFromPts(restoredPvPts.get(sn) ?? []); // v1.191.2 — the series read above
    for (const [he, pv] of pvE) restoredFleetPvByEpoch.set(he, (restoredFleetPvByEpoch.get(he) ?? 0) + pv);
  }
  // v1.177.0 — with no missing SNs the restored model IS the alarm model. The comment above
  // promised an identical refit, but the refit used the UNGATED map while solarModel is fit on
  // the F11 full-coverage hours (fleetFit.map): after any partial-fleet day in the window the
  // two diverged (reproduced: 79.4 vs 76.7 kWh next-24 h on a fully reporting fleet), and Home
  // Assistant (display) disagreed with the dashboard (alarm) on the same forecast.
  const restoredSolarModel = missingConnectedSns.length === 0
    ? solarModel
    : buildSolarResponse(restoredFleetPvByEpoch, ghiByEpoch);

  // v0.93.0 (audit #3) — ALARM-FACING PV bias correction. Hindcast the reporting-only
  // `solarModel` against the last 7 days of actual home-Core PV (same home DPUs that
  // built the model — v0.9.76) to derive a clamped bias factor, then apply it to the
  // alarm-facing forecastPvW BELOW so computeRunway/computeMultiDayForecast/probabilistic
  // consume BIAS-CORRECTED PV. In the field the model over-predicts on cloudy days
  // (factor ≈0.62); correcting toward it SHORTENS runway — the safe islanded direction.
  // Self-activating + no-op until ≥3 mature weather-covered days exist (see
  // computePvBiasCorrection): factor stays 1.0 (raw PV, unchanged behaviour) otherwise.
  const biasTodayStart = startOfLocalDayMs();
  const biasWindowStart = siteShiftDaysMs(biasTodayStart, -7);
  const pvBySnForBias = new Map<string, Array<{ ts: number; value: number }>>();
  // R4 — §4 item 9: the hours a mid-day charge of ours held the pool are not array evidence — a
  // grid charge beside the sun takes acceptance the PV would have had (middayChargeHoursFromLedger;
  // empty until the mid-day switch, so nothing read here changes before it).
  const chargeHours = middayChargeHoursFromLedger(recorder);
  for (const d of homeDpus) {
    pvBySnForBias.set(d.sn, withoutChargeHourPoints(recorder.query(d.sn, 'pv_total', biasWindowStart, biasTodayStart), chargeHours));
  }
  const pvBiasFactor = computePvBiasCorrection(solarModel, ghiByEpoch, pvBySnForBias, biasTodayStart, undefined, log);

  // Recent historical clearness — for the cloud-derate fallback only.
  let clearnessHist = 1;
  if (weather) {
    const past = weather.hours.filter((h) => h.ts < now && h.radiationWm2 > 50);
    if (past.length) clearnessHist = Math.max(0.2, 1 - (0.75 * mean(past.map((h) => h.cloudCoverPct))) / 100);
  }

  // v1.187.19 — integrate on the packs' MEASURED energy (poolEnergyBasis.ts): full and the
  // starting energy both × capacityScale, so projectedSocPct starts at the live percent and
  // falls at the measured rate; the drain is runwayDrainW (load/η + the Cores' overhead).
  // Same `devices` object as the panel figures, read with no await in between.
  const poolBasis = runwayEnergyBasis(devices, shp2, now);
  const nameplateFullWh = shp2?.projection.backupFullCapWh ?? null;
  const nameplateRemainWh = shp2?.projection.backupRemainWh ?? null;
  const fullWh = nameplateFullWh != null ? nameplateFullWh * poolBasis.capacityScale : null;
  let socWh = nameplateRemainWh != null ? nameplateRemainWh * poolBasis.capacityScale : null;
  // v1.195.0 — the restored display SoC walk (below) starts where this one does, and steps through
  // the SAME function with the same hourly load, so with every Core reporting the two are identical.
  const socWhStart = socWh;
  // v1.194.0 — a surplus hour is stored through the charge leg (chargeLegStep ×
  // RUNWAY_CHARGE_EFFICIENCY), as computeRunway's; a deficit hour drains in full.
  const stepSocWh = (soc: number, full: number, pvW: number, loadW: number): number =>
    Math.max(0, Math.min(full, soc + chargeLegStep(pvW - runwayDrainW(loadW, poolBasis.overheadW), RUNWAY_CHARGE_EFFICIENCY)));
  const reserveSoc = ownerFloorOr(shp2?.projection.backupReserveSoc, RESERVE_FALLBACK_PCT); // v1.227.0 — never the night charge's raise
  const basisKey = `${poolBasis.capacityBasis}:${poolBasis.capacityScale.toFixed(4)}:${Math.round(poolBasis.overheadW)}`;
  if (shp2 && basisKey !== lastPoolBasisKey) {
    lastPoolBasisKey = basisKey;
    log(`runway basis: pool capacity ×${poolBasis.capacityScale.toFixed(3)} of nameplate (${poolBasis.capacityBasis}, ${poolBasis.connectedCores} connected Core(s)), overhead ${Math.round(poolBasis.overheadW)} W`);
  }

  const hours: ForecastHour[] = [];
  const startHour = Math.ceil(now / 3_600_000) * 3_600_000;
  // v1.195.0 — each hour's load (EV included), for the restored display SoC walk.
  const loadWs: number[] = [];
  let minSoc: number | null = null;
  let minSocTs: number | null = null;
  let pvSum = 0;
  let pvCeilingW = 0; // v0.14.1 — clear-sky array ceiling (max observedMaxPvW × 1.05)

  // v0.9.3 — lift predicted EV-charging sessions into the load curve. The EVSE
  // window-prediction pattern detector runs separately; this folds its upcoming-24h
  // forecast into each hour a session covers.
  // v0.55.0 — single EVSE ⇒ overlapping predicted sessions are ALTERNATIVES (which recurring
  // window will fire), not two cars at once, so evLoadByHour takes the MAX watts per covered
  // hour (capped at the charger max), NOT the SUM. The old SUM stacked long overlapping windows
  // into a physically-impossible ~17 kW, projecting a false overnight depletion to 0%.
  const evPredictions = computeEvWindowPrediction(devices, recorder);
  const evByHourEpoch = evLoadByHour(evPredictions.upcomingNext24h);

  // v0.59.0 — recent measured whole-home load (trailing window), used to TRIM a
  // stale-high overnight curve. Computed once. Stays null (the no-trim signal) on a
  // cold/empty window. The `avg > 0` guard is load-bearing: besides NaN from an
  // empty mean, a confirmed all-zero average would otherwise feed recentLoadW=0 →
  // blendNightLoad(raw, 0) trims every hour to (1-blend)×raw — a spurious over-trim.
  let recentLoadW: number | null = null;
  if (shp2) {
    const recentPts = recorder.query(shp2.sn, 'panel_load', now - FORECAST_RECENT_LOAD_WINDOW_MS, now);
    if (recentPts.length >= 2) {
      const avg = recentPts.reduce((s, p) => s + p.value, 0) / recentPts.length;
      if (Number.isFinite(avg) && avg > 0) recentLoadW = avg;
    }
  }

  // v1.9.0 (review F12) — check the night-trim's premise against the last 7 days
  // before using it: hindcast the SAME curve lookup the loop below uses against
  // the recorded hourly night-band load, and enable the trim only if the curve
  // still materially over-predicts nights (shouldTrimNightCurve). The review
  // measured the v0.59 premise expired (raw night bias -77W) and the trim was
  // pushing nights ~1.4 kW UNDER reality — the optimistic direction on the
  // runway 4-8h tiers. Skipped entirely (trim stays off) when recentLoadW is
  // null, since blendNightLoad no-ops without an anchor anyway.
  let nightTrimActive = false;
  if (recentLoadW != null && shp2) {
    const hindPts = recorder.query(shp2.sn, 'panel_load', now - 7 * 86_400_000, now, HOUR_CURVE_BUCKET_SEC);
    const byHourEpoch = new Map<number, number[]>();
    for (const p of hindPts) {
      const he = Math.floor(p.ts / 3_600_000);
      let arr = byHourEpoch.get(he);
      if (!arr) byHourEpoch.set(he, (arr = []));
      arr.push(p.value);
    }
    const nightPairs: Array<{ predictedW: number; actualW: number }> = [];
    for (const [he, vs] of byHourEpoch) {
      const lp = siteLocalParts(he * 3_600_000);
      const hClock = lp.hour;
      if (!isForecastNightHour(hClock)) continue;
      const dw = lp.dow;
      const wknd = dw === 0 || dw === 6;
      const predicted = useSplitLoad
        ? (wknd ? loadRes.weekend[hClock] : loadRes.weekday[hClock])
        : loadRes.combined[hClock];
      if (!Number.isFinite(predicted)) continue;
      nightPairs.push({ predictedW: predicted, actualW: mean(vs) });
    }
    nightTrimActive = shouldTrimNightCurve(nightPairs);
  }
  // v1.9.0 (review F12) — the anchor is only night-representative when NOW is in
  // the night band; isSameNightTrimWindow additionally restricts the trim to
  // hours of THIS night (see the loop below).
  const anchorClock = siteHour(now);

  for (let k = 0; k < 24; k++) {
    const ts = startHour + k * 3_600_000;
    const clock = siteHour(ts);
    const wx = wxByHour.get(Math.floor(ts / 3_600_000)) ?? null;
    const cloud = wx ? wx.cloudCoverPct : null;
    const ghi = wx ? wx.radiationWm2 : null;
    const resp = solarModel.hourly[clock];

    // v0.78.0 — via the shared forecastHourPvW helper (byte-identical to the
    // former inline math). This is the ALARM-FACING PV series (reporting-only
    // solarModel/pvCurve); computeRunway reads hours[].forecastPvW downstream.
    const { pv, modelled } = forecastHourPvW(resp, ghi, cloud, pvCurve[clock], clearnessHist);
    // v0.93.0 (audit #3) — bias-correct the alarm-facing PV. pvBiasFactor is 1.0
    // (no-op) until ≥3 mature weather-covered hindcast days exist; when the model
    // over-predicts it is < 1, deflating forecastPvW/pvSum and the projected-SoC
    // slope so the runway alarm reads CONSERVATIVE (shorter). Clamped [0.5,1.2].
    // v1.3.1 (audit rank 11) — RE-CLAMP after the bias multiply. forecastHourPvW already caps a
    // modelled hour at the observed physical ceiling, but pvBiasFactor is clamped [0.5, 1.2], so
    // an UNDER-predicting model (bias > 1) multiplied straight back past that ceiling: the
    // alarm-facing series could project more PV than the array has ever produced in that hour.
    // That inflates the projected-SoC slope and makes the runway alarm read LONGER — the unsafe
    // direction here. Deflation (bias < 1) stays unclamped; it is the conservative one.
    const hourCeil = modelled ? resp.observedMaxPvW * 1.05 : null;
    const pvAlarm = hourCeil != null ? Math.min(pv * pvBiasFactor, hourCeil) : pv * pvBiasFactor;
    if (hourCeil != null && hourCeil > pvCeilingW) pvCeilingW = hourCeil; // v0.14.1 — clear-sky ceiling for the P90 clamp
    // Day-of-week-aware load: pick weekday vs weekend curve for the projected
    // hour. Mon–Fri at 5pm looks nothing like Sat at 5pm in this house.
    const projDow = siteDow(ts);
    const isWeekend = projDow === 0 || projDow === 6;
    const rawBase = useSplitLoad
      ? (isWeekend ? loadRes.weekend[clock] : loadRes.weekday[clock])
      : loadRes.combined[clock];
    // v0.59.0 — trim a stale-high curve hour toward recent measured load, but ONLY
    // for overnight/idle hours: the ~2x over-prediction is the idle floor, whereas
    // a DAYTIME curve hour legitimately runs far above a brief recent dip (a cloud
    // momentarily cutting AC load), so trimming there would under-predict the real
    // afternoon peak and make the islanded SoC slope over-optimistic. Only ever reduces.
    // v1.9.0 (review F12) — two extra gates: (a) nightTrimActive — the curve must
    // still MEASURABLY over-predict nights (premise check above); (b) same-night —
    // the generation-time anchor may only trim hours of THIS ongoing night, never
    // tomorrow evening's (an 04:00 idle anchor was gutting next-evening AC 26-37%).
    const trimmed = nightTrimActive && isSameNightTrimWindow(anchorClock, clock, k)
      ? blendNightLoad(rawBase, recentLoadW)
      : rawBase;
    // v1.4.2 (daytime-review) — then anchor the near-term hours UPWARD to observed load, the
    // v0.15.17 fix computeRunway got but that was never ported to this sibling minProjectedSoc
    // sim. Without it, a SUSTAINED daytime load far above the modelled hour (an AC compressor
    // pulling 5–10 kW against a ~1 kW typical hour) left the projected-SoC slope — and thus
    // projected_low_soc_at and the forecast-soc-dip "Expected at" text — hours too optimistic vs.
    // the correctly-anchored runway sensors, an on-screen contradiction during a real anomaly.
    const baseLoad = anchorNearTermLoad(trimmed, recentLoadW, k, RUNWAY_BLEND_HOURS);
    // v0.9.3 — add any predicted EV-charging session that covers this hour.
    // The historical load curve already includes PAST EV sessions, but for
    // FUTURE hours we don't want the day-of-week average to flatten a known
    // recurring spike. The EV predictor surfaces those spikes; we add them
    // explicitly here for hours where one is predicted.
    const evLoad = evByHourEpoch.get(Math.floor(ts / 3_600_000)) ?? 0;
    const load = baseLoad + evLoad;
    loadWs.push(load);
    // v0.93.0 (audit #3) — pvSum, the projected-SoC sim, and forecastPvW all consume
    // the BIAS-CORRECTED pvAlarm (never the raw pv), so the alarm-facing reporting
    // next-24h, the projected-SoC slope, and the per-hour series stay mutually
    // consistent and conservative. v1.177.0 — the DISPLAY basis (restoredPvSum below)
    // applies the same correction, so the two agree whenever every Core is reporting.
    pvSum += pvAlarm;
    let socPct: number | null = null;
    if (fullWh && fullWh > 0 && socWh != null) {
      // v1.26.0 — DC-bus pool-drain accounting pv − load/η (see computeRunway):
      // PV enters the DC bus at ~unity, the AC load is pulled through the inverter
      // at 1/η. Keeps this projected-SoC crossing (which the v1.24 forecast-runtime
      // card BOUNDS itself by) consistent with the η-corrected /api/runway and
      // makes minProjectedSoc equally honest. delta ≤ the pre-v1.26 unity value
      // for all pv,load ⇒ only ever LOWERS the SoC path (conservative).
      // v1.187.19 — through runwayDrainW (the Cores' overhead added), on the measured basis.
      // v1.194.0 — a surplus hour charges through the charge leg (chargeLegStep ×
      // RUNWAY_CHARGE_EFFICIENCY), as computeRunway's: only ever lowers the path further.
      // v1.195.0 — one step function for this walk and the display walk (stepSocWh, above), so the
      // charge leg reaches both.
      socWh = stepSocWh(socWh, fullWh, pvAlarm, load);
      socPct = (socWh / fullWh) * 100;
      if (minSoc == null || socPct < minSoc) {
        minSoc = socPct;
        minSocTs = ts;
      }
    }
    hours.push({
      ts,
      forecastPvW: Math.round(pvAlarm),
      forecastLoadW: Math.round(load),
      cloudCoverPct: cloud,
      ghiWm2: ghi == null ? null : Math.round(ghi),
      projectedSocPct: socPct == null ? null : Math.round(socPct * 10) / 10,
      modelled,
      predictedEvLoadW: evLoad > 0 ? Math.round(evLoad) : undefined,
    });
  }

  // v0.78.0 — RESTORED display-basis next-24h PV sum. Re-runs the SAME per-hour PV
  // projection (forecastHourPvW) over the identical GHI/cloud/clearness inputs, but
  // with the RESTORED solar model + typical curve (all SHP2-connected Cores, wedged
  // included). This is what the display tiles publish; the alarm-facing pvSum above
  // (built from the reporting-only series that computeRunway consumes) is untouched.
  // When there are no missing SNs, restoredSolarModel/restoredPvCurve equal their
  // reporting counterparts, so restoredPvSum === pvSum exactly.
  // v1.195.0 — the RESTORED series per hour (hoursDisplay) and a SoC walk on it, for the dashboard's
  // forecast card: with every home Core cloud-dark the alarm series above is 0 W in every hour and its
  // walk drains toward 0%, and the card showed exactly that. Display only, like the sum: the walk
  // starts where the alarm walk did (socWhStart), steps through the same stepSocWh with the same
  // hourly load, and no alarm input reads it (computeRunway reads hours[].forecastPvW alone).
  let restoredPvSum = 0;
  const hoursDisplay: ForecastHourDisplay[] = [];
  let socWhDisplay = socWhStart;
  let minSocDisplay: number | null = null;
  let minSocTsDisplay: number | null = null;
  for (let k = 0; k < 24; k++) {
    const ts = startHour + k * 3_600_000;
    const clock = siteHour(ts);
    const wx = wxByHour.get(Math.floor(ts / 3_600_000)) ?? null;
    const cloud = wx ? wx.cloudCoverPct : null;
    const ghi = wx ? wx.radiationWm2 : null;
    // v1.177.0 — the SAME bias correction and ceiling as the alarm series (above). The
    // v0.78.0 contract is that with every Core reporting this sum EQUALS pvSum; v0.93.0
    // bias-corrected pvSum and left this one raw, so the dashboard (forecastPvWhNext24:
    // 52.9 kWh) and the value published to Home Assistant (this one: 51.4 kWh) disagreed by
    // exactly pvBiasFactor (1.028) on a fully reporting fleet. The factor is the model's
    // measured hindcast bias, so the corrected figure is the better display estimate too.
    // Display only: computeRunway never reads this sum (runwayPvBasisGuard).
    const restoredResp = restoredSolarModel.hourly[clock];
    const { pv, modelled } = forecastHourPvW(restoredResp, ghi, cloud, restoredPvCurve[clock], clearnessHist);
    const restoredCeil = modelled ? restoredResp.observedMaxPvW * 1.05 : null;
    const restoredPvW = restoredCeil != null ? Math.min(pv * pvBiasFactor, restoredCeil) : pv * pvBiasFactor;
    restoredPvSum += restoredPvW;
    let socPctDisplay: number | null = null;
    if (fullWh && fullWh > 0 && socWhDisplay != null) {
      socWhDisplay = stepSocWh(socWhDisplay, fullWh, restoredPvW, loadWs[k]);
      socPctDisplay = (socWhDisplay / fullWh) * 100;
      if (minSocDisplay == null || socPctDisplay < minSocDisplay) {
        minSocDisplay = socPctDisplay;
        minSocTsDisplay = ts;
      }
    }
    hoursDisplay.push({
      ts,
      forecastPvW: Math.round(restoredPvW),
      projectedSocPct: socPctDisplay == null ? null : Math.round(socPctDisplay * 10) / 10,
      modelled,
    });
  }

  const value: DayForecast = {
    generatedAt: now,
    hasWeather,
    historyDays: Math.round(historyDays * 10) / 10,
    reserveSoc,
    hours,
    forecastPvWhNext24: Math.round(pvSum),
    typicalPvWhPerDay: Math.round(pvCurve.reduce((a, b) => a + b, 0)),
    // v1.4.3 (audit #22) — see the DayForecast interface doc on this field.
    pvBiasFactor,
    typicalPvCurveWhPerHour: pvCurve.map((w) => Math.round(w)), // v0.13.1 — for diurnal backtest baseline
    // v0.78.0 — restored display basis (all SHP2-connected Cores; see interface docs).
    forecastPvWhNext24Display: Math.round(restoredPvSum),
    typicalPvWhPerDayDisplay: Math.round(restoredPvCurve.reduce((a, b) => a + b, 0)),
    typicalPvCurveWhPerHourDisplay: restoredPvCurve.map((w) => Math.round(w)),
    restoredSolarModel,
    pvCeilingW: pvCeilingW > 0 ? Math.round(pvCeilingW) : undefined, // v0.14.1 — P90 clamp
    minProjectedSoc: minSoc == null ? null : Math.round(minSoc * 10) / 10,
    minProjectedSocTs: minSocTs,
    solarModel,
    solarModelSns: homeModelSns(devices),
    poolFullWh: fullWh,
    poolCapacityScale: shp2 ? poolBasis.capacityScale : null,
    poolCapacityBasis: shp2 ? poolBasis.capacityBasis : null,
    poolOverheadW: poolBasis.overheadW,
    deviceModels,
    // v1.187.1 — an hour pairs only once its covering label predates the cache's fetch.
    // R4 — not the hours a mid-day charge of ours held the pool (middayChargeHoursFromLedger).
    soiling: weather ? fleetSoilingFromDevices(homeCorePvMaps.map((m) => withoutHourEpochs(m, chargeHours)), wxByHour, homeCoreTaperHours, now, soilingPairedUntil(now, weather)) : null,
    homeDpusConnected: forecastCoverage.homeDpusConnected,
    homeDpusReporting: forecastCoverage.homeDpusReporting,
    homeDpusCoveragePartial: forecastCoverage.coveragePartial,
    // v1.195.0 — the restored display series and its projected low (see the DayForecast docs). The
    // low is null where the restored PV is no forecast (pvForecastUnavailable) or there is no SoC basis.
    hoursDisplay,
    minProjectedSocDisplay: restoredPvSpan === 0 || minSocDisplay == null ? null : Math.round(minSocDisplay * 10) / 10,
    minProjectedSocTsDisplay: restoredPvSpan === 0 || minSocDisplay == null ? null : minSocTsDisplay,
    restoredCoreCount,
  };
  // v0.15.21 — never CACHE a forecast whose load curve came back empty: the
  // post-boot analytics worker can race the recorder and read zero panel_load
  // rows, and a cached all-zero curve then starves computeRunway (and the SoC
  // projection) for the full 30-min TTL — observed live as 35–90 min of
  // "999 / no depletion" runway blindness after every restart. Serve the value
  // (callers still get PV/weather) but rebuild on the next request.
  // v0.57.0 — widen the v0.15.21 "don't cache an empty forecast" gate. The old
  // `loadCurveEmpty = !!shp2 && loadRes.spanMs === 0` had a hole: its `!!shp2`
  // guard short-circuits to false when the SHP2 is ABSENT from the snapshot (a
  // cold worker right after a restart, or an SHP2 cloud-offline window) — the
  // emptiest case of all — so a forecast built on the all-zero load fallback with
  // no capacity basis (fullWh null → minProjectedSoc null) latched for the full
  // 30-min TTL. Observed live as ~10 min of SoC/runway blindness after the v0.56.1
  // deploy restart. Gate on INPUT SPANS / basis presence, never on output values:
  // a real zero-PV night legitimately yields all-zero forecastPvW for every hour
  // while still having a non-zero pvSpan from daytime history, and must still
  // cache. Still SERVE the partial forecast (PV + weather stay useful).
  // v0.73.0 — instead of NOT caching an incomplete forecast (which made every
  // /api/ha-state poll re-run the >30 s cold recorder scan on the single analytics
  // worker → 30 s timeout → retry → ~60 s → HTTP 500 whenever the SHP2 was cloud-
  // offline), give it a SHORT NEGATIVE-CACHE TTL: still cache the partial value but
  // tag it `incomplete:true` so it's served only for INCOMPLETE_FORECAST_TTL_MS
  // (~150 s) before re-scanning. This bounds the cold re-scan to once per ~150 s
  // rather than every call, while a structurally COMPLETE forecast (incomplete:false)
  // still caches for the full 30-min TTL and SUPERSEDES the incomplete entry the
  // moment real data returns — so a stale incomplete forecast can never get stuck.
  // Alarm-neutral: the SoC/floor alarms read the LIVE snapshot's backupBatPercent
  // (not the forecast) and computeRunway short-circuits to emptyRunway when the SHP2
  // is absent regardless of forecast content, so caching the incomplete forecast
  // feeds the SAME alarm decision the uncached one would.
  const loadCold = loadRes.spanMs === 0;              // no panel_load history (also true when the SHP2 is absent → zero-span fallback)
  const pvCold = homeDpus.length > 0 && pvSpan === 0; // home DPUs present but their PV recorder is cold
  const socBasisMissing = fullWh == null;             // no SHP2, or an incoherent backup pool → no SoC/runway projection
  // v1.187.10 — a connected home Core listed online whose first quota has not landed (the boot
  // race): pvCold cannot see it (homeDpus is empty or partial, not cold) while the panel keeps
  // loadCold and socBasisMissing false.
  const basisPending = homeBasisPending(devices, now);
  const structurallyIncomplete = loadCold || pvCold || socBasisMissing || basisPending || historyDays <= 0;
  if (structurallyIncomplete && now - lastForecastIncompleteLogMs >= FORECAST_INCOMPLETE_LOG_THROTTLE_MS) {
    lastForecastIncompleteLogMs = now;
    log(`forecast: structurally incomplete (loadCold=${loadCold} pvCold=${pvCold} socBasisMissing=${socBasisMissing} basisPending=${basisPending} historyDays=${historyDays.toFixed(2)}) — negative-caching for ${incompleteForecastTtlMs() / 1000}s then rebuilding (throttled ${FORECAST_INCOMPLETE_LOG_THROTTLE_MS / 60000}m)`);
  }
  // v0.77.0 — surface the same flag on the value so ha-state / MQTT can publish a
  // diagnostic "forecast basis incomplete" sensor (the flag drove only the cache
  // TTL before). Set before caching so the cached value carries it too.
  value.structurallyIncomplete = structurallyIncomplete;
  value.homeBasisPending = basisPending;
  // R5 — the weather the forecast was built on (the morning refresh's freshness test).
  value.weatherFetchedAtMs = weather?.fetchedAt ?? null;
  // On the PUBLISHED basis: the display figures are built on the restored curve, which
  // re-adds each connected-but-unprojected Core's own recorded PV — real figures even when
  // no home Core is projected (all wedged cloud-offline at a restart).
  value.pvForecastUnavailable = restoredPvSpan === 0;
  // v1.204.0 — what the planning layer (getPlanningForecast) walks the same hours with: the weather
  // maps, the loads and the SoC basis of this build. Kept beside the value in the worker, never on it.
  let windowDaylightHours = 0;
  for (const [he, g] of ghiByEpoch) if (he * 3_600_000 >= since && he * 3_600_000 < now && g > DAYLIGHT_GHI) windowDaylightHours++;
  forecastBuildInputs.set(value, {
    ghiByEpoch, wxByHour, clearnessHist, loadWs, socWhStart, fullWh, overheadW: poolBasis.overheadW, windowDaylightHours, poolNameplateWh: nameplateFullWh,
  });
  // Cache whenever ≥1 DPU is present (so a totally-empty fleet still doesn't latch),
  // tagging the entry incomplete so the TTL fast-path uses the short negative-cache
  // window. A complete forecast overwrites it with incomplete:false + full TTL.
  // v1.191.2 — or the house panel is projected. Projections live in memory only and a Core the
  // cloud lists offline is never polled, so a process started while every home Core was cloud-dark
  // (2026-10-22) had no projected DPU; the forecast it built on the panel's load and each connected
  // Core's own recorded PV was complete, and rebuilt by every getDayForecast: about 1.6 s each on
  // the Pi, about 13 a minute from the alarm feeds, MQTT, the runway ticks and the self-warm, a
  // third of a core (replayed on a host about three times faster, the alarm engine's forecast
  // feeds took up to 1.5 s of their 2.5 s budget).
  // That basis (the restored Cores, the pending flag) rides on the entry for
  // dayForecastCacheUsable. A fleet with no projection at all (the boot device list) still does
  // not latch. One line: workerCacheInventory.test.ts reads each cache write with its gate.
  if ((dpus.length > 0 || shp2 != null) && cacheWritable()) dayForecastCache = { ts: now, value, incomplete: structurallyIncomplete, restoredSns: homeRestoredSns(devices), basisPending };
  return value;
}

/* ===================================================================
 * v1.204.0 — THE PLANNING LAYER: the day forecast's hours walked on the PANEL-MEASURED solar basis
 * (panelPvBasis.ts), as of the evening E that owns the night window.
 *
 * The alarm objects above are untouched: computeRunway, the alarms and the published reports read
 * hours[].forecastPvW and solarModel alone. This layer is read by the night-charge planner only, through
 * its own reports ('planningForecast', 'planningProbabilisticForecast', multiDayForecast {basis:
 * 'planning'}), each echoing the E it was built for.
 *
 *  - Keys: the house panel's slots connected now ('<panelSn>#<n>', never printed).
 *  - Per slot, the resolver's hours over E−30..E−1: the slot's Core with its own pv_total (G1), else the
 *    field on a slot-day ADMITTED as of E (the upper check judged a window holding it, with that slot
 *    summed, and none failed), else a partial Core hour, else a gap. Day E and later never enter.
 *  - planningSolarModel: buildSolarResponse on fullCoverageFleetPv of those maps; planningPvBiasFactor:
 *    computePvBiasCorrection over the 7 site days before E on the same maps; both windows end at the
 *    start of day E (so 21:30, 22:30 and 00:30 of one night fit on one set of days).
 *  - planningHours: the day forecast's own 24 hours (load, weather, SoC basis) with that PV.
 *  - IDENTITY: when no slot-hour of the window takes the field and the alarm model was fitted on the
 *    Cores of every connected slot, every planning field IS the alarm object.
 * =================================================================== */

export interface PlanningForecast {
  generatedAt: number;
  /** The DayForecast (generatedAt) the planning hours were walked on. */
  forecastTs: number;
  /** E, as passed (the report echoes it). */
  asOfDay: string;
  planningAsOfDay: string;
  /** Every planning field below is the alarm object (see the identity rule above). */
  identity: boolean;
  planningFit: { usedFullCoverageOnly: boolean; fullHours: number; unionHours: number } | null;
  planningSolarModel: SolarResponseModel;
  planningPvBiasFactor: number;
  planningPvCurve: number[];
  planningHours: ForecastHour[];
  planningPvCeilingW?: number;
  planningMinProjectedSoc: number | null;
  /** The slot keys the planning model is fitted on (the house panel's connected slots now). */
  planningModelKeys: string[];
  planningPvBasis: 'cores' | 'mixed' | 'panel';
  planningVerdict: UcVerdict;
  /** The resolver's hours over the window, by source (admission applied). */
  planningSlotHours: Record<HourSource, number>;
  /** Distinct site days with at least one admitted field slot-day. */
  planningAdmittedDays: number;
  /** v1.204.0 — slot number → the site days admitted to the planning model as of E (ascending): the ledger's panel-row PV
   *  actual reads only admitted days (index.ts panelAdmissionMem). Slot numbers only. */
  planningAdmittedSlotDays: Record<string, string[]>;
  /** Slots proved under charge (G11) inside the window. */
  planningProvedUnderCharge: number[];
}

/** v1.204.0 — the per-slot maps each planning value was built on (worker only; the skill reads them). */
const planningInputsOf = new WeakMap<PlanningForecast, PanelBasisInputs>();
// v1.204.0 — the planning layer by E, for the day forecast it was walked on (forecastTs).
const planningForecastCache = new Map<string, { ts: number; forecastTs: number; value: PlanningForecast }>();
const PLANNING_FORECAST_TTL_MS = FORECAST_DAY_TTL_MS;

const ASOF_RE = /^\d{4}-\d{2}-\d{2}$/;

/** The hour-of-day mean of a per-hour map (siteHour), 24 values (NaN-free: an hour with no rows is 0). */
function hourOfDayMean(map: ReadonlyMap<number, number>): number[] {
  const sum = new Array<number>(24).fill(0);
  const n = new Array<number>(24).fill(0);
  for (const [he, w] of map) { const h = siteHour(he * 3_600_000); sum[h] += w; n[h]++; }
  return sum.map((s, h) => (n[h] > 0 ? s / n[h] : 0));
}

/**
 * v1.204.0 — the planning layer as of the evening `asOfDay` (E: the site day of the evening decision
 * that owns the window, passed in by the caller). Null for a malformed E or one after today (its
 * evening has not come), and with no house panel.
 */
export async function getPlanningForecast(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  log: (m: string) => void,
  asOfDay: string,
): Promise<PlanningForecast | null> {
  if (!ASOF_RE.test(asOfDay) || asOfDay > siteYmd(Date.now())) return null;
  const fc = await getDayForecast(devices, recorder, log);
  const hit = planningForecastCache.get(asOfDay);
  // Served only for the slots connected now (the planning keys): a slot added or pulled since rebuilds it.
  const shp2Now = findShp2(devices) as (DeviceSnapshot & { projection: Shp2Projection }) | undefined;
  const keysNow = (shp2Now?.projection.sources ?? []).filter((s) => s.isConnected && !!s.sn && Number.isInteger(s.slot))
    .map((s) => s.slot).sort((a, b) => a - b).map((s) => `${shp2Now!.sn}#${s}`).join(',');
  if (hit && hit.forecastTs === fc.generatedAt && Date.now() - hit.ts < PLANNING_FORECAST_TTL_MS
      && hit.value.planningModelKeys.join(',') === keysNow) return hit.value;
  // The planning hours are the forecast's own, walked on its own weather and SoC basis: a forecast this
  // worker did not build (none kept beside it) has no planning layer.
  const built = forecastBuildInputs.get(fc);
  if (!built) return null;
  const inputs = panelBasisInputs(devices, recorder, asOfDay);
  if (inputs == null) return null;
  const now = Date.now();
  const coresOfSlots = [...inputs.coreOfSlot.values()].filter((sn): sn is string => sn != null).sort();
  const identity = inputs.fieldHoursUnadmitted === 0
    && coresOfSlots.length === inputs.slots.length
    && coresOfSlots.join(',') === (fc.solarModelSns ?? []).join(',');
  const verdict = inputs.verdict;
  const admittedDays = new Set<string>();
  for (const days of inputs.admitted.values()) for (const d of days) admittedDays.add(d);
  const proved = inputs.slots.filter((s) => inputs.provedUnderCharge.get(s) === true);
  const common = {
    generatedAt: now, forecastTs: fc.generatedAt, asOfDay, planningAsOfDay: asOfDay,
    planningModelKeys: inputs.keys, planningPvBasis: verdict.basis, planningVerdict: verdict,
    planningSlotHours: inputs.hourSources, planningAdmittedDays: admittedDays.size, planningProvedUnderCharge: proved,
    planningAdmittedSlotDays: Object.fromEntries([...inputs.admitted.entries()].map(([slot, days]) => [String(slot), [...days].sort()])),
  };
  let value: PlanningForecast;
  if (identity) {
    value = {
      ...common, identity: true, planningFit: null,
      planningSolarModel: fc.solarModel, planningPvBiasFactor: fc.pvBiasFactor ?? 1,
      planningPvCurve: fc.typicalPvCurveWhPerHour ?? new Array(24).fill(0), planningHours: fc.hours,
      planningPvCeilingW: fc.pvCeilingW, planningMinProjectedSoc: fc.minProjectedSoc,
    };
  } else {
    const startE = siteDayStartMs(asOfDay);
    // GHI: the build's own realized-first map, the one the alarm model is fitted on.
    const ghiByEpoch = built.ghiByEpoch;
    const maps = [...inputs.slotMaps.values()];
    const fit = fullCoverageFleetPv(maps);
    const model = buildSolarResponse(fit.map, ghiByEpoch);
    const curve = new Array<number>(24).fill(0);
    for (const m of maps) hourOfDayMean(m).forEach((w, h) => { curve[h] += w; });
    const biasFrom = siteShiftDaysMs(startE, -7);
    const pvBySlot = new Map<string, Array<{ ts: number; value: number }>>();
    for (const [k, m] of inputs.slotMaps) pvBySlot.set(k, slotMapPoints(m, biasFrom, startE));
    // No log: the exclusion line names the series key, and a slot key carries the panel's serial.
    const bias = computePvBiasCorrection(model, ghiByEpoch, pvBySlot, startE, 7);
    const clearnessHist = built.clearnessHist;
    const hours: ForecastHour[] = [];
    let ceiling = 0;
    let socWh = built.socWhStart;
    const fullWh = built.fullWh;
    let minSoc: number | null = null;
    fc.hours.forEach((fh, k) => {
      const clock = siteHour(fh.ts);
      const wx = built.wxByHour.get(Math.floor(fh.ts / 3_600_000)) ?? null;
      const ghi = wx ? wx.radiationWm2 : fh.ghiWm2;
      const cloud = wx ? wx.cloudCoverPct : fh.cloudCoverPct;
      const resp = model.hourly[clock];
      const { pv, modelled } = forecastHourPvW(resp, ghi, cloud, curve[clock], clearnessHist);
      const hourCeil = modelled ? resp.observedMaxPvW * 1.05 : null;
      const pvW = hourCeil != null ? Math.min(pv * bias, hourCeil) : pv * bias;
      if (hourCeil != null && hourCeil > ceiling) ceiling = hourCeil;
      const load = built.loadWs[k] ?? fh.forecastLoadW;
      let socPct: number | null = null;
      if (fullWh != null && fullWh > 0 && socWh != null) {
        socWh = Math.max(0, Math.min(fullWh, socWh + chargeLegStep(pvW - runwayDrainW(load, built.overheadW), RUNWAY_CHARGE_EFFICIENCY)));
        socPct = (socWh / fullWh) * 100;
        if (minSoc == null || socPct < minSoc) minSoc = socPct;
      }
      hours.push({
        ts: fh.ts, forecastPvW: Math.round(pvW), forecastLoadW: fh.forecastLoadW, cloudCoverPct: fh.cloudCoverPct, ghiWm2: fh.ghiWm2,
        projectedSocPct: socPct == null ? null : Math.round(socPct * 10) / 10, modelled,
        ...(fh.predictedEvLoadW != null ? { predictedEvLoadW: fh.predictedEvLoadW } : {}),
      });
    });
    value = {
      ...common, identity: false,
      planningFit: { usedFullCoverageOnly: fit.usedFullCoverageOnly, fullHours: fit.fullHours, unionHours: fit.unionHours },
      planningSolarModel: model, planningPvBiasFactor: bias, planningPvCurve: curve.map((w) => Math.round(w)), planningHours: hours,
      planningPvCeilingW: ceiling > 0 ? Math.round(ceiling) : undefined,
      planningMinProjectedSoc: minSoc == null ? null : Math.round(minSoc * 10) / 10,
    };
  }
  planningInputsOf.set(value, inputs);
  if (!fc.structurallyIncomplete && cacheWritable()) planningForecastCache.set(asOfDay, { ts: now, forecastTs: fc.generatedAt, value });
  return value;
}

/** v1.204.0 — the day forecast seen through the planning layer: its hours, solar model, bias, ceiling and
 *  typical curve are the planning ones; everything else (load, SoC basis, reserve) is the forecast's own.
 *  The identity layer returns the forecast itself. */
export function planningDayForecast(fc: DayForecast, p: PlanningForecast): DayForecast {
  if (p.identity) return fc;
  return {
    ...fc,
    hours: p.planningHours,
    forecastPvWhNext24: Math.round(p.planningHours.reduce((s, h) => s + h.forecastPvW, 0)),
    typicalPvCurveWhPerHour: p.planningPvCurve,
    typicalPvWhPerDay: Math.round(p.planningPvCurve.reduce((a, b) => a + b, 0)),
    pvBiasFactor: p.planningPvBiasFactor,
    pvCeilingW: p.planningPvCeilingW,
    minProjectedSoc: p.planningMinProjectedSoc,
    solarModel: p.planningSolarModel,
    solarModelSns: p.planningModelKeys,
  };
}

/* ===================================================================
 * v1.218.0 — THE PANEL DISPLAY BASIS: the forecast cards' solar from the panel's own per-slot readings while no Core
 * PV is in the forecast's window.
 *
 * With every home Core dark for longer than the forecast's 30-day window, the Cores' own PV records are gone from it
 * (pvForecastUnavailable) and the cards say "Solar not forecast". The panel still measures each slot's solar, and the
 * night plan already derives a solar basis from those readings (panelBasisInputs + its walk, above). This layer reads
 * the same derivation as of TODAY for the forecast cards alone:
 *  - WHEN: only while pvForecastUnavailable is true and the alarm series counts no Core (solarModelSns empty: no
 *    panel-wired Core read since the add-on started), with no other panel listing a connected source, on a forecast
 *    this worker built; and only with at least one daylight hour that resolved to the panel's reading and at least
 *    one (GHI, PV) pair fitted. Otherwise null, and the cards are exactly as before.
 *  - WHAT: per connected slot of the house panel and per hour of the 30 days before today, the slot's Core's own
 *    pv_total where it covers the hour, else the panel's reading on a day the night plan's checks admitted, else a
 *    gap; fitted on the forecast's own GHI, bias-corrected over the 7 days before today, walked over the forecast's
 *    own hours, loads and pool start (no freshness cue of its own: the pool start is the alarm walk's).
 *  - HOW: the slot readings basis (panelBasisInputs, `keepConstants: false`: it never writes panel-pv-constants.json)
 *    is built in the BACKGROUND, only on a fresh house-panel reading, after the alarm-path reports in flight have
 *    settled, with a macrotask yield after each slot-day read; the last basis is served (its own build time,
 *    `basisBuiltAt`) until a new one lands. It is held in memory only: a restart, or rows that moved
 *    (resetWorkerSampleCaches), drops it; since v1.220.0 a device arrival (resetWorkerReportCaches) keeps it and asks for
 *    a new one. The walk on a forecast is cheap and memoised per forecast. Any error: null, and a log line naming no
 *    slot key.
 *  - WHERE (v1.218.0): GET /api/forecast, through the 'forecastCards' report, as `panelSolar`, while the alarm series
 *    does not count these readings itself. Since v1.220.0 the same walk IS the alarm series when the alarm basis is
 *    'panel' (THE ALARM BASIS, below): the 'alarmForecast' report (the runway alarm, the alerts, Home Assistant / MQTT,
 *    the calendar, the console) then counts it, and its pvForecastUnavailable reads false. The 'forecast' report (the
 *    night plan, the archive, the backtest) never counts it.
 * =================================================================== */

/** v1.218.0 — one hour of the panel display basis, aligned to the forecast's own hours. */
export interface PanelSolarHour {
  ts: number;
  forecastPvW: number;
  projectedSocPct: number | null;
  /** The panel basis's own model flag for the hour: a fitted response, or the typical-day fallback. */
  modelled: boolean;
}

/** v1.218.0 — the forecast cards' solar on the panel's readings (GET /api/forecast `panelSolar`). Slot numbers only. */
export interface PanelSolarDisplay {
  /** The DayForecast (generatedAt) this was walked on: the cards show it only beside that forecast. */
  forecastTs: number;
  /** When the slot readings basis was built, on the house panel's reading its report was asked with (fresh by its age
   *  at that instant; a replay that began after the ask is not seen). */
  basisBuiltAt: number;
  /** The site day the basis was built as of: its window is the 30 site days before it. */
  asOfDay: string;
  /** Site days from `asOfDay` to the forecast's own day: above 0 once the last basis is an earlier day's (no build since,
   *  for want of a fresh panel reading, or none yet since midnight). The cards then name the day. */
  basisDaysOld: number;
  pvWhNext24: number;
  typicalPvWhPerDay: number;
  typicalPvCurveWhPerHour: number[];
  /** v1.220.0 — the walk's own bias correction and ceiling (W; absent with no fitted hour), as DayForecast's pvBiasFactor and
   *  pvCeilingW: the alarm basis carries them with the series they shaped. */
  pvBiasFactor: number;
  pvCeilingW?: number;
  hours: PanelSolarHour[];
  minProjectedSoc: number | null;
  /** The hour row of the first of equal lows (as the alarm walk's minProjectedSocTs). */
  minProjectedSocTs: number | null;
  /** (GHI, PV) pairs the response model was fitted on. */
  pairCount: number;
  /** Site days of the window with at least one daylight hour that resolved to the panel's reading. */
  panelDays: number;
  /** Daylight hours of the window that resolved to the panel's reading (every slot). */
  panelHours: number;
  /** Hours of the window that took a slot's Core's own pv_total (whole or partial). */
  coreHours: number;
  /** The house panel's connected slots the basis was built on, and how many of them had any resolved hour. */
  slotsConnected: number;
  slotsWithReadings: number;
  /** The hours the response is fitted on: only those every slot with readings covers (`fullHours`), or, with too few
   *  of them, every hour any slot covers (`unionHours`: a sum that can miss a slot, which the info popover says). */
  fit: { usedFullCoverageOnly: boolean; fullHours: number; unionHours: number };
}

/** v1.218.0 — the slot readings basis is rebuilt on a fresh panel once it is this old (G3 trust and the vendor's daily
 *  solar can move during a day). */
export const PANEL_SOLAR_BASIS_TTL_MS = FORECAST_DAY_TTL_MS;

interface PanelSolarBasis { asOfDay: string; keys: string; builtAt: number; inputs: PanelBasisInputs | null }
// v1.218.0 — the slot readings basis (built in the background, on a fresh panel), and the walk on one forecast.
let panelSolarBasisCache: PanelSolarBasis | null = null;
let panelSolarCache: { forecastTs: number; basisBuiltAt: number; slots: string; value: PanelSolarDisplay | null } | null = null;
/** v1.220.0 — a device arrival (resetWorkerReportCaches) leaves the basis standing and only asks for a new one: it is built on
 *  rows from before its own day, which an arrival does not change, and dropping it took the runway to no solar and back
 *  each time a Core returned. */
let panelSolarBasisDue = false;
/** v1.220.0 — the newest basis whose readings the alarm basis accepted (alarmDayForecast): it stands in while a later one is
 *  refused for want of evidence alone, under the same age bound. */
let panelSolarAccepted: PanelSolarBasis | null = null;
/** v1.220.0 — the wait for this worker's first basis: from the first ask until that build has settled, whatever it found, at
 *  most PANEL_BASIS_WAIT_MAX_MS. */
let panelBasisWait: { since: number; done: boolean } | null = null;
/** v1.220.0 — when a background build last threw (it is not tried again for PANEL_SOLAR_RETRY_MS). */
let panelSolarFailedAt = -Infinity;
const PANEL_SOLAR_RETRY_MS = 2 * 60_000;
/** v1.218.0 — the one background build in flight and the basis generation it runs (and may write) in (as chargeCurve's). */
let panelSolarRefresh: { gen: number; done: Promise<void> } | null = null;
let lastPanelSolarErrorLogMs = 0;

/** Test-only seam: the background build in flight, if any (await it to see its write). */
export function panelSolarRefreshForTesting(): Promise<void> | null { return panelSolarRefresh?.done ?? null; }

/** The house panel's connected slots ('<panelSn>#<n>', never printed), as the planning layer keys them. */
function connectedSlotKeys(shp2: DeviceSnapshot & { projection: Shp2Projection }): string {
  return (shp2.projection.sources ?? []).filter((s) => s.isConnected && !!s.sn && Number.isInteger(s.slot))
    .map((s) => s.slot).sort((a, b) => a - b).map((s) => `${shp2.sn}#${s}`).join(',');
}

/**
 * v1.218.0 — is the panel display basis wanted for this forecast on this map? No Core PV in the window
 * (pvForecastUnavailable) and none counted by the alarm series (solarModelSns empty), a forecast this worker built,
 * a house panel, and no other panel listing a connected source. PURE but for the WeakMap read.
 */
export function panelSolarWanted(devices: Record<string, DeviceSnapshot>, fc: DayForecast): boolean {
  if (fc.pvForecastUnavailable !== true) return false;
  if (!Array.isArray(fc.solarModelSns) || fc.solarModelSns.length > 0) return false;
  if (!forecastBuildInputs.has(fc)) return false;
  const house = findShp2(devices);
  if (!house) return false;
  // Two panels: the basis reads the house panel's slots alone, so another panel listing a connected source turns it off.
  return !allShp2Projections(devices).some((p) => p.sn !== house.sn
    && (p.projection.sources ?? []).some((s) => s.isConnected && !!s.sn));
}

function allShp2Projections(devices: Record<string, DeviceSnapshot>): Array<DeviceSnapshot & { projection: Shp2Projection }> {
  return Object.values(devices).filter((d) => d.projection?.kind === 'shp2') as Array<DeviceSnapshot & { projection: Shp2Projection }>;
}

/**
 * v1.218.0 — the panel display basis for the forecast cards (the 'forecastCards' report), or null. Synchronous: the
 * slot readings basis is never built here, only asked for in the background (`afterAlarmReports` resolves once the
 * alarm-path reports in flight have settled), and the last one is served. Never throws.
 */
export function panelSolarForCards(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  fc: DayForecast,
  opts: { log?: (m: string) => void; afterAlarmReports?: () => Promise<void> } = {},
): PanelSolarDisplay | null {
  try {
    if (!panelSolarWanted(devices, fc)) return null;
    const now = Date.now();
    const house = findShp2(devices)!;
    const fresh = shp2ReadbackFresh(house, now);
    const keysNow = connectedSlotKeys(house);
    const b = panelSolarBasisCache;
    if (fresh && panelBasisDue(b, keysNow, now)) refreshPanelSolarBasis(devices, recorder, opts);
    if (b == null || b.inputs == null) return null;
    // A fresh listing of other slots: the last basis describes slots the panel no longer lists as they were.
    if (fresh && b.keys !== keysNow) return null;
    return panelSolarWalkFor(fc, b);
  } catch (e: any) {
    logPanelSolarError(opts.log, `analytics: the panel solar display was not built for this forecast (${e?.name ?? 'Error'})`);
    return null;
  }
}

/** Is a new basis asked for (on a fresh panel reading only)? None yet, one for another day or other slots, past its age, or
 *  v1.220.0 one that a device arrival marked. */
function panelBasisDue(b: PanelSolarBasis | null, keysNow: string, now: number): boolean {
  return b == null || panelSolarBasisDue || b.asOfDay !== siteYmd(now) || b.keys !== keysNow || now - b.builtAt >= PANEL_SOLAR_BASIS_TTL_MS;
}

function logPanelSolarError(log: ((m: string) => void) | undefined, line: string): void {
  const now = Date.now();
  if (now - lastPanelSolarErrorLogMs < FORECAST_INCOMPLETE_LOG_THROTTLE_MS) return;
  lastPanelSolarErrorLogMs = now;
  log?.(line);
}

/** The walk of `fc` on basis `b`, memoised per (forecast, basis, slots). v1.220.0 — `slots`: the slots counted (default every
 *  slot of the basis). */
function panelSolarWalkFor(fc: DayForecast, b: PanelSolarBasis, slots: readonly number[] | null = null): PanelSolarDisplay | null {
  const hit = panelSolarCache;
  const inputs = b.inputs && slots ? panelBasisForSlots(b.inputs, slots) : b.inputs;
  const which = (inputs?.slots ?? []).join(',');
  if (hit && hit.forecastTs === fc.generatedAt && hit.basisBuiltAt === b.builtAt && hit.slots === which) return hit.value;
  const built = forecastBuildInputs.get(fc);
  const value = built && inputs ? panelSolarWalk(fc, built, inputs, b) : null;
  if (cacheWritable()) panelSolarCache = { forecastTs: fc.generatedAt, basisBuiltAt: b.builtAt, slots: which, value };
  return value;
}

/** Test-only seam: the walk of a forecast this worker built on `inputs`, with `patch` over its build inputs. */
export function panelSolarWalkForTesting(
  fc: DayForecast, inputs: PanelBasisInputs, basis: { asOfDay: string; builtAt: number }, patch: Partial<ForecastBuildInputs> = {},
): PanelSolarDisplay | null {
  const built = forecastBuildInputs.get(fc);
  return built ? panelSolarWalk(fc, { ...built, ...patch }, inputs, basis) : null;
}

/**
 * v1.218.0 — start the background build of the slot readings basis unless one is already running on this basis
 * generation. It waits for the alarm-path reports in flight, reads the closed slot-days a turn at a time, then judges
 * the panel's freshness again and builds from the same device map with no await between them. That map is the one the
 * report was asked with (the worker takes each later snapshot as a new object), so the second judgement refuses a
 * reading that grew too old during the wait, not a replay or an offline flip that began in it.
 */
function refreshPanelSolarBasis(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  opts: { log?: (m: string) => void; afterAlarmReports?: () => Promise<void> },
): void {
  if (!cacheWritable()) return;
  const gen = basisGeneration();
  if (panelSolarRefresh && panelSolarRefresh.gen === gen) return; // one build at a time
  // v1.220.0 — the alarm path asks on every one of its reads: a build that failed is not started again at once.
  if (Date.now() - panelSolarFailedAt < PANEL_SOLAR_RETRY_MS) return;
  const slot = { gen, done: Promise.resolve() };
  slot.done = runInBasisGeneration(gen, async () => {
    if (opts.afterAlarmReports) await opts.afterAlarmReports();
    const asOfDay = siteYmd(Date.now());
    await prewarmPanelBasisMemos(devices, recorder, asOfDay, () => new Promise<void>((r) => setImmediate(r)));
    if (!cacheWritable()) return;
    const house = findShp2(devices);
    const now = Date.now();
    if (!house || !shp2ReadbackFresh(house, now)) return;
    const inputs = panelBasisInputs(devices, recorder, siteYmd(now), { keepConstants: false });
    if (cacheWritable()) {
      panelSolarBasisCache = { asOfDay: siteYmd(now), keys: connectedSlotKeys(house), builtAt: now, inputs };
      panelSolarBasisDue = false;
    }
  }).then(
    () => undefined,
    (e: any) => {
      // Only of this generation: a superseded build that fails late must not hold back the build of the new one.
      if (gen === basisGeneration()) panelSolarFailedAt = Date.now();
      logPanelSolarError(opts.log, `analytics: the panel solar display basis was not rebuilt (${e?.name ?? 'Error'})`);
    },
  ).finally(() => {
    if (panelSolarRefresh === slot) panelSolarRefresh = null;
    // v1.220.0 — settled, whatever it found (a basis, none, an error, a panel no longer fresh). A build that a basis reset
    // superseded wrote nothing, and the next ask starts another: the wait goes on, under its bound.
    if (panelBasisWait && gen === basisGeneration()) panelBasisWait.done = true;
  });
  panelSolarRefresh = slot;
}

/**
 * v1.218.0 — the forecast's own hours walked on the slot readings basis: the same steps as the planning layer's
 * non-identity walk (getPlanningForecast, left untouched), as of `basis.asOfDay`. Null with no daylight hour that
 * resolved to the panel's reading (v1.220.0 — unless `needPanelHours` is false: slotSetSolarWh compares sets of read Cores' slots too), or
 * no (GHI, PV) pair fitted. No log: a slot key carries the panel's serial.
 */
function panelSolarWalk(fc: DayForecast, built: ForecastBuildInputs, inputs: PanelBasisInputs, basis: { asOfDay: string; builtAt: number }, needPanelHours = true): PanelSolarDisplay | null {
  let panelHours = 0;
  for (const n of inputs.fieldDaylightHoursBySlot.values()) panelHours += n;
  if (needPanelHours && (inputs.fieldDaylightDays.length === 0 || panelHours <= 0)) return null;
  const startE = siteDayStartMs(basis.asOfDay);
  const ghiByEpoch = built.ghiByEpoch;
  const maps = [...inputs.slotMaps.values()];
  const fit = fullCoverageFleetPv(maps);
  const model = buildSolarResponse(fit.map, ghiByEpoch);
  if (!(model.pairCount > 0)) return null;
  const curve = new Array<number>(24).fill(0);
  for (const m of maps) hourOfDayMean(m).forEach((w, h) => { curve[h] += w; });
  const biasFrom = siteShiftDaysMs(startE, -7);
  const pvBySlot = new Map<string, Array<{ ts: number; value: number }>>();
  for (const [k, m] of inputs.slotMaps) pvBySlot.set(k, slotMapPoints(m, biasFrom, startE));
  const bias = computePvBiasCorrection(model, ghiByEpoch, pvBySlot, startE, 7);
  const hours: PanelSolarHour[] = [];
  let socWh = built.socWhStart;
  const fullWh = built.fullWh;
  let minSoc: number | null = null;
  let minSocTs: number | null = null;
  let pvSum = 0;
  let ceiling = 0;
  fc.hours.forEach((fh, k) => {
    const clock = siteHour(fh.ts);
    const wx = built.wxByHour.get(Math.floor(fh.ts / 3_600_000)) ?? null;
    const ghi = wx ? wx.radiationWm2 : fh.ghiWm2;
    const cloud = wx ? wx.cloudCoverPct : fh.cloudCoverPct;
    const resp = model.hourly[clock];
    const { pv, modelled } = forecastHourPvW(resp, ghi, cloud, curve[clock], built.clearnessHist);
    const hourCeil = modelled ? resp.observedMaxPvW * 1.05 : null;
    const pvW = hourCeil != null ? Math.min(pv * bias, hourCeil) : pv * bias;
    if (hourCeil != null && hourCeil > ceiling) ceiling = hourCeil;
    pvSum += pvW;
    const load = built.loadWs[k] ?? fh.forecastLoadW;
    let socPct: number | null = null;
    if (fullWh != null && fullWh > 0 && socWh != null) {
      socWh = Math.max(0, Math.min(fullWh, socWh + chargeLegStep(pvW - runwayDrainW(load, built.overheadW), RUNWAY_CHARGE_EFFICIENCY)));
      socPct = (socWh / fullWh) * 100;
      if (minSoc == null || socPct < minSoc) { minSoc = socPct; minSocTs = fh.ts; }
    }
    hours.push({ ts: fh.ts, forecastPvW: Math.round(pvW), projectedSocPct: socPct == null ? null : Math.round(socPct * 10) / 10, modelled });
  });
  const coreHours = inputs.hourSources.core + inputs.hourSources['core-partial'];
  const slotsWithReadings = inputs.keys.filter((k) => (inputs.slotMaps.get(k)?.size ?? 0) > 0).length;
  return {
    forecastTs: fc.generatedAt,
    basisBuiltAt: basis.builtAt,
    asOfDay: basis.asOfDay,
    basisDaysOld: Math.max(0, Math.round((siteDayStartMs(siteYmd(fc.generatedAt)) - startE) / 86_400_000)),
    pvWhNext24: Math.round(pvSum),
    typicalPvWhPerDay: Math.round(curve.reduce((a, b) => a + b, 0)),
    typicalPvCurveWhPerHour: curve.map((w) => Math.round(w)),
    pvBiasFactor: bias,
    ...(ceiling > 0 ? { pvCeilingW: Math.round(ceiling) } : {}),
    hours,
    minProjectedSoc: minSoc == null ? null : Math.round(minSoc * 10) / 10,
    minProjectedSocTs: minSoc == null ? null : minSocTs,
    pairCount: model.pairCount,
    panelDays: inputs.fieldDaylightDays.length,
    panelHours,
    coreHours,
    slotsConnected: inputs.slots.length,
    slotsWithReadings,
    fit: { usedFullCoverageOnly: fit.usedFullCoverageOnly, fullHours: fit.fullHours, unionHours: fit.unionHours },
  };
}

/* ===================================================================
 * v1.220.0 — THE ALARM BASIS: the off-grid runway, the projected low, the alerts read off them and Home Assistant's
 * forecast sensors count the solar the panel measures, for a Core the add-on cannot read.
 *
 * Until v1.220.0 the alarm-facing series counted only the panel-wired Cores read since the add-on started. With every Core
 * dark on the vendor cloud it counted no sun at all, day after day, while the panel measured each slot's solar and the
 * night plan's checks (panelPvBasis.ts) accepted those readings. alarmDayForecast returns the day forecast with that
 * series replaced by the panel basis (the display basis above, on the slots it may count) when, and only when, the
 * checks accept it; otherwise the day forecast's own series, exactly as before, with the reason.
 *
 * ALARM SAFETY. More solar means a longer runway, so each rule below errs to less:
 *  - NEED: only for a slot whose Core is not read (missing), or one read again whose daylight hours in the window are still
 *    mostly the panel's (thin). With every Core read and recording, nothing here applies and the series is the Cores' own.
 *  - ACCEPTED: each such slot stands on a check that passed (panelSlotsAccepted); 'not needed' is not a pass. A refusal drops the
 *    panel at once, except one for want of evidence alone (too few whole days, or the panel's daily total not in yet), under which
 *    the last accepted basis stands in while it is at most ALARM_BASIS_MAX_AGE_DAYS old.
 *  - IN THE POOL: the panel goes on listing a Core that has left its backup pool as connected (poolOut.ts: 44.5 h on
 *    2026-11-14), and the check cannot see it (its battery takes its own solar). So while the pool is short of what the
 *    connected slots hold, as many are left out as it is short of, and of the slots that could be the ones out of it, those
 *    whose absence leaves the least solar (slotsInPool). This limits the panel basis alone: the Cores' own series, which every refusal goes back to ('pool-short' and
 *    'pool-unknown' included), is the series of before v1.220.0 and has no pool rule.
 *  - A slot the panel no longer lists connected, or lists with another Core, is not counted.
 *  - PENDING: the basis lives in this worker's memory and takes a while to build after a start. Until the first build has
 *    settled (at most PANEL_BASIS_WAIT_MAX_MS) the figures count no panel solar and say so (why 'pending', homeBasisPending):
 *    publishers withhold them, the alert monitor keeps what it had, and the runway alarm acts on them only at 'high' or above.
 * It is the point forecast, with no further deduction: the check passes a panel that reads up to about 2 kWh a day high on a
 * winter week and up to 5 % high on a brighter one (panelPvBasis.ts windowBalance), an hour or so of runway on this plant.
 *
 * The DayForecast it is given is never changed (the night plan's reports hold the same object): the result is a new object with
 * new hours. No planning reader, and so no device write, reads it.
 * =================================================================== */

/** v1.220.0 — why the panel's readings are not counted for a Core the alarm series misses. */
export type AlarmSolarWhy =
  | 'pending'           // this worker's first basis is being built
  | 'no-fresh-reading'  // no basis yet, and the panel's reading is not fresh, so none can be built
  | 'not-built'         // no basis: the build found none, or failed
  | 'old'               // the newest basis is more than ALARM_BASIS_MAX_AGE_DAYS old
  | 'other-panel'       // another panel lists a connected source: the basis reads the house panel alone
  | 'few-days'          // the checks have too few whole days (or the newest is too old) to judge
  | 'slots-changed'     // a Core changed slot, or the slots changed: whole days count again from then
  | 'refused'           // the checks refuse the readings, or cannot be made (no capacity, no fitted constants)
  | 'not-judged'        // the slot's Core covered yesterday itself, so its panel readings have not been judged
  | 'pool-short'        // the panel's pool capacity leaves no room for the slot
  | 'pool-unknown'      // neither the panel's reading nor the forecast's build gives the pool's capacity
  | 'no-readings';      // no daylight hour of the panel's, or no hour paired with sunlight data

/** v1.220.0 — whose solar the alarm-facing series counts (DayForecast.alarmSolar, RunwayProjection.alarmSolar). Counts and
 *  days only: no serial, no slot key. */
export interface AlarmSolar {
  /** 'panel': the panel basis. 'cores': the panel-wired Cores the add-on has read since it started, alone. */
  basis: 'cores' | 'panel';
  /** Null on 'panel', and on 'cores' when no slot needs the panel. */
  why: AlarmSolarWhy | null;
  /** The check's own reason code behind 'few-days', 'slots-changed' and 'refused' (panelPvBasis.ts UcReason); else null. */
  code: UcReason['code'] | null;
  /** 'few-days': the whole days counted and needed. */
  days: { n: number; need: number } | null;
  /** v1.220.0 — `why` in words, the one wording of the alert and the cards: the clause after "The panel's own solar readings are
   *  not counted:". Null with `why`. */
  whyText: string | null;
  /** The panel's connected slots; how many of them a Core read since the start serves; how many the panel basis counts. */
  slotsConnected: number;
  slotsRead: number;
  slotsCounted: number;
  /** The slot numbers counted ([] on 'cores'). */
  slots: number[];
  /** On 'panel' with fewer slots counted than connected: why, as a clause (leftOutText); else null. */
  leftOutText: string | null;
  /** The day forecast's own pvForecastUnavailable and homeBasisPending (the overlay clears the one on a panel basis and sets
   *  the other while `why` is 'pending'). */
  coresPvUnavailable: boolean;
  coresPending: boolean;
  /** The panel basis counted (null otherwise): the site day it is as of and how many site days before the forecast's own that is,
   *  when it was built, the window's counts, and whether its response is fitted in part on hours that miss a slot. */
  asOfDay: string | null;
  basisDaysOld: number | null;
  partialFit: boolean | null;
  basisBuiltAt: number | null;
  panelDays: number | null;
  coreHours: number | null;
}

/** v1.220.0 — the oldest site day a basis may be as of and still be counted, in days before today (the check's own allowance
 *  for its newest day, UC_NEWEST_MAX_AGE_DAYS). */
export const ALARM_BASIS_MAX_AGE_DAYS = 2;
/** v1.220.0 — how long the figures may stay 'pending'. Under the alert monitor's five minutes to a stuck-feed warning and its ten
 *  to pruning the onsets of a feed that has not delivered since boot. Over its 90 s bound on the alert counts
 *  (ALERT_COUNTS_READY_MAX_MS), which waits this out instead while a feed is refused as pending. */
export const PANEL_BASIS_WAIT_MAX_MS = 4 * 60_000;
/** v1.220.0 — what the reads that carry no pending mark of their own reject with (the 'forecastAlerts' report, the alert monitor's
 *  forecast feed). */
export const PANEL_BASIS_PENDING_MESSAGE = 'the panel solar basis is not built yet';

/** v1.220.0 — are these figures only standing in until this worker's first panel basis is built? */
export function alarmSolarPending(x: { alarmSolar?: AlarmSolar } | null | undefined): boolean {
  return x?.alarmSolar?.why === 'pending';
}

/** v1.220.0 — one name for the series a forecast's alarm fields count, for the caches built on it. */
function alarmBasisId(fc: DayForecast | null | undefined): string {
  const a = fc?.alarmSolar;
  return a?.basis === 'panel' ? `panel ${a.asOfDay} ${a.basisBuiltAt} ${(a.slots ?? []).join(',')}` : 'cores';
}

type PanelSource = Shp2Projection['sources'][number];

/** The site days from `day` to `today`. */
const siteDaysBetween = (day: string, today: string): number => Math.round((siteDayStartMs(today) - siteDayStartMs(day)) / 86_400_000);

// Too few whole days is a want of evidence whatever left the days out, the energy bridge's distrust of a slot's field included:
// the bridge withdraws it only on a field reading BELOW the plant's own energy (energyBridge.ts), never above, so the last
// accepted basis standing in for it overstates nothing.
const whyOfReason = (r: UcReason | null): AlarmSolarWhy =>
  r == null ? 'not-judged'
    : r.code === 'too-few-field-days' || r.code === 'stale' ? 'few-days'
      : r.code === 'restart' ? 'slots-changed'
        : 'refused';

const POOL_SHORT_TEXT = "the panel's battery pool is too small for every connected Core's battery, so one may be out of it";

/** v1.220.0 — AlarmSolar.whyText. States what is, never when it ends. PURE. */
export function alarmSolarWhyText(why: AlarmSolarWhy, reason: UcReason | null): string {
  switch (why) {
    case 'pending': return 'the add-on has not finished checking them since it started';
    case 'no-fresh-reading': return 'the panel has no fresh reading to check them on';
    case 'not-built': return 'the add-on has not worked them out from its records';
    case 'old': return `the newest check of them is more than ${ALARM_BASIS_MAX_AGE_DAYS} days old`;
    case 'other-panel': return "Cores are connected to a second panel, and only the main panel's readings are checked";
    case 'few-days': return reason?.code === 'too-few-field-days'
      ? `they cover ${reason.n} of the ${reason.need} whole days the check needs`
      : 'the newest whole day of them is too old for the check';
    case 'slots-changed': return "the panel's slots, or the Cores on them, changed, and the check counts whole days from then on";
    case 'not-judged': return "a Core reported its own solar until recently, so no check covers the panel's readings of its slot";
    case 'pool-short': return POOL_SHORT_TEXT;
    case 'pool-unknown': return "the panel gives no capacity for its battery pool, so a Core out of the pool cannot be left out";
    case 'no-readings': return 'none of them falls in daylight hours with sunlight data';
    case 'refused': switch (reason?.code) {
      case 'balance': return "they read more solar than the plant's own energy flows account for";
      case 'overlap-hold': return "on a recent day they read above a Core's own figure";
      case 'night-reading': return 'on a recent night they read solar in the dark';
      case 'vendor-mismatch': return "on a recent day they do not add up to the panel's own daily total";
      default: return 'the check cannot be made on the records so far';
    }
  }
}

type AlarmPick =
  | { basis: PanelSolarBasis; walk: PanelSolarDisplay; slots: number[]; leftOutText: string | null }
  | { basis: null; why: AlarmSolarWhy | null; reason?: UcReason | null };

/** The slots of basis `b` that the panel lists connected now with the Core the basis has there, and their capacity. */
function standingSlots(b: PanelBasisInputs, connected: readonly PanelSource[]): PanelSource[] {
  return connected.filter((s) => b.slots.includes(s.slot) && b.coreOfSlot.get(s.slot) === s.sn);
}

/** Of `slots`, those whose daylight hours in the window came more from the panel than from the slot's Core. */
function thinSlots(b: PanelBasisInputs, slots: readonly number[]): number[] {
  return slots.filter((s) => (b.fieldDaylightHoursBySlot.get(s) ?? 0) > (b.coreDaylightHoursBySlot.get(s) ?? 0));
}

/** v1.220.0 — the solar of a set of slots over the forecast's hours (Wh), per forecast and basis. */
const slotSetSolar = new WeakMap<DayForecast, WeakMap<PanelBasisInputs, Map<string, number>>>();

/** The solar basis `c` gives `slots` over the forecast's hours: the figure that is counted if they are (panelSolarWalkFor). The
 *  slots are walked together because their own figures do not add up to it: the fit and the 7-day correction use the hours and
 *  the days on which every slot of the set has a reading. 0 for no slot, or with no pair fitted. */
function slotSetSolarWh(fc: DayForecast, c: PanelSolarBasis, inputs: PanelBasisInputs, slots: readonly number[]): number {
  const built = forecastBuildInputs.get(fc);
  if (!built || slots.length === 0) return 0;
  let byBasis = slotSetSolar.get(fc);
  if (!byBasis) slotSetSolar.set(fc, (byBasis = new WeakMap()));
  let bySet = byBasis.get(inputs);
  if (!bySet) byBasis.set(inputs, (bySet = new Map()));
  const key = slots.join(',');
  let wh = bySet.get(key);
  if (wh == null) bySet.set(key, (wh = panelSolarWalk(fc, built, panelBasisForSlots(inputs, slots), c, false)?.pvWhNext24 ?? 0));
  return wh;
}

/** Of the `standing` slots, those the panel's pool capacity leaves room for. The pool is short of what every CONNECTED slot holds
 *  (a slot that is not the basis's still takes its place in the pool). Which Cores are out of it is not known, so each set of
 *  standing slots that could be (their capacity covers the shortfall, and would not without any one of them) is tried, and the one
 *  whose absence leaves the least solar is left out: what is counted is the least of what the pool could hold. A slot whose
 *  capacity reads 0 is out of the pool as the panel reports it (no part of either sum); one whose capacity is not reported is not
 *  counted, and takes the place of a full Core (or of the largest slot reported, if that is more). */
function slotsInPool(standing: readonly PanelSource[], connected: readonly PanelSource[], poolWh: number, solarWh: (slots: readonly number[]) => number): number[] {
  const kept = standing.filter((s) => (s.fullCap ?? 0) > 0).sort((x, y) => x.slot - y.slot);
  const most = connected.reduce((m, s) => Math.max(m, s.fullCap ?? 0), DPU_MAX_PACKS * DPU_PACK_NAMEPLATE_WH);
  const short = connected.reduce((n, s) => n + (s.fullCap == null ? most : Math.max(0, s.fullCap)), 0) - poolWh - POOL_OUT_CAP_TOLERANCE_WH;
  if (short <= 0) return kept.map((s) => s.slot);
  let left: number[] = []; // all of them together do not cover it: none is known to be in the pool
  let least = Infinity;
  for (let set = 1; set < 2 ** kept.length; set++) {
    const out = kept.filter((_, i) => Math.floor(set / 2 ** i) % 2 === 1);
    const cap = out.reduce((n, s) => n + (s.fullCap as number), 0);
    if (cap < short || out.some((s) => cap - (s.fullCap as number) >= short)) continue;
    const rest = kept.filter((s) => !out.includes(s)).map((s) => s.slot);
    const wh = solarWh(rest);
    if (wh <= least) { left = rest; least = wh; }
  }
  return left;
}

/** v1.220.0 — the share of the window's daylight hours a read Core's own PV must pair with for its slot to be taken as not thin
 *  without a basis (its slot's daylight hours then come mostly from the Core). Above the basis's own line, a half; one the basis would
 *  not find thin costs a build, and the figures wait for it. An hour with any reading of the Core counts here, and the basis asks for
 *  nearly the whole hour, so a Core whose records cover its hours in part can be passed over: its own series then stands, as before
 *  v1.220.0. */
export const THIN_HISTORY_SHARE = 0.75;

/** v1.220.0 — may a read Core's slot be thin? Read off the forecast's own build: each Core's daylight hours paired with sunlight
 *  data against the window's. No sunlight data: no. */
function coresLookThin(fc: DayForecast, connected: readonly PanelSource[]): boolean {
  const hours = forecastBuildInputs.get(fc)?.windowDaylightHours ?? 0;
  if (hours <= 0) return false;
  return connected.some((s) => {
    const m = fc.deviceModels.find((d) => d.sn === s.sn)?.model;
    return (m?.hourly.reduce((n, h) => n + h.samples, 0) ?? 0) < THIN_HISTORY_SHARE * hours;
  });
}

/** Which series the alarm fields count on this map: a panel basis with its slots and walk, or none with the reason. */
function pickAlarmBasis(
  devices: Record<string, DeviceSnapshot>, recorder: Recorder, fc: DayForecast, house: DeviceSnapshot & { projection: Shp2Projection },
  connected: readonly PanelSource[], opts: { log?: (m: string) => void; afterAlarmReports?: () => Promise<void> },
): AlarmPick {
  const read = new Set(fc.solarModelSns ?? []);
  const missing = connected.filter((s) => !read.has(s.sn as string)).map((s) => s.slot);
  if (allShp2Projections(devices).some((p) => p.sn !== house.sn && (p.projection.sources ?? []).some((s) => s.isConnected && !!s.sn))) {
    return { basis: null, why: missing.length > 0 ? 'other-panel' : null };
  }
  // Every Core read, each with most of the window's daylight of its own: a plant whose own series stands alone, as before.
  if (missing.length === 0 && !coresLookThin(fc, connected)) return { basis: null, why: null };
  const now = Date.now();
  const today = siteYmd(now);
  const keysNow = connectedSlotKeys(house);
  const fresh = shp2ReadbackFresh(house, now);
  const b = panelSolarBasisCache;
  // With every Core read, one basis a site day tells whether a slot is thin; after that only a thin slot keeps it rebuilt.
  const idle = missing.length === 0 && b != null && b.asOfDay === today && b.keys === keysNow
    && (b.inputs == null || thinSlots(b.inputs, b.inputs.slots).length === 0);
  if (fresh && !idle && panelBasisDue(b, keysNow, now)) refreshPanelSolarBasis(devices, recorder, opts);
  if (b == null) {
    // The wait starts at the first ask that could be answered, whoever started the build, so it is always under its bound.
    if (panelBasisWait == null && fresh && cacheWritable()) panelBasisWait = { since: now, done: false };
    const w = panelBasisWait;
    if (w == null) return { basis: null, why: fresh ? 'pending' : 'no-fresh-reading' };
    if (!w.done && now - w.since < PANEL_BASIS_WAIT_MAX_MS) return { basis: null, why: 'pending' };
    return { basis: null, why: fresh ? 'not-built' : 'no-fresh-reading' };
  }
  const judge = (c: PanelSolarBasis): AlarmPick => {
    if (c.inputs == null) return { basis: null, why: missing.length > 0 ? 'not-built' : null };
    const standing = standingSlots(c.inputs, connected);
    const thin = thinSlots(c.inputs, standing.map((s) => s.slot)).filter((s) => !missing.includes(s));
    if (missing.length === 0 && thin.length === 0) return { basis: null, why: null };
    if (siteDaysBetween(c.asOfDay, today) > ALARM_BASIS_MAX_AGE_DAYS) return { basis: null, why: 'old' };
    const need = { missing: missing.filter((s) => standing.some((x) => x.slot === s)), thin };
    if (need.missing.length === 0 && need.thin.length === 0) return { basis: null, why: 'slots-changed' };
    const ok = panelSlotsAccepted(c.inputs.table, c.inputs.verdict, need);
    if (!ok.ok) return { basis: null, why: whyOfReason(ok.reason), reason: ok.reason };
    const pool = house.projection.backupFullCapWh ?? forecastBuildInputs.get(fc)?.poolNameplateWh ?? null;
    if (pool == null) return { basis: null, why: 'pool-unknown' };
    const inputs = c.inputs;
    const slots = slotsInPool(standing, connected, pool, (set) => slotSetSolarWh(fc, c, inputs, set));
    if (![...need.missing, ...need.thin].some((s) => slots.includes(s))) return { basis: null, why: 'pool-short' };
    const walk = panelSolarWalkFor(fc, c, slots);
    // A connected slot the figures leave out: it did not fit the pool, or it (or its Core) is not the one the basis was built on.
    const leftOutText = slots.length < standing.length ? POOL_SHORT_TEXT
      : standing.length < connected.length ? 'a slot, or the Core on it, changed since the readings were last checked' : null;
    return walk ? { basis: c, walk, slots, leftOutText } : { basis: null, why: 'no-readings' };
  };
  const first = judge(b);
  if (first.basis) {
    if (cacheWritable()) panelSolarAccepted = b;
    return first;
  }
  // A verdict on the readings (refused, or the count restarted) ends the last accepted basis: only a new pass brings the panel
  // back. A softer reason later (too few days, the newest too old) may hide that refusal, as the check tests those first.
  if ((first.why === 'refused' || first.reason?.code === 'restart') && cacheWritable()) panelSolarAccepted = null;
  // Refused for want of evidence alone: the newest basis whose readings were accepted, judged again on this map.
  if (first.why === 'few-days' && panelSolarAccepted != null && panelSolarAccepted !== b) {
    const last = judge(panelSolarAccepted);
    if (last.basis) return last;
  }
  return first;
}

/**
 * v1.220.0 — the day forecast as the runway alarm, the alerts and the published sensors read it, and the panel walk it counts
 * (null: none). Synchronous: the basis is never built here, only asked for in the background (`afterAlarmReports`, as
 * panelSolarForCards). Never throws: an error counts no panel solar.
 */
export function alarmForecastParts(
  devices: Record<string, DeviceSnapshot>, recorder: Recorder, fc: DayForecast,
  opts: { log?: (m: string) => void; afterAlarmReports?: () => Promise<void> } = {},
): { forecast: DayForecast; panel: PanelSolarDisplay | null } {
  const house = findShp2(devices) as (DeviceSnapshot & { projection: Shp2Projection }) | undefined;
  const connected = (house?.projection.sources ?? []).filter((s) => s.isConnected && !!s.sn && Number.isInteger(s.slot));
  // No panel, no slot, or a forecast this worker did not build: nothing the panel's readings could stand in for.
  if (!house || connected.length === 0 || !Array.isArray(fc.solarModelSns) || !forecastBuildInputs.has(fc)) return { forecast: fc, panel: null };
  let pick: AlarmPick;
  try {
    pick = pickAlarmBasis(devices, recorder, fc, house, connected, opts);
  } catch (e: any) {
    logPanelSolarError(opts.log, `analytics: the panel solar was not counted in the alarm forecast (${e?.name ?? 'Error'})`);
    pick = { basis: null, why: 'not-built' };
  }
  const read = new Set(fc.solarModelSns);
  const common = {
    slotsConnected: connected.length, slotsRead: connected.filter((s) => read.has(s.sn as string)).length,
    coresPvUnavailable: fc.pvForecastUnavailable === true, coresPending: fc.homeBasisPending === true,
  };
  if (pick.basis == null) {
    const reason = pick.reason ?? null;
    const alarmSolar: AlarmSolar = {
      basis: 'cores', why: pick.why, code: reason?.code ?? null,
      days: reason?.code === 'too-few-field-days' ? { n: reason.n, need: reason.need } : null,
      whyText: pick.why == null ? null : alarmSolarWhyText(pick.why, reason),
      ...common, slotsCounted: 0, slots: [], leftOutText: null, asOfDay: null, basisDaysOld: null, basisBuiltAt: null, panelDays: null, coreHours: null, partialFit: null,
    };
    // Pending: the publishers' own mark (publishReadiness.ts) and the runway's (computeRunway neither caches it nor lets it
    // touch the to-empty hysteresis).
    return { forecast: { ...fc, alarmSolar, ...(pick.why === 'pending' ? { homeBasisPending: true, structurallyIncomplete: true } : {}) }, panel: null };
  }
  const p = pick.walk;
  const forecast: DayForecast = {
    ...fc,
    hours: fc.hours.map((h, i) => ({ ...h, forecastPvW: p.hours[i].forecastPvW, projectedSocPct: p.hours[i].projectedSocPct, modelled: p.hours[i].modelled })),
    forecastPvWhNext24: p.pvWhNext24,
    typicalPvWhPerDay: p.typicalPvWhPerDay,
    typicalPvCurveWhPerHour: p.typicalPvCurveWhPerHour,
    pvBiasFactor: p.pvBiasFactor,
    pvCeilingW: p.pvCeilingW,
    minProjectedSoc: p.minProjectedSoc,
    minProjectedSocTs: p.minProjectedSocTs,
    // One series: what is shown and published is what the alarm counts, so no restored figure stands beside it.
    forecastPvWhNext24Display: p.pvWhNext24,
    typicalPvWhPerDayDisplay: p.typicalPvWhPerDay,
    typicalPvCurveWhPerHourDisplay: p.typicalPvCurveWhPerHour,
    hoursDisplay: p.hours.map((h) => ({ ...h })),
    minProjectedSocDisplay: p.minProjectedSoc,
    minProjectedSocTsDisplay: p.minProjectedSocTs,
    restoredCoreCount: 0,
    pvForecastUnavailable: false,
    alarmSolar: {
      basis: 'panel', why: null, code: null, days: null, whyText: null, ...common, slotsCounted: pick.slots.length, slots: pick.slots, leftOutText: pick.leftOutText,
      asOfDay: p.asOfDay, basisDaysOld: p.basisDaysOld, basisBuiltAt: p.basisBuiltAt, panelDays: p.panelDays, coreHours: p.coreHours,
      partialFit: p.fit.fullHours < p.fit.unionHours && !p.fit.usedFullCoverageOnly,
    },
  };
  return { forecast, panel: p };
}

/** v1.220.0 — alarmForecastParts' forecast alone (the 'alarmForecast' report). */
export function alarmDayForecast(...a: Parameters<typeof alarmForecastParts>): DayForecast {
  return alarmForecastParts(...a).forecast;
}

/** v1.220.0 — whose solar a panel basis counts, in words (the dip alert). PURE. */
export function alarmSolarSourceText(a: Pick<AlarmSolar, 'coreHours' | 'slotsCounted' | 'slotsConnected' | 'leftOutText' | 'asOfDay' | 'basisDaysOld'>): string {
  const own = (a.coreHours ?? 0) > 0 ? " and the Cores' own records" : '';
  const some = a.slotsCounted < a.slotsConnected ? ` on ${a.slotsCounted} of its ${a.slotsConnected} connected slots${a.leftOutText ? ` (${a.leftOutText})` : ''}` : '';
  const day = (a.basisDaysOld ?? 0) > 0 ? `, as of ${a.asOfDay}` : '';
  return `the panel's own solar readings${own}${some}${day}`;
}

/** Forecast-driven alerts derived from a DayForecast. */
export function forecastDayAlerts(df: DayForecast, grid?: { backstopping: boolean; reason?: string; importLive?: boolean }): Alert[] {
  const out: Alert[] = [];
  // v0.8.0 — counterfactual driver analysis. Decompose the forecast PV
  // shortfall into "how much is cloud cover" vs "how much is everything
  // else (shading, soiling, model error)". Helps the user understand WHY,
  // not just THAT, the forecast is low.
  // v1.218.0 — averaged over the hours the weather forecast covers, null when it covers none: an hour with no weather
  // row counted as 0, and the alerts printed "0%" cloud cover.
  const clouds = df.hours.flatMap((h) => h.cloudCoverPct ?? []);
  const driverCloud = clouds.length ? mean(clouds) : null;
  const cloudFact = { label: 'Avg cloud cover', value: driverCloud == null ? 'not known' : `${Math.round(driverCloud)}%` };
  const driverModelled = df.hours.filter((h) => h.modelled).length;
  const driverTotal = df.hours.length;
  if (df.minProjectedSoc != null && df.minProjectedSocTs != null && df.minProjectedSoc < df.reserveSoc) {
    const when = new Date(df.minProjectedSocTs).toLocaleString([], { timeZone: siteTimeZone(), weekday: 'short', hour: 'numeric' });
    // v1.17.0 (engine-review F13) — discriminating power. The islanded-only dip
    // reads 0% every night on a home that rides the grid at the reserve floor
    // (82/82 valid HA samples over 7 days), so depth alone can't distinguish a
    // marginal night from a hopeless one. Hours-below-reserve is the magnitude
    // that still varies when the floor saturates.
    const hoursBelowReserve = df.hours.filter(
      (h) => h.projectedSocPct != null && h.projectedSocPct < df.reserveSoc,
    ).length;
    // v1.218.0 — with solar counted, the explanation says how much and from whom, and names no cause. By the average
    // cloud cover alone it put the dip down to the clouds or to the load, and it called the sum of each clock hour's
    // highest recorded output a clear-sky ceiling: with some of the Cores counted, or one just back with a few recorded
    // hours, the solar is small because Cores or hours are missing, whatever the sky.
    // With no Core in the alarm series (solarModelSns empty: no panel-wired Core read since the add-on started) it
    // counts no solar at all.
    const noCoreCounted = Array.isArray(df.solarModelSns) && df.solarModelSns.length === 0;
    // Nor with a Core counted and no solar production in the window the series reads (TYPICAL_HISTORY_MS): a Core just
    // back from an outage longer than it. Read off the series itself: pvForecastUnavailable is false there while
    // another Core's own records are in the window.
    const noSolarCounted = df.typicalPvWhPerDay === 0 && df.forecastPvWhNext24 === 0;
    const solarCounted = `${(df.forecastPvWhNext24 / 1000).toFixed(1)} kWh`;
    // v1.220.0 — on the panel basis (alarmDayForecast) the solar is what the panel measured; on the Cores' own, a Core the
    // series misses has its reason (AlarmSolar.whyText).
    const alarmSolar = df.alarmSolar;
    const skyNote = driverCloud == null ? '' : ` Forecast cloud cover averages ~${Math.round(driverCloud)}%.`;
    const notCounted = alarmSolar?.whyText ? ` The panel's own solar readings are not counted: ${alarmSolar.whyText}.` : '';
    const why = alarmSolar?.basis === 'panel'
      ? `The projection counts ~${solarCounted} of solar over the next 24 h, from ${alarmSolarSourceText(alarmSolar)}.${skyNote}`
      : `${noCoreCounted
      ? 'The projection counts no solar from Cores the add-on has not read since it started, and it has read no panel-wired Core: the dip follows from the projected load and the battery\'s starting point.'
      : noSolarCounted
        ? 'The projection counts no solar: the Cores it counts had no solar production on record in the 30 days before it was built. The dip follows from the projected load and the battery\'s starting point.'
        : `The projection counts ~${solarCounted} of solar over the next 24 h, from the panel-wired Cores the add-on has read since it started.${skyNote}`}${notCounted}`;
    // v0.59.0 — grid-aware. When the grid is actively backstopping the load, a
    // projected dip below reserve is informational ("if islanded"), not actionable —
    // the same downgrade the floor alarm (runwayAlarm.classifyRunway) already applies.
    // The numeric sensors stay continuous; only this NARRATIVE's severity/wording change.
    const onGrid = grid?.backstopping === true;
    out.push({
      id: 'forecast-soc-dip',
      severity: onGrid ? 'info' : 'warning',
      category: 'SHP2',
      source: 'learned',
      device: 'System',
      title: 'Projected battery dip below reserve',
      detail: onGrid
        ? `Forecast has the backup pool dipping to ~${df.minProjectedSoc}% around ${when} (below the ${df.reserveSoc}% reserve) IF islanded — ${grid?.importLive === true ? 'the grid is supplying the house now' : 'the grid is available as backup'} (${grid?.reason ?? 'grid present'}), so no action is needed. ${why}`
        : `Forecast has the backup pool reaching ~${df.minProjectedSoc}% around ${when} — below the ${df.reserveSoc}% reserve. ${why}`,
      facts: [
        { label: 'Projected low SoC', value: `${df.minProjectedSoc}%` },
        { label: 'Reserve floor', value: `${df.reserveSoc}%` },
        { label: 'Hours below reserve (islanded)', value: `${hoursBelowReserve} h` },
        { label: 'Expected at', value: when },
        { label: 'Solar counted (runway alarm basis)', value: solarCounted },
        cloudFact,
        { label: 'History depth', value: `${df.historyDays} days` },
      ],
    });
  }
  // v1.4.3 (audit #22) — forecastPvWhNext24 is the bias-corrected alarm-facing PV sum
  // (v0.93.0 pvBiasFactor, clamped [0.5, 1.2], applied for runway safety — see the
  // getDayForecast loop above); typicalPvWhPerDay is a RAW historical hour-of-day
  // average that is NEVER bias-corrected. Comparing them directly compared a
  // bias-corrected figure against a non-bias-corrected one: when the hindcast is
  // deflating the forecast (factor < 1 — the common case in the field per the v0.93.0
  // note, ≈0.62), that mechanical deflation alone could trip the "<60% of typical"
  // trigger and inflate shortfallPct even on an otherwise-typical day, and the
  // cloud-only driver text below then misattributed the gap to weather/equipment
  // ("check for soiling, shading, or under-performing MPPT strings") instead of the
  // model recalibration. Put both sides on the SAME basis for this comparison by
  // applying the identical factor to the typical baseline here — typicalPvWhPerDay
  // itself stays untouched for its other consumers (PV TUI/web tiles, the
  // backtest's diurnal baseline).
  const lowSolarBiasFactor = df.pvBiasFactor ?? 1;
  const typicalBiasAdjusted = df.typicalPvWhPerDay * lowSolarBiasFactor;
  if (df.hasWeather && typicalBiasAdjusted > 0 && df.forecastPvWhNext24 < 0.6 * typicalBiasAdjusted) {
    const shortfallPct = Math.round((1 - df.forecastPvWhNext24 / typicalBiasAdjusted) * 100);
    // Never null here: with no cloud value every hour is the typical-day curve, and the total is not below 60% of it.
    const cloud = driverCloud ?? 0;
    const why = cloud > 60
      ? `Cloud cover ~${Math.round(cloud)}% (vs typical ~30%) is the dominant driver — this is weather, not equipment.`
      : cloud > 40
        ? `Cloud cover ~${Math.round(cloud)}% explains most of the gap. Some shortfall (~${Math.max(0, shortfallPct - Math.round(cloud * 0.6))} pp) is unaccounted-for — check the soiling estimate.`
        : `Cloud cover is modest (~${Math.round(cloud)}%); the shortfall is unexpected. Check for soiling, shading, or under-performing MPPT strings.`;
    out.push({
      id: 'forecast-low-solar',
      severity: 'info',
      category: 'Solar',
      source: 'learned',
      device: 'System',
      title: 'Low solar forecast',
      detail: `Next-24h solar forecast ~${(df.forecastPvWhNext24 / 1000).toFixed(1)} kWh — ${shortfallPct}% below the typical ~${(df.typicalPvWhPerDay / 1000).toFixed(1)} kWh/day${lowSolarBiasFactor !== 1 ? ` (comparison bias-corrected ×${lowSolarBiasFactor.toFixed(2)} to match the forecast basis)` : ''}. ${why}`,
      facts: [
        { label: 'Solar next 24h', value: `${(df.forecastPvWhNext24 / 1000).toFixed(1)} kWh` },
        { label: 'Typical per day', value: `${(df.typicalPvWhPerDay / 1000).toFixed(1)} kWh` },
        { label: 'Forecast vs typical', value: `${Math.round((df.forecastPvWhNext24 / typicalBiasAdjusted) * 100)}%` },
        cloudFact,
        { label: 'Hours modelled', value: `${driverModelled}/${driverTotal}` },
        ...(lowSolarBiasFactor !== 1 ? [{ label: 'Model bias correction', value: `×${lowSolarBiasFactor.toFixed(2)}` }] : []),
      ],
    });
  }
  // PV soiling — clear-sky output drifting below the clean-panel baseline.
  if (df.soiling && df.soiling.cleanDays >= 6 && df.soiling.recentCovered !== false && df.soiling.dropPct >= 12) {
    out.push({
      id: 'soiling-pv',
      severity: df.soiling.dropPct >= 22 ? 'warning' : 'info',
      // v1.187.1 — a maintenance estimate that moves over weeks, never an alarm: the card and the
      // push are kept, but it never raises or voices the broadcast condition (Alert.audible). At
      // 2026-09-30 17:03 it was the only counted warning: a yellow, and "Medium priority alarm …
      // 47.9 percent less" spoken twice on the speakers, for a curtailment artifact.
      audible: false,
      category: 'Solar',
      source: 'learned',
      device: 'System',
      title: 'Solar output below clean-panel baseline',
      detail: `On clear-sky hours the arrays are producing ~${df.soiling.dropPct}% less per unit of sunlight than the cleanest day on record — consistent with panel soiling (dust/pollen). Washing the panels should recover most of it.`,
      facts: [
        { label: 'Output drop', value: `${df.soiling.dropPct}%` },
        { label: 'Clean baseline', value: `${df.soiling.baselineCoeff.toFixed(1)} W per W/m²` },
        { label: 'Recent clear-sky', value: `${df.soiling.recentCoeff.toFixed(1)} W per W/m²` },
        { label: 'Clear days analysed', value: String(df.soiling.cleanDays) },
        { label: 'Method', value: 'recent vs best clear-sky response' },
      ],
    });
  }
  return out;
}

/* ===================================================================
 * Learned analytics — battery degradation: capacity-fade → end-of-life.
 *
 * Every pack's BMS reports State of Health (SoH) — measured usable
 * capacity against the pack's original design capacity. SoH falls
 * slowly as the cells age. This regresses each pack's recorded SoH over
 * its full history and extrapolates the decline to the 80%-SoH
 * end-of-life mark.
 *
 * The projection is reported HONESTLY. The regression's slope standard
 * error becomes a confidence band, so a thin or noisy trend produces a
 * wide EOL range rather than a falsely-precise date. A parallel cycle-
 * count regression gives usage intensity (cycles/year) and lets the
 * fade rate be re-expressed per 100 cycles — comparable to a spec
 * sheet. Finally each pack's fade rate is compared against the fleet
 * with the same robust median+MAD test the peer-anomaly engine uses,
 * surfacing a pack wearing abnormally fast for its peer group.
 * =================================================================== */

const EOL_SOH = 80;                                          // % — conventional LFP end-of-life
const DEGRADE_REPORT_TTL_MS = 30 * 60 * 1000;
/**
 * v1.187.10 (log review 10-03, MEDIUM) — the regression window comes from the configured samples
 * retention, clamped to [DEGRADE_WINDOW_MIN_DAYS, DEGRADE_WINDOW_MAX_DAYS].
 *
 * v0.9.80 fixed it at 30 days "= recorder RETAIN_MS", a premise v1.51.0 retired when retention
 * became configurable (1825 days on the reviewed install). Over 30 days the gate chain could not be
 * satisfied: sohSignalBelowFloor needs a first-quartile minus last-quartile SoH drop of
 * SOH_MIN_OBSERVED_DROP_PTS (1.5 pt), and the quartile centres of a W-day window are 0.75·W apart,
 * so a linear fade must reach 1.5 / (0.75·30/365.25) ≈ 24 %/yr — while fadeExceedsPlausibleCeiling
 * rejects anything above EOL_MAX_FADE_PCT_PER_YEAR (10 %/yr). No linear fade could reach
 * 'projecting': the dated EOL (HA ..._soonest_pack_eol), the peer-fade pool, the peer-outlier
 * count and the "Pack wearing fast" repair issue were all permanently dead, while forecast-soh
 * (120 days) reported two packs declining ~9-10 %/yr.
 *
 * Both gates pass for a linear fade f when 0.75·W·f/365.25 ≥ 1.5, i.e. W ≥ 730/f days:
 *   - the 120-day floor (= SOH_FORECAST_HISTORY_MS, so the dated EOL and forecast-soh read the
 *     same window) dates fades of about 6-10 %/yr;
 *   - the 365-day cap dates fades down to about 2 %/yr once a year of history exists, and bounds
 *     the scan (6-hour buckets: 1,460 per pack metric) on a multi-year retention.
 * A retention below 120 days leaves the window at 120: there are simply fewer rows. Retention
 * below ~75 days can never date an EOL (the floor needs 73 days at the 10 %/yr ceiling).
 * Computed in the analytics worker, whose process.env is a copy of the main thread's at spawn,
 * so RECORDER_RETENTION_DAYS reaches it (pinned end to end in degradationWindow.test.ts).
 */
export const DEGRADE_WINDOW_MIN_DAYS = 120;
export const DEGRADE_WINDOW_MAX_DAYS = 365;
/** v1.187.10 — the degradation window (days) for a configured retention (days). Pure. */
export function degradationWindowDays(retentionDays: number): number {
  return Math.min(DEGRADE_WINDOW_MAX_DAYS, Math.max(DEGRADE_WINDOW_MIN_DAYS, Math.round(retentionDays)));
}
const DEGRADE_BUCKET_SEC = 6 * 3600;                          // 6-hour buckets — de-noise SoH jitter
// v0.14.2 — require ≥3 weeks of trend before DATING a multi-year EOL. A 17-day
// window produced a false-precise "0.9 yr / EOL 2027" projection from a steep
// 19.6 %/yr fade at r² 0.46 — extrapolating a multi-year trend from half a month.
// Below this span the pack stays in "learning" (fade rate + Arrhenius still
// shown, just no dated EOL) until enough history accrues to date it credibly.
const EOL_MIN_SPAN_DAYS = 21;
const EOL_MIN_SPAN_MS = EOL_MIN_SPAN_DAYS * 24 * 60 * 60 * 1000;
const EOL_MIN_R2 = 0.3;                                       // trend must explain ≥30% of variance
// v0.32.0 — minimum net SoH decline (percentage points) actually OBSERVED across
// the window before a dated EOL is trustworthy. The BMS reports SoH quantized in
// ~0.5-pt steps, so a near-new pack can "wobble" ~1 pt across a month purely from
// recalibration/quantization, which OLS happily fits as a confident multi-%/yr
// fade. You cannot extrapolate an ~18-pt decline-to-EOL from a ~1-pt signal; this
// floor (~3 quantization steps) holds such packs at "learning". See sohSignalBelowFloor.
export const SOH_MIN_OBSERVED_DROP_PTS = 1.5;
// v0.64.0 — implausible-fade ceiling for the DATED-EOL projection. Mirrors the
// forecast-soh ALERT path's MAX_SOH_FADE_PCT_PER_YEAR: real LFP fades ~2-3 %/yr, so an
// OLS slope implying a faster annual fade is early-life BMS fullCap recalibration
// settling, NOT a trustworthy EOL trajectory. The alert path already rejected this, but
// the projection path did not — so a near-new pack whose month-long fullCap settle
// exceeded the sohSignalBelowFloor floor (>1.5 pt net) still dated a false ~0.4 yr EOL
// (live: Core 3 packs 4 & 5, 95 % SoH, fit 39-43 %/yr). A genuine fast failure is caught
// by the absolute SoH threshold alarm separately. ALIASED from the alert-path constant
// so the two paths can never silently drift apart.
export const EOL_MAX_FADE_PCT_PER_YEAR = MAX_SOH_FADE_PCT_PER_YEAR;  // = 10 %/yr
const EOL_MAX_YEARS = 40;                                     // beyond this, "EOL not in sight"
// v0.42.0 — pack mAh → kWh conversion. Each DPU pack is 32S1P (~104 V nominal;
//   32 series cells whose mV sum to packVoltageMv). fullCap is single-string mAh.
//   Wh = mAh × (32 × 3.2 V) / 1000 = mAh × 0.1024  →  kWh = (32 × 3.2) × mAh / 1_000_000.
//   (Numerically identical to the old (51.2 × 2) form — both equal 0.1024 — but the
//   "two 51.2 V strings in parallel" derivation was WRONG; the pack is one 32-cell string.)
// Sanity check against live data: pack fullCapMah ≈ 58804 at 99 % SoH →
//   58804 × (32 × 3.2) / 1_000_000 = 6.02 kWh, matching the EcoFlow 6.144 kWh
//   nameplate spec for a 99 %-SoH pack.
// Identical constant exists at recorder.ts (`PACK_MAH_TO_WH = (32 * 3.2) / 1_000`) and
// the former TUI summary console (`MAH_TO_WH`); same value, same derivation.
const PACK_MAH_TO_KWH = (32 * 3.2) / 1_000_000;               // single-string mAh → pack kWh
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000;

export type DegradeStatus = 'projecting' | 'stable' | 'learning' | 'no-data';

export interface PackDegradation {
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  status: DegradeStatus;
  // Current state
  currentSoh: number | null;            // %
  currentCapacityKwh: number | null;    // measured full capacity now
  designCapacityKwh: number | null;     // original design capacity
  capacityFadeKwh: number | null;       // design − current
  cycles: number | null;                // equivalent full cycles to date
  lifetimeThroughputKwh: number | null; // energy ever cycled through the pack
  // Learned fade trend
  fadePctPerYear: number | null;        // calendar fade (positive = losing SoH)
  fadeUncertaintyPct: number | null;    // ± 1 SE on the fade rate
  cyclesPerYear: number | null;         // usage intensity
  fadePctPer100Cycles: number | null;   // fade re-expressed per 100 cycles
  r2: number | null;
  dataSpanDays: number;
  samples: number;
  // Projection to end-of-life
  yearsToEol: number | null;
  yearsToEolLow: number | null;         // lower bound — fast-fade scenario
  yearsToEolHigh: number | null;        // upper bound — slow-fade scenario (null = indefinite)
  eolDate: number | null;               // epoch ms at the central estimate
  projectedCyclesAtEol: number | null;
  // Fleet context
  peerFadeRatio: number | null;         // this pack's fade ÷ fleet median fade
  peerOutlier: boolean;                 // fading abnormally fast for its peer group
  /** v1.182.0 — the pack's Core is wired to the panel (a home pack), not a bench spare. */
  home?: boolean;
  // Arrhenius temperature-corrected fade (v0.5.0)
  avgPackTempC: number | null;          // pack temp avg across the SoH window
  arrheniusFactor: number | null;       // 2^((avgTemp − 25)/10) — fade-acceleration factor
  fadePctPerYearAt25C: number | null;   // fade normalized to the 25 °C reference
  coolingBenefitYears: number | null;   // extra service-years if avg pack temp dropped by 5 °C
  // Coulombic efficiency (v0.6.0) — discharge mAh ÷ charge mAh from the
  // pack's lifetime counters across a recent window. Healthy LFP ≈ 99.5+%;
  // a falling number is an early sign of side-reaction losses inside a cell.
  coulombicEffPct: number | null;
  // v0.9.3 — Kalman side-by-side projection. Same SoH history fed through
  // the constant-velocity Kalman filter from v0.9.0. OLS remains the
  // canonical projection (above fields) so this is purely additional data
  // for side-by-side comparison. When kalmanYearsToEol diverges from
  // yearsToEol the user should weight more recent data more heavily.
  kalmanSmoothedSoh: number | null;
  kalmanFadePctPerYear: number | null;
  kalmanFadeStdevPctPerYear: number | null;  // posterior stdev of drift
  kalmanYearsToEol: number | null;
  kalmanEolDate: number | null;
  summary: string;                      // one-line plain-language verdict
}

export interface FleetDegradation {
  generatedAt: number;
  eolSoh: number;
  /** v1.187.10 — the regression window in days (degradationWindowDays of the configured retention). */
  windowDays?: number;
  packs: PackDegradation[];
  /** v1.187.18 — built while the device map was still filling (degradationBasisPending): a Core or
   *  panel the device list reports online had no projection yet. Cached only
   *  DEGRADE_PENDING_TTL_MS, and the publishers send the six degradation_* fields as null. */
  basisPending?: boolean;
}

/**
 * v0.28.0 — detect a SoH series that is one or two flat segments joined by a BMS
 * RECALIBRATION step rather than a genuine fade trend. A fleet-wide BMS SoH
 * recalibration shows up as a long flat run then a 1–2-sample cliff; OLS fits
 * that staircase as a CONFIDENT slope (its r² reflects only the segment geometry,
 * and the slope's SIGN is just the step direction), so any fade rate / dated EOL
 * / r² derived from it is an artifact — a down-step fabricated a "replace in
 * 0.7 yr", an equal up-step read as "stable, no fade", and the synchronized fleet
 * step inflated both the peer-fade baseline and the confidence median-r².
 * Returns true (→ route to 'learning', suppress the projection) when ANY holds:
 *   • < 3 distinct values (no resolution for a trend);
 *   • the largest contiguous flat run covers > 70% of samples (long-flat-then-step);
 *   • the ≤ 3 step transitions all fall in the final 20% of the window (terminal recal).
 * Re-arms automatically once a real multi-point trend accumulates past the step.
 */
export function sohStepDominated(pts: Array<{ ts: number; value: number }>): boolean {
  if (pts.length < 4) return true;
  const vals = pts.map((p) => p.value);
  const EPS = 0.01; // SoH resolution ~0.01 %
  const distinct = new Set(vals.map((v) => Math.round(v * 100))).size;
  if (distinct < 3) return true;
  let maxRun = 1;
  let run = 1;
  const transitions: number[] = [];
  for (let i = 1; i < vals.length; i++) {
    if (Math.abs(vals[i] - vals[i - 1]) < EPS) {
      run++;
      if (run > maxRun) maxRun = run;
    } else {
      run = 1;
      transitions.push(i);
    }
  }
  if (maxRun / vals.length > 0.7) return true;
  if (transitions.length > 0 && transitions.length <= 3 && transitions[0] >= vals.length * 0.8) return true;
  return false;
}

/**
 * v0.32.0 — companion to sohStepDominated for the OTHER recalibration-artifact
 * shape: a shallow, multi-step decline whose total observed signal is below the
 * BMS SoH quantization-noise floor. sohStepDominated catches the clean staircase
 * (few distinct values / one terminal cliff); this catches the case where SoH is
 * smeared across enough quantized values to look like a gentle trend but has only
 * moved a fraction of a percent overall.
 *
 * Net decline is measured as mean(first quartile) − mean(last quartile), which is
 * robust to a lone quantization spike and to an up-then-down wiggle (a genuine
 * fade shows a sustained early→late drop; noise does not). Returns true when that
 * net drop is below SOH_MIN_OBSERVED_DROP_PTS — i.e. there isn't enough real
 * signal to date an end-of-life, regardless of the OLS r².
 */
export function sohSignalBelowFloor(pts: Array<{ ts: number; value: number }>): boolean {
  if (pts.length < 4) return true;
  const vals = pts.map((p) => p.value);
  const q = Math.max(1, Math.floor(vals.length / 4));
  const firstMean = vals.slice(0, q).reduce((a, b) => a + b, 0) / q;
  const lastMean = vals.slice(-q).reduce((a, b) => a + b, 0) / q;
  return firstMean - lastMean < SOH_MIN_OBSERVED_DROP_PTS;
}

/**
 * v0.64.0 — true when an OLS-fit fade rate is too fast to be real LFP degradation
 * (≈2-3 %/yr) and is therefore early-life BMS fullCap-recalibration settling, not a
 * trustworthy EOL trajectory. Mirror of the forecast-soh ALERT path's
 * MAX_SOH_FADE_PCT_PER_YEAR test so the dated-EOL projection cannot outrun the alert.
 * Exported so it can be unit-tested in isolation, like sohStepDominated /
 * sohSignalBelowFloor. null (no fit) and flat/improving packs return false.
 */
export function fadeExceedsPlausibleCeiling(fadePctPerYear: number | null): boolean {
  return fadePctPerYear != null && fadePctPerYear > EOL_MAX_FADE_PCT_PER_YEAR;
}

/* v1.19.0 (engine-review F17) — coulombic-efficiency gates. The 7-day reading
 * publishes ONLY when the counters prove themselves trustworthy over the full
 * query window. Constants exported-adjacent for the tests' arithmetic. */
const CE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/** ≥ ~1 kWh of throughput on a 102.4 V string — tiny deltas produce noisy ratios. */
const CE_MIN_CHG_DELTA_MAH = 10_000;
/** The long-window sanity check needs proportionally more throughput to mean anything. */
const CE_MIN_FULL_CHG_DELTA_MAH = 30_000;
/** v1.19.0 review — the self-validation is VACUOUS when the counter history
 *  spans ≤7 days: the tail filter selects the whole array, ratio === fullRatio
 *  exactly, and gates 2+3 degenerate into the plain [90, 100.5] clamp the fix
 *  exists to replace. 30k mAh is only ~1.5-3 days of this fleet's throughput,
 *  so a fresh series (recorder reset, packSn re-key, new pack) would republish
 *  the artifact's low tail as "early cell aging" for its first week. Require
 *  the history to span at least two full tail windows before ANY value
 *  publishes — the estimator earns trust as history accumulates. */
const CE_MIN_SPAN_MS = 2 * CE_WINDOW_MS;
/** Physical acceptance band (CE cannot exceed 100%; 100.5 tolerates rounding). */
const CE_BAND_LO = 90;
const CE_BAND_HI = 100.5;
/** Max |7-day − full-window| divergence before the reading is window noise.
 *  Real CE moves slowly; the pack-risk discriminating span is only 2 pp
 *  (99% healthy → 97% max-risk), so a reading that can't agree with its own
 *  long-run ratio to within 2 pp carries no signal at that resolution. */
const CE_CONSISTENCY_TOL_PP = 2.0;

/**
 * v1.19.0 (engine-review F17) — self-validating coulombic efficiency.
 *
 * The BMS lifetime counters on this hardware carry a systematic asymmetry:
 * over 30 days every one of the 15 home packs shows dsg/chg ABOVE 100%
 * (101.2-107.0% — physically impossible), and weekly windows swing 96.5-122%.
 * A clamp alone cannot separate artifact from signal because the artifact
 * band STRADDLES the acceptance band: the >100.5% tail was dropped while the
 * identical artifact's low tail published as "early cell aging" at max risk.
 *
 * Publish the 7-day CE only when ALL hold:
 *  1. the 7-day window has meaningful throughput and a ratio inside the
 *     physical band [90, 100.5];
 *  2. the FULL window (the degradation query span, ≥30 d in steady state)
 *     has proportionally meaningful throughput and its own ratio inside the
 *     SAME physical band — a long-window ratio above 100.5% proves the
 *     counters are artifact-ridden for this pack, so no sub-window of them
 *     is a measurement;
 *  3. the 7-day and full-window ratios agree within 2 pp — real CE changes
 *     slowly, so a divergence bigger than the entire downstream
 *     discriminating span is window noise, not chemistry.
 *
 * null means "unknown" and every consumer treats it as neutral (heuristic
 * ceNorm → 0, LR normalizeFeature → 0, dashboard tile → —). On the current
 * fleet ALL 15 packs read null BY DESIGN: their counters are demonstrably
 * unphysical, and an honest unknown beats a fabricated risk factor.
 * A genuinely degrading pack is still covered by SoH fade, cell-imbalance,
 * internal-R, and the absolute thermal engines.
 */
/**
 * v1.19.0 (F17 perf) — merge the full-window edge pair and the 7-day-tail
 * edge pair into one sorted, ts-deduped point array that is EQUIVALENT input
 * for coulombicEfficiencyFromCounters: the pure function reads only
 * chgPts[0]/chgPts[last] (full window) and the first/last point with
 * ts ≥ now−7d (tail), and those four extremes are exactly what the two edge
 * pairs carry. Dedup collapses only identical-ts rows, which mirrors the raw
 * array's behavior when a window genuinely holds fewer than two distinct
 * points (the function's ≥2-point gates then fire identically). Proven by
 * the randomized equivalence property test in learningLoopV119.test.ts.
 */
export function mergeCounterEdges(
  fullEdges: Array<{ ts: number; value: number }>,
  tailEdges: Array<{ ts: number; value: number }>,
): Array<{ ts: number; value: number }> {
  const merged = [...fullEdges, ...tailEdges].sort((a, b) => a.ts - b.ts);
  return merged.filter((p, i) => i === 0 || p.ts !== merged[i - 1].ts);
}

export function coulombicEfficiencyFromCounters(
  chgPts: Array<{ ts: number; value: number }>,
  dsgPts: Array<{ ts: number; value: number }>,
  nowMs: number,
): number | null {
  if (chgPts.length < 2 || dsgPts.length < 2) return null;
  // Span guard BEFORE anything else: a short history cannot self-validate
  // (tail === full ⇒ the consistency and sanity gates are tautologies).
  const chgSpan = chgPts[chgPts.length - 1].ts - chgPts[0].ts;
  const dsgSpan = dsgPts[dsgPts.length - 1].ts - dsgPts[0].ts;
  if (chgSpan < CE_MIN_SPAN_MS || dsgSpan < CE_MIN_SPAN_MS) return null;
  const fullChg = chgPts[chgPts.length - 1].value - chgPts[0].value;
  const fullDsg = dsgPts[dsgPts.length - 1].value - dsgPts[0].value;
  if (!(fullChg >= CE_MIN_FULL_CHG_DELTA_MAH && fullDsg > 0)) return null;
  const fullRatio = (fullDsg / fullChg) * 100;
  if (!(fullRatio >= CE_BAND_LO && fullRatio <= CE_BAND_HI)) return null;

  const ceSince = nowMs - CE_WINDOW_MS;
  const chg7 = chgPts.filter((p) => p.ts >= ceSince);
  const dsg7 = dsgPts.filter((p) => p.ts >= ceSince);
  if (chg7.length < 2 || dsg7.length < 2) return null;
  const chgDelta = chg7[chg7.length - 1].value - chg7[0].value;
  const dsgDelta = dsg7[dsg7.length - 1].value - dsg7[0].value;
  if (!(chgDelta >= CE_MIN_CHG_DELTA_MAH && dsgDelta > 0)) return null;
  const ratio = (dsgDelta / chgDelta) * 100;
  if (!(ratio >= CE_BAND_LO && ratio <= CE_BAND_HI)) return null;
  if (Math.abs(ratio - fullRatio) > CE_CONSISTENCY_TOL_PP) return null;
  // v0.41.0 — display never reads >100% (the admission band tolerates
  // counter rounding, the physical ceiling does not move).
  return Math.min(100, round2(ratio));
}

/** Regress one pack's SoH history and project it to end-of-life. */
function analysePack(
  d: DeviceSnapshot & { projection: DpuProjection },
  pk: DpuPack,
  recorder: Recorder,
  since: number,
  now: number,
): PackDegradation {
  // v0.14.1 — clamp displayed/projected SoH to 100%. A freshly-calibrated BMS can
  // report >100% (e.g. 100.6%), which reads oddly on the dashboard and inflates the
  // EOL headroom. SoH is bounded by definition; the fade SLOPE still comes from the
  // regressed history (sohPts below), so only the current value + headroom are capped.
  const rawSoh = pk.actSoh ?? pk.soh;
  const currentSoh = rawSoh == null ? null : Math.min(100, rawSoh);
  const currentCapacityKwh = pk.fullCapMah != null ? pk.fullCapMah * PACK_MAH_TO_KWH : null;
  const designCapacityKwh = pk.designCapMah != null ? pk.designCapMah * PACK_MAH_TO_KWH : null;
  const throughputMah = pk.accuDsgMah ?? pk.accuChgMah;

  /** Build a complete record from the shared fields plus per-status extras. */
  const mk = (
    extra: Partial<PackDegradation> & { status: DegradeStatus; summary: string },
  ): PackDegradation => ({
    sn: d.sn,
    device: d.deviceName,
    coreNum: dpuNum(d.deviceName),
    packNum: pk.num,
    currentSoh: currentSoh != null ? round2(currentSoh) : null,
    currentCapacityKwh: currentCapacityKwh != null ? round2(currentCapacityKwh) : null,
    designCapacityKwh: designCapacityKwh != null ? round2(designCapacityKwh) : null,
    capacityFadeKwh:
      currentCapacityKwh != null && designCapacityKwh != null
        ? Math.max(0, round2(designCapacityKwh - currentCapacityKwh))
        : null,
    cycles: pk.cycles,
    lifetimeThroughputKwh: throughputMah != null ? Math.round(throughputMah * PACK_MAH_TO_KWH) : null,
    fadePctPerYear: null,
    fadeUncertaintyPct: null,
    cyclesPerYear: null,
    fadePctPer100Cycles: null,
    r2: null,
    dataSpanDays: 0,
    samples: 0,
    yearsToEol: null,
    yearsToEolLow: null,
    yearsToEolHigh: null,
    eolDate: null,
    projectedCyclesAtEol: null,
    peerFadeRatio: null,
    peerOutlier: false,
    avgPackTempC: null,
    arrheniusFactor: null,
    fadePctPerYearAt25C: null,
    coolingBenefitYears: null,
    coulombicEffPct: null,
    kalmanSmoothedSoh: null,
    kalmanFadePctPerYear: null,
    kalmanFadeStdevPctPerYear: null,
    kalmanYearsToEol: null,
    kalmanEolDate: null,
    ...extra,
  });

  // v0.9.50 — batch the three bucketed pack metrics (soh / cycles / temp)
  // into a single SQL round-trip. `node:sqlite` is fully synchronous, so
  // each separate `recorder.query()` blocks the event loop while it runs.
  // Across the user's ~20 packs the per-pack 3 calls add up to ~60 blocking
  // queries per cache-warmer cycle; queryMulti collapses that to ~20.
  const packMetrics = recorder.queryMulti(
    d.sn,
    [`pack${pk.num}_soh`, `pack${pk.num}_cycles`, `pack${pk.num}_temp`],
    since,
    now,
    DEGRADE_BUCKET_SEC,
  );
  const sohPts = packMetrics.get(`pack${pk.num}_soh`) ?? [];
  const spanMs = sohPts.length > 1 ? sohPts[sohPts.length - 1].ts - sohPts[0].ts : 0;
  const spanDays = round1(spanMs / 86_400_000);

  // No usable history.
  if (sohPts.length < 8 || currentSoh == null) {
    return mk({
      status: 'no-data',
      dataSpanDays: spanDays,
      samples: sohPts.length,
      summary: 'No SoH history recorded yet — a projection appears once enough data accumulates.',
    });
  }

  const fit = linregress(sohPts);
  const fadePctPerYear = fit ? -fit.slopePerMs * YEAR_MS : null;
  const fadeUncertaintyPct = fit ? fit.slopeStdErrPerMs * YEAR_MS : null;

  // Parallel cycle-count regression → usage intensity.
  const cycFit = linregress(packMetrics.get(`pack${pk.num}_cycles`) ?? []);
  const cyclesPerYear =
    cycFit && cycFit.slopePerMs > 0 ? round1(cycFit.slopePerMs * YEAR_MS) : null;

  // Pack-temperature average over the same window. LFP capacity-fade roughly
  // doubles per 10 °C above the 25 °C reference, so we use this to compute an
  // Arrhenius acceleration factor and a temperature-corrected fade rate.
  const tempPts = packMetrics.get(`pack${pk.num}_temp`) ?? [];
  const tempVals = tempPts.map((p) => p.value).filter((v) => Number.isFinite(v));
  const avgPackTempC =
    tempVals.length > 0 ? tempVals.reduce((s, v) => s + v, 0) / tempVals.length : null;
  const arrheniusFactor =
    avgPackTempC != null ? Math.pow(2, (avgPackTempC - 25) / 10) : null;

  // v0.9.3 — Kalman side-by-side projection. Same SoH history fed through
  // the constant-velocity filter from v0.9.0. OLS remains the canonical
  // projection (above); this is parallel data for comparison. The Kalman
  // smoothed SoH is generally less noise-sensitive than a freshly-fit
  // OLS slope on a short window, and the posterior stdev is a tighter
  // uncertainty estimate than the t-statistic CI.
  const kf = kalmanFilterSoh(sohPts);
  let kalmanFadePctPerYear: number | null = null;
  let kalmanFadeStdevPctPerYear: number | null = null;
  let kalmanSmoothedSoh: number | null = null;
  let kalmanYearsToEol: number | null = null;
  let kalmanEolDate: number | null = null;
  if (kf) {
    // Kalman returns drift as %/yr where negative = SoH fading. Convert to
    // a positive "fade rate %/yr" to match the OLS convention used above.
    kalmanFadePctPerYear = kf.driftPerYear != null ? round2(-kf.driftPerYear) : null;
    kalmanFadeStdevPctPerYear = kf.driftPerYearStdev != null ? round2(kf.driftPerYearStdev) : null;
    // v0.15.12 — clamp to nameplate like currentSoh: fresh packs measure a
    // hair over design capacity, and the unclamped smoother published
    // 100.45/100.56 beside a clamped currentSoh=100. The EOL headroom math
    // below uses the clamped value too — a ≤0.6 % haircut on a fresh pack.
    kalmanSmoothedSoh = kf.smoothedSoh != null ? Math.min(100, round2(kf.smoothedSoh)) : null;
    // v0.93.0 (audit #16) — mirror the OLS fade-ceiling guard on the Kalman
    // years-to-EOL path. Without it, a Kalman fade rate above the physical LFP
    // ceiling (early-life BMS fullCap settling) could publish a false dated
    // kalmanYearsToEol / kalmanEolDate even when the OLS path correctly rejected
    // it. fadeExceedsPlausibleCeiling is the same helper the OLS path uses, so
    // the two can never drift apart. Diagnostic parallel projection — no
    // alarm/safety consumer.
    if (
      kalmanSmoothedSoh != null &&
      kalmanFadePctPerYear != null &&
      kalmanFadePctPerYear > 0.1 &&
      !fadeExceedsPlausibleCeiling(kalmanFadePctPerYear)
    ) {
      const headroom = kalmanSmoothedSoh - EOL_SOH;
      const yrs = headroom / kalmanFadePctPerYear;
      if (yrs > 0 && yrs <= EOL_MAX_YEARS) {
        kalmanYearsToEol = round1(yrs);
        kalmanEolDate = Math.round(now + yrs * YEAR_MS);
      }
    }
  }

  // Coulombic efficiency — discharged mAh ÷ charged mAh across a recent
  // window using the BMS lifetime counters. Both are monotone-rising
  // counters, so Δ(end − start) over the window is the energy moved in/out
  // during that period. Healthy LFP cells stay well above 99%; a downward
  // drift means side reactions are consuming charge that doesn't come back
  // out, an early sign of cell degradation that fade-by-SoH alone misses.
  //
  // v1.19.0 (engine-review F17) — query the FULL degradation window (not just
  // 7 days) so the estimator can SELF-VALIDATE the counters before publishing:
  // on this fleet every one of the 15 home packs shows a physically impossible
  // >100% dsg/chg over 30 days, with weekly windows swinging 96.5-122%. The
  // old [90, 100.5] clamp dropped the recognized-artifact HIGH tail but kept
  // the identical artifact's LOW tail as a "measurement" — publishing CE
  // 93-95% that the pack-risk heuristic saturated to max risk with the text
  // "side-reactions consuming charge — early cell aging" on month-old healthy
  // packs. All gating lives in coulombicEfficiencyFromCounters (pure, tested).
  //
  // Boundary-point fetch: the pure function reads ONLY the first/last point
  // of the full window and the first/last point of the 7-day tail, so
  // materializing the raw window (~28k rows/pack over 30 days ≈ ~150 ms of
  // Pi event-loop stall per pack) buys nothing. Four LIMIT-1 index seeks per
  // metric reproduce the exact same four extremes; merging the two edge
  // pairs (dedup by ts) preserves the pure function's point-count semantics
  // too — see the equivalence property test in learningLoopV119.test.ts.
  // Falls back to the raw query for Recorder stubs without queryFirstLast.
  const ceEdgePoints = (metric: string): Array<{ ts: number; value: number }> => {
    if (!recorder.queryFirstLast) return recorder.query(d.sn, metric, since, now);
    return mergeCounterEdges(
      recorder.queryFirstLast(d.sn, metric, since, now),
      recorder.queryFirstLast(d.sn, metric, now - CE_WINDOW_MS, now),
    );
  };
  const coulombicEffPct = coulombicEfficiencyFromCounters(
    ceEdgePoints(`pack${pk.num}_lifetime_chg_mah`),
    ceEdgePoints(`pack${pk.num}_lifetime_dsg_mah`),
    now,
  );

  // v0.28.0 — reject a BMS-recalibration staircase BEFORE it can drive a fade /
  // dated EOL / r² / peer-fade. Route to 'learning' with NULL fade + NULL r² so it
  // neither projects a false EOL, reads as "stable: no fade", seeds the peer-fade
  // baseline (the pool filters status==='projecting'), nor pollutes the confidence
  // median-r² (degR2s filters non-null). Suppress the Kalman EOL too (same
  // artifact). Thermal/Arrhenius context stays visible.
  if (sohStepDominated(sohPts)) {
    return mk({
      status: 'learning',
      fadePctPerYear: null,
      fadeUncertaintyPct: null,
      cyclesPerYear,
      r2: null,
      dataSpanDays: spanDays,
      samples: sohPts.length,
      avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
      arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
      coulombicEffPct,
      kalmanSmoothedSoh,
      kalmanFadePctPerYear: null,
      kalmanFadeStdevPctPerYear,
      kalmanYearsToEol: null,
      kalmanEolDate: null,
      summary:
        `SoH history looks like a BMS recalibration step on otherwise-flat data, not a measurable fade trend — holding off on a dated end-of-life projection until a real multi-point trend accumulates.` +
        (avgPackTempC != null
          ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F${arrheniusFactor != null && arrheniusFactor > 1.1 ? ` — ~${arrheniusFactor.toFixed(1)}× the calendar-fade rate vs 77 °F` : ''}.`
          : ''),
    });
  }

  // v0.32.0 — the SECOND recalibration-artifact shape sohStepDominated misses: a
  // shallow multi-step decline whose net observed signal is below the BMS SoH
  // quantization-noise floor. Live: device Y711XXX00X000014 packs 2 & 3 read
  // 98.6 % / 98.8 % SoH but moved only ~0.3–0.5 pt across the 27-day window (SoH
  // smeared over 5 quantized values), which OLS fit as a confident 12–16 %/yr fade
  // → a false "replace in ~1.2 yr" on two near-new packs. A fleet this new (all
  // packs ≥ 96.7 % SoH) should have NO dated EOLs yet. Hold at 'learning' (null
  // fade/EOL — does not seed the peer-fade pool or pollute the median-r²) until a
  // real multi-point decline clears the noise floor.
  if (sohSignalBelowFloor(sohPts)) {
    return mk({
      status: 'learning',
      fadePctPerYear: null,
      fadeUncertaintyPct: null,
      cyclesPerYear,
      r2: null,
      dataSpanDays: spanDays,
      samples: sohPts.length,
      avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
      arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
      coulombicEffPct,
      kalmanSmoothedSoh,
      kalmanFadePctPerYear: null,
      kalmanFadeStdevPctPerYear,
      kalmanYearsToEol: null,
      kalmanEolDate: null,
      summary:
        `SoH has moved only a fraction of a percent across the recorded window — below the BMS recalibration/quantization noise floor — so a dated end-of-life would be extrapolating from noise. Holding at "learning" until a clear multi-point decline accumulates.` +
        (avgPackTempC != null
          ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F${arrheniusFactor != null && arrheniusFactor > 1.1 ? ` — ~${arrheniusFactor.toFixed(1)}× the calendar-fade rate vs 77 °F` : ''}.`
          : ''),
    });
  }

  // Trend not yet trustworthy → "learning": preliminary numbers, no dated EOL.
  if (!fit || spanMs < EOL_MIN_SPAN_MS || fit.r2 < EOL_MIN_R2) {
    return mk({
      status: 'learning',
      fadePctPerYear: fadePctPerYear != null ? round2(fadePctPerYear) : null,
      fadeUncertaintyPct: fadeUncertaintyPct != null ? round2(fadeUncertaintyPct) : null,
      cyclesPerYear,
      r2: fit ? round2(fit.r2) : null,
      dataSpanDays: spanDays,
      samples: sohPts.length,
      // v0.10.4 — surface thermal state even while "learning". These were
      // computed (avgPackTempC/arrheniusFactor) but dropped ONLY in this
      // branch, hiding ~1.7× Arrhenius calendar-aging at ~33 °C for every pack
      // without a long-enough SoH trend yet (i.e. most of the fleet today).
      avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
      arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
      coulombicEffPct,
      kalmanSmoothedSoh,
      kalmanFadePctPerYear,
      kalmanFadeStdevPctPerYear,
      // v0.93.x (t_kalman) — mirror the OLS maturity/min-history gate (span ≥
      // EOL_MIN_SPAN_MS, r² ≥ EOL_MIN_R2) onto the Kalman DATED EOL fields.
      // kalmanFilterSoh only requires 3 points and carries no span/quality gate
      // of its own, so a pack with just enough history to clear the top-of-
      // function no-data check (≥8 buckets — as little as ~2 days at the 6-hour
      // bucket size) could otherwise publish a confidently-dated
      // kalmanYearsToEol/kalmanEolDate here even while OLS is correctly held at
      // "learning" (no dated EOL) for the identical pack. The preliminary
      // kalmanFadePctPerYear/kalmanSmoothedSoh stay visible, exactly like OLS's
      // own preliminary fadePctPerYear above — only the DATED projection is
      // withheld until the trend clears the maturity bar.
      kalmanYearsToEol: null,
      kalmanEolDate: null,
      summary:
        `Gathering data — ${spanDays} day(s) recorded; a dated end-of-life projection needs ≥ ${EOL_MIN_SPAN_DAYS} days of trend at R² ≥ ${EOL_MIN_R2} (have ${spanDays} d, R² ${fit ? fit.r2.toFixed(2) : '—'}).` +
        (avgPackTempC != null
          ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F${arrheniusFactor != null && arrheniusFactor > 1.1 ? ` — ~${arrheniusFactor.toFixed(1)}× the calendar-fade rate vs a 77 °F reference` : ''}.`
          : ''),
    });
  }

  const headroom = currentSoh - EOL_SOH;
  const yearsToEol = fadePctPerYear != null && fadePctPerYear > 0 ? headroom / fadePctPerYear : Infinity;

  // Flat / improving / already at EOL / EOL beyond a working lifetime.
  if (fadePctPerYear == null || fadePctPerYear < 0.1 || currentSoh <= EOL_SOH || yearsToEol > EOL_MAX_YEARS) {
    const summary =
      currentSoh <= EOL_SOH
        ? `SoH ${currentSoh.toFixed(1)}% is already at the ${EOL_SOH}% end-of-life mark — plan a pack replacement.`
        : fadePctPerYear == null || fadePctPerYear < 0.1
          ? `No measurable capacity fade across ${spanDays} days of data — end-of-life is not in sight.`
          : `Fade is only ~${fadePctPerYear.toFixed(2)}%/yr — end-of-life is ${EOL_MAX_YEARS}+ years out, effectively not a concern.`;
    return mk({
      status: 'stable',
      fadePctPerYear: fadePctPerYear != null ? round2(fadePctPerYear) : null,
      fadeUncertaintyPct: fadeUncertaintyPct != null ? round2(fadeUncertaintyPct) : null,
      cyclesPerYear,
      r2: round2(fit.r2),
      dataSpanDays: spanDays,
      samples: sohPts.length,
      avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
      arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
      coulombicEffPct,
      kalmanSmoothedSoh,
      kalmanFadePctPerYear,
      kalmanFadeStdevPctPerYear,
      kalmanYearsToEol,
      kalmanEolDate,
      summary:
        summary +
        (avgPackTempC != null
          ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F across the window.`
          : ''),
    });
  }

  // v0.64.0 — implausible-fast-fade guard. The gates above (sohStepDominated /
  // sohSignalBelowFloor / span+r² / stable) admit a near-new pack whose early-life
  // BMS fullCap settling produced a multi-point SoH drop over the window that OLS
  // annualizes into a physically-impossible fade (real LFP ≈ 2-3 %/yr). The forecast-soh
  // ALERT path already rejected fades > MAX_SOH_FADE_PCT_PER_YEAR; this mirrors it so the
  // DATED EOL can't outrun the alert. Route to 'learning' with NULL fade/EOL (does NOT
  // seed the peer-fade pool, the confidence median-r², or degradation_soonest_eol_years
  // → HA sensor stays 'unknown'). Re-arms automatically once a plausibly-paced trend clears the
  // floor inside the window (v1.187.10: the window is 120-365 days, degradationWindowDays — over the
  // former fixed 30 days no linear fade could clear both this ceiling and the 1.5-pt floor).
  // fadePctPerYear is already non-null here (the 'stable' branch returned on null), so the
  // summary's .toFixed is safe.
  if (fadeExceedsPlausibleCeiling(fadePctPerYear)) {
    return mk({
      status: 'learning',
      fadePctPerYear: null,
      fadeUncertaintyPct: null,
      cyclesPerYear,
      r2: null,
      dataSpanDays: spanDays,
      samples: sohPts.length,
      avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
      arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
      coulombicEffPct,
      kalmanSmoothedSoh,
      kalmanFadePctPerYear: null,
      kalmanFadeStdevPctPerYear,
      kalmanYearsToEol: null,
      kalmanEolDate: null,
      summary:
        `SoH fit implies ~${fadePctPerYear.toFixed(1)}%/yr fade — faster than the ${EOL_MAX_FADE_PCT_PER_YEAR}%/yr physical ceiling for healthy LFP, so this is early-life BMS recalibration settling, not a real fade trend. Holding at "learning" — no dated end-of-life — until a plausibly-paced multi-year trend accumulates.` +
        (avgPackTempC != null
          ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F${arrheniusFactor != null && arrheniusFactor > 1.1 ? ` — ~${arrheniusFactor.toFixed(1)}× the calendar-fade rate vs 77 °F` : ''}.`
          : ''),
    });
  }

  // Projecting — central fade plus a ±1-SE confidence band on the EOL date.
  const se = fadeUncertaintyPct ?? 0;
  const fadeFast = fadePctPerYear + se;            // faster fade → sooner EOL
  const fadeSlow = Math.max(0.02, fadePctPerYear - se);
  const yearsToEolLow = headroom / fadeFast;
  const yearsToEolHighRaw = headroom / fadeSlow;
  const yearsToEolHigh =
    fadeSlow <= 0.05 || yearsToEolHighRaw > EOL_MAX_YEARS ? null : yearsToEolHighRaw;
  const eolDate = now + yearsToEol * YEAR_MS;

  const projectedCyclesAtEol =
    cycFit && cycFit.slopePerMs > 0 && pk.cycles != null
      ? Math.round(pk.cycles + cycFit.slopePerMs * yearsToEol * YEAR_MS)
      : null;
  const fadePctPer100Cycles =
    cyclesPerYear != null && cyclesPerYear >= 5
      ? round2((fadePctPerYear / cyclesPerYear) * 100)
      : null;

  const rangeNote =
    yearsToEolHigh != null
      ? ` (range ${round1(yearsToEolLow)}–${round1(yearsToEolHigh)} yr, ±1σ)`
      : ` (at least ${round1(yearsToEolLow)} yr)`;

  // Arrhenius temperature correction — what the calendar-fade would be at the
  // 25 °C reference, and how many extra years cooling 5 °C would buy.
  const COOLING_DELTA_C = 5;
  const fadePctPerYearAt25C =
    arrheniusFactor != null && arrheniusFactor > 0
      ? round2(fadePctPerYear / arrheniusFactor)
      : null;
  let coolingBenefitYears: number | null = null;
  if (arrheniusFactor != null && avgPackTempC != null) {
    const cooledFactor = Math.pow(2, (avgPackTempC - COOLING_DELTA_C - 25) / 10);
    const cooledFade = fadePctPerYear * (cooledFactor / arrheniusFactor);
    if (cooledFade >= 0.01) {
      const cooledYearsToEol = headroom / cooledFade;
      const delta = cooledYearsToEol - yearsToEol;
      if (delta > 0.05) coolingBenefitYears = round1(delta);
    }
  }
  const arrheniusNote =
    avgPackTempC != null && fadePctPerYearAt25C != null && coolingBenefitYears != null
      ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F → Arrhenius-equivalent to ~${fadePctPerYearAt25C} %/yr at 77 °F; cooling the cells ${Math.round(COOLING_DELTA_C * 1.8)} °F would extend service life by ~${coolingBenefitYears} years.`
      : avgPackTempC != null
        ? ` Avg pack temp ${Math.round(cToF(avgPackTempC))} °F across the window.`
        : '';

  return mk({
    status: 'projecting',
    fadePctPerYear: round2(fadePctPerYear),
    fadeUncertaintyPct: round2(se),
    cyclesPerYear,
    fadePctPer100Cycles,
    r2: round2(fit.r2),
    dataSpanDays: spanDays,
    samples: sohPts.length,
    yearsToEol: round1(yearsToEol),
    yearsToEolLow: round1(yearsToEolLow),
    yearsToEolHigh: yearsToEolHigh != null ? round1(yearsToEolHigh) : null,
    eolDate: Math.round(eolDate),
    projectedCyclesAtEol,
    avgPackTempC: avgPackTempC != null ? round1(avgPackTempC) : null,
    arrheniusFactor: arrheniusFactor != null ? round2(arrheniusFactor) : null,
    fadePctPerYearAt25C,
    coolingBenefitYears,
    coulombicEffPct,
    kalmanSmoothedSoh,
    kalmanFadePctPerYear,
    kalmanFadeStdevPctPerYear,
    kalmanYearsToEol,
    kalmanEolDate,
    summary: `SoH ${currentSoh.toFixed(1)}% fading ~${fadePctPerYear.toFixed(1)}%/yr — projected to reach the ${EOL_SOH}% end-of-life mark around ${Number.isFinite(eolDate) ? siteLocalParts(eolDate).year : new Date(eolDate).getFullYear()}, about ${round1(yearsToEol)} years out${rangeNote}.${arrheniusNote}`,
  });
}

/**
 * v1.187.18 — what a degradation report was built on: every projected Core's packs (`sn#num`,
 * sorted) and whether the panel membership that tags `home` and scopes the peer baseline was
 * known (every panel the device list names has a projection).
 *
 * 2026-10-11 12:23: the worker's first warm pass ran on a boot-time map where one bench Core had a
 * projection and the panel did not. The report (4 packs of 24, every one tagged home by the
 * empty-membership fallback, none projecting) was cached for the full 30-min TTL; HA read
 * degradation_packs_total 4, projecting 0 and no soonest EOL until 12:53. The cached report is now
 * served only while it covers the current map (degradationCacheCovers).
 */
export interface DegradationBasis { pairs: string[]; membershipKnown: boolean }
export function degradationBasis(devices: Record<string, DeviceSnapshot>): DegradationBasis {
  const pairs: string[] = [];
  for (const d of allDpus(devices)) for (const pk of d.projection.packs) pairs.push(`${d.sn}#${pk.num}`);
  pairs.sort();
  const membershipKnown = shp2Panels(devices).sns.every((sn) => devices[sn]?.projection?.kind === 'shp2');
  return { pairs, membershipKnown };
}
/** v1.187.18 — the cached report still stands for `current`: every pack the current map projects
 *  is in the cached basis, and membership was known then if it is known now. A Core or pack that
 *  LEAVES the map does not invalidate it (a flapping Core does not force a rescan of every pack);
 *  one that ARRIVES does. */
export function degradationCacheCovers(cached: DegradationBasis, current: DegradationBasis): boolean {
  if (current.membershipKnown && !cached.membershipKnown) return false;
  const have = new Set(cached.pairs);
  return current.pairs.every((k) => have.has(k));
}
/**
 * v1.187.18 — the map is still filling: a Core or panel the device list reports ONLINE has no
 * projection yet (its first quota has not landed), or no device is listed at all. Identity by
 * product name, the predicate projectByProduct uses (ecoflow/project.ts), so an accessory that
 * never projects never counts. A device listed OFFLINE is not pending: a cloud-wedged Core keeps
 * the report on what is known.
 * Reads only the posted device map and this module's load time, both of which exist in the
 * worker. Bounded like homeBasisPending: past HOME_BASIS_PENDING_MAX_MS of the worker's life, a
 * device whose quota keeps failing no longer holds the report pending.
 */
export function degradationBasisPending(
  devices: Record<string, DeviceSnapshot>,
  nowMs: number = Date.now(),
  sinceMs: number = ANALYTICS_MODULE_LOADED_AT_MS,
): boolean {
  if (nowMs - sinceMs > HOME_BASIS_PENDING_MAX_MS) return false; // the homeBasisPending bound
  const list = Object.values(devices);
  if (list.length === 0) return true; // no device list yet: nothing is known (a report would read 0 packs)
  for (const d of list) {
    if (d?.online !== true) continue;
    const p = (d.productName ?? '').toLowerCase();
    if (p.includes('delta pro ultra') && d.projection?.kind !== 'dpu') return true;
    if (p.includes('smart home panel') && d.projection?.kind !== 'shp2') return true;
  }
  return false;
}
/** v1.187.18 — how long a report built on a pending basis is served (DEGRADE_REPORT_TTL_MS otherwise). */
export const DEGRADE_PENDING_TTL_MS = 2 * 60_000;
let degradationCache: { ts: number; value: FleetDegradation; basis: DegradationBasis } | null = null;
/** Test seam: drop the cached degradation report. */
export function resetDegradationCacheForTesting(): void { degradationCache = null; }

/** Per-pack capacity-fade → end-of-life projection, with fleet peer comparison.
 *  Cached ~30 min (the underlying SoH trend moves on a scale of weeks).
 *
 *  v0.9.50 — async so we can yield the event loop after every pack. Each
 *  `analysePack` issues a handful of synchronous `node:sqlite` queries that
 *  block the loop for tens of ms; across the user's ~20 packs the
 *  uninterrupted run starves other cache-warmer tasks (runway / RTE / HTTP
 *  handlers) running on the same turn. A `setImmediate` yield per pack lets
 *  those interleave, which is what the cache-warmer's `Promise.all` design
 *  actually wanted in the first place. */
/**
 * v1.182.0 — tag each pack with whether its Core is wired to the panel (the same membership the
 * degradation peer baseline uses). The Battery page summed every pack it could see — 147 kWh
 * "fleet capacity" with 9 of 24 packs on bench spares — and bench packs set the SoH range and
 * dominated the charge-curve and thermal lists. The UI scopes those figures to home packs.
 */
export function tagHomePacks<T extends { sn: string }>(packs: T[], devices: Record<string, DeviceSnapshot>): Array<T & { home: boolean }> {
  const connected = shp2ConnectedDpuSns(devices);
  return packs.map((p) => ({ ...p, home: isShp2Connected(p.sn, connected) }));
}

export async function computeDegradation(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): Promise<FleetDegradation> {
  // v1.187.18 — served only while it covers the current map (degradationCacheCovers), and a report
  // built on a pending basis only for DEGRADE_PENDING_TTL_MS.
  const basis = degradationBasis(devices);
  if (degradationCache
    && Date.now() - degradationCache.ts < (degradationCache.value.basisPending ? DEGRADE_PENDING_TTL_MS : DEGRADE_REPORT_TTL_MS)
    && degradationCacheCovers(degradationCache.basis, basis)) {
    return degradationCache.value;
  }
  const now = Date.now();
  // v1.187.10 — from the configured retention (see DEGRADE_WINDOW_MIN_DAYS), not a fixed 30 days.
  const windowDays = degradationWindowDays(config.retentionDays);
  const since = now - windowDays * 86_400_000;
  const dpus = allDpus(devices);

  // Pass 1 — regress and project every pack independently. Yield to the
  // event loop after each pack so concurrent work (other cache-warmer
  // tasks, HTTP handlers, the TUI draw loop) isn't starved while we
  // grind through the full fleet.
  const packs: PackDegradation[] = [];
  for (const d of dpus) {
    for (const pk of d.projection.packs) {
      packs.push(analysePack(d, pk, recorder, since, now));
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  // Pass 2 — fleet peer comparison: which pack is wearing fast for its group.
  // Robust median + MAD, modified z-score — the same test the peer-anomaly
  // engine uses. Needs ≥3 packs with a real fade trend to form a peer group.
  //
  // v0.9.75 — restrict the peer-median baseline to SHP2-connected packs.
  // Bench cores (off the SHP2 roster; Cores 3 + 4 at 2026-10) cycle very differently from the home-
  // serving cores: they may sit at storage SoC for months, charge once on
  // the bench, etc. Letting their fade rates into the baseline drags the
  // fleet median in the wrong direction and either suppresses legitimate
  // outlier flags (if spare's fade is high) or causes false-positive
  // flags on healthy connected packs (if spare's fade is low).
  //
  // Per-pack analysis (Pass 1 above) still runs for every pack including
  // spares — the operator still wants visibility into the spare hardware's
  // calendar fade. The only change is which packs DEFINE the baseline
  // that any single pack gets compared against.
  const connected = shp2ConnectedDpuSns(devices);
  const projecting = packs.filter(
    (p): p is PackDegradation & { fadePctPerYear: number } =>
      p.status === 'projecting' && p.fadePctPerYear != null,
  );
  const baselinePool = projecting.filter((p) => p.sn == null || isShp2Connected(p.sn, connected));
  if (baselinePool.length >= 3) {
    const rates = baselinePool.map((p) => p.fadePctPerYear);
    const med = median(rates);
    const m = mad(rates, med);
    // Tag outliers across ALL projecting packs (including spares) against
    // the connected-only baseline. That way a spare pack with abnormal
    // fade still shows up as peerOutlier=true — useful operator info even
    // though the spare isn't powering the home today.
    //
    // v1.1.x — this used to be a hand-rolled `m > 0 ? |0.6745·dev/m| : 0` modified
    // z-score: unbounded as MAD → 0 (a matched fleet where every connected pack
    // fades at nearly the same rate has MAD ≈ 0, so a fraction-of-a-%/yr deviation
    // scored in the hundreds — the same failure mode robustZ() exists to fix, see
    // mathHelpers.robustZ) and it also silently never fired at MAD === 0 exactly.
    // Floor MAD the same way the peer-anomaly engine does above (line ~168): below
    // FADE_PEER_Z_FLOOR_PCT_PER_YEAR — the same 0.1 %/yr "no measurable capacity
    // fade" noise floor already used a few hundred lines up to call a fade rate
    // indistinguishable from flat — a deviation of exactly that size with zero peer
    // scatter is defined to score exactly Z_INFO; real scatter above the floor still
    // yields the true modified z-score, unchanged.
    const FADE_PEER_Z_FLOOR_PCT_PER_YEAR = 0.1;
    for (const p of projecting) {
      p.peerFadeRatio = med > 0 ? round2(p.fadePctPerYear / med) : null;
      const z = robustZ(p.fadePctPerYear, med, m, FADE_PEER_Z_FLOOR_PCT_PER_YEAR, Z_INFO);
      if (p.fadePctPerYear > med && z >= Z_INFO) {
        p.peerOutlier = true;
        p.summary += ` It is fading about ${(p.peerFadeRatio ?? 1).toFixed(1)}× the fleet-median rate — the fastest-wearing pack in its peer group.`;
      }
    }
  }

  // Worst-first ordering: soonest projected EOL leads; healthy/quiet packs trail.
  const rank: Record<DegradeStatus, number> = { projecting: 0, learning: 1, stable: 2, 'no-data': 3 };
  packs.sort((a, b) => {
    const r = rank[a.status] - rank[b.status];
    if (r !== 0) return r;
    if (a.status === 'projecting') return (a.yearsToEol ?? 1e9) - (b.yearsToEol ?? 1e9);
    return (a.coreNum ?? 999) - (b.coreNum ?? 999) || a.packNum - b.packNum;
  });

  const basisPending = degradationBasisPending(devices, now);
  const value: FleetDegradation = { generatedAt: now, eolSoh: EOL_SOH, windowDays, packs: tagHomePacks(packs, devices), basisPending };
  if (dpus.length > 0 && cacheWritable()) degradationCache = { ts: now, value, basis };
  return value;
}

/* ===================================================================
 * Live off-grid runway — hours until the backup pool hits reserve and
 * empty, given the last-hour load and the next-24h forecast PV.
 * =================================================================== */

const RUNWAY_LOAD_WINDOW_MS = 60 * 60 * 1000;   // average load over the last hour
const RUNWAY_HORIZON_HOURS = 24;
const RUNWAY_TTL_MS = 60 * 1000;                // recompute at most once per minute
// v0.15.17 — how many leading sim hours are anchored to the observed load
// (decaying max() blend into the day-of-week curve; see computeRunway).
const RUNWAY_BLEND_HOURS = 4;
// v0.15.21 — a forecast load curve averaging below this is data failure (an
// occupied home idles ≥ ~300 W), not a real model. See the degenerate-curve
// guard in computeRunway.
const LOAD_CURVE_MIN_PLAUSIBLE_KW = 0.05;
// v1.26.0 (accuracy audit) — the depletion sim tracks the DC battery POOL
// (backupRemainingKwh = backupBatPercent × backupFullCapWh — v1.187.19: times the
// packs' measured capacity scale, poolEnergyBasis.ts) yet subtracts the
// DELIVERED home load, ignoring the DC→AC discharge conversion loss. Delivering
// 1 kWh at the panel costs the pack 1/η_dis kWh, so the pool drains ~6% faster
// than the raw load implies — a runway that reads LONG (optimistic), the unsafe
// direction for an islanding countdown. Live-confirmed 2026-07-14: the pack drew
// 6.22 kW gross for 5.88 kW delivered — ratio 0.945, the measured pack-terminal→AC
// DISCHARGE-CONVERSION LEG. (v1.32.0 correction: that ratio NUMERICALLY COINCIDED
// with the pack-plane 7-day RTE reading that morning, but they are DIFFERENT
// physical quantities — the RTE endpoint integrates pack_in/pack_out at the BMS
// terminals and excludes both conversion legs. The one-leg value is exactly what
// THIS pool-drain constant needs; treating it as the system round trip is the
// error that produced the v1.27 dispatch constant, fixed in v1.32.0.)
// The integrators charge the load at load/η in every hour (pv − load/η — see the
// loop in computeRunway), so a deficit drains faster and a surplus charges by the
// DC residual (v1.194.0: × RUNWAY_CHARGE_EFFICIENCY, below); delta ≤ the unity
// delta for every pv, load ⇒ runway can only
// shorten-or-equal, preserving the runwayPvBasisGuard monotonic-in-forecastPvW
// invariant. Default 0.94 (marginally conservative vs the measured ~0.945),
// env-overridable, clamped to [0.80,1.0] so a bad env can never lengthen runway
// beyond the true (unity) reading or collapse it to an untrusted extreme.
// v1.187.19 — this leg alone UNDER-states the pool drain: the Cores' own fixed
// consumption (≈ 270 W for the three home Cores, see below) never appears in panel_load. The
// runway, the day/multi-day SoC trajectories and the probabilistic band now drain
// the pool through runwayDrainW below; this constant is unchanged and stays the
// night-charge planner's and the load-shed advisor's discharge leg.
export const RUNWAY_DISCHARGE_EFFICIENCY = limits.runwayDischargeEfficiency;
// v1.194.0 — the CHARGE leg of the same walks. A PV-surplus hour's DC residual (pv − drain) went
// into the pool in full, but charging the cells loses energy too: in 29 measured PV-surplus spans,
// with the 270 W overhead removed, the pool gained 2-7% less than pv − load/0.94 predicts
// (docs/PERFORMANCE.md) — a projection across a sunny day read long, the unsafe direction. The
// runway, the day/multi-day SoC trajectories and the probabilistic band now step every hour through
// chargeLegStep (physics/chargeLeg.ts): a deficit as it is, a surplus × this efficiency. One source,
// no option of its own: √DISPATCH_ROUND_TRIP_EFFICIENCY, the per-leg figure the dispatch plan and the
// night-charge planner already charge at — 0.927 by default, just under the lowest measured span
// (0.93); the option's [0.8, 1] clamp keeps it in [0.894, 1], and 1 is the walk before v1.194.0.
// INVARIANT (pinned by test): ≤ RUNWAY_DISCHARGE_EFFICIENCY, like the dispatch leg it is.
export const RUNWAY_CHARGE_EFFICIENCY = Math.sqrt(DISPATCH_ROUND_TRIP_EFFICIENCY);
// v1.187.19 — the measured pool drain. Fitted on 30 clean pack-only discharge spans
// (2026-09-02..10-11, loads 2.1-7.7 kW, FCC ratios 0.981/0.970/0.959/0.944; the
// aggregated spans are test/fixtures/runwayReplaySpans.json): on the measured
// capacity basis (poolEnergyBasis.ts) the DC drain is ≈ 267 W + load/0.94 (residual
// sd 40 W; an OLS fit of both terms, 245 W + 1.070 × load, is indistinguishable over
// 2-8 kW). That 267 W is a POOL figure fitted on spans that all had the same three
// Cores connected; the fit cannot split it per Core. Each Core's own stream can:
// Σ pack_out − ac_out/0.94 over the same spans is 17-75 W on SHP2 slot 1, 21-82 W
// on slot 2 and 128-200 W on slot 3 (means 41 / 52 / 175 W, summing to 269 W), so
// the overhead is NOT even per Core and most of it sits on one slot. Hence a FLOOR:
// while the panel reports a pool, the overhead never drops below the fitted
// three-Core figure (RUNWAY_POOL_OVERHEAD_FLOOR_W, 270 W), even when a Core leaves
// (conservative, by up to ~230 W if only a slot-1/2 Core remains); 90 W × connected
// Cores only lifts it for a pool with more than three. Constants, not a live
// measurement: the panel-side figure (pack drain − panel_load) mixes the Cores' 10 s
// stream with the panel's 60 s frame (the two-cadence trap), and the single-stream
// per-Core figure above works only while islanded — grid-tied, ac_out reads 0 (the
// Cores feed the house through the panel link). Clamps: floor [0, 1500] W, per-Core
// [0, 500] W, marginal η [0.80, 1.0]. v1.191.0 (O1) — the floor and the per-Core figure are the
// RUNWAY_POOL_OVERHEAD_FLOOR_W / RUNWAY_CORE_OVERHEAD_W options (limits.ts; schema ranges equal
// these clamps). The overhead is deliberately NOT derived as 90 W × connected Cores: with fewer
// than three Cores connected that would shed overhead the remaining Cores still burn.
// v1.201.0 — a SECOND consumer: the night-charge planner's islanded-outage cushion counts this
// overhead for its hours (nightChargeAdvisor.ts cushionStandbyKwh), as one number from index.ts's
// second runway-basis door (cushionStandbyOverheadW: this rule, for the Cores the house panel's
// cushion tracker counts). Setting both options to 0 removes it from the runway and the cushion
// alike (the cushion then is the load leg alone, never less). The marginal efficiency is the
// runway's only: the cushion's load leg keeps the planner's discharge efficiency.
export const RUNWAY_POOL_OVERHEAD_FLOOR_W = limits.runwayPoolOverheadFloorW;
export const RUNWAY_CORE_OVERHEAD_W = limits.runwayCoreOverheadW;
export const RUNWAY_DRAIN_MARGINAL_EFFICIENCY = limits.runwayDrainMarginalEfficiency;

/** v1.187.19 — the pool overhead (W): never below the fitted three-Core floor while the panel
 *  reports a pool (`poolReported`), whatever the connected count says — a Core leaving, or a
 *  partial reading that lists no connected source, must not shed overhead the remaining Cores
 *  still burn. */
export function runwayPoolOverheadW(connectedCores: number, poolReported: boolean): number {
  return Math.max(poolReported ? RUNWAY_POOL_OVERHEAD_FLOOR_W : 0, RUNWAY_CORE_OVERHEAD_W * Math.max(0, Math.floor(connectedCores)));
}

/** v1.187.19 — the DC power the pool gives up to deliver `loadW` at the panel. The max()
 *  keeps it at or above the pre-v1.187.19 load/η for ANY configuration (a zero or negative
 *  overhead, a marginal η above 0.94), so the runway can only shorten. Shared by computeRunway,
 *  getDayForecast, computeMultiDayForecast and computeProbabilisticForecast — one function, so
 *  the band's trajectory inversion uses exactly the drain that built the trajectory. `etaM` is
 *  the configured marginal efficiency; a parameter only so the guard is testable. */
/** v1.216.7 — the η to show beside overheadW: runwayDrainW is overhead + load/η_marginal whenever η_marginal ≤ η_discharge
 *  (then that term is never below load/η_discharge for any load and any overhead ≥ 0); otherwise null, not a figure. */
export function runwayDrainEfficiencyShown(etaM: number = RUNWAY_DRAIN_MARGINAL_EFFICIENCY, etaD: number = RUNWAY_DISCHARGE_EFFICIENCY): number | null {
  return Number.isFinite(etaM) && Number.isFinite(etaD) && etaM > 0 && etaM <= etaD ? etaM : null;
}

export function runwayDrainW(loadW: number, overheadW: number, etaM: number = RUNWAY_DRAIN_MARGINAL_EFFICIENCY): number {
  return Math.max(loadW / RUNWAY_DISCHARGE_EFFICIENCY, overheadW + loadW / etaM);
}

/** v1.187.19 — the analytics WORKER's capacity-basis tracker (poolEnergyBasis.ts). The only
 *  writer of pool-energy-basis.json; nothing on the main thread evaluates it. (The main thread keeps
 *  its own trackers, each with its own file: the secondary panels' runways, since v1.199.0 the
 *  house panel's for the night-charge cushion line, and since v1.207.0 the recorder's for the energy
 *  bridge's per-slot capacity, pool-energy-basis-bridge.json. The cushion's and the bridge's read this
 *  file as their seed, never write it.) */
const poolBasisTracker = new PoolEnergyBasisTracker({ path: defaultPoolEnergyBasisPath('pool-energy-basis') });
/** Test seam: replace the measured basis with fixed figures (legacy = scale 1, overhead 0 —
 *  exactly the pre-v1.187.19 arithmetic at the default 0.94 legs). null restores it. */
let poolBasisOverrideForTesting: { capacityScale: number; overheadW: number } | null = null;
export function setPoolBasisOverrideForTesting(o: { capacityScale: number; overheadW: number } | null): void {
  poolBasisOverrideForTesting = o;
}
export function resetPoolEnergyBasisForTesting(): void {
  poolBasisTracker.reset();
  poolBasisOverrideForTesting = null;
}

/** v1.187.19 — the energy basis one integrator uses: the panel's measured capacity scale and
 *  the pool overhead for its connected Cores. Evaluated from the SAME devices object the caller
 *  reads backupRemainWh / backupFullCapWh from, with no await in between. */
export interface RunwayEnergyBasis extends PoolEnergyBasis { overheadW: number }
export function runwayEnergyBasis(
  devices: Record<string, DeviceSnapshot>,
  panel: (DeviceSnapshot & { projection: Shp2Projection }) | undefined,
  nowMs: number,
): RunwayEnergyBasis {
  if (poolBasisOverrideForTesting) {
    return { ...NAMEPLATE_BASIS, capacityScale: poolBasisOverrideForTesting.capacityScale, candidateScale: poolBasisOverrideForTesting.capacityScale, overheadW: poolBasisOverrideForTesting.overheadW };
  }
  const b = panel ? poolBasisTracker.evaluate(devices, panel, nowMs) : NAMEPLATE_BASIS;
  const poolReported = panel != null && (panel.projection.backupFullCapWh ?? 0) > 0;
  return { ...b, overheadW: runwayPoolOverheadW(b.connectedCores, poolReported) };
}

export interface RunwayProjection {
  /** v1.129.0 — true when the published pair was repaired because empty
   *  preceded reserve above the floor (physically impossible). Visible in
   *  /api/runway so the repair is auditable rather than silent. */
  runwayPairClamped?: boolean;
  generatedAt: number;
  backupRemainingKwh: number | null;
  backupReserveKwh: number | null;
  backupFullKwh: number | null;
  recentLoadWatts: number;
  hoursToReserve: number | null;
  hoursToEmpty: number | null;
  reserveAtMs: number | null;
  emptyAtMs: number | null;
  forecastPvUsedKwh: number;
  loadHorizonKwh: number;
  horizonHours: number;
  unavailable: string | null;
  /** v0.15.21 — true when the forecast load curve was implausibly empty and the
   *  whole horizon ran on the observed load instead (post-boot worker race). */
  loadModelDegraded: boolean;
  /** v1.177.0 — the LOWEST the islanded pool reaches inside the horizon, and when (null on
   *  an unavailable projection). A projection that never crosses the reserve floor still
   *  says how close it comes: the card used to print "no dip in 24 h — forecast PV keeps up
   *  with load" over a pool projected to fall 78 → 26 kWh. Reporting only; the crossing
   *  detectors and the alarm are unchanged. */
  troughKwh: number | null;
  troughAtMs: number | null;
  /** v1.177.0 — the pool at the end of the horizon (null on an unavailable projection). */
  endKwh: number | null;
  /** v1.177.0 — what `recentLoadWatts` is: the mean of the last hour's panel_load rows
   *  (the normal case), or, when fewer than two exist, the live channel sum, a single
   *  recorded row, or the previous compute's value carried forward. The card captioned
   *  every one of them "1-hour average". */
  recentLoadBasis: 'hour-mean' | 'live' | 'single-sample' | 'carried' | null;
  /** v1.187.10 — computed while a home Core's first reading was pending (homeBasisPending, on
   *  the map or on the forecast it read). The figures stand for the alarm path (conservative:
   *  the pending Cores' PV is missing) but are not cached, do not touch the to-empty hysteresis,
   *  and the publishers send them as null. Absent: not pending. */
  basisPending?: boolean;
  /** v1.187.19 — the energy basis the kWh fields and the hours were computed on
   *  (poolEnergyBasis.ts). backupRemainingKwh / backupFullKwh / backupReserveKwh /
   *  troughKwh / endKwh are the panel's nameplate figures × capacityScale — the packs'
   *  measured full-charge capacity — so they read below the panel's own Backup Remaining /
   *  Backup Capacity (which stay nameplate). overheadW is the fixed pool drain added to
   *  load/η in every hour (runwayDrainW). Null when the SHP2 or its capacity is not reported; an
   *  unavailable projection that still knows the pool (panel-load history insufficient) carries
   *  them with the kWh fields. */
  capacityScale: number | null;
  capacityBasis: CapacityBasis | null;
  overheadW: number | null;
  /** v1.216.7 — η in the drain the trough is walked with (runwayDrainW: overheadW + load/η), so the card can say what its
   *  "lowest" deducts beyond the load. Null where that form is not the drain (η_marginal above the discharge η, where the
   *  max() can take load/η_discharge instead) and on an empty runway. */
  drainEfficiency: number | null;
  /** v1.220.0 — whose solar forecastPvUsedKwh counts (the forecast's own alarmSolar). Absent: a forecast that carries none, and an
   *  unavailable projection. */
  alarmSolar?: AlarmSolar;
}

let runwayCache: { ts: number; basisId: string; value: RunwayProjection } | null = null;
/** v1.220.0 — the kind of series the last cached runway counted (computeRunway). */
let runwayBasisKind: AlarmSolar['basis'] | null = null;
/** v1.175.0 — when the runway's recent load was last backed by a REAL panel reading (a
 *  recorded panel_load row or a live channel sum). The last-resort fallback below re-uses the
 *  previous compute's recentLoadWatts, and each compute writes that value back, so without
 *  an age it carried itself forward indefinitely. A panel that reports no channel watts now
 *  writes no panel_load row (the recorder used to store 0), which is what makes that path
 *  reachable: a load captured just before the silence (an EV charging at 14 kW, say) would
 *  keep shortening the projected runway long after the EV stopped. */
let runwayLoadMeasuredAtMs: number | null = null;
/** v1.187.18 — the recent load the last-resort fallback carries forward: the previous compute's
 *  recentLoadWatts, kept here and not read back from runwayCache. The worker's basis reset nulls
 *  the result cache; carried from there, a reset during a panel-load gap turned a 'carried'
 *  runway into 'panel-load history insufficient', and an active runway alarm read that as
 *  recovered. Cleared only by resetRunwayCache. */
let runwayCarriedLoadW: number | null = null;
/** How long a carried-forward recent load stays usable after the last real reading. */
const RUNWAY_LOAD_CARRY_MAX_MS = 2 * 60 * 60 * 1000;

// v0.60.0 — asymmetric hysteresis on the to-EMPTY → 999 sentinel transition only.
// A finite empty-crossing sits at the far edge of the 24h horizon, so minute-to-
// minute load/PV jitter tips it across the boundary ~30×/window, churning the
// recorder + any history UI. Latch the last finite hoursToEmpty for N consecutive
// no-crossing recomputes before releasing to "no depletion". ONLY damps the
// optimistic (finite→none) direction — a real depletion (none→finite) is published
// immediately, so this can never delay a depletion warning.
const RUNWAY_EMPTY_CLEAR_SAMPLES = Math.max(1, Math.round(Number(process.env.RUNWAY_EMPTY_CLEAR_SAMPLES ?? 3)));
const runwayEmptyState: { streak: number; lastFinite: number | null } = { streak: 0, lastFinite: null };

/** v0.60.0 — asymmetric hysteresis on the to-EMPTY → "no depletion" transition.
 *  A finite crossing publishes immediately + arms the latch; the optimistic
 *  finite→none direction holds the last finite reading and releases to null only on
 *  the `clearSamples`-th consecutive no-crossing recompute (i.e. holds through the
 *  first clearSamples-1, clears on the clearSamples-th). ONLY damps the optimistic
 *  direction — a real depletion (none→finite) is published immediately, so this can
 *  never delay a depletion warning. Mutates `state`. Pure + exported for tests. */
export function applyEmptyHysteresis(
  hoursToEmpty: number | null,
  state: { streak: number; lastFinite: number | null },
  clearSamples = RUNWAY_EMPTY_CLEAR_SAMPLES,
): number | null {
  if (hoursToEmpty != null) { state.streak = 0; state.lastFinite = hoursToEmpty; return hoursToEmpty; }
  if (state.lastFinite != null) {
    if (++state.streak < clearSamples) return state.lastFinite; // hold
    state.lastFinite = null; // streak satisfied → release to the sentinel
  }
  return null;
}

/** Test/bench seam. NOTE: resets the state in THIS module instance only — effective
 *  for unit tests that call computeRunway (or applyEmptyHysteresis) directly. In
 *  production computeRunway runs in the analytics WORKER thread, which holds its own
 *  module copy of runwayEmptyState/runwayCache; this main-thread reset does not touch
 *  it (a worker respawn would reset the worker's copy, harmlessly releasing any hold). */
export function resetRunwayCache(): void { runwayCache = null; runwayBasisKind = null; runwayLoadMeasuredAtMs = null; runwayCarriedLoadW = null; runwayEmptyState.streak = 0; runwayEmptyState.lastFinite = null; }

const emptyRunway = (now: number, reason: string, extra: Partial<RunwayProjection> = {}): RunwayProjection => ({
  generatedAt: now,
  backupRemainingKwh: null,
  backupReserveKwh: null,
  backupFullKwh: null,
  recentLoadWatts: 0,
  hoursToReserve: null,
  hoursToEmpty: null,
  reserveAtMs: null,
  emptyAtMs: null,
  forecastPvUsedKwh: 0,
  loadHorizonKwh: 0,
  horizonHours: 0,
  unavailable: reason,
  loadModelDegraded: false,
  troughKwh: null,
  troughAtMs: null,
  endKwh: null,
  recentLoadBasis: null,
  capacityScale: null,
  capacityBasis: null,
  overheadW: null,
  drainEfficiency: null,
  ...extra,
});

/** v0.15.11 — sentinel hours for a runway sensor that is HEALTHY but projects NO
 *  depletion within the horizon (net-charging / sunny forecast). hoursToReserve/
 *  Empty are legitimately null there, but publishing bare null makes HA render
 *  'unknown' — indistinguishable from a telemetry outage on an islanded home.
 *  Publish a large finite sentinel for the healthy-no-depletion case so 'unknown'
 *  uniquely means data-loss; automations comparing `runway < threshold` still
 *  correctly read "plenty of runway". When the projection is genuinely
 *  unavailable (no data), keep null so HA shows unknown. */
export const RUNWAY_NO_DEPLETION_SENTINEL_H = 999;
export function runwayHoursForPublish(
  hours: number | null,
  unavailable: string | null,
): number | null {
  if (hours != null) return hours;
  return unavailable == null ? RUNWAY_NO_DEPLETION_SENTINEL_H : null;
}

/** Project hour-by-hour: backup state ± (forecast PV − recent load) per hour;
 *  record when the trajectory crosses the reserve floor and zero. */
export function computeRunway(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  forecast: DayForecast | null,
): RunwayProjection {
  // v1.220.0 — and on the same solar series: after a refusal the longer figure is not served for the rest of its minute.
  const basisId = alarmBasisId(forecast);
  if (runwayCache && runwayCache.basisId === basisId && Date.now() - runwayCache.ts < RUNWAY_TTL_MS) return runwayCache.value;
  const now = Date.now();
  const shp2 = findShp2(devices);
  if (!shp2 || shp2.projection.backupRemainWh == null || shp2.projection.backupFullCapWh == null) {
    return emptyRunway(now, 'SHP2 backup-pool capacity not yet reported');
  }

  // v1.187.19 — the pool's energy on the packs' MEASURED basis. The panel converts its percent
  // (a fraction of the BMS full-charge capacity) to energy against NAMEPLATE; capacityScale
  // corrects both figures (the percent is unchanged), and the reserve below follows full.
  // Evaluated from this same `devices` object, synchronously.
  const basis = runwayEnergyBasis(devices, shp2, now);
  const backupRemainingKwh = (shp2.projection.backupRemainWh * basis.capacityScale) / 1000;
  const backupFullKwh = (shp2.projection.backupFullCapWh * basis.capacityScale) / 1000;
  const basisFields = {
    capacityScale: Math.round(basis.capacityScale * 10_000) / 10_000, capacityBasis: basis.capacityBasis, overheadW: Math.round(basis.overheadW),
    drainEfficiency: runwayDrainEfficiencyShown(),
  };
  // v1.115.0 — the OWNER's floor, not the device's current instruction. While
  // the night-charge actuator holds the reserve at 50 the device reports 50,
  // and reading it here manufactured an "AT RESERVE FLOOR" posture for the
  // whole charge window, every night. Same fact v1.113.0 gave the below-reserve
  // alert, now shared (ownerReserveFloorPct); falls back to the live value.
  const reservePct = getOwnerReserveFloorPct() ?? shp2.projection.backupReserveSoc ?? RESERVE_FALLBACK_PCT;
  const backupReserveKwh = (backupFullKwh * reservePct) / 100;

  // Recent load — average SHP2 panel_load over the last hour. (Loads wired
  // directly to a DPU AC outlet bypass SHP2 and won't appear here; on this
  // setup that's just the EVSE on Core 4, which only runs occasionally.)
  const loadPts = recorder.query(shp2.sn, 'panel_load', now - RUNWAY_LOAD_WINDOW_MS, now);
  let loadAvgWatts: number;
  let recentLoadBasis: RunwayProjection['recentLoadBasis'] = 'hour-mean';
  if (loadPts.length > 0) runwayLoadMeasuredAtMs = Math.max(runwayLoadMeasuredAtMs ?? 0, loadPts[loadPts.length - 1].ts);
  if (loadPts.length >= 2) {
    loadAvgWatts = loadPts.reduce((s, p) => s + p.value, 0) / loadPts.length;
  } else {
    // v0.15.8/v0.15.11 — a sparse post-restart recorder window (< 2 persisted
    // panel_load samples in the last hour) used to return emptyRunway → the
    // runway sensors went null → HA 'unknown' → (after the 120 s expire_after)
    // 'unavailable', flapping for ~1 h while the window refilled. On an islanded
    // home that masquerades as a telemetry outage. Fall back, in order, to: the
    // LIVE SHP2 panel load (sum of circuit watts, available from MQTT
    // immediately), a single recent recorded sample, or the last good
    // recentLoadWatts — so the sensors stay numeric. Only give up if none exists.
    // v1.195.0 — the live channel sum is a reading only while the recorder's own gate would write
    // the panel now (heldSamples.ts projectionRecordable: content within RECORD_FRESH_MS, and a
    // cloud-shadow latch clear or a new body). Since v1.188.1 a HELD panel writes no rows, so a
    // hold empties this hour's window and lands here — and this rung summed the held circuits as
    // the live load and re-stamped the carry clock on every compute, for as long as the hold
    // lasted: circuits held at 9 kW projected the reserve floor in 2.8 h on a 2.4 kW house (a false
    // high), circuits held at 600 W hid a 6 kW draw (low instead of medium), and the v1.175.0 carry
    // limit never came due. A held panel's circuits neither stand in for the load nor extend the
    // carry: the hour's last recorded load is carried for up to RUNWAY_LOAD_CARRY_MAX_MS, then the
    // runway reads unavailable until the panel reports again.
    const liveLoadWatts = projectionRecordable(shp2, now)
      ? (shp2.projection.circuits ?? []).reduce((s, c) => s + (c.watts ?? 0), 0)
      : 0;
    if (liveLoadWatts > 0) runwayLoadMeasuredAtMs = now;
    // v1.175.0 — the carried-forward value only while a real reading is recent enough.
    const carryOk = runwayLoadMeasuredAtMs != null && now - runwayLoadMeasuredAtMs <= RUNWAY_LOAD_CARRY_MAX_MS;
    const fallback =
      liveLoadWatts > 0 ? liveLoadWatts
        : loadPts.length === 1 ? loadPts[0].value
          : carryOk && (runwayCarriedLoadW ?? 0) > 0 ? runwayCarriedLoadW!
            : null;
    if (fallback == null || !Number.isFinite(fallback) || fallback <= 0) {
      return emptyRunway(now, 'panel-load history insufficient — wait a few minutes', {
        backupRemainingKwh: round2(backupRemainingKwh),
        backupReserveKwh: round2(backupReserveKwh),
        backupFullKwh: round2(backupFullKwh),
        ...basisFields,
      });
    }
    loadAvgWatts = fallback;
    recentLoadBasis = liveLoadWatts > 0 ? 'live' : loadPts.length === 1 ? 'single-sample' : 'carried';
  }

  // ★★ ALARM-SAFETY INVARIANT (v0.78.0, v1.220.0) — DO NOT VIOLATE. The runway depletion sim
  // (hoursToReserve / hoursToEmpty → runwayAlarm.classifyRunway) reads ONE solar series:
  // pvByHour reads exclusively forecast.hours[h].forecastPvW. getDayForecast builds it from the
  // panel-wired Cores the add-on has read since it started; since v1.220.0 the 'runway' report hands
  // in alarmDayForecast's copy, whose hours are the panel's MEASURED readings of a dark Core's
  // slot once the night plan's checks accept them (its safety rules are listed there), and the
  // Cores' own series otherwise. The RESTORED display basis of v0.78.0
  // (forecast.forecastPvWhNext24Display / typicalPvWhPerDayDisplay / restoredSolarModel) is a
  // dark Core's OLD records with nothing measured since. A higher PV input lengthens runway
  // (fewer deficit hours ⇒ later/never reserve+empty crossings), so wiring restored /
  // estimated / scaled PV in here would UNDER-ALARM during a wedge — exactly the failure this
  // split prevents. NEVER read a *Display field or restoredSolarModel below. See runwayPvBasisGuard.test.ts, which pins that computeRunway
  // is byte-identical before/after the display restore and monotonic in forecastPvW.
  // v1.195.0 — nor the per-hour restored series the forecast card shows (hoursDisplay,
  // minProjectedSocDisplay, restoredCoreCount): forecastDisplayBasis.test.ts pins that too.
  const pvByHour: number[] = [];
  const loadByHour: number[] = [];
  if (forecast) {
    for (const h of forecast.hours.slice(0, RUNWAY_HORIZON_HOURS)) {
      pvByHour.push((h.forecastPvW ?? 0) / 1000);
      // v0.14.0 — drive the depletion sim with the forecast's per-hour load curve
      // (the same diurnal / day-of-week shape getDayForecast feeds into
      // projectedSocPct) instead of a single flat trailing-hour average. The
      // trailing average over-weights transient bursts (a recent EVSE/AC spike can
      // make it ~2× the real draw), which produced an alarming hoursToEmpty that
      // flatly contradicted the forecast's own never-empty projection for the same
      // horizon. Fall back to the trailing-hour average only when a forecast hour
      // carries no modelled load.
      // v0.15.21 — strip the PREDICTED-EV layer from the alarm path. The forecast
      // folds computeEvWindowPrediction's speculative sessions into forecastLoadW
      // (right for the planning/SoC view) — but this sim treated "the car usually
      // charges tonight" as certain load, roughly DOUBLING the modelled draw on
      // nights the EV never plugged in (observed live Jun 12 02:18Z: base ~5 kW +
      // predicted EV ~6.9 kW → a false red voice alarm to the household). If the
      // car IS charging, the observed-load anchor below carries the real draw and
      // the 60 s recompute keeps it current; depletion ALARMS stay evidence-based.
      loadByHour.push(
        (Number.isFinite(h.forecastLoadW)
          ? Math.max(0, h.forecastLoadW - (h.predictedEvLoadW ?? 0))
          : loadAvgWatts) / 1000,
      );
    }
  }
  while (pvByHour.length < RUNWAY_HORIZON_HOURS) pvByHour.push(0);
  while (loadByHour.length < RUNWAY_HORIZON_HOURS) loadByHour.push(loadAvgWatts / 1000);

  const loadAvgKw = loadAvgWatts / 1000;

  // v0.15.21 — degenerate-curve guard. A post-boot analytics worker can race
  // the recorder and build the day forecast from ZERO panel_load rows: every
  // forecastLoadW comes back a finite 0, the sim trusts "the house draws 0 W",
  // and the projection publishes the healthy-no-depletion sentinel during a
  // genuine overnight deficit (observed live: 999 for 35–90 min after each
  // restart while the pool fell ~5 %/h, with only the 4 blended anchor hours
  // carrying any load). No real occupied home averages < 50 W — treat such a
  // curve as data failure and run the whole horizon on the observed load.
  const curveMeanKw = loadByHour.reduce((a, b) => a + b, 0) / loadByHour.length;
  const loadModelDegraded = curveMeanKw < LOAD_CURVE_MIN_PLAUSIBLE_KW;
  if (loadModelDegraded) loadByHour.fill(loadAvgKw);

  // v0.15.17 — anchor the sim's near-term hours to the OBSERVED load. The
  // day-of-week curve (v0.14.0) prevents transient-spike alarmism, but it also
  // let the sim ignore a SUSTAINED real load far above the modelled curve:
  // observed live (Jun 10, June-heat evening) the house drew 5–9 kW against a
  // ~3 kW modelled hour, and a post-restart recompute flipped "reserve in 6 h"
  // to "no depletion in horizon" — muting the escalating runway alarms while
  // the pool fell ~5 %/h. Each of the first RUNWAY_BLEND_HOURS takes at least
  // a decaying blend of the observed average into the curve (max(), so a
  // lighter-than-modelled day never becomes MORE optimistic, and a brief
  // burst still cannot dominate the far horizon — it decays out by hour 4).
  for (let h = 0; h < RUNWAY_BLEND_HOURS && h < loadByHour.length; h++) {
    const w = 1 - h / RUNWAY_BLEND_HOURS; // 1, .75, .5, .25
    loadByHour[h] = Math.max(loadByHour[h], loadAvgKw * w + loadByHour[h] * (1 - w));
  }

  let stateKwh = backupRemainingKwh;
  // v1.177.0 — the trajectory's lowest point (reporting only). Starts at the pool NOW: a
  // pool that only rises has its minimum at the start.
  let troughKwh = backupRemainingKwh;
  let troughH = 0;
  let hoursToReserve: number | null = null;
  let hoursToEmpty: number | null = null;
  let totalForecastPv = 0;
  let totalLoad = 0;
  for (let h = 0; h < RUNWAY_HORIZON_HOURS; h++) {
    const pvKwh = pvByHour[h];
    const loadKwhPerHour = loadByHour[h];
    totalForecastPv += pvKwh;
    totalLoad += loadKwhPerHour;
    // v1.26.0 — DC-bus pool-drain accounting. PV enters the DC bus at ~unity
    // (MPPT); the AC home load is pulled through the inverter at 1/η_dis; so the
    // pool changes by pv − load/η each hour (a deficit drains faster, a surplus
    // charges by the DC residual after serving load). NOT (pv−load)/η — that
    // wrongly divides the PV credit by η too and stays optimistic whenever pv>0
    // (e.g. pv==load must still drain at load·(1−1/η)). `totalLoad`/`totalForecastPv`
    // above stay RAW (reporting basis). delta ≤ the pre-v1.26 unity delta for all
    // pv,load ⇒ runway only ever shortens; ∂delta/∂pv = 1 ⇒ monotonic in
    // forecastPvW (the runwayPvBasisGuard invariant holds).
    // v1.187.19 — the load is drawn through runwayDrainW: load/η plus the Cores' fixed
    // overhead, never less than load/η, in every hour (the overhead runs whether or not the
    // sun is up; measured in PV-surplus hours too). Still ≤ the unity delta and ∂/∂pv = 1.
    // v1.194.0 — a SURPLUS hour charges the cells through the charge leg: the DC residual ×
    // RUNWAY_CHARGE_EFFICIENCY (chargeLegStep), not in full. A deficit hour is unchanged. Still ≤ the
    // unity delta, and ∂/∂pv is 1 on a deficit hour and η_c on a surplus one — still monotone in
    // forecastPvW. The crossing interpolation below reads only a negative delta, which this leaves as it was.
    const delta = chargeLegStep(pvKwh - runwayDrainW(loadKwhPerHour * 1000, basis.overheadW) / 1000, RUNWAY_CHARGE_EFFICIENCY);
    const nextState = stateKwh + delta;
    if (hoursToReserve == null && stateKwh > backupReserveKwh && nextState <= backupReserveKwh) {
      const frac = delta < 0 ? (stateKwh - backupReserveKwh) / -delta : 1;
      hoursToReserve = h + Math.min(1, Math.max(0, frac));
    }
    if (hoursToEmpty == null && stateKwh > 0 && nextState <= 0) {
      const frac = delta < 0 ? stateKwh / -delta : 1;
      hoursToEmpty = h + Math.min(1, Math.max(0, frac));
    }
    // v1.32.0 (cross-model review) — cap the pool at physical capacity, matching
    // the sibling integrator (getDayForecast, line ~1757). Without the cap a long
    // PV-surplus stretch banked phantom above-capacity energy that then extended
    // the later drain — optimistic. The clamp can only SHORTEN runway.
    stateKwh = Math.max(0, Math.min(backupFullKwh, nextState));
    if (stateKwh < troughKwh) {
      troughKwh = stateKwh;
      // An empty pool reaches its minimum at the fractional crossing inside this hour, the
      // same instant emptyAtMs reports — not at the hour's end, up to an hour later.
      troughH = stateKwh === 0 && hoursToEmpty != null ? hoursToEmpty : h + 1;
    }
  }

  // v0.60.0 — asymmetric hysteresis (this point is only reached on a HEALTHY
  // compute; the unavailable cases early-return via emptyRunway before here, so a
  // real outage publishes null immediately and never latches). A briefly-held stale
  // finite is pessimistic (over-warns), never optimistic.
  // v1.187.10 — not on a pending home basis: a to-empty crossing computed with the pending Cores'
  // PV missing armed the latch, and coherentRunwayPair then clamped the next complete compute's
  // reserve crossing to it (2026-10-03 12:09:38: both read 15.9 h). Neither read nor written.
  const basisPending = homeBasisPending(devices, now) || forecast?.homeBasisPending === true;
  // v1.220.0 — nor carried from the Cores' series to the panel's: a to-empty crossing computed with no solar would be held for
  // the next computes and pull their reserve crossing down to it, a runway neither series projects. Not the other way round.
  if (!basisPending) {
    const kind = forecast?.alarmSolar?.basis ?? 'cores';
    if (kind === 'panel' && runwayBasisKind === 'cores') { runwayEmptyState.streak = 0; runwayEmptyState.lastFinite = null; }
    runwayBasisKind = kind;
  }
  const pubHoursToEmpty = basisPending ? hoursToEmpty : applyEmptyHysteresis(hoursToEmpty, runwayEmptyState);

  // v1.129.0 — enforce the ordering invariant before publishing. The pool drains
  // THROUGH the reserve floor on its way to empty, so "empty 1 h / reserve 20.5 h"
  // (observed 2026-08-05) cannot both be true above the floor. See
  // coherentRunwayPair: below the floor the pair is legitimate and untouched, and
  // the repair only ever SHORTENS the runway.
  const belowFloorNow = backupReserveKwh > 0 && backupRemainingKwh <= backupReserveKwh;
  const coherent = coherentRunwayPair({
    hoursToReserve, hoursToEmpty: pubHoursToEmpty, belowFloor: belowFloorNow,
  });
  // NOTE: no logger is in scope here (computeRunway is pure over its inputs); the
  // clamp is instead surfaced on the projection itself as `runwayPairClamped`, so
  // it is visible in /api/runway rather than only in a log line.

  const value: RunwayProjection = {
    generatedAt: now,
    backupRemainingKwh: round2(backupRemainingKwh),
    backupReserveKwh: round2(backupReserveKwh),
    backupFullKwh: round2(backupFullKwh),
    recentLoadWatts: Math.round(loadAvgWatts),
    hoursToReserve: coherent.hoursToReserve != null ? round1(coherent.hoursToReserve) : null,
    hoursToEmpty: pubHoursToEmpty != null ? round1(pubHoursToEmpty) : null,
    reserveAtMs: coherent.hoursToReserve != null ? Math.round(now + coherent.hoursToReserve * 3_600_000) : null,
    emptyAtMs: pubHoursToEmpty != null ? Math.round(now + pubHoursToEmpty * 3_600_000) : null,
    forecastPvUsedKwh: round2(totalForecastPv),
    loadHorizonKwh: round2(totalLoad),
    horizonHours: RUNWAY_HORIZON_HOURS,
    runwayPairClamped: coherent.clamped || undefined,
    unavailable: null,
    loadModelDegraded,
    troughKwh: round2(troughKwh),
    troughAtMs: Math.round(now + troughH * 3_600_000),
    endKwh: round2(stateKwh),
    recentLoadBasis,
    ...basisFields,
    ...(basisPending ? { basisPending: true } : {}),
    ...(forecast?.alarmSolar ? { alarmSolar: forecast.alarmSolar } : {}),
  };
  // v1.187.18 — the load to carry, from every compute (a pending one too: the panel's load does
  // not depend on which Cores have projected). Never cleared by a basis reset.
  runwayCarriedLoadW = value.recentLoadWatts;
  // v1.187.10 — a pending-basis runway is not cached: the next request recomputes on the map
  // its Cores have since joined, instead of serving these figures for RUNWAY_TTL_MS.
  if (!basisPending && cacheWritable()) runwayCache = { ts: now, basisId, value };
  return value;
}

/* ===================================================================
 * Round-trip efficiency — energy retrieved from packs ÷ energy stored
 * into packs, over a rolling 7-day window. Healthy LFP ≈ 95–97 %; a
 * slow drift down is the cleanest "the whole stack is aging" signal.
 * Uses per-pack input/output integrals so PV-direct passthrough doesn't
 * contaminate the ratio. Cached ~5 min.
 * =================================================================== */

// v0.9.82 — 15 min (was 5). The cache-warmer staggers the heavy recomputes
// (this + self-consumption + tariff) one group per 4-min cycle, so each
// refreshes every ~12 min; a 15-min TTL keeps that inside the window (no
// v0.9.11 cold window) while letting the warmer recompute it on only 1 in 3
// cycles instead of every cycle. RTE is a 7-day rolling aggregate feeding an
// HA sensor — 15-min freshness is ample.
const RTE_TTL_MS = 15 * 60 * 1000;
// v0.65.0 - extended-lookback window for the RTE backstop. When the primary round-trip
// window has NO balanced day (a sustained net-discharge drawdown - every day's
// discharge/charge ratio falls outside the [0.80, 1.05] band), the gated aggregate is
// null and the sensor would read 'unknown' while the home is plainly still cycling.
// Rather than fabricate a number, the lookback EXTENDS to this many days and reports RTE
// from the most recent REAL balanced cycles (stateless, honest, never >100%, self-heals
// the instant a balanced day re-enters the primary window). Only the degenerate path
// pays the heavier query, and that wide pass uses coarser buckets.
const RTE_EXTENDED_WINDOW_DAYS = Math.max(7, Math.round(Number(process.env.RTE_EXTENDED_WINDOW_DAYS ?? 30)));

export interface RoundTripDay {
  date: string;
  chargedKwh: number;
  dischargedKwh: number;
  efficiencyPct: number | null;
}

export interface RoundTripEfficiency {
  generatedAt: number;
  windowDays: number;
  daysWithData: number;
  totalChargedKwh: number;
  totalDischargedKwh: number;
  efficiencyPct: number | null;
  perDay: RoundTripDay[];
}

let rteCache: { ts: number; key: string; value: RoundTripEfficiency } | null = null;

export function computeRoundTripEfficiency(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  windowDays = 7,
): RoundTripEfficiency {
  const key = `d${windowDays}`;
  if (rteCache && rteCache.key === key && Date.now() - rteCache.ts < RTE_TTL_MS) return rteCache.value;
  const now = Date.now();
  const todayStart = startOfLocalDayMs();
  const dpus = allDpus(devices);

  const localDateStr = (ms: number): string => siteYmd(ms);

  // v0.9.29 — query each metric ONCE for the full window instead of
  // windowDays separate per-day queries. Before this change, RTE made
  // (windowDays × dpus × packs × 2) = 280 SQL round-trips per cycle on a
  // typical fleet; now it makes (dpus × packs × 2) = 40 round-trips and
  // does the per-day bucketing in JS off the already-fetched bucket
  // points. `integrateWh` is happy to be called repeatedly on the same
  // input with different (sinceMs, untilMs) windows — it filters
  // internally and picks up the right "lastBefore" sample for each day,
  // which actually improves accuracy at day boundaries vs the old per-day
  // query path (where lastBefore couldn't see across the boundary).
  const fullStart = siteShiftDaysMs(todayStart, -(windowDays - 1));
  const fullEnd = now;
  // For each (sn, pack), pull in + out series once at 60 s bucketing.
  // batched queryMulti: one SQL call returns both metrics for the pack.
  // v0.9.76 — RTE is "the home's battery round-trip efficiency". Spare
  // cores cycle differently (storage SoC, bench top-ups) and contaminate
  // both numerator and discharge denominator. Pre-fix: 88.8 % live;
  // healthy band per the header comment is 95-97 %.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  const packSeries = new Map<string, { in: Array<{ ts: number; value: number }>; out: Array<{ ts: number; value: number }> }>();
  for (const d of homeDpus) {
    const metricsNeeded: string[] = [];
    for (const pk of d.projection.packs) {
      metricsNeeded.push(`pack${pk.num}_in`, `pack${pk.num}_out`);
    }
    // v0.65.0 - coarser buckets for the wide extended-lookback pass (5x less data to
    // integrate); the primary <=10-day pass keeps 60 s resolution so the per-day
    // coverage gate is unchanged. Daily balanced-day detection is robust to 300 s buckets.
    const byMetric = recorder.queryMulti(d.sn, metricsNeeded, fullStart, fullEnd, windowDays > 10 ? 300 : 60);
    for (const pk of d.projection.packs) {
      packSeries.set(`${d.sn}|${pk.num}`, {
        in: byMetric.get(`pack${pk.num}_in`) ?? [],
        out: byMetric.get(`pack${pk.num}_out`) ?? [],
      });
    }
  }

  // v0.13.3 — RTE per-day gated on ABSOLUTE energy (chargedKwh>0.5), not on
  // coverage. On a partial-boot day (~49 min of data) a residual sample paired
  // with a tiny charge integral produced a discharge/charge ratio of a
  // physically impossible 130.8%, which then poisoned the aggregate so it
  // disagreed with self-consumption (discharge 298.88 vs 336.25 kWh). Fix: gate
  // each day on integrateWh COVERAGE — the fraction of the day we actually had
  // samples to integrate. The pre-fetched packSeries already anchors interior
  // midnights (integrateWh's lastBefore sample lives inside the [fullStart,
  // fullEnd] slice), so the only day the boot partial can skew is the one whose
  // coverage is <50%; excluding it from per-day efficiencyPct AND from the
  // aggregate totals lands RTE back in the credible ~93-96% band and brings it
  // into agreement with self-consumption (which integrates the same packs over
  // the same days). The coverage of the charge series stands in for the pair —
  // in/out share the DPU poll cadence, so they gain/lose coverage together.
  const RTE_MIN_DAY_COVERAGE = 0.5; // need ≥50% of the day measured to trust the ratio
  // v0.14.1 — RTE is only meaningful on days that are an actual round trip (the
  // pool returns near its starting SoC). On a net-charge / bulk-fill day the pool
  // ends much higher than it started, so dischargedKwh << chargedKwh and the
  // ratio (e.g. 25/72 = 35%) isn't an efficiency at all — it just measures how
  // much of the day's charge stayed in the battery. Including those days dragged
  // the headline to ~80% vs the ~95–96% the balanced days actually show. A
  // genuine LFP round trip lands at ~0.95 (discharge ≈ charge − losses); require
  // the day's discharge/charge ratio to sit in a plausible round-trip band before
  // it counts toward the per-day number or the aggregate. Net-fill (<0.80) and
  // net-drain / anomalous (>1.05) days are excluded from the efficiency (they're
  // still listed with their charged/discharged kWh, just no efficiencyPct).
  const RTE_ROUNDTRIP_MIN_FRAC = 0.8;
  const RTE_ROUNDTRIP_MAX_FRAC = 1.05;
  const perDay: RoundTripDay[] = [];
  let totalCharged = 0;
  let totalDischarged = 0;
  const packCount = homeDpus.reduce((n, d) => n + d.projection.packs.length, 0);
  for (let i = windowDays - 1; i >= 0; i--) {
    const dayStart = siteShiftDaysMs(todayStart, -i);
    const dayEnd = i === 0 ? now : siteShiftDaysMs(dayStart, 1);
    let chargedKwh = 0;
    let dischargedKwh = 0;
    let coverageMsSum = 0;
    const dayMs = Math.max(1, dayEnd - dayStart);
    for (const d of homeDpus) {
      for (const pk of d.projection.packs) {
        const s = packSeries.get(`${d.sn}|${pk.num}`);
        if (!s) continue;
        const inR = integrateWh(s.in, dayStart, dayEnd);
        chargedKwh += inR.wh / 1000;
        dischargedKwh += integrateWh(s.out, dayStart, dayEnd).wh / 1000;
        coverageMsSum += inR.coverageMs;
      }
    }
    // Average coverage across packs (each pack's charge series spans the day).
    const coverage = packCount > 0 ? coverageMsSum / (packCount * dayMs) : 0;
    const sufficient = coverage >= RTE_MIN_DAY_COVERAGE;
    // v0.14.1 — only genuine round-trip days count toward the efficiency.
    const ratio = chargedKwh > 0.5 ? dischargedKwh / chargedKwh : null;
    const roundTrip =
      ratio != null && ratio >= RTE_ROUNDTRIP_MIN_FRAC && ratio <= RTE_ROUNDTRIP_MAX_FRAC;
    const include = sufficient && roundTrip;
    if (include) {
      totalCharged += chargedKwh;
      totalDischarged += dischargedKwh;
    }
    // v0.44.0 — clamp the SURFACED per-day efficiency to ≤100%. The integration
    // (trapezoidal `integrateWh`, with the day boundary SHARED as a sample
    // endpoint — verified no interval is double-counted across the inclusive
    // [dayStart, dayEnd] bounds) is correct, but the round-trip band above
    // intentionally admits days up to RTE_ROUNDTRIP_MAX_FRAC (1.05) so a genuine
    // round trip whose last charge/discharge interval is still in-flight at the
    // window edge isn't discarded. You can't get more energy OUT of a battery
    // than you put IN, so the published number must never exceed 100%: clamp it
    // here (and on the aggregate below). This is a display backstop on top of a
    // correct integral — `ratio` can legitimately sit a hair over 1.0 from a
    // partial edge interval; we report 100.0, not the impossible 103%.
    const dayEff = include ? Math.min(100, ratio! * 100) : null;
    perDay.push({
      date: localDateStr(dayStart),
      chargedKwh: round2(chargedKwh),
      dischargedKwh: round2(dischargedKwh),
      efficiencyPct: dayEff != null ? Math.round(dayEff * 10) / 10 : null,
    });
  }
  // v0.44.0 — aggregate RTE = energy_out / energy_in over the window, in (0,100]%.
  // Guard zero/near-zero charge → null (never Infinity/NaN), and clamp ≤100% for
  // the same reason as the per-day value: the summed per-day ratios (each in the
  // 0.8..1.05 band) can roll up just over unity, which is physically impossible
  // to PUBLISH. The integration fix isn't needed here (it was already correct);
  // this clamp is the legitimate backstop for the in-flight-edge-interval case.
  const effPct =
    totalCharged > 1 ? Math.min(100, (totalDischarged / totalCharged) * 100) : null;
  const value: RoundTripEfficiency = {
    generatedAt: now,
    windowDays,
    daysWithData: perDay.filter((d) => d.efficiencyPct != null).length,
    totalChargedKwh: round2(totalCharged),
    totalDischargedKwh: round2(totalDischarged),
    efficiencyPct: effPct != null ? Math.round(effPct * 10) / 10 : null,
    perDay,
  };
  // v0.65.0 - extended-lookback backstop. If the primary window found NO balanced
  // round-trip day (effPct null - typically a sustained net-discharge drawdown where
  // every day's discharge/charge ratio left the [0.80, 1.05] band), re-run over a wider
  // window and report the most recent REAL balanced cycles instead of going 'unknown'.
  // Stateless and honest: only genuine balanced-day ratios are ever published (<=100%),
  // and if even the wide window has none (a very long drawdown / fresh install) we keep
  // the honest null. The wider call self-terminates (its windowDays == EXTENDED is not
  // < EXTENDED, so no further recursion) and uses coarser buckets.
  let out = value;
  if (out.efficiencyPct == null && windowDays < RTE_EXTENDED_WINDOW_DAYS) {
    const extended = computeRoundTripEfficiency(devices, recorder, RTE_EXTENDED_WINDOW_DAYS);
    if (extended.efficiencyPct != null) out = extended;
  }
  if (dpus.length > 0 && cacheWritable()) rteCache = { ts: now, key, value: out };
  return out;
}

/* ===================================================================
 * Shade event detection (v0.7.5).
 *
 * The learned GHI→PV model says "this hour, with this much sun, the
 * array should produce X". A shaded panel doesn't break that — it
 * just contributes a recurring shortfall at the same hour-of-day,
 * every day, regardless of cloud cover. We scan clear-sky hours (low
 * cloud, real GHI) across history, compute predicted vs actual per
 * hour-of-day, and flag any hour whose median shortfall sits past a
 * threshold AND has accumulated over many days — that's a physical
 * obstruction, not weather variance.
 *
 * Cached 30 min. Fleet-level (combined PV) since per-DPU shade is the
 * province of computeStringMismatch.
 * =================================================================== */

const SHADE_TTL_MS = 30 * 60 * 1000;
const SHADE_MIN_CLEAR_DAYS = 5;
const SHADE_DROP_THRESHOLD = 0.18;   // ≥ 18% under model = "shaded"
const SHADE_OBSERVE_HISTORY_MS = 45 * 24 * 60 * 60 * 1000;

export interface ShadeHour {
  hour: number;             // 0-23 in the site zone (siteHour)
  observedW: number;        // median observed PV across clear-sky days
  expectedW: number;        // median predicted PV across the same days
  shortfallPct: number;     // (expected − observed) / expected × 100
  clearDays: number;        // distinct clear-sky days contributing
}

export interface ShadeReport {
  generatedAt: number;
  // v0.13.3 — disambiguate "no shade found" from "couldn't look". An empty
  // hours[] with status 'healthy' means we had enough clear-sky history and
  // found no obstructed hour (the normal, good outcome). status
  // 'insufficient-data' means we bailed before the analysis (no DPUs, no
  // weather, or too few clear-sky days) — the empty list says nothing about
  // shade. UI should read 'healthy' as a green check, not a broken engine.
  status: 'healthy' | 'insufficient-data';
  hours: ShadeHour[];
  estTotalKwhPerYear: number;  // rough annualised shortfall summed across shaded hours
}

let shadeCache: { ts: number; value: ShadeReport } | null = null;

// v0.93.0 (audit #9) — shade shortfall + kWh/yr rebuilt PER-CORE, mirroring
// fleetSoilingFromDevices. The pre-v0.63.0 path summed every home Core's pv_total
// into ONE fleetPvByEpoch and built BOTH the p90 clean-day refCoeff AND the observed
// shortfall from that sum — the exact coverage-deflation the v0.63.0 soiling comment
// warns about: a wedged Core's missing clear hour makes the fleet sum drop ~1/N but
// stay positive, so the hour is NOT discarded (as computeSoiling's coeff<=0 filter
// would per-Core) — it is merely counted ~1/N short and reads as a phantom fleet-wide
// 58-91% "shortfall" (bogus kWh/yr) while every array was really fine. Deriving the
// shortfall PER-CORE (each Core's own p90 refCoeff vs its own observed) makes each
// Core's zero/gap hour drop out of its OWN p90 reference (its observed pairs keep it),
// so it can't deflate anyone else's.
//
// Fleet aggregation, per hour-of-day:
//   - shortfallPct = MEDIAN of the per-Core shortfalls (real shade dims arrays
//     roughly uniformly and shows up per-Core; one Core's gap can't move the median),
//     gated >= SHADE_DROP_THRESHOLD like the old fleet path.
//   - expectedW / observedW = SUM across the contributing Cores, so the DISPLAYED
//     watts stay whole-fleet-scale (same units the old output carried).
//   - clearDays = min across contributing Cores (the honest floor).
//   - estTotalKwhPerYear = SUM of each Core's OWN annual shortfall over its OWN
//     shaded hours — fleet-scale kWh, each Core self-consistent, no cross-Core
//     deflation. Diagnostic/UI only; no alarm consumer. Pure + exported for tests.
interface CoreShadeAgg { shortfall: number; observed: number; expected: number; days: number }
export function shadeHoursFromCorePvMaps(
  homeCorePvMaps: ReadonlyArray<Map<number, number>>,
  wxByHourEpoch: Map<number, WeatherHour>,
): { hours: ShadeHour[]; estTotalKwhPerYear: number } {
  // Per-Core shortfall by hour-of-day, plus each Core's own annual kWh shortfall.
  const perCoreHourShortfall: Array<Map<number, CoreShadeAgg>> = [];
  let annualKwhShortfall = 0;
  for (const pvByEpoch of homeCorePvMaps) {
    const byHour: Array<Array<{ predicted: number; observed: number; day: string }>> =
      Array.from({ length: 24 }, () => []);
    // This Core's own p90 clean-day refCoeff per hour-of-day. Built ONLY from this
    // Core's clear hours (coeff>0 there by construction), so a missing/zero hour is
    // simply absent — it can't deflate the reference the way a fleet sum's still-
    // positive short hour does.
    const clearByHour = new Map<number, number[]>();
    for (const [he, pv] of pvByEpoch) {
      const wx = wxByHourEpoch.get(he);
      if (!wx || wx.cloudCoverPct > 20 || wx.radiationWm2 < 200) continue;
      const coeff = pv / wx.radiationWm2;
      if (!Number.isFinite(coeff) || coeff <= 0) continue; // drop this Core's gap hour
      const hod = siteHour(he * 3_600_000);
      const arr = clearByHour.get(hod) ?? [];
      arr.push(coeff);
      clearByHour.set(hod, arr);
    }
    const refCoeffByHour = new Map<number, number>();
    for (const [h, arr] of clearByHour) {
      if (arr.length < 3) continue;
      const sorted = arr.slice().sort((a, b) => a - b);
      const p90 = sorted[Math.floor(sorted.length * 0.9)] ?? sorted[sorted.length - 1];
      refCoeffByHour.set(h, p90);
    }
    for (const [he, pv] of pvByEpoch) {
      const wx = wxByHourEpoch.get(he);
      if (!wx || wx.cloudCoverPct > 20 || wx.radiationWm2 < 200) continue;
      const hod = siteHour(he * 3_600_000);
      const ref = refCoeffByHour.get(hod);
      if (ref == null) continue;
      byHour[hod].push({ predicted: ref * wx.radiationWm2, observed: pv, day: siteYmd(he * 3_600_000) });
    }
    const coreHours = new Map<number, CoreShadeAgg>();
    for (let h = 0; h < 24; h++) {
      const pairs = byHour[h];
      const days = new Set(pairs.map((p) => p.day));
      if (days.size < SHADE_MIN_CLEAR_DAYS) continue;
      const obsMed = median(pairs.map((p) => p.observed));
      const predMed = median(pairs.map((p) => p.predicted));
      if (predMed < 100) continue;
      const shortfall = (predMed - obsMed) / predMed;
      coreHours.set(h, { shortfall, observed: obsMed, expected: predMed, days: days.size });
      // This Core's own annual shortfall over its own shaded hours (fleet-scale sum).
      if (shortfall >= SHADE_DROP_THRESHOLD) annualKwhShortfall += ((predMed - obsMed) / 1000) * 365;
    }
    perCoreHourShortfall.push(coreHours);
  }

  const hours: ShadeHour[] = [];
  for (let h = 0; h < 24; h++) {
    const contrib = perCoreHourShortfall
      .map((m) => m.get(h))
      .filter((v): v is CoreShadeAgg => v != null);
    if (contrib.length === 0) continue;
    // MEDIAN per-Core shortfall — robust to a single Core's odd hour, unlike the
    // fleet-sum path where one Core's gap deflated the shared coefficient.
    const shortfall = median(contrib.map((c) => c.shortfall));
    if (shortfall < SHADE_DROP_THRESHOLD) continue;
    const observedW = contrib.reduce((s, c) => s + c.observed, 0);
    const expectedW = contrib.reduce((s, c) => s + c.expected, 0);
    hours.push({
      hour: h,
      observedW: Math.round(observedW),
      expectedW: Math.round(expectedW),
      shortfallPct: Math.round(shortfall * 1000) / 10,
      clearDays: Math.min(...contrib.map((c) => c.days)),
    });
  }
  return { hours, estTotalKwhPerYear: Math.round(annualKwhShortfall) };
}

export async function computeShadeReport(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): Promise<ShadeReport> {
  if (shadeCache && Date.now() - shadeCache.ts < SHADE_TTL_MS) return shadeCache.value;
  const now = Date.now();
  const since = now - SHADE_OBSERVE_HISTORY_MS;
  // v0.13.3 — early bail-outs (no DPUs / no weather) are 'insufficient-data':
  // we couldn't run the analysis, so an empty hours[] must NOT read as "no
  // shade". The populated path below returns 'healthy'.
  const empty = (): ShadeReport => ({ generatedAt: now, status: 'insufficient-data', hours: [], estTotalKwhPerYear: 0 });

  const dpus = allDpus(devices);
  if (dpus.length === 0) return empty();

  const weather = await getWeather();
  if (!weather) return empty();
  const wxByHourEpoch = new Map<number, WeatherHour>();
  for (const wh of weather.hours) wxByHourEpoch.set(Math.floor(wh.ts / 3_600_000), wh);

  // Fleet hourly PV — v0.9.76 restricts to SHP2-connected DPUs. Shade
  // detection projects "annual kWh shortfall to the home"; including a
  // spare's bench-charge PV would either deflate the model (spare
  // reports 0 W → fleet under-shoots clear-sky) or inflate observed
  // (spare with panels → fleet over-reports baseline), both of which
  // throw off the shade-shortfall projection.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  // v0.93.0 (audit #9) — keep each home Core's OWN pv_total map (NOT one summed
  // fleetPvByEpoch) so the shade shortfall + refCoeff are derived per-Core and can't
  // be deflated by a wedged Core's still-positive-but-short fleet hour. See
  // shadeHoursFromCorePvMaps (mirrors the v0.63.0 fleetSoilingFromDevices pattern).
  const homeCorePvMaps = homeDpus.map((d) => pvHourlyByEpoch(recorder, d.sn, 'pv_total', since, now));

  const { hours, estTotalKwhPerYear } = shadeHoursFromCorePvMaps(homeCorePvMaps, wxByHourEpoch);

  const value: ShadeReport = {
    generatedAt: now,
    // We ran the full clear-sky analysis; an empty hours[] here means no hour
    // crossed the shade threshold — a healthy array, not missing data.
    status: 'healthy',
    hours,
    estTotalKwhPerYear,
  };
  if (cacheWritable()) shadeCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * Soiling decomposition (v0.7.5) — extends the fleet-wide soiling
 * estimate with a per-DPU breakdown and a per-hour shape. Lets the
 * user answer "do I wash everything, or just the east-facing run?"
 * Cached 30 min.
 * =================================================================== */

const SOILING_DECOMP_TTL_MS = 30 * 60 * 1000;

export interface SoilingPerDevice {
  sn: string;
  device: string;
  coreNum: number | null;
  dropPct: number | null;
  cleanDays: number;
  recentCoeff: number | null;
  baselineCoeff: number | null;
  // v1.187.1 — computeSoiling's recentCovered for this DPU (false when there is no estimate, or
  // its recent pool is thin or stale). The wash card requires it, as the soiling-pv alert does.
  recentCovered: boolean;
}

export interface SoilingDecomposition {
  generatedAt: number;
  perDevice: SoilingPerDevice[];
  perHour: Array<{ hour: number; dropPct: number; samples: number }>;
}

let soilingDecompCache: { ts: number; value: SoilingDecomposition } | null = null;

export async function computeSoilingDecomposition(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): Promise<SoilingDecomposition> {
  if (soilingDecompCache && Date.now() - soilingDecompCache.ts < SOILING_DECOMP_TTL_MS) {
    return soilingDecompCache.value;
  }
  const now = Date.now();
  const since = now - 60 * 24 * 60 * 60 * 1000;
  const empty = (): SoilingDecomposition => ({ generatedAt: now, perDevice: [], perHour: [] });
  // v1.23.0 (engine-review F29) — seed the decomposition window from the
  // recorder-persisted weather series FIRST (the v0.13.1 backfill), then let the
  // live cache OVERWRITE its freshest hours. The old code paired the PV history
  // with only getWeather()'s 7-day cache, so the soiling BASELINE slid forward
  // with the dirt it exists to measure — structurally blind to gradual soiling,
  // permanently (live: reported 0.9-1.6% while the true fleet figure is ~10-12%).
  // Now the weather spans the SAME window as the PV it's compared against; the
  // 60-day `since` is only a query ceiling — the effective window is bounded by
  // the recorder's ~30-day sample retention, which is ample for a soiling
  // baseline vs the recent-7-day window.
  const wxByHour = new Map<number, WeatherHour>();
  const ghiByEpoch = new Map<number, number>();
  // v1.173.0 (GHI stage 2) — realized-first recorder layer (see preferRealizedGhiRows): a
  // first-write day forecast too dark made pv/GHI read high and inflated the p90 clean baseline.
  // cloud_pct stays first-write (no realized cloud capture exists).
  mergeRecorderWeather(
    wxByHour, ghiByEpoch,
    preferRealizedGhiRows(
      recorder.query('weather', 'ghi_wm2', since, now, 3600),
      queryRealizedGhi(recorder, since, now),
    ),
    recorder.query('weather', 'cloud_pct', since, now, 3600),
  );
  const weather = await getWeather();
  if (weather) for (const wh of weather.hours) wxByHour.set(Math.floor(wh.ts / 3_600_000), wh);
  // With the recorder backfill the decomposition can run even when the live
  // cache is cold; only bail when NEITHER source produced any weather.
  if (wxByHour.size === 0) return empty();
  // v1.187.1 — the per-Core rows and the per-hour shape pair an hour only once its covering label
  // predates the cache's fetch (soilingPairedUntil), as the forecast's estimate does.
  const pairedUntil = soilingPairedUntil(now, weather);

  const dpus = allDpus(devices);

  // v1.187.1 — each DPU's PV and its own charge-taper hours, read once and shared by the per-Core
  // rows and the per-hour shape, so the wash card (repairIssues) agrees with the soiling-pv alert.
  const series = new Map<string, { pvE: Map<number, number>; taper: Set<number> }>();
  for (const d of dpus) {
    const pvE = pvHourlyByEpoch(recorder, d.sn, 'pv_total', since, now);
    const taper = chargeTaperHoursFromPts(
      pvE,
      recorder.query(d.sn, 'soc', since, now, HOUR_CURVE_BUCKET_SEC),
      recorder.query(d.sn, 'chg_max_soc', since, now, HOUR_CURVE_BUCKET_SEC),
      d.projection.chgMaxSoc ?? null,
    );
    series.set(d.sn, { pvE, taper });
  }

  const perDevice: SoilingPerDevice[] = [];
  for (const d of dpus) {
    const { pvE, taper } = series.get(d.sn)!;
    const est = computeSoiling(pvE, wxByHour, taper, now, pairedUntil);
    perDevice.push({
      sn: d.sn,
      device: d.deviceName,
      coreNum: dpuNum(d.deviceName),
      dropPct: est?.dropPct ?? null,
      cleanDays: est?.cleanDays ?? 0,
      recentCoeff: est?.recentCoeff != null ? round2(est.recentCoeff) : null,
      baselineCoeff: est?.baselineCoeff != null ? round2(est.baselineCoeff) : null,
      recentCovered: est?.recentCovered === true,
    });
  }

  // Per-hour shape — fleet-level, similar logic but bucketed by hour-of-day.
  // v0.9.76 — `perDevice` above keeps every DPU (spare-array diagnostics).
  // `perHour` is fleet-level and only home-connected DPUs should contribute.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  const fleetPvE = new Map<number, number>();
  // v1.187.1 — an hour in which ANY home Core's pack was in its taper: that Core's share of the sum
  // is shed, so the fleet coefficient is not a measurement (09-30: hours 9-12 read −4.6 to +4.3%,
  // hours 13-16 read 26-44%, the afternoons the packs were full).
  const fleetTaper = new Set<number>();
  for (const d of homeDpus) {
    const { pvE, taper } = series.get(d.sn)!;
    for (const [he, pv] of pvE) fleetPvE.set(he, (fleetPvE.get(he) ?? 0) + pv);
    for (const he of taper) fleetTaper.add(he);
  }
  const recentMs = 7 * 24 * 60 * 60 * 1000;
  // v1.24.0 (system audit) — the per-hour breakdown had BOTH anti-patterns the
  // robust per-Core paths were already fixed away from: a Math.max baseline (the
  // v0.54.2 fix moved to p90 because a freak clear-day peak inflates dropPct) and
  // a low 250 W/m² floor. At dawn/dusk the pv/GHI ratio is geometry-dominated
  // (sun angle, panel tilt), not soiling, so hour 18 read an impossible 67.3%
  // drop. Raise the per-hour GHI floor so only well-lit hours contribute, and use
  // the p90 baseline. (Display-only — no alarm/wash-card consumes perHour; the
  // per-Core medians are the honest F29 output.)
  const PERHOUR_MIN_GHI_WM2 = 400;
  const byHour: Array<{ baseline: number[]; recent: number[] }> =
    Array.from({ length: 24 }, () => ({ baseline: [], recent: [] }));
  for (const [he, pv] of fleetPvE) {
    if (fleetTaper.has(he)) continue;
    // v1.187.1 — paired as computeSoiling pairs (soilingClearSkyHour: the covering label, clear at
    // both ends, completed hours only); the label he read the previous hour's sun.
    const wx = soilingClearSkyHour(wxByHour, he, pairedUntil);
    if (!wx || wx.radiationWm2 < PERHOUR_MIN_GHI_WM2) continue;
    const coeff = pv / wx.radiationWm2;
    if (!Number.isFinite(coeff) || coeff <= 0) continue;
    const ts = he * 3_600_000;
    const hod = siteHour(ts);
    if (ts >= now - recentMs) byHour[hod].recent.push(coeff);
    else byHour[hod].baseline.push(coeff);
  }
  const perHour = [];
  for (let h = 0; h < 24; h++) {
    const { baseline, recent } = byHour[h];
    if (baseline.length < 3 || recent.length < 2) continue;
    const sortedBase = [...baseline].sort((a, b) => a - b);
    const base = sortedBase[Math.floor(0.9 * (sortedBase.length - 1))]; // p90, not all-time max
    const rec = median(recent);
    const drop = base > 0 ? ((base - rec) / base) * 100 : 0;
    perHour.push({
      hour: h,
      dropPct: Math.round(drop * 10) / 10,
      samples: baseline.length + recent.length,
    });
  }

  const value: SoilingDecomposition = { generatedAt: now, perDevice, perHour };
  if (dpus.length > 0 && cacheWritable()) soilingDecompCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * String mismatch / per-DPU underperformance (v0.7.5).
 *
 * Same robust median+MAD test as the peer-anomaly engine, but applied
 * to per-DPU PV output relative to the fleet median at the same
 * hour-of-day. A persistently low DPU is either a shaded panel, a
 * failed optimizer, or string mismatch — all worth surfacing.
 * Cached 15 min.
 * =================================================================== */

const STRING_MISMATCH_TTL_MS = 15 * 60 * 1000;
const STRING_MISMATCH_WINDOW_DAYS = 14;
// v1.1.0 — smallest ratio deviation worth flagging before robustZ's variance floor
// (mathHelpers.robustZ) takes over. 0.05 == a string producing 5 percentage points
// below the fleet-median ratio (e.g. 0.95× vs 1.00×) is the smallest gap operators
// care about; anything smaller is normal panel-to-panel / shade scatter.
const STRING_MISMATCH_RATIO_FLOOR = 0.05;

export interface DeviceProductionRatio {
  sn: string;
  device: string;
  coreNum: number | null;
  recentMedianW: number | null;
  fleetMedianW: number | null;
  ratio: number | null;          // device / fleet
  modifiedZ: number | null;
  outlier: boolean;
  // v0.13.3 — renamed `samples` → `hourBuckets`. This count is the number of
  // hour-of-day buckets (0-23) where BOTH this device and the fleet had a
  // daytime median to compare — NOT a raw sample count. "samples:14" read as
  // "only 14 readings" when it actually meant up to 14 daylight hours over the
  // full window. windowDays (below) supplies the missing denominator.
  hourBuckets: number;
}

export interface StringMismatchReport {
  generatedAt: number;
  windowDays: number;   // v0.13.3 — span the per-device hourBuckets were drawn from
  devices: DeviceProductionRatio[];
}

let stringMismatchCache: { ts: number; value: StringMismatchReport } | null = null;
/** Test seam — clear the string-mismatch cache so successive scenarios recompute. */
export function resetStringMismatchCache(): void { stringMismatchCache = null; }

export function computeStringMismatch(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): StringMismatchReport {
  if (stringMismatchCache && Date.now() - stringMismatchCache.ts < STRING_MISMATCH_TTL_MS) {
    return stringMismatchCache.value;
  }
  const now = Date.now();
  const since = now - STRING_MISMATCH_WINDOW_DAYS * 24 * 60 * 60 * 1000;
  const dpus = allDpus(devices);

  // Per-DPU per-hour median PV. v0.9.29 — 5-min SQL bucketing. We're
  // already taking the per-hour median across many samples; the 5-min
  // bucket pre-averaging doesn't change the distribution's median in any
  // meaningful way (each pre-averaged bucket carries 30+ raw samples on
  // a typical 10 s sample interval). Drops the per-metric rowcount on a
  // 14-day window by ~30× — from ~100 k raw rows per DPU to ~4 k bucketed,
  // and from 4 × 100 k JS objects materialized per cycle to 4 × 4 k.
  // v0.9.76 — string-mismatch baseline (fleet hourly median) uses only
  // SHP2-connected DPUs. Same pattern as v0.9.75's computeDegradation
  // peer-baseline fix: a spare's odd PV profile (storage trickle,
  // bench charge from a different panel angle) was structurally able
  // to bias the median that connected Cores are compared against.
  // Today's spares report 0 W (no panels), so the `meds[h] > 0` guard
  // accidentally filtered them out — fix is now explicit + defensive
  // against future spare configurations.
  const connected = shp2ConnectedDpuSns(devices);
  const perDevicePerHour = new Map<string, number[]>(); // sn → 24-bucket medians (averaged)
  for (const d of dpus) {
    const buckets: number[][] = Array.from({ length: 24 }, () => []);
    for (const p of recorder.query(d.sn, 'pv_total', since, now, 300)) {
      // Only consider daytime samples — night samples are zero and would skew the median.
      const h = siteHour(p.ts);
      if (p.value < 100) continue;
      buckets[h].push(p.value);
    }
    const meds = buckets.map((b) => (b.length ? median(b) : 0));
    perDevicePerHour.set(d.sn, meds);
  }

  // For each device, compute the ratio of its hourly median to the fleet median
  // for the same hour, then average across daytime hours.
  const ratios: DeviceProductionRatio[] = [];
  const deviceAvgRatios: number[] = [];
  for (const d of dpus) {
    const meds = perDevicePerHour.get(d.sn) ?? [];
    const ratioSamples: number[] = [];
    let deviceMedW = 0, fleetMedW = 0, hoursWithFleet = 0;
    for (let h = 0; h < 24; h++) {
      if (meds[h] <= 0) continue;
      // v0.41.0 — LEAVE-ONE-OUT fleet median: compare this device to the median of the
      // OTHER home-connected DPUs for this hour, never including itself. The old
      // all-devices median (which counted the device) mechanically pulled every ratio
      // toward 1.0 and is degenerate with only 2 reporting cores (median([a,b])=(a+b)/2).
      // Spare/offline DPUs are still EVALUATED against the connected baseline (their own
      // output isn't part of it) — mirroring computeDegradation's v0.9.75 pattern.
      const others: number[] = [];
      for (const o of dpus) {
        if (o.sn === d.sn || !isShp2Connected(o.sn, connected)) continue;
        const om = perDevicePerHour.get(o.sn)?.[h];
        if (om != null && om > 0) others.push(om);
      }
      if (others.length < 1) continue; // need ≥1 OTHER connected DPU to compare against
      const fleetMed = median(others);
      if (fleetMed <= 0) continue;
      ratioSamples.push(meds[h] / fleetMed);
      deviceMedW += meds[h]; fleetMedW += fleetMed; hoursWithFleet++;
    }
    const ratio = ratioSamples.length ? median(ratioSamples) : null;
    ratios.push({
      sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
      recentMedianW: hoursWithFleet > 0 ? Math.round(deviceMedW / hoursWithFleet) : null,
      fleetMedianW: hoursWithFleet > 0 ? Math.round(fleetMedW / hoursWithFleet) : null,
      ratio: ratio != null ? round2(ratio) : null,
      modifiedZ: null, outlier: false,
      hourBuckets: ratioSamples.length, // v0.13.3 — hour-of-day buckets compared, not raw samples
    });
    if (ratio != null) deviceAvgRatios.push(ratio);
  }
  if (deviceAvgRatios.length >= 3) {
    const med = median(deviceAvgRatios);
    const m = mad(deviceAvgRatios, med);
    for (const r of ratios) {
      if (r.ratio == null) continue;
      // v1.1.0 — MAD-floored modified z (mathHelpers.robustZ), matching the peer-outlier
      // (v0.13.2) and hour-of-day baseline (v1.1.0) alarm paths in this file. The raw
      // `0.6745·|x−med|/MAD` statistic is unbounded as MAD → 0, which is exactly what
      // happens when only a few connected strings report and their averaged ratios sit
      // within a hair of each other — a trivial wobble could otherwise score in the
      // hundreds (the same failure mode documented for the peer/baseline paths) and
      // swamp the Z_INFO/Z_WARN gate below; the old `m > 0 ? … : 0` fallback was worse,
      // silently disabling outlier detection whenever the baseline was perfectly flat.
      // Flooring MAD makes a floor-sized ratio deviation with zero scatter score exactly
      // Z_INFO; real scatter above the floor is unaffected.
      const z = robustZ(r.ratio, med, m, STRING_MISMATCH_RATIO_FLOOR, Z_INFO);
      r.modifiedZ = round2(z);
      if (r.ratio < med && z >= Z_INFO) r.outlier = true;
    }
  }
  const value: StringMismatchReport = { generatedAt: now, windowDays: STRING_MISMATCH_WINDOW_DAYS, devices: ratios };
  if (dpus.length > 0 && cacheWritable()) stringMismatchCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * EV-charging window prediction (v0.7.5).
 *
 * Scans SHP2 paired-circuit history for recurring high-power sessions
 * — "the EVSE pulls ~7 kW for ~2 h every Tuesday evening". Looks for
 * sustained periods above a power floor, buckets by weekday + start-
 * hour, requires N recurrences over the window before reporting.
 * Output is consumed by getDayForecast to lift tomorrow's load curve
 * during predicted EV charging windows. Cached 1 h.
 * =================================================================== */

const EV_WINDOW_TTL_MS = 60 * 60 * 1000;
const EV_WINDOW_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
const EV_WINDOW_MIN_WATTS = 2000;     // above this counts as a "charging" sample (session boundary)
const EV_WINDOW_MIN_DURATION_MS = 30 * 60 * 1000; // sustained ≥ 30 min
const EV_WINDOW_MIN_RECURRENCES = 3;  // need ≥3 weeks of the same pattern
// v1.15.0 (review F6) — EVSE plateau discriminator. The 2 kW session floor made the
// detector pattern-match AIR CONDITIONERS: 100% of this site's live patterns (26/26)
// were the two ACs cycling at 2.2-4.1 kW, adding a phantom ~748 W "EV" lift to 63%
// of forecast hours (double-counting AC already in the load curve) while the REAL
// EVSE sessions (10.2-11.1 kW plateau, 12 in 30 days) matched no recurrence bucket
// and went entirely unforecast. Ground truth is perfectly bimodal — a circuit is
// either < ~4 kW (AC/subpanel) or > ~10 kW (EV) — so only sessions whose AVERAGE
// power clears this floor are EV. 6 kW default: ~50% above the worst observed AC,
// well under any residential EVSE ≥ 25 A; env-tunable for smaller chargers.
// NaN-safe (review): Math.max(0, NaN) is NaN, and `x < NaN` is false — a malformed
// env value would silently disable BOTH the plateau filter (phantom AC patterns
// return) and the live-session gate (any fresh sample becomes a "live EV"). v1.191.0 — the
// EV_PLATEAU_MIN_W option; its row (config.ts, nonNegativeOr) keeps that rule.
const EV_PLATEAU_MIN_W = limits.evPlateauMinW;
// v1.15.0 — live-session awareness (the alarm-relevant piece for a NON-recurrent
// driver: scattered start times defeat any window prediction, but an ACTIVE
// ~10.5 kW session is directly observable and its remaining energy is projectable).
const EV_LIVE_FRESH_MS = 10 * 60 * 1000;        // latest sample must be this fresh to count as "charging now"
const EV_LIVE_LOOKBACK_MS = 8 * 60 * 60 * 1000; // window to locate the active session's start
const EV_LIVE_GAP_MS = 15 * 60 * 1000;          // sample-gap that terminates the backward session walk
const EV_LIVE_MIN_SUSTAIN_MS = 5 * 60 * 1000;   // review: one glitched high sample must not fabricate a session
// EV_SESSION_FALLBACK_KWH (11 kWh, the remaining-energy basis with no session history) and
// EV_LIVE_MAX_REMAINING_H (4 h, the physical sanity cap) are in limits.ts's EV group (v1.191.0).
// review — a genuinely-EV-free site would otherwise re-mine 30 days × every paired
// circuit on EVERY call (the v0.56.1 never-cache-empty rule assumed "empty" only
// meant a cold post-boot recorder). Empty results now cache briefly: boot-cold
// recovery within minutes, no permanent thrash.
const EV_WINDOW_EMPTY_TTL_MS = 5 * 60 * 1000;

interface EvSessionRaw {
  startTs: number;
  endTs: number;
  avgWatts: number;
  energyKwh: number;
}

export interface EvSessionPattern {
  sn: string;
  circuit: number;
  dayOfWeek: number;        // 0=Sun
  startHour: number;
  typicalDurationHours: number;
  typicalWatts: number;
  recurrences: number;
  energyKwh: number;        // typical per-session
  probability: number;      // v0.56.0 — P(session fires) = recurrences / observed-day denominator, 0..1
}

/** v1.15.0 — an ACTIVE charging session observed on the EVSE circuit right now. */
export interface LiveEvSession {
  circuit: number;
  watts: number;                 // live draw, capped at EV_MAX_LOAD_W
  startedAt: number;             // ms epoch of the session's first sample
  consumedKwh: number;           // energy delivered so far this session
  projectedRemainingHours: number; // expected remaining runtime at the live draw
}

export interface EvWindowPrediction {
  generatedAt: number;
  /** EV sessions (plateau ≥ EV_PLATEAU_MIN_W) observed in the 30-day window. */
  sessionsObserved: number;
  patterns: EvSessionPattern[];
  upcomingNext24h: Array<{ ts: number; durationHours: number; watts: number; dayOfWeek: number; probability: number; live?: boolean }>;
  /** v1.15.0 — honest session-distribution stats for a NON-recurrent driver
   *  (scattered start times legitimately produce zero patterns; these fields
   *  still tell the operator what the EV actually does). Null when no EV
   *  sessions were observed. */
  typicalSessionKwh: number | null;   // median per-session energy
  p90SessionKwh: number | null;       // 90th-percentile per-session energy
  typicalSessionWatts: number | null; // median in-session average draw
  sessionsPerWeek: number | null;     // observed session rate
  /** Present only while a session is actively drawing on the EVSE circuit. */
  liveSession?: LiveEvSession;
}

let evWindowCache: { ts: number; ttlMs: number; value: EvWindowPrediction } | null = null;

function extractEvSessions(points: Array<{ ts: number; value: number }>): EvSessionRaw[] {
  if (points.length < 2) return [];
  const out: EvSessionRaw[] = [];
  let inSession = false;
  let sessStart = 0;
  let sessLastTs = 0;
  let energyWhAcc = 0;
  let wattsAcc = 0;
  let wattsCount = 0;
  let prevTs: number | null = null;
  let prevW: number | null = null;
  for (const p of points) {
    if (p.value >= EV_WINDOW_MIN_WATTS) {
      // v1.15.0 — a recording gap inside a plateau splits the session: without
      // this, the trapezoid below would bridge the gap and fabricate energy
      // across time we didn't observe (same contract as integrateWh's maxGap).
      if (inSession && prevTs != null && p.ts - prevTs > EV_LIVE_GAP_MS) {
        if (sessLastTs - sessStart >= EV_WINDOW_MIN_DURATION_MS) {
          out.push({
            startTs: sessStart,
            endTs: sessLastTs,
            avgWatts: wattsCount > 0 ? wattsAcc / wattsCount : 0,
            energyKwh: energyWhAcc / 1000,
          });
        }
        inSession = false;
      }
      if (!inSession) {
        inSession = true;
        sessStart = p.ts;
        energyWhAcc = 0;
        wattsAcc = 0;
        wattsCount = 0;
      } else if (prevTs != null && prevW != null) {
        // v1.15.0 — integrate only WITHIN the session. The old code also ran on
        // the session's FIRST sample, trapezoiding from the previous session's
        // flush (often days earlier) — per-session energyKwh was inflated by
        // orders of magnitude. Harmless while display-only; now typicalSessionKwh
        // drives the live-session remaining-energy projection, so it must be real.
        const dtH = (p.ts - prevTs) / 3_600_000;
        energyWhAcc += ((prevW + p.value) / 2) * dtH;
      }
      wattsAcc += p.value;
      wattsCount++;
      sessLastTs = p.ts;
    } else if (inSession) {
      // End of a session — accept only if it ran long enough.
      if (sessLastTs - sessStart >= EV_WINDOW_MIN_DURATION_MS) {
        out.push({
          startTs: sessStart,
          endTs: sessLastTs,
          avgWatts: wattsCount > 0 ? wattsAcc / wattsCount : 0,
          energyKwh: energyWhAcc / 1000,
        });
      }
      inSession = false;
    }
    prevTs = p.ts;
    prevW = p.value;
  }
  if (inSession && sessLastTs - sessStart >= EV_WINDOW_MIN_DURATION_MS) {
    out.push({
      startTs: sessStart,
      endTs: sessLastTs,
      avgWatts: wattsCount > 0 ? wattsAcc / wattsCount : 0,
      energyKwh: energyWhAcc / 1000,
    });
  }
  return out;
}


/** v1.191.0 (E3) — whether the EV detectors scan this circuit: never with EV_CHARGER_COUNT 0 (no
 *  charger at the site), else every circuit or only the EV_CIRCUITS channels (either leg of a pair).
 *  The charger count is read per call, like the channel list. */
function evScanned(pc: { primaryCh: number; secondaryCh?: number | null }, circuits: ReadonlySet<number> | null): boolean {
  return limits.evChargerCount !== 0 && evCircuitScanned(pc, circuits);
}

/** v1.185.0 — the panels whose circuits the EV detectors scan: the house panel, then the rest. */
function evScanPanels(devices: Record<string, DeviceSnapshot>): Array<DeviceSnapshot & { projection: Shp2Projection }> {
  const house = findShp2(devices);
  return [...(house ? [house] : []), ...secondaryShp2s(devices)];
}

/** v1.15.0 — the (1 h-cached) pattern-mining half of the EV prediction. The
 *  live-session overlay lives in computeEvWindowPrediction so an active charge
 *  is never hidden behind this cache. */
function computeMinedEvWindowPrediction(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): EvWindowPrediction {
  if (evWindowCache && Date.now() - evWindowCache.ts < evWindowCache.ttlMs) return evWindowCache.value;
  const now = Date.now();
  const since = now - EV_WINDOW_HISTORY_MS;

  const sessions: Array<EvSessionRaw & { sn: string; circuit: number }> = [];
  let earliestSampleTs: number | null = null;
  // v1.185.0 — EVERY panel's circuits, house panel first: the EV charger is planned for the
  // second panel, where a house-only scan would never see a session.
  // v1.191.0 (E3) — only the EV_CIRCUITS channels when that is set; none with EV_CHARGER_COUNT 0.
  const circuits = limits.evCircuits;
  for (const shp2 of evScanPanels(devices)) {
    for (const pc of shp2.projection.pairedCircuits) {
      if (!evScanned(pc, circuits)) continue;
      const pts = recorder.query(shp2.sn, `pair${pc.primaryCh}_w`, since, now);
      // v1.99.0 — how far back the recorder actually goes, so the recurrence
      // denominator is CALENDAR days of real history, not a nominal 30.
      if (pts.length > 0) {
        const t0 = pts[0].ts;
        if (earliestSampleTs === null || t0 < earliestSampleTs) earliestSampleTs = t0;
      }
      for (const s of extractEvSessions(pts)) {
        // v1.15.0 (review F6) — plateau discriminator: only sessions whose average
        // power clears EV_PLATEAU_MIN_W are EV. This is what stops the two air
        // conditioners (2.2-4.1 kW duty cycles, formerly 26/26 of all "patterns")
        // from masquerading as charging sessions; the recurrence machinery below
        // is unchanged and still detects a genuinely habitual real charger.
        if (s.avgWatts < EV_PLATEAU_MIN_W) continue;
        sessions.push({ ...s, sn: shp2.sn, circuit: pc.primaryCh });
      }
    }
  }

  // v0.56.0 — recurrence-probability denominator. A pattern seen on N days fired
  // ~N/observedDays of the time, so we confidence-weight its projected watts
  // (expected-value load) rather than assume it fires every night. A ~10 kW
  // session seen 3 of ~28 days contributes ~1.1 kW.
  //
  // v1.99.0 — the denominator was the number of days on which ANY EV session was
  // seen, NOT the number of calendar days in the window. With 4 charging days in
  // a 30-day window that made every probability 30/4 = 7.5x too high: a
  // 3-of-30-days charger reported 0.75 instead of 0.10, and the inflated block
  // was added to the day-ahead load forecast every night (measured live:
  // predictedEvLoadW 7643 for four consecutive hours, from a 10.19 kW pattern
  // with 3 recurrences). This single defect accounted for essentially the whole
  // load-forecast bias. The comment above always described the intended
  // behaviour; the code did something else.
  //
  // Bounded by REAL history: a recorder holding only 10 days must divide by 10,
  // not 30, or a young install would under-predict just as badly.
  const historyStartMs = earliestSampleTs !== null ? Math.max(since, earliestSampleTs) : since;
  const calendarDays = Math.min(
    EV_WINDOW_HISTORY_MS / 86_400_000,
    Math.max(1, Math.round((now - historyStartMs) / 86_400_000)),
  );
  const observedDays = Math.max(1, calendarDays);
  // Weekday-keyed patterns divide by the calendar occurrences of THAT weekday in
  // the covered span — previously the observed EV days of that weekday, which
  // carried the identical defect.
  const observedDaysByDow = new Map<number, number>();
  for (let d = 0; d < calendarDays; d++) {
    const dow = siteDow(siteShiftDaysMs(now, -d));
    observedDaysByDow.set(dow, (observedDaysByDow.get(dow) ?? 0) + 1);
  }

  // Round each session's start to the nearest hour boundary once, up front —
  // both the weekday bucketing (below) and the v0.13.3 daily detector key off
  // it. (minutes >= 30 ⇒ +1 hour, else current hour.)
  const roundedHourOf = (startTs: number): { dow: number; hr: number } => {
    const rd = siteLocalParts(startTs + (siteLocalParts(startTs).minute >= 30 ? 1 : 0) * 3_600_000);
    return { dow: rd.dow, hr: rd.hour };
  };

  // Bucket by (sn, circuit, dayOfWeek, startHour) and count recurrences.
  //
  // v0.9.62 fix (audit finding from v0.9.61): real-world EV start times
  // jitter ±10-20 min around the user's habitual time. The previous
  // implementation used `d.getHours()` directly, so sessions at 17:55 and
  // 18:05 landed in different hour buckets — neither reached the
  // EV_WINDOW_MIN_RECURRENCES=3 threshold and no pattern was emitted.
  //
  // Fix: round the start time to the nearest hour boundary
  // (minutes >= 30 ⇒ +1 hour, else current hour). Exactly :30 rounds UP to
  // the next hour, matching standard "round half up" semantics. When the
  // rounding pushes past 23:59, dayOfWeek advances too (handled by feeding
  // the rounded timestamp back through siteLocalParts).
  const groups = new Map<string, { records: typeof sessions; }>();
  for (const s of sessions) {
    const { dow, hr } = roundedHourOf(s.startTs);
    const key = `${s.sn}|${s.circuit}|${dow}|${hr}`;
    const g = groups.get(key) ?? { records: [] };
    g.records.push(s);
    groups.set(key, g);
  }
  const patterns: EvSessionPattern[] = [];
  for (const [key, g] of groups) {
    if (g.records.length < EV_WINDOW_MIN_RECURRENCES) continue;
    const [sn, chS, dowS, hrS] = key.split('|');
    const durHours = median(g.records.map((r) => (r.endTs - r.startTs) / 3_600_000));
    const watts = median(g.records.map((r) => r.avgWatts));
    const kwh = median(g.records.map((r) => r.energyKwh));
    patterns.push({
      sn,
      circuit: Number(chS),
      dayOfWeek: Number(dowS),
      startHour: Number(hrS),
      typicalDurationHours: round1(durHours),
      typicalWatts: Math.round(watts),
      recurrences: g.records.length,
      energyKwh: round1(kwh),
      // v0.56.0 — fired on `recurrences` of the observed days of THIS weekday.
      probability: clamp01(g.records.length / Math.max(1, observedDaysByDow.get(Number(dowS)) ?? 0)),
    });
  }

  // v0.13.3 — PARALLEL daily detector. The weekday+hour buckets above miss a
  // *daily* charger: a 6pm-every-day habit spreads its sessions across all 7
  // weekday buckets, so each weekday-hour bucket can sit below MIN_RECURRENCES=3
  // and the engine emits 0 patterns despite 55 observed sessions (audit P2-4).
  // This second pass buckets by (sn, circuit, hour) ONLY and emits a pattern for
  // any hour-bucket that recurs on ≥MIN_RECURRENCES DISTINCT days, OR covers
  // ≥50% of the days we observed any session (a sparse-but-consistent habit).
  // Gating on distinct DAYS — not raw session count — is what stops a single
  // calendar day's burst of sessions at one hour from masquerading as a daily
  // pattern (its distinctDays is 1). Weekday becomes descriptive metadata (the
  // modal weekday). We skip any (sn, circuit, hour) the weekday path already
  // emitted so the forecast lift (which keys on startHour) isn't double-counted.
  const weekdayCovered = new Set(patterns.map((p) => `${p.sn}|${p.circuit}|${p.startHour}`));
  const hourGroups = new Map<string, { records: typeof sessions; }>();
  for (const s of sessions) {
    const { hr } = roundedHourOf(s.startTs);
    const key = `${s.sn}|${s.circuit}|${hr}`;
    const g = hourGroups.get(key) ?? { records: [] };
    g.records.push(s);
    hourGroups.set(key, g);
  }
  // `dailyHourKeys` records (sn|circuit|hour) buckets that fired as a DAILY
  // habit — these project on every day of the forecast (not just one weekday).
  const dailyHourKeys = new Set<string>();
  for (const [key, g] of hourGroups) {
    if (weekdayCovered.has(key)) continue; // already surfaced by the weekday path
    const distinctDays = new Set(g.records.map((r) => siteYmd(r.startTs))).size;
    // v0.13.3 — require the habit to recur on ≥MIN_RECURRENCES DISTINCT days. An
    // earlier "OR coverage ≥50% of observed days" shortcut false-fired on a sparse
    // window: with only 1–2 observed days, a single day's burst of sessions
    // trivially hit 100% coverage and masqueraded as a daily pattern. Distinct-day
    // recurrence is the honest gate — and still catches a real every-day charger,
    // whose distinctDays grows with the observation window.
    if (distinctDays < EV_WINDOW_MIN_RECURRENCES) continue;
    const [sn, chS, hrS] = key.split('|');
    const dowCounts = new Map<number, number>();
    for (const r of g.records) {
      const { dow } = roundedHourOf(r.startTs);
      dowCounts.set(dow, (dowCounts.get(dow) ?? 0) + 1);
    }
    let modalDow = 0, modalCount = -1;
    for (const [dow, c] of dowCounts) if (c > modalCount) { modalDow = dow; modalCount = c; }
    const durHours = median(g.records.map((r) => (r.endTs - r.startTs) / 3_600_000));
    const watts = median(g.records.map((r) => r.avgWatts));
    const kwh = median(g.records.map((r) => r.energyKwh));
    dailyHourKeys.add(key);
    patterns.push({
      sn,
      circuit: Number(chS),
      dayOfWeek: modalDow,
      startHour: Number(hrS),
      typicalDurationHours: round1(durHours),
      typicalWatts: Math.round(watts),
      recurrences: g.records.length,
      energyKwh: round1(kwh),
      // v0.56.0 — a "daily" habit projects onto EVERY day, so its confidence is the fraction of
      // observed days it actually fired (distinct-days, not raw session count → a multi-session
      // day can't inflate it). A 3-of-28-days charger projects at ~0.11, not 1.0.
      probability: clamp01(distinctDays / observedDays),
    });
  }

  // Project forward 24 h. v0.13.3 — two projection rules, deduped per future
  // hour so a given start-hour is emitted at most once (v0.55.0: the consumer
  // takes the MAX watts per covered hour, not the SUM — so a duplicate emit
  // would no longer double the load, but de-duping here keeps the output clean):
  //   • Weekday-keyed patterns keep their original semantics — they fire only on
  //     the matching (dayOfWeek, hour). A Tuesday-only charger still lifts only
  //     Tuesdays.
  //   • Daily-detector patterns fire on the matching hour EVERY day, so a daily
  //     charger lifts tomorrow regardless of weekday.
  // When both could fire for the same future hour we take the larger watts.
  const upcoming: EvWindowPrediction['upcomingNext24h'] = [];
  for (let h = 0; h < 24; h++) {
    const ts = now + h * 3_600_000;
    const lp = siteLocalParts(ts);
    const dow = lp.dow;
    const hr = lp.hour;
    let best: EvSessionPattern | null = null;
    for (const p of patterns) {
      if (p.startHour !== hr) continue;
      const isDaily = dailyHourKeys.has(`${p.sn}|${p.circuit}|${p.startHour}`);
      const applies = isDaily || p.dayOfWeek === dow;
      if (!applies) continue;
      if (best == null || p.typicalWatts > best.typicalWatts) best = p;
    }
    if (best) {
      upcoming.push({ ts, durationHours: best.typicalDurationHours, watts: best.typicalWatts, dayOfWeek: dow, probability: best.probability });
    }
  }

  // v1.15.0 — honest distribution stats. For a non-recurrent driver (this site:
  // 12 sessions/30d at scattered hours) the pattern list above is legitimately
  // EMPTY; these stats still describe what the EV actually does, and
  // typicalSessionKwh drives the live-session remaining-energy projection.
  const sortedKwh = sessions.map((s) => s.energyKwh).sort((a, b) => a - b);
  const p90Kwh = sortedKwh.length > 0 ? sortedKwh[Math.min(sortedKwh.length - 1, Math.floor(sortedKwh.length * 0.9))] : null;
  const windowDays = EV_WINDOW_HISTORY_MS / 86_400_000;

  const value: EvWindowPrediction = {
    generatedAt: now,
    sessionsObserved: sessions.length,
    patterns,
    upcomingNext24h: upcoming,
    typicalSessionKwh: sessions.length > 0 ? round1(median(sessions.map((s) => s.energyKwh))) : null,
    p90SessionKwh: p90Kwh == null ? null : round1(p90Kwh),
    typicalSessionWatts: sessions.length > 0 ? Math.round(median(sessions.map((s) => s.avgWatts))) : null,
    sessionsPerWeek: sessions.length > 0 ? round1(sessions.length / (windowDays / 7)) : null,
  };
  // v0.56.1 — an empty (0-session) result must not suppress the EV forecast for a full
  // hour (post-restart the first compute can catch the analytics worker's recorder cold).
  // v1.15.0 (review) — but with the plateau filter, "no EV sessions" is also a legitimate
  // PERMANENT state, and never caching it re-mined 30 days x every paired circuit on every
  // call. Empty results now cache with a SHORT TTL: boot-cold recovers within minutes,
  // an EV-free site stops thrashing.
  if (cacheWritable()) evWindowCache = { ts: now, ttlMs: value.sessionsObserved > 0 ? EV_WINDOW_TTL_MS : EV_WINDOW_EMPTY_TTL_MS, value };
  return value;
}

/**
 * v1.15.0 (review F6) — detect an ACTIVE EV charging session on any SHP2 paired
 * circuit. This is the alarm-relevant piece for a non-recurrent driver: window
 * prediction cannot see a session coming, but once the EVSE is drawing its
 * ~10.5 kW plateau the session is directly observable and its remaining energy
 * is projectable from the empirical session-energy distribution. Pure over the
 * recorder + clock inputs; exported for tests.
 */
export function detectLiveEvSession(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  nowMs: number,
  typicalSessionKwh: number | null,
  p90SessionKwh: number | null = null,
): LiveEvSession | null {
  // v1.185.0 — every panel, house panel first (see computeMinedEvWindowPrediction).
  // v1.191.0 (E3) — restricted as the mined scan is (EV_CIRCUITS, EV_CHARGER_COUNT 0).
  const circuits = limits.evCircuits;
  for (const shp2 of evScanPanels(devices)) for (const pc of shp2.projection.pairedCircuits) {
    if (!evScanned(pc, circuits)) continue;
    const pts = recorder.query(shp2.sn, `pair${pc.primaryCh}_w`, nowMs - EV_LIVE_LOOKBACK_MS, nowMs) ?? [];
    if (pts.length === 0) continue;
    const last = pts[pts.length - 1];
    if (!Number.isFinite(last.value)) continue;        // review: NaN passes < comparisons
    if (nowMs - last.ts > EV_LIVE_FRESH_MS) continue;  // stale — not observably charging NOW
    if (last.value < EV_PLATEAU_MIN_W) continue;       // below the EVSE plateau — AC/idle
    // Walk backward to the session start: the contiguous stretch that stayed at
    // charging level (EV_WINDOW_MIN_WATTS catches the preamble/taper around the
    // plateau), terminated by a sub-threshold sample or a recording gap.
    let startIdx = pts.length - 1;
    for (let i = pts.length - 2; i >= 0; i--) {
      if (pts[i].value < EV_WINDOW_MIN_WATTS) break;
      if (pts[i + 1].ts - pts[i].ts > EV_LIVE_GAP_MS) break;
      startIdx = i;
    }
    // review — a single glitched high sample must not fabricate a live session:
    // require the charging stretch to have persisted (>=2 samples over >=5 min).
    // A real plateau clears this within one recorder tick; detection is delayed
    // by at most the sustain window, never lost.
    if (startIdx === pts.length - 1 || last.ts - pts[startIdx].ts < EV_LIVE_MIN_SUSTAIN_MS) continue;
    // Consumed energy: trapezoid over the stretch, plus the last value held to
    // now (clamped — a future-stamped sample must not integrate negative energy).
    let wh = 0;
    for (let i = startIdx + 1; i < pts.length; i++) {
      wh += ((pts[i].value + pts[i - 1].value) / 2) * (pts[i].ts - pts[i - 1].ts) / 3_600_000;
    }
    wh += last.value * Math.max(0, nowMs - last.ts) / 3_600_000;
    const consumedKwh = wh / 1000;
    // Remaining: expected total minus delivered so far. Basis is the MEDIAN
    // observed session (falling back to a typical residential charge with no
    // history) — but once a session has OUTLIVED the median, the honest
    // conditional expectation is a bigger charge, so re-target to the P90
    // (review: with the median alone, a real 31 kWh session's tail collapsed to
    // the floor ~1.25 h in and ~18 kWh of ongoing draw went unprojected).
    // Floored at 1 kWh and capped at a physical-sanity runtime.
    let targetKwh = typicalSessionKwh ?? EV_SESSION_FALLBACK_KWH;
    if (p90SessionKwh != null && consumedKwh >= targetKwh) targetKwh = p90SessionKwh;
    const remainingKwh = Math.max(targetKwh - consumedKwh, 1);
    const watts = Math.min(last.value, EV_MAX_LOAD_W);
    const projectedRemainingHours = Math.min(
      (remainingKwh * 1000) / Math.max(watts, 1000),
      EV_LIVE_MAX_REMAINING_H,
    );
    return {
      circuit: pc.primaryCh,
      watts: Math.round(watts),
      startedAt: pts[startIdx].ts,
      consumedKwh: round1(consumedKwh),
      projectedRemainingHours: round1(projectedRemainingHours),
    };
  }
  return null;
}

/**
 * v1.15.0 — public EV prediction: the 1 h-cached mined patterns PLUS a fresh
 * live-session overlay on every call. The overlay must never sit behind the
 * mining cache — a session that starts right after a cache fill would otherwise
 * be invisible to the forecast for up to an hour, exactly when the projected-SoC
 * trajectory most needs to carry the active ~10.5 kW draw.
 */
export function computeEvWindowPrediction(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): EvWindowPrediction {
  const mined = computeMinedEvWindowPrediction(devices, recorder);
  const nowMs = Date.now();
  const live = detectLiveEvSession(devices, recorder, nowMs, mined.typicalSessionKwh, mined.p90SessionKwh);
  if (!live) return mined;
  // Prepend the live session as an upcoming entry at probability 1, ALIGNED TO
  // HOUR-SPAN COVERAGE (review): evLoadByHour keys ceil(durationHours) whole
  // clock-hours from floor(ts), and getDayForecast simulates from the NEXT hour
  // boundary — an entry keyed at nowMs with <=1 h remaining covered only the
  // current (never-simulated) partial hour, so the overlay lifted zero forecast
  // hours for most detections. Anchoring at the hour start with the elapsed
  // fraction folded into the duration covers every clock hour the remaining
  // tail actually touches. evLoadByHour takes the MAX watts per hour, so
  // coexistence with a mined pattern is safe. Never mutate the cached object.
  // Honest scope: the day-forecast consumers hold their own ~30-min result
  // cache, so the overlay enters the projected-SoC sim at the next forecast
  // recompute (sessions run 0.5-3 h — most of a session is covered); direct
  // consumers (/api/ev-window-prediction, reports, HA payload) see it fresh on
  // every call, and the runway ALARM deliberately keeps its evidence-based
  // observed-load anchor instead (v0.15.21).
  const hourStartMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const liveEntry = {
    ts: hourStartMs,
    durationHours: (nowMs - hourStartMs) / 3_600_000 + live.projectedRemainingHours,
    watts: live.watts,
    dayOfWeek: siteDow(nowMs),
    probability: 1,
    live: true,
  };
  return {
    ...mined,
    generatedAt: nowMs,
    liveSession: live,
    upcomingNext24h: [liveEntry, ...mined.upcomingNext24h],
  };
}

/* ===================================================================
 * Charge-curve fingerprinting (v0.7.5).
 *
 * During a full-charge cycle the pack voltage rises through a
 * characteristic V-vs-SoC plateau shape. The plateau drifts as the
 * cells age — often visible months before SoH does. We record the
 * voltage at SoC checkpoints (40 / 60 / 80 / 95 %) on every full
 * charge and compare today's most-recent fingerprints against a
 * "fresh" baseline laid down in the earliest weeks of recording.
 *
 * Cached 1 h, refreshed in the background (v1.187.20, below).
 * =================================================================== */

export const CHARGE_CURVE_TTL_MS = 60 * 60 * 1000;
/** v1.187.20 — refresh ahead: a value this close to its TTL is rebuilt in the background while it is
 *  still served. Log 2026-10-12 10:09:39: the warm loop (every WARM_INTERVAL_MS) rebuilt the report
 *  only after expiry, so a dashboard request landing in the gap paid the cold scan itself — 32 s of
 *  scan plus 5 s queued, past the client's 30 s budget ("timed out — retrying once"), and the ingress
 *  stream had closed before the 36.9 s answer. Two warm intervals put at least one warm pass inside
 *  the window even when one pass is skipped (a pass still running when the next tick fires). */
export const CHARGE_CURVE_REFRESH_AHEAD_MS = 2 * WARM_INTERVAL_MS;
/** v1.187.20 — stale-while-revalidate bound: past its TTL a value is still served (with one
 *  background rebuild running) for at most this long. Older than TTL + this, the request computes
 *  in the foreground, so a rebuild that keeps failing surfaces as an error instead of a value that
 *  silently stops moving. */
export const CHARGE_CURVE_STALE_MAX_MS = CHARGE_CURVE_TTL_MS;
const CHARGE_CURVE_HISTORY_MS = 200 * 24 * 60 * 60 * 1000;
/** v1.171.0 — bucket the 200-day pack scan. UNBUCKETED it read every raw sample of three
 *  metrics for every pack of every Core (log 2026-09-19/20: the single analytics worker was
 *  pinned 16-20 s every hour, so an alert tick landing inside the stall waited it out and
 *  the next one was dropped by the re-entrancy guard — alarm latency doubled to ~40 s).
 *  60 s costs the report nothing: SoC is matched to checkpoints at ±1.5%, voltages are
 *  reduced to a median per checkpoint, and the charge gate is a coarse >100 W. The SQL
 *  buckets on shared boundaries for all three metrics, so the snap-to-nearest join lines
 *  up exactly instead of approximately. */
const CHARGE_CURVE_BUCKET_SEC = 60;
/** v1.186.0 — the scan is read in time slices with a macrotask yield between them. The 60 s
 *  bucket above changed nothing measurable: it is a SQL GROUP BY, so SQLite still reads every
 *  raw row through (sn, metric, ts) plus a table lookup for `value`, and only the rows handed
 *  to JS shrank (~39% on a live pack). Log 2026-09-23/24: the recompute still pinned the worker
 *  17-19 s per hour, the same 16-20 s v1.171.0 measured before it. No index is added (a boot
 *  migration on the production DB is its own hazard); instead each query covers at most one
 *  week of one pack, and the worker answers its queued requests between slices.
 *  Every slice boundary is a multiple of the bucket, so no 60 s bucket straddles two queries:
 *  each bucket averages exactly the rows it averaged in one 200-day query, and the output is
 *  identical (test/analyticsWorker.test.ts proves it against a real SQLite file). */
const CHARGE_CURVE_SLICE_MS = 7 * 24 * 60 * 60 * 1000;
const CHARGE_CHECKPOINTS = [40, 60, 80, 95];
const CHARGE_CHECKPOINT_TOLERANCE_PCT = 1.5; // record V whenever SoC is within ±this of a checkpoint
const CHARGE_BASELINE_WINDOW_MS = 14 * 24 * 60 * 60 * 1000; // first 14 days = baseline

export interface ChargeCurvePack {
  sn: string;
  /** v1.182.0 — a home pack (its Core is wired to the panel), not a bench spare. */
  home?: boolean;
  device: string;
  coreNum: number | null;
  packNum: number;
  checkpoints: Array<{
    soc: number;
    baselineV: number | null;
    recentV: number | null;
    driftMv: number | null;       // (recent − baseline) × 1000
    baselineSamples: number;
    recentSamples: number;
  }>;
  // Mean absolute drift across checkpoints — single-number summary
  meanDriftMv: number | null;
  status: 'baseline' | 'tracking' | 'no-data';
}

export interface ChargeCurveReport {
  generatedAt: number;
  packs: ChargeCurvePack[];
}

let chargeCurveCache: { ts: number; value: ChargeCurveReport } | null = null;
/** v1.187.20 — the one background rebuild in flight, and the basis generation it runs (and may
 *  write) in. Not a result: it holds no value, and a rebuild from a superseded generation neither
 *  writes (cacheWritable) nor blocks a rebuild on the current one (the `gen` check). */
let chargeCurveRefresh: { gen: number; done: Promise<void> } | null = null;

/** Test-only seam: force the next computeChargeCurveFingerprint to recompute. */
export function resetChargeCurveCacheForTesting(): void { chargeCurveCache = null; }
/** Test-only seam: the background rebuild in flight, if any (await it to see its write). */
export function chargeCurveRefreshForTesting(): Promise<void> | null { return chargeCurveRefresh?.done ?? null; }

/**
 * v1.186.0 — the inclusive [lo, hi] ranges the pack scan reads, in order, covering
 * [sinceMs, untilMs] with no gap and no overlap (ts is an INTEGER column). Every interior
 * boundary is a multiple of the slice, which is a whole number of buckets, so each 60 s bucket
 * falls inside exactly one range. `sliceMs = Infinity` gives the single pre-v1.186.0 range.
 */
export function chargeCurveSlices(
  sinceMs: number,
  untilMs: number,
  sliceMs: number = CHARGE_CURVE_SLICE_MS,
): Array<[number, number]> {
  const bucketMs = CHARGE_CURVE_BUCKET_SEC * 1000;
  const span = Math.max(1, Math.round(sliceMs / bucketMs)) * bucketMs;
  const out: Array<[number, number]> = [];
  let lo = sinceMs;
  while (lo <= untilMs) {
    const hi = Math.min((Math.floor(lo / span) + 1) * span - 1, untilMs);
    out.push([lo, hi]);
    lo = hi + 1;
  }
  return out;
}

/**
 * v1.186.0 — one pack's bucketed soc / vol_max_mv / pack_in rows over [sinceMs, untilMs], read
 * slice by slice with a macrotask yield after each query. Concatenated, the rows are the rows
 * one queryMulti over the whole window returns (same buckets, same averages, same order).
 */
export async function readChargeCurveRows(
  recorder: Recorder,
  sn: string,
  packNum: number,
  sinceMs: number,
  untilMs: number,
  sliceMs: number = CHARGE_CURVE_SLICE_MS,
): Promise<Map<string, Array<{ ts: number; value: number }>>> {
  const metrics = [`pack${packNum}_soc`, `pack${packNum}_vol_max_mv`, `pack${packNum}_in`];
  const out = new Map<string, Array<{ ts: number; value: number }>>(metrics.map((m) => [m, []]));
  for (const [lo, hi] of chargeCurveSlices(sinceMs, untilMs, sliceMs)) {
    // v0.20.0 — one round-trip for the three metrics (same ts-ASC per-metric rows).
    const slice = recorder.queryMulti(sn, metrics, lo, hi, CHARGE_CURVE_BUCKET_SEC);
    for (const m of metrics) {
      const dst = out.get(m)!;
      for (const r of slice.get(m) ?? []) dst.push(r);
    }
    await new Promise<void>((r) => setImmediate(r));
  }
  return out;
}

export interface ChargeCurveOpts {
  sliceMs?: number;
  /** Where a failed background rebuild is reported (the worker log). */
  log?: (m: string) => void;
}

/**
 * v1.187.20 — stale-while-revalidate. Once a value exists it is returned at once: inside
 * TTL − CHARGE_CURVE_REFRESH_AHEAD_MS it is simply fresh; past that (ahead of expiry, or up to
 * CHARGE_CURVE_STALE_MAX_MS after it) the caller still gets it immediately and one background rebuild
 * replaces it. Only a cold cache — the first build after a start, or after a device-basis reset,
 * which nulls the cache (resetWorkerReportCaches) — or a value past the stale bound is computed in
 * the foreground. A basis reset therefore never leaves a stale value to serve: there is none.
 */
export async function computeChargeCurveFingerprint(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  opts: ChargeCurveOpts = {},
): Promise<ChargeCurveReport> {
  const cached = chargeCurveCache;
  if (cached) {
    const age = Date.now() - cached.ts;
    if (age < CHARGE_CURVE_TTL_MS + CHARGE_CURVE_STALE_MAX_MS) {
      if (age >= CHARGE_CURVE_TTL_MS - CHARGE_CURVE_REFRESH_AHEAD_MS) refreshChargeCurve(devices, recorder, opts);
      return cached.value;
    }
  }
  return buildChargeCurveFingerprint(devices, recorder, opts);
}

/**
 * v1.187.20 — start the background rebuild unless one is already running on this basis generation.
 * It runs inside the generation it was started in (runInBasisGeneration), so when a device-basis
 * reset lands while it scans, its write is dropped (cacheWritable) like any superseded flight's.
 */
function refreshChargeCurve(devices: Record<string, DeviceSnapshot>, recorder: Recorder, opts: ChargeCurveOpts): void {
  // A superseded flight (asked before a basis reset) could write nothing, and its map is the old one.
  if (!cacheWritable()) return;
  // Inside a flight that may write, the current generation IS the flight's own; outside any flight
  // (a direct call) the rebuild is still pinned to the generation it started in.
  const gen = basisGeneration();
  if (chargeCurveRefresh && chargeCurveRefresh.gen === gen) return; // one rebuild at a time
  const slot = { gen, done: Promise.resolve() };
  slot.done = runInBasisGeneration(gen, () => buildChargeCurveFingerprint(devices, recorder, opts))
    .then(
      () => undefined,
      (e: any) => { opts.log?.(`analytics: chargeCurve background rebuild failed (the previous value is still served): ${e?.message ?? e}`); },
    )
    .finally(() => { if (chargeCurveRefresh === slot) chargeCurveRefresh = null; });
  chargeCurveRefresh = slot;
}

async function buildChargeCurveFingerprint(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  opts: ChargeCurveOpts,
): Promise<ChargeCurveReport> {
  const now = Date.now();
  const since = now - CHARGE_CURVE_HISTORY_MS;
  const dpus = allDpus(devices);

  const packs: ChargeCurvePack[] = [];
  for (const d of dpus) {
    for (const pk of d.projection.packs) {
      // v1.186.0 — sliced, yielding read (readChargeCurveRows); was one 200-day queryMulti.
      const byMetric = await readChargeCurveRows(recorder, d.sn, pk.num, since, now, opts.sliceMs);
      const socPts = byMetric.get(`pack${pk.num}_soc`) ?? [];
      const vMaxPts = byMetric.get(`pack${pk.num}_vol_max_mv`) ?? [];
      const inPts = byMetric.get(`pack${pk.num}_in`) ?? [];
      if (socPts.length < 50 || vMaxPts.length < 50) {
        packs.push({
          sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), packNum: pk.num,
          checkpoints: CHARGE_CHECKPOINTS.map((soc) => ({
            soc, baselineV: null, recentV: null, driftMv: null,
            baselineSamples: 0, recentSamples: 0,
          })),
          meanDriftMv: null, status: 'no-data',
        });
        continue;
      }
      // Snap V and IN to nearest SoC sample.
      let vi = 0, ii = 0;
      const enriched: Array<{ ts: number; soc: number; vMv: number; inW: number }> = [];
      for (const s of socPts) {
        while (vi + 1 < vMaxPts.length && Math.abs(vMaxPts[vi + 1].ts - s.ts) < Math.abs(vMaxPts[vi].ts - s.ts)) vi++;
        while (ii + 1 < inPts.length && Math.abs(inPts[ii + 1].ts - s.ts) < Math.abs(inPts[ii].ts - s.ts)) ii++;
        const v = vMaxPts[vi];
        const i = inPts[ii];
        if (!v) continue;
        enriched.push({ ts: s.ts, soc: s.value, vMv: v.value, inW: i?.value ?? 0 });
      }
      // For each checkpoint, collect baseline (first window) and recent (last 14d) V samples
      // taken DURING ACTIVE CHARGE (inW > 100 to avoid resting voltage).
      // v0.10.4 — anchor the "fresh" baseline to the OLDEST sample actually
      // recorded, not the fixed 200-days-ago `since`. The DB is only weeks old,
      // so `since + 14d` landed at ~now−186d — before ANY data existed — and
      // the baseline came up empty on every run, so drift never computed. The
      // first 14 days of real data is the correct fresh reference.
      const firstTs = enriched.length > 0 ? enriched[0].ts : since;
      const baselineCutoff = firstTs + CHARGE_BASELINE_WINDOW_MS;
      const recentCutoff = now - 14 * 24 * 60 * 60 * 1000;
      // Drift is only meaningful once the recent window clears the baseline
      // window. Until ~28 days of span accumulate they overlap, so we hold at
      // 'baseline' rather than diff overlapping periods (noise read as aging).
      const windowsSeparated = recentCutoff > baselineCutoff;
      const checkpointResults = CHARGE_CHECKPOINTS.map((target) => {
        const baseline: number[] = [];
        const recent: number[] = [];
        for (const e of enriched) {
          if (Math.abs(e.soc - target) > CHARGE_CHECKPOINT_TOLERANCE_PCT) continue;
          if (e.inW < 100) continue;
          if (e.ts <= baselineCutoff) baseline.push(e.vMv);
          else if (windowsSeparated && e.ts >= recentCutoff) recent.push(e.vMv);
        }
        const baselineV = baseline.length >= 3 ? median(baseline) : null;
        const recentV = recent.length >= 3 ? median(recent) : null;
        const driftMv = baselineV != null && recentV != null
          ? Math.round((recentV - baselineV))
          : null;
        return {
          soc: target,
          baselineV: baselineV != null ? Math.round(baselineV) : null,
          recentV: recentV != null ? Math.round(recentV) : null,
          driftMv,
          baselineSamples: baseline.length,
          recentSamples: recent.length,
        };
      });
      const drifts = checkpointResults.map((c) => c.driftMv).filter((d): d is number => d != null);
      const meanDriftMv = drifts.length
        ? Math.round(drifts.reduce((s, v) => s + Math.abs(v), 0) / drifts.length)
        : null;
      const status: ChargeCurvePack['status'] =
        meanDriftMv != null ? 'tracking' : checkpointResults.some((c) => c.baselineSamples >= 3) ? 'baseline' : 'no-data';
      packs.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), packNum: pk.num,
        checkpoints: checkpointResults,
        meanDriftMv,
        status,
      });
    }
  }
  const value: ChargeCurveReport = { generatedAt: now, packs: tagHomePacks(packs, devices) };
  if (dpus.length > 0 && cacheWritable()) chargeCurveCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * Internal-resistance trending (v0.7.5).
 *
 * dV/dI ≈ effective internal resistance. Take pairs of (V, I) samples
 * spaced ≤ 60 s apart with a meaningful ΔI; the slope is the pack's
 * effective resistance. Aggregate to a per-pack milliohm number, trend
 * over time. Rising R precedes SoH decay by months on LFP.
 *
 * Pack voltage isn't recorded today (pack-voltage is the SHP2-bus
 * voltage at the inverter), so we derive R at the inverter-bus level:
 * use the DPU's `bat_vol` and `bat_amp` series. That gives ONE R per
 * DPU — not per pack — but it's a real, rising-R signal.
 *
 * Cached 30 min.
 * =================================================================== */

const IR_TTL_MS = 30 * 60 * 1000;
const IR_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
const IR_DELTA_I_MIN_A = 5;     // require ≥ 5 A change for a clean dV/dI
// v0.13.3 — widened 60_000 → 120_000. At a 10-60 s poll cadence the old bound
// sat right on the poll boundary, so most adjacent pairs fell outside it and
// produced 0 samples. 120 s admits one-poll-apart pairs at the slow end of the
// cadence. NOTE: this is a mild improvement, NOT a fix — dV/dI over 10-120 s is
// dominated by OCV/SoC drift, not the pack's Ohmic R, so this engine cannot
// truly converge from a polled series. Honest reporting (insufficient-cadence,
// below) does the rest; real IR needs high-rate capture (deferred).
const IR_DELTA_T_MAX_MS = 120_000;
// v0.9.59 — steady-state windowing. A clean dV/dI sample needs the bus to be
// in a quiet operating point on BOTH sides of the step — otherwise we're
// measuring a transient (motor inrush, MPPT chase after a cloud, inverter
// load-step) and the "resistance" we compute is dominated by the slew
// dynamics, not the pack's actual cell + interconnect Ohmic loss.
//
// Heuristic: for each candidate (V,A) pair (i, i+1), scan all samples within
// the prior 5 s ending at i and the following 5 s starting at i+1. If any
// consecutive |dA|/Δt within either window exceeds IR_STEADY_DIDT_MAX_A_PER_S,
// reject the pair as transient. This filters out the very class of step
// events that contaminate the trend most badly (a 30-day median is robust
// against a single outlier but a single noisy day still walks the line).
// v0.10.4 — the original 1 A/s bound was self-defeating: with sub-second DPU
// sampling, the candidate ≥5 A step's OWN settling ramps the surrounding ±5 s
// windows well past 1 A/s, so essentially every valid step was rejected and
// the engine produced 0 samples (stuck "learning" indefinitely). 3 A/s still
// rejects the violent transients we care about (inverter load-steps and motor
// inrush run 10+ A/s) while admitting normal post-step settling; the 3 s
// window narrows the neighborhood we require to be quiet.
const IR_STEADY_WINDOW_MS = 3_000;
const IR_STEADY_DIDT_MAX_A_PER_S = 3;
// Tightened sanity band: > 100 mΩ is a failed pack (not a measurement worth
// median-aging into the trend); < 2 mΩ is below the resolution of the
// inverter-bus dV/dI signal. Was [1, 500] mΩ — let through bus-noise.
const IR_R_MIN_MILLI = 2;
const IR_R_MAX_MILLI = 100;
// v1.22.0 (engine-review F27) — trend-publication gates. 10 accepted dV/dI
// pairs over 30 days published a RAW OLS slope (live: −74.46 mΩ/mo) with no
// fit-quality check — the only trend engine here without one — under a
// 'tracking' label. The MEDIANS (recent/baseline R) are robust at 10 samples;
// the slope is not. Publish trendMilliohmsPerMonth only when the fit explains
// ≥ 30% of variance (matches EOL_MIN_R2), the samples span ≥ 14 days (a
// one-burst cluster extrapolated to /month explodes — the F17 CE span-gate
// failure class), and the slope lands under a physical plausibility ceiling:
// LFP bus IR ages well under 1-2 mΩ/mo even near end of life and the
// pack-risk factor saturates at 3, so |slope| past 5 is a regime change or
// noise, never aging. trendR2 is published alongside as a diagnostic.
const IR_TREND_MIN_R2 = 0.3;
const IR_TREND_MIN_SPAN_MS = 14 * 24 * 60 * 60 * 1000;
const IR_TREND_MAX_ABS_MILLI_PER_MONTH = 5;
// v1.22.0 (F27) — the baseline must come from samples strictly OLDER than the
// 7-day 'recent' window. The old first-30%-of-all slice floored at 10 meant
// that at exactly 10 samples the "baseline" WAS the whole series, recent
// included — the baseline-vs-recent comparison measured the data against
// itself. Fewer than 5 pre-recent points → null, not a 2-point "baseline".
const IR_BASELINE_MIN_SAMPLES = 5;

export interface InternalResistanceDevice {
  sn: string;
  device: string;
  coreNum: number | null;
  recentMilliohms: number | null;
  baselineMilliohms: number | null;
  trendMilliohmsPerMonth: number | null;
  /** v1.22.0 (F27) — OLS fit quality of the R-vs-time trend, DIAGNOSTIC ONLY.
   *  Published even when the trend itself is gated null, so the UI/review can
   *  see WHY (low r² vs ceiling vs span). */
  trendR2: number | null;
  samples: number;
  // v0.13.3 — 'insufficient-cadence' is the HONEST terminal state: we have raw
  // V/A history but the 10-60 s poll cadence yields no clean dV/dI pairs, so
  // this will never converge at the current sampling rate. Distinct from
  // 'learning' (has some samples, accumulating toward the ≥10 threshold) so the
  // UI stops showing a perpetual spinner for a measurement that can't complete.
  status: 'tracking' | 'learning' | 'insufficient-cadence' | 'no-data';
}

export interface InternalResistanceReport {
  generatedAt: number;
  devices: InternalResistanceDevice[];
}

let irCache: { ts: number; value: InternalResistanceReport } | null = null;

export function computeInternalResistance(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): InternalResistanceReport {
  if (irCache && Date.now() - irCache.ts < IR_TTL_MS) return irCache.value;
  const now = Date.now();
  const since = now - IR_HISTORY_MS;
  const dpus = allDpus(devices);

  const out: InternalResistanceDevice[] = [];
  for (const d of dpus) {
    // v0.20.0 — one round-trip instead of two (queryMulti returns the same
    // ts-ASC rows per metric; the V/A snapping depends only on that ordering).
    const byMetric = recorder.queryMulti(d.sn, ['bat_vol', 'bat_amp'], since, now);
    const vPts = byMetric.get('bat_vol') ?? [];
    const aPts = byMetric.get('bat_amp') ?? [];
    if (vPts.length < 30 || aPts.length < 30) {
      out.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
        recentMilliohms: null, baselineMilliohms: null, trendMilliohmsPerMonth: null,
        trendR2: null, samples: 0, status: 'no-data',
      });
      continue;
    }
    // Snap V and A on common timestamps.
    let ai = 0;
    const series: Array<{ ts: number; v: number; a: number }> = [];
    for (const v of vPts) {
      while (ai + 1 < aPts.length && Math.abs(aPts[ai + 1].ts - v.ts) < Math.abs(aPts[ai].ts - v.ts)) ai++;
      const a = aPts[ai];
      if (!a) continue;
      if (Math.abs(a.ts - v.ts) > 30_000) continue;
      series.push({ ts: v.ts, v: v.value, a: a.value });
    }
    // v0.9.59 — steady-state check. Walks from the anchor sample backwards
    // (or forwards) collecting consecutive snaps within `windowMs` and
    // verifies every adjacent |dA|/Δt under the slew bound. Returns false
    // if any pair in the window busts the bound (i.e. the bus was moving).
    // Empty windows count as steady (rare edge case at series ends — better
    // to keep the sample than discard at endpoints).
    const steadyOn = (anchorIdx: number, direction: -1 | 1): boolean => {
      const anchorTs = series[anchorIdx].ts;
      let j = anchorIdx;
      let prev = series[anchorIdx];
      while (true) {
        const next = series[j + direction];
        if (!next) return true;                // ran off the end → call it steady
        if (Math.abs(next.ts - anchorTs) > IR_STEADY_WINDOW_MS) return true; // out of window
        const dtSec = Math.abs(next.ts - prev.ts) / 1000;
        if (dtSec > 0) {
          const slew = Math.abs(next.a - prev.a) / dtSec;
          if (slew >= IR_STEADY_DIDT_MAX_A_PER_S) return false;
        }
        prev = next;
        j += direction;
      }
    };
    // Pairs with significant ΔI: ΔV / ΔI = R (volts / amps). Convert to mΩ.
    // v0.13.3 — track how many adjacent pairs were even close enough in time to
    // be a candidate. If almost none are (the poll cadence is wider than
    // IR_DELTA_T_MAX_MS), the engine is cadence-starved, not "learning".
    const rSamples: Array<{ ts: number; rMilli: number }> = [];
    let pairsWithinCadence = 0;
    for (let i = 1; i < series.length; i++) {
      const a = series[i - 1];
      const b = series[i];
      if (b.ts - a.ts > IR_DELTA_T_MAX_MS) continue;
      pairsWithinCadence++;
      const dI = b.a - a.a;
      if (Math.abs(dI) < IR_DELTA_I_MIN_A) continue;
      // v0.9.59 — reject pairs where either endpoint sits inside a transient.
      // The whole point of this filter is that a 5 A step is a real IR signal
      // only if the bus was quiet before AND after — otherwise we're aging
      // inverter dynamics into our resistance trend.
      if (!steadyOn(i - 1, -1)) continue;
      if (!steadyOn(i, +1)) continue;
      const dV = b.v - a.v;
      const r = (dV / dI) * 1000; // mΩ
      if (!Number.isFinite(r)) continue;
      // v1.22.0 (engine-review F27) — REJECT wrong-signed pairs instead of
      // Math.abs()-coercing them. bat_amp is into-battery-positive (see
      // deriveWholeUnitBatAmp: charging positive, discharging negative), so a
      // genuine Ohmic response has dV/dI > 0 regardless of charge direction
      // (V = OCV + I·R). A negative ratio means the bus voltage moved AGAINST
      // the current step — OCV/SoC drift or a V/A snap race, not resistance —
      // and abs() was silently aging that contamination into the medians and
      // trend as a plausible positive R. (r < IR_R_MIN also drops negatives.)
      if (r < IR_R_MIN_MILLI || r > IR_R_MAX_MILLI) continue;
      rSamples.push({ ts: b.ts, rMilli: r });
    }
    if (rSamples.length < 10) {
      // v0.13.3 — honest stopgap. We have ≥30 raw V/A samples (else 'no-data'
      // above), but too few clean dV/dI pairs. If the poll cadence itself
      // starves the candidate set — fewer than a handful of adjacent pairs even
      // landed within IR_DELTA_T_MAX_MS — this will NOT converge at the current
      // sampling rate, so report 'insufficient-cadence' rather than a perpetual
      // 'learning' that never finishes. (Real IR needs high-rate capture, which
      // is deferred to a future release.) If pairs WERE within cadence but got
      // rejected as transient/out-of-band, we're genuinely still accumulating →
      // keep 'learning'.
      const IR_MIN_CANDIDATE_PAIRS = 5;
      const status = pairsWithinCadence < IR_MIN_CANDIDATE_PAIRS ? 'insufficient-cadence' : 'learning';
      out.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
        recentMilliohms: null, baselineMilliohms: null, trendMilliohmsPerMonth: null,
        trendR2: null, samples: rSamples.length, status,
      });
      continue;
    }
    const recentCutoff = now - 7 * 24 * 60 * 60 * 1000;
    const recent = rSamples.filter((p) => p.ts >= recentCutoff).map((p) => p.rMilli);
    // v1.22.0 (F27) — baseline drawn ONLY from pre-recent samples (see
    // IR_BASELINE_MIN_SAMPLES). Keeps the original earliest-30% flavor within
    // that older cohort.
    const baseSrc = rSamples.filter((p) => p.ts < recentCutoff);
    const baseline = baseSrc.length >= IR_BASELINE_MIN_SAMPLES
      ? baseSrc.slice(0, Math.max(IR_BASELINE_MIN_SAMPLES, Math.floor(baseSrc.length * 0.3))).map((p) => p.rMilli)
      : [];
    const fit = linregress(rSamples.map((p) => ({ ts: p.ts, value: p.rMilli })));
    // v1.22.0 (F27) — the slope publishes only through the r²/span/ceiling
    // gates (constants above); the medians publish regardless — they are what
    // 'tracking' vouches for.
    const spanMs = rSamples[rSamples.length - 1].ts - rSamples[0].ts;
    const slopePerMonth = fit ? fit.slopePerMs * 30 * 86_400_000 : null;
    const trendPublishable =
      fit != null && slopePerMonth != null &&
      fit.r2 >= IR_TREND_MIN_R2 &&
      spanMs >= IR_TREND_MIN_SPAN_MS &&
      Math.abs(slopePerMonth) <= IR_TREND_MAX_ABS_MILLI_PER_MONTH;
    out.push({
      sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
      recentMilliohms: recent.length ? round2(median(recent)) : null,
      baselineMilliohms: baseline.length ? round2(median(baseline)) : null,
      trendMilliohmsPerMonth: trendPublishable ? round2(slopePerMonth!) : null,
      trendR2: fit ? round2(fit.r2) : null,
      samples: rSamples.length, status: 'tracking',
    });
  }
  const value: InternalResistanceReport = { generatedAt: now, devices: out };
  if (dpus.length > 0 && cacheWritable()) irCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * Forecast-skill calibration (v0.7.5).
 *
 * We never actually persisted yesterday's forecast, but the learned
 * solarModel coefficient × historical GHI IS a hindcast — apply the
 * model to the past 7 days of GHI to derive "what the model would
 * have predicted" and compare with what actually happened. Reports
 * mean absolute error, bias, and per-day breakdown — and exposes a
 * bias factor (sum(actual) / sum(predicted)) that callers can apply
 * to today's forecast as a correction.
 *
 * Cached 1 h.
 * =================================================================== */

const FORECAST_SKILL_TTL_MS = 60 * 60 * 1000;

export interface ForecastSkillDay {
  date: string;
  predictedKwh: number;
  actualKwh: number;
  errorKwh: number;
  errorPct: number | null;
  // v0.13.1 — false when the day had ZERO GHI coverage (no weather irradiance
  // for any hour). Such a day can't be hindcast — predictedKwh collapses to 0
  // and errorPct would read a phantom -100%. The UI should show "no data", not
  // a -100% miss. Days 4-7 used to be uncovered once the in-memory weather
  // cache (3-day window) was the only GHI source; the recorder ghi_wm2 series
  // now backfills a week, but a true gap still flags weatherCovered:false.
  weatherCovered: boolean;
  // v1.10.0 (review F4) — true when a wired home Core reported under 80% of the
  // day's daylight hours: the "actual" PV for that day is missing TELEMETRY,
  // not missing sunlight, so the day is shown but excluded from MAE/bias (its
  // errorPct is null). Keeps the 06-29-style wedge from being scored as a
  // phantom +29% over-forecast.
  coverageGap?: boolean;
  /**
   * v1.196.0 — true when the recorded pool membership that day did not hold every Core the
   * solar model was fitted on, in person or through the Core then in its panel slot
   * (skillRosterByDay): a Core added through a slot nobody held, or a day on which the
   * Cores changed. The pool lacked an array the model expects, so the day is shown but its
   * errorPct is null and it stays out of MAE, the bias factor and the PV band calibration.
   */
  offRoster?: boolean;
  /**
   * v1.196.0 — true when the day was measured on the Core(s) that then held a current home
   * Core's panel slot: a day before a like-for-like swap, scored on that day's own Cores
   * (the incoming Core took over the departing Core's PV array).
   */
  predecessorCores?: boolean;
}

export interface ForecastSkillReport {
  generatedAt: number;
  days: ForecastSkillDay[];
  meanAbsErrorKwh: number | null;
  meanAbsErrorPct: number | null;
  biasFactor: number | null;       // sum(actual) / sum(predicted), or null if predicted ≈ 0
  windowDays: number;
  /** v1.173.0 (GHI stage 2) — the irradiance basis this report was scored on. */
  ghiBasis?: ForecastSkillGhiBasis;
  /**
   * v1.196.0 — window days that start before the membership record (skillRosterByDay
   * `unrecorded`): measured on the current home Cores and judged on telemetry coverage alone.
   */
  unrecordedRosterDays?: number;
}

// v1.20.0 (review fix) — keyed by windowDays: /api/confidence computes
// forecastDayR2 over 30 days while the UI/probabilistic paths stay on the
// 7-day default; a single slot would silently serve whichever window computed
// first for up to the TTL.
// v1.173.0 (GHI stage 2) — AND by basis (`${windowDays}:${ghiBasis}`): the 30-day window is
// shared by /api/confidence ('realized') and the band calibrator ('first-write'); one slot per
// window would hand the calibrator the realized score for up to the TTL — an unreviewed switch.
// v1.186.5 — `forecastTs` is the generatedAt of the DayForecast the entry was scored against.
const forecastSkillCache = new Map<string, { ts: number; forecastTs: number; value: ForecastSkillReport }>();

/**
 * v0.13.1 — durable GHI lookup keyed by hour-epoch (ms/3.6e6).
 *
 * The in-memory weather cache only spans `past_days` (now 7) and is wiped on
 * restart / refetch, so any consumer that hindcasts more than a few days back
 * lost its irradiance. The recorder now persists `ghi_wm2` under the pseudo-SN
 * "weather" (change-detected, ~24 rows/day), surviving the cache window. Prefer
 * that series; fall back to the live `weather.hours` cache when the recorder is
 * sparse (cold start, before the first persisted fetch). The two are merged so
 * a recorder gap inside the window is patched by whatever the cache still holds.
 *
 * Pure + exported so the per-consumer "did this day have ANY GHI?" check is
 * unit-testable without standing up a real recorder/weather fetch.
 */
export function buildGhiByEpoch(
  recorderRows: Array<{ ts: number; value: number }>,
  cacheHours: WeatherHour[],
): Map<number, number> {
  const out = new Map<number, number>();
  // Cache first, recorder second — the persisted series is the source of truth
  // and overwrites cache entries for the same hour where both exist.
  for (const wh of cacheHours) {
    if (wh.radiationWm2 > 0) out.set(Math.floor(wh.ts / 3_600_000), wh.radiationWm2);
  }
  for (const row of recorderRows) {
    if (row.value > 0) out.set(Math.floor(row.ts / 3_600_000), row.value);
  }
  return out;
}

/**
 * v0.13.1 — backfill `wxByHour` + `ghiByEpoch` (keyed by hour-epoch) from the
 * recorder-persisted ghi_wm2 / cloud_pct series, so consumers that fit over a
 * window wider than the live weather cache (solar-model training + soiling,
 * 30 days vs a 7-day cache) get irradiance for the older hours.
 *
 * Mutates in place (only sets hours not already present is NOT done here on
 * purpose — the caller layers the live cache on top afterward so fresh hours
 * win). cloud_pct is optional; default 0 (treated as clear) when absent, which
 * matches Open-Meteo's "no cloud reported" and keeps soiling's clear-sky gate
 * permissive. Pure + exported for unit testing.
 */
export function mergeRecorderWeather(
  wxByHour: Map<number, WeatherHour>,
  ghiByEpoch: Map<number, number>,
  ghiRows: Array<{ ts: number; value: number }>,
  cloudRows: Array<{ ts: number; value: number }>,
): void {
  const cloudByEpoch = new Map<number, number>();
  for (const c of cloudRows) cloudByEpoch.set(Math.floor(c.ts / 3_600_000), c.value);
  for (const g of ghiRows) {
    const he = Math.floor(g.ts / 3_600_000);
    ghiByEpoch.set(he, g.value);
    wxByHour.set(he, {
      ts: he * 3_600_000,
      radiationWm2: g.value,
      cloudCoverPct: cloudByEpoch.get(he) ?? 0,
      tempC: 0, // not persisted — soiling/training don't read tempC
    });
  }
}

/** v0.13.1 — true when ANY hour of the local day [dayStart, dayStart+24h) has GHI. */
export function dayHasGhiCoverage(ghiByEpoch: Map<number, number>, dayStartMs: number): boolean {
  const startEpoch = Math.floor(dayStartMs / 3_600_000);
  for (let h = 0; h < 24; h++) if (ghiByEpoch.has(startEpoch + h)) return true;
  return false;
}

/** v1.173.0 (GHI stage 2) — which irradiance a forecast-skill hindcast scores against.
 *  'first-write' — recorder `ghi_wm2` (the FIRST value written per hour = a ~3-4-day-lead
 *    forecast) winning over the live cache: the pre-stage-2 basis, byte-identical, and the
 *    DEFAULT. The PV band calibrator (skillFrac, bandSigmaCal, bandCoveredDays / bandRealizedCoveragePct → the
 *    night-charge basis gate, realizedDailyErrHalfFrac → the night-charge multi-day widening)
 *    stays on it until a policy decision; an omitted argument can never move the gate.
 *  'realized' — `ghi_wm2_realized` > live cache > `ghi_wm2`, for MODEL-skill display. */
export type ForecastSkillGhiBasis = 'first-write' | 'realized';

/** v1.173.0 (GHI stage 2) — the ONE reader of the realized series outside the recorder
 *  (realizedGhiCapture.test.ts pins this function and the exact set of its callers). The
 *  metric is a literal here because analytics.ts only type-imports recorder.ts: a value import
 *  of the recorder's constant would pull the recorder module into the analytics worker. */
export function queryRealizedGhi(recorder: Recorder, sinceMs: number, untilMs: number): Array<{ ts: number; value: number }> {
  return recorder.query('weather', 'ghi_wm2_realized', sinceMs, untilMs, 3600);
}

/** v1.173.0 (GHI stage 2) — recorder GHI rows with every hour that has a realized reading
 *  replaced by it. Hours without one (before capture began 2026-09-06 17:00 MST — past_days=7
 *  cannot backfill —, capture gaps, future hours) keep their `ghi_wm2` row, so no consumer loses
 *  coverage it had. A non-finite or negative realized value is ignored. One row per hour,
 *  ascending by ts. Pure + exported. */
export function preferRealizedGhiRows(
  firstWriteRows: ReadonlyArray<{ ts: number; value: number }>,
  realizedRows: ReadonlyArray<{ ts: number; value: number }>,
): Array<{ ts: number; value: number }> {
  const byHour = new Map<number, { ts: number; value: number }>();
  for (const r of firstWriteRows) byHour.set(Math.floor(r.ts / 3_600_000), r);
  for (const r of realizedRows) {
    if (Number.isFinite(r.value) && r.value >= 0) byHour.set(Math.floor(r.ts / 3_600_000), r);
  }
  return [...byHour.values()].sort((a, b) => a.ts - b.ts);
}

/** v1.173.0 (GHI stage 2) — buildGhiByEpoch for the 'realized' basis. Precedence: realized row >
 *  live cache > first-write row. The cache beats `ghi_wm2` because its past hours ARE the
 *  provider's past-hour estimate — that is what covers the hours a restart leaves uncaptured
 *  (ghiPersistTick first runs at boot+45 min, and captures only up to the cache's fetch time). A
 *  realized row beats the cache because it is persisted and shared, while each thread's cache is
 *  refetched on restart: a restart must not change what a scored day was scored against. A
 *  realized 0 is an explicit dark hour and removes any value below it; zeros never count as
 *  coverage (the same rule as buildGhiByEpoch). Pure + exported. */
export function buildRealizedGhiByEpoch(
  firstWriteRows: ReadonlyArray<{ ts: number; value: number }>,
  realizedRows: ReadonlyArray<{ ts: number; value: number }>,
  cacheHours: WeatherHour[],
): Map<number, number> {
  const out = new Map<number, number>();
  for (const row of firstWriteRows) if (row.value > 0) out.set(Math.floor(row.ts / 3_600_000), row.value);
  for (const wh of cacheHours) if (wh.radiationWm2 > 0) out.set(Math.floor(wh.ts / 3_600_000), wh.radiationWm2);
  for (const row of realizedRows) {
    if (!Number.isFinite(row.value) || row.value < 0) continue;
    const he = Math.floor(row.ts / 3_600_000);
    if (row.value > 0) out.set(he, row.value); else out.delete(he);
  }
  return out;
}

/**
 * v0.13.1 — P3-4: diurnal baseline predictor for the forecast backtest.
 *
 * The old "typical-day-baseline" backtester predicted a FLAT
 * typicalPvWhPerDay/24 for every hour — including 2am. Against real PV (≈0 all
 * night, a midday hump) that flat line has essentially no correlation with the
 * actual shape, so R² came out ≈0 (a measured r2≈-0.0006). A solar baseline
 * that doesn't know night from noon isn't a baseline worth scoring against.
 *
 * Given the 24-slot typical-day PV curve (Wh per hour-of-day, e.g.
 * DayForecast.pvCurve / the per-hour buckets that already sum to
 * typicalPvWhPerDay), return predict(hourStartMs) → pvCurve[hourOfDay]. Night
 * slots are ≈0 and the noon slot ≈peak, so the baseline tracks the diurnal
 * shape and yields a real (positive) R². Pure + exported so the backtest route
 * can build the predictor from the curve instead of a scalar.
 */
export function diurnalBaselinePredictor(pvCurveWhPerHour: number[]): (hourStartMs: number) => number {
  // Defensive copy + normalize to 24 finite slots so a short/NaN curve can't
  // poison the predictor (it's fed across a worker boundary).
  const curve = new Array(24).fill(0);
  for (let h = 0; h < 24; h++) {
    const v = pvCurveWhPerHour[h];
    curve[h] = Number.isFinite(v) && v > 0 ? v : 0;
  }
  return (hourStartMs: number) => curve[siteHour(hourStartMs)];
}

/**
 * v0.93.0 (audit #3) — ALARM-FACING PV bias correction.
 *
 * The forecast-skill hindcast computes a biasFactor = sum(actual)/sum(predicted)
 * over mature weather-covered days (≈0.62 in the field: the GHI→PV model
 * OVER-predicts on cloudy days). Before this fix that factor fed the confidence
 * report ONLY — the alarm-facing forecast.hours[].forecastPvW series (which
 * computeRunway, computeMultiDayForecast, and computeProbabilistic all consume)
 * used the RAW model PV. Over-predicted PV shrinks the runway deficit → latent
 * islanding UNDER-alarm.
 *
 * This helper recomputes that factor from the SAME solar model + GHI + actual PV
 * the caller already has in scope, then returns a CLAMPED, GUARDED scalar to
 * multiply forecast PV by BEFORE the alarm consumers see it:
 *   • clamp(factor, [0.5, 1.2]) — never trust an extreme hindcast ratio; a
 *     factor < 1 (over-prediction) shortens runway = the SAFE islanded direction,
 *     and the 1.2 ceiling caps any runway-LENGTHENING (under-prediction) correction.
 *   • REQUIRE ≥ 3 mature weather-covered days before activating — same maturity
 *     gate the skill stats use (predKwh/actKwh non-degenerate). Fewer ⇒ 1.0.
 *   • FALL BACK to 1.0 (no-op) whenever the ratio is null/degenerate.
 * Self-activating: a no-op until the hindcast data matures, so it is safe to ship.
 *
 * Pure + exported so the guard test can pin the gate/clamp without a live recorder.
 */
export const PV_BIAS_CLAMP_LO = 0.5;
export const PV_BIAS_CLAMP_HI = 1.2;
export const PV_BIAS_MIN_MATURE_DAYS = 3;

// v1.10.0 (review F4/F11) — per-core coverage gates. The 30-day ground-truth
// review found that hours/days where a wired home Core recorded ZERO telemetry
// were being scored as ZERO SUNLIGHT: (F4) the bias hindcast scored the
// 06-29→07-02 Core1+Core2 cloud blackout as a 37% over-forecast and crashed the
// alarm-facing pvBiasFactor to 0.63 (truth ~1.15) for ~a week; (F11) 31% of the
// solar model's training pairs had <3 cores reporting, deflating the fitted
// coefficients 11-23% below a full-coverage fit. Missing telemetry must be
// EXCLUDED, never averaged in as darkness.
export const PV_COVERAGE_MIN_FRAC = 0.8;              // a core must report ≥80% of a day's daylight hours
export const SOLAR_FIT_MIN_FULL_COVERAGE_HOURS = 72;  // ≈3 days of daylight pairs before the gated fit is trusted

/** v1.10.0 (review F4) — per-local-day, per-core telemetry coverage over the
 *  day's DAYLIGHT hours (GHI > DAYLIGHT_GHI). A day is `covered` only when
 *  EVERY core it is measured on reported at least `minFrac` of that day's
 *  daylight hour-epochs: every SN in `pvBySn`, or (v1.196.0) the SNs `coresOn`
 *  names for that day, where an SN with no series in `pvBySn` reported nothing.
 *  Days with no daylight GHI at all are neutral (`covered: true`, daylightHours
 *  0) — the existing dayHasGhiCoverage gate already excludes them from every
 *  consumer. A core that is dark for the WHOLE window fails every day, driving
 *  the bias factor to its neutral 1.0 no-op — the safe posture when the actuals
 *  are unmeasurable. Pure + exported for tests.
 *
 *  v1.196.0 — ONE rule for both consumers: a core with no readings on a day is a
 *  gap that day, whatever the reason. v1.93.0/v1.94.0 exempted a core on the
 *  skill path until its first in-window sample ("had not joined yet"), but no
 *  rows is also what a blackout already running when the window began produces,
 *  and what several Cores returning on different days after a fleet-wide outage
 *  produce: the dark Core's missing share was then scored as a forecast miss
 *  (+50% a day with one of three Cores dark, +200% with two). Whether a Core
 *  was in the pool on a day is now read from the membership record
 *  (skillRosterByDay), not inferred from the telemetry being checked; the
 *  skill path passes the day's Cores as `coresOn`. */
export function coreCoverageByDay(
  ghiByEpoch: Map<number, number>,
  pvBySn: Map<string, Array<{ ts: number; value: number }>>,
  todayStartMs: number,
  windowDays: number,
  minFrac = PV_COVERAGE_MIN_FRAC,
  coresOn?: (dayStartMs: number) => readonly string[],
): Map<number, { covered: boolean; daylightHours: number; worstSn: string | null; worstFrac: number | null }> {
  // Bucket each SN's samples once into hour-epoch presence sets.
  const presentBySn = new Map<string, Set<number>>();
  for (const [sn, pts] of pvBySn) {
    const set = new Set<number>();
    for (const p of pts) set.add(Math.floor(p.ts / 3_600_000));
    presentBySn.set(sn, set);
  }
  const out = new Map<number, { covered: boolean; daylightHours: number; worstSn: string | null; worstFrac: number | null }>();
  for (let i = windowDays; i >= 1; i--) {
    // CA26 — calendar days back in the site zone (a fixed 24 h step lands an hour off across DST).
    const dayStart = siteShiftDaysMs(todayStartMs, -i);
    const dayEnd = siteShiftDaysMs(dayStart, 1);
    const daylight: number[] = [];
    for (let hourStart = dayStart; hourStart < dayEnd; hourStart += 3_600_000) {
      const he = Math.floor(hourStart / 3_600_000);
      const ghi = ghiByEpoch.get(he);
      if (ghi != null && ghi > DAYLIGHT_GHI) daylight.push(he);
    }
    if (daylight.length === 0) {
      out.set(dayStart, { covered: true, daylightHours: 0, worstSn: null, worstFrac: null });
      continue;
    }
    let covered = true;
    let worstSn: string | null = null;
    let worstFrac: number | null = null;
    for (const sn of coresOn ? coresOn(dayStart) : presentBySn.keys()) {
      const present = presentBySn.get(sn);
      const hit = present ? daylight.reduce((n, he) => n + (present.has(he) ? 1 : 0), 0) : 0;
      const frac = hit / daylight.length;
      if (worstFrac == null || frac < worstFrac) { worstFrac = frac; worstSn = sn; }
      if (frac < minFrac) covered = false;
    }
    out.set(dayStart, { covered, daylightHours: daylight.length, worstSn, worstFrac });
  }
  return out;
}

/** v1.196.0 — skillRosterByDay's per-day verdict (see there). */
export type SkillRosterVerdict = 'on-roster' | 'predecessor' | 'off-roster' | 'unrecorded';

/**
 * v1.196.0 — how a past day's actual PV is measured for the forecast-skill hindcast, from the
 * membership record (membership-history.json, membershipHistory.ts), per day of the window:
 *
 *  - `on-roster`   — every Core the solar model was fitted on (`modelSns`) was in the pool all day
 *                    (a pool with more Cores than that, before a Core left, counts: the actual is
 *                    summed over the model's Cores alone). Measured on `modelSns`.
 *  - `predecessor` — a model Core was not yet in the pool, but the Core that then held its panel
 *                    slot was (a like-for-like swap: the Core taking a slot takes over the departing
 *                    Core's PV array), and a fresh panel reading confirmed the record through the day
 *                    (membershipConfirmedDuring). Measured on that day's Cores, `sns` (standInCores).
 *  - `off-roster`  — a model Core was in neither form (it was added through a slot nobody held, or
 *                    the entry carries no slot map), the day's Cores changed during the day, or the
 *                    day would be a stand-in day the record cannot vouch for. Not scored: the pool
 *                    lacked an array the model was fitted on, or may have.
 *  - `unrecorded`  — the day starts before the record (a fresh install, a lost file, entries past
 *                    the 64-entry cap). Measured on `modelSns`, judged on telemetry coverage alone.
 *
 * Memberships held under MEMBERSHIP_GLITCH_MS are folded away (membershipsDuring). Pure.
 */
export function skillRosterByDay(
  history: MembershipHistory | null,
  modelSns: readonly string[],
  todayStartMs: number,
  windowDays: number,
): Map<number, { verdict: SkillRosterVerdict; sns: string[] }> {
  const model = [...modelSns].sort();
  const slotOf = history ? latestSlotOf(history, model) : new Map<string, string>();
  const out = new Map<number, { verdict: SkillRosterVerdict; sns: string[] }>();
  for (let i = windowDays; i >= 1; i--) {
    const dayStart = siteShiftDaysMs(todayStartMs, -i); // CA26
    const inForce = history ? membershipsDuring(history, dayStart, siteShiftDaysMs(dayStart, 1)) : null;
    if (inForce == null) { out.set(dayStart, { verdict: 'unrecorded', sns: model }); continue; }
    let cores: string[] | null = null;
    for (const e of inForce) {
      const c = standInCores(e, model, slotOf);
      if (c == null || (cores != null && c.join(',') !== cores.join(','))) { cores = null; break; }
      cores = c;
    }
    if (cores == null) out.set(dayStart, { verdict: 'off-roster', sns: model });
    else if (cores.join(',') === model.join(',')) out.set(dayStart, { verdict: 'on-roster', sns: cores });
    // A stand-in only on a day the record vouches for. A swap made while the panel was cloud-offline
    // (its projection is kept verbatim) or the add-on stopped is recorded only when the panel next
    // reads fresh; until then the record still names the departed Core, on the bench by then, and
    // its bench rows would be scored as the array's.
    else if (!(history && membershipConfirmedDuring(history, dayStart, siteShiftDaysMs(dayStart, 1)))) out.set(dayStart, { verdict: 'off-roster', sns: model });
    else out.set(dayStart, { verdict: 'predecessor', sns: cores });
  }
  return out;
}

/** v1.10.0 (review F11) — sum per-core hourly PV maps into a fleet map using
 *  ONLY hour-epochs where EVERY contributing core reported (the intersection),
 *  so a cloud-wedged core's absence can't masquerade as a low-output hour and
 *  deflate the fitted GHI→PV coefficients. A core with ZERO samples in the
 *  whole window is skipped from the requirement (it adds nothing to any sum,
 *  and requiring it would empty the intersection). If fewer than
 *  `minFullHours` full-coverage hours exist (young install / long blackout),
 *  falls back to the ungated union sum — the pre-v1.10.0 behaviour — rather
 *  than fitting on a sliver. Pure + exported for tests. */
export function fullCoverageFleetPv(
  perCore: Array<Map<number, number>>,
  minFullHours = SOLAR_FIT_MIN_FULL_COVERAGE_HOURS,
): { map: Map<number, number>; usedFullCoverageOnly: boolean; fullHours: number; unionHours: number } {
  const contributing = perCore.filter((m) => m.size > 0);
  const union = new Map<number, number>();
  for (const m of contributing) for (const [he, pv] of m) union.set(he, (union.get(he) ?? 0) + pv);
  if (contributing.length <= 1) {
    return { map: union, usedFullCoverageOnly: false, fullHours: union.size, unionHours: union.size };
  }
  const gated = new Map<number, number>();
  const [first, ...rest] = contributing;
  for (const [he, pv] of first) {
    let sum = pv;
    let all = true;
    for (const m of rest) {
      const v = m.get(he);
      if (v == null) { all = false; break; }
      sum += v;
    }
    if (all) gated.set(he, sum);
  }
  if (gated.size < minFullHours) {
    return { map: union, usedFullCoverageOnly: false, fullHours: gated.size, unionHours: union.size };
  }
  return { map: gated, usedFullCoverageOnly: true, fullHours: gated.size, unionHours: union.size };
}

export function computePvBiasCorrection(
  solarModel: SolarResponseModel,
  ghiByEpoch: Map<number, number>,
  pvBySn: Map<string, Array<{ ts: number; value: number }>>,
  todayStartMs: number,
  windowDays = 7,
  log?: (msg: string) => void,
): number {
  // v1.10.0 (review F4) — exclude hindcast days where any wired core's
  // telemetry is materially missing: those days score missing DATA as missing
  // SUNLIGHT and whipsaw the alarm-facing factor (0.63 during the 06-29 wedge).
  const coverage = coreCoverageByDay(ghiByEpoch, pvBySn, todayStartMs, windowDays);
  let totalPred = 0, totalAct = 0, matureDays = 0;
  for (let i = windowDays; i >= 1; i--) {
    const dayStart = siteShiftDaysMs(todayStartMs, -i); // CA26
    const dayEnd = siteShiftDaysMs(dayStart, 1);
    // Same "day had ANY irradiance" coverage gate the skill hindcast uses.
    if (!dayHasGhiCoverage(ghiByEpoch, dayStart)) continue;
    const cov = coverage.get(dayStart);
    if (cov && !cov.covered) {
      // v1.88.0 — this fired on EVERY evaluation (96× per excluded day in the
      // 08-05 review, 7% of log bytes). One line per (day, core) is the fact.
      const exclKey = `${siteYmd(dayStart)}:${cov.worstSn}`;
      if (!pvBiasExclusionLogged.has(exclKey)) {
        pvBiasExclusionLogged.add(exclKey);
        if (pvBiasExclusionLogged.size > 64) pvBiasExclusionLogged.delete(pvBiasExclusionLogged.values().next().value!);
        log?.(`pv-bias: excluded ${siteYmd(dayStart)} — core ${cov.worstSn} reported ${Math.round((cov.worstFrac ?? 0) * 100)}% of daylight hours (telemetry gap, not weather)`);
      }
      continue;
    }
    let predWh = 0, actWh = 0;
    for (let hourStart = dayStart; hourStart < dayEnd; hourStart += 3_600_000) {
      const he = Math.floor(hourStart / 3_600_000);
      const ghi = ghiByEpoch.get(he);
      const resp = solarModel.hourly[siteHour(hourStart)];
      if (ghi != null && resp.coeff != null) predWh += resp.coeff * ghi;
      for (const pts of pvBySn.values()) {
        const slice = sliceByTsInclusive(pts, hourStart, hourStart + 3_600_000);
        if (slice.length === 0) continue;
        actWh += slice.reduce((s, p) => s + p.value, 0) / slice.length;
      }
    }
    const predKwh = predWh / 1000;
    const actKwh = actWh / 1000;
    // Identical maturity gate to computeForecastSkill's biasFactor accumulation.
    if (predKwh > 0.5 && actKwh > 0.5 && predKwh >= 0.25 * actKwh) {
      totalPred += predKwh; totalAct += actKwh; matureDays++;
    }
  }
  // Insufficient mature coverage OR degenerate ratio ⇒ no-op.
  if (matureDays < PV_BIAS_MIN_MATURE_DAYS || totalPred <= 0.5) return 1.0;
  const raw = totalAct / totalPred;
  if (!Number.isFinite(raw) || raw <= 0) return 1.0;
  return Math.min(PV_BIAS_CLAMP_HI, Math.max(PV_BIAS_CLAMP_LO, raw));
}

export async function computeForecastSkill(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  forecast: DayForecast | null,
  windowDays = 7,
  ghiBasis: ForecastSkillGhiBasis = 'first-write',
  /**
   * v1.196.0 — the pool membership record each past day is measured against (skillRosterByDay).
   * Omitted: the recorder's record, read on a cache miss (curtailmentMembershipHistory: none
   * outside the add-on unless CURTAIL_MEMBERSHIP_HISTORY_PATH names one). Null: no record, so
   * every day is `unrecorded`.
   */
  membership?: MembershipHistory | null,
  /**
   * v1.204.0 — the basis scored. 'alarm' (omitted): the alarm model against the home Cores' own
   * pv_total, exactly as before. 'planning': the planning layer's model against the resolver's
   * per-slot hours, field hours on admitted days only, the window ending at the start of the planning
   * layer's day E (computePlanningForecastSkill); its cache key carries the basis and E.
   */
  basis?: { kind: 'planning'; planning: PlanningForecast },
): Promise<ForecastSkillReport> {
  if (basis?.kind === 'planning') return computePlanningForecastSkill(devices, recorder, forecast, basis.planning, windowDays, ghiBasis, membership);
  const cacheKey = `${windowDays}:${ghiBasis}`;
  // v1.186.5 — a hit is valid only for the forecast it was scored against. The hindcast
  // pairs THIS forecast's solar model with the actual PV of the current home Cores, so a
  // skill scored on a forecast fit to a partial device map (a boot before every Core has
  // reported: 2026-09-27 21:06 restart, model fit on one Core's PV) under-predicts every
  // day by the missing Cores' share. Keyed by time alone it was served for the full hour:
  // the 21:30 night-charge plan read "PV band coverage 7%" off it and cancelled an armed
  // 66 kWh charge, although a re-score at 22:14 read 97%. (A null forecast still reads a
  // fresh entry, as before.)
  const skillHit = forecastSkillCache.get(cacheKey);
  if (skillHit && Date.now() - skillHit.ts < FORECAST_SKILL_TTL_MS
      && (forecast == null || skillHit.forecastTs === forecast.generatedAt)) return skillHit.value;
  const now = Date.now();
  const emptyVal = (): ForecastSkillReport => ({
    generatedAt: now, days: [], meanAbsErrorKwh: null, meanAbsErrorPct: null,
    biasFactor: null, windowDays, ghiBasis,
  });
  if (!forecast) return emptyVal();
  // v1.186.5 — nor is one scored on a structurally incomplete forecast at all (no SoC
  // basis, cold load or PV history): that forecast lives ~150 s and its model is not the
  // plant's. The empty value is never cached, so the next call scores the complete one.
  if (forecast.structurallyIncomplete) return emptyVal();
  const weather = await getWeather();
  if (!weather) return emptyVal();
  // v0.21.0 — scope the actuals to SHP2-connected home DPUs, matching the
  // predictor (the solar model + typical-PV curve are built from home DPUs
  // only — v0.9.76). The hindcast previously summed actual PV over EVERY DPU
  // including bench spares, biasing the skill metric on a fleet with spare
  // panels. (No-op when no SHP2 is observed: isShp2Connected returns true for
  // all, so the empty-membership fallback keeps every DPU.)
  const connected = shp2ConnectedDpuSns(devices);
  const dpus = Object.values(devices).filter(
    (d) => d.projection?.kind === 'dpu' && isShp2Connected(d.sn, connected),
  ) as Array<DeviceSnapshot & { projection: DpuProjection }>;
  if (dpus.length === 0) return emptyVal();
  // v1.186.5 — the model and the actuals must cover the SAME Cores. The forecast's model
  // was fitted on the home Cores in the map it was built from; `dpus` is the map now. A
  // mismatch (a boot-time map that had not yet seen every Core) under-predicts every day
  // by the missing Cores' share, so it is not scored (empty, uncached) until they agree.
  if (forecast.solarModelSns && forecast.solarModelSns.join(',') !== homeModelSns(devices).join(',')) {
    return emptyVal();
  }

  // Hindcast: model.coeff[h] × GHI(h) for each past hour → predicted W.
  // Integrate hourly across each past day. Compare with actual hourly PV avg.
  const todayStart = startOfLocalDayMs();
  // v0.13.1 — GHI from the DURABLE recorder series first, the 3-day in-memory
  // cache as fallback. The cache only spans `past_days` and is wiped on restart,
  // so days 4-7 had ZERO irradiance and hindcast to predKwh=0 → a phantom
  // errorPct=-100%. The recorder persists ghi_wm2 under SN "weather" over the
  // whole window, so days >3 ago now have real GHI to hindcast against.
  // v1.173.0 (GHI stage 2) — that "recorder first, cache as fallback" order now holds only
  // for the 'first-write' basis (see ForecastSkillGhiBasis): `ghi_wm2` is the first-write
  // ~3-4-day-lead forecast, not realized irradiance. 'first-write' is byte-identical to
  // before and is what the band calibrator scores on; only callers that opt in with
  // 'realized' score against realized > cache > first-write (buildRealizedGhiByEpoch).
  const windowStart = siteShiftDaysMs(todayStart, -windowDays);
  const ghiRows = recorder.query('weather', 'ghi_wm2', windowStart, now, 3600);
  const ghiByEpoch = ghiBasis === 'realized'
    ? buildRealizedGhiByEpoch(ghiRows, queryRealizedGhi(recorder, windowStart, now), weather.hours)
    : buildGhiByEpoch(ghiRows, weather.hours);

  // v1.196.0 — each past day is measured on the Cores the membership record says were in the
  // pool that day, not on today's Cores applied to 30 days of history (skillRosterByDay): the
  // current home Cores; that day's own Cores before a like-for-like swap (the Core taking a
  // slot takes over the departing Core's PV array); or not at all (offRoster) when the pool
  // lacked an array the model was fitted on — after a Core is ADDED, only days on the new
  // set of Cores score. Days before the record are measured on the current Cores.
  const dpuSns = dpus.map((d) => d.sn);
  const history = membership === undefined ? curtailmentMembershipHistory() : membership;
  const roster = skillRosterByDay(history, dpuSns, todayStart, windowDays);
  const coresOn = (dayStartMs: number): readonly string[] => {
    const r = roster.get(dayStartMs);
    return r?.verdict === 'predecessor' ? r.sns : dpuSns;
  };

  // v0.21.0 — fetch each DPU's full pv_total series ONCE for the whole hindcast
  // window, then slice each hour in memory (was one SQLite query per hour per
  // DPU = windowDays×24×DPUs synchronous calls per cold recompute). The
  // inclusive slice reproduces the recorder's bounds, so the per-hour mean
  // below is bit-identical. v1.196.0 — and each predecessor Core's, by SN (it
  // may be on the bench now, or gone from the device list).
  const pvBySn = new Map<string, Array<{ ts: number; value: number }>>();
  for (const sn of dpuSns) {
    pvBySn.set(sn, recorder.query(sn, 'pv_total', windowStart, todayStart));
  }
  for (const r of roster.values()) {
    for (const sn of r.sns) if (!pvBySn.has(sn)) pvBySn.set(sn, recorder.query(sn, 'pv_total', windowStart, todayStart));
  }

  // v1.10.0 (review F4) — per-core daylight coverage per day: a day where a
  // wired core recorded (nearly) nothing must not be SCORED — its "actual" is
  // missing telemetry, not missing sunlight. Such days previously passed the
  // maturity gate and injected phantom over-forecast errors into MAE/bias
  // (07-04: +29.1% "error" while Core2 recorded zero rows).
  // v1.196.0 — the same all-Cores rule as the pv-bias factor, over the Cores the
  // day is measured on: the v1.93.0/v1.94.0 exemption until a Core's first
  // in-window row is gone (coreCoverageByDay).
  const dayCoverage = coreCoverageByDay(ghiByEpoch, pvBySn, todayStart, windowDays, PV_COVERAGE_MIN_FRAC, coresOn);

  const days: ForecastSkillDay[] = [];
  let totalPred = 0, totalAct = 0, errSum = 0, errCount = 0;
  let unrecordedRosterDays = 0;
  for (let i = windowDays; i >= 1; i--) {
    const dayStart = siteShiftDaysMs(todayStart, -i); // CA26
    const dayEnd = siteShiftDaysMs(dayStart, 1);
    const rosterVerdict = roster.get(dayStart)?.verdict ?? 'unrecorded';
    if (rosterVerdict === 'unrecorded') unrecordedRosterDays++;
    const offRoster = rosterVerdict === 'off-roster';
    const daySns = coresOn(dayStart);
    // v0.13.1 — a day with no irradiance for ANY hour can't be hindcast.
    // Emit errorPct:null + weatherCovered:false instead of a predictedKwh=0 /
    // errorPct=-100 row, and keep it out of the MAE/bias stats (which were
    // already correct — they gate on predKwh/actKwh below).
    const weatherCovered = dayHasGhiCoverage(ghiByEpoch, dayStart);
    const coverageGap = weatherCovered && dayCoverage.get(dayStart)?.covered === false;
    let predWh = 0, actWh = 0;
    for (let hourStart = dayStart; hourStart < dayEnd; hourStart += 3_600_000) {
      const he = Math.floor(hourStart / 3_600_000);
      const ghi = ghiByEpoch.get(he);
      const hod = siteHour(hourStart);
      const resp = forecast.solarModel.hourly[hod];
      if (ghi != null && resp.coeff != null) predWh += resp.coeff * ghi;
      let act = 0;
      for (const sn of daySns) {
        const pts = sliceByTsInclusive(pvBySn.get(sn) ?? [], hourStart, hourStart + 3_600_000);
        if (pts.length === 0) continue;
        act += pts.reduce((s, p) => s + p.value, 0) / pts.length;
      }
      actWh += act;
    }
    const predKwh = predWh / 1000;
    const actKwh = actWh / 1000;
    const errKwh = predKwh - actKwh;
    // v1.10.0 (review F4) — a coverage-gap day's errorPct is null: the actual
    // is unmeasurable, so a percentage "miss" would be a fabrication.
    // v1.196.0 — so is an off-roster day's: its pool lacked an array the model expects.
    const errPct = weatherCovered && !coverageGap && !offRoster && actKwh > 0.5 ? Math.round((errKwh / actKwh) * 1000) / 10 : null;
    days.push({
      date: siteYmd(dayStart),
      predictedKwh: round2(predKwh),
      actualKwh: round2(actKwh),
      errorKwh: round2(errKwh),
      errorPct: errPct,
      weatherCovered,
      ...(coverageGap ? { coverageGap: true } : {}),
      ...(offRoster ? { offRoster: true } : {}),
      ...(rosterVerdict === 'predecessor' ? { predecessorCores: true } : {}),
    });
    // Uncovered days never feed the stats — there's no prediction to score.
    if (!weatherCovered) continue;
    // v1.10.0 (review F4) — telemetry-gap days never feed MAE/bias either:
    // scoring missing data as missing sunlight whipsawed biasFactor to 0.63
    // during the 06-29 wedge and still dragged it 1.23→1.19 via the 07-04 gap.
    if (coverageGap) continue;
    // v1.196.0 — nor off-roster days: the pool lacked an array the model was fitted
    // on, so the actual is short by its share (a new Core's bench rows scored +25%
    // a day against three home arrays).
    if (offRoster) continue;
    // v0.10.4 — only "mature" days feed the skill stats. Warmup days, where
    // the solar model was barely trained and under-predicted grossly (predKwh
    // a small fraction of actual), passed the old `>0.5` gate and dragged
    // biasFactor to a phantom 1.47 (steady-state ≈1.15) — and inflated MAE.
    // Require the prediction to be a non-degenerate fraction of actual.
    if (predKwh > 0.5 && actKwh > 0.5 && predKwh >= 0.25 * actKwh) {
      totalPred += predKwh; totalAct += actKwh;
      errSum += Math.abs(errKwh); errCount++;
    }
  }
  const mae = errCount > 0 ? errSum / errCount : null;
  const meanActual = errCount > 0 ? totalAct / errCount : 0;
  const value: ForecastSkillReport = {
    generatedAt: now, days,
    meanAbsErrorKwh: mae != null ? round2(mae) : null,
    meanAbsErrorPct: mae != null && meanActual > 0.5 ? Math.round((mae / meanActual) * 1000) / 10 : null,
    biasFactor: totalPred > 0.5 ? round2(totalAct / totalPred) : null,
    windowDays,
    ghiBasis,
    unrecordedRosterDays,
  };
  if (dpus.length > 0 && cacheWritable()) forecastSkillCache.set(cacheKey, { ts: now, forecastTs: forecast.generatedAt, value });
  return value;
}

/**
 * v1.204.0 — the forecast skill on the PLANNING basis (computeForecastSkill with basis 'planning').
 * The identity layer is scored as the alarm model is (the same report). Otherwise:
 *  - the model is the planning layer's (planningSolarModel), and its keys must be the house panel's
 *    connected slot keys now, else nothing is scored (empty, uncached), as the alarm path does with Cores;
 *  - the actuals are the resolver's per-slot hours (the planning layer's maps: each slot's Core with its
 *    own pv_total, the field on admitted days only), per slot key, with the same ≥ 80 % daylight coverage
 *    per slot per day;
 *  - the window is the `windowDays` site days before the start of E (L3), so a recompute after midnight
 *    scores the days the evening scored;
 *  - the cache key carries the basis and E.
 */
async function computePlanningForecastSkill(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  forecast: DayForecast | null,
  planning: PlanningForecast,
  windowDays: number,
  ghiBasis: ForecastSkillGhiBasis,
  membership?: MembershipHistory | null,
): Promise<ForecastSkillReport> {
  if (planning.identity) return computeForecastSkill(devices, recorder, forecast, windowDays, ghiBasis, membership);
  const cacheKey = `${windowDays}:${ghiBasis}:planning:${planning.asOfDay}`;
  const hit = forecastSkillCache.get(cacheKey);
  if (hit && Date.now() - hit.ts < FORECAST_SKILL_TTL_MS && hit.forecastTs === planning.generatedAt) return hit.value;
  const now = Date.now();
  const emptyVal = (): ForecastSkillReport => ({
    generatedAt: now, days: [], meanAbsErrorKwh: null, meanAbsErrorPct: null, biasFactor: null, windowDays, ghiBasis,
  });
  if (!forecast || forecast.structurallyIncomplete) return emptyVal();
  const inputs = planningInputsOf.get(planning);
  if (!inputs) return emptyVal();
  // The model and the actuals cover the SAME slots: the planning keys against the house panel's
  // connected slots now.
  const shp2 = findShp2(devices) as (DeviceSnapshot & { projection: Shp2Projection }) | undefined;
  const keysNow = (shp2?.projection.sources ?? [])
    .filter((s) => s.isConnected && !!s.sn && Number.isInteger(s.slot))
    .map((s) => s.slot).sort((a, b) => a - b).map((s) => `${shp2!.sn}#${s}`);
  if (keysNow.length === 0 || keysNow.join(',') !== planning.planningModelKeys.join(',')) return emptyVal();
  const weather = await getWeather();
  if (!weather) return emptyVal();
  const todayStart = siteDayStartMs(planning.asOfDay);
  const windowStart = siteShiftDaysMs(todayStart, -windowDays);
  const ghiRows = recorder.query('weather', 'ghi_wm2', windowStart, todayStart, 3600);
  const ghiByEpoch = ghiBasis === 'realized'
    ? buildRealizedGhiByEpoch(ghiRows, queryRealizedGhi(recorder, windowStart, todayStart), weather.hours)
    : buildGhiByEpoch(ghiRows, weather.hours);
  const pvBySlot = new Map<string, Array<{ ts: number; value: number }>>();
  for (const k of planning.planningModelKeys) pvBySlot.set(k, slotMapPoints(inputs.slotMaps.get(k) ?? new Map(), windowStart, todayStart));
  const dayCoverage = coreCoverageByDay(ghiByEpoch, pvBySlot, todayStart, windowDays);
  const model = planning.planningSolarModel;
  const days: ForecastSkillDay[] = [];
  let totalPred = 0, totalAct = 0, errSum = 0, errCount = 0;
  for (let i = windowDays; i >= 1; i--) {
    const dayStart = siteShiftDaysMs(todayStart, -i);
    const dayEnd = siteShiftDaysMs(dayStart, 1);
    const weatherCovered = dayHasGhiCoverage(ghiByEpoch, dayStart);
    const coverageGap = weatherCovered && dayCoverage.get(dayStart)?.covered === false;
    let predWh = 0, actWh = 0;
    for (let hourStart = dayStart; hourStart < dayEnd; hourStart += 3_600_000) {
      const he = Math.floor(hourStart / 3_600_000);
      const ghi = ghiByEpoch.get(he);
      const resp = model.hourly[siteHour(hourStart)];
      if (ghi != null && resp.coeff != null) predWh += resp.coeff * ghi;
      for (const pts of pvBySlot.values()) {
        const slice = sliceByTsInclusive(pts, hourStart, hourStart + 3_600_000);
        if (slice.length === 0) continue;
        actWh += slice.reduce((s, p) => s + p.value, 0) / slice.length;
      }
    }
    const predKwh = predWh / 1000;
    const actKwh = actWh / 1000;
    const errKwh = predKwh - actKwh;
    const errPct = weatherCovered && !coverageGap && actKwh > 0.5 ? Math.round((errKwh / actKwh) * 1000) / 10 : null;
    days.push({
      date: siteYmd(dayStart), predictedKwh: round2(predKwh), actualKwh: round2(actKwh), errorKwh: round2(errKwh), errorPct: errPct,
      weatherCovered, ...(coverageGap ? { coverageGap: true } : {}),
    });
    if (!weatherCovered || coverageGap) continue;
    if (predKwh > 0.5 && actKwh > 0.5 && predKwh >= 0.25 * actKwh) {
      totalPred += predKwh; totalAct += actKwh;
      errSum += Math.abs(errKwh); errCount++;
    }
  }
  const mae = errCount > 0 ? errSum / errCount : null;
  const meanActual = errCount > 0 ? totalAct / errCount : 0;
  const value: ForecastSkillReport = {
    generatedAt: now, days,
    meanAbsErrorKwh: mae != null ? round2(mae) : null,
    meanAbsErrorPct: mae != null && meanActual > 0.5 ? Math.round((mae / meanActual) * 1000) / 10 : null,
    biasFactor: totalPred > 0.5 ? round2(totalAct / totalPred) : null,
    windowDays,
    ghiBasis,
  };
  if (cacheWritable()) forecastSkillCache.set(cacheKey, { ts: now, forecastTs: planning.generatedAt, value });
  return value;
}

/* ===================================================================
 * Ambient-coupled thermal forecast (v0.7.5).
 *
 * Pack temperature drives degradation. It follows ambient temp +
 * heat-dissipation from charging/discharging. Regress per-pack temp
 * against (outdoor temp, recent load) → predict peak pack temp for
 * the next 24 h. Outdoor temp comes from Open-Meteo's hourly
 * tempC forecast. Cached 1 h.
 * =================================================================== */

const AMBIENT_THERMAL_TTL_MS = 60 * 60 * 1000;
const AMBIENT_THERMAL_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
const AMBIENT_THERMAL_MIN_PAIRS = 30;

export interface AmbientThermalPack {
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  ambientCoeff: number | null;     // °C pack per °C ambient
  loadCoeff: number | null;        // °C pack per kW load
  intercept: number | null;
  r2: number | null;
  samples: number;
  predictedPeak24hC: number | null;
  predictedPeakAtMs: number | null;
}

export interface AmbientThermalReport {
  generatedAt: number;
  packs: AmbientThermalPack[];
}

let ambientThermalCache: { ts: number; value: AmbientThermalReport } | null = null;

/** Two-variable least-squares: y = β0 + β1·x1 + β2·x2. Returns null on near-singular. */
function lstsq2(rows: Array<{ x1: number; x2: number; y: number }>): { b0: number; b1: number; b2: number; r2: number } | null {
  const n = rows.length;
  if (n < AMBIENT_THERMAL_MIN_PAIRS) return null;
  let sx1 = 0, sx2 = 0, sy = 0, sx1x1 = 0, sx2x2 = 0, sx1x2 = 0, sx1y = 0, sx2y = 0;
  for (const r of rows) {
    sx1 += r.x1; sx2 += r.x2; sy += r.y;
    sx1x1 += r.x1 * r.x1; sx2x2 += r.x2 * r.x2; sx1x2 += r.x1 * r.x2;
    sx1y += r.x1 * r.y; sx2y += r.x2 * r.y;
  }
  // Normal equations: [n sx1 sx2; sx1 sx1x1 sx1x2; sx2 sx1x2 sx2x2] · β = [sy; sx1y; sx2y]
  const A = [
    [n, sx1, sx2],
    [sx1, sx1x1, sx1x2],
    [sx2, sx1x2, sx2x2],
  ];
  const b = [sy, sx1y, sx2y];
  // Gaussian elimination, 3×3.
  for (let i = 0; i < 3; i++) {
    let pivot = i;
    for (let j = i + 1; j < 3; j++) if (Math.abs(A[j][i]) > Math.abs(A[pivot][i])) pivot = j;
    if (Math.abs(A[pivot][i]) < 1e-9) return null;
    if (pivot !== i) { [A[i], A[pivot]] = [A[pivot], A[i]]; [b[i], b[pivot]] = [b[pivot], b[i]]; }
    for (let j = i + 1; j < 3; j++) {
      const f = A[j][i] / A[i][i];
      for (let k = i; k < 3; k++) A[j][k] -= f * A[i][k];
      b[j] -= f * b[i];
    }
  }
  const beta = [0, 0, 0];
  for (let i = 2; i >= 0; i--) {
    let s = b[i];
    for (let j = i + 1; j < 3; j++) s -= A[i][j] * beta[j];
    beta[i] = s / A[i][i];
  }
  // Compute r²
  const yMean = sy / n;
  let ssTot = 0, ssRes = 0;
  for (const r of rows) {
    const yHat = beta[0] + beta[1] * r.x1 + beta[2] * r.x2;
    ssTot += (r.y - yMean) ** 2;
    ssRes += (r.y - yHat) ** 2;
  }
  const r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;
  return { b0: beta[0], b1: beta[1], b2: beta[2], r2 };
}

export async function computeAmbientThermalForecast(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): Promise<AmbientThermalReport> {
  if (ambientThermalCache && Date.now() - ambientThermalCache.ts < AMBIENT_THERMAL_TTL_MS) return ambientThermalCache.value;
  const now = Date.now();
  const since = now - AMBIENT_THERMAL_HISTORY_MS;
  const dpus = allDpus(devices);
  const empty = (): AmbientThermalReport => ({ generatedAt: now, packs: [] });
  if (dpus.length === 0) return empty();

  const weather = await getWeather();
  if (!weather) return empty();
  const ambientByHe = new Map<number, number>();
  for (const wh of weather.hours) ambientByHe.set(Math.floor(wh.ts / 3_600_000), wh.tempC);

  const packs: AmbientThermalPack[] = [];
  // v0.9.14 — every consumer of these arrays just buckets to the hour anyway
  // (`Math.floor(p.ts / 3_600_000)`), so we let SQLite do the hour-bucket
  // averaging directly. AMBIENT_THERMAL_HISTORY_MS is 7 days → 168 rows per
  // metric instead of 60 k+. The pack_temp loop below uses the same bucket.
  const HOUR_BUCKET_SEC = 3600;
  for (const d of dpus) {
    // Use total_in + total_out as a proxy for "thermal-generating duty".
    const tinPts = recorder.query(d.sn, 'total_in', since, now, HOUR_BUCKET_SEC);
    const toutPts = recorder.query(d.sn, 'total_out', since, now, HOUR_BUCKET_SEC);
    const tinByHe = new Map<number, number[]>();
    const toutByHe = new Map<number, number[]>();
    for (const p of tinPts) {
      const he = Math.floor(p.ts / 3_600_000);
      const arr = tinByHe.get(he) ?? [];
      arr.push(p.value); tinByHe.set(he, arr);
    }
    for (const p of toutPts) {
      const he = Math.floor(p.ts / 3_600_000);
      const arr = toutByHe.get(he) ?? [];
      arr.push(p.value); toutByHe.set(he, arr);
    }
    for (const pk of d.projection.packs) {
      const tPts = recorder.query(d.sn, `pack${pk.num}_temp`, since, now, HOUR_BUCKET_SEC);
      const tByHe = new Map<number, number[]>();
      for (const p of tPts) {
        const he = Math.floor(p.ts / 3_600_000);
        const arr = tByHe.get(he) ?? [];
        arr.push(p.value); tByHe.set(he, arr);
      }
      const rows: Array<{ x1: number; x2: number; y: number }> = [];
      for (const [he, tArr] of tByHe) {
        const amb = ambientByHe.get(he);
        if (amb == null) continue;
        const tinArr = tinByHe.get(he) ?? [];
        const toutArr = toutByHe.get(he) ?? [];
        const loadW = (tinArr.length ? mean(tinArr) : 0) + (toutArr.length ? mean(toutArr) : 0);
        rows.push({ x1: amb, x2: loadW / 1000, y: mean(tArr) });
      }
      const fit = lstsq2(rows);
      let predictedPeak: number | null = null;
      let predictedPeakAt: number | null = null;
      if (fit) {
        // Predict next 24 h using forecast ambient + most-recent average load.
        const recentLoad = (mean(tinPts.slice(-24).map((p) => p.value)) +
                            mean(toutPts.slice(-24).map((p) => p.value))) / 1000;
        for (const wh of weather.hours) {
          if (wh.ts < now || wh.ts > now + 24 * 3_600_000) continue;
          const pred = fit.b0 + fit.b1 * wh.tempC + fit.b2 * recentLoad;
          if (predictedPeak == null || pred > predictedPeak) {
            predictedPeak = pred;
            predictedPeakAt = wh.ts;
          }
        }
      }
      packs.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), packNum: pk.num,
        ambientCoeff: fit ? round2(fit.b1) : null,
        loadCoeff: fit ? round2(fit.b2) : null,
        intercept: fit ? round2(fit.b0) : null,
        r2: fit ? round2(fit.r2) : null,
        samples: rows.length,
        predictedPeak24hC: predictedPeak != null ? round1(predictedPeak) : null,
        predictedPeakAtMs: predictedPeakAt,
      });
    }
  }
  const value: AmbientThermalReport = { generatedAt: now, packs };
  if (dpus.length > 0 && cacheWritable()) ambientThermalCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * Confidence trend (v0.7.5).
 *
 * R² across the panel's projections (SoH fade, ambient-thermal,
 * GHI→PV) collected at this snapshot. A week-over-week increasing R²
 * means "trust this week's projections more than last week's". This
 * one is computed on demand from current state — no caching needed.
 * =================================================================== */

export interface ConfidenceSnapshot {
  generatedAt: number;
  degradationMedianR2: number | null;
  /** v1.20.0 (engine-review F21) — REPLACED the within-slot median r²
   *  (`solarModelMedianR2`), which was degenerate by construction in a
   *  low-variance climate: it read 0.02 while the same model's day-level
   *  replay scored r²≈0.94, telling the operator a healthy forecast explains
   *  2% of variance. This is the honest headline: Pearson r² of predicted vs
   *  actual daily PV kWh across the skill report's covered days (≥5 days
   *  required, else null). */
  forecastDayR2: number | null;
  thermalMedianR2: number | null;
  forecastSkillBiasFactor: number | null;
  forecastSkillMaePct: number | null;
}

export function computeConfidenceSnapshot(
  degradation: FleetDegradation,
  thermal: AmbientThermalReport,
  skill: ForecastSkillReport,
): ConfidenceSnapshot {
  const degR2s = degradation.packs
    .map((p) => p.r2)
    .filter((r): r is number => r != null);
  // v1.20.0 (F21) — day-level replay skill from days the hindcast could
  // actually score: weather-covered and not telemetry-gapped (errorPct null
  // marks the v1.10 coverage exclusion). The caller must supply a 30-DAY
  // skill report (review fix): the r²≈0.94 that motivated this metric was
  // measured over 30 days spanning weather regimes — a 7-day window of
  // near-identical clear-sky days gives 5-7 low-variance points whose r² is
  // noise/quantization-dominated, the same regime-tracking dishonesty this
  // field replaced.
  const scored = skill.days.filter((d) => d.weatherCovered && d.errorPct != null);
  let forecastDayR2: number | null = null;
  if (scored.length >= 5) {
    const mx = mean(scored.map((d) => d.predictedKwh));
    const my = mean(scored.map((d) => d.actualKwh));
    let cov = 0, vx = 0, vy = 0;
    for (const d of scored) {
      cov += (d.predictedKwh - mx) * (d.actualKwh - my);
      vx += (d.predictedKwh - mx) ** 2;
      vy += (d.actualKwh - my) ** 2;
    }
    forecastDayR2 = vx > 0 && vy > 0 ? round2((cov * cov) / (vx * vy)) : null;
  }
  const thermalR2s = thermal.packs.map((p) => p.r2).filter((r): r is number => r != null);
  return {
    generatedAt: Date.now(),
    degradationMedianR2: degR2s.length ? round2(median(degR2s)) : null,
    forecastDayR2,
    thermalMedianR2: thermalR2s.length ? round2(median(thermalR2s)) : null,
    forecastSkillBiasFactor: skill.biasFactor,
    forecastSkillMaePct: skill.meanAbsErrorPct,
  };
}

/* ===================================================================
 * Self-consumption ratio (v0.7.5) — what fraction of generated PV
 * actually does household work (powering the load directly, or
 * charging the battery to feed the load later). On an off-grid setup
 * with no export path the answer is structurally 100% as long as
 * production ≤ demand+headroom; the more useful number is the
 * breakdown: kWh-direct-to-load, kWh-to-battery, kWh-from-battery, and
 * grid-imported kWh — and the "solar fraction of load" (% of household
 * consumption that was met by solar, directly or via battery).
 * Rolling 7-day window by default. Cached 15 min (SELF_CONSUMPTION_TTL_MS).
 * =================================================================== */

const SELF_CONSUMPTION_TTL_MS = 15 * 60 * 1000; // v0.9.82 — staggered warm; 7-day aggregate, 15-min freshness ample

export interface SelfConsumption {
  generatedAt: number;
  windowDays: number;
  pvKwh: number;           // total PV generated across the fleet
  loadKwh: number;         // total household consumption (panel load + DPU AC-out passthrough)
  batteryChargeKwh: number;
  batteryDischargeKwh: number;
  gridImportKwh: number;   // DPU ac_in — grid that CHARGED the DPUs (a subset of total home grid)
  /** v0.34.0 — total whole-home grid import metered at the SHP2 main (grid_home_w
   *  = wattInfo.gridWatt). Unlike gridImportKwh (DPU ac_in), this captures grid
   *  that serves home loads directly through the panel — the term that closes the
   *  load energy balance. Reads ~0 until the new metric accumulates history. */
  gridToHomeKwh: number;
  pvToLoadKwh: number;     // estimate: PV that went straight to load (PV − battery-charge − export)
  pvToBatteryKwh: number;  // estimate: PV that charged the battery
  solarFractionOfLoadPct: number | null; // (loadKwh − gridForKpiKwh) ÷ loadKwh — share of load not served by grid; null when grid can't be trusted (see gridForKpiKwh)
  directUseRatioPct: number | null;      // pvToLoad ÷ pvKwh
  /** v0.40.0 — the coverage-GATED grid term used for solarFraction & carbon:
   *  max(gridToHomeKwh, gridImportKwh) when grid_home_w covers the load window;
   *  null when an SHP2 home's grid_home_w hasn't accumulated enough history yet
   *  (so the KPIs read "unknown" rather than an impossible value); gridImportKwh on
   *  a DPU-only install with no SHP2 main. */
  gridForKpiKwh: number | null;
  /** v0.40.0 — grid_home_w measured coverage as a fraction of panel_load coverage
   *  over the window (0..1). Below GRID_HOME_MIN_COVERAGE the whole-home grid term
   *  is not trusted. */
  gridHomeCoverageFrac: number;
  /** v0.69.0 — # of DPU cores the SHP2 reports wired into its connector slots
   *  (non-spare home cores). The PV/charge/discharge integral sums over these. */
  homeDpusConnected: number;
  /** v0.69.0 — # of those connected home cores actually CONTRIBUTING fresh telemetry
   *  to this window (live projection + not cloud-offline). When < homeDpusConnected a
   *  connected core's own PV/charge metrics are missing from the integral, so pvKwh /
   *  solarFractionOfLoadPct undercount — consumers should flag the KPI as partial
   *  coverage rather than authoritative. (The backup-pool capacity is unaffected: it
   *  comes from the SHP2's own aggregate, not these per-core sums.) */
  homeDpusReporting: number;
  /** v0.69.0 — true when the self-consumption KPIs are computed over partial home-core
   *  coverage and should be discounted: an SHP2 is present but a wired home core isn't
   *  contributing, OR the SHP2 itself reported zero connectors (cloud-offline → the
   *  home-only integral scope is gone). A DPU-only install (no SHP2) is never partial. */
  homeDpusCoveragePartial: boolean;
}

let selfConsumptionCache: { ts: number; key: string; value: SelfConsumption } | null = null;

/* v0.9.84 — per-calendar-day energy memoization. computeSelfConsumption
 * re-integrated 7 full days of raw samples every 12-min warm cycle even
 * though only the trailing minutes changed — the lone function still
 * blocking the Pi's event loop (~1.9 s after v0.9.83's bucket coarsening).
 * A COMPLETED calendar day's energy totals are immutable, so we compute
 * each once and cache it; only the two moving boundary partials (the tail
 * of the window's first day + today-so-far) are re-integrated per call.
 * Per-call scan drops from 7 days to ~2 → ~0.5 s, while preserving the
 * exact rolling [now-7d, now] window: sum of day-segments equals the
 * whole-window integral to <0.1 % (each segment is queried with a small
 * lookback so integrateWh anchors its start like the continuous integral
 * does at interior midnights). The cache deliberately SURVIVES the
 * result-cache reset — the result recomputes every cycle but reuses the
 * cached day-integrals. Keyed by `${localDayStartMs}|${sn}`, pruned to
 * ~10 days. */
const dailyEnergyWhCache = new Map<string, Map<string, number>>();
const DAILY_ENERGY_LOOKBACK_MS = 10 * 60 * 1000;   // = integrateWh maxGap, anchors each segment start
const DAILY_ENERGY_RETAIN_MS = 10 * 24 * 60 * 60 * 1000;

/** Local midnight starting the next calendar day (+25 h then snap → DST-safe). */
function startOfNextLocalDayMs(t: number): number {
  return startOfLocalDayMs(new Date(startOfLocalDayMs(new Date(t)) + 25 * 60 * 60 * 1000));
}

/** Sum the Wh integral of each metric over [since, now], memoizing the
 *  energy of each completed calendar day (immutable) and re-integrating
 *  only the boundary partials. Returns Wh per metric. */
export function windowedEnergyWh(
  recorder: Recorder,
  sn: string,
  metrics: string[],
  since: number,
  now: number,
  bucketSec: number,
  todayStartMs: number,
): Map<string, number> {
  const out = new Map<string, number>();
  for (const m of metrics) out.set(m, 0);
  let cur = since;
  while (cur < now) {
    const dayStart = startOfLocalDayMs(new Date(cur));
    const nextMid = startOfNextLocalDayMs(cur);
    const end = Math.min(nextMid, now);
    const cacheable = cur === dayStart && end === nextMid && end <= todayStartMs; // completed past day
    // v0.15.10 — the memo key MUST include the requested metric set. Keyed only
    // by (day, sn), a call with metric set A would return a cached Map missing
    // the metrics of a later call with set B for the same (day, sn) → those
    // metrics silently resolve to 0. Currently the two callers use distinct SNs
    // so it isn't triggered, but this is a latent correctness trap; pin the
    // metrics dimension so it can never collide.
    const ck = `${dayStart}|${sn}|${[...metrics].sort().join(',')}`;
    let segWh = cacheable ? dailyEnergyWhCache.get(ck) : undefined;
    if (!segWh) {
      // Lookback lets integrateWh anchor this segment's start with the last
      // sample before it — matching the continuous integral at interior
      // midnights. Integration is still clipped to [cur, end].
      const byMetric = recorder.queryMulti(sn, metrics, cur - DAILY_ENERGY_LOOKBACK_MS, end, bucketSec);
      segWh = new Map();
      for (const m of metrics) segWh.set(m, integrateWh(byMetric.get(m) ?? [], cur, end).wh);
      if (cacheable) dailyEnergyWhCache.set(ck, segWh);
    }
    for (const m of metrics) out.set(m, (out.get(m) ?? 0) + (segWh.get(m) ?? 0));
    cur = end;
  }
  if (dailyEnergyWhCache.size > 256) {
    const cutoff = now - DAILY_ENERGY_RETAIN_MS;
    for (const k of [...dailyEnergyWhCache.keys()]) {
      if (Number(k.split('|')[0]) < cutoff) dailyEnergyWhCache.delete(k);
    }
  }
  return out;
}

/** Test/bench seam: clear the per-day energy memo. */
export function resetDailyEnergyCache(): void { dailyEnergyWhCache.clear(); }

/** v0.40.0 — minimum grid_home_w coverage (as a fraction of panel_load coverage over
 *  the window) required before the whole-home grid term is trusted for the
 *  solarFraction / carbon KPIs. The grid term is differenced against load, so it must be
 *  measured wherever load is; below this the metric spans only part of the load window
 *  and its integral undercounts grid, inflating the KPIs. */
const GRID_HOME_MIN_COVERAGE = 0.9;

/** v0.69.0 — self-consumption home-core coverage. The KPIs integrate each home core's
 *  OWN pv_total/ac_in/pack* metrics, so a SHP2-wired core that goes cloud-offline (or
 *  loses its projection) silently drops out of the sum and deflates solar_fraction.
 *  This reports how many wired home cores are actually contributing, and whether
 *  coverage is partial.
 *
 *  Crucially: when the SHP2 ITSELF is cloud-offline it reports ZERO connectors
 *  (connected.size === 0) — the home-only scope is gone and the KPI is LEAST trustworthy
 *  — so that case is flagged partial too (whenever an SHP2 exists at all). Deriving the
 *  flag from a naive `reporting < connected` would read `N < 0 = false` ("fine") in
 *  exactly that window, masking unknown as OK. A genuine DPU-only install (no SHP2) is
 *  never partial: ac_in is the grid measure and there's no SHP2 membership to miss.
 *  Exported for unit testing. */
export function selfConsumptionCoverage(
  connected: Set<string>,
  homeDpus: ReadonlyArray<{ sn: string }>,
  devices: Record<string, { online?: boolean } | undefined>,
  shp2Present: boolean,
): { homeDpusConnected: number; homeDpusReporting: number; coveragePartial: boolean } {
  const homeDpusConnected = connected.size;
  const homeDpusReporting = homeDpusConnected === 0
    ? 0 // SHP2 reported no connectors (offline/absent) → no authoritative roster
    : homeDpus.filter((d) => devices[d.sn]?.online !== false).length;
  const coveragePartial =
    shp2Present && (homeDpusConnected === 0 || homeDpusReporting < homeDpusConnected);
  return { homeDpusConnected, homeDpusReporting, coveragePartial };
}

export function computeSelfConsumption(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  windowDays = 7,
): SelfConsumption {
  // v1.191.3 — the entry's basis: the house panel whose load and grid it reads, the home Cores it
  // integrates live (homeModelSns) and those it restores from their own record (homeRestoredSns). With
  // every home Core cloud-dark the model is empty, and only the restored Cores and the panel say what
  // the value summed: a dark Core joining, leaving or returning to the source list (also inside the
  // chokepoint's deferred re-arrival window), a Core's first projection, a projected Core leaving the
  // list and a re-pinned house panel each move the key, and the value is rebuilt on the new map.
  const shp2 = findShp2(devices);
  const modelSns = homeModelSns(devices);
  const restoredSns = homeRestoredSns(devices);
  const key = `d${windowDays}|${shp2?.sn ?? ''}|${modelSns.join(',')}|${restoredSns.join(',')}`;
  if (selfConsumptionCache && selfConsumptionCache.key === key && Date.now() - selfConsumptionCache.ts < SELF_CONSUMPTION_TTL_MS) {
    return selfConsumptionCache.value;
  }
  const now = Date.now();
  const since = now - windowDays * 86_400_000;
  const list = Object.values(devices);
  const dpus = list.filter((d) => d.projection?.kind === 'dpu') as Array<
    DeviceSnapshot & { projection: DpuProjection }
  >;

  // v0.9.14 — bucket to 60 s in SQLite. Over a 7-day window, raw samples
  // typically number 60-120 k per metric; the 60 s bucket cuts that to 10 k
  // without meaningfully changing the Wh integration (trapezoidal area between
  // adjacent minute-mean samples differs from the raw integral by <1% on a
  // signal with normal noise, well inside the 0.1 % rounding we already apply).
  //
  // v0.9.29 — batch all metrics per device into ONE SQL call via queryMulti.
  // For a 4-DPU fleet with 5 packs each, the loop used to issue 49 separate
  // SQL round-trips ((2 + 5×2) × 4 DPUs + 1 SHP2). Now it issues 5 —
  // one queryMulti per device. The query planner walks the (sn, metric, ts)
  // index once per device and emits already-grouped rows, which we sort
  // into per-metric arrays in a single linear pass through the result set.
  //
  // v0.9.83 — 300 s bucket (was 60). Live logs proved self-consumption is the
  // single heaviest every-cycle function — ~3.5 s on the Pi's slow disk (12
  // metrics × ~10 k 60 s-buckets × 3 home DPUs ≈ 360 k rows transferred +
  // integrated), the lone cycle still tripping the >3 s slow-cycle log after
  // the v0.9.82 stagger. Coarsening to 300 s returns 5× fewer rows; benchmark
  // (3.1 M-row DB) measured 1.8× faster (the SQL scan of raw rows dominates,
  // so the bucket only shrinks the output+integrate cost) with a 0.003 %
  // change to every kWh total — far inside the 0.1 % rounding. 3.5 s → ~1.9 s
  // pushes it under the log threshold. 5-min resolution is standard for a
  // 7-day rolling energy aggregate.
  const ANALYTICS_BUCKET_SEC = 300;
  // v0.9.76 — sum PV / charge / discharge / grid-import over SHP2-connected
  // DPUs only. The denominator (loadKwh) is SHP2 panel_load — intrinsically
  // home-only — so the numerator MUST match scope or the ratio is wrong.
  // Pre-fix bug: solarFractionOfLoadPct came out 127 % (physically impossible)
  // because spare-Core PV + bench-charge cycles inflated the home numerator
  // against the home-only load denominator.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  // v0.69.0 — coverage telemetry (see selfConsumptionCoverage). The KPIs integrate each
  // home core's OWN pv_total/ac_in/pack* metrics, so a SHP2-wired core that goes
  // cloud-offline / loses its projection silently drops out and deflates the KPIs.
  // Surface the gap (we deliberately DON'T gate the cache: on this fleet home cores go
  // cloud-offline for hours, and gating would disable the heaviest analytics fn for that
  // whole window; the value is equally deflated cached-or-not, so visibility is the fix).
  const { homeDpusConnected, homeDpusReporting, coveragePartial: homeDpusCoveragePartial } =
    selfConsumptionCoverage(connected, homeDpus, devices, shp2 != null);
  // v0.9.84 — integrate via windowedEnergyWh: completed calendar days are
  // memoized (immutable), so only today + the window's leading partial are
  // re-scanned. Benchmark: 7.4× faster warm, output identical to whole-window
  // to 0.011 %. todayStart marks which days are "completed" (cacheable).
  const todayStart = startOfLocalDayMs();
  let pvKwh = 0, batteryChargeKwh = 0, batteryDischargeKwh = 0, gridImportKwh = 0;
  for (const d of homeDpus) {
    const metricsNeeded = ['pv_total', 'ac_in'];
    for (const pk of d.projection.packs) {
      metricsNeeded.push(`pack${pk.num}_in`, `pack${pk.num}_out`);
    }
    const wh = windowedEnergyWh(recorder, d.sn, metricsNeeded, since, now, ANALYTICS_BUCKET_SEC, todayStart);
    pvKwh += (wh.get('pv_total') ?? 0) / 1000;
    gridImportKwh += (wh.get('ac_in') ?? 0) / 1000;
    for (const pk of d.projection.packs) {
      batteryChargeKwh += (wh.get(`pack${pk.num}_in`) ?? 0) / 1000;
      batteryDischargeKwh += (wh.get(`pack${pk.num}_out`) ?? 0) / 1000;
    }
  }
  // v0.78.0 — RESTORE the display basis for the KPIs. The loop above integrates only
  // LIVE-present home Cores, so a cloud-wedged Core (absent from the device map but still
  // an authoritative SHP2-connected source) silently deflates pvKwh → solarFraction /
  // directUseRatio. Add each CONNECTED-but-ABSENT SN's OWN recorded window integral. A
  // wedged Core isn't in `devices`, so we can't read d.projection.packs for its pack list;
  // instead enumerate the pack{N}_in/out metrics that ACTUALLY EXIST in the recorder for
  // that SN via listMetrics — the anti-fabrication safety valve (real recorded metrics
  // only; an SN with no history contributes 0 and adds nothing). Order-independent sums.
  const presentHomeSns = new Set(homeDpus.map((d) => d.sn));
  const missingConnectedSns = [...connected].filter((sn) => !presentHomeSns.has(sn));
  for (const sn of missingConnectedSns) {
    const recorded = recorder.listMetrics(sn);
    const packInMetrics = recorded.filter((m) => /^pack\d+_in$/.test(m));
    const packOutMetrics = recorded.filter((m) => /^pack\d+_out$/.test(m));
    const metricsNeeded = ['pv_total', 'ac_in', ...packInMetrics, ...packOutMetrics];
    const wh = windowedEnergyWh(recorder, sn, metricsNeeded, since, now, ANALYTICS_BUCKET_SEC, todayStart);
    pvKwh += (wh.get('pv_total') ?? 0) / 1000;
    gridImportKwh += (wh.get('ac_in') ?? 0) / 1000;
    for (const m of packInMetrics) batteryChargeKwh += (wh.get(m) ?? 0) / 1000;
    for (const m of packOutMetrics) batteryDischargeKwh += (wh.get(m) ?? 0) / 1000;
  }
  const shp2Wh = shp2
    ? windowedEnergyWh(recorder, shp2.sn, ['panel_load', 'grid_home_w'], since, now, ANALYTICS_BUCKET_SEC, todayStart)
    : new Map<string, number>();
  const loadKwh = (shp2Wh.get('panel_load') ?? 0) / 1000;
  // v0.34.0 — total whole-home grid import (SHP2 main). This is the authoritative
  // superset: it captures grid that serves home loads directly through the panel,
  // not just grid that charged the DPUs (ac_in). There's no back-fill, so on a
  // fresh install (or any window before v0.34.0) it reads ~0 until grid_home_w
  // accumulates history.
  const gridToHomeKwh = (shp2Wh.get('grid_home_w') ?? 0) / 1000;
  // v0.40.0 — COVERAGE GATE (corrects the v0.39.0 "no gate needed" assumption).
  // integrateWh reports a metric's partial integral as a full-window total — the
  // pre-instrumentation span just counts as 0 Wh. grid_home_w was instrumented in
  // v0.34.0 with NO back-fill, so for ~7 days after the update it covers only the TAIL
  // of the window while panel_load covers all of it → the grid term is a gross undercount
  // and solarFraction / carbon come out impossibly inflated (observed live 2026-06-21:
  // solar_fraction_of_load = 91.8 %, vs a ~46 % PV/load ceiling). max() cannot rescue
  // this — both args undercount. Gate on grid_home_w coverage RELATIVE TO panel_load
  // coverage (not the raw window): the grid term is differenced against load, so it must
  // be measured wherever load is. This passes a genuinely-short-but-complete history (and
  // test fixtures), and only trips during the instrument-ramp asymmetry that causes the bug.
  let gridHomeCoverageFrac = 0;
  if (shp2) {
    const cov = recorder.queryMulti(
      shp2.sn, ['panel_load', 'grid_home_w'], since - DAILY_ENERGY_LOOKBACK_MS, now, ANALYTICS_BUCKET_SEC,
    );
    const loadCovMs = integrateWh(cov.get('panel_load') ?? [], since, now).coverageMs;
    const gridCovMs = integrateWh(cov.get('grid_home_w') ?? [], since, now).coverageMs;
    gridHomeCoverageFrac = loadCovMs > 0 ? Math.min(1, gridCovMs / loadCovMs) : 0;
  }
  const gridHomeTrusted = !!shp2 && gridHomeCoverageFrac >= GRID_HOME_MIN_COVERAGE;
  // Grid term for the grid-displacement KPIs (solarFraction, carbon):
  //  • SHP2 home + grid_home_w covers the load window → whole-home superset max(…).
  //  • SHP2 home + grid_home_w does NOT yet cover it → null: this home's grid flows
  //    through the SHP2 main, which the DPU ac_in is structurally blind to, so without
  //    grid_home_w we cannot honestly measure grid — publish unknown over a wrong number.
  //  • No SHP2 (DPU-only install) → ac_in IS the grid measure (loadKwh≈0 there anyway).
  const gridForKpiKwh: number | null =
    !shp2 ? gridImportKwh
      : gridHomeTrusted ? Math.max(gridToHomeKwh, gridImportKwh)
        : null;

  // Charge fed by PV is what the PV produced beyond what went to load — the rest
  // came from grid. On an off-grid system gridImportKwh ≈ 0 and PV ≈ load+charge.
  // v0.93.0 (audit #4) — on an SHP2 home the DPU `ac_in` (gridImportKwh) reads ~0
  // while real grid flows through the SHP2 main (gridForKpiKwh, the coverage-gated
  // term used for solarFraction). Subtracting only ac_in credited ALL battery charge
  // to PV even while the SHP2 charged the pool from grid at the floor, over-stating
  // direct-use. Apportion the TRUSTED grid load-first (the SHP2 carries the home from
  // grid and tops the pool at the ~10% floor): grid beyond the load is what charged
  // the battery from grid; the remaining charge is PV. Fall back to ac_in for a
  // DPU-only install or when grid_home_w isn't trusted yet (gridForKpiKwh null).
  const gridToBatteryKwh = (shp2 && gridForKpiKwh != null)
    ? Math.max(0, gridForKpiKwh - loadKwh)
    : gridImportKwh;
  const pvToBatteryKwh = Math.max(0, batteryChargeKwh - gridToBatteryKwh);
  const pvToLoadKwh = Math.max(0, pvKwh - pvToBatteryKwh);
  const value: SelfConsumption = {
    generatedAt: now,
    windowDays,
    pvKwh: round2(pvKwh),
    loadKwh: round2(loadKwh),
    batteryChargeKwh: round2(batteryChargeKwh),
    batteryDischargeKwh: round2(batteryDischargeKwh),
    gridImportKwh: round2(gridImportKwh),
    gridToHomeKwh: round2(gridToHomeKwh),
    pvToLoadKwh: round2(pvToLoadKwh),
    pvToBatteryKwh: round2(pvToBatteryKwh),
    // v0.10.4 — solar fraction = share of load NOT met by grid import.
    // Prior `(pvToLoad + batteryDischarge)/load` double-counted PV that
    // transited the battery (counted at charge AND again at discharge),
    // yielding an impossible 104.5% while importing 76 kWh of grid. The
    // grid-displacement form caps at 100% by construction.
    // v0.40.0 — null when gridForKpiKwh is untrusted (grid_home_w ramp on an SHP2 home).
    solarFractionOfLoadPct: (loadKwh > 0.5 && gridForKpiKwh != null)
      ? Math.max(0, Math.round(((loadKwh - gridForKpiKwh) / loadKwh) * 1000) / 10)
      : null,
    directUseRatioPct: pvKwh > 0.5 ? Math.round((pvToLoadKwh / pvKwh) * 1000) / 10 : null,
    gridForKpiKwh: gridForKpiKwh != null ? round2(gridForKpiKwh) : null,
    gridHomeCoverageFrac: Math.round(gridHomeCoverageFrac * 1000) / 1000,
    homeDpusConnected,
    homeDpusReporting,
    homeDpusCoveragePartial,
  };
  // v0.15.13 — require a structurally complete fleet (≥1 DPU AND the SHP2)
  // before caching. The v0.15.11-era guard accepted any DPU, but during the
  // post-restart warm a snapshot with one polled DPU and no SHP2 yet computed
  // loadKwh=0 / partial pvKwh and served it for the full TTL (observed live
  // after the v0.15.12 update: loadKwh=0, pvKwh=184 of 527). An incomplete
  // snapshot may be returned, but never latched.
  //
  // v1.191.3 — or with every home Core known dark: no Core projected, the panel listing Cores that are
  // restored from their own record (homeRestoredSns), none of them pending (homeBasisPending, the
  // v1.191.2 basis of the day-forecast cache). The value then sums each connected Core's recorded
  // energy and the panel's load, as it does for a Core dark beside a projected one, and the key above
  // rebuilds it when that basis moves. Before, it was rebuilt on every read while the whole fleet was
  // dark (and again inside carbon's). Still never latched: a fleet with no projection, a DPU with no
  // panel (the v0.15.13 boot-partial), and, with no Core projected, a panel listing no Core or a Core
  // listed online before its first quota inside HOME_BASIS_PENDING_MAX_MS of the worker's start.
  const knownDark = restoredSns.length > 0 && !homeBasisPending(devices, now);
  if ((dpus.length > 0 || knownDark) && shp2 != null && cacheWritable()) selfConsumptionCache = { ts: now, key, value };
  return value;
}

/* ===================================================================
 * Thermal-event counter (v0.7.5) — cumulative count of times each
 * pack crossed each elevated-temperature threshold (96°F / 113°F /
 * 131°F). Rising-edge only — sustained heat counts as one event, not
 * one per sample. Multiplies the EOL projection as a "hard life"
 * indicator: 200 events at 131°F is a lot more damage than 200 at
 * 96°F, even if the SoH regression looks the same.
 *
 * Scans the full per-pack temperature history. Cached 30 min.
 * =================================================================== */

const THERMAL_EVENT_TTL_MS = 30 * 60 * 1000;
// v0.14.2 — capped at 30 days (then the recorder's fixed retention). v1.187.10: retention has been
// configurable since v1.51.0, so this is now simply the event-count window ("in the last 30 days"),
// not the extent of the data; the degradation report derives its own window from the retention
// (degradationWindowDays).
const THERMAL_EVENT_HISTORY_MS = 30 * 24 * 60 * 60 * 1000;
const THERMAL_THRESHOLD_C_INFO = (96 - 32) / 1.8;   // ≈ 35.6 °C
const THERMAL_THRESHOLD_C_WARN = (113 - 32) / 1.8;  // 45 °C
const THERMAL_THRESHOLD_C_CRIT = (131 - 32) / 1.8;  // 55 °C
const THERMAL_HYSTERESIS_C = 1.5; // must fall back this far before re-arming
// v0.14.x — recorder gap cap for time-above-threshold accounting. The recorder
// only guarantees a sample at least every 5 min (recorder.ts MAX_INTERVAL_MS)
// while telemetry is actually flowing; a wider inter-sample dt means the
// recorder/telemetry was down for that span, not that the pack sat hot the
// whole time. Mirrors the GAP_THRESHOLD_MS = 3× heartbeat convention recorder.ts
// already uses for telemetry-gap detection. Any dt beyond this cap is dropped
// from warm/hot/overheat accounting instead of being credited to the pre-gap band.
const THERMAL_SAMPLE_GAP_CAP_MS = 15 * 60 * 1000; // 15 min = 3 × 5-min heartbeat

export interface ThermalEventCounts {
  /** v1.182.0 — a home pack (its Core is wired to the panel), not a bench spare. */
  home?: boolean;
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  warmEvents: number;       // crossings above 96 °F
  hotEvents: number;        // crossings above 113 °F
  overheatEvents: number;   // crossings above 131 °F
  warmHours: number;        // total hours spent above 96 °F
  hotHours: number;
  overheatHours: number;
  dataSpanDays: number;
  hardLifeScore: number;    // 1×warm + 4×hot + 16×overheat events, per year
}

export interface FleetThermalEvents {
  generatedAt: number;
  packs: ThermalEventCounts[];
}

let thermalEventsCache: { ts: number; value: FleetThermalEvents } | null = null;

export function computeThermalEvents(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): FleetThermalEvents {
  if (thermalEventsCache && Date.now() - thermalEventsCache.ts < THERMAL_EVENT_TTL_MS) {
    return thermalEventsCache.value;
  }
  const now = Date.now();
  const since = now - THERMAL_EVENT_HISTORY_MS;
  const dpus = allDpus(devices);

  const packs: ThermalEventCounts[] = [];
  for (const d of dpus) {
    for (const pk of d.projection.packs) {
      const pts = recorder.query(d.sn, `pack${pk.num}_temp`, since, now);
      if (pts.length === 0) {
        packs.push({
          sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
          packNum: pk.num, warmEvents: 0, hotEvents: 0, overheatEvents: 0,
          warmHours: 0, hotHours: 0, overheatHours: 0, dataSpanDays: 0, hardLifeScore: 0,
        });
        continue;
      }
      let warmEvents = 0, hotEvents = 0, overheatEvents = 0;
      let warmMs = 0, hotMs = 0, overheatMs = 0;
      let warmArmed = true, hotArmed = true, overheatArmed = true;
      let prevTs: number | null = null;
      let prevTemp: number | null = null;
      for (const p of pts) {
        // Rising-edge with hysteresis: a sustained high spell counts as ONE
        // event; the threshold "re-arms" once temp falls THERMAL_HYSTERESIS_C
        // back below the trigger.
        if (warmArmed && p.value >= THERMAL_THRESHOLD_C_INFO) { warmEvents++; warmArmed = false; }
        if (!warmArmed && p.value < THERMAL_THRESHOLD_C_INFO - THERMAL_HYSTERESIS_C) warmArmed = true;
        if (hotArmed && p.value >= THERMAL_THRESHOLD_C_WARN) { hotEvents++; hotArmed = false; }
        if (!hotArmed && p.value < THERMAL_THRESHOLD_C_WARN - THERMAL_HYSTERESIS_C) hotArmed = true;
        if (overheatArmed && p.value >= THERMAL_THRESHOLD_C_CRIT) { overheatEvents++; overheatArmed = false; }
        if (!overheatArmed && p.value < THERMAL_THRESHOLD_C_CRIT - THERMAL_HYSTERESIS_C) overheatArmed = true;
        // Time-above-threshold — credit the interval between this sample and
        // the last to whichever band the previous reading sat in, UNLESS that
        // interval is wider than a few recorder heartbeats: a wide dt means a
        // recorder/telemetry gap sat in between, and the gap span must not be
        // attributed to the pre-gap band (a pack reading hot right before a
        // multi-hour outage should not be scored as hot for the whole outage).
        if (prevTs != null && prevTemp != null) {
          const dt = p.ts - prevTs;
          if (dt <= THERMAL_SAMPLE_GAP_CAP_MS) {
            if (prevTemp >= THERMAL_THRESHOLD_C_INFO) warmMs += dt;
            if (prevTemp >= THERMAL_THRESHOLD_C_WARN) hotMs += dt;
            if (prevTemp >= THERMAL_THRESHOLD_C_CRIT) overheatMs += dt;
          }
        }
        prevTs = p.ts; prevTemp = p.value;
      }
      const spanMs = pts[pts.length - 1].ts - pts[0].ts;
      const spanDays = Math.max(1, spanMs / 86_400_000);
      // Hard-life score, normalized per-year — useful as a peer-compare lens
      // even when packs have different recording histories.
      const hardLifeScore = ((warmEvents + 4 * hotEvents + 16 * overheatEvents) / spanDays) * 365;
      packs.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), packNum: pk.num,
        warmEvents, hotEvents, overheatEvents,
        warmHours: Math.round(warmMs / 3_600_000),
        hotHours: Math.round(hotMs / 3_600_000),
        overheatHours: Math.round(overheatMs / 3_600_000),
        dataSpanDays: round1(spanDays),
        hardLifeScore: Math.round(hardLifeScore * 10) / 10,
      });
    }
  }
  const value: FleetThermalEvents = { generatedAt: now, packs: tagHomePacks(packs, devices) };
  if (dpus.length > 0 && cacheWritable()) thermalEventsCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * MPPT efficiency drift + inverter standby loss (v0.7.5).
 *
 * Each MPPT reports both DC-side (V × A) and AC-side (W) — the ratio
 * is the conversion efficiency. Healthy MPPTs sit 96–99%; a sustained
 * drop is earliest-detectable electronics aging. Computed per-DPU per-
 * string (HV + LV) as a 7-day average plus a regression slope.
 *
 * Inverter standby loss: ac_out residual when PV is dark and load
 * is near zero — the inverter's own idle draw. Trended week-over-week.
 * =================================================================== */

const MPPT_EFF_TTL_MS = 10 * 60 * 1000;

export interface MpptString {
  sn: string;
  device: string;
  coreNum: number | null;
  string: 'HV' | 'LV';
  recentEffPct: number | null;     // v0.13.1 — register-consistency ratio (W vs V·A), capped 100%; median over the recent window
  baselineEffPct: number | null;   // register-consistency ratio (W vs V·A), capped 100%; median over the earliest 30% of history
  driftPctPts: number | null;      // recent − baseline (positive = healthy/improving, negative = drift)
  samples: number;
  spanDays: number;
}

/**
 * v1.131.1 — why a DPU has no standby figure, when it has none.
 *
 *  - `no-ac-out-history`      nothing recorded for the metric at all.
 *  - `ac-output-stage-idle`   every recorded sample is exactly 0 W. On this
 *                             installation the Delta Pro Ultras feed the house
 *                             through the SHP2 link, not their own AC output
 *                             port, so `ac_out` (and `acOutVol`) sit at 0
 *                             permanently — standby draw is not exposed on this
 *                             register at all. Measured live 2026-09-05: all
 *                             five DPUs at acOutWatts 0 / acOutVol 0.
 *  - `insufficient-idle-samples` fewer than 10 qualifying night samples.
 */
export type StandbyBlockedReason =
  | 'no-ac-out-history'
  | 'ac-output-stage-idle'
  | 'insufficient-idle-samples';

export interface InverterStandby {
  sn: string;
  device: string;
  coreNum: number | null;
  idleWatts: number | null;       // recent standby FLOOR (p10) of ac_out while this DPU's PV is dark
  baselineIdleWatts: number | null;
  trendWattsPerWeek: number | null;
  samples: number;
  /**
   * v1.131.1 — null when a figure is published; otherwise WHY not. A blank row
   * is indistinguishable from a healthy one, and this detector spent its whole
   * life blank: v1.131.0 removed an unreachable whole-house gate, and the live
   * check that followed found the register itself is dead on this topology.
   * The empty state has to say which.
   */
  blockedReason: StandbyBlockedReason | null;
}

/**
 * v1.131.1 — classify an empty standby result. Pure + exported for testing.
 *
 * `aoPts` is the recorded `ac_out` series for one DPU over the baseline window;
 * `idleCount` is how many of its samples passed `isInverterIdleSample`.
 */
export function standbyBlockedReason(
  aoValues: readonly number[],
  idleCount: number,
  minSamples: number,
): StandbyBlockedReason | null {
  if (idleCount >= minSamples) return null;
  if (aoValues.length === 0) return 'no-ac-out-history';
  if (aoValues.every((v) => v === 0)) return 'ac-output-stage-idle';
  return 'insufficient-idle-samples';
}

/** Minimum qualifying night samples before a standby figure is published. */
export const MIN_IDLE_SAMPLES = 10;

/**
 * v0.13.1 — median register-consistency ratio (W vs V·A), capped at 100%.
 * The per-sample gate in ratioSeries already drops >100.5%, but the median can
 * still land at 100.x from rounding — and a >100% headline reads as a broken
 * "efficiency". Returns null for an empty input. Pure + exported for testing.
 */
export function cappedMedianEffPct(effs: number[]): number | null {
  return effs.length ? Math.min(100, median(effs)) : null;
}

export const INVERTER_IDLE_PV_DARK_W = 20;
export const INVERTER_IDLE_AC_MAX_W = 200;

/**
 * v1.131.0 — does one ac_out sample count as an inverter-idle observation?
 *
 * Both conditions are about THIS DPU: its own PV is dark, and its own AC output
 * sits in the standby window. Before v1.131.0 the gate also required the SHP2's
 * whole-panel `panel_load` to be under 20 W. That panel carries the backup
 * circuits of an occupied house and never drops below roughly 1.4 kW, so the
 * conjunct was false at every single sample and every DPU reported
 * `idleWatts: null` for the entire life of the detector — a card that could not
 * fire, reading as "nothing to report". Pure + exported for testing.
 */
export function isInverterIdleSample(p: { pvW: number; acOutW: number }): boolean {
  return p.pvW < INVERTER_IDLE_PV_DARK_W
    && p.acOutW > 0
    && p.acOutW < INVERTER_IDLE_AC_MAX_W;
}

/**
 * Standby draw is the FLOOR of the in-window population, not its middle.
 * With the whole-house gate gone the (0, 200 W) window still admits small real
 * loads, so a median would report those rather than the inverter's own
 * overhead; p10 tracks the quiet bottom. Returns null for an empty input.
 * Pure + exported for testing.
 */
export function idleFloorWatts(watts: number[]): number | null {
  if (watts.length === 0) return null;
  const sorted = [...watts].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.1))];
}

/**
 * One standby floor per day, chronological — the series the trend is fitted to.
 *
 * Regressing the raw samples fits the house's occupancy (how many small loads
 * happened to land inside the window on a given night), not the inverter. One
 * floor per day fits the thing that actually drifts. Days with fewer than
 * `minPerDay` samples are dropped rather than contributing a floor computed
 * from noise.
 *
 * A "day" here runs from 17:00 to 17:00 site-local (v1.191.0, T13), so a whole night — the idle
 * window, local 19:00 -> 06:00 — lands in ONE bucket wherever the site is. A local-midnight bucket
 * would split every night in half; a local-noon boundary would move winter-twilight and storm-dark
 * daytime samples between buckets. In America/Phoenix 17:00 MST is 00:00 UTC, so these are exactly
 * the UTC-day buckets this used before (the bucket's `ts` is its 17:00-local start). Pure +
 * exported for testing.
 */
export const IDLE_FLOOR_DAY_START_HOUR = 17;
const IDLE_SLOT_MS = 15 * 60_000;
/** The start of the idle-floor day containing `ts`: the latest 17:00 site-local at or before it.
 *  Every boundary and every zone transition falls on a quarter hour, so one lookup per 15-minute
 *  slot serves every sample in it. */
export function idleFloorDayStartMs(ts: number, slotCache?: Map<number, number>): number {
  const slot = Math.floor(ts / IDLE_SLOT_MS);
  const hit = slotCache?.get(slot);
  if (hit !== undefined) return hit;
  const lp = siteLocalParts(slot * IDLE_SLOT_MS);
  const ymd = lp.hour >= IDLE_FLOOR_DAY_START_HOUR ? lp.ymd : addDaysYmd(lp.ymd, -1);
  const start = zonedWallTimeMs(ymd, IDLE_FLOOR_DAY_START_HOUR, 0, siteTimeZone());
  slotCache?.set(slot, start);
  return start;
}
export function dailyIdleFloors(
  series: Array<{ ts: number; w: number }>,
  minPerDay = 3,
): Array<{ ts: number; value: number }> {
  const byDay = new Map<number, number[]>();
  const slots = new Map<number, number>();
  for (const p of series) {
    const day = idleFloorDayStartMs(p.ts, slots);
    const bucket = byDay.get(day);
    if (bucket) bucket.push(p.w);
    else byDay.set(day, [p.w]);
  }
  const out: Array<{ ts: number; value: number }> = [];
  for (const [day, watts] of [...byDay.entries()].sort((a, b) => a[0] - b[0])) {
    if (watts.length < minPerDay) continue;
    const floor = idleFloorWatts(watts);
    if (floor != null) out.push({ ts: day, value: floor });
  }
  return out;
}

export interface EquipmentHealth {
  generatedAt: number;
  mpptStrings: MpptString[];
  inverterStandby: InverterStandby[];
}

let equipmentHealthCache: { ts: number; value: EquipmentHealth } | null = null;

// v0.9.29 — equipment-health used to pull THREE 60-day unbucketed series
// per MPPT string × two strings × 4 DPUs = 24 unbucketed 60-day reads per
// cycle. On a typical fleet that's ~450 k rows per metric — ten million
// objects materialized in JS per warm cycle, ~500 ms by itself in field
// timings.
//
// 5-min bucketing collapses that to ~17 k rows per metric (60 days ×
// 24 h × 12 buckets/h) with no signal loss for our two consumers here:
// median efficiency (slow-moving) and trend (linear fit over weeks).
// queryMulti additionally cuts 3 SQL round-trips per string to 1.
const EQ_HEALTH_BUCKET_SEC = 300; // 5 min — see note above

/* ── v1.151.0 — the 60-day series cache, with incremental top-up ──────────
 *
 * MEASURED PROBLEM. `computeEquipmentHealth` pulled a SIXTY-DAY window of three
 * metrics per MPPT string per DPU, plus two more per DPU for inverter standby —
 * 40 metric-series of 60 days each — and `MPPT_EFF_TTL_MS` is 10 minutes, so it
 * re-derived two months of history every ten minutes, forever. Cold cost measured
 * on the live Pi: **9,007 ms**; warm: 14 ms. Every other analytics endpoint
 * measured 10–25 ms. It was the only expensive report in the set.
 *
 * The analytics worker is single-threaded, so while those 9 s run, every other
 * report queues behind it: six concurrent requests were observed completing
 * together at ~20.2 s. That is NOT a CPU-contention problem — the host is a
 * 4-core Pi measured at load average 0.22 with 98.8% idle — so adding threads
 * would buy nothing but SQLite connections, duplicated heap and cache-coherence
 * surface. The work itself was the defect.
 *
 * WHY INCREMENTAL IS SAFE HERE. `queryMulti`'s bucketing is
 * `CAST((ts / bucketMs) AS INTEGER) * bucketMs`, i.e. aligned to ABSOLUTE epoch
 * boundaries. A given bucket therefore carries the same `bucket_ts` whenever it
 * is computed, and only the TRAILING bucket can still gain samples. So a cached
 * series can be topped up by re-fetching from one bucket before the last fetch
 * and splicing — the result is byte-identical to a full 60-day re-query, which
 * is what lets this be a pure performance change.
 *
 * The baseline is deliberately NOT re-derived as a time slice: callers take the
 * earliest 30% of SAMPLES (`Math.floor(series.length * 0.3)`), which is not a
 * time range when the series has gaps. Caching the whole series and letting the
 * existing arithmetic run over it unchanged preserves that exactly. */
interface EqSeriesEntry { toMs: number; byMetric: Map<string, Array<{ ts: number; value: number }>>; }
const eqSeriesCache = new Map<string, EqSeriesEntry>();

/** Drop-in for `recorder.queryMulti` over the equipment-health window, serving
 *  the bulk of the 60-day span from memory and querying only the new tail. */
export function eqQueryMulti(
  recorder: Recorder,
  sn: string,
  metrics: string[],
  sinceMs: number,
  nowMs: number,
): Map<string, Array<{ ts: number; value: number }>> {
  const bucketMs = EQ_HEALTH_BUCKET_SEC * 1000;
  const key = `${sn}|${metrics.join(',')}`;
  const cached = eqSeriesCache.get(key);
  // Usable only if it overlaps the window we now want; otherwise fall back to a
  // full query rather than stitching across a hole.
  if (cached && cached.toMs > sinceMs && cached.toMs <= nowMs) {
    // Re-fetch from one bucket BEFORE the last fetch so the previously-partial
    // trailing bucket is replaced by its completed value, never double-counted.
    const from = Math.floor(cached.toMs / bucketMs) * bucketMs - bucketMs;
    const tail = recorder.queryMulti(sn, metrics, from, nowMs, EQ_HEALTH_BUCKET_SEC);
    const out = new Map<string, Array<{ ts: number; value: number }>>();
    for (const m of metrics) {
      const kept = (cached.byMetric.get(m) ?? []).filter((p) => p.ts >= sinceMs && p.ts < from);
      out.set(m, kept.concat(tail.get(m) ?? []));
    }
    eqSeriesCache.set(key, { toMs: nowMs, byMetric: out });
    return out;
  }
  const full = recorder.queryMulti(sn, metrics, sinceMs, nowMs, EQ_HEALTH_BUCKET_SEC);
  eqSeriesCache.set(key, { toMs: nowMs, byMetric: full });
  return full;
}

/** Exported so the boot pre-warm and tests can force a cold path. */
export function resetEquipmentHealthCaches(): void {
  eqSeriesCache.clear();
  equipmentHealthCache = null;
}

/** Expire only the RESULT cache, leaving the series cache warm — exactly what
 *  the 10-minute `MPPT_EFF_TTL_MS` expiry does in production. Needed so a test
 *  can observe that a recompute reads tails rather than re-scanning 60 days. */
export function resetEquipmentHealthCachesResultOnly(): void {
  equipmentHealthCache = null;
}

function ratioSeries(
  recorder: Recorder,
  sn: string,
  watts: string, volts: string, amps: string,
  since: number, now: number,
): Array<{ ts: number; eff: number }> {
  const byMetric = eqQueryMulti(recorder, sn, [watts, volts, amps], since, now);
  const wPts = byMetric.get(watts) ?? [];
  if (wPts.length === 0) return [];
  const vPts = byMetric.get(volts) ?? [];
  const aPts = byMetric.get(amps) ?? [];
  // Snap V and A to nearest W timestamp using two-pointer merge. Allowed
  // skew widens to the bucket size (samples in the same 5-min bucket
  // align exactly — different bucket centers can be 5 min apart).
  const SNAP_TOLERANCE_MS = EQ_HEALTH_BUCKET_SEC * 1000;
  const out: Array<{ ts: number; eff: number }> = [];
  let vi = 0, ai = 0;
  for (const w of wPts) {
    while (vi + 1 < vPts.length && Math.abs(vPts[vi + 1].ts - w.ts) < Math.abs(vPts[vi].ts - w.ts)) vi++;
    while (ai + 1 < aPts.length && Math.abs(aPts[ai + 1].ts - w.ts) < Math.abs(aPts[ai].ts - w.ts)) ai++;
    const v = vPts[vi];
    const a = aPts[ai];
    if (!v || !a) continue;
    if (Math.abs(v.ts - w.ts) > SNAP_TOLERANCE_MS || Math.abs(a.ts - w.ts) > SNAP_TOLERANCE_MS) continue;
    const dc = v.value * a.value;
    if (dc < 50) continue; // ignore near-dark; ratio is dominated by noise
    if (w.value < 20) continue;
    const eff = (w.value / dc) * 100;
    // v0.13.1 — register-consistency ratio (W vs V·A), capped 100%. This is
    // NOT a real conversion efficiency — W, V, and A are independent registers
    // that should agree to ~100%; >100% means a measurement/register skew, not
    // physics. Tightened 105→100.5 to mirror the v0.10.4 coulombic-eff fix
    // (~analytics.ts:1356-1362): the old 105 band let register quirks surface
    // impossible >100% medians. 100.5 tolerates rounding; drop the rest.
    if (eff < 50 || eff > 100.5) continue; // clamp pathological / register-skew outliers
    out.push({ ts: w.ts, eff });
  }
  return out;
}

export function computeEquipmentHealth(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): EquipmentHealth {
  if (equipmentHealthCache && Date.now() - equipmentHealthCache.ts < MPPT_EFF_TTL_MS) {
    return equipmentHealthCache.value;
  }
  const now = Date.now();
  const RECENT_MS = 7 * 24 * 60 * 60 * 1000;
  const BASELINE_MS = 60 * 24 * 60 * 60 * 1000;
  const dpus = allDpus(devices);

  const mpptStrings: MpptString[] = [];
  for (const d of dpus) {
    for (const [name, w, v, a] of [
      ['HV', 'pv_high', 'pv_high_v', 'pv_high_a'],
      ['LV', 'pv_low', 'pv_low_v', 'pv_low_a'],
    ] as Array<['HV' | 'LV', string, string, string]>) {
      const series = ratioSeries(recorder, d.sn, w, v, a, now - BASELINE_MS, now);
      if (series.length < 20) {
        mpptStrings.push({
          sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), string: name,
          recentEffPct: null, baselineEffPct: null, driftPctPts: null,
          samples: series.length, spanDays: 0,
        });
        continue;
      }
      const spanMs = series[series.length - 1].ts - series[0].ts;
      const recent = series.filter((p) => p.ts >= now - RECENT_MS).map((p) => p.eff);
      const earliestCount = Math.max(10, Math.floor(series.length * 0.3));
      const baseline = series.slice(0, earliestCount).map((p) => p.eff);
      // v0.13.1 — cap the rendered median at 100% (see cappedMedianEffPct).
      // Even with the per-sample 100.5 gate above, the median can land at 100.x
      // from rounding; this is a register-consistency ratio, so a >100% headline
      // reads as broken. The drift (recent − baseline) is computed from the
      // CAPPED medians so the alert threshold (-3pp) keys off a consistent series.
      const recentEff = cappedMedianEffPct(recent);
      const baselineEff = cappedMedianEffPct(baseline);
      mpptStrings.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), string: name,
        recentEffPct: recentEff != null ? round2(recentEff) : null,
        baselineEffPct: baselineEff != null ? round2(baselineEff) : null,
        driftPctPts: recentEff != null && baselineEff != null ? round2(recentEff - baselineEff) : null,
        samples: series.length,
        spanDays: round1(spanMs / 86_400_000),
      });
    }
  }

  // Inverter standby: this DPU's ac_out while its own PV is dark (<20 W).
  // Snap on the AC-out series; check PV at the same ts (within 5 min, the
  // bucket size). v0.9.29 — same 5-min bucketing as ratioSeries.
  // v1.131.0 — the whole-house `panel_load` conjunct (and the SHP2 query that
  // fed it) is gone: see isInverterIdleSample for why it could never be true.
  const inverterStandby: InverterStandby[] = [];
  for (const d of dpus) {
    const baselineSince = now - BASELINE_MS;
    // queryMulti — one SQL call for both ac_out + pv_total per DPU.
    const byMetric = eqQueryMulti(recorder, d.sn, ['ac_out', 'pv_total'], baselineSince, now);
    const aoPts = byMetric.get('ac_out') ?? [];
    const pvPts = byMetric.get('pv_total') ?? [];
    if (aoPts.length === 0) {
      inverterStandby.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
        idleWatts: null, baselineIdleWatts: null, trendWattsPerWeek: null, samples: 0,
        blockedReason: 'no-ac-out-history',
      });
      continue;
    }
    const idleSeries: Array<{ ts: number; w: number }> = [];
    let pvi = 0;
    for (const ao of aoPts) {
      while (pvi + 1 < pvPts.length && Math.abs(pvPts[pvi + 1].ts - ao.ts) < Math.abs(pvPts[pvi].ts - ao.ts)) pvi++;
      if (isInverterIdleSample({ pvW: pvPts[pvi]?.value ?? 0, acOutW: ao.value })) {
        idleSeries.push({ ts: ao.ts, w: ao.value });
      }
    }
    if (idleSeries.length < MIN_IDLE_SAMPLES) {
      inverterStandby.push({
        sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
        idleWatts: null, baselineIdleWatts: null, trendWattsPerWeek: null, samples: idleSeries.length,
        blockedReason: standbyBlockedReason(aoPts.map((p) => p.value), idleSeries.length, MIN_IDLE_SAMPLES),
      });
      continue;
    }
    const recent = idleSeries.filter((p) => p.ts >= now - RECENT_MS).map((p) => p.w);
    const baseline = idleSeries.slice(0, Math.max(5, Math.floor(idleSeries.length * 0.3))).map((p) => p.w);
    const recentFloor = idleFloorWatts(recent);
    const baselineFloor = idleFloorWatts(baseline);
    const fit = linregress(dailyIdleFloors(idleSeries));
    inverterStandby.push({
      sn: d.sn, device: d.deviceName, coreNum: dpuNum(d.deviceName),
      idleWatts: recentFloor != null ? round1(recentFloor) : null,
      baselineIdleWatts: baselineFloor != null ? round1(baselineFloor) : null,
      trendWattsPerWeek: fit ? round2(fit.slopePerMs * 604_800_000) : null,
      samples: idleSeries.length,
      blockedReason: null,
    });
  }

  const value: EquipmentHealth = { generatedAt: now, mpptStrings, inverterStandby };
  if (dpus.length > 0 && cacheWritable()) equipmentHealthCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * Inverter clipping quantifier (v0.6.0).
 *
 * On bluebird-clear summer days the arrays can produce more DC than the
 * MPPT charge controllers + inverter can handle, and the system simply
 * caps the output at its hardware ceiling — "clipping". The energy that
 * SHOULD have arrived but couldn't is silently lost.
 *
 * This estimates how much by walking each elapsed daylight hour today:
 *   - hardware ceiling     ← highest hourly-average PV ever observed
 *   - observed PV (hour)   ← average pv_total summed across DPUs
 *   - "would-have" PV       ← learned-coefficient × actual GHI from weather
 *
 * An hour is flagged as "at peak" when the observed PV reaches 95% of the
 * ceiling. If the model thinks the array could have produced more than
 * what we recorded during that hour, the difference is the clipped energy
 * for that hour. Sum across the day → kWh-lost-to-clipping today.
 * =================================================================== */

export interface ClippingHour {
  hour: number;           // 0-23 hour-of-day in the site zone (siteHour)
  observedW: number;      // fleet-total average PV that hour
  modelW: number | null;  // what the learned model says the array could have made
  clippedW: number;       // modelW − observedW (when at peak and modelW > observedW)
}

export interface ClippingEstimate {
  generatedAt: number;
  todayKwh: number;       // kWh lost to clipping so far today
  perHour: ClippingHour[];
  arrayPeakW: number;     // hardware ceiling — highest hourly PV ever observed
  hoursAtPeak: number;    // hours today where observed PV ≥ 0.95 × ceiling
}

const CLIPPING_TTL_MS = 5 * 60 * 1000;
const CLIPPING_PEAK_FRAC = 0.95;        // "at peak" threshold relative to the ceiling
let clippingCache: { ts: number; value: ClippingEstimate } | null = null;

/** Estimate kWh lost to inverter clipping so far today. Cached ~5 min. */
export async function computeClipping(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  forecast: DayForecast | null,
  // v0.99.0 — injectable clock for the ELAPSED-HOUR / local-day determination only.
  // Defaults to Date.now() in production; tests pass a deterministic mid-day timestamp so
  // the per-hour assertions never depend on wall-clock time-of-day (in the first ~30 min
  // after local midnight no hour's midpoint has elapsed, so perHour would be empty). The
  // cache-TTL freshness check + the cache `ts` stay on the REAL clock (see below).
  nowMs: number = Date.now(),
): Promise<ClippingEstimate> {
  if (clippingCache && Date.now() - clippingCache.ts < CLIPPING_TTL_MS) {
    return clippingCache.value;
  }
  const now = nowMs;
  const empty = (): ClippingEstimate => ({
    generatedAt: now,
    todayKwh: 0,
    perHour: [],
    arrayPeakW: 0,
    hoursAtPeak: 0,
  });
  if (!forecast) return empty();

  const dpus = allDpus(devices);
  if (dpus.length === 0) return empty();
  // v0.9.76 — clipping is "home array hit inverter ceiling". Use only
  // SHP2-connected DPUs so a spare with bench panels doesn't either
  // inflate `observedW` (false-negative clipping) or pollute the
  // `arrayPeakW` ceiling derived from the now-also-filtered solar model.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  // v0.78.0 — RESTORE the display basis. Clipping is a display KPI ("did the home
  // array hit its inverter ceiling today?"), so it reads the SAME restored basis as the
  // forecast tiles: iterate ALL SHP2-connected SNs (live-present home Cores + any
  // cloud-wedged Core that's absent from the device map but still an authoritative
  // connected source), and use restoredSolarModel for the arrayPeak ceiling + per-hour
  // model coeff. observedW/arrayPeak/modelW are read straight from each SN's OWN recorded
  // pv_total — anti-fabrication: real recorded values summed by SN, never scaled. Old
  // cached forecasts predating this field fall back to solarModel (== reporting basis).
  const restoredModel = forecast.restoredSolarModel ?? forecast.solarModel;
  const presentHomeSns = new Set(homeDpus.map((d) => d.sn));
  const missingConnectedSns = [...connected].filter((sn) => !presentHomeSns.has(sn));
  const clippingSns = [...homeDpus.map((d) => d.sn), ...missingConnectedSns];
  // A wedge that hides EVERY home Core still leaves connected sources with recorder
  // history — proceed on those. Only bail when there's genuinely nothing to read.
  if (clippingSns.length === 0) return empty();

  const arrayPeakW = Math.max(0, ...restoredModel.hourly.map((h) => h.observedMaxPvW));
  if (arrayPeakW <= 0) return empty();

  // Today's per-hour GHI lives in the weather cache (Open-Meteo returns the
  // past 3 days alongside the forecast). getWeather() is cached and cheap.
  const weather = await getWeather();
  if (!weather) return empty();
  const wxByHour = new Map<number, WeatherHour>();
  for (const wh of weather.hours) wxByHour.set(Math.floor(wh.ts / 3_600_000), wh);

  const todayStart = startOfLocalDayMs(new Date(nowMs));
  // v0.9.29 — pull pv_total ONCE per DPU for today's full window, then
  // bucket by hour in JS. Was 24 × dpus = 96 round-trips per call; now
  // dpus = 4 round-trips. The bucket-sec=60 averages within a minute so
  // the per-hour mean we ultimately compute is identical to the previous
  // raw-sample mean to within rounding (each minute bucket already holds
  // the within-minute average, which matters more for accuracy than the
  // arithmetic mean of raw 10-second readings).
  const dpuPvByHour: Map<string, number[][]> = new Map(); // sn → 24 arrays of bucket values
  for (const sn of clippingSns) {
    const pts = recorder.query(sn, 'pv_total', todayStart, now, 60);
    const hourBuckets: number[][] = Array.from({ length: 24 }, () => []);
    for (const p of pts) {
      const h = Math.floor((p.ts - todayStart) / 3_600_000);
      if (h >= 0 && h < 24) hourBuckets[h].push(p.value);
    }
    dpuPvByHour.set(sn, hourBuckets);
  }

  const perHour: ClippingHour[] = [];
  let clippedKwh = 0;
  let hoursAtPeak = 0;
  for (let h = 0; h < 24; h++) {
    const hourStart = todayStart + h * 3_600_000;
    if (hourStart >= now) break;
    const hourEnd = Math.min(hourStart + 3_600_000, now);
    let observedW = 0;
    let totalPts = 0;
    // v0.13.3 — iterate the SHP2-connected scope only (dpuPvByHour is populated
    // exactly for clippingSns above), so a spare DPU's PV never inflates observedW.
    // v0.78.0 — clippingSns = live-present home Cores + cloud-wedged connected Cores,
    // so a wedge no longer deflates the observed fleet PV to the reporting Cores.
    for (const sn of clippingSns) {
      const bucket = dpuPvByHour.get(sn)?.[h] ?? [];
      if (bucket.length === 0) continue;
      observedW += bucket.reduce((s, x) => s + x, 0) / bucket.length;
      totalPts += bucket.length;
    }
    if (totalPts === 0) continue;
    const wx = wxByHour.get(Math.floor(hourStart / 3_600_000));
    const hod = siteHour(hourStart);
    const resp = restoredModel.hourly[hod];
    let modelW: number | null = null;
    if (wx && resp.coeff != null && wx.radiationWm2 > DAYLIGHT_GHI) {
      modelW = resp.coeff * wx.radiationWm2;
    }
    const atPeak = observedW >= CLIPPING_PEAK_FRAC * arrayPeakW;
    let clippedW = 0;
    if (atPeak && modelW != null && modelW > observedW) {
      clippedW = modelW - observedW;
      // Partial-hour at the current hour: weight by the elapsed fraction.
      const elapsedHrs = (hourEnd - hourStart) / 3_600_000;
      clippedKwh += (clippedW / 1000) * elapsedHrs;
    }
    if (atPeak) hoursAtPeak++;
    perHour.push({
      hour: hod,
      observedW: Math.round(observedW),
      modelW: modelW != null ? Math.round(modelW) : null,
      clippedW: Math.round(clippedW),
    });
  }

  const value: ClippingEstimate = {
    generatedAt: now,
    todayKwh: Math.round(clippedKwh * 100) / 100,
    perHour,
    arrayPeakW: Math.round(arrayPeakW),
    hoursAtPeak,
  };
  // v0.99.0 — cache freshness is REAL wall-clock (decoupled from the injectable compute
  // clock `now`), so an injected mid-day `nowMs` in tests can't poison a later real call's
  // TTL. In production `nowMs === Date.now()` so this is a no-op change.
  if (cacheWritable()) clippingCache = { ts: Date.now(), value };
  return value;
}

/* ===================================================================
 * Solar curtailment / SoC-saturation detection (v0.9.77).
 *
 * Distinct from `computeClipping` (which catches the inverter HARDWARE
 * ceiling). Curtailment here is the OPPOSITE situation: batteries are
 * already full, home load is low, so the DPUs throttle their MPPTs to
 * match (load + standby losses). The panels could produce more, but
 * there's nowhere for the energy to go — it gets rejected at the array.
 *
 * The signal is observable but indirect — we never see the curtailed
 * watts directly. The chain of reasoning:
 *   1. Bayesian model (computeBayesianSolarModel) gives expected PV per
 *      W/m² of GHI for each hour-of-day, learned from historical
 *      clear-sky observations against the SHP2-connected arrays.
 *   2. Open-Meteo gives current GHI.
 *   3. Expected PV now = μ[hour] × GHI.
 *   4. If actual PV is well below expected AND SoC is near 100% AND
 *      actual PV ≈ home load (panels matched to load) → that gap is the
 *      curtailed surplus.
 *
 * Sensitivity to wrong attribution:
 *   - A cloud band dropping GHI mid-hour will briefly satisfy (actual
 *     << expected) without curtailment. The match-load check filters
 *     this: under cloud, PV drops below load, batteries start
 *     discharging, SoC slips off 100%. So the "SoC ≥ 96 AND PV matched
 *     to load" guard keeps us from labeling clouds as curtailment.
 *   - At sunrise the Bayesian μ for early hours is noisy (low sample
 *     count, small denominator from low-GHI observations). We require
 *     the per-hour posterior to have ≥3 samples before trusting it.
 *
 * Lifetime kWh: this version computes today's kWh by walking today's
 * past hours with weather data, and 7-day kWh by walking the hours of
 * each of the past 7 local days. The worker's weather cache spans
 * Open-Meteo's past_days=7 (UTC days, see weather.ts), so an hour is
 * weather-verified wherever the cache holds it with daylight GHI; an
 * hour it does not hold falls back to the heuristic (SoC in the taper
 * band AND PV matched to load). v1.186.1 — a finished day is walked
 * only until it SETTLES (curtailmentFreeze.ts); from then on its frozen
 * total is used, so the 7-day figure no longer moves with every
 * re-learn of the posterior or refresh of the weather cache.
 *
 * Opportunistic loads: the report includes a static list of loads the
 * user could activate to absorb surplus. v0.9.77 ships an informational
 * list; future versions will hook into HA service calls (pool pump max
 * speed, EV charging trigger, etc.) so the panel can ACT on curtailment
 * instead of just naming it. The built-in list is the reference plant's;
 * v1.191.0 — the OPPORTUNISTIC_LOADS option replaces it (limits.ts).
 * =================================================================== */

export interface OpportunisticLoad {
  id: string;
  name: string;
  estimatedW: number;
  category: 'pool' | 'ev' | 'water' | 'hvac' | 'other';
  description: string;
  /** True when current surplus ≥ estimatedW. */
  fitsInSurplus: boolean;
  /** Implementation hint for future HA automation; null until wired. */
  haServiceHint: string | null;
}

export interface CurtailmentHour {
  hour: number;           // 0-23 hours after the site day's midnight (startOfLocalDayMs)
  surplusW: number;       // mean curtailed power in this hour
  curtailedKwh: number;   // surplusW × hour fraction we walked
  socAvg: number;         // mean SoC across home DPUs during this hour
  pvActualW: number;
  pvExpectedW: number;
  loadW: number;
  weatherVerified: boolean; // true when GHI was available for the hour
}

export interface CurtailmentReport {
  generatedAt: number;
  /** Is the system actively curtailing right now? */
  active: boolean;
  /** Current surplus estimate (W). 0 when not active. */
  currentSurplusW: number;
  /** Live state at compute time. */
  current: {
    socAvg: number;
    pvActualW: number;
    pvExpectedW: number | null;
    loadW: number;
    ghiWm2: number | null;
    bayesianSamples: number;   // posterior samples for the current hour
    /** Configured charge ceiling (mean chgMaxSoc across home DPUs), or
     *  null when no DPU reports one. This is the SoC the pool charges to
     *  — Storm Guard raises it to 100, normal mode sits lower. */
    chargeCeilingPct: number | null;
    /** SoC at/above which we treat the pool as saturated = ceiling − margin
     *  (or the fallback constant when ceiling is null). */
    saturationThresholdPct: number;
  };
  /** Reason curtailment is NOT firing right now (null when active). */
  inactiveReason:
    | null
    | 'soc-too-low'
    | 'pv-too-low'
    | 'no-daylight'
    | 'no-model'
    | 'small-gap'
    | 'pv-exceeds-load'
    | 'no-shp2'
    | 'no-home-dpus';
  /** Today's curtailment so far (per hour walked + total kWh). */
  todayKwh: number;
  todayHours: CurtailmentHour[];
  /** Past 7 days of curtailment (weather-verified where possible). v1.186.1 — each finished
   *  day that has settled is its FROZEN total (curtailmentFreeze.ts); only unsettled days are
   *  re-estimated, so between midnights the figure moves only while a day's inputs settle. */
  recent7dKwh: number;
  recent7dHoursCount: number;
  /** v1.186.1 — how many of the 7 days were read frozen (the rest were estimated live). */
  recent7dSettledDays: number;
  /** Hour-of-day histogram across the past 7 days + today — useful for siting
   *  opportunistic loads (run pool pump from 10-14 if that's the cluster). Settled days
   *  contribute their frozen hours. */
  hourlyHistogram: Array<{ hour: number; avgSurplusW: number; samples: number }>;
  /** Loads we suggest to absorb the surplus. */
  opportunisticLoads: OpportunisticLoad[];
  /** v1.178.0 — the hour walks had what they need: home Cores, the panel, weather and a
   *  solar posterior. Without weather (the worker's in-memory cache is empty after every
   *  restart until the first Open-Meteo fetch succeeds) every hour samples null and the
   *  kWh totals are a model-less 0 — on the total_increasing pv_curtailment_kwh_today a
   *  meter reset to Home Assistant. Publishers send null while this is false. */
  basisComplete: boolean;
}

const CURTAIL_TTL_MS = 5 * 60 * 1000;         // v0.9.82 — 5 min (was 1). The 7-day history walk is the cost; the alert monitor reads this cache, 5-min freshness is fine and halves its recompute frequency.
const CURTAIL_MIN_PV_W = 200;                // panels actually producing
const CURTAIL_MIN_SURPLUS_W = 300;           // meaningful gap before we call it curtailment
const CURTAIL_MIN_GHI_WM2 = 100;             // daylight floor
const CURTAIL_MIN_BAYES_SAMPLES = 3;         // require posterior support
// Curtailment match-load check: when truly throttling, PV ≈ load + standby
// (~50 W per online DPU baseline). PV > load × this factor disqualifies.
const CURTAIL_PV_MATCH_LOAD_FACTOR = 2.0;
const CURTAIL_HISTORY_DAYS = 7;

// v0.9.78 — the "battery full" threshold is NOT a fixed 96%. EcoFlow
// DPUs charge to a *configured ceiling* (`chgMaxSoc`) that's well below
// 100% in normal operation (the packs run to a configured ceiling, not full).
// Storm Guard / outage-prep raises that ceiling to 100% — and because it
// does so by changing `chgMaxSoc` itself, reading the field live means we
// automatically track whatever mode is active without needing a separate
// storm-guard flag.
//
// v0.9.79 — the charge-taper band and the saturation threshold (`ceiling − band`) live in
// chargeTaper.ts (R2), shared with the mid-day charge ceiling. The downstream guards still
// prevent false positives: the expected-vs-actual gap must exceed MIN_SURPLUS_W (so we only fire
// when PV is genuinely being rejected, not merely tapering into a battery that's still
// absorbing), and the PV-matched-to-load check rejects bulk-charge hours where PV >> load.

/**
 * Effective charge ceiling (%) for the home pool: mean of the
 * SHP2-connected DPUs' configured `chgMaxSoc` (chargeTaper.ts meanChargeCeilingPct).
 * Returns null when no DPU reports one.
 */
function homeChargeCeilingPct(
  homeDpus: Array<DeviceSnapshot & { projection: DpuProjection }>,
): number | null {
  return meanChargeCeilingPct(homeDpus.map((d) => d.projection.chgMaxSoc));
}

// The reference plant's opportunistic loads. Estimated wattages are based on its
// setup (~16.8 kWp array, pool pump on a SHP2 circuit, EVSE Level-2, electric tank
// heater). v1.191.0 — OPPORTUNISTIC_LOADS replaces the list when set; this one is kept
// verbatim while it is unset (its 7200 W EV figure differs from EV_MAX_LOAD_W's 11520 W,
// a duplicate listed in the plan's 4.1 register and deliberately left unchanged).
const DEFAULT_OPPORTUNISTIC_LOADS: Omit<OpportunisticLoad, 'fitsInSurplus' | 'haServiceHint'>[] = [
  { id: 'pool_pump_high',
    name: 'Pool pump (max speed)',
    estimatedW: 1800,
    category: 'pool',
    description: 'Run pool pump on high — increases filter turnover and skimmer reach. Already a SHP2 circuit, future automation can step it through speed presets.' },
  { id: 'dehumidifier',
    name: 'Dehumidifier',
    estimatedW: 700,
    category: 'hvac',
    description: 'Reduces moisture load the AC has to remove later — banks comfort into the building envelope.' },
  { id: 'ac_precool',
    name: 'AC pre-cool (-5°F)',
    estimatedW: 3500,
    category: 'hvac',
    description: 'Drop the thermostat ~5°F now to bank thermal mass for evening hours when SoC is dropping.' },
  { id: 'water_heater',
    name: 'Electric water heater',
    estimatedW: 4500,
    category: 'water',
    description: 'Resistive tank element — heats a tank of water that holds 4-6 hours of latent capacity.' },
  { id: 'ev_charge_full',
    name: 'EV charge (full rate)',
    estimatedW: 7200,
    category: 'ev',
    description: 'Switch EVSE to max amperage. Largest single sink available and stores well for off-peak driving.' },
];
/** v1.191.0 (Q1, CA22) — the OPPORTUNISTIC_LOADS option (limits.ts) when it parses to a list
 *  (`none` is an empty one), else the built-in list above, unchanged. */
const OPPORTUNISTIC_LOADS: readonly Omit<OpportunisticLoad, 'fitsInSurplus' | 'haServiceHint'>[] =
  limits.opportunisticLoads ?? DEFAULT_OPPORTUNISTIC_LOADS;

let curtailmentCache: { ts: number; value: CurtailmentReport } | null = null;

/** Resolve the GHI at the current local hour from the weather cache. */
function currentHourGhi(weather: WeatherForecast | null, now: number): number | null {
  if (!weather) return null;
  // v1.186.2 — the value labelled H + 1 is the one averaged over the current hour [H, H + 1).
  const hourEpoch = coveringRadiationEpoch(Math.floor(now / 3_600_000));
  const wh = weather.hours.find((h) => Math.floor(h.ts / 3_600_000) === hourEpoch);
  return wh ? wh.radiationWm2 : null;
}

/**
 * Predict expected PV (W) from the Bayesian posterior given an hour-of-day
 * and current GHI. Returns null when the posterior doesn't have enough
 * support to be trusted.
 */
function predictExpectedPv(
  bayes: BayesianSolarModel,
  hourOfDay: number,
  ghiWm2: number,
): { w: number; samples: number } | null {
  const post = bayes.hourly.find((h) => h.hour === hourOfDay);
  if (!post || post.samples < CURTAIL_MIN_BAYES_SAMPLES) return null;
  return { w: post.posteriorMean * ghiWm2, samples: post.samples };
}

/** Estimate kWh lost to SoC-saturation curtailment. Cached CURTAIL_TTL_MS (5 min). */
export async function computeCurtailment(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  /** v1.186.1 — reports a failed save of the frozen days (curtailmentFreeze.ts). */
  log: (m: string) => void = () => {},
  // v1.186.1 — injectable clock for the live state, the local-day walk and which finished days
  // have settled, as computeClipping's. Tests pass a deterministic time so the midnight slide
  // and the settle lag never depend on the wall clock. The cache-TTL freshness check and the
  // cache `ts` stay on the REAL clock.
  nowMs: number = Date.now(),
): Promise<CurtailmentReport> {
  if (curtailmentCache && Date.now() - curtailmentCache.ts < CURTAIL_TTL_MS) {
    return curtailmentCache.value;
  }
  const now = nowMs;
  const empty: CurtailmentReport = {
    generatedAt: now,
    active: false,
    currentSurplusW: 0,
    current: { socAvg: 0, pvActualW: 0, pvExpectedW: null, loadW: 0, ghiWm2: null, bayesianSamples: 0, chargeCeilingPct: null, saturationThresholdPct: saturationThresholdPct(null) },
    inactiveReason: 'no-home-dpus',
    todayKwh: 0,
    todayHours: [],
    recent7dKwh: 0,
    recent7dHoursCount: 0,
    recent7dSettledDays: 0,
    hourlyHistogram: [],
    opportunisticLoads: OPPORTUNISTIC_LOADS.map((o) => ({
      ...o, fitsInSurplus: false, haServiceHint: null,
    })),
    basisComplete: false,
  };

  const dpus = allDpus(devices);
  if (dpus.length === 0) return empty;
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  if (homeDpus.length === 0) return empty;
  const shp2 = findShp2(devices);
  if (!shp2) {
    const noPanel: CurtailmentReport = { ...empty, inactiveReason: 'no-shp2' };
    if (cacheWritable()) curtailmentCache = { ts: Date.now(), value: noPanel };
    return noPanel;
  }

  // 1) Live state. The expensive cached calls (weather, Bayesian) run in
  // parallel — both are usually already warm from the cache-warmer.
  const [weather, bayes] = await Promise.all([
    getWeather(),
    computeBayesianSolarModel(devices, recorder),
  ]);

  const socAvg = homeDpus.reduce((s, d) => s + (d.projection.soc ?? 0), 0) / homeDpus.length;
  const pvActualW = homeDpus.reduce((s, d) => s + (d.projection.pvTotalWatts ?? 0), 0);
  const loadW = shp2.projection.circuits.reduce((s, c) => s + (c.watts ?? 0), 0);
  const ghi = currentHourGhi(weather, now);
  const hod = siteHour(now);
  const expected = ghi != null && ghi >= CURTAIL_MIN_GHI_WM2 ? predictExpectedPv(bayes, hod, ghi) : null;
  // v0.9.78 — saturation threshold tracks the live configured charge
  // ceiling, NOT a fixed 96%. A pool set to charge to 80% curtails at 80;
  // Storm Guard raising the ceiling to 100 pushes the threshold up with it.
  const chargeCeiling = homeChargeCeilingPct(homeDpus);
  const socThreshold = saturationThresholdPct(chargeCeiling);

  let active = false;
  let currentSurplusW = 0;
  let inactiveReason: CurtailmentReport['inactiveReason'] = null;
  if (socAvg < socThreshold) inactiveReason = 'soc-too-low';
  else if (pvActualW < CURTAIL_MIN_PV_W) inactiveReason = 'pv-too-low';
  else if (ghi == null || ghi < CURTAIL_MIN_GHI_WM2) inactiveReason = 'no-daylight';
  else if (expected == null) inactiveReason = 'no-model';
  else {
    const gap = expected.w - pvActualW;
    if (gap < CURTAIL_MIN_SURPLUS_W) inactiveReason = 'small-gap';
    else if (loadW > 100 && pvActualW > loadW * CURTAIL_PV_MATCH_LOAD_FACTOR) {
      // PV is meaningfully ABOVE load → it's actually feeding the load or
      // marginally charging — not curtailing. Only matters when load isn't
      // ~0 (nighttime base load); a near-zero loadW would make the ratio
      // useless, so we require loadW > 100W to trigger this disqualifier.
      inactiveReason = 'pv-exceeds-load';
    } else {
      active = true;
      currentSurplusW = Math.round(gap);
    }
  }

  // 2) Today's per-hour walk using weather data + Bayesian model. Today is always live.
  const todayStart = startOfLocalDayMs(new Date(now));
  const todayHours: CurtailmentHour[] = [];
  let todayKwh = 0;
  for (let h = 0; h < 24; h++) {
    const hourStart = todayStart + h * 3_600_000;
    if (hourStart >= now) break;
    const hourEnd = Math.min(hourStart + 3_600_000, now);
    const sample = await sampleCurtailmentHour(
      homeDpus, shp2, recorder, weather, bayes, hourStart, hourEnd, h, chargeCeiling,
    );
    if (sample) {
      todayHours.push(sample);
      todayKwh += sample.curtailedKwh;
    }
  }

  // 3) Past 7-day walk. Hours the weather cache holds with daylight GHI are
  // weather-verified; the rest use the heuristic-only path inside
  // sampleCurtailmentHour (signaled by weatherVerified=false).
  // v1.186.1 — a finished day that has SETTLED (curtailmentFreeze.ts: weather fetched
  // ≥ CURTAIL_SETTLE_LAG_MS after the day ended, every hour of it covered, a posterior
  // present) is read from the frozen store; it is walked only while unsettled, and frozen the
  // first time a walk finds it settled. Re-walking a settled day read the same past hours
  // through today's posterior and weather cache, so the total moved with no new curtailment.
  const recent7dHours: Array<{ hour: number; surplusW: number }> = [];
  let recent7dKwh = 0;
  let recent7dSettledDays = 0;
  const ONE_DAY = 24 * 3_600_000;
  const hasPosterior = bayes.hourly.length > 0;
  pruneFrozenCurtailmentDays(siteShiftDaysMs(todayStart, -CURTAIL_HISTORY_DAYS));
  for (let d = 1; d <= CURTAIL_HISTORY_DAYS; d++) {
    const dayStart = siteShiftDaysMs(todayStart, -d); // CA26
    const frozenDay = frozenCurtailmentDay(dayStart);
    if (frozenDay) {
      recent7dHours.push(...frozenDay.hours);
      recent7dKwh += frozenDay.kwh;
      recent7dSettledDays++;
      continue;
    }
    const dayHours: CurtailmentHour[] = [];
    let dayKwh = 0;
    const contributed = new Set<string>();
    for (let h = 0; h < 24; h++) {
      const hourStart = dayStart + h * 3_600_000;
      const hourEnd = hourStart + 3_600_000;
      const sample = await sampleCurtailmentHour(
        homeDpus, shp2, recorder, weather, bayes, hourStart, hourEnd, h, chargeCeiling, contributed,
      );
      if (sample) {
        dayHours.push(sample);
        dayKwh += sample.curtailedKwh;
      }
    }
    recent7dHours.push(...dayHours);
    recent7dKwh += dayKwh;
    // v1.186.2 — and only when the membership the walk used is SOUND for that day: the panel
    // roster is known, the recorded membership was stable all day and equals it, and every home
    // Core reported that day. An unsound day stays live and is walked again next refresh.
    const membershipSound = curtailmentMembershipSound({
      rosterSns: connected, walkedSns: homeDpus.map((x) => x.sn), contributedSns: contributed,
      history: curtailmentMembershipHistory(), dayStartMs: dayStart,
    });
    if (weather && membershipSound && curtailmentDaySettled(weather, hasPosterior, dayStart)) {
      freezeCurtailmentDay({
        dayStartMs: dayStart,
        kwh: dayKwh,
        hours: dayHours.map((s) => ({ hour: s.hour, surplusW: s.surplusW })),
        frozenAtMs: now,
        weatherFetchedAtMs: weather.fetchedAt,
      });
    }
  }
  persistFrozenCurtailmentDays(log);

  // 4) Hour-of-day histogram across the past 7 days + today.
  const histAccum = Array.from({ length: 24 }, () => ({ sumW: 0, n: 0 }));
  for (const sample of [...todayHours, ...recent7dHours]) {
    if (sample.surplusW <= 0) continue;
    const bucket = histAccum[sample.hour];
    bucket.sumW += sample.surplusW;
    bucket.n++;
  }
  const hourlyHistogram = histAccum.map((b, hour) => ({
    hour,
    avgSurplusW: b.n > 0 ? Math.round(b.sumW / b.n) : 0,
    samples: b.n,
  }));

  // 5) Opportunistic-load suggestions sized against current surplus.
  const opportunisticLoads: OpportunisticLoad[] = OPPORTUNISTIC_LOADS.map((o) => ({
    ...o,
    fitsInSurplus: currentSurplusW >= o.estimatedW,
    haServiceHint: null, // Phase 2 — wire to HA service.call here.
  }));

  const report: CurtailmentReport = {
    generatedAt: now,
    active,
    currentSurplusW,
    current: {
      socAvg: Math.round(socAvg * 10) / 10,
      pvActualW: Math.round(pvActualW),
      pvExpectedW: expected ? Math.round(expected.w) : null,
      loadW: Math.round(loadW),
      ghiWm2: ghi != null ? Math.round(ghi) : null,
      bayesianSamples: expected?.samples ?? 0,
      chargeCeilingPct: chargeCeiling != null ? Math.round(chargeCeiling) : null,
      saturationThresholdPct: Math.round(socThreshold),
    },
    inactiveReason,
    todayKwh: Math.round(todayKwh * 100) / 100,
    todayHours,
    recent7dKwh: Math.round(recent7dKwh * 100) / 100,
    recent7dHoursCount: recent7dHours.length,
    recent7dSettledDays,
    hourlyHistogram,
    opportunisticLoads,
    basisComplete: weather != null && bayes.hourly.length > 0,
  };
  // An incomplete report is cached for the same TTL: its figures publish as null, and a
  // shorter TTL would only retry a failing weather fetch more often.
  if (cacheWritable()) curtailmentCache = { ts: Date.now(), value: report };
  return report;
}

/**
 * Walk one historical hour and decide whether it was curtailing.
 * Returns null when conditions for curtailment weren't met in this hour.
 *
 * - Weather-verified path: GHI ≥ daylight + Bayesian μ has support →
 *   expected PV is real; surplus = expected − actual when SoC reached the
 *   charge ceiling + PV matched to load.
 * - Heuristic-only path: weather missing (older than Open-Meteo's
 *   past_days window) → assume curtailment ONLY when SoC reached the
 *   ceiling + PV actually = load (within tolerance) + actual PV ≥ MIN_PV.
 *   Surplus is estimated as μ[hour] × (typical clear-sky GHI for that
 *   hour). This is more conservative than weather-verified — false
 *   negatives are acceptable, false positives are not.
 *
 * v0.9.78 — the saturation threshold is the *configured* charge ceiling,
 * not a fixed 96%. We prefer the per-hour recorded `chg_max_soc` (so a
 * day when Storm Guard pushed the ceiling to 100 is judged against 100,
 * and a normal-mode day against e.g. 80), and fall back to the live
 * `currentCeiling` when no historical ceiling was recorded for that hour
 * (e.g. hours before v0.9.78 started recording the metric).
 */
async function sampleCurtailmentHour(
  homeDpus: Array<DeviceSnapshot & { projection: DpuProjection }>,
  shp2: DeviceSnapshot & { projection: Shp2Projection },
  recorder: Recorder,
  weather: WeatherForecast | null,
  bayes: BayesianSolarModel,
  hourStart: number,
  hourEnd: number,
  hourOfDay: number,
  currentCeiling: number | null,
  contributed?: Set<string>,
): Promise<CurtailmentHour | null> {
  // v0.24.3 — batch each home DPU's three per-hour metrics (soc, chg_max_soc,
  // pv_total) into ONE recorder.queryMulti instead of three separate query()
  // calls. queryMulti is the established batched-equivalent primitive (9 other
  // analytics call sites) and, with the IDENTICAL [hourStart, hourEnd, 60]
  // bounds, returns byte-identical per-metric buckets — so every mean below is
  // unchanged; it just cuts ~13 synchronous SQLite round-trips/hour to ~5 in the
  // analytics worker. Deliberately stays PER-HOUR (not a cross-hour prefetch):
  // slicing bucketed series is NOT byte-identical at the inclusive hour boundary
  // (see backtest.ts:119), and curtailment kWh must stay exact.
  const dpuMetrics = new Map<string, Map<string, Array<{ ts: number; value: number }>>>();
  for (const d of homeDpus) {
    dpuMetrics.set(d.sn, recorder.queryMulti(d.sn, ['soc', 'chg_max_soc', 'pv_total'], hourStart, hourEnd, 60));
    // v1.186.2 — which home Cores reported this hour, for the freeze's membership check.
    if (contributed && (dpuMetrics.get(d.sn)?.get('soc')?.length ?? 0) > 0) contributed.add(d.sn);
  }
  const meanInWindow = (sn: string, metric: string): number | null => {
    // Home DPUs are served from the batched map (queryMulti returns an empty
    // array, never undefined, for a no-data metric); the SHP2's panel_load
    // (a different SN) falls through to a single query. `?? ` only fires on a
    // genuinely-absent SN/metric, so an empty array still correctly yields null.
    const pts = dpuMetrics.get(sn)?.get(metric) ?? recorder.query(sn, metric, hourStart, hourEnd, 60);
    if (pts.length === 0) return null;
    return pts.reduce((s, p) => s + p.value, 0) / pts.length;
  };

  // SoC: mean across home DPUs over the hour.
  const socs = homeDpus.map((d) => meanInWindow(d.sn, 'soc')).filter((v): v is number => v != null);
  if (socs.length === 0) return null;
  const socAvg = socs.reduce((s, v) => s + v, 0) / socs.length;

  // Per-hour charge ceiling: prefer the recorded chg_max_soc (averaged
  // across the home DPUs that reported it this hour), else the live
  // ceiling, else the legacy fallback. This makes the threshold track the
  // mode that was actually in effect during the historical hour.
  const recordedCeilings = homeDpus
    .map((d) => meanInWindow(d.sn, 'chg_max_soc'))
    .filter((v): v is number => v != null && v > 0);
  const hourCeiling = recordedCeilings.length > 0
    ? recordedCeilings.reduce((s, v) => s + v, 0) / recordedCeilings.length
    : currentCeiling;
  if (socAvg < saturationThresholdPct(hourCeiling)) return null;

  // PV: sum across home DPUs.
  const pvs = homeDpus.map((d) => meanInWindow(d.sn, 'pv_total')).filter((v): v is number => v != null);
  if (pvs.length < homeDpus.length / 2) return null;  // need at least half the home cores reporting
  const pvActualW = pvs.reduce((s, v) => s + v, 0);
  if (pvActualW < CURTAIL_MIN_PV_W) return null;

  // Load: panel_load from the SHP2 over the hour.
  // v1.188.1 (review) — a panel that wrote no panel_load this hour is UNKNOWN load, not 0 W. Since
  // the freshness gate a panel the cloud lists offline (or whose shadow is latched) writes no rows
  // while the Cores keep streaming, and `?? 0` then skipped the weather-verified "PV exceeds load"
  // disqualifier below: an hour of a full pool and a held panel counted as curtailed. Before the
  // gate the held panel's heartbeat restated its last panel_load, so the mean was always present.
  // Not counted, like the heuristic path's own low-load rule.
  const loadW = meanInWindow(shp2.sn, 'panel_load');
  if (loadW == null) return null;

  // Weather-verified path?
  // v1.186.2 — the hour [H, H + 1) pairs with the value labelled H + 1 (weather.ts
  // coveringRadiationEpoch: Open-Meteo's radiation is the average of the PRECEDING hour).
  const wh = weather?.hours.find(
    (h) => Math.floor(h.ts / 3_600_000) === coveringRadiationEpoch(Math.floor(hourStart / 3_600_000)),
  );
  let expectedW: number | null = null;
  let weatherVerified = false;
  // v1.186.2 — a MEASURED GHI decides the hour. Below the daylight floor it is a dark or cloudy
  // hour, not a curtailed one: the old fall-through assumed μ × 900 W/m² of sun for it and
  // reported the gap as lost energy. The μ × 900 heuristic is only for an hour with NO weather.
  const measured = wh != null && wh.radiationMissing !== true;
  if (measured) {
    if (wh.radiationWm2 < CURTAIL_MIN_GHI_WM2) return null;
    const e = predictExpectedPv(bayes, hourOfDay, wh.radiationWm2);
    if (!e) return null;
    expectedW = e.w;
    weatherVerified = true;
  }
  if (expectedW == null) {
    // Heuristic-only: only count when PV ≈ load (panels throttled to match).
    // Without weather we don't know how clear the day was. The Bayesian μ
    // multiplied by the *historical* typical clear-sky GHI for this hour
    // gives a conservative ceiling on what we'd have produced.
    if (loadW < 100 || pvActualW > loadW * CURTAIL_PV_MATCH_LOAD_FACTOR) return null;
    const post = bayes.hourly.find((h) => h.hour === hourOfDay);
    if (!post || post.samples < CURTAIL_MIN_BAYES_SAMPLES) return null;
    // Approximate typical clear-sky GHI from posteriorMean's inverse:
    // we know μ_W_per_GHI; the observed daily peak PV history implies a
    // typical GHI. Hard-cap at 900 W/m² (Phoenix mid-summer clear-sky
    // ceiling) — over-estimating surplus on a cloudy day is the failure
    // mode we're guarding against.
    // v0.15.11 — was Math.min(μ*900, μ*1000), which for any positive μ is just
    // μ*900 (the *1000 operand was dead, leftover from a refactor). Write the
    // intent directly: the 900 W/m² hard cap.
    // v1.191.0 — the cap is the site's (site.ts curtailGhiCapWm2): 900 on the legacy site; on a
    // configured site its own clear-sky noon ceiling, never above 900.
    expectedW = post.posteriorMean * curtailGhiCapWm2();
  }

  // Weather-verified disqualifier: PV meaningfully exceeds load → not curtailing.
  if (weatherVerified && loadW > 100 && pvActualW > loadW * CURTAIL_PV_MATCH_LOAD_FACTOR) return null;

  const surplusW = expectedW - pvActualW;
  if (surplusW < CURTAIL_MIN_SURPLUS_W) return null;

  const elapsedHrs = (hourEnd - hourStart) / 3_600_000;
  const curtailedKwh = (surplusW / 1000) * elapsedHrs;

  return {
    hour: hourOfDay,
    surplusW: Math.round(surplusW),
    curtailedKwh: Math.round(curtailedKwh * 1000) / 1000,
    socAvg: Math.round(socAvg * 10) / 10,
    pvActualW: Math.round(pvActualW),
    pvExpectedW: Math.round(expectedW),
    loadW: Math.round(loadW),
    weatherVerified,
  };
}

/**
 * Emit a single learned-info alert when curtailment is active. The alert
 * stays on `info` severity (the panel is healthy; we just have nowhere to
 * put the energy) and includes a fact-line with the magnitude + the
 * opportunistic loads that would fit. The alert monitor's debounce
 * handles flapping (a fast-moving cloud shouldn't fire/clear in seconds).
 */
export async function computeCurtailmentAlerts(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  log: (m: string) => void = () => {},
): Promise<{ id: string; severity: 'info'; category: 'Solar'; device: string; title: string; detail: string; source: 'learned'; facts: Array<{ label: string; value: string }> }[]> {
  try {
    const r = await computeCurtailment(devices, recorder, log);
    if (!r.active) return [];
    const fits = r.opportunisticLoads.filter((o) => o.fitsInSurplus);
    const fitsLine = fits.length === 0
      ? 'None of the configured opportunistic loads fit this surplus.'
      : `Could absorb with: ${fits.map((o) => `${o.name} (${(o.estimatedW / 1000).toFixed(1)} kW)`).join(', ')}.`;
    // The "full" point is the configured charge ceiling, not 100%. Word the
    // alert so it's clear the batteries are at their *limit*, not at 100%.
    const ceiling = r.current.chargeCeilingPct;
    const ceilingPhrase = ceiling != null
      ? `at their ${ceiling}% charge limit`
      : 'full';
    return [{
      id: 'pv-curtailment-active',
      severity: 'info',
      category: 'Solar',
      device: 'System',
      title: `Solar curtailment — batteries ${ceilingPhrase}`,
      detail:
        `Estimated ${r.currentSurplusW} W of PV is being rejected at the panels: ` +
        `batteries ${ceilingPhrase} (${r.current.socAvg}% SoC), arrays producing ${r.current.pvActualW} W ` +
        `(expected ${r.current.pvExpectedW} W at ${r.current.ghiWm2} W/m² GHI). ${fitsLine} ` +
        `Today's lost-to-curtailment estimate: ${r.todayKwh.toFixed(2)} kWh. ` +
        (ceiling != null && ceiling < 100
          ? `Raising the charge limit (or enabling Storm Guard) would let the pool absorb more before curtailing.`
          : ''),
      source: 'learned',
      facts: [
        { label: 'Surplus', value: `${r.currentSurplusW} W` },
        { label: 'SoC', value: `${r.current.socAvg}%` },
        { label: 'Charge limit', value: ceiling != null ? `${ceiling}%` : 'unknown' },
        { label: 'PV actual', value: `${r.current.pvActualW} W` },
        { label: 'PV expected', value: `${r.current.pvExpectedW ?? '—'} W` },
        { label: 'GHI', value: r.current.ghiWm2 != null ? `${r.current.ghiWm2} W/m²` : '—' },
        { label: 'Today lost', value: `${r.todayKwh.toFixed(2)} kWh` },
        { label: 'Past 7d lost', value: `${r.recent7dKwh.toFixed(2)} kWh` },
        { label: 'Opportunistic fit', value: fits.length === 0 ? 'none' : fits.map((o) => o.name).join(', ') },
      ],
    }];
  } catch {
    return [];
  }
}

/* ===================================================================
 * NWS storm-preparedness signal (v0.7.5).
 *
 * Pulls active alerts.weather.gov alerts within ~50 mi of the panel's
 * configured coordinates and emits a learned-warning to pre-charge to
 * 100% before forecast severe weather. Off by default — opt in with
 * NWS_ENABLED=1 (US-only).
 * =================================================================== */

const STORM_PREP_TTL_MS = 10 * 60 * 1000;
const STORM_SEVERE_EVENTS = new Set([
  'Tornado Warning',
  'Tornado Watch',
  'Severe Thunderstorm Warning',
  'Severe Thunderstorm Watch',
  'Winter Storm Warning',
  'Blizzard Warning',
  'Ice Storm Warning',
  'High Wind Warning',
  'Hurricane Warning',
  'Hurricane Watch',
  'Tropical Storm Warning',
  'Tropical Storm Watch',
  'Flash Flood Warning',
  'Excessive Heat Warning',
]);

let stormPrepCache: { ts: number; value: Alert[] } | null = null;

export async function stormPrepAlerts(_devices: Record<string, DeviceSnapshot>): Promise<Alert[]> {
  if (!isNwsEnabled()) return [];
  if (stormPrepCache && Date.now() - stormPrepCache.ts < STORM_PREP_TTL_MS) return stormPrepCache.value;
  // v1.187.10 (log review 10-03) — the alarm path's read: null also when the last good feed is past
  // NWS_ALERTS_MAX_CARRY_MS (an outage that began after a boot), so a stale feed is UNKNOWN here.
  const feed = await getNwsAlerts();
  // v1.187.3 (log review) — no feed is a FAILED fetch with nothing cached (getNwsAlerts returns its
  // last good feed when a fetch fails, and null until one has succeeded): the storm alerts are
  // UNKNOWN, not "none". Returned as [] and cached for STORM_PREP_TTL_MS, the storm-prep feed read
  // as a warm delivery for the whole broadcast warm-up after a restart, so the alert set counted as
  // settled (alertSetTrusted) and a green could be announced as a recovery over a storm warning
  // still in effect. Thrown, the feed records a failure and stays cold until a fetch succeeds; not
  // cached, so a later pass asks again — after NWS_ALERTS_FAILURE_BACKOFF_MS (getNwsAlerts backs
  // off a failed fetch, answering null inside it). A successful fetch with no alerts is still [].
  if (feed == null) throw new Error('NWS alerts unknown — no successful fetch within the carry limit (the fetch failed and no current feed is cached)');
  // v1.187.10 — an answer built from a CARRIED feed (older than the alerts TTL: the latest fetch
  // failed) is not cached for STORM_PREP_TTL_MS, so the pass that crosses the carry limit sees it.
  const carried = Date.now() - feed.fetchedAt >= NWS_ALERTS_TTL_MS;
  if (feed.alerts.length === 0) {
    if (!carried) stormPrepCache = { ts: Date.now(), value: [] };
    return [];
  }
  const out: Alert[] = [];
  for (const a of feed.alerts) {
    const severe = STORM_SEVERE_EVENTS.has(a.event) || a.severity === 'Severe' || a.severity === 'Extreme';
    if (!severe) continue;
    const sev: Alert['severity'] = a.severity === 'Extreme' || a.urgency === 'Immediate' ? 'critical' : 'warning';
    // Event window uses onset→ends (the storm's real span). `expires` is only the
    // NWS message-refresh deadline (~30 min out) and must NOT be shown as the event
    // end — pairing onset with expires made a future storm read start-after-end.
    // Window resolution is the pure, unit-tested nwsEventWindow() (nws.ts).
    const win = nwsEventWindow(a, Date.now());
    const beginsDate = win.beginsMs != null ? new Date(win.beginsMs) : null;
    const endsDate = win.endsMs != null ? new Date(win.endsMs) : null;
    // inEffectNow is true whenever beginsMs is null, so the else branch always has
    // a non-null beginsDate — but keep an explicit guard for the type-checker.
    const inEffectNow = win.inEffectNow;
    const whenStr = inEffectNow || !beginsDate
      ? (endsDate ? `now through ${endsDate.toLocaleString([], { timeZone: siteTimeZone(), weekday: 'short', hour: 'numeric' })}` : 'now')
      : `${beginsDate.toLocaleString([], { timeZone: siteTimeZone(), weekday: 'short', hour: 'numeric' })}${endsDate ? ` through ${endsDate.toLocaleString([], { timeZone: siteTimeZone(), weekday: 'short', hour: 'numeric' })}` : ''}`;
    out.push({
      // v1.40.0: id keys on the EVENT, not the NWS message URN — every NWS
      // update/upgrade mints a new URN, and a URN-keyed id made the panel
      // clear + re-raise (or, pre-v1.40.0, just clear) on each message in a
      // product's lifecycle. One home ⇒ one alert per concurrent event type;
      // the message URN stays visible in the facts for traceability.
      // v1.220.1 — built by stormHandoff.ts, which also knows which event is a worsening of which.
      id: stormAlertId(a.event),
      severity: sev,
      category: 'Grid',
      source: 'learned',
      device: 'System',
      title: `${a.event} — pre-charge recommended`,
      spokenTitleEs: stormTitleEs(a.event), // v1.223.0 — the event, in the Spanish pass too
      // Charge advice must not say "before it begins" for an event already in
      // effect (whenStr = "now …"); use present-tense advice in that case.
      detail: `NWS has issued a ${a.event} for ${a.areaDesc ?? 'your area'}, in effect ${whenStr}. ${
        inEffectNow
          ? 'Charge the backup pool to 100% now so grid loss leaves you in a strong position.'
          : 'Charge the backup pool to 100% before it begins so grid loss leaves you in a strong position.'
      } ${a.headline ?? ''}`,
      facts: [
        { label: 'Event', value: a.event },
        { label: 'Severity', value: a.severity },
        { label: 'Urgency', value: a.urgency },
        { label: 'Begins', value: beginsDate ? (inEffectNow ? 'In effect now' : beginsDate.toLocaleString(undefined, { timeZone: siteTimeZone() })) : '—' },
        { label: 'Ends', value: endsDate ? endsDate.toLocaleString(undefined, { timeZone: siteTimeZone() }) : '—' },
        { label: 'Area', value: a.areaDesc ?? '—' },
        // Traceability to the exact NWS product message (ids churn per update).
        { label: 'NWS message', value: a.id ? a.id.slice(-24) : '—' },
      ],
    });
  }
  if (!carried) stormPrepCache = { ts: Date.now(), value: out };
  return out;
}

/** The display read (/api/nws-alerts, the calendar): the last good feed at any age (v1.187.10 —
 *  the carry limit applies to the storm-prep alarm path only). */
export async function getActiveNwsAlerts(): Promise<NwsAlert[]> {
  if (!isNwsEnabled()) return [];
  const feed = await getNwsAlerts({ maxCarryMs: Infinity });
  return feed?.alerts ?? [];
}

/* ===================================================================
 * v0.8.0 — Sustainability: carbon offset accounting.
 *
 * The two "useful kWh" you produced are PV-direct-to-load and
 * battery-discharge (most of which was originally charged from PV on
 * an off-grid setup). Multiplied by the regional grid CO2 intensity
 * (default: AZ average ≈ 1100 lb/MWh = 0.500 kg/kWh), this is the kg
 * of CO2 you avoided by NOT pulling those kWh from the grid.
 *
 * Lifetime: integrates over the whole self-consumption window plus
 * the lifetime PV counter from the recorder. Configurable with the
 * GRID_CO2_INTENSITY_LB_PER_MWH option.
 * =================================================================== */

const CARBON_TTL_MS = 15 * 60 * 1000; // v0.9.82 — reuses self-consumption; staggered with it
const DEFAULT_GRID_CO2_LB_PER_MWH = limits.gridCo2LbPerMwh; // v1.191.0 — the GRID_CO2_INTENSITY_LB_PER_MWH option (limits.ts)
// 1 lb/MWh = 0.4536 kg / 1000 kWh = 0.0004536 kg/kWh
const LB_PER_MWH_TO_KG_PER_KWH = 0.4536 / 1000;
// EPA: avg US passenger car emits ~0.404 kg CO2 per mile.
const KG_CO2_PER_MILE = 0.404;

export interface CarbonReport {
  generatedAt: number;
  gridCo2IntensityKgPerKwh: number;
  windowDays: number;
  // Recent rolling window. v0.40.0 — null when the whole-home grid term isn't trusted
  // yet (grid_home_w ramp on an SHP2 home); the lifetime fields below are unaffected.
  pvToLoadKgAvoided: number | null;
  batteryDischargeKgAvoided: number | null;
  totalKgAvoided: number | null;
  equivMilesNotDriven: number | null;
  // Lifetime (since the persistent lifetime accumulator started recording)
  lifetimePvKwh: number;
  lifetimeKgAvoided: number;
  lifetimeMilesNotDriven: number;
  /** v1.178.0 — the rolling window ran with both a DPU and the panel projected. False on a
   *  boot-partial snapshot, whose window figures are a model-less 0; publishers send null. */
  basisComplete?: boolean;
}

let carbonCache: { ts: number; value: CarbonReport } | null = null;

export function computeCarbonReport(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  windowDays = 7,
): CarbonReport {
  if (carbonCache && Date.now() - carbonCache.ts < CARBON_TTL_MS) return carbonCache.value;
  const intensity = DEFAULT_GRID_CO2_LB_PER_MWH * LB_PER_MWH_TO_KG_PER_KWH;
  const sc = computeSelfConsumption(devices, recorder, windowDays);
  const lifetimeTotals = recorder.getLifetimeTotals();
  const pvLifetimeWh =
    (lifetimeTotals['fleet_pv_wh']?.persistedWh ?? 0) +
    (lifetimeTotals['fleet_pv_wh']?.pendingWh ?? 0);
  const pvLifetimeKwh = pvLifetimeWh / 1000;

  // v0.10.4 — CO2 avoided = the grid you DIDN'T pull = (load − whole-home grid).
  // Prior `pvToLoad + batteryDischarge` double-counted PV that cycled through
  // the battery (~23% overstatement / ~50 kg). Cap the battery-served
  // component to the remainder so the parts still sum to the honest total.
  // v0.40.0 — reuse the COVERAGE-GATED grid term from self-consumption. When the SHP2
  // whole-home grid metric (grid_home_w) doesn't yet span the load window, gridForKpiKwh
  // is null and we cannot honestly compute grid displaced → null the WINDOW carbon rather
  // than overstate it ~1.7× (the lifetime figures below derive from lifetime PV and are
  // unaffected). Mirrors the solarFractionOfLoadPct gate.
  const gridDisplacedKwh = sc.gridForKpiKwh != null ? Math.max(0, sc.loadKwh - sc.gridForKpiKwh) : null;
  const totalKg = gridDisplacedKwh != null ? gridDisplacedKwh * intensity : null;
  const pvToLoadKg = totalKg != null ? Math.min(sc.pvToLoadKwh * intensity, totalKg) : null;
  const batteryDischargeKg = totalKg != null && pvToLoadKg != null ? Math.max(0, totalKg - pvToLoadKg) : null;
  const lifetimeKg = pvLifetimeKwh * intensity; // lifetime PV ≈ grid kWh avoided

  const value: CarbonReport = {
    generatedAt: Date.now(),
    gridCo2IntensityKgPerKwh: Math.round(intensity * 10000) / 10000,
    windowDays,
    pvToLoadKgAvoided: pvToLoadKg != null ? round2(pvToLoadKg) : null,
    batteryDischargeKgAvoided: batteryDischargeKg != null ? round2(batteryDischargeKg) : null,
    totalKgAvoided: totalKg != null ? round2(totalKg) : null,
    equivMilesNotDriven: totalKg != null ? Math.round(totalKg / KG_CO2_PER_MILE) : null,
    lifetimePvKwh: round2(pvLifetimeKwh),
    lifetimeKgAvoided: Math.round(lifetimeKg),
    lifetimeMilesNotDriven: Math.round(lifetimeKg / KG_CO2_PER_MILE),
  };
  // v0.15.11 — do NOT poison-cache zeros. When the snapshot is transiently empty
  // (no DPUs/SHP2 — e.g. a Core in the EcoFlow cloud-offline state) every
  // integral sums to 0; caching that serves 0 for the full TTL even after data
  // recovers. Match the sibling engines (selfConsumption/RTE/degradation): only
  // cache a device-present result, otherwise return the (uncached) zero so the
  // next tick recomputes from real data.
  // v0.15.13 — require BOTH kinds (was `some(dpu || shp2)`): during the
  // post-restart warm a single polled DPU satisfied the v0.15.11 guard while
  // the SHP2 was still absent, latching a partial-fleet carbon figure for the
  // TTL. An incomplete snapshot may be returned, but never latched.
  const deviceList = Object.values(devices);
  const fleetComplete =
    deviceList.some((d) => d.projection?.kind === 'dpu') &&
    deviceList.some((d) => d.projection?.kind === 'shp2');
  value.basisComplete = fleetComplete;
  if (fleetComplete && cacheWritable()) carbonCache = { ts: Date.now(), value };
  return value;
}

/* ===================================================================
 * v0.8.0 — TOU tariff cost estimation.
 *
 * Many off-grid setups still draw modest grid power overnight or
 * during winter shoulders. This estimates the dollars actually spent
 * AND the dollars saved (the price you'd have paid for the load you
 * served from solar+battery instead).
 *
 * Hour-of-day on-peak / off-peak windows from env. Defaults are a
 * common APS-Saver-style schedule (3 PM–8 PM on-peak Mon-Fri); set
 * TARIFF_ON_PEAK_HOURS=15-20 + TARIFF_ON_PEAK_DAYS=1-5 to match.
 *
 * v1.191.0 (S5) — every tariff setting here is read through tariff.ts: the model of the plan in
 * effect (`tariffModelFromEnv`) and the legacy ladder (`legacyTariffFromEnv`), whose rules are the
 * ones this file applied. The module-level snapshots below stay module-level.
 * =================================================================== */

const TARIFF_TTL_MS = 15 * 60 * 1000; // v0.9.82 — staggered warm; 7-day cost aggregate
// v0.9.58 — default to a FLAT rate. The prior 25¢/8¢ split overstated both grid-import cost and
// solar-load value during on-peak hours on a plan that has no such split. (The v0.9.58 reading of the
// reference plan as flat was wrong — it is APS R-EV, see v1.52.0 below — but the flat figure stays the
// fallback while no confirmed rate prices an hour.) TARIFF_ON_PEAK_CENTS and TARIFF_OFF_PEAK_CENTS set a
// two-tier pair; TARIFF_FLAT_CENTS_PER_KWH sets both at once (17 ¢ when absent: TARIFF_FLAT_DEFAULT_CENTS).
const TARIFF_FLAT_CENTS = legacyTariffFromEnv().flatCents;

/**
 * v1.52.0 — RESOLVE the cost basis, don't assume it.
 *
 * The flat-rate default above encoded a v0.9.58 assumption ("the operator's APS
 * plan is flat $0.17/kWh — no TOU split") that the night-charge work later
 * disproved: the plan is APS **R-EV**, a genuine TOU tariff whose confirmed
 * per-period cents live in the `TARIFF_APS_*_CENTS` options. While those rates
 * are confirmed, this engine publishing a flat 17¢/17¢ contradicts the
 * night-charge planner's own tariff snapshot on the same install — two engines
 * disagreeing about the price of the same kilowatt-hour, with the cost/savings
 * KPIs computed off the wrong one.
 *
 * Resolution order (per call — the season changes under a long-lived process):
 *   1. Explicit TARIFF_ON_PEAK_CENTS / TARIFF_OFF_PEAK_CENTS overrides.
 *   2. The confirmed APS R-EV table for the CURRENT season.
 *   3. The flat default (unchanged behavior for a flat-rate install).
 * Unconfirmed APS rates never feed the KPIs — the same null-over-fabrication
 * discipline the tariff module itself applies to its dollar outputs.
 */
export function apsSeasonIsSummer(nowMs: number): boolean {
  // v1.187.10 — the tariff model's own season (seasonAt): the APS billing-cycle seasons by
  // usage month. This was a separate calendar May–October test, so October was "summer"
  // here while APS bills it at winter rates.
  return seasonAt(tariffModelFromEnv(), nowMs) === 'summer';
}
/**
 * v1.136.0 — the per-hour rate, from the FULL tariff table.
 *
 * THE DEFECT THIS REPLACES: `resolveTariffCents` returns `{onPeak, offPeak}` — a
 * two-tier model — and both the KPI tally and the dispatch planner priced every
 * hour with `onPeakAt(t) ? onPeak : offPeak`. APS R-EV has FOUR priced periods,
 * so **every overnight kWh was billed at the off-peak rate**: 16.91 c instead of
 * 12.59 c on this plant. Against the 1,109 overnight kWh on the September bill
 * that is $47.91/month of pure over-statement in `Grid Cost Today` and every
 * figure downstream of it. The winter 10:00-15:00 super-off-peak tier (8.2 c) had
 * no representation at all.
 *
 * `rateAt` also resolves each hour in the model's zone (America/Phoenix when this was written;
 * the site zone, siteTime.ts, since v1.191.0), where `onPeakAt` read `new Date(ts).getHours()` —
 * the HOST clock: the same answer on this Pi, wrong on any host in another zone. Since v1.191.0
 * `onPeakAt` reads the site hour and weekday too (siteHour / siteDow).
 *
 * FALLBACK IS DELIBERATE AND EXPLICIT. `rateAt(...).centsPerKwh` is `number | null`
 * (null when rates are unconfirmed), and `null / 100 === 0` in JS — so a bare
 * conversion would silently price an unconfirmed install's every kWh at $0. This
 * falls back to the legacy two-tier ladder instead, which is wrong in the same way
 * it always was but is at least non-zero and matches the documented basis.
 */
export function hourlyRateCents(
  tsMs: number,
  fallback: { onPeak: number; offPeak: number },
): number {
  const slice = rateAt(tariffModelFromEnv(), tsMs);
  if (slice.centsPerKwh != null) return slice.centsPerKwh;
  return onPeakAt(tsMs) ? fallback.onPeak : fallback.offPeak;
}

/**
 * v1.136.0 — is this hour on-peak, from the SAME table that prices it?
 *
 * The dispatch planner gated discharge on `onPeakAt`, whose default window is
 * `15-20` — five hours. APS R-EV rewards **16:00-19:00**, three. So the planner
 * recommended discharging the pack across two hours that earn the off-peak rate,
 * spending cycle life for no arbitrage. Falls back to `onPeakAt` on an
 * unconfirmed tariff, exactly as the pricing does, so the two never disagree.
 */
export function isOnPeakHour(tsMs: number): boolean {
  const slice = rateAt(tariffModelFromEnv(), tsMs);
  return slice.ratesConfirmed ? slice.isOnPeak : onPeakAt(tsMs);
}

/**
 * v1.191.0 (R6) — step 2 reads the pair from the model of the plan in effect (`twoTierPairOf`: the
 * season by `seasonAt`, the in-season on-peak period's cents and the off-peak cents) instead of a second
 * reader of TARIFF_APS_*; the basis names the plan and season (`aps_r_ev-summer` on the APS preset, as
 * before). The cost-figure path keeps its above-zero rule (`positiveCents`, OWNER DECISION 8): unifying
 * it on "any finite value" would change golden G3's analytics reader for 0 and negative cents, so it is
 * declared, not done; identical on any install whose rates are positive.
 */
export function resolveTariffCents(nowMs: number): { onPeak: number; offPeak: number; basis: string } {
  const legacy = legacyTariffFromEnv();
  const onOverride = legacy.kpi.onPeak;
  const offOverride = legacy.kpi.offPeak;
  if (onOverride != null && offOverride != null) {
    return { onPeak: onOverride, offPeak: offOverride, basis: 'explicit-override' };
  }
  const model = tariffModelFromEnv();
  if (model.ratesConfirmed) {
    const pair = twoTierPairOf(model, nowMs);
    const on = positiveCents(pair.onPeak);
    const off = positiveCents(pair.offPeak);
    if (on != null && off != null) {
      return { onPeak: on, offPeak: off, basis: `${model.planId}-${pair.season}` };
    }
  }
  return {
    onPeak: onOverride ?? TARIFF_FLAT_CENTS,
    offPeak: offOverride ?? TARIFF_FLAT_CENTS,
    basis: 'flat-default',
  };
}

/**
 * v1.191.0 (review 3) — the two-tier pair the MPC tariff vector (index.ts) falls back to while no
 * confirmed rate prices an hour (hourlyRateCents). With TARIFF_PLAN set it is the cost figures' own
 * pair (resolveTariffCents: TARIFF_ON_PEAK_CENTS / TARIFF_OFF_PEAK_CENTS when both are above zero, the
 * flat rate otherwise), so the dispatch planner and the cost figures price an unconfirmed hour alike.
 * The MPC read its environment-only …_CENTS_PER_KWH pair on every plan: an unconfirmed two_tier plan's
 * cost figures used its own two rates while the MPC priced every hour, and valued every shifted kWh,
 * at the 17 ¢ flat default, a rate the plan does not have. While TARIFF_PLAN is unset the pair stays
 * the MPC's own (golden G2's twoTierAnalyticsNames / twoTierMpcNames: each path ignores the other's
 * names), so the reference install is unchanged.
 */
export function mpcFallbackPair(nowMs: number): { onPeak: number; offPeak: number } {
  if (!resolveTariffFromEnv().planSet) {
    const { onPeak, offPeak } = legacyTariffFromEnv().mpc;
    return { onPeak, offPeak };
  }
  const { onPeak, offPeak } = resolveTariffCents(nowMs);
  return { onPeak, offPeak };
}
// v1.191.0 (F2) — the legacy window: TARIFF_ON_PEAK_HOURS / _DAYS ('15-20' / '1-5' when absent), or a
// non-APS plan's own on-peak period (tariff.ts legacyOnPeakWindow). Module-level, as before.
const LEGACY_ON_PEAK_WINDOW = legacyOnPeakWindow(tariffModelFromEnv());
const TARIFF_ON_PEAK_HOURS_ENV = LEGACY_ON_PEAK_WINDOW.hours;
const TARIFF_ON_PEAK_DAYS_ENV = LEGACY_ON_PEAK_WINDOW.days;

/** v1.187.0 — the rates and window /api/tariff reports: the ones that PRICE the kWh. */
export interface TariffPricingView {
  onPeakCents: number;
  offPeakCents: number;
  /** The overnight (23:00-05:00 Mon-Fri) rate; null = no such period in the table
   *  (its hours then price at the off-peak fallback). */
  overnightCents: number | null;
  /** The winter super-off-peak rate while that period is in season; null otherwise. */
  superOffPeakCents: number | null;
  onPeakHours: string;
  onPeakDays: string;
  /** 'rate-table' — a confirmed period table prices each hour (hourlyRateCents);
   *  'two-tier' — the legacy on/off pair over TARIFF_ON_PEAK_HOURS / _DAYS. */
  pricingBasis: 'rate-table' | 'two-tier';
}

/**
 * v1.187.0 — what the tariff report states, from the table that actually prices. PURE.
 *
 * The report printed the two-tier pair and the TARIFF_ON_PEAK_HOURS default ("15-20",
 * which the add-on offers no option to set) while every priced and gated path —
 * `hourlyRateCents`, `isOnPeakHour`, the HA rate-now sensor — used the confirmed R-EV
 * table: on-peak 16:00-19:00 Mon-Fri, and overnight kWh at 12.59¢, a rate the report did
 * not mention at all (live 2026-09-29: "15-20", offPeakCents 16.91, overnight absent).
 * This mirrors those two functions: a confirmed table reports its own period window and
 * its season's rates, each falling back to the two-tier figure exactly where
 * `hourlyRateCents` would (a period with no rate this season); an unconfirmed install
 * reports the two-tier pair and the legacy window it is priced with, unchanged.
 */
export function tariffPricingView(
  model: TariffModel,
  nowMs: number,
  fallback: { onPeak: number; offPeak: number },
  legacy: { hours: string; days: string },
): TariffPricingView {
  if (!model.ratesConfirmed) {
    return {
      onPeakCents: fallback.onPeak, offPeakCents: fallback.offPeak,
      overnightCents: null, superOffPeakCents: null,
      onPeakHours: legacy.hours, onPeakDays: legacy.days, pricingBasis: 'two-tier',
    };
  }
  const season = seasonAt(model, nowMs); // v1.187.10 — the one season source
  const inSeason = (id: string) => model.periods.find((p) => p.id === id && (!p.seasons || p.seasons.includes(season)));
  const onPeakPeriod = model.periods.find((p) => p.onPeak === true && (!p.seasons || p.seasons.includes(season)));
  const win = onPeakWindowStrings(model);
  return {
    onPeakCents: onPeakPeriod?.centsBySeason[season] ?? fallback.onPeak,
    offPeakCents: model.offPeak.centsBySeason[season] ?? fallback.offPeak,
    overnightCents: inSeason(APS_PERIOD.OVERNIGHT)?.centsBySeason[season] ?? null,
    superOffPeakCents: inSeason(APS_PERIOD.SUPER_OFF_PEAK)?.centsBySeason[season] ?? null,
    // isOnPeakHour answers from the table's on-peak period on a confirmed install.
    onPeakHours: win?.hours ?? legacy.hours,
    onPeakDays: win?.days ?? legacy.days,
    pricingBasis: 'rate-table',
  };
}

/** Exported for tests. */
export function parseRange(s: string): [number, number] | null {
  const m = s.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2])];
}
/** Exported for tests.
 *  v1.191.0 (review 3, plan F2) — the hour and the weekday are the site's (siteHour / siteDow), as the
 *  table's own window is (rateAt, in the model's zone, which is the site zone). They were the host's
 *  (getHours / getDay): with SITE_TIMEZONE set to another zone than the host's, the unconfirmed fallback
 *  priced a two_tier plan's 14-19 window three hours late (New York on a Phoenix host), against its own
 *  model's window. Identical wherever the site zone is the host's (the reference install). */
export function onPeakAt(ts: number): boolean {
  const h = siteHour(ts);
  const day = siteDow(ts);
  const dow = day === 0 ? 7 : day; // 1=Mon..7=Sun
  const hourRange = parseRange(TARIFF_ON_PEAK_HOURS_ENV);
  const dayRange = parseRange(TARIFF_ON_PEAK_DAYS_ENV);
  if (!hourRange || !dayRange) return false;
  const [hStart, hEnd] = hourRange;
  const [dStart, dEnd] = dayRange;
  const dayOk = dStart <= dEnd ? dow >= dStart && dow <= dEnd : dow >= dStart || dow <= dEnd;
  const hourOk = hStart <= hEnd ? h >= hStart && h < hEnd : h >= hStart || h < hEnd;
  return dayOk && hourOk;
}

export interface TariffReport {
  generatedAt: number;
  onPeakCents: number;
  offPeakCents: number;
  /** v1.52.0 — provenance of the cents above: 'aps_r_ev-summer' | 'aps_r_ev-winter'
   *  | 'explicit-override' | 'flat-default'. Makes a disagreement with the
   *  night-charge planner's own tariff snapshot visible instead of silent. */
  tariffBasis?: string;
  onPeakHours: string;
  onPeakDays: string;
  /** v1.187.0 — see TariffPricingView: the overnight / winter super-off-peak rates the
   *  table prices with, and which table prices ('rate-table' | 'two-tier'). */
  overnightCents?: number | null;
  superOffPeakCents?: number | null;
  pricingBasis?: 'rate-table' | 'two-tier';
  // Last 7 days
  windowDays: number;
  gridImportCostDollars: number;
  solarLoadValueDollars: number;     // what you'd have paid had solar+battery not served the load
  netSavingsDollars: number;
  // Today running
  todayGridImportCostDollars: number;
  todaySolarLoadValueDollars: number;
  /** v1.178.0 — computed with both DPUs and the panel projected (see computeTariffReport). */
  basisComplete?: boolean;
}

let tariffCache: { ts: number; value: TariffReport } | null = null;

export function computeTariffReport(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  windowDays = 7,
): TariffReport {
  if (tariffCache && Date.now() - tariffCache.ts < TARIFF_TTL_MS) return tariffCache.value;
  const now = Date.now();
  const since = now - windowDays * 86_400_000;
  const todayStart = startOfLocalDayMs();

  const dpus = allDpus(devices);
  const shp2 = findShp2(devices);

  // v0.9.29 — prefetch each metric ONCE for the full 7-day window at 60 s
  // bucketing; then call integrateWh hourly off the cached array. Was
  // ~960 SQL round-trips per cycle (168 hours × 5 metrics × ~1 each);
  // now (dpus + 1) = 5 round-trips. The hourly integrateWh calls each
  // self-filter to the hour window in O(n) over a single 10 k-row
  // bucketed array, which is well-cached in V8 and runs in microseconds.
  const HOUR = 3_600_000;
  // v0.9.76 — only count grid-import on SHP2-connected DPUs. A spare core
  // charging from a wall outlet shows up in ac_in but isn't house grid
  // usage. Without this filter the on-peak cost dollars include spare-Core
  // bench-charging — small today ($0.40 live) but the bug is real and
  // grows if the bench Cores see heavier wall charging.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  const dpuAcInSeries = new Map<string, Array<{ ts: number; value: number }>>();
  for (const d of homeDpus) {
    dpuAcInSeries.set(d.sn, recorder.query(d.sn, 'ac_in', since, now, 60));
  }
  const loadSeries = shp2 ? recorder.query(shp2.sn, 'panel_load', since, now, 60) : [];

  // v0.93.0 (audit #5) — whole-home grid term for the tariff cost, coverage-gated,
  // mirroring computeSelfConsumption's gridForKpiKwh / gridHomeTrusted pattern. On an
  // SHP2 home the DPU `ac_in` reads ~0 while real grid flows through the SHP2 main
  // (grid_home_w), so a cost built only from ac_in reported gridImportCost=$0 and
  // credited ALL panel_load as solar value. When grid_home_w is measured wherever
  // panel_load is (coverage ≥ GRID_HOME_MIN_COVERAGE) we take the whole-home superset
  // max(grid_home_w, ac_in) per hour; otherwise (DPU-only install, or the post-instrument
  // ramp before grid_home_w spans the window) we keep ac_in exactly as before.
  const gridHomeSeries = shp2 ? recorder.query(shp2.sn, 'grid_home_w', since, now, 60) : [];
  let gridHomeTrusted = false;
  if (shp2) {
    const cov = recorder.queryMulti(
      shp2.sn, ['panel_load', 'grid_home_w'], since - DAILY_ENERGY_LOOKBACK_MS, now, 300,
    );
    const loadCovMs = integrateWh(cov.get('panel_load') ?? [], since, now).coverageMs;
    const gridCovMs = integrateWh(cov.get('grid_home_w') ?? [], since, now).coverageMs;
    const gridHomeCoverageFrac = loadCovMs > 0 ? Math.min(1, gridCovMs / loadCovMs) : 0;
    gridHomeTrusted = gridHomeCoverageFrac >= GRID_HOME_MIN_COVERAGE;
  }

  // v1.52.0 — resolve the cost basis once per report from the CONFIRMED tariff
  // (APS R-EV when set), not the stale flat-rate assumption.
  const tariffCents = resolveTariffCents(now);
  // v1.191.3 — one integrator per series: each hour below is handed only that hour's samples and the
  // one before it (windowIntegrator), not the whole week's, with an identical result. The hourly
  // integrateWh calls had filtered every 7-day series twice per hour, 168 hours a tally, and the
  // report is rebuilt on every read while no Core is projected (PERFORMANCE.md §4e).
  const acInByHour = homeDpus.map((d) => windowIntegrator(dpuAcInSeries.get(d.sn) ?? []));
  const loadByHour = windowIntegrator(loadSeries);
  const gridHomeByHour = windowIntegrator(gridHomeSeries);
  const tally = (sinceMs: number) => {
    let gridCost = 0;
    let loadValue = 0;
    for (let t = sinceMs; t < now; t += HOUR) {
      const tEnd = Math.min(t + HOUR, now);
      const rate = hourlyRateCents(t, tariffCents) / 100;
      let gridWh = 0;
      let loadWh = 0;
      for (const acInHour of acInByHour) {
        gridWh += acInHour(t, tEnd).wh;
      }
      if (shp2) {
        loadWh += loadByHour(t, tEnd).wh;
      }
      // v0.93.0 (audit #5) — take the whole-home grid superset when trusted (see the
      // gridHomeTrusted derivation above). max() keeps the DPU-charging ac_in if it ever
      // exceeds the SHP2 main for the hour; on a DPU-only install or the untrusted ramp
      // this branch never runs, so ac_in is used unchanged.
      if (shp2 && gridHomeTrusted) {
        gridWh = Math.max(gridWh, gridHomeByHour(t, tEnd).wh);
      }
      gridCost += (gridWh / 1000) * rate;
      // v0.10.4 — value only the solar+battery-served load (subtract grid),
      // not the entire panel_load. Prior code credited grid-served kWh as
      // "solar value", inflating net savings ~$13 over the window.
      loadValue += (Math.max(0, loadWh - gridWh) / 1000) * rate;
    }
    return { gridCost, loadValue };
  };

  const windowTally = tally(since);
  const todayTally = tally(todayStart);
  // v1.187.0 — report the window and rates that PRICE the tally above, not the legacy
  // two-tier strings (tariffPricingView). `tariffBasis` keeps naming the two-tier tier.
  const pricing = tariffPricingView(
    tariffModelFromEnv(), now, tariffCents,
    { hours: TARIFF_ON_PEAK_HOURS_ENV, days: TARIFF_ON_PEAK_DAYS_ENV },
  );
  const value: TariffReport = {
    generatedAt: now,
    onPeakCents: pricing.onPeakCents,
    offPeakCents: pricing.offPeakCents,
    tariffBasis: tariffCents.basis,
    onPeakHours: pricing.onPeakHours,
    onPeakDays: pricing.onPeakDays,
    overnightCents: pricing.overnightCents,
    superOffPeakCents: pricing.superOffPeakCents,
    pricingBasis: pricing.pricingBasis,
    windowDays,
    gridImportCostDollars: round2(windowTally.gridCost),
    solarLoadValueDollars: round2(windowTally.loadValue),
    netSavingsDollars: round2(windowTally.loadValue - windowTally.gridCost),
    todayGridImportCostDollars: round2(todayTally.gridCost),
    todaySolarLoadValueDollars: round2(todayTally.loadValue),
  };
  // v0.15.11 — don't poison-cache zeros on a transient empty snapshot (Core in
  // EcoFlow cloud-offline state → no DPUs/SHP2 → every $ integral is 0). Match the
  // sibling engines: only cache a device-present result.
  // v0.15.13 — `&&`, not `||`: tariff needs PV (DPUs) and load (SHP2); a
  // boot-partial snapshot with only one of them computes a misleading figure
  // (observed: net_savings −$4.36 from grid-import cost with no solar value).
  // v1.178.0 — publish the same gate on the value: a boot-partial tariff is a model-less 0.
  // A DPU-only install (no panel listed at all, by projection or product name) prices ac_in
  // and is complete without one; a panel listed but not yet projected is the boot race.
  value.basisComplete = dpus.length > 0 && (shp2 != null || shp2Panels(devices).sns.length === 0);
  if (dpus.length > 0 && shp2 != null && cacheWritable()) tariffCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * v0.8.0 — Probabilistic forecasts (P10/P50/P90).
 *
 * Today's day-ahead forecast returns a single deterministic line.
 * v0.8.0 derives a percentile distribution per hour from two
 * uncertainty sources:
 *   1) **Cloud variance** — historical cloud-cover stdev for the
 *      same hour-of-day. High-cloud-variance hours get wider bands.
 *   2) **Model residual** — forecast-skill MAE expressed as a
 *      relative fraction. Applied as a constant ±N% band per hour.
 *
 * Combined into a Gaussian-equivalent P10/P50/P90 band per hour, then
 * propagated into the projected-SoC trajectory by simulating low/mid/
 * high PV scenarios in parallel.
 * =================================================================== */

export interface ForecastBand {
  ts: number;
  p10W: number;       // 10th-percentile PV (worst case, cloudy)
  p50W: number;       // median (matches existing forecastPvW)
  p90W: number;       // 90th-percentile (best case, clear)
  p10SocPct: number | null;
  p50SocPct: number | null;
  p90SocPct: number | null;
}

export interface ProbabilisticForecast {
  generatedAt: number;
  hours: ForecastBand[];
  /** R5 (v1.189.0) — when the weather the band's forecast was built on was fetched
   *  (DayForecast.weatherFetchedAtMs); null with none. The morning refresh judges its forecast's
   *  age by it. Absent on a band built from a hand-built forecast. */
  weatherFetchedAtMs?: number | null;
  // Confidence summary.
  // v1.16.0 (engine-review F23) — pAboveReservePct is a min-over-path event
  // probability: the share of the coherent trajectory ensemble whose SoC never
  // dips below reserve at ANY hour of the window. It was previously the
  // fraction of hours with p10 ≥ reserve, which read 42% while the median
  // trajectory itself sat below reserve for 11 straight hours. null when the
  // forecast carries no SoC trajectory (previously published a misleading 0).
  pAboveReservePct: number | null;
  pFullCharge: number | null;          // probability SoC reaches ≥99% at some hour of the window (max-over-path)
  uncertaintyKwhStdev: number;         // typical ±band width over the window (kWh stdev)
  // v1.23.0 (engine-review F30) — diagnostics for the band calibration. cal < 1
  // means the raw band was shrunk toward the realized daily coverage; 1 means
  // no calibration (env override, or fewer than PV_BAND_CAL_MIN_DAYS scored
  // days). realizedDailyErrHalfFrac is the measured ~80%-coverage daily
  // half-width (null until enough scored days exist).
  bandSigmaCal?: number;
  /** v1.149.0 — which of the five states produced `bandSigmaCal`, because the
   *  published number alone cannot say. `1` is the value when the calibration is
   *  ACTIVE and saturated, when it is INERT for want of scored days, when the
   *  ratio lands exactly at 1, and (at index.ts's `?? 1` fallback) when there is
   *  no probabilistic forecast at all — four distinct states, one reading.
   *
   *  This was not hypothetical. The 2026-09-06 PERFORMANCE.md snapshot read 0.50
   *  and checked only the FLOOR ambiguity ("still above its 0.4 floor —
   *  data-driven, not floor-pinned"); five days later the same field read 1 with
   *  realized error at 0.657, which is the `saturated` state — the band is too
   *  NARROW and the calibrator, being `Math.min(1, …)`, has no authority to widen
   *  it. Nothing distinguished that from the v1.23.0 defect in which the
   *  calibration never engaged and sat pinned at exactly the same 1.
   *
   *  Same shape as `strikesMeasurable` / `underBuyMeasurable`: a companion field
   *  whose job is to say whether the number beside it carries information. */
  bandSigmaCalBasis?: PvBandCalBasis;
  realizedDailyErrHalfFrac?: number | null;
  // v1.31.0 — continuous-coverage diagnostics: scored calibration days, and the
  // share whose realized daily |error| fell inside the current band's daily
  // half-width. Nominal target ≥80% (the band is DELIBERATELY conservative —
  // the 0.4 shrink floor binds); a reading trending toward 80% is the signal
  // to revisit the floor, a reading below it is a regression.
  calScoredDays?: number;
  bandRealizedCoveragePct?: number | null;
  /** v1.216.6 — how many of the calScoredDays fell inside the band (the count bandRealizedCoveragePct rounds): the night-charge
   *  basis gate reads the exact share from it (bandCoverageFracOf), never the whole percent. Null where the percent is. */
  bandCoveredDays?: number | null;
  /** v1.187.0 — the Cores the band's day forecast fitted its solar model on
   *  (DayForecast.solarModelSns); null/absent = unknown. The night-charge ledger records
   *  it beside the band so the scorer can tell a band graded against another fleet's
   *  actual PV from a forecast miss. */
  solarModelSns?: string[] | null;
}
/* INVARIANT (verified by exhaustive consumer census, v1.30.0 audit): the
 * ProbabilisticForecast is display + recommend-only-MPC — it feeds NO alarm.
 * Its calibration (bandSigmaCal et al.) is tuned under that assumption.
 * Wiring ANY field above into mqttDiscovery, alerts.ts, runwayAlarm.ts, or the
 * broadcast path requires re-auditing the calibration first. */

/**
 * v1.216.6 — the share of the band's scored days that fell inside it, EXACT: bandCoveredDays / calScoredDays, the night-charge basis
 * gate's input (BASIS_MIN_BAND_COVERAGE). Until this release the gate read bandRealizedCoveragePct / 100, a whole percent, so 21 of
 * 27 days (77.8 %) read 0.78 and passed (the 2026-12-14 evening passed on 21 or 22 of 27; its share was not logged). A band that
 * carries no count (one built without it) reads its
 * percent as before; 0 when it carries neither, as the gate always read a missing figure. PURE.
 */
export function bandCoverageFracOf(
  p: Pick<ProbabilisticForecast, 'bandCoveredDays' | 'calScoredDays' | 'bandRealizedCoveragePct'> | null | undefined,
): number {
  const covered = p?.bandCoveredDays;
  const scored = p?.calScoredDays;
  if (covered != null && scored != null && scored > 0) return covered / scored;
  return (p?.bandRealizedCoveragePct ?? 0) / 100;
}

// v1.186.5 — `forecastTs`: the generatedAt of the DayForecast the band was built on.
let probabilisticCache: { ts: number; forecastTs: number; value: ProbabilisticForecast } | null = null;
// v1.204.0 — the band on the planning basis, by E (computeProbabilisticForecast with `planning`).
const planningProbabilisticCache = new Map<string, { ts: number; forecastTs: number; planningTs: number; value: ProbabilisticForecast }>();
const PROB_TTL_MS = 15 * 60 * 1000;

/** Normal-distribution shortcut: P10 ≈ μ−1.282σ, P90 ≈ μ+1.282σ. */
const Z10 = 1.282;

/* v1.23.0 (engine-review F30) — daily PV-band calibration. The per-hour sigma
 * is built from cloud-cover VARIANCE, a raw uncertainty proxy the point
 * forecast already absorbs, so the daily P10-P90 band over-covers badly (live:
 * 42% daily half-width vs a realized ~7% daily forecast error → ~96-100%
 * realized coverage against a nominal 80%). We measure the realized daily error
 * spread from the skill report and SHRINK the band to hit ~80% central
 * coverage. Gated on ≥ this many weather-covered scored days (so a short
 * clear-sky window can't collapse the band — monsoon variability must be in the
 * sample), shrink-only, and floored so even a benign window keeps a real band.
 * Recommend-only-MPC + display band; NOT an alarm input. */
const PV_BAND_CAL_MIN_DAYS = 14;
const PV_BAND_CAL_FLOOR = 0.4;   // never shrink below 40% of the raw band width

/** v1.149.0 — the five states behind `bandSigmaCal`. See the field's doc comment.
 *  `saturated` is the one that matters operationally: the calibration is working,
 *  it has found the band too narrow, and `Math.min(1, …)` means it cannot act on
 *  that finding. It is NOT a benign 1. */
export type PvBandCalBasis =
  | 'operator-override'  // PV_BAND_SIGMA_CAL set; the ratio was not consulted
  | 'shrunk'             // engaged, ratio in (floor, 1) — actively narrowing a wide band
  | 'floor-pinned'       // engaged, clamped UP to PV_BAND_CAL_FLOOR
  | 'saturated'          // engaged, ratio >= 1, clamped DOWN to 1: band too narrow, no authority to widen
  | 'uncalibrated';      // could not engage (no realized/produced half-width)
/** v1.30.0 — skill-report window (calendar days) fed to the band calibration.
 *  The ≥PV_BAND_CAL_MIN_DAYS gate counts SCORED days (weather-covered, non-null
 *  errorPct), but the skill window bounds CALENDAR days — at the live fleet's
 *  observed ~64% scoring coverage (storm/telemetry-gap days are excluded by
 *  design), a 14-day window tops out at ~9 scored days and the calibration can
 *  never engage. It shipped in v1.23.0 wired to the DEFAULT 7-day window
 *  (structurally < 14 at any coverage), so bandSigmaCal sat pinned at 1 in
 *  production. 30 calendar days needs only ~47% coverage to reach 14 scored
 *  days (precedent: /api/confidence already hindcasts days:30; the skill memo
 *  is keyed per windowDays so cached 7-day reports are unaffected). */
export const PV_BAND_CAL_WINDOW_DAYS = 30;

/** Operator override for the band calibration factor. Empty/NaN/out-of-range →
 *  null (auto). Clamped to [0.1, 2] so a config typo can't zero or balloon the
 *  band. Exported for tests. */
export function parsePvBandSigmaCal(raw: string | undefined): number | null {
  if (raw == null || raw.trim() === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.min(2, Math.max(0.1, n));
}

/** v1.31.0 — the calibrator's scored daily error sample, on a basis COHERENT
 *  with the band it calibrates (audit follow-ups to F30):
 *    • BIAS: the band wraps hours[].forecastPvW, which carries pvBiasFactor
 *      (v0.93.0) — but the skill hindcast scores the RAW model. Each day's
 *      prediction is therefore bias-adjusted here (predictedKwh × biasFactor)
 *      before the error is taken, so the calibrator measures errors of the
 *      series the band actually wraps, not of a forecast never published.
 *    • DENOMINATOR: errors are |actual − adjPred| / adjPred (%-of-PREDICTED),
 *      matching how the half-width is applied (band width is a fraction of
 *      P50), not the skill report's errorPct (%-of-actual) — which read
 *      anti-conservative under under-prediction bias.
 *  Day gating is unchanged: weather-covered, non-null errorPct (nulls mark
 *  coverage-gap days), plus adjPred > 0.5 kWh (a near-zero prediction can't
 *  be scored as a fraction of itself).
 *
 *  v1.156.0 CORRECTION — this note used to say the hindcast basis is REALIZED GHI and
 *  so omits the weather-forecast component of day-ahead error. It is not realized:
 *  recorder `ghi_wm2` keeps the FIRST value written for each hour, which is the
 *  ~3-4-day-lead forecast, and buildGhiByEpoch lets it beat the live cache. These
 *  errors therefore INCLUDE a multi-day weather-forecast component. It moves both the
 *  per-day errors and the band width (through skillFrac), so its net effect on the
 *  basis gate depends on the calibrator's regime rather than one direction.
 *
 *  v1.173.0 (GHI stage 2) — model/display consumers (solar-model training, soiling
 *  decomposition, /api/forecast-skill, /api/confidence, the forecast-bias repair card,
 *  the alarm-model backtest) now score on realized irradiance. ★ v1.173.1 — so does this
 *  calibrator (policy decision 2026-09-21: reports.ts passes ghiBasis = 'realized'; the
 *  function default stays 'first-write'). The text below records why it was a decision. Its errors keep a ~3-4-day-lead weather-forecast
 *  component, which is ALSO what realizedDailyErrHalfFrac feeds into the night-charge
 *  multi-day widening (nightChargeAdvisor.ts: widen = max(0, realizedDailyErrHalfFrac) ×
 *  √(days ahead)); a realized-only basis would remove that component and under-widen
 *  (~40% narrower on the 2026-09 window). Neither basis is lead-matched to a day-ahead
 *  band, and choosing one (the forecast-archive series, recorder SN 'forecast', or a
 *  day-ahead GHI capture) is a policy decision, not a refactor. Pure + exported for tests. */
export function pvBandScoredErrs(
  days: ForecastSkillReport['days'],
  biasFactor: number | null = 1,
): number[] {
  const bf = biasFactor != null && Number.isFinite(biasFactor) && biasFactor > 0 ? biasFactor : 1;
  return days
    .filter((d) => d.weatherCovered && d.errorPct != null && Number.isFinite(d.errorPct))
    .map((d) => {
      const adjPred = d.predictedKwh * bf;
      if (!(adjPred > 0.5)) return null;
      const e = Math.abs(d.actualKwh - adjPred) / adjPred;
      return Number.isFinite(e) ? e : null;
    })
    .filter((v): v is number => v != null)
    .sort((a, b) => a - b);
}

/** v1.23.0 (engine-review F30) — the daily P10-P90 half-width fraction that
 *  yields ~80% central coverage, from the realized daily error distribution.
 *  v1.31.0 — errors come from pvBandScoredErrs (bias-adjusted, %-of-predicted;
 *  see its doc), and the quantile rank is k = ceil(0.8·(n+1)) (1-indexed,
 *  clamped to n): for the band [−x(k), +x(k)] built from n sorted |errors|,
 *  E[coverage of a new day] = k/(n+1), so this k keeps E[coverage] ≥ 0.8 for
 *  EVERY n — the old nearest-rank ceil(0.8·n) held exactly 0.8 at n=14 but
 *  dipped to ~0.75-0.77 for most n in (14, 30] once the window widened.
 *  Returns null below PV_BAND_CAL_MIN_DAYS scored days. Pure + exported. */
export function pvBandRealizedHalfFrac(
  days: ForecastSkillReport['days'],
  biasFactor: number | null = 1,
): number | null {
  const errs = pvBandScoredErrs(days, biasFactor);
  if (errs.length < PV_BAND_CAL_MIN_DAYS) return null;
  const rank = Math.max(0, Math.min(errs.length - 1, Math.ceil(0.8 * (errs.length + 1)) - 1));
  return errs[rank];
}

/* v1.16.0 (engine-review F7) — coherent trajectory ensemble.
 *
 * The old SoC band was recomputed every hour as p50 ± THAT hour's PV
 * half-range, so uncertainty never accumulated across the horizon: overnight
 * the band collapsed to ±0.1 SoC pt while realized nightly minima across 30
 * recorded nights spanned 9-38%. Forecast errors are strongly correlated
 * across hours (a cloudier-than-forecast day is cloudy all day), so each
 * ensemble member draws ONE standard-normal z and holds it for the whole
 * window; the trajectory is then a monotone function of z, which makes the
 * z=∓1.282 paths exact 10th/90th-percentile trajectories and lets min/max
 * path events be counted directly over equal-weight quantile paths. */
const PROB_ENSEMBLE_Z: readonly number[] = [
  -1.9808, -1.4652, -1.1798, -0.9674, -0.7916, -0.6375, -0.4972, -0.3661,
  -0.241, -0.1196, 0, 0.1196, 0.241, 0.3661, 0.4972, 0.6375, 0.7916,
  0.9674, 1.1798, 1.4652, 1.9808,
]; // Φ⁻¹((i+0.5)/21) — 21 equal-probability quantiles

/* Load-side 1σ as a fraction of forecast load, folded (in quadrature, per
 * hour) into the trajectory ensemble. Without it the band cannot grow
 * overnight at all — PV sigma is multiplicative on forecast PV, which is 0
 * at night — yet the observed nightly-minimum spread is driven mostly by
 * load surprise (EV sessions, HVAC). NaN-safe: `x < NaN` is false, which
 * would silently zero the term (the v1.14.0 Math.max(0, NaN) class). */
export function parseProbLoadSigmaFrac(raw: string | undefined): number {
  // Number('') === 0 — an unset-but-present env var must fall back to the
  // default, not silently zero the load-uncertainty term (v1.14.0 envNum bug).
  if (raw == null || raw.trim() === '') return 0.15;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 && n <= 1 ? n : 0.15;
}
const PROB_LOAD_SIGMA_FRAC = parseProbLoadSigmaFrac(process.env.PROB_LOAD_SIGMA_FRAC);

export async function computeProbabilisticForecast(
  forecastIn: DayForecast | null,
  skill: ForecastSkillReport | null,
  /** v1.204.0 — the band on the PLANNING basis: the same math on the forecast seen through the planning
   *  layer (planningDayForecast), in its own cache slot keyed by E. Omitted: the published band, exactly
   *  as before. */
  planning?: PlanningForecast | null,
): Promise<ProbabilisticForecast> {
  if (planning != null) {
    const hit = planningProbabilisticCache.get(planning.asOfDay);
    if (hit && Date.now() - hit.ts < PROB_TTL_MS && hit.planningTs === planning.generatedAt
        && (forecastIn == null || hit.forecastTs === forecastIn.generatedAt)) return hit.value;
  } else
  // v1.186.5 — like the skill it is calibrated on, the band is reused only for the
  // forecast it was built on (a null forecast still reads a fresh entry, as before).
  if (probabilisticCache && Date.now() - probabilisticCache.ts < PROB_TTL_MS
      && (forecastIn == null || probabilisticCache.forecastTs === forecastIn.generatedAt)) return probabilisticCache.value;
  const forecast = forecastIn != null && planning != null ? planningDayForecast(forecastIn, planning) : forecastIn;
  const now = Date.now();
  const empty = (): ProbabilisticForecast => ({
    generatedAt: now, hours: [], pAboveReservePct: null, pFullCharge: null, uncertaintyKwhStdev: 0,
  });
  if (!forecast) return empty();

  const weather = await getWeather();
  // Compute per-hour-of-day cloud variance from any historical weather window
  // we have. Higher variance → wider band.
  const cloudVarByHour: number[] = new Array(24).fill(0.25); // 25% baseline fallback
  if (weather && weather.hours.length > 0) {
    const cloudsByHour: number[][] = Array.from({ length: 24 }, () => []);
    for (const wh of weather.hours) cloudsByHour[siteHour(wh.ts)].push(wh.cloudCoverPct);
    for (let h = 0; h < 24; h++) {
      const arr = cloudsByHour[h];
      if (arr.length < 3) continue;
      const m = arr.reduce((s, v) => s + v, 0) / arr.length;
      const v = arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length;
      cloudVarByHour[h] = Math.min(0.6, Math.sqrt(v) / 100); // cap at 60% stdev
    }
  }
  // v0.9.2 — per-hour ensemble disagreement (Open-Meteo vs NWS cloud cover)
  // is a direct uncertainty signal: when the two sources disagree by 20pp
  // on tomorrow's cloud cover, our forecast confidence band should widen
  // proportionally. Key by hour-epoch and apply per-hour.
  const disagreeByHourEpoch = new Map<number, number>();
  if (weather) {
    for (const wh of weather.hours) {
      if (wh.ensembleDisagreementPct != null) {
        disagreeByHourEpoch.set(Math.floor(wh.ts / 3_600_000), wh.ensembleDisagreementPct);
      }
    }
  }

  // Model residual fraction: how off the model historically is.
  // If MAE = 20% and we believe it's roughly Gaussian, that ≈ 1σ ≈ 20%.
  const skillFrac = skill?.meanAbsErrorPct != null ? skill.meanAbsErrorPct / 100 : 0.15;

  const reserveSoc = forecast.reserveSoc;
  const bands: ForecastBand[] = [];
  // v0.9.58 — back out the live backup-pool full capacity from the base
  // forecast's own projected SoC trajectory. The forecast was generated against
  // `shp2.projection.backupFullCapWh` via `socWh += (pv - load/η); socPct = socWh /
  // fullWh * 100` (v1.26.0 DC-bus balance — see RUNWAY_DISCHARGE_EFFICIENCY), so
  // for any two consecutive hours where deltaSoc is non-zero and SoC hasn't
  // clamped at 0/100:
  //     fullKwh = (pv - load/η) [kWh] / (deltaSocPct / 100)
  // The inversion MUST use the same pv - load/η the forward integrator used, or
  // the recovered capacity (hence the P10/P90 band width) is biased.
  // v1.187.19 — that drain is now runwayDrainW (load/η + the Cores' overhead, the
  // forecast's poolOverheadW) on the measured capacity; `netKwh` below is it.
  // Pick the hour with the largest |deltaSocPct| that isn't clamped — that
  // maximises numerical conditioning.
  // v1.187.18 — a production forecast carries that capacity itself (poolFullWh, the
  // SHP2's backupFullCapWh — v1.187.19: × the measured capacity scale — the trajectory
  // was integrated against), so it is read
  // directly; the inversion remains for forecasts without it (hand-built ones). The
  // last resort, reached when there is no pool value and no hour pair yields a usable
  // inversion (all null, clamped at 0/100, too small, or outside the 5–1000 kWh guard),
  // estimates HOME Cores × 5 packs × 6.144 kWh: it used to count every DPU in
  // deviceModels, bench Cores included (5 × 5 × 6.144 = 153.6 kWh against a 92.16 kWh
  // pool at 2026-10), which shrank the P10/P90 SoC offsets to ~0.6 of their size.
  // When projectedSocPct is null throughout, fullKwh is never read.
  // v1.191.0 — hwSpec (DECISION 11: the nameplate 6144 Wh). Z3 (the largest pack count observed per
  // Core) is deferred: no persisted store holds it, and this release adds no new persisted format.
  const PACK_KWH_NAMEPLATE = DPU_PACK_NAMEPLATE_WH / 1000;
  const PACKS_PER_DPU = DPU_MAX_PACKS;
  // v1.187.19 — the trajectory's own drain: runwayDrainW with the overhead the forecast was
  // integrated with (a hand-built forecast carries none: 0, the drain it was built with). The
  // inversion, the hour-0 seed and every band step below use exactly this.
  // v1.194.0 — and the trajectory's own charge leg: a surplus hour stepped through chargeLegStep at
  // RUNWAY_CHARGE_EFFICIENCY, as getDayForecast stepped it. `netKwh` (the inversion and the seed) is
  // the stepped net; the band steps take the RAW net, add the hour's spread, and step the sum, so
  // each path charges at η_c exactly when ITS net is a surplus.
  const bandOverheadW = Number.isFinite(forecast.poolOverheadW) ? (forecast.poolOverheadW as number) : 0;
  const rawNetKwh = (pvW: number, loadW: number): number => (pvW - runwayDrainW(loadW, bandOverheadW)) / 1000;
  const netKwh = (pvW: number, loadW: number): number => chargeLegStep(rawNetKwh(pvW, loadW), RUNWAY_CHARGE_EFFICIENCY);
  let fullKwh: number | null =
    forecast.poolFullWh != null && forecast.poolFullWh > 0 ? forecast.poolFullWh / 1000 : null;
  let bestAbsDSocPct = 0;
  if (fullKwh == null) {
    for (let i = 1; i < forecast.hours.length; i++) {
      const prev = forecast.hours[i - 1];
      const cur = forecast.hours[i];
      if (prev.projectedSocPct == null || cur.projectedSocPct == null) continue;
      const dSocPct = cur.projectedSocPct - prev.projectedSocPct;
      if (Math.abs(dSocPct) < 0.05) continue;                 // too small to invert reliably
      if (prev.projectedSocPct <= 0.5 || prev.projectedSocPct >= 99.5) continue; // clamped
      if (cur.projectedSocPct <= 0.5 || cur.projectedSocPct >= 99.5) continue;   // clamped
      const kwhDelta = netKwh(cur.forecastPvW, cur.forecastLoadW);
      if (Math.abs(kwhDelta) < 0.05) continue;
      const candidate = kwhDelta / (dSocPct / 100);           // kWh per 100 % SoC = full capacity
      if (candidate < 5 || candidate > 1000) continue;        // sanity guard
      if (Math.abs(dSocPct) > bestAbsDSocPct) {
        bestAbsDSocPct = Math.abs(dSocPct);
        fullKwh = candidate;
      }
    }
  }
  if (fullKwh == null) {
    const homeCores = Math.max(1, forecast.solarModelSns?.length ?? forecast.deviceModels.length);
    fullKwh = homeCores * PACKS_PER_DPU * PACK_KWH_NAMEPLATE;
  }
  // v1.16.0 (engine-review F7) — coherent SoC trajectory ensemble replacing
  // the per-hour band reset. Every ensemble member (plus the dedicated
  // z=∓1.282 band paths) integrates hour-over-hour from the same starting SoC
  // with per-path clamping at 0/100, so uncertainty compounds across the
  // horizon and saturation behaves physically (paths pinned together at
  // full/empty carry no spread). Published p50SocPct stays anchored to the
  // deterministic forecast's projectedSocPct — the richer simulation — and
  // the band/ensemble carry only their OFFSET from the raw median path, so
  // the two methods can't drift apart for non-PV reasons.
  const clampSoc = (v: number) => Math.min(100, Math.max(0, v));
  // hours[0].projectedSocPct is the deterministic sim's POST-hour-0 state
  // (socWh steps before each push), and the loop below applies hour 0's delta
  // to every path — so seed the ensemble one deterministic step BEHIND the
  // anchor. Seeding AT hours[0] runs every raw path an hour ahead: invisible
  // mid-range (the anchoring cancels it) but the raw median clamps at the
  // 0/100 rails one hour early, collapsing the anchored band onto p50 —
  // optimistic exactly near the empty rail.
  const rawStart = forecast.hours[0]?.projectedSocPct;
  let startSoc: number | null = null;
  if (rawStart != null && Number.isFinite(rawStart)) {
    const h0 = forecast.hours[0];
    // v1.26.0 — reconstruct hour-0's SoC delta with the same pv − load/η the
    // forward integrator used, so the one-step-behind seed lands where the
    // deterministic sim actually started (matters at the empty rail, where the
    // seed's clamp behaviour sets the near-zero band).
    const d0Kwh = netKwh(h0.forecastPvW, h0.forecastLoadW);
    startSoc = clampSoc(rawStart - (Number.isFinite(d0Kwh) ? (d0Kwh / fullKwh) * 100 : 0));
  }
  const paths = startSoc != null ? PROB_ENSEMBLE_Z.map(() => startSoc) : [];
  const pathMin = paths.map(() => Infinity); // min over ANCHORED path values
  const pathMax = paths.map(() => -Infinity);
  let lowSoc = startSoc;   // z = −1.282 → exact P10 trajectory (comonotone)
  let midSoc = startSoc;   // z = 0 raw median (anchoring reference)
  let highSoc = startSoc;  // z = +1.282 → exact P90 trajectory
  let anchorSoc = startSoc; // deterministic curve, carried across null hours
  // A non-finite PV/load hour (an upstream NaN leak — the class this codebase
  // has hit repeatedly) must not permanently poison the stateful integrators,
  // and it must not let the min-over-path summaries silently score only the
  // clean prefix while claiming full-window semantics — that fails OPTIMISTIC
  // on a safety-facing statistic. Skip the hour's step (state carries, band
  // recovers at the next clean hour) and null the summaries: "never dips at
  // ANY hour" is unknowable for a window we could not fully score.
  let windowUnscored = false;
  let stdevAccum = 0;
  // v0.9.59 — anchor the horizon to the first forecast hour so the band-widening
  // multiplier below grows monotonically across the window regardless of when
  // the forecast was generated relative to wall-clock `now`.
  const forecastStartTs = forecast.hours[0]?.ts ?? now;
  // v1.23.0 (engine-review F30) — precompute each hour's RAW (cal=1) sigmaFrac.
  // It depends only on hour-of-day cloud variance, ensemble disagreement, model
  // skill, and horizon — none of the SoC-trajectory loop state — so it can be
  // hoisted, measured, and calibrated before the trajectory integration below.
  //   • cloudStdev: historical hour-of-day cloud-cover stdev (raw uncertainty).
  //   • disagreementFrac (v0.9.2): Open-Meteo vs NWS cloud disagreement, N/100.
  //   • horizonFactor (v0.9.59): sqrt(1 + h/24) — chaos compounds with time
  //     (variance ~linear in time, stdev ~sqrt(time)); hour 24 ≈ 1.41×.
  const sigmaFracRaw: number[] = [];
  let calSumP50 = 0;
  let calSumHalf = 0;
  for (const h of forecast.hours) {
    const hod = siteHour(h.ts);
    const cloudStdev = cloudVarByHour[hod];
    const disagreementFrac = (disagreeByHourEpoch.get(Math.floor(h.ts / 3_600_000)) ?? 0) / 100;
    const baseSigmaFrac = Math.sqrt(
      cloudStdev * cloudStdev + skillFrac * skillFrac + disagreementFrac * disagreementFrac,
    );
    const horizonHours = Math.max(0, (h.ts - forecastStartTs) / 3_600_000);
    const sf = baseSigmaFrac * Math.sqrt(1 + horizonHours / 24);
    sigmaFracRaw.push(sf);
    // Accumulate the raw daily P10-P90 half-width (same ceiling clamp the loop
    // applies) so we can compare it to the realized coverage target.
    const p50c = h.forecastPvW;
    const p10c = Math.max(0, p50c * (1 - Z10 * sf));
    const pvCeilC = forecast.pvCeilingW ?? 0;
    const p90rawC = p50c * (1 + Z10 * sf);
    const p90c = pvCeilC > 0 ? Math.min(p90rawC, pvCeilC) : p90rawC;
    calSumP50 += p50c;
    calSumHalf += (p90c - p10c) / 2;
  }
  const producedHalfFrac = calSumP50 > 0 ? calSumHalf / calSumP50 : null;
  // v1.31.0 — score the calibrator's errors on the band's own basis: the
  // forecast's pvBiasFactor (the correction hours[].forecastPvW carries) and
  // %-of-predicted denominators. See pvBandScoredErrs.
  const calBias = forecast.pvBiasFactor ?? 1;
  const calErrs = skill ? pvBandScoredErrs(skill.days, calBias) : [];
  const realizedHalfFrac = skill ? pvBandRealizedHalfFrac(skill.days, calBias) : null;
  const envCal = parsePvBandSigmaCal(process.env.PV_BAND_SIGMA_CAL);
  let bandCal = 1;
  let bandCalBasis: PvBandCalBasis = 'uncalibrated';
  if (envCal != null) {
    bandCal = envCal;
    bandCalBasis = 'operator-override';
  } else if (realizedHalfFrac != null && producedHalfFrac != null && producedHalfFrac > 0) {
    // Shrink-only + floored: the raw band is the safe conservative default, and
    // the floor caps how far a benign window can tighten it.
    const ratio = realizedHalfFrac / producedHalfFrac;
    bandCal = Math.min(1, Math.max(PV_BAND_CAL_FLOOR, ratio));
    // Record which clamp bit, if either. `saturated` is the informative one:
    // realized error has met or exceeded the produced half-width, so the band
    // wants to be WIDER and this calibrator can only ever shrink.
    bandCalBasis = ratio >= 1 ? 'saturated' : ratio <= PV_BAND_CAL_FLOOR ? 'floor-pinned' : 'shrunk';
  }
  for (let hIdx = 0; hIdx < forecast.hours.length; hIdx++) {
    const h = forecast.hours[hIdx];
    const sigmaFrac = sigmaFracRaw[hIdx] * bandCal;
    const p50 = h.forecastPvW;
    const p10 = Math.max(0, p50 * (1 - Z10 * sigmaFrac));
    // v0.14.1 — clamp the best-case band to the array's clear-sky ceiling so P90
    // can't exceed what the panels can physically produce. P50 is already capped
    // upstream at observedMaxPvW×1.05 and P10 is floored at 0, but P90 was
    // unbounded — yielding a peak ~14 kW vs the array's observed ~10.85 kW.
    const pvCeil = forecast.pvCeilingW ?? 0;
    const p90raw = p50 * (1 + Z10 * sigmaFrac);
    const p90 = pvCeil > 0 ? Math.min(p90raw, pvCeil) : p90raw;
    // Per-hour 1σ of the NET energy delta, in kWh. PV side: the published
    // (clamped) P10-P90 half-range converted back to 1σ. Load side: a
    // fractional sigma on forecast load — without it the band cannot grow
    // overnight (PV sigma is multiplicative on PV, which is 0 at night),
    // yet load surprise dominates realized overnight spread. Quadrature
    // within the hour; a single z across hours (fully correlated) is the
    // conservative shape for weather-regime + habit errors.
    const sigmaPvKwh = (p90 - p10) / 2000 / Z10;
    const sigmaLoadKwh = (PROB_LOAD_SIGMA_FRAC * Math.max(0, h.forecastLoadW)) / 1000;
    const sigmaNetKwh = Math.sqrt(sigmaPvKwh * sigmaPvKwh + sigmaLoadKwh * sigmaLoadKwh);
    // v1.16.0 — accumulate the SAME per-hour sigma that drives the band, so
    // the published ±kWh figure can't read 0 beside a several-point overnight
    // band (the old PV-only accumulation did exactly that at night).
    if (Number.isFinite(sigmaNetKwh)) stdevAccum += sigmaNetKwh;
    // v1.26.0 — pv − load/η, uniform with the other integrators (v1.187.19: netKwh,
    // runwayDrainW with the forecast's own overhead). The published
    // band anchors on projectedSocPct + (path − midSoc), so in the UNCLAMPED
    // interior dP50Kwh cancels in the offset and is output-neutral; near the
    // 0/100 rails the per-path clampSoc is nonlinear so it does affect clamp
    // timing — but only in the SAFE direction (the /η delta syncs midSoc's
    // empty-rail arrival with the anchor's own η-integrator, collapsing spread
    // in step with the floor rather than showing phantom spread below it). Kept
    // aligned so no future reader mistakes it for the raw-vs-η bug fixed elsewhere.
    // v1.194.0 — the RAW net (rawNetKwh): the charge leg is applied per path, AFTER the spread, so
    // a path whose net is a surplus stores η_c of it and one whose net is a deficit drains in full.
    // The cancellation above now holds only where every path is on the same side: across a sunny
    // hour the spread itself is stored at η_c (a narrower band — the energy that might arrive is
    // stored lossily too), and where the paths straddle zero dP50Kwh no longer cancels exactly.
    const dP50Kwh = rawNetKwh(p50, h.forecastLoadW);
    let p10SocOut: number | null = null;
    let p50SocOut: number | null = null;
    let p90SocOut: number | null = null;
    if (startSoc != null && lowSoc != null && midSoc != null && highSoc != null) {
      if (Number.isFinite(dP50Kwh) && Number.isFinite(sigmaNetKwh)) {
        const stepPct = (z: number) => (chargeLegStep(dP50Kwh + z * sigmaNetKwh, RUNWAY_CHARGE_EFFICIENCY) / fullKwh) * 100;
        lowSoc = clampSoc(lowSoc + stepPct(-Z10));
        midSoc = clampSoc(midSoc + stepPct(0));
        highSoc = clampSoc(highSoc + stepPct(Z10));
        for (let i = 0; i < paths.length; i++) paths[i] = clampSoc(paths[i] + stepPct(PROB_ENSEMBLE_Z[i]));
      } else {
        windowUnscored = true;
      }
      // Anchor to the deterministic trajectory. Number.isFinite (not ??)
      // carries the last known value across BOTH null and NaN hours — a NaN
      // anchor would otherwise flow into every published field via `NaN ?? x
      // === NaN`.
      anchorSoc = Number.isFinite(h.projectedSocPct as number) ? (h.projectedSocPct as number) : anchorSoc;
      if (anchorSoc != null) {
        p50SocOut = anchorSoc;
        p10SocOut = clampSoc(anchorSoc + lowSoc - midSoc);
        p90SocOut = clampSoc(anchorSoc + highSoc - midSoc);
        for (let i = 0; i < paths.length; i++) {
          const anchored = clampSoc(anchorSoc + paths[i] - midSoc);
          if (anchored < pathMin[i]) pathMin[i] = anchored;
          if (anchored > pathMax[i]) pathMax[i] = anchored;
        }
      }
    }
    bands.push({
      ts: h.ts,
      p10W: Math.round(p10), p50W: Math.round(p50), p90W: Math.round(p90),
      p10SocPct: p10SocOut != null ? Math.round(p10SocOut * 10) / 10 : null,
      p50SocPct: p50SocOut != null ? Math.round(p50SocOut * 10) / 10 : null,
      p90SocPct: p90SocOut != null ? Math.round(p90SocOut * 10) / 10 : null,
    });
  }
  // v1.16.0 (engine-review F23) — min/max-over-path event probabilities over
  // the equal-weight quantile ensemble, replacing the fraction-of-hours count
  // (which read "42% above reserve" while its own median trajectory sat below
  // reserve for 11 straight hours). null — not a fake 0 or a fake count —
  // when the forecast carries no SoC trajectory.
  const scored = windowUnscored ? [] : pathMin.filter((m) => Number.isFinite(m));
  const pAboveReservePct = scored.length > 0
    ? Math.round((scored.filter((m) => m >= reserveSoc).length / scored.length) * 100)
    : null;
  const maxScored = windowUnscored ? [] : pathMax.filter((m) => Number.isFinite(m));
  const pFullCharge = maxScored.length > 0
    ? Math.round((maxScored.filter((m) => m >= 99).length / maxScored.length) * 100)
    : null;
  // Relative epsilon on the edge comparison: when bandCal is exactly
  // realized/produced, the q80 error sits ON the band edge and a bare `<=`
  // can flip on FP rounding — spuriously reading below the 80% regression
  // threshold this diagnostic documents.
  const bandCoveredDays = calErrs.length > 0 && producedHalfFrac != null
    ? calErrs.filter((e) => e <= producedHalfFrac * bandCal * (1 + 1e-9)).length
    : null;
  const value: ProbabilisticForecast = {
    generatedAt: now,
    hours: bands,
    pAboveReservePct,
    pFullCharge,
    uncertaintyKwhStdev: Math.round(stdevAccum * 100) / 100, // already kWh (Σ per-hour sigmaNetKwh)
    // v1.187.0 — which Cores this band describes (the forecast it was built on).
    solarModelSns: forecast.solarModelSns ?? null,
    // R5 — and the weather that forecast was built on.
    weatherFetchedAtMs: forecast.weatherFetchedAtMs ?? null,
    bandSigmaCal: Math.round(bandCal * 100) / 100,
    bandSigmaCalBasis: bandCalBasis,
    realizedDailyErrHalfFrac: realizedHalfFrac != null ? Math.round(realizedHalfFrac * 1000) / 1000 : null,
    // v1.31.0 — continuous-coverage diagnostics (audit follow-up): the count of
    // scored calibration days, and the share of them whose realized daily error
    // fell inside the CURRENT band's daily half-width. The band's honest label
    // is "≥80%, conservatively wide" (the 0.4 floor binds by design); this
    // makes that claim measurable release-over-release instead of asserted.
    calScoredDays: calErrs.length,
    bandRealizedCoveragePct: bandCoveredDays != null ? Math.round((bandCoveredDays / calErrs.length) * 100) : null,
    // v1.216.6 — and the count itself: 21 of 27 days is 77.8 %, which the rounded percent shows as 78 and the basis gate passed.
    bandCoveredDays,
  };
  // v1.186.5 — a band built on a structurally incomplete forecast is served but never
  // cached: its skill was empty (calScoredDays 0), and caching it for PROB_TTL_MS would
  // fail the night-charge basis gate for 15 minutes after the forecast became complete.
  if (planning != null) {
    if (!forecast.structurallyIncomplete && cacheWritable()) planningProbabilisticCache.set(planning.asOfDay, { ts: now, forecastTs: forecast.generatedAt, planningTs: planning.generatedAt, value });
  } else if (!forecast.structurallyIncomplete && cacheWritable()) probabilisticCache = { ts: now, forecastTs: forecast.generatedAt, value };
  return value;
}

/* ===================================================================
 * v0.8.0 — Counterfactual alert explanations & root-cause graph.
 *
 * Static causal DAG, hand-curated from the EcoFlow LFP architecture:
 *
 *    cell imbalance ─┐
 *    high cell temp ─┼─► fade rate ──► capacity loss ──► EOL
 *    high R         ─┘
 *
 *    high MPPT temp ──► MPPT efficiency drop ──► PV underperformance
 *    high cloud cover ──► PV shortfall ──► low forecast
 *    high load ──► load anomaly ──► low forecast
 *
 *    grid disconnect ──► off-grid → battery draw ──► reserve depletion
 *
 * The traversal walks an alert ID backwards through the DAG to surface
 * likely upstream causes the user might want to investigate.
 * =================================================================== */

interface CauseLink { from: string; to: string; description: string; }

const CAUSE_GRAPH: CauseLink[] = [
  { from: 'peer-temp-hot', to: 'fade-rate', description: 'persistent thermal stress accelerates capacity fade' },
  { from: 'peer-volt-diff', to: 'fade-rate', description: 'cell imbalance correlates with cell-level damage' },
  { from: 'forecast-imbalance', to: 'fade-rate', description: 'trending cell-spread predicts pack wear' },
  { from: 'soh-projection', to: 'eol', description: 'sustained SoH fade dates the end-of-life' },
  { from: 'forecast-low-solar', to: 'forecast-soc-dip', description: 'forecast shortfall pulls down the projected SoC trajectory' },
  { from: 'soiling-pv', to: 'forecast-low-solar', description: 'soiled panels reduce per-W/m² output, lowering the forecast' },
  { from: 'mppt-temp-hot', to: 'mppt-efficiency-drop', description: 'hot MPPTs lose conversion efficiency' },
  { from: 'mppt-efficiency-drop', to: 'forecast-low-solar', description: 'lower conversion efficiency reduces realised PV' },
  { from: 'baseline-pv', to: 'soiling-pv', description: 'a per-hour PV anomaly may be early-stage soiling' },
  { from: 'baseline-load', to: 'forecast-soc-dip', description: 'unusually high load reduces the projected SoC trajectory' },
  { from: 'storm-prep', to: 'forecast-soc-dip', description: 'forecast storms degrade tomorrow\'s solar generation' },
  { from: 'cloud-session-stale', to: 'offline', description: 'a stale EcoFlow cloud session can mask devices as offline' },
];

/** Walk the DAG one hop backwards from an alert ID, return upstream cause IDs and their descriptions. */
export function rootCausesFor(alertId: string): Array<{ id: string; description: string }> {
  // Match alert by ID prefix family (alert IDs include device-specific suffixes).
  const family = alertId.split('-').slice(0, 2).join('-');
  const reverse: Array<{ id: string; description: string }> = [];
  for (const link of CAUSE_GRAPH) {
    if (link.to === family || alertId.startsWith(link.to + '-') || link.to === alertId) {
      reverse.push({ id: link.from, description: link.description });
    }
  }
  return reverse;
}

/* ===================================================================
 * v0.8.0 — Multi-day forecast horizon.
 *
 * Open-Meteo's free tier supports up to forecast_days=16. We extend
 * the 24h horizon to 3 days with per-day rollups (PV kWh, load kWh,
 * min projected SoC + ts) so the UI can show "tomorrow ⨯ Tue ⨯ Wed".
 * =================================================================== */

export interface MultiDayHour {
  ts: number;
  pvW: number;
  loadW: number;
  socPct: number | null;
}

export interface DayRollup {
  date: string;
  pvKwh: number;
  loadKwh: number;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
  /** v1.34.0 — the per-hour {ts, pv, load, soc} trajectory the rollup sim walks
   *  internally. Exposed for the night-charge arbitrage advisor (shortfall
   *  trough + carry-to-next-window sizing). Day-0 covers only future hours. */
  hours: MultiDayHour[];
}

export interface MultiDayForecast {
  generatedAt: number;
  days: DayRollup[];
}

let multiDayCache: { ts: number; horizonDays: number; forecastTs: number; value: MultiDayForecast } | null = null;
// v1.204.0 — the rollup on the planning basis, by `${E}:${horizonDays}`.
const planningMultiDayCache = new Map<string, { ts: number; forecastTs: number; planningTs: number; value: MultiDayForecast }>();
const MULTI_DAY_TTL_MS = 30 * 60 * 1000;

export async function computeMultiDayForecast(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
  forecastIn: DayForecast | null,
  horizonDays = 3,
  /** v1.204.0 — the rollup on the PLANNING basis: the planning hours within the 24-h forecast, the
   *  planning solar model × its bias beyond (planningDayForecast), in its own cache slot keyed by E and
   *  the horizon. Omitted: the published rollup, exactly as before. */
  planning?: PlanningForecast | null,
): Promise<MultiDayForecast> {
  if (planning != null) {
    const hit = planningMultiDayCache.get(`${planning.asOfDay}:${horizonDays}`);
    if (hit && Date.now() - hit.ts < MULTI_DAY_TTL_MS && hit.planningTs === planning.generatedAt
        && (forecastIn == null || hit.forecastTs === forecastIn.generatedAt)) return hit.value;
  } else
  // v1.33.0 — cache MUST be keyed by horizonDays: a days=3 call (the UI default)
  // otherwise satisfied a subsequent days=4 request from the 30-min-TTL cache,
  // silently truncating the weekend (Fri->Mon) lookahead the night-charge planner needs.
  // v1.187.18 — and, like the band (computeProbabilisticForecast), only for the forecast it was
  // built on: a rollup from the boot forecast stood for 30 min after the forecast was rebuilt.
  if (
    multiDayCache &&
    multiDayCache.horizonDays === horizonDays &&
    Date.now() - multiDayCache.ts < MULTI_DAY_TTL_MS &&
    (forecastIn == null || multiDayCache.forecastTs === forecastIn.generatedAt)
  )
    return multiDayCache.value;
  const forecast = forecastIn != null && planning != null ? planningDayForecast(forecastIn, planning) : forecastIn;
  const now = Date.now();
  const empty = (): MultiDayForecast => ({ generatedAt: now, days: [] });
  if (!forecast) return empty();
  const weather = await getWeather();
  if (!weather) return empty();
  const wxByHour = new Map<number, WeatherHour>();
  for (const wh of weather.hours) wxByHour.set(Math.floor(wh.ts / 3_600_000), wh);

  const shp2 = findShp2(devices);
  // v1.187.19 — the same measured energy basis and drain as getDayForecast (display only; the
  // night-charge planner reads these days' pvW/loadW, which do not depend on it).
  const poolBasis = runwayEnergyBasis(devices, shp2, now);
  const fullWh = shp2?.projection.backupFullCapWh != null ? shp2.projection.backupFullCapWh * poolBasis.capacityScale : null;
  let socWh = shp2?.projection.backupRemainWh != null ? shp2.projection.backupRemainWh * poolBasis.capacityScale : null;

  // v1.4.4 (finding #50/#22) — index the day-ahead forecast's hours by
  // absolute hour-epoch. Each ForecastHour already carries getDayForecast's
  // FULL basis (weekday/weekend load split, predicted EV load, near-term
  // trim/anchor, and the v0.93.0/v1.3.1 PV bias-correction + re-clamp) for
  // that EXACT timestamp, so any multi-day hour the 24h forecast covers
  // reuses it verbatim below instead of a re-derived approximation.
  const forecastByHourEpoch = new Map<number, ForecastHour>();
  for (const fh of forecast.hours) forecastByHourEpoch.set(Math.floor(fh.ts / 3_600_000), fh);

  // v0.9.58 — hour-of-day fallback load lookup, kept as the fallback of last
  // resort below (see useSplitLoad) for hours beyond the 24h forecast window
  // when there isn't enough live weekday/weekend recorder history to trust
  // the day-of-week-aware split. Was previously the ONLY basis for every
  // out-of-window hour, which held day-0's weekday/weekend mix constant
  // across every day of the horizon regardless of that day's actual
  // day-of-week — see hourCurveByWeekday below for the real fix.
  const loadByHod = new Array(24).fill(0);
  const loadHodFilled = new Array(24).fill(false);
  for (const fh of forecast.hours) {
    const hod = siteHour(fh.ts);
    if (!loadHodFilled[hod]) {
      loadByHod[hod] = fh.forecastLoadW;
      loadHodFilled[hod] = true;
    }
  }
  const fallbackLoad = forecast.hours[0]?.forecastLoadW ?? 0;

  // v1.4.4 (finding #50/#22) — day-of-week-aware load curve, the SAME basis
  // getDayForecast uses (hourCurveByWeekday + the WEEKDAY_MIN_SAMPLES=24
  // trust gate), so hours beyond the 24h forecast window (days 2-3 of a
  // 3-day rollup) pick up an ACTUAL weekend curve on a Saturday instead of
  // repeating whatever weekday/weekend mix happened to land in the single
  // day-ahead forecast (loadByHod above).
  const since = now - TYPICAL_HISTORY_MS;
  const loadRes = shp2
    ? hourCurveByWeekday(recorder, shp2.sn, 'panel_load', since, now)
    : {
        weekday: new Array(24).fill(0),
        weekend: new Array(24).fill(0),
        combined: new Array(24).fill(0),
        spanMs: 0,
        weekdaySamples: 0,
        weekendSamples: 0,
      };
  const WEEKDAY_MIN_SAMPLES = 24;
  const useSplitLoad =
    loadRes.weekdaySamples >= WEEKDAY_MIN_SAMPLES && loadRes.weekendSamples >= WEEKDAY_MIN_SAMPLES;
  // v1.4.4 (finding #50/#22) — reuse getDayForecast's already-derived
  // alarm-facing PV bias-correction factor (see computePvBiasCorrection) for
  // the climatology-based PV projection below, instead of raw uncorrected PV.
  const pvBiasFactor = forecast.pvBiasFactor ?? 1;

  // v1.4.4 (finding #50/#22) — predicted EV-charging load, the same source
  // getDayForecast folds in (see evByHourEpoch there). The window predictor
  // only projects the next 24h, so this mostly applies to hours already
  // covered by forecastByHourEpoch above; any spillover into the start of
  // day 2 is still added here, matching getDayForecast's own horizon.
  const evPredictions = computeEvWindowPrediction(devices, recorder);
  const evByHourEpoch = evLoadByHour(evPredictions.upcomingNext24h);

  // v0.10.4 — radiation climatology for hours BEYOND the weather window.
  // Open-Meteo's hourly radiation typically reaches only ~48 h out, so day-3
  // hours had no `wx` entry → pv computed as 0 → a phantom PV-blackout that
  // drained projected SoC to a false 0% and fired bogus "battery dead in 3
  // days" panic. Build a per-hour-of-day mean radiation from the hours we DO
  // have and reuse it past the window so day-3 reflects a typical day.
  const radClimoSum = new Array(24).fill(0);
  const radClimoCount = new Array(24).fill(0);
  for (const wh of weather.hours) {
    if (wh.radiationWm2 > 0) {
      const hod = siteHour(wh.ts);
      radClimoSum[hod] += wh.radiationWm2;
      radClimoCount[hod]++;
    }
  }
  const climoRadiationWm2 = (hod: number) => (radClimoCount[hod] > 0 ? radClimoSum[hod] / radClimoCount[hod] : 0);

  const days: DayRollup[] = [];
  const todayStart = startOfLocalDayMs();
  for (let dayIdx = 0; dayIdx < horizonDays; dayIdx++) {
    const dayStart = siteShiftDaysMs(todayStart, dayIdx); // CA26
    const dayEnd = siteShiftDaysMs(dayStart, 1);
    let pvWh = 0;
    let loadWh = 0;
    let minSoc: number | null = null;
    let minSocTs: number | null = null;
    const hours: MultiDayHour[] = [];
    for (let t = dayStart; t < dayEnd; t += 3_600_000) {
      if (t < now && dayIdx === 0) continue; // skip past hours today
      const hourEpoch = Math.floor(t / 3_600_000);
      const hod = siteHour(t);
      const fh = forecastByHourEpoch.get(hourEpoch);
      let pv: number;
      let load: number;
      if (fh) {
        // v1.4.4 — hour is inside the 24h day-ahead forecast: reuse its exact
        // bias-corrected PV and weekday/EV/trim-aware load basis verbatim.
        pv = fh.forecastPvW;
        load = fh.forecastLoadW;
      } else {
        const wx = wxByHour.get(hourEpoch);
        const resp = forecast.solarModel.hourly[hod];
        // v0.10.4 — real weather where available, else the radiation climatology
        // (see above) so day-3 doesn't collapse to a phantom 0 kWh / 0% SoC.
        const radiationWm2 = wx ? wx.radiationWm2 : climoRadiationWm2(hod);
        pv = 0;
        if (resp.coeff != null && radiationWm2 > 0) {
          const ceilW = resp.observedMaxPvW * 1.05;
          // v1.4.4 (finding #50/#22) — same v0.93.0/v1.3.1 alarm-facing bias
          // correction getDayForecast applies: clamp to the physical ceiling,
          // apply the bias factor, then RE-CLAMP (an under-predicting bias > 1
          // could otherwise push the projection past the array's observed
          // ceiling — the unsafe, runway-lengthening direction).
          pv = Math.min(Math.min(resp.coeff * radiationWm2, ceilW) * pvBiasFactor, ceilW);
        }
        // v1.4.4 (finding #50/#22) — prefer the live day-of-week-aware curve;
        // fall back to the v0.9.58 flat per-HoD mix (loadByHod above) only when
        // there isn't enough weekday/weekend history to trust the split.
        const dow = siteDow(t);
        const isWeekend = dow === 0 || dow === 6;
        const baseLoad = useSplitLoad
          ? (isWeekend ? loadRes.weekend[hod] : loadRes.weekday[hod])
          : (loadHodFilled[hod] ? loadByHod[hod] : fallbackLoad);
        const evLoad = evByHourEpoch.get(hourEpoch) ?? 0;
        load = baseLoad + evLoad;
      }
      pvWh += pv;
      loadWh += load;
      let socPctThisHour: number | null = null;
      if (fullWh && fullWh > 0 && socWh != null) {
        // v1.26.0 — same DC-bus balance pv − load/η as computeRunway /
        // getDayForecast, so day-0 minProjectedSoc stays consistent with
        // getDayForecast (no cross-surface contradiction) and the multi-day SoC
        // path is equally honest. Report-only (not an alarm gate).
        // v1.194.0 — a surplus through the charge leg, as getDayForecast's.
        socWh = Math.max(0, Math.min(fullWh, socWh + chargeLegStep(pv - runwayDrainW(load, poolBasis.overheadW), RUNWAY_CHARGE_EFFICIENCY)));
        const socPct = (socWh / fullWh) * 100;
        socPctThisHour = socPct;
        if (minSoc == null || socPct < minSoc) {
          minSoc = socPct;
          minSocTs = t;
        }
      }
      // v1.34.0 — retain the per-hour point (rounded like the rollup fields).
      hours.push({
        ts: t,
        pvW: Math.round(pv),
        loadW: Math.round(load),
        socPct: socPctThisHour != null ? Math.round(socPctThisHour * 10) / 10 : null,
      });
    }
    days.push({
      date: siteYmd(dayStart),
      pvKwh: Math.round(pvWh / 100) / 10,
      loadKwh: Math.round(loadWh / 100) / 10,
      minProjectedSoc: minSoc != null ? Math.round(minSoc * 10) / 10 : null,
      minProjectedSocTs: minSocTs,
      hours,
    });
  }
  const value: MultiDayForecast = { generatedAt: now, days };
  // v1.187.18 — a rollup built on a structurally incomplete forecast is served but never cached.
  if (planning != null) {
    if (!forecast.structurallyIncomplete && cacheWritable()) planningMultiDayCache.set(`${planning.asOfDay}:${horizonDays}`, { ts: now, forecastTs: forecast.generatedAt, planningTs: planning.generatedAt, value });
  } else if (!forecast.structurallyIncomplete && cacheWritable()) multiDayCache = { ts: now, horizonDays, forecastTs: forecast.generatedAt, value };
  return value;
}

/* ===================================================================
 * v0.8.0 — Energy dispatch planner (compute-only).
 *
 * Greedy 24h hour-by-hour schedule given forecast PV + load + tariff
 * + current SoC + reserve floor. For each hour:
 *
 *   - If PV > load:  charge battery with the surplus (up to full).
 *   - If PV < load AND we're on-peak: discharge battery (down to reserve).
 *   - If PV < load AND we're off-peak AND SoC < target_pre_peak: import grid.
 *     (v1.187.10: only ahead of an on-peak hour in the horizon, at the cheapest
 *     rate before it — dispatchTopOffHours.)
 *   - Otherwise: discharge battery.
 *
 * Output is a recommended schedule — DO NOT auto-apply. Surfacing
 * only; user can mirror these decisions manually via the EcoFlow
 * mobile app or HA automations.
 * =================================================================== */

export interface DispatchHour {
  ts: number;
  pvW: number;
  loadW: number;
  socStartPct: number;
  socEndPct: number;
  onPeak: boolean;
  action: 'charge_from_pv' | 'discharge_to_load' | 'grid_import' | 'hold';
  flowW: number;          // magnitude of the chosen flow
  hourlyCostDollars: number;
}

export interface DispatchPlan {
  generatedAt: number;
  horizon: number;
  hours: DispatchHour[];
  estimatedSavingsDollars: number;   // vs a "all-grid" baseline
  targetPrePeakSocPct: number;       // SoC target before peak hours
}

let dispatchCache: { ts: number; forecastTs: number; value: DispatchPlan } | null = null;
const DISPATCH_TTL_MS = 30 * 60 * 1000;

/* v1.27.0 / CORRECTED v1.32.0 — round-trip storage efficiency for the ADVISORY
 * dispatch planner. Unlike the depletion sims (discharge-ONLY →
 * RUNWAY_DISCHARGE_EFFICIENCY), this planner both charges and discharges, so a
 * ROUND-TRIP loss applies, split symmetrically: η_leg = √RTE; charging stores
 * √RTE of the input, discharging delivers √RTE of the draw.
 *
 * v1.32.0 (cross-model review) — the v1.27.0 default of 0.945 was a
 * MISINTERPRETED MEASUREMENT: /api/round-trip-efficiency integrates
 * pack_in/pack_out at the BMS PACK TERMINALS, so its ~0.89–0.92 reading is the
 * battery-internal round trip and EXCLUDES both conversion legs; the 0.945 it
 * briefly read on 2026-07-14 numerically coincided with the separately-measured
 * pack-terminal→AC DISCHARGE-CONVERSION leg (6.22 kW → 5.88 kW), and the two
 * different quantities were conflated. The planner's flows span the FULL path
 * (PV-DC/grid-AC in → pack → AC out), whose round trip composes THREE planes:
 *   η_chg-conv (~0.97, MPPT/charger) × η_pack-RTE (~0.91, live 14-day
 *   /api/round-trip-efficiency) × η_dis-conv (0.945, the v1.26 measured leg)
 *   ≈ 0.83–0.86.
 * Default now 0.86 (upper-middle of the composed range; cross-checked against
 * dispatch/mpc.ts's independently-derived 0.90 and the live 7d pack-RTE 0.893 —
 * both of which already sit below the old 0.945). The symmetric √RTE split
 * (legs ≈ 0.927) is an approximation — the true legs are asymmetric (~0.90
 * discharge, ~0.925 charge on the pool basis) — but the residual ±3% per leg is
 * inside measurement noise for an advisory plan and keeps the tested mechanics
 * unchanged. INVARIANT (pinned by test): √DISPATCH_ROUND_TRIP_EFFICIENCY ≤
 * RUNWAY_DISCHARGE_EFFICIENCY — a round trip's per-leg efficiency can never
 * exceed the measured single discharge leg; the v1.27.0 constant violated this
 * (0.972 > 0.94), which is how the misinterpretation was caught. Advisory-only
 * until v1.194.0 (below). Env-overridable, clamped [0.80, 1.0].
 * v1.191.0 (DECISION 9) — named in limits.ts beside the MPC's 0.9 (values kept); re-exported here for
 * the existing importers.
 * v1.194.0 — no longer advisory only: its square root is also the alarm path's charge leg
 * (RUNWAY_CHARGE_EFFICIENCY — the runway, the day and multi-day SoC walks and the band store a PV
 * surplus at it), so setting it to 1 puts the runway's surplus credit back at unity. */
export { DISPATCH_ROUND_TRIP_EFFICIENCY };

/**
 * v1.187.10 — which hours of a dispatch horizon may top the pack off from the grid. PURE.
 *
 * The top-off branch ("off-peak charge from grid to top off before peak") fired in EVERY
 * off-peak deficit hour while the pool sat below the 80% pre-peak target, whether or not a
 * peak lay ahead and whatever the rate. On a weekend — no on-peak and no overnight tier on
 * APS R-EV — the 2026-10-03 plan imported for 12 h at the 16.91 c off-peak rate with the pack
 * at 76-79% ($6.55, "savings" $6.20), while Sunday's PV later filled it to 100% and the
 * night-charge engine bought nothing; on a weekday evening it imported 19:00-23:00 at 16.91 c
 * ahead of the 12.59 c overnight tier.
 *
 * An off-peak hour now qualifies only when an on-peak hour lies LATER in the horizon, and
 * only at the cheapest rate of the off-peak run that precedes that on-peak hour (from the
 * previous on-peak hour, or the horizon start). Any other deficit hour falls through to the
 * reserve-guarded discharge (or the forced import when the pack is at its reserve).
 */
export function dispatchTopOffHours(hours: ReadonlyArray<{ onPeak: boolean; rateCents: number }>): boolean[] {
  const out = hours.map(() => false);
  let runStart = 0;
  for (let i = 0; i < hours.length; i++) {
    if (!hours[i].onPeak) continue;
    // [runStart, i) is the off-peak run this on-peak hour closes.
    let cheapest = Infinity;
    for (let k = runStart; k < i; k++) cheapest = Math.min(cheapest, hours[k].rateCents);
    for (let k = runStart; k < i; k++) if (hours[k].rateCents <= cheapest + 1e-9) out[k] = true;
    runStart = i + 1;
  }
  return out; // an off-peak run with no on-peak after it inside the horizon never tops off
}

export function computeDispatchPlan(
  devices: Record<string, DeviceSnapshot>,
  forecast: DayForecast | null,
): DispatchPlan {
  // v1.187.18 — a main-thread cache the worker's basis reset cannot reach: reused only for the
  // forecast it was planned on (mirrors computeProbabilisticForecast).
  if (dispatchCache && Date.now() - dispatchCache.ts < DISPATCH_TTL_MS
      && (forecast == null || dispatchCache.forecastTs === forecast.generatedAt)) return dispatchCache.value;
  const now = Date.now();
  const empty = (): DispatchPlan => ({
    generatedAt: now, horizon: 0, hours: [], estimatedSavingsDollars: 0, targetPrePeakSocPct: 80,
  });
  if (!forecast) return empty();
  const shp2 = findShp2(devices);
  const fullKwh = shp2?.projection.backupFullCapWh != null ? shp2.projection.backupFullCapWh / 1000 : null;
  let socKwh = shp2?.projection.backupRemainWh != null ? shp2.projection.backupRemainWh / 1000 : null;
  const reservePct = ownerFloorOr(shp2?.projection.backupReserveSoc, 15);
  if (!fullKwh || socKwh == null) return empty();
  const reserveKwh = (fullKwh * reservePct) / 100;
  const targetPrePeakSocPct = 80;
  const targetPrePeakKwh = (fullKwh * targetPrePeakSocPct) / 100;
  // v1.27.0 — per-leg efficiency (√RTE): charging stores legEff of the input,
  // discharging draws load/legEff from the pack. See DISPATCH_ROUND_TRIP_EFFICIENCY.
  const legEff = Math.sqrt(DISPATCH_ROUND_TRIP_EFFICIENCY);

  const hours: DispatchHour[] = [];
  let allGridCost = 0;
  let plannedCost = 0;
  // v1.52.0 — same confirmed-tariff basis the cost report uses; the dispatch
  // planner must not price its plan off a different table than the KPIs.
  const dispatchCents = resolveTariffCents(Date.now());
  // v1.136.0 — the discharge trigger now comes from the SAME table that prices
  // the hour. It was `onPeakAt`, default window `15-20`, against an R-EV
  // on-peak of 16:00-19:00 — so the plan discharged across two hours that earn
  // the off-peak rate, spending cycle life for no arbitrage.
  const tou = forecast.hours.map((h) => ({ onPeak: isOnPeakHour(h.ts), rateCents: hourlyRateCents(h.ts, dispatchCents) }));
  // v1.187.10 — the grid top-off only ahead of an on-peak hour, at the cheapest rate before it.
  const topOff = dispatchTopOffHours(tou);
  for (const [i, h] of forecast.hours.entries()) {
    const pvKwh = h.forecastPvW / 1000;
    const loadKwh = h.forecastLoadW / 1000;
    const onPeak = tou[i].onPeak;
    const rate = tou[i].rateCents / 100;
    const socStartPct = (socKwh / fullKwh) * 100;

    let action: DispatchHour['action'] = 'hold';
    let flowKwh = 0;
    let hourlyCost = 0;

    if (pvKwh > loadKwh) {
      // Surplus PV → charge battery. v1.27.0: the pack GAINS only legEff of the PV
      // surplus (charge conversion loss); cap the STORED energy at the remaining
      // room, and report the PV actually diverted to charging as the flow.
      const surplus = pvKwh - loadKwh;
      const room = fullKwh - socKwh;
      const stored = Math.min(surplus * legEff, room);
      socKwh += stored;
      flowKwh = stored / legEff;              // PV diverted to charging (≤ surplus)
      action = 'charge_from_pv';
    } else {
      // Deficit. v1.27.0: delivering `deficit` from the battery DRAWS deficit/legEff
      // from the pack (discharge conversion loss); the reserve guards test that drawn
      // amount so a discharge can never dip the pack below reserve.
      const deficit = loadKwh - pvKwh;
      const drawn = deficit / legEff;
      if (onPeak && socKwh - drawn >= reserveKwh) {
        // Discharge battery during peak hours (saves the most $)
        socKwh -= drawn;
        flowKwh = deficit;                     // delivered to load
        action = 'discharge_to_load';
      } else if (topOff[i] && socKwh < targetPrePeakKwh) {
        // Off-peak charge from grid to top off before peak (v1.187.10: a peak lies ahead
        // in the horizon and this is the cheapest rate before it — dispatchTopOffHours). `need` is grid energy
        // DRAWN (billed at `rate`); only (need − deficit) reaches the charger and
        // only legEff of THAT is stored — so the pack fills slower than a lossless
        // model, naturally pulling more off-peak import over the window (conservative).
        const need = Math.min(deficit + (targetPrePeakKwh - socKwh) * 0.1, deficit + 1);
        hourlyCost = need * rate;
        action = 'grid_import';
        flowKwh = need;
        socKwh = Math.min(fullKwh, socKwh + (need - deficit) * legEff);
      } else if (socKwh - drawn >= reserveKwh) {
        socKwh -= drawn;
        flowKwh = deficit;                     // delivered to load
        action = 'discharge_to_load';
      } else {
        // Forced grid import (battery can't cover the deficit above reserve)
        hourlyCost = deficit * rate;
        action = 'grid_import';
        flowKwh = deficit;
      }
    }
    allGridCost += loadKwh * rate;
    plannedCost += hourlyCost;
    hours.push({
      ts: h.ts,
      pvW: h.forecastPvW,
      loadW: h.forecastLoadW,
      socStartPct: Math.round(socStartPct * 10) / 10,
      socEndPct: Math.round((socKwh / fullKwh) * 1000) / 10,
      onPeak,
      action,
      flowW: Math.round(flowKwh * 1000),
      hourlyCostDollars: round2(hourlyCost),
    });
  }
  const value: DispatchPlan = {
    generatedAt: now,
    horizon: hours.length,
    hours,
    estimatedSavingsDollars: round2(allGridCost - plannedCost),
    targetPrePeakSocPct,
  };
  // v1.187.18 — a plan on a structurally incomplete forecast is served but never cached.
  if (!forecast.structurallyIncomplete) dispatchCache = { ts: now, forecastTs: forecast.generatedAt, value };
  return value;
}

/* ===================================================================
 * v0.9.0 — Bayesian recursive GHI→PV update (per hour-of-day).
 *
 * The OLS approach in buildSolarResponse fits a coefficient β per
 * hour over a rolling window of (GHI, PV) pairs. That works, but
 * the uncertainty it reports (Pearson r² and sample count) isn't a
 * proper credible interval, and a new bad sample distorts the
 * coefficient more than it should at high sample counts.
 *
 * This replaces that with a recursive Bayesian update: prior on β
 * is Gaussian N(μ, τ²); each new observation (GHI=g, PV=p) with
 * observation noise σ² yields the conjugate posterior
 *
 *   1/τ_new² = 1/τ² + g²/σ²
 *   μ_new    = τ_new² · (μ/τ² + g·p/σ²)
 *
 * — closed form, no matrix algebra needed. The 95% credible interval
 * for β is μ ± 1.96·τ. Samples just naturally accumulate; no rolling
 * window needed. Weak prior (large τ²) means the first observation
 * dominates; later observations refine.
 *
 * Computed lazily from the recorder's full history per call (we
 * don't persist the posterior — recomputing from raw samples lets
 * us survive recorder DB resets cleanly).
 * =================================================================== */

export interface BayesianHourPosterior {
  hour: number;
  posteriorMean: number;       // μ — point estimate (W per W/m²)
  posteriorStdev: number;      // τ — uncertainty on β
  ci95Low: number;             // μ − 1.96τ
  ci95High: number;            // μ + 1.96τ
  samples: number;
}

export interface BayesianSolarModel {
  generatedAt: number;
  hourly: BayesianHourPosterior[];
  // Aggregate fit-quality summary
  totalSamples: number;
  medianStdev: number;
  // Comparison with the legacy OLS model so consumers can spot disagreement
  agreementWithOls: number;    // 0-1 fraction of hours within 1σ of OLS coeff
}

const BAYES_TTL_MS = 30 * 60 * 1000;
const BAYES_HISTORY_MS = 60 * 24 * 60 * 60 * 1000;
const BAYES_PRIOR_MU = 0;        // start from "no clue"
const BAYES_PRIOR_TAU2 = 1000;   // huge prior variance → first obs dominates
// v0.9.59 — observation noise re-derived from the actual fleet PV signal scale.
// The v0.9.0 placeholder (σ² = 50 → σ ≈ 7 W stdev) was off by ~2.5 orders of
// magnitude relative to the real signal (0..16,800 W nameplate). At σ ≈ 7 W
// each new observation effectively pins the posterior to itself: the
// information weight g²/σ² for a daylight GHI of 500 W/m² becomes 500²/50 = 5 000,
// which swamps any prior precision in a single update and collapses the
// posterior onto the latest sample. That defeats the whole point of the
// recursive Bayesian filter.
//
// Physical re-tune: pick σ as a fixed FRACTION of nameplate, on the theory
// that a "typical" daylight-hour PV residual (modeled minus measured) is a
// few percent to ~10% of peak — clouds, soiling, thermal derate, MPPT
// imperfections. 10% of the operator's 16.8 kW array → σ ≈ 1 680 W → σ² ≈ 2.82e6.
// Same g=500 W/m² update now contributes precision 500²/2.82e6 ≈ 0.089, so
// the prior (1/1000 = 0.001) is overwritten over dozens of observations
// rather than a single one. That's how the filter is meant to behave.
// v1.191.0 — 10 % of the install's nameplate (site.ts pvSite(): the reference 16.8 kWp while no PV_*
// option is set, so the value is unchanged there).
export const BAYES_OBS_SIGMA2 = (0.10 * pvSite().pNamplate) ** 2;
// ≈ 2.82e6 for the reference ~16.8 kWp; σ ≈ 1 680 W (10% of peak PV output).

let bayesCache: { ts: number; value: BayesianSolarModel } | null = null;

/** Recursive Bayesian update of N(μ, τ²) by an observation (g, p) with noise σ². */
export function bayesUpdate(mu: number, tau2: number, g: number, p: number, sigma2: number): { mu: number; tau2: number } {
  const newPrec = 1 / tau2 + (g * g) / sigma2;
  const newTau2 = 1 / newPrec;
  const newMu = newTau2 * (mu / tau2 + (g * p) / sigma2);
  return { mu: newMu, tau2: newTau2 };
}

export async function computeBayesianSolarModel(
  devices: Record<string, DeviceSnapshot>,
  recorder: Recorder,
): Promise<BayesianSolarModel> {
  if (bayesCache && Date.now() - bayesCache.ts < BAYES_TTL_MS) return bayesCache.value;
  const now = Date.now();
  const since = now - BAYES_HISTORY_MS;
  const empty = (): BayesianSolarModel => ({
    generatedAt: now, hourly: [], totalSamples: 0, medianStdev: 0, agreementWithOls: 0,
  });
  const dpus = allDpus(devices);
  if (dpus.length === 0) return empty();

  const weather = await getWeather();
  if (!weather) return empty();
  const wxByHourEpoch = new Map<number, WeatherHour>();
  // v1.186.2 — keyed by the recorder hour each value COVERS (label − 1 h: Open-Meteo averages the
  // preceding hour). The posterior μ feeds curtailment's expected PV, so the fit and the
  // curtailment walk must pair hours the same way; the OLS comparison below reads this map too.
  for (const wh of weather.hours) wxByHourEpoch.set(Math.floor(wh.ts / 3_600_000) - RADIATION_LABEL_LAG_HOURS, wh);

  // Fleet PV per hour-epoch. v0.9.76 — Bayesian posterior is the
  // home's GHI→PV response; including a spare's bench-charge PV would
  // bias the prior shift away from what the connected arrays produce.
  const connected = shp2ConnectedDpuSns(devices);
  const homeDpus = homeConnectedDpus(dpus, connected);
  const fleetPvByEpoch = new Map<number, number>();
  for (const d of homeDpus) {
    const pvE = pvHourlyByEpoch(recorder, d.sn, 'pv_total', since, now);
    for (const [he, pv] of pvE) fleetPvByEpoch.set(he, (fleetPvByEpoch.get(he) ?? 0) + pv);
  }

  // Per hour-of-day: start from the prior, fold in observations in time order.
  const byHour: Array<{ mu: number; tau2: number; samples: number }> =
    Array.from({ length: 24 }, () => ({ mu: BAYES_PRIOR_MU, tau2: BAYES_PRIOR_TAU2, samples: 0 }));

  // R4 — §4 item 9: not the hours a mid-day charge of ours held the pool (middayChargeHoursFromLedger).
  const chargeHours = middayChargeHoursFromLedger(recorder);
  const entries = [...fleetPvByEpoch.entries()].sort((a, b) => a[0] - b[0]);
  for (const [he, pv] of entries) {
    if (chargeHours.has(he)) continue;
    const wx = wxByHourEpoch.get(he);
    if (!wx || wx.radiationWm2 < DAYLIGHT_GHI) continue;
    const hod = siteHour(he * 3_600_000);
    const s = byHour[hod];
    const updated = bayesUpdate(s.mu, s.tau2, wx.radiationWm2, pv, BAYES_OBS_SIGMA2);
    s.mu = updated.mu;
    s.tau2 = updated.tau2;
    s.samples++;
  }

  // Compare with the OLS solar model (which also runs on the same history)
  // so consumers know when the two disagree.
  let agreement = 0;
  let agreementDenom = 0;
  const olsForCompare = buildSolarResponse(fleetPvByEpoch, new Map([...wxByHourEpoch.entries()].map(([k, v]) => [k, v.radiationWm2])));
  const hourly: BayesianHourPosterior[] = [];
  let totalSamples = 0;
  const stdevs: number[] = [];
  for (let h = 0; h < 24; h++) {
    const s = byHour[h];
    if (s.samples < 2) continue;
    const stdev = Math.sqrt(s.tau2);
    hourly.push({
      hour: h,
      posteriorMean: round2(s.mu),
      posteriorStdev: round2(stdev),
      ci95Low: round2(s.mu - 1.96 * stdev),
      ci95High: round2(s.mu + 1.96 * stdev),
      samples: s.samples,
    });
    totalSamples += s.samples;
    stdevs.push(stdev);
    const olsCoeff = olsForCompare.hourly[h]?.coeff;
    if (olsCoeff != null) {
      agreementDenom++;
      if (Math.abs(olsCoeff - s.mu) <= stdev) agreement++;
    }
  }
  const value: BayesianSolarModel = {
    generatedAt: now,
    hourly,
    totalSamples,
    medianStdev: stdevs.length ? round2(median(stdevs)) : 0,
    agreementWithOls: agreementDenom > 0 ? round2(agreement / agreementDenom) : 0,
  };
  if (cacheWritable()) bayesCache = { ts: now, value };
  return value;
}

/* ===================================================================
 * v0.9.0 — Kalman filter for pack SoH + drift rate.
 *
 * Replaces the OLS regression in analysePack with a proper 2-state
 * Kalman filter (state = [SoH, dSoH/dt]) under a constant-velocity
 * transition model. BMS-reported SoH is the observation.
 *
 *   x_{t+1} = F · x_t + w,  w ~ N(0, Q)
 *   z_t     = H · x_t + v,  v ~ N(0, R)
 *   F = [[1, dt], [0, 1]],  H = [1, 0]
 *
 * The filter integrates all observations in time order, returning
 * the final smoothed state + covariance. The slope `dSoH/dt`
 * extracted from the posterior is the estimated fade rate, with
 * uncertainty derived directly from the posterior covariance — no
 * t-statistic approximation.
 *
 * Process noise Q is tuned to reflect "SoH drifts slowly"; observation
 * noise R is tuned to the BMS's ~0.5 % SoH reporting jitter.
 * =================================================================== */

// Time unit: DAYS internally so dt stays O(1) — using ms gave dt² ~ 1e16,
// which blew up the F·P·Fᵀ predict step and made the off-diagonal covariance
// too small to couple rate updates with SoH observations.
const KALMAN_MS_PER_DAY = 24 * 60 * 60 * 1000;
const KALMAN_DAYS_PER_YEAR = 365.25;
// Q (process noise) per-day variance:
const KALMAN_Q_SOH = 1e-4;            // ~ (0.01% SoH change per day not explained by drift)
const KALMAN_Q_RATE_PER_DAY = 1e-7;   // ~ ( ±√1e-7 = 3e-4 %/day stdev wander per day)
// R (observation noise) variance — BMS reports ~ ±0.5 %, so R ≈ 0.25
// v0.9.59 — corrected for bucket-averaged inputs. `analysePack` feeds the
// filter pack-SoH samples that have already been averaged over 6-hour buckets
// (DEGRADE_BUCKET_SEC = 21 600 s, see line ~1061) by the SQL GROUP BY in
// recorder.queryMulti — each "sample" passed to kalmanFilterSoh is therefore
// the mean of ~360 raw 60-second observations (6 h × 60 min / 1 min per sample).
//
// For independent observations the variance of the mean shrinks by 1/N, so
// the true variance of each bucket-averaged sample is ~0.25 / 360 ≈ 7e-4 —
// roughly 350× smaller than the raw-observation R. In practice the raw
// samples within a bucket are NOT fully independent (the BMS-reported SoH
// only changes meaningfully across cycles, not seconds), so the effective
// variance reduction is much less than the theoretical bound.
//
// We use R = 0.05 — 5× smaller than the raw R, deliberately conservative
// versus the 350× theoretical floor. This gives the filter the extra
// confidence it deserves on bucket-averaged inputs (driftPerYearStdev now
// shrinks proportionally as more buckets arrive) without trusting the
// inputs so much that a single noisy bucket whip-saws the smoothed SoH.
//
// The alternative — feeding raw 60-second points + R = 0.25 — would be
// strictly more correct but a much larger refactor (60-day raw history for
// ~20 packs is ~17 M rows per pass, vs. ~480 buckets today). Deferred.
const KALMAN_R_OBS = 0.05;
// Initial covariance — broad enough that early observations dominate but not
// so broad that the predict step blows up.
const KALMAN_INIT_VAR_SOH = 100;        // (10% prior stdev — first obs anchors quickly)
const KALMAN_INIT_VAR_RATE_PER_DAY = 0.01; // (0.1 %/day stdev = ~36 %/yr — broad)

export interface KalmanSohResult {
  smoothedSoh: number | null;             // posterior mean of SoH at last sample
  smoothedSohVar: number | null;
  driftPerYear: number | null;            // posterior mean of dSoH/dt scaled to %/yr
  driftPerYearStdev: number | null;
  samples: number;
  observationVariance: number;            // R used
}

/**
 * 2-state Kalman with constant-velocity transition over the SoH/fade-rate
 * state. Returns the final posterior. Operates internally in DAYS for
 * numerical conditioning — input timestamps are still ms.
 */
export function kalmanFilterSoh(pts: Array<{ ts: number; value: number }>): KalmanSohResult | null {
  if (pts.length < 3) return null;
  // Initial state: take the first observation as SoH; zero drift.
  let x0 = pts[0].value;
  let x1 = 0; // dSoH per DAY
  // Initial covariance.
  let p00 = KALMAN_INIT_VAR_SOH;
  let p01 = 0;
  let p10 = 0;
  let p11 = KALMAN_INIT_VAR_RATE_PER_DAY;
  let lastTs = pts[0].ts;

  for (let i = 1; i < pts.length; i++) {
    const ts = pts[i].ts;
    const dtMs = ts - lastTs;
    if (dtMs <= 0) continue;
    lastTs = ts;
    const dt = dtMs / KALMAN_MS_PER_DAY;

    // Predict — apply constant-velocity transition F = [[1, dt], [0, 1]].
    x0 = x0 + dt * x1;
    //   F P     = [[p00 + dt*p10, p01 + dt*p11], [p10, p11]]
    //   F P F^T = [[(p00 + dt*p10) + dt*(p01 + dt*p11), (p01 + dt*p11)], [p10 + dt*p11, p11]]
    const np00 = p00 + dt * p10 + dt * (p01 + dt * p11);
    const np01 = p01 + dt * p11;
    const np10 = p10 + dt * p11;
    const np11 = p11;
    // Process noise scales with dt (the longer the gap, the more uncertainty
    // we accumulate). Using dt as a multiplier instead of treating Q as a
    // per-step constant.
    p00 = np00 + KALMAN_Q_SOH * dt;
    p01 = np01;
    p10 = np10;
    p11 = np11 + KALMAN_Q_RATE_PER_DAY * dt;

    // Update — H = [1, 0], so innovation = z − x0; S = p00 + R; K = [p00, p10] / S
    const z = pts[i].value;
    const y = z - x0;
    const S = p00 + KALMAN_R_OBS;
    if (S <= 0) continue;
    const k0 = p00 / S;
    const k1 = p10 / S;
    x0 = x0 + k0 * y;
    x1 = x1 + k1 * y;
    // P = (I − K H) P. K H = [[k0, 0], [k1, 0]] so (I − KH) = [[1 − k0, 0], [−k1, 1]]
    // v0.9.58 — fix p10 asymmetry. With H = [1, 0], the closed-form covariance
    // update collapses to:
    //   p00 ← (1 − k0) p00
    //   p01 ← (1 − k0) p01
    //   p10 ← (1 − k0) p10           ← was `−k1 · p00 + p10` (asymmetric, wrong)
    //   p11 ← p11 − k1 · p01
    // The prior `−k1·p00 + p10` form is what you'd get by expanding
    // (I − KH) row-by-row WITHOUT canceling the zero column of KH on the
    // right; it left p10 drifting away from p01 step after step. Over hundreds
    // of Kalman updates that asymmetry compounded into an overconfident EOL
    // projection (drift uncertainty understated, smoothed SoH biased high).
    // p01 already updates correctly via the (1 − k0)·p01 line above — it's
    // the symmetric partner.
    const up00 = (1 - k0) * p00;
    const up01 = (1 - k0) * p01;
    const up10 = (1 - k0) * p10;
    const up11 = -k1 * p01 + p11;
    p00 = up00; p01 = up01; p10 = up10; p11 = up11;
  }

  return {
    smoothedSoh: round2(x0),
    smoothedSohVar: round2(p00),
    driftPerYear: round2(x1 * KALMAN_DAYS_PER_YEAR),
    driftPerYearStdev: round2(Math.sqrt(Math.max(0, p11)) * KALMAN_DAYS_PER_YEAR),
    samples: pts.length,
    observationVariance: KALMAN_R_OBS,
  };
}

/* ===================================================================
 * v0.9.0 — PackRiskScore (heuristic-weighted v1).
 *
 * NOT a trained ML model — we don't have a labeled dataset of pack
 * failures. This is a hand-tuned weighted sum of engineered risk
 * features, calibrated against domain knowledge of LFP failure modes.
 * The output API is the same shape a trained classifier would yield
 * (0-100 score, tier, contributing factors), so a model swap-in is
 * a drop-in replacement later.
 *
 * Features (each normalized to 0..1 where 1 = high risk):
 *   - Peer fade ratio (this pack vs fleet-median fade rate)
 *   - Internal-R trend (mΩ/month — rising R precedes SoH decay)
 *   - Coulombic efficiency (% — falling CE = side reactions)
 *   - Thermal hard-life score (per-year — Arrhenius-equivalent stress)
 *   - Charge-curve drift (mV at SoC checkpoints — voltage plateau aging)
 *   - Capacity fade rate (%/yr — direct SoH erosion)
 *
 * Weighted-sum + sigmoid → 0..100. Tier breakpoints chosen so most
 * healthy packs sit < 25 (low) and a clearly-failing pack sits > 75
 * (critical). The exposed `contributingFactors` list lets the user
 * see WHY their score is what it is — model interpretability matters
 * even more for a heuristic than for a trained model.
 * =================================================================== */

export interface RiskFactor {
  name: string;
  rawValue: number | null;
  rawUnit: string;
  normalized01: number;
  weight: number;
  weightedScore: number;        // normalized × weight × 100, signed
  comment: string;
}

export interface PackRiskScore {
  sn: string;
  device: string;
  coreNum: number | null;
  packNum: number;
  score0to100: number;
  tier: 'low' | 'moderate' | 'elevated' | 'critical' | 'no-data';
  topFactors: RiskFactor[];      // sorted by weightedScore desc; up to 3
  allFactors: RiskFactor[];
  generatedAt: number;
  modelVersion: string;          // "heuristic-v1" — for swap-in tracking
}

export interface FleetRiskReport {
  generatedAt: number;
  modelVersion: string;
  packs: PackRiskScore[];
}

let riskCache: { ts: number; inputs: string; value: FleetRiskReport } | null = null;
const RISK_TTL_MS = 30 * 60 * 1000;
const RISK_MODEL_VERSION = 'heuristic-v1';

export function computePackRiskScores(
  devices: Record<string, DeviceSnapshot>,
  degradation: FleetDegradation,
  thermalEvents: FleetThermalEvents,
  internalR: InternalResistanceReport,
  chargeCurve: ChargeCurveReport,
): FleetRiskReport {
  // v1.187.18 — keyed on the reports it is built from. A main-thread cache the worker's basis
  // reset cannot reach: keyed on time alone, the 2026-10-11 boot scores (built on the 4-pack
  // degradation report) stood until 12:57, four minutes after that report itself was rebuilt.
  const inputs = `${degradation.generatedAt}|${thermalEvents.generatedAt}|${internalR.generatedAt}|${chargeCurve.generatedAt}`;
  if (riskCache && riskCache.inputs === inputs && Date.now() - riskCache.ts < RISK_TTL_MS) return riskCache.value;
  const now = Date.now();
  const dpus = allDpus(devices);

  // Build a lookup of features per (sn, packNum).
  const out: PackRiskScore[] = [];
  for (const d of dpus) {
    for (const pk of d.projection.packs) {
      const sn = d.sn;
      const packNum = pk.num;

      // Look up each feature source
      const deg = degradation.packs.find((p) => p.sn === sn && p.packNum === packNum);
      const therm = thermalEvents.packs.find((p) => p.sn === sn && p.packNum === packNum);
      const ir = internalR.devices.find((p) => p.sn === sn); // bus-level (DPU), shared by all packs on a DPU
      const cc = chargeCurve.packs.find((p) => p.sn === sn && p.packNum === packNum);

      // Feature 1: peer fade ratio. 1.0 = average; >1.5 = bad.
      // Normalization: clamp(((ratio - 1) / 1.0), 0, 1). So ratio=2 → 1.0; ratio=1 → 0.
      const peerFade = deg?.peerFadeRatio ?? null;
      const peerFadeNorm = peerFade != null ? clamp01((peerFade - 1) / 1.0) : 0;

      // Feature 2: internal-R trend (mΩ per month). A rising trend > 1 mΩ/month is bad.
      const rTrend = ir?.trendMilliohmsPerMonth ?? null;
      const rTrendNorm = rTrend != null ? clamp01(rTrend / 3) : 0;  // 3 mΩ/mo = max risk

      // Feature 3: coulombic efficiency. Healthy ≥ 99.0%; below 98% = bad.
      const ce = deg?.coulombicEffPct ?? null;
      const ceNorm = ce != null ? clamp01((99 - ce) / 2) : 0;  // 97% = max risk

      // Feature 4: thermal hard-life score. 0 = ideal; > 200/yr = bad.
      const hardLife = therm?.hardLifeScore ?? null;
      const hardLifeNorm = hardLife != null ? clamp01(hardLife / 300) : 0;

      // Feature 5: charge-curve mean drift (mV). 0 = baseline; > 30 mV = aging.
      const ccDrift = cc?.meanDriftMv ?? null;
      const ccDriftNorm = ccDrift != null ? clamp01(Math.abs(ccDrift) / 50) : 0;

      // Feature 6: capacity fade rate (%/yr). Healthy < 2 %/yr; > 5 %/yr = bad.
      const fade = deg?.fadePctPerYear ?? null;
      const fadeNorm = fade != null ? clamp01((fade - 1) / 5) : 0;

      // Weights — sum to 1. Reflects domain priors:
      //   - Peer-fade ratio is the strongest single signal (peers control for fleet drift)
      //   - Internal-R + coulombic-eff are early warnings (lead SoH decay)
      //   - Thermal hard-life is a multiplier on all the above
      const weights = {
        peerFade: 0.25,
        rTrend: 0.15,
        ce: 0.15,
        hardLife: 0.15,
        ccDrift: 0.10,
        fade: 0.20,
      };

      const factors: RiskFactor[] = [
        {
          name: 'Peer-fade ratio',
          rawValue: peerFade,
          rawUnit: '×',
          normalized01: peerFadeNorm,
          weight: weights.peerFade,
          weightedScore: peerFadeNorm * weights.peerFade * 100,
          comment: peerFade == null
            ? 'no fleet-comparison data yet'
            : peerFade > 1.5 ? 'fading much faster than peers'
            : peerFade > 1.2 ? 'fading faster than peers'
            : 'on-par with peers',
        },
        {
          name: 'Internal-R trend',
          rawValue: rTrend,
          rawUnit: 'mΩ/mo',
          normalized01: rTrendNorm,
          weight: weights.rTrend,
          weightedScore: rTrendNorm * weights.rTrend * 100,
          comment: rTrend == null
            ? 'no internal-R trend yet'
            : rTrend > 2 ? 'resistance climbing fast — leading SoH decay'
            : rTrend > 0.5 ? 'resistance trending up'
            : 'resistance stable',
        },
        {
          name: 'Coulombic efficiency',
          rawValue: ce,
          rawUnit: '%',
          normalized01: ceNorm,
          weight: weights.ce,
          weightedScore: ceNorm * weights.ce * 100,
          comment: ce == null
            ? 'no CE data yet'
            : ce < 98 ? 'side-reactions consuming charge — early cell aging'
            : ce < 99 ? 'CE slightly below healthy LFP band'
            : 'CE healthy',
        },
        {
          name: 'Thermal hard-life',
          rawValue: hardLife,
          rawUnit: 'events/yr',
          normalized01: hardLifeNorm,
          weight: weights.hardLife,
          weightedScore: hardLifeNorm * weights.hardLife * 100,
          comment: hardLife == null
            ? 'no thermal-event data yet'
            : hardLife > 200 ? 'high cumulative thermal stress — accelerates fade'
            : hardLife > 100 ? 'moderate thermal stress history'
            : 'low thermal stress',
        },
        {
          name: 'Charge-curve drift',
          rawValue: ccDrift,
          rawUnit: 'mV',
          normalized01: ccDriftNorm,
          weight: weights.ccDrift,
          weightedScore: ccDriftNorm * weights.ccDrift * 100,
          comment: ccDrift == null
            ? 'no charge-curve baseline yet'
            : Math.abs(ccDrift) > 30 ? 'voltage plateau drifting from baseline'
            : 'charge curve close to baseline',
        },
        {
          name: 'Capacity fade rate',
          rawValue: fade,
          rawUnit: '%/yr',
          normalized01: fadeNorm,
          weight: weights.fade,
          weightedScore: fadeNorm * weights.fade * 100,
          comment: fade == null
            ? 'no fade trend yet'
            : fade > 5 ? 'fading well above LFP typical'
            : fade > 2.5 ? 'fading faster than typical LFP'
            : 'fade rate healthy',
        },
      ];

      // Composite score: weighted sum then sigmoid-flatten so extreme features
      // don't dominate. Result naturally in 0..100.
      const linearScore = factors.reduce((s, f) => s + f.weightedScore, 0);
      // Sigmoid-flatten around 50 with steepness chosen so linear=70 → score ~ 80.
      const score0to100 = Math.round(100 / (1 + Math.exp(-(linearScore - 50) / 12)));

      // Tier based on score
      let tier: PackRiskScore['tier'];
      const hasAnyData = factors.some((f) => f.rawValue != null);
      if (!hasAnyData) tier = 'no-data';
      else if (score0to100 < 25) tier = 'low';
      else if (score0to100 < 50) tier = 'moderate';
      else if (score0to100 < 75) tier = 'elevated';
      else tier = 'critical';

      const topFactors = factors
        .filter((f) => f.rawValue != null)
        .sort((a, b) => b.weightedScore - a.weightedScore)
        .slice(0, 3);

      out.push({
        sn, device: d.deviceName, coreNum: dpuNum(d.deviceName), packNum,
        score0to100,
        tier,
        topFactors,
        allFactors: factors,
        generatedAt: now,
        modelVersion: RISK_MODEL_VERSION,
      });
    }
  }

  // Sort: critical first, then elevated, then moderate, then low, then no-data.
  // Within tier, highest score first.
  const tierRank: Record<PackRiskScore['tier'], number> = {
    critical: 0, elevated: 1, moderate: 2, low: 3, 'no-data': 4,
  };
  out.sort((a, b) => tierRank[a.tier] - tierRank[b.tier] || b.score0to100 - a.score0to100);

  const value: FleetRiskReport = { generatedAt: now, modelVersion: RISK_MODEL_VERSION, packs: out };
  if (dpus.length > 0) riskCache = { ts: now, inputs, value };
  return value;
}

/* ===================================================================
 * v0.9.11 — cache-warmer support.
 *
 * The short-TTL caches (5 min) used by /api/ha-state — RTE, clipping,
 * self-consumption, carbon, tariff — follow the standard pattern:
 *
 *   if (cache && !expired) return cache.value;   // cache.ts NOT updated
 *   ...compute, then assign cache = { ts: now, value };
 *
 * That means a cache-warmer call hitting a still-warm cache returns
 * cached without refreshing `ts`. The TTL still expires 5 min after
 * the original cold-compute, leaving a 1-3 min cold window before the
 * next 4-min warm cycle actually does the work.
 *
 * Fix: the warmer calls this resetter at the start of each cycle,
 * which nulls the caches so the subsequent compute calls are guaranteed
 * to actually do the work and re-stamp `ts` to "now". TTL-management
 * for the cached values themselves is unchanged.
 * =================================================================== */
export function resetHaStateShortLivedCaches(): void {
  rteCache = null;
  selfConsumptionCache = null;
  clippingCache = null;
  carbonCache = null;
  tariffCache = null;
}

/* v0.9.82 — scoped resetters so the cache-warmer can STAGGER the heavy
 * recomputes instead of nulling all five every cycle. Benchmark (3.7M-row
 * 30-day DB) showed a real warm cycle = self-consumption 229ms + RTE 178ms +
 * tariff 32ms + curtailment 39ms (carbon reuses the warm self-consumption
 * cache → ~0ms), ≈479ms on SSD → ~3-4.5s on the Pi's slow disk. Clipping is
 * fc-derived (~0ms) so it stays every-cycle; the three heavy groups rotate
 * one per cycle. Paired with the 15-min TTLs, each refreshes every ~12 min
 * (no v0.9.11 cold window) and no single cycle re-walks all of them. */
export function resetClippingCache(): void { clippingCache = null; }
export function resetRteCache(): void { rteCache = null; }
// v0.76.0 — pack-risk cache reset seam (the 30-min riskCache had no reset export,
// forcing pack-risk tests into a single call; this lets them drive multiple inputs).
export function resetRiskCache(): void { riskCache = null; }
export function resetTariffCache(): void { tariffCache = null; }
// v0.10.4 — IR cache is a single module global NOT keyed by the device fleet
// (fine in prod where the fleet is constant, but tests with distinct fixtures
// inherit the prior run's row). Exported so a test can force a fresh compute.
export function resetIrCache(): void { irCache = null; }
// v0.13.3 — EV-window cache is likewise a single unkeyed module global with a
// 60-min TTL, so distinct test fixtures in one process inherit the first run's
// result. Exported so a test can force a fresh compute between scenarios.
export function resetEvWindowCache(): void { evWindowCache = null; }
/** Carbon recomputes self-consumption internally; null both so carbon
 *  re-pulls the freshly-warmed self-consumption rather than a stale one. */
export function resetSelfConsumptionCache(): void {
  selfConsumptionCache = null;
  carbonCache = null;
}

/** Test-only seam: clear forecast-related caches so each test starts cold. */
export function resetForecastCachesForTesting(): void {
  dayForecastCache = null; // v0.57.0 — was missing; needed to force a cold first compute when testing the structural-incompleteness latch gate
  probabilisticCache = null;
  soilingDecompCache = null; // v1.23.0 (F29) — force a cold soiling recompute
  multiDayCache = null;
  forecastSkillCache.clear();
  planningForecastCache.clear();
  planningProbabilisticCache.clear();
  planningMultiDayCache.clear();
  panelSolarBasisCache = null;
  panelSolarCache = null;
  panelSolarBasisDue = false;
  panelSolarAccepted = null;
  panelBasisWait = null;
  panelSolarFailedAt = -Infinity;
  lastPanelSolarErrorLogMs = 0;
  resetPanelBasisMemos();
  bayesCache = null;
  ambientThermalCache = null;
  dispatchCache = null;
  curtailmentCache = null;
  baselineCache = null;
  dailyEnergyWhCache.clear();
}

/** Test-only seam: pin a Bayesian model into the cache so computeCurtailment
 *  can be exercised without a full recorder + weather walk. */
export function setBayesianModelForTesting(value: BayesianSolarModel | null): void {
  bayesCache = value ? { ts: Date.now(), value } : null;
}

/**
 * v1.187.18 — null every RESULT cache a worker report reads, so nothing built on an earlier device
 * basis is served on a new one. Called by the report chokepoint (reports.ts buildReport) when the
 * basis gains an element; a flight still running on the old basis writes none of them afterwards
 * (each write is gated on cacheWritable, analytics/flightBasis.ts). State that is not a result
 * — the runway's carried load and to-empty hysteresis, and (v1.187.19) the pool's measured
 * capacity basis (poolBasisTracker: persisted per-Core ratios and the applied scale with its
 * increase hold) — is deliberately left alone. A partial map cannot corrupt that basis: only a
 * complete measurement moves the applied scale (poolEnergyBasis.ts).
 *
 * Deliberately NOT reset (test/workerCacheInventory.test.ts fails on a cache in neither list):
 *   stormPrepCache     — the NWS feed only, read on the main thread (alertMonitor);
 *   dailyEnergyWhCache — closed-day integrals keyed by (day, SN, metrics), immutable once the day ends
 *                        while samples only grows (v1.188.1: cleared when rows leave it, by
 *                        resetWorkerSampleCaches);
 *   eqSeriesCache      — bucketed recorder series keyed by (SN, metrics), topped up by tail (the same);
 *   dispatchCache, riskCache — main-thread caches (index.ts), keyed on the generatedAt of their inputs;
 *   curtailmentFreeze.ts's frozen days (another module) — closed-day results, persisted, and
 *     frozen only on a sound membership (curtailmentMembershipSound: every roster Core walked).
 */
export function resetWorkerReportCaches(): void {
  // (resetWorkerSampleCaches, below, clears the two memos this leaves alone when rows leave samples.)
  baselineCache = null;
  forecastCache = null;
  dayForecastCache = null;
  degradationCache = null;
  runwayCache = null;
  rteCache = null;
  shadeCache = null;
  soilingDecompCache = null;
  stringMismatchCache = null;
  evWindowCache = null;
  chargeCurveCache = null;
  irCache = null;
  forecastSkillCache.clear();
  ambientThermalCache = null;
  selfConsumptionCache = null;
  thermalEventsCache = null;
  equipmentHealthCache = null;
  clippingCache = null;
  curtailmentCache = null;
  carbonCache = null;
  tariffCache = null;
  probabilisticCache = null;
  multiDayCache = null;
  bayesCache = null;
  planningForecastCache.clear();
  planningProbabilisticCache.clear();
  planningMultiDayCache.clear();
  // v1.218.0 — the walk on the panel's readings. v1.220.0 — the basis itself stands (panelSolarBasisDue says why) and is
  // rebuilt on the next fresh reading; resetWorkerSampleCaches drops it.
  panelSolarBasisDue = true;
  panelSolarCache = null;
}

/**
 * v1.188.1 (review) — rows LEFT `samples` or came back (a held-sample move or a restore,
 * heldSamples.ts): the two memos resetWorkerReportCaches leaves alone assume samples only ever
 * grows, so both are cleared, with every result cache (each may have been built on them).
 *   dailyEnergyWhCache — a closed day's integral, computed once for the life of the process;
 *   eqSeriesCache      — the 60-day equipment-health series, of which only the tail is re-read.
 * On the upgrade boot the worker's first warm pass (seconds after boot) memoised the incident's
 * closed day with its held pack, ac_in and PV flows, and the health series with its held
 * buckets; the scan moved those rows a minute later, and the 7-day energy KPIs and the
 * inverter-standby trend kept serving them until the next restart. Called by the report
 * chokepoint when the recorder's samples generation moves (reports.ts noteSamplesGeneration).
 */
export function resetWorkerSampleCaches(): void {
  resetWorkerReportCaches();
  dailyEnergyWhCache.clear();
  eqSeriesCache.clear();
  // v1.204.0 — the panel basis's closed-day slot-hours and its fits (analytics/panelBasisInputs.ts).
  resetPanelBasisMemos();
  // v1.220.0 — a basis built on the rows that moved counts readings that may have been withdrawn: it is dropped, with the last
  // accepted one, and the next is waited for as after a start.
  panelSolarBasisCache = null;
  panelSolarAccepted = null;
  panelBasisWait = null;
  panelSolarFailedAt = -Infinity;
}
