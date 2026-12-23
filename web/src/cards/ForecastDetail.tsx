import { useEffect, useState, type ReactNode } from 'react';
import type { DayForecast, ForecastHour, HourResponse, SolarResponseModel, DeviceSolarModel, Site } from '../types';
import { fmtW } from '../format';
import { apiUrl } from '../api';
import { PredictiveBadge } from '../components/PredictiveBadge';
import { SectionHeader, Expander } from '../components/sections';
import { useSite } from '../useSite';
import { orientationText, benchSpareFlag, noPvDetail } from '../siteFacts';
import {
  fmtHour, tsHourIn, socShiftMs, projectedLowAtMs, lowAtLabel, fmtProjectedSoc,
  projectedLowTiming, projectedLowSub, forecastRuntimeNote, projectedSocHeader,
  solarNotForecastReason, solarBadge, modelFallbackText, forecastTakeaway, hourSourceBadge,
  learnedModelNotFittedText, orientationNotInferredText, soilingNotAssessedText, forecastRecheckSoon,
  displaySolarReason, type PanelShown,
} from './forecastText';
import { forecastView, restoredSolarBadge, alarmBasisLine, forecastInfoText } from './cardText';
import { anyModelledHour } from './forecastChart';
import { notEvaluatedCaption } from '../notEvaluated';

/**
 * Forecast detail for the Predictive Insights page — shows the full machinery
 * behind the day-ahead projection: the Open-Meteo cloud/GHI prediction, the
 * learned GHI→PV response coefficients (the "calculation adjustments"), and the
 * panel-position inference those coefficients reveal.
 */

const kwh = (wh: number) => `${(wh / 1000).toFixed(1)} kWh`;

// v1.191.1 — the hour labels (fmtHour, tsHourIn) live in forecastText.ts: an instant is labelled in the
// site zone the payload names, the zone of the learned table's site hours, never the browser's.

/** Hour-of-day with the strongest GATED (bright, sampled) learned response coefficient. */
function peakResponse(m: SolarResponseModel): HourResponse | null {
  let best: HourResponse | null = null;
  for (const h of m.hourly) {
    // v1.20.0 (F21) — mirrors the backend peakCoeff BRIGHTNESS gate, reading
    // the threshold the backend actually used (published as peakGateMinGhiWm2;
    // 300 fallback for pre-v1.20 payloads). Within-slot r² is degenerate in a
    // low-variance climate; the slope's real conditioning is slot brightness +
    // samples. Dawn instability (~150 W/m² at 6 AM here) fails the floor.
    if (h.coeff == null || (h.meanGhiWm2 ?? 0) < (m.peakGateMinGhiWm2 ?? 300) || h.samples < 3) continue;
    if (!best || h.coeff > (best.coeff ?? -1)) best = h;
  }
  return best;
}

/** Production-weighted centroid hour — the robust orientation signal: Σ(hour·peakPV) / Σ(peakPV). */
function productionCentroidHour(m: SolarResponseModel): number | null {
  let num = 0, den = 0;
  for (const h of m.hourly) {
    if (h.observedMaxPvW > 0) {
      num += h.hour * h.observedMaxPvW;
      den += h.observedMaxPvW;
    }
  }
  return den > 0 ? num / den : null;
}

/** Plain-language array orientation implied by the peak-response hour. v1.191.0 (CA24) — the bands
 *  follow the site's solar noon and hemisphere (GET /api/site); today's clock-noon, south-facing bands
 *  while the PV site is the legacy site (siteFacts.ts orientationText). */
function orientation(hour: number, site: Site | null): string {
  return orientationText(hour, site?.solar);
}

