/**
 * forecastText.ts — the hour labels of the Solar page's forecast cards (ForecastDetail.tsx).
 *
 * The server computes the forecast and the learned response table on the site clock: the table's
 * rows are site hours, and GET /api/forecast stamps the zone it worked in (`siteTimeZone`, v1.191.1).
 * An instant the page labels (an hourly projection row, the projected low) is written in that zone,
 * so it names the same hour as the table and the server's own text. Pure, so the server suite runs
 * it (server/test/webSiteTime.test.ts).
 *
 * v1.216.7 — also the wording both forecast cards (the dashboard's ForecastCard and the Solar tab's
 * ForecastDetail) share for the solar basis, the projected low and the time each projected SoC applies
 * to (server/test/forecastSolarBasisText.test.ts).
 */

import { zonedHourIn, fmtLocaleIn } from '../siteTime';
import { notEvaluatedCaption } from '../notEvaluated';
import type { AlarmSolar } from '../types';

const HOUR_MS = 3_600_000;

/** "12 AM", "11 AM", "2 PM" for an hour of the day (any integer; wrapped into 0–23). */
export function fmtHour(h: number): string {
  const hr = ((h % 24) + 24) % 24;
  if (hr === 0) return '12 AM';
  if (hr === 12) return '12 PM';
  return hr < 12 ? `${hr} AM` : `${hr - 12} PM`;
}

/** v1.191.1 — the hour label of an instant in the site zone `zone`; it read the browser's clock.
 *  '—' without a zone (an older server) or for an invalid instant: no hour rather than the browser's. */
export function tsHourIn(ts: number, zone: string | null | undefined): string {
  const h = zonedHourIn(ts, zone);
  return h == null ? '—' : fmtHour(h);
}

/* ── v1.216.7 — when a projected SoC applies ─────────────────────────────────────────────────── */

/**
 * v1.216.7 — how far after its row's hour stamp each projected SoC applies (ms), or 0 to leave it on the
 * stamp. The server walks the pool from its reading at the build time (`generatedAt`) one full hour per
 * row, so hours[k].projectedSocPct is the state k+1 hours after the build. The row is stamped at
 * startHour + k·1 h, with startHour the first whole hour after the build, so the SoC curve was drawn up
 * to an hour early (built 19:45:45: the 77.5% "8 PM" point is the 20:45:45 state) and the projected low
 * was labelled with the hour it STARTS in. The shift is generatedAt + 1 h − hours[0].ts, which lies in
 * (0, 1 h] for every forecast the server builds; anything else (an older or hand-built payload with no
 * build time) is left on its stamp, as before.
 */
export function socShiftMs(generatedAt: number | null | undefined, firstHourTs: number | null | undefined): number {
  if (generatedAt == null || firstHourTs == null || !Number.isFinite(generatedAt) || !Number.isFinite(firstHourTs)) return 0;
  const shift = generatedAt + HOUR_MS - firstHourTs;
  return shift > 0 && shift <= HOUR_MS ? shift : 0;
}

/** v1.216.7 — the instant a projected low applies to: its row's stamp plus socShiftMs. null for none. */
export function projectedLowAtMs(
  minSocTs: number | null | undefined,
  generatedAt: number | null | undefined,
  hours: ReadonlyArray<{ ts: number }>,
): number | null {
  if (minSocTs == null || !Number.isFinite(minSocTs)) return null;
  return minSocTs + socShiftMs(generatedAt, hours[0]?.ts);
}

/** v1.216.7 — "Wed 7:45 PM": the projected low's time in the site zone, with its weekday and minute. The
 *  Solar tab printed "7 PM" (no day: at 8 PM on Tuesday it read as a time already past) and the dashboard
 *  "Wed 7 PM" (the hour the step starts in). null without a zone, as fmtLocaleIn. */