export function ForecastDetail() {
  const [fc, setFc] = useState<DayForecast | null>(null);
  const [err, setErr] = useState(false);

  useEffect(() => {
    let live = true;
    let soon = 0;
    let recheck = false;
    const load = async () => {
      try {
        const r = await fetch(apiUrl('api/forecast'));
        if (!live) return;
        if (r.ok) {
          const next: DayForecast = await r.json();
          if (!live) return;
          setFc(next);
          setErr(false);
          recheck = forecastRecheckSoon(next);
        } else setErr(true);
      } catch {
        if (live) setErr(true);
      } finally {
        // v1.220.0 — as the dashboard card (ForecastCard).
        window.clearTimeout(soon);
        if (live && recheck) soon = window.setTimeout(load, 60_000);
      }
    };
    load();
    const t = window.setInterval(load, 5 * 60_000);
    return () => {
      live = false;
      window.clearInterval(t);
      window.clearTimeout(soon);
    };
  }, []);

  if (!fc) {
    return (
      <div className="card text-sm text-muted">
        {err ? 'Forecast unavailable — the server has not produced a day-ahead forecast.' : 'Computing day-ahead forecast…'}
      </div>
    );
  }
  return (
    <>
      <ForecastCard fc={fc} />
      <ModelCard fc={fc} />
    </>
  );
}

/* ── Card 1 — cloud prediction & hourly projection ── */

function ForecastCard({ fc }: { fc: DayForecast }) {
  // v1.191.1 — the site zone the server computed these hours in (GET /api/forecast `siteTimeZone`).
  const zone = fc.siteTimeZone;
  // v1.195.0 — the figures shown (cardText.forecastView): the restored display basis while home Cores
  // are offline in the cloud, labelled, with the runway alarm's own figures beside it.
  const view = forecastView(fc);
  const loadWh = fc.hours.reduce((s, h) => s + h.forecastLoadW, 0);
  // v1.177.0 — say what this load includes. It carries the predicted EV-charging layer; the
  // Dashboard's runway strips it (the alarm path is evidence-based), so the two "load over
  // the next 24 h" figures differ by exactly this amount plus the runway's recent-load blend,
  // and neither said so (live: 96.3 kWh here vs 93-94 kWh on the Dashboard).
  const evWh = fc.hours.reduce((s, h) => s + (h.predictedEvLoadW ?? 0), 0);
  // The projected low can only include EV load predicted at or before it: later load cannot
  // lower an earlier minimum.
  const evBeforeLowWh = view.minSocTs == null
    ? 0
    : fc.hours.filter((h) => h.ts <= (view.minSocTs as number)).reduce((s, h) => s + (h.predictedEvLoadW ?? 0), 0);
  // v1.216.7 — the low's own instant (the end of its one-hour step from the build time), with its weekday,
  // and its SoC on the dashboard's rounding rule (forecastText.ts).
  const lowAt = lowAtLabel(projectedLowAtMs(view.minSocTs, fc.generatedAt, fc.hours), zone);
  const lowSoc = fmtProjectedSoc(view.minSoc);
  // v1.216.7 — a low on the window's last hour is where the projection stops, and a 0% low (the walk's clamp) is
  // reached inside its step: both read "by …", not "at"/"around" (forecastText.projectedLowTiming).
  const lowTiming = projectedLowTiming(view.minSoc, view.minSocTs, fc.generatedAt, fc.hours);
  const lowSub = projectedLowSub(lowAt, lowTiming, fc.hours.length);
  // v1.216.7 — no PV forecast at all (pvForecastUnavailable): say so wherever solar is named.
  // v1.218.0 — unless the card shows the panel display basis (forecastText.displaySolarReason: null then).
  const solarReason = displaySolarReason(fc);
  const badge = solarBadge(solarReason, fc.hasWeather, 'typical-day fallback');
  const runtimeNote = forecastRuntimeNote({
    minSoc: view.minSoc, reserveSoc: fc.reserveSoc, solarReason, lowAt, timing: lowTiming, windowHours: fc.hours.length,
  });
  // v1.216.7 — the hour table's SoC column names the instant its values apply to (forecastText.projectedSocHeader).
  const socShift = fc.hours.length > 0 ? socShiftMs(fc.generatedAt, fc.hours[0].ts) : 0;
  // v1.216.7 (final review) — the info popover names the response model only for hours it made, and no PV at all with
  // no PV forecast (cardText.forecastInfoText).
  const infoText = forecastInfoText({
    reason: solarReason, hasWeather: fc.hasWeather, anyModelled: anyModelledHour(view.hours), restored: view.restored,
    panel: view.solarWords,
  });
  const pvText = view.pvWh != null ? kwh(view.pvWh) : '—';
  return (
    <div className="card">
      <SectionHeader
        accent="solar"
        title={
          <span className="flex items-center gap-2 flex-wrap">
            Day-ahead solar &amp; consumption forecast
            {/* v0.85.1 — mark the headline prediction. Chip suppressed: the
                dedicated forecast-skill section on this page carries the ±MAE%. */}
            <PredictiveBadge kind="forecast" accuracy={null} />
          </span>
        }
        chip={
          <span className="flex items-center gap-1.5 flex-wrap">
            <span className={`badge ${badge.tone === 'ok' ? 'badge-ok' : 'badge-muted'}`}>{badge.label}</span>
            {view.restored && <span className="badge badge-muted">{restoredSolarBadge(view.restoredCores, view.pending)}</span>}
            {/* v1.218.0 — on the panel's readings, what they are (ForecastView.solarBadgeText). */}
            {view.solarBadgeText && <span className="badge badge-muted">{view.solarBadgeText}</span>}
          </span>
        }
        takeaway={forecastTakeaway(view.pvWh, loadWh, solarReason)}
        info={infoText}
      />
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3 mb-3">
        <Tile label="Solar next 24 h" value={pvText} accent="text-accent" sub={view.pvWh == null ? notEvaluatedCaption(solarReason ?? 'no-data') : undefined} />
        <Tile label="Forecast load 24 h" value={kwh(loadWh)} accent="text-warn" sub={evWh > 0 ? `incl. ${kwh(evWh)} predicted EV` : 'no EV charging predicted'} />
        <Tile
          label="Typical solar / day"
          value={view.typicalWh != null ? kwh(view.typicalWh) : '—'}
          sub={view.typicalWh == null ? notEvaluatedCaption(solarReason ?? 'no-data') : undefined}
        />
        <Tile
          label="Projected low SoC"
          value={view.minSoc != null ? lowSoc : '—'}
          sub={lowSub != null ? `${lowSub}${evBeforeLowWh > 0 ? ' · incl. predicted EV' : ''}` : undefined}
        />
        <Tile label="History depth" value={`${fc.historyDays} days`} sub={`reserve floor ${fc.reserveSoc}%`} />
      </div>
      <div className="border border-line rounded-md bg-panel2/50 px-3 py-2 text-sm mb-4">
        <span className="text-[10px] uppercase tracking-widest text-muted mr-2">Runtime</span>
        {runtimeNote}
        {/* v1.195.0 — on the restored basis, the runway alarm's own figures beside it. v1.218.0 — and on the panel
            display basis. */}
        {view.alarmBeside && <div className="text-xs text-muted mt-1">{alarmBasisLine(view.alarm, fc.alarmSolar)}.</div>}
        {view.notCountedText && <div className="text-xs text-muted mt-1">{view.notCountedText}.</div>}
      </div>
      {/* Purely-predictive per-hour projection — collapsed so the summary tiles +
          runtime note lead. Safe to collapse per readability rules (day-ahead
          forecast, no alarm/live-reading content). */}
      <Expander label="Cloud prediction & hourly projection — next 24 h" count={fc.hours.length}>
        <div className="overflow-x-auto">
          <table className="w-full text-xs tabular-nums">
            <thead>
              <tr className="text-muted text-left">
                <Th>Hour</Th>
                <Th>Cloud cover</Th>
                <Th>GHI</Th>
                <Th>Forecast PV</Th>
                <Th>Forecast load</Th>
                <Th>{projectedSocHeader(socShift)}</Th>
                {view.alarmBeside && <Th>Alarm-basis SoC</Th>}
                <Th>Source</Th>
              </tr>
            </thead>
            <tbody>
              {view.hours.map((h) => (
                <HourRow key={h.ts} h={h} zone={zone} alarmSocPct={view.alarmBeside ? h.alarmSocPct : undefined} solarShown={solarReason == null} />
              ))}
            </tbody>
          </table>
        </div>
      </Expander>
    </div>
  );
}