export function lowAtLabel(ms: number | null | undefined, zone: string | null | undefined): string | null {
  return fmtLocaleIn(ms, zone, { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

/** v1.216.7 — a projected SoC (the low, and the chart's tooltip), one rule for both cards: one decimal (the
 *  server's precision, and the hour table's). The dashboard printed 33% and the Solar tab 32.5% for the
 *  same 32.5. '—' for none. */
export function fmtProjectedSoc(pct: number | null | undefined): string {
  return pct == null || !Number.isFinite(pct) ? '—' : `${pct.toFixed(1)}%`;
}

/**
 * v1.216.7 — what the projected low's instant (projectedLowAtMs) is, so both cards word it the same way. Each hour
 * carries one PV and one load figure, so the walk is linear within its one-hour step and a low inside the window is a
 * step's end state: its instant IS the low point ('at'). Two lows are not:
 *  - 'window-end': the low is the LAST row. The server keeps the first of equal lows, so a last-row low is below
 *    every earlier hour: the pool was still falling when the projection stopped, and the instant is the window's end,
 *    not a turning point (the runway card's wording for the same shape: runwayText.troughAtHorizonEnd).
 *  - 'empty': a 0.0% low is the walk's clamp at empty. The pool reaches 0 somewhere inside that step, so the step's
 *    end bounds the crossing ('by'); printed as 'at' it was up to an hour later than the modelled depletion.
 * Both need the build time (socShiftMs > 0): without it the label is the row's stamp, not a step's end, and is left
 * as it was ('at').
 */
export type ProjectedLowTiming = 'at' | 'window-end' | 'empty';

export function projectedLowTiming(
  minSoc: number | null | undefined,
  minSocTs: number | null | undefined,
  generatedAt: number | null | undefined,
  hours: ReadonlyArray<{ ts: number }>,
): ProjectedLowTiming {
  if (minSoc == null || minSocTs == null || hours.length === 0 || socShiftMs(generatedAt, hours[0].ts) <= 0) return 'at';
  if (minSocTs === hours[hours.length - 1].ts) return 'window-end';
  return minSoc <= 0 ? 'empty' : 'at';
}

/** v1.216.7 — the line under the projected-low tile on both cards: "at Wed 7:45 PM" for a low point, "by …" for the
 *  window's end or the 0% clamp (projectedLowTiming). null without a time label (no zone). */
export function projectedLowSub(lowAt: string | null, timing: ProjectedLowTiming, windowHours: number): string | null {
  if (lowAt == null) return null;
  if (timing === 'window-end') return `by ${lowAt} · end of the ${windowHours}-h window`;
  return timing === 'empty' ? `by ${lowAt}` : `at ${lowAt}`;
}

/**
 * v1.216.7 — the Solar tab's Runtime note (ForecastDetail). `lowAt` is lowAtLabel(…) (null without a zone) and
 * `timing` projectedLowTiming(…); `solarReason` is solarNotForecastReason(fc): with no PV forecast the walk counts no
 * solar, and a fall below the floor says so. With one it names no cause (v1.218.0): it read "Consumption outpaces solar",
 * also where the day's solar is over its load and the low is before sunrise.
 */
export function forecastRuntimeNote(o: {
  minSoc: number | null;
  reserveSoc: number;
  solarReason: SolarNotForecastReason | null;
  lowAt: string | null;
  timing: ProjectedLowTiming;
  windowHours: number;
}): string {
  if (o.minSoc == null) return 'Battery SoC projection unavailable — not enough history yet.';
  const low = fmtProjectedSoc(o.minSoc);
  const span = `${o.windowHours}-hour window`;
  if (o.minSoc < o.reserveSoc) {
    const lead = o.solarReason != null ? 'With no solar counted — the' : 'The';
    const when = o.lowAt == null ? ''
      : o.timing === 'window-end' ? `, by ${o.lowAt}, the end of the ${span}`
        : o.timing === 'empty' ? `, by ${o.lowAt}` : `, around ${o.lowAt}`;
    return `${lead} backup pool is projected to fall to ${low}, below the ${o.reserveSoc}% reserve floor${when}.`;
  }
  const lowText = o.lowAt == null ? `projected low of ${low}`
    : o.timing === 'window-end' ? `projected to fall to ${low} by ${o.lowAt}, the end of the window`
      : o.timing === 'empty' ? `projected to fall to ${low} by ${o.lowAt}` : `projected low of ${low} around ${o.lowAt}`;
  return `The backup pool does not fall below the ${o.reserveSoc}% reserve floor across the ${span} — ${lowText}.`;
}

/**
 * v1.216.7 — the Solar tab's hour-table SoC column header. Each row's projected SoC is the state socShiftMs after the
 * row's hour stamp (one full step from the build), the instant the low tile prints; "after hour" read as the end of
 * the row's hour, up to 55 min later. Whole minutes, truncated as the tile's clock is. No shift (an older payload): the
 * plain header.
 */
export function projectedSocHeader(shiftMs: number): string {
  const min = Math.floor(shiftMs / 60_000);
  if (!(min > 0)) return 'Proj. SoC';
  return min >= 60 ? 'Proj. SoC (hour + 1 h)' : `Proj. SoC (hour + ${min} min)`;
}

/* ── v1.216.7 — the solar basis ──────────────────────────────────────────────────────────────── */

/** Why solar is not forecast: no Core is reporting ('cores'), or there is no PV history ('no-data'). */
export type SolarNotForecastReason = 'cores' | 'no-data';

/** v1.218.0 — the GET /api/forecast `panelSolar` fields the wording reads (types.ts PanelSolarDisplay). */
export interface PanelSolarInput {
  /** The forecast (generatedAt) it was walked on. */
  forecastTs: number;
  hours: ReadonlyArray<{ ts: number }>;
  /** Site days with a daylight hour that resolved to the panel's reading. */
  panelDays: number;
  /** Hours that took a slot's Core's own records. */
  coreHours: number;
  slotsConnected: number;
  slotsWithReadings: number;
  /** The site day ("2026-12-14") the basis was built as of, and how many site days before the forecast's own that is. */
  asOfDay: string;
  basisDaysOld: number;
  /** The hours the response was fitted on (types.ts PanelSolarDisplay). */
  fit: { usedFullCoverageOnly: boolean; fullHours: number; unionHours: number };
}

/** The GET /api/forecast fields the solar-basis wording reads (all optional: an older server). */
export interface SolarBasisInput {
  pvForecastUnavailable?: boolean;
  /** The Cores the alarm-basis solar model is fitted on (DayForecast.solarModelSns). */
  solarModelSns?: ReadonlyArray<string> | null;
  homeDpusConnected?: number;
  homeDpusReporting?: number;
  /** v1.218.0 — the forecast's build time and hours (the panel display basis is shown only beside its own build). */
  generatedAt?: number;
  hours?: ReadonlyArray<{ ts: number }>;
  /** v1.218.0 — the panel display basis (absent from an older server, null when none was built). */
  panelSolar?: PanelSolarInput | null;
  /** v1.220.0 — whose solar the figures and the runway alarm count (absent from an older server). */
  alarmSolar?: AlarmSolar;
}

/** v1.220.0 — the figures of GET /api/forecast, and the runway alarm, count the panel's own readings: there is one series,
 *  no figure beside it, and solar IS forecast. */
export function panelSolarCounted(fc: Pick<SolarBasisInput, 'alarmSolar'>): boolean {
  return fc.alarmSolar?.basis === 'panel';
}

/** The panel lists connected Cores and none of them feeds the alarm-basis model (solarModelSns empty; an
 *  older server without it: none reporting). */
export function coresNotReporting(fc: SolarBasisInput): boolean {
  if ((fc.homeDpusConnected ?? 0) <= 0) return false;
  return Array.isArray(fc.solarModelSns) ? fc.solarModelSns.length === 0 : (fc.homeDpusReporting ?? 0) === 0;
}

/**
 * v1.216.7 — null while solar IS forecast; otherwise why not. With no PV history at all
 * (pvForecastUnavailable — the PV model reads only the Cores' own records, and with every Core dark past the
 * history window there are none) every hour's solar is a model-less 0 W. The chart drew that 0 W as a
 * "Solar" area under a "cloud-aware" badge and an "equipment-tuned GHI response model" caption.
 * v1.220.0 — on a panel basis the server clears pvForecastUnavailable (its figures are a forecast) and keeps the Cores'
 * own in alarmSolar.coresPvUnavailable: this stays the statement about the Cores' own PV that the model card makes.
 */
export function solarNotForecastReason(fc: SolarBasisInput): SolarNotForecastReason | null {
  if ((fc.alarmSolar?.coresPvUnavailable ?? fc.pvForecastUnavailable) !== true) return null;
  return coresNotReporting(fc) ? 'cores' : 'no-data';
}

/**
 * v1.218.0 — the forecast cards show the PANEL DISPLAY BASIS: the solar the server rebuilt from the panel's own
 * per-slot readings (GET /api/forecast `panelSolar`). Only while solar is otherwise not forecast for want of any Core
 * ('cores': no Core PV in the window and no panel-wired Core read since the add-on started), and only when that basis
 * was walked on THIS forecast (its forecastTs is the forecast's generatedAt) over the same hours. An older server sends
 * none, a Core that returned or PV history back gives another reason (or none), and a basis from another build is not
 * shown: in each the cards read exactly as before.
 */
export function panelSolarShown(fc: SolarBasisInput): boolean {
  const p = fc.panelSolar;
  if (p == null || solarNotForecastReason(fc) !== 'cores') return false;
  if (fc.generatedAt == null || p.forecastTs !== fc.generatedAt) return false;
  const hs = fc.hours ?? [];
  return hs.length > 0 && p.hours.length === hs.length && p.hours.every((h, k) => h.ts === hs[k].ts);
}

/** v1.218.0 — why solar is not forecast ON THE CARDS: null while they show the panel display basis
 *  (panelSolarShown) or, v1.220.0, count the panel's readings (panelSolarCounted), else solarNotForecastReason.
 *  solarNotForecastReason keeps its meaning (no Core PV records). */
export function displaySolarReason(fc: SolarBasisInput): SolarNotForecastReason | null {
  return panelSolarCounted(fc) || panelSolarShown(fc) ? null : solarNotForecastReason(fc);
}

/** v1.218.0 — "Dec 14", the day the panel display basis was last built, once that is not the forecast's own day (the
 *  panel gave no fresh reading to rebuild it on, or none yet since midnight); null on the day itself. */
export function panelBasisAsOf(p: Pick<PanelSolarInput, 'asOfDay' | 'basisDaysOld'>): string | null {
  if (!(p.basisDaysOld > 0)) return null;
  // The day is a site day already: read and written in one zone, so no viewer's zone moves it.
  return new Date(`${p.asOfDay}T12:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
}

/** v1.218.0 — what the caption and the info popover say of the panel display basis beyond "the panel's readings". */
export interface PanelWords {
  /** A slot's Core's own records stand in it. */
  coreRecords: boolean;
  /** panelBasisAsOf. */
  asOf: string | null;
  /** The response was fitted on hours that can miss a slot (too few hours every slot covers). */
  partialFit: boolean;
  /** v1.220.0 — set when the runway alarm counts this solar: on how many of the connected slots, why one is left out, and what
   *  the model card's fit (the Cores' own PV) has to read: 'read' records of Cores read since the start, 'unread' records in the
   *  window of Cores none of which has been read since, 'none' no such record. Null while it counts none of it. */
  counted: { slots: number; of: number; leftOutText: string | null; coresPv: 'read' | 'unread' | 'none' } | null;
}

export function panelWords(p: PanelSolarInput | null): PanelWords | null {
  return p == null ? null : {
    coreRecords: p.coreHours > 0,
    asOf: panelBasisAsOf(p),
    partialFit: !p.fit.usedFullCoverageOnly && p.fit.fullHours < p.fit.unionHours,
    counted: null,
  };
}

/** v1.220.0 — the same for a panel basis the figures themselves count (alarmSolar); null on the Cores' own series. */
export function countedPanelWords(a: AlarmSolar | null | undefined): PanelWords | null {
  return a?.basis !== 'panel' || a.asOfDay == null ? null : {
    coreRecords: (a.coreHours ?? 0) > 0,
    asOf: panelBasisAsOf({ asOfDay: a.asOfDay, basisDaysOld: a.basisDaysOld ?? 0 }),
    partialFit: a.partialFit === true,
    counted: {
      slots: a.slotsCounted, of: a.slotsConnected, leftOutText: a.leftOutText ?? null,
      coresPv: a.coresPvUnavailable ? 'none' : a.slotsRead > 0 ? 'read' : 'unread',
    },
  };
}

/** v1.220.0 — panelSolarBadge for a panel basis the figures count: a slot left out has readings, and is not counted. */
export function countedPanelBadge(a: AlarmSolar): string {
  return panelSolarBadge({
    panelDays: a.panelDays ?? 0, coreHours: a.coreHours ?? 0, slotsConnected: a.slotsConnected, slotsWithReadings: a.slotsCounted,
    asOfDay: a.asOfDay ?? '', basisDaysOld: a.basisDaysOld ?? 0,
  }, true);
}

/** v1.220.0 — "The runway alarm counts this solar"; with a slot left out, that the figures shown leave it out too, and why. */
export function countedByAlarmText(c: NonNullable<PanelWords['counted']>): string {
  return c.slots < c.of
    ? `This is the solar of ${c.slots} of the panel's ${c.of} connected slots${c.leftOutText ? ` (${c.leftOutText})` : ''}, and the runway alarm counts the same.`
    : 'The runway alarm counts this solar.';
}

/** v1.218.0 — the badge beside the card title on the panel display basis: how many days of the panel's readings it
 *  is built from (days with a daylight hour that resolved to the panel's reading), whether a slot's Core's own records
 *  also stand in it, when a connected slot gave it no hour, how many slots did, and the day it was built once that is
 *  not the forecast's own (panelBasisAsOf). */
export function panelSolarBadge(p: Pick<PanelSolarInput, 'panelDays' | 'coreHours' | 'slotsConnected' | 'slotsWithReadings' | 'asOfDay' | 'basisDaysOld'>, counted = false): string {
  const days = p.panelDays === 1 ? '1 day' : `${p.panelDays} days`;
  const core = p.coreHours > 0 ? " and the Cores' own records" : '';
  const slots = p.slotsWithReadings < p.slotsConnected ? counted ? ` · ${p.slotsWithReadings} of ${p.slotsConnected} slots counted` : ` · readings from ${p.slotsWithReadings} of ${p.slotsConnected} slots` : '';
  const asOf = panelBasisAsOf(p);
  return `Solar from ${days} of the panel's readings${core}${slots}${asOf == null ? '' : ` · as of ${asOf}`}`;
}

/** The parenthesis after "the panel's readings" where a slot's Core's own records stand in the basis too. */
const coreRecordsNote = (p: Pick<PanelWords, 'coreRecords'>): string => (p.coreRecords ? " (a slot's Core's own records where they cover an hour)" : '');

/** v1.218.0 — the panel display basis shown, and what made its hours: a fitted response somewhere (`anyModelled`, the
 *  Source column's "model"), a weather forecast (`hasWeather`) and a slot's Core's own records (panelWords). */
export interface PanelShown extends Pick<PanelWords, 'coreRecords'> { anyModelled: boolean; hasWeather: boolean }

/** v1.218.0 — what the forecast above the Solar tab's learned-model card is built from while it shows the panel
 *  display basis: true with a fitted hour, with weather and no fitted hour, and with no weather. */
export function panelForecastSentence(p: PanelShown): string {
  const readings = `the panel's readings${coreRecordsNote(p)}`;
  if (p.hasWeather && p.anyModelled) {
    return `The forecast above uses a response fitted on ${readings} for the hours marked "model", and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others.`;
  }
  return p.hasWeather
    ? `The forecast above uses the typical-day production of ${readings}, scaled by the cloud forecast where it covers the hour.`
    : `The forecast above uses the typical-day production of ${readings}.`;
}

/** v1.216.7 — the badge beside the card title. `fallback` is each card's own label for a forecast built
 *  with no weather ("history only" on the dashboard, "typical-day fallback" on the Solar tab). */
export function solarBadge(
  reason: SolarNotForecastReason | null,
  hasWeather: boolean,
  fallback: string,
): { label: string; tone: 'ok' | 'muted' } {
  if (reason) return { label: 'solar not forecast', tone: 'muted' };
  return hasWeather ? { label: 'cloud-aware', tone: 'ok' } : { label: fallback, tone: 'muted' };
}

/** v1.216.7 — "Solar not forecast — …": the reason in words, for a caption or a takeaway. */
export function solarNotForecastText(reason: SolarNotForecastReason): string {
  return reason === 'cores'
    ? 'Solar not forecast — no Core PV history (Cores not reporting)'
    : 'Solar not forecast — no PV history';
}

const kwhText = (wh: number): string => `${(wh / 1000).toFixed(1)} kWh`;

/** v1.216.7 — the Solar tab forecast card's takeaway. With no PV figure (`pvWh` null: no PV forecast) it says why and
 *  that the projection counts no solar, instead of a solar-vs-load comparison. */
export function forecastTakeaway(pvWh: number | null, loadWh: number, reason: SolarNotForecastReason | null): string {
  return pvWh != null
    ? `≈${kwhText(pvWh)} solar vs ${kwhText(loadWh)} load over the next 24 h.`
    : `${solarNotForecastText(reason ?? 'no-data')}; ${kwhText(loadWh)} load over the next 24 h, projected with no solar.`;
}

/** v1.216.7 — the sentence the Solar tab card's info adds while solar is not forecast; null while it is. */
export function noSolarInfoText(reason: SolarNotForecastReason | null): string | null {
  return reason != null ? `${solarNotForecastText(reason)}: no PV is projected, and the SoC track assumes no solar.` : null;
}

/** v1.216.7 — the hour table's Source badge: 'model' or 'typical' names what made the hour's PV figure; with no PV
 *  forecast (`solarShown` false, the PV cell '—') there is no figure, so neither is named. */
export function hourSourceBadge(
  solarShown: boolean,
  modelled: boolean | undefined,
): { label: 'model' | 'typical' | 'none'; tone: 'ok' | 'muted' } {
  if (!solarShown) return { label: 'none', tone: 'muted' };
  return modelled === true ? { label: 'model', tone: 'ok' } : { label: 'typical', tone: 'muted' };
}

/** v1.216.7 — the line under the dashboard's "Solar next 24h" tile: the typical day, or why there is none (the
 *  not-evaluated caption the rest of the GUI uses). */
export function typicalSolarSub(typicalWh: number | null, reason: SolarNotForecastReason | null): string {
  return typicalWh != null ? `typical ${kwhText(typicalWh)}/day` : notEvaluatedCaption(reason ?? 'no-data');
}

/**
 * v1.216.7 — the caption under the dashboard's forecast chart. While solar is forecast it is the text
 * the card printed before, except that "equipment-tuned GHI response model" is said only when an hour
 * shown IS modelled (`anyModelled`); with weather but no fitted hour every hour is the typical-day curve
 * scaled by the cloud forecast, and the caption says so. With no solar forecast it says that, and that
 * the SoC is integrated with no solar; "Sharpens as more history accumulates" is not printed then.
 */
export function forecastChartCaption(o: {
  reason: SolarNotForecastReason | null;
  hasWeather: boolean;
  anyModelled: boolean;
  reserveSoc: number;
  restored: boolean;
  /** v1.218.0 — set while the panel display basis is shown (panelWords of ForecastView.panel). */
  panel?: Pick<PanelWords, 'coreRecords' | 'counted'> | null;
}): string {
  const reserve = `${o.reserveSoc.toFixed(0)}%`;
  if (o.reason) {
    return `${solarNotForecastText(o.reason)}; load = typical-day curve from history; SoC = current backup pool integrated forward with no solar (red dashed line marks the ${reserve} reserve).`;
  }
  if (o.panel) {
    // v1.218.0 — the panel display basis: the solar is rebuilt from the panel's own per-slot readings, and the dashed
    // line is the runway alarm's, which counts no Core (the basis is shown only then) and so no solar. The walk starts
    // from the panel's last reading however old it is, so the pool is not called "current" here.
    const core = coreRecordsNote(o.panel);
    const panelSolar = o.hasWeather && o.anyModelled
      ? `a response model fitted on the panel's own readings of each slot's solar${core}, applied to the Open-Meteo radiation forecast for the hours it covers, and the typical-day production of those readings, scaled by the cloud forecast where it covers the hour, for the others`
      : o.hasWeather
        ? `the typical-day production of the panel's own readings of each slot's solar${core}, scaled by the Open-Meteo cloud forecast where it covers the hour`
        : `the typical-day production of the panel's own readings of each slot's solar${core}`;
    const alarm = o.panel.counted ? countedByAlarmText(o.panel.counted)
      : "The dashed SoC line is the runway alarm's: it counts solar only from the panel-wired Cores the add-on has read since it started, and there are none.";
    return `Solar = ${panelSolar}; load = typical-day curve from history; SoC = the backup pool at the panel's last reading when this forecast was built, integrated forward (red dashed line marks the ${reserve} reserve). ${alarm} Sharpens as more history accumulates.`;
  }
  const solar = o.hasWeather && o.anyModelled
    ? 'your equipment-tuned GHI response model applied to the Open-Meteo radiation forecast'
    : 'your typical-day production scaled by the Open-Meteo cloud forecast';
  const restored = o.restored
    ? " While home Cores are offline in the cloud, solar and SoC are rebuilt from each offline Core's own recorded production; the dashed SoC line is the runway alarm's, which counts only the Cores the add-on has read since it started."
    : '';
  return `Solar = ${solar}; load = typical-day curve from history; SoC = current backup pool integrated forward (red dashed line marks the ${reserve} reserve).${restored} Sharpens as more history accumulates.`;
}

/** v1.216.7 — the Solar tab's line where the response-coefficient table would be, with no daylight hour
 *  fitted. With no PV history at all (`reason`) the typical-day curve it named is empty too.
 *  v1.218.0 — while the forecast above shows the panel display basis (`panel`), solar IS forecast there: the line says
 *  that this card's model, the Cores' own, has none of their PV in the window, and what the forecast above uses. */
export function modelFallbackText(reason: SolarNotForecastReason | null, panel: PanelShown | null = null): string {
  if (reason && panel) return `No response model from the connected Cores' own PV: none of it is in the forecast's window. ${panelForecastSentence(panel)}`;
  // v1.220.0 — records in the window, of Cores not read since the start or too few to fit: the forecast above is not this fallback.
  if (panel) return `No response model from the Cores the add-on has read since it started: too little of their own PV is paired with sunlight data. ${panelForecastSentence(panel)}`;
  return reason
    ? `${solarNotForecastText(reason)}: there is no response model and no typical-day curve to fall back to.`
    : 'Not enough recorded PV paired with sunlight data yet — the model falls back to a typical-day curve with a cloud derate.';
}

/**
 * v1.216.7 — the Solar tab's learned-model takeaway, orientation and soiling lines while solar is not forecast. Each is
 * fitted only from the Cores' own PV records; with none, "Fit from 0 hourly (GHI, PV) pairs over 0.0 days · peak still
 * calibrating", "Not enough recorded PV yet…" and "Needs at least 6 clear-sky days…" read as data still accruing. They
 * use the not-evaluated caption the rest of the tab uses (the array-response card's "Not evaluated · Cores not
 * reporting — …"). `reason` is solarNotForecastReason(fc); null keeps each card's own wording.
 */
const notEvaluatedLead = (reason: SolarNotForecastReason): string => {
  const c = notEvaluatedCaption(reason);
  return c.charAt(0).toUpperCase() + c.slice(1);
};

/* v1.218.0 — `panel` (PanelShown): the forecast above shows the panel display basis. This card stays the Cores' own fit,
 * so each line names the Cores' own PV (the panel's readings are recorded PV too, and are not what it reads), and the
 * takeaway says what the forecast above uses instead (panelForecastSentence). */
export function learnedModelNotFittedText(reason: SolarNotForecastReason | null, pairCount: number, panel: PanelShown | null = null): string | null {
  if (pairCount > 0 || (!reason && !panel)) return null;
  // v1.220.0 — records in the window, and none of a Core read since the start: not "still calibrating" beside a fitted forecast.
  if (!reason) return `Not fitted — no hour of PV recorded by the Cores the add-on has read since it started is paired with sunlight data. ${panelForecastSentence(panel!)}`;
  if (panel) return `${notEvaluatedLead(reason)} — no hour of the Cores' own PV is paired with sunlight data, so this model is not fitted. ${panelForecastSentence(panel)}`;
  return `${notEvaluatedLead(reason)} — no hour of PV is paired with sunlight data, so no response is fitted.`;
}

/** v1.220.0 — ask for the forecast again in a minute (the runway card's own cadence): while it waits for a basis after a start, and
 *  while its text says that the runway alarm counts the panel's solar, which the alarm can stop doing from one minute to the next. */
export function forecastRecheckSoon(fc: { homeBasisPending?: boolean; alarmSolar?: { basis: string } | null }): boolean {
  return fc.homeBasisPending === true || fc.alarmSolar?.basis === 'panel';
}

export function orientationNotInferredText(reason: SolarNotForecastReason | null, panel: PanelShown | null = null): string {
  if (!reason && panel) return 'Not inferred — array orientation is inferred from PV recorded by the Cores the add-on has read since it started.';
  if (reason && panel) return `${notEvaluatedLead(reason)} — array orientation is inferred from the Cores' own recorded PV.`;
  return reason
    ? `${notEvaluatedLead(reason)} — array orientation is inferred from recorded PV.`
    : 'Not enough recorded PV yet to infer array orientation.';
}

export function soilingNotAssessedText(reason: SolarNotForecastReason | null, panel: PanelShown | null = null): string {
  if (!reason && panel) return 'Not assessed — soiling needs at least 6 clear-sky days of PV from each of two or more Cores the add-on has read since it started.';
  if (reason && panel) return `${notEvaluatedLead(reason)} — soiling is assessed from the Cores' own recorded PV on clear-sky days.`;
  return reason
    ? `${notEvaluatedLead(reason)} — soiling is assessed from recorded PV on clear-sky days.`
    : 'Needs at least 6 clear-sky days of recorded history to assess panel soiling.';
}