function HourRow({ h, zone, alarmSocPct, solarShown }: { h: ForecastHour; zone: string | undefined; alarmSocPct?: number | null; solarShown: boolean }) {
  // v1.216.7 — no PV forecast: no source is named for a figure not shown (forecastText.hourSourceBadge).
  const source = hourSourceBadge(solarShown, h.modelled);
  return (
    <tr className="border-t border-line/50">
      <td className="py-1 pr-4 text-ink font-medium">{tsHourIn(h.ts, zone)}</td>
      <td className="py-1 pr-4">{h.cloudCoverPct != null ? `${Math.round(h.cloudCoverPct)}%` : '—'}</td>
      <td className="py-1 pr-4">{h.ghiWm2 != null ? `${h.ghiWm2} W/m²` : '—'}</td>
      {/* v1.216.7 — no PV forecast: the hour's 0 W is no forecast, so none is printed. */}
      <td className="py-1 pr-4 font-semibold text-ink">{solarShown ? fmtW(h.forecastPvW) : '—'}</td>
      <td className="py-1 pr-4">{fmtW(h.forecastLoadW)}</td>
      <td className="py-1 pr-4">{h.projectedSocPct != null ? `${h.projectedSocPct}%` : '—'}</td>
      {/* v1.195.0 — on the restored basis, the runway alarm's SoC path beside it. */}
      {alarmSocPct !== undefined && <td className="py-1 pr-4 text-muted">{alarmSocPct != null ? `${alarmSocPct}%` : '—'}</td>}
      <td className="py-1">
        <span className={`badge text-[9px] ${source.tone === 'ok' ? 'badge-ok' : 'badge-muted'}`}>{source.label}</span>
      </td>
    </tr>
  );
}

/* ── Card 2 — learned response model & panel inference ── */

function ModelCard({ fc }: { fc: DayForecast }) {
  const site = useSite();
  const m = fc.solarModel;
  // v1.218.0 — this card is the Cores' own fit. While the forecast above shows the panel display basis, its
  // not-fitted lines say so and name what that forecast uses instead (forecastText.panelForecastSentence).
  const shownView = forecastView(fc);
  const words = shownView.solarWords;
  const panel: PanelShown | null = words
    ? { anyModelled: anyModelledHour(shownView.hours), hasWeather: fc.hasWeather, coreRecords: words.coreRecords }
    : null;
  const daylight = m.hourly.filter((h) => h.coeff != null || h.observedMaxPvW > 0);
  const fleetPeak = peakResponse(m);
  const centroidHour = productionCentroidHour(m);
  // v0.41.0 (Copilot follow-up) — centroidHour ∈ [0,23], but Math.round can spill to 24
  // (e.g. 23.6 → 24). fmtHour() wraps that to "12 AM" and orientation(24) returns a
  // "west-facing" label → a contradictory "Peak output around 12 AM — west-facing". Clamp
  // the rounded hour into [0,23] before formatting/classifying.
  const centroidHourRounded =
    centroidHour != null ? Math.min(23, Math.max(0, Math.round(centroidHour))) : null;

  return (
    <div className="card">
      <SectionHeader
        accent="solar"
        title="Learned response model · equipment-tuned"
        takeaway={
          <>
            {learnedModelNotFittedText(solarNotForecastReason(fc), m.pairCount, panel) ?? <>
            Fit from {m.pairCount} hourly (GHI, PV) pairs over {m.historyDays.toFixed(1)} days · peak{' '}
            {/* v0.41.0 (Copilot follow-up) — render the GATED peak (fleetPeak = peakResponse(m),
                brightness/sample-gated since v1.20.0) not raw m.peakCoeff: the backend gate can
                legitimately leave peakCoeff at 0 on thin early history while the table still shows
                raw coefficients, which would make a "0.0 W per W/m²" headline contradict the rows
                below it. */}
            {fleetPeak ? `${fleetPeak.coeff!.toFixed(1)} W per W/m²` : 'still calibrating'}.
            </>}
          </>
        }
        info={
          <>
            Rather than a generic cloud-derate, the model pairs every hour of recorded PV with
            Open-Meteo's <em>historical</em> solar radiation for that same hour, groups by hour-of-day,
            and fits a response coefficient — watts of PV per W/m² of GHI. That single number bakes in
            array size, orientation, inverter clipping and time-of-day shading.
          </>
        }
      />

      <SoilingNote fc={fc} panel={panel} />

      {daylight.length === 0 ? (
        <div className="text-sm text-muted mb-4">{modelFallbackText(solarNotForecastReason(fc), panel)}</div>
      ) : (
        // Purely-predictive per-hour response coefficients — collapsed per
        // readability rules (no live/alarm content; the fleet-peak headline is
        // already in the takeaway above).
        <Expander label="Response coefficient by hour-of-day" count={daylight.length}>
          <div className="overflow-x-auto">
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr className="text-muted text-left">
                  <Th>Hour</Th>
                  <Th>Coefficient</Th>
                  <Th>Fit R²</Th>
                  <Th>Samples</Th>
                  <Th>Observed peak PV</Th>
                </tr>
              </thead>
              <tbody>
                {daylight.map((h) => (
                  <CoeffRow key={h.hour} h={h} peakHour={fleetPeak?.hour ?? null} />
                ))}
              </tbody>
            </table>
          </div>
        </Expander>
      )}

      <div className="text-xs uppercase tracking-widest text-muted mb-1.5 mt-4">Panel-position inference</div>
      <div className="space-y-1.5 text-sm">
        {centroidHourRounded != null ? (
          <Inference
            label="Fleet"
            detail={`Peak output around ${fmtHour(centroidHourRounded)} — ${orientation(centroidHourRounded, site)}${
              fleetPeak ? ` (strongest learned response ${fleetPeak.coeff!.toFixed(1)} W per W/m² at ${fmtHour(fleetPeak.hour)})` : ''
            }.`}
          />
        ) : (
          <div className="text-muted">{orientationNotInferredText(solarNotForecastReason(fc), panel)}</div>
        )}
        {fc.deviceModels.map((dm) => (
          <DeviceInference key={dm.sn} dm={dm} site={site} />
        ))}
      </div>
    </div>
  );
}

// v1.20.0 (review fix) — badge by IDENTITY with the gated winner, not by raw-coefficient
// comparison against m.peakCoeff. The old `coeff >= peak - 0.001` predicate was dormant while
// peakCoeff was 0; once the F21 gate un-starves the headline it would badge any UNGATED row
// whose raw slope exceeds the gated peak — on this fleet, the inflated 6 AM dawn slope
// (~19 W per W/m² at ~150 W/m² mean GHI) — re-displaying the exact orientation mislabel the
// gate exists to prevent, right beside a takeaway naming a different peak.
function CoeffRow({ h, peakHour }: { h: HourResponse; peakHour: number | null }) {
  const isPeak = peakHour != null && h.hour === peakHour;
  return (
    <tr className="border-t border-line/50">
      <td className="py-1 pr-4 text-ink font-medium">{fmtHour(h.hour)}</td>
      <td className="py-1 pr-4 font-semibold text-ink">
        {h.coeff != null ? `${h.coeff.toFixed(1)} W per W/m²` : '—'}
        {isPeak && <span className="badge badge-ok text-[9px] ml-1.5">peak</span>}
      </td>
      <td className="py-1 pr-4">{h.coeff != null ? h.r2.toFixed(2) : '—'}</td>
      <td className="py-1 pr-4">{h.samples}</td>
      <td className="py-1">{h.observedMaxPvW > 0 ? fmtW(h.observedMaxPvW) : '—'}</td>
    </tr>
  );
}

function DeviceInference({ dm, site }: { dm: DeviceSolarModel; site: Site | null }) {
  const whole = peakResponse(dm.model);
  const hv = peakResponse(dm.hv);
  const lv = peakResponse(dm.lv);
  if (!whole && !hv && !lv) {
    // v0.41.0 (Copilot follow-up) — peakResponse() now returns null both when there's no
    // PV at all AND when PV exists but no hour clears the brightness/sample gate (v1.20.0).
    // Don't claim "No recorded PV" in the latter case: productionCentroidHour() keys off
    // observedMaxPvW (raw production, fit-independent), so it tells the two apart truthfully.
    const hasPv = productionCentroidHour(dm.model) != null;
    return (
      <Inference
        label={dm.device}
        detail={
          hasPv
            ? 'PV recorded, but the GHI→PV response is still calibrating — not enough bright, well-sampled hours to infer orientation yet.'
            // v1.191.0 — today's line unless the server says what the unit is (plan 3.8 S3).
            : noPvDetail(benchSpareFlag(site, dm.sn))
        }
        muted
      />
    );
  }
  const pairs = dm.model.pairCount;
  const lowConf = pairs < 15;
  const parts: string[] = [];
  if (whole) parts.push(`array peaks ${fmtHour(whole.hour)}`);
  if (hv) parts.push(`HV string ${fmtHour(hv.hour)}`);
  if (lv) parts.push(`LV string ${fmtHour(lv.hour)}`);
  let note = '';
  if (hv && lv) {
    if (hv.hour < lv.hour) note = ' — HV string sees the sun earlier (more easterly)';
    else if (lv.hour < hv.hour) note = ' — LV string sees the sun earlier (more easterly)';
    else note = ' — both strings track together';
  }
  const conf = lowConf ? ` · low confidence — only ${pairs} paired hours of data so far` : '';
  return <Inference label={dm.device} detail={`${parts.join(' · ')}${note}${conf}.`} muted={lowConf} />;
}

function Inference({ label, detail, muted }: { label: string; detail: string; muted?: boolean }) {
  return (
    <div className="flex gap-3">
      <span className="text-accent font-semibold shrink-0 w-20">{label}</span>
      <span className={muted ? 'text-muted' : 'text-ink'}>{detail}</span>
    </div>
  );
}

function Th({ children }: { children: ReactNode }) {
  return <th className="font-medium py-1 pr-4">{children}</th>;
}

function Tile({ label, value, sub, accent }: { label: string; value: string; sub?: string; accent?: string }) {
  return (
    <div className="bg-panel2/60 border border-line rounded-md p-3">
      <div className="text-[10px] uppercase tracking-widest text-muted">{label}</div>
      <div className={`text-xl font-semibold mt-1 tabular-nums ${accent ?? ''}`}>{value}</div>
      {sub && <div className="text-[10px] text-muted mt-1">{sub}</div>}
    </div>
  );
}

/** Panel-soiling status derived from the clear-sky response coefficient. */
function SoilingNote({ fc, panel }: { fc: DayForecast; panel: PanelShown | null }) {
  const s = fc.soiling;
  const bad = s != null && s.dropPct >= 12;
  return (
    <div className={`border rounded-md px-3 py-2 text-sm mb-4 ${bad ? 'border-warn/55 bg-warn/10' : 'border-line bg-panel2/50'}`}>
      <span className="text-[10px] uppercase tracking-widest text-muted mr-2">Soiling</span>
      {s == null
        ? soilingNotAssessedText(solarNotForecastReason(fc), panel)
        : s.dropPct >= 12
          ? `Clear-sky output is ~${s.dropPct}% below the cleanest day on record (${s.cleanDays} clear days analysed) — consistent with dust on the panels. A wash should recover most of it.`
          : s.dropPct >= 6
            ? `Clear-sky output is ~${s.dropPct}% below the clean-day baseline — minor soiling, worth watching (${s.cleanDays} clear days analysed).`
            : `Panels are tracking their clean-day baseline — no soiling detected (${s.cleanDays} clear days analysed).`}
    </div>
  );
}
