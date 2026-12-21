/**
 * v1.183.0 — small card wording rules. Pure (run by server/test/auditLastThree.test.ts; the v1.216.7
 * Core-card rules, and the slot each Core card falls back on (coreSlotFallbacks), by
 * server/test/dpuCardPanelFallback.test.ts).
 */
import { fmtW } from '../format';
import {
  countedByAlarmText, countedPanelBadge, countedPanelWords, fmtProjectedSoc, noSolarInfoText, panelSolarBadge, panelSolarShown, panelWords,
  type PanelSolarInput, type PanelWords, type SolarNotForecastReason,
} from './forecastText';
import type { AlarmSolar } from '../types';
import type { DeviceSnapshot, Shp2EnergySource, Shp2Projection } from '../types';
import { allPanels, connectedSourceListings } from '../shp2Membership';
import { panelReadingFresh } from '../pages/batteryPanelModel';

export type Tone = 'bad' | 'warn' | 'ok' | 'muted';

/**
 * The Forecast card's Outlook. With no projection at all (minProjectedSoc null — no SoC basis,
 * cold history) it fell through to a green "Comfortable": the most reassuring word, shown exactly
 * when nothing had been projected. No projection now reads "—" in a neutral tone.
 */
export function outlookOf(minProjectedSoc: number | null, reserveSoc: number): { label: string; tone: Tone } {
  if (minProjectedSoc == null) return { label: '—', tone: 'muted' };
  if (minProjectedSoc < reserveSoc) return { label: 'Tight', tone: 'bad' };
  if (minProjectedSoc < reserveSoc + 15) return { label: 'Watch', tone: 'warn' };
  return { label: 'Comfortable', tone: 'ok' };
}

/**
 * The DPU card's countdown. The vendor's remainTime is time-to-FULL while charging and
 * time-to-EMPTY while discharging; the card labelled both "remain", so a charge countdown read as
 * a runtime. batAmp (project.ts) is positive while charging, negative while discharging.
 */
export function remainSuffix(batAmp: number | null | undefined): string {
  if (batAmp == null || !Number.isFinite(batAmp)) return 'remaining';
  if (batAmp > 0.5) return 'to full';
  if (batAmp < -0.5) return 'to empty';
  return 'remaining';
}

/** The same rule for a pack readout labelled on its own (Thermal page): "To full" while its input
 *  exceeds its output, "To empty" while its output does, else "Remaining". */
export function packCountdownLabel(inputWatts: number | null | undefined, outputWatts: number | null | undefined): string {
  const net = (inputWatts ?? 0) - (outputWatts ?? 0);
  if (inputWatts == null && outputWatts == null) return 'Remaining';
  return net > 5 ? 'To full' : net < -5 ? 'To empty' : 'Remaining';
}

/**
 * The Strategy tab's note for a circuit the SHP2 lists with `loadIsEnable: false`. That flag is
 * from the panel's LoadStrategyCfg — whether the circuit takes part in its load-priority strategy —
 * not the relay: the tab struck such a circuit through as "turned off in the SHP2" while it was
 * drawing power. Null when the circuit is in the strategy.
 */
export function strategyExclusion(loadIsEnable: boolean | null | undefined, watts: number | null | undefined): { badge: string; note: string } | null {
  if (loadIsEnable !== false) return null;
  const drawing = watts != null && watts > 1;
  return {
    badge: 'not in strategy',
    note: drawing
      ? `not in the SHP2's load strategy — still powered, drawing ${Math.round(watts!)} W`
      : "not in the SHP2's load strategy",
  };
}

/** A Delta Pro Ultra carries one to five battery packs (hardware maximum). */
export const DPU_MAX_PACKS = 5;

/**
 * v1.187.18 — the DPU card's pack tiles: one per pack NUMBER the Core reports, or null when the
 * count is unknown. The card drew `p?.packs.length ?? 5` tiles: a Core with no direct projection
 * (after a restart while it is cloud-offline, and briefly at every boot) showed "5 battery packs"
 * and five placeholders whatever it holds — Core 4 has run on four since 2026-09-20. The count is
 * the larger of the packs present and the Core's own valid pack count (bpNum, 1–5), and tiles are
 * keyed by number, so a pack the projection is missing keeps its own position as a placeholder.
 * Null (no projection, or no packs and no valid count) renders one line instead of tiles.
 */
export function dpuPackSlots(
  p: { packCount: number | null; packs: ReadonlyArray<{ num: number }> } | null | undefined,
): number[] | null {
  if (!p) return null;
  const nums = new Set<number>();
  const bp = p.packCount;
  if (bp != null && Number.isInteger(bp) && bp >= 1 && bp <= DPU_MAX_PACKS) {
    for (let n = 1; n <= bp; n++) nums.add(n);
  }
  for (const pk of p.packs) if (Number.isInteger(pk.num) && pk.num >= 1) nums.add(pk.num);
  return nums.size > 0 ? [...nums].sort((a, b) => a - b) : null;
}

/** v1.195.0 — the fields of a forecast hour forecastView reads (web/src/types.ts ForecastHour). */
export interface ForecastHourLike {
  ts: number;
  forecastPvW: number;
  projectedSocPct: number | null;
}
/** v1.195.0 — one hour of the restored basis (DayForecast.hoursDisplay): its solar, its projected SoC
 *  and the restored model's own flag for the hour (the "model" / "typical" source badge). */
export interface ForecastHourDisplayLike extends ForecastHourLike {
  modelled?: boolean;
}
/** v1.195.0 — the fields of GET /api/forecast forecastView reads. The display fields are optional:
 *  an older server sends none of them, and the view is then the alarm basis, as before. */
export interface ForecastViewInput<H extends ForecastHourLike> {
  hours: ReadonlyArray<H>;
  forecastPvWhNext24: number;
  typicalPvWhPerDay: number;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
  forecastPvWhNext24Display?: number;
  typicalPvWhPerDayDisplay?: number;
  hoursDisplay?: ReadonlyArray<ForecastHourDisplayLike>;
  minProjectedSocDisplay?: number | null;
  minProjectedSocTsDisplay?: number | null;
  restoredCoreCount?: number;
  pvForecastUnavailable?: boolean;
  /** v1.195.0 — built while a home Core listed ONLINE had sent no first reading yet (the boot race;
   *  DayForecast.homeBasisPending). Such a Core is restored from its records but is not offline. */
  homeBasisPending?: boolean;
  /** v1.218.0 — what forecastText.panelSolarShown reads: the build time, the Cores counted and listed, and the
   *  panel display basis (GET /api/forecast `panelSolar`; absent from an older server). */
  generatedAt?: number;
  solarModelSns?: ReadonlyArray<string> | null;
  homeDpusConnected?: number;
  homeDpusReporting?: number;
  panelSolar?: PanelSolarViewInput | null;
  /** v1.220.0 — whose solar the figures count (types.ts AlarmSolar; absent from an older server). */
  alarmSolar?: AlarmSolar;
}
/** v1.218.0 — the `panelSolar` fields forecastView reads (types.ts PanelSolarDisplay). */
export interface PanelSolarViewInput extends PanelSolarInput {
  pvWhNext24: number;
  typicalPvWhPerDay: number;
  hours: ReadonlyArray<{ ts: number; forecastPvW: number; projectedSocPct: number | null; modelled: boolean }>;
  minProjectedSoc: number | null;
  minProjectedSocTs: number | null;
}
/** v1.195.0 — what the forecast cards show (forecastView). */
export interface ForecastView<H extends ForecastHourLike> {
  /** The solar and SoC figures are the RESTORED display basis: home Cores are offline in the cloud
   *  and their own recorded production stands in for them. */
  restored: boolean;
  /** How many offline Cores were restored (0 unless `restored`). */
  restoredCores: number;
  /** v1.195.0 (review) — `restored`, on a forecast built while a home Core listed online had not sent
   *  its first reading (homeBasisPending, at most HOME_BASIS_PENDING_MAX_MS after a restart). Some of
   *  the restored Cores are then not offline, and the badge does not call them so. */
  pending: boolean;
  /** Solar over the next 24 h (Wh); null when there is no PV history to project from. */
  pvWh: number | null;
  typicalWh: number | null;
  minSoc: number | null;
  minSocTs: number | null;
  /** The hours to draw: load from the forecast; solar, projected SoC and the model flag from the
   *  restored basis when `restored`. `alarmSocPct` is the runway alarm's own SoC path, set only when
   *  `restored` (the chart's dashed line); `alarmPvW` the alarm's solar. */
  hours: Array<H & { alarmSocPct: number | null; alarmPvW: number }>;
  /** The runway alarm's basis (the panel-wired Cores the add-on has read since it started), for the line beside the tiles. */
  alarm: { pvWh: number; minSoc: number | null; minSocTs: number | null };
  /** v1.218.0 — the figures are the PANEL DISPLAY BASIS (forecastText.panelSolarShown): solar from the panel's own
   *  per-slot readings, while no Core PV is in the window and no Core is counted. Null otherwise (and never while
   *  `restored`). The hours then carry the alarm's SoC path (`alarmSocPct`) as on the restored basis. */
  panel: PanelSolarViewInput | null;
  /** v1.218.0 — the alarm basis is shown beside the figures (its line, its dashed SoC path, its table column):
   *  `restored` or `panel`. */
  alarmBeside: boolean;
  /** v1.220.0 — what the figures' panel readings are, for the caption, the info popover and the model card: the panel basis
   *  the figures COUNT (alarmSolar 'panel': one series, `panel` null and nothing beside it) or the display basis
   *  (`panel`); null on neither. And the badge that names them. */
  solarWords: PanelWords | null;
  solarBadgeText: string | null;
  /** v1.220.0 — why the figures leave the panel's readings out, where no alarm line beside them says it (alarmBasisLine). */
  notCountedText: string | null;
}

/**
 * v1.195.0 — the forecast cards' figures. While every home Core was offline in the EcoFlow cloud the
 * cards showed the RUNWAY ALARM's basis — the Cores reporting live, here none — so they read 0 kWh of
 * solar, a projected low of 0% and a "Tight" outlook, while Home Assistant's forecast solar sensor
 * showed the restored ~50 kWh. With any Core restored (restoredCoreCount > 0: an offline Core with a
 * recorded PV history, and the per-hour restored series present) the cards now show the restored
 * basis: the solar and the projected SoC rebuilt from each offline Core's own recorded production,
 * labelled as restored, with the alarm basis beside it (`alarm`). While a home Core listed online has
 * not sent its first reading (homeBasisPending) the label says so instead of calling it offline
 * (`pending`). With none restored the view is the alarm basis (with every Core reporting the two are
 * equal), as is a payload from an older server. No PV history at all (pvForecastUnavailable) shows no
 * solar figure: the server's 0 there is not a forecast. PURE (run by
 * server/test/forecastDisplayBasis.test.ts).
 */
export function forecastView<H extends ForecastHourLike>(fc: ForecastViewInput<H>): ForecastView<H> {
  const restored = (fc.restoredCoreCount ?? 0) > 0 && fc.hoursDisplay != null;
  // v1.218.0 — the panel display basis, only beside the forecast it was walked on and only off the restored basis.
  const panel = !restored && panelSolarShown(fc) ? fc.panelSolar! : null;
  const byTs = new Map<number, ForecastHourDisplayLike>(
    (restored ? fc.hoursDisplay! : panel ? panel.hours : []).map((d) => [d.ts, d] as const),
  );
  const noPv = fc.pvForecastUnavailable === true;
  const counted = countedPanelWords(fc.alarmSolar);
  return {
    restored,
    restoredCores: restored ? fc.restoredCoreCount! : 0,
    // v1.220.0 — the server also marks the forecast pending while its first panel basis is built: the Cores' own mark is apart.
    pending: restored && (fc.alarmSolar?.coresPending ?? fc.homeBasisPending) === true,
    pvWh: panel ? panel.pvWhNext24 : noPv ? null : restored ? (fc.forecastPvWhNext24Display ?? fc.forecastPvWhNext24) : fc.forecastPvWhNext24,
    typicalWh: panel ? panel.typicalPvWhPerDay : noPv ? null : restored ? (fc.typicalPvWhPerDayDisplay ?? fc.typicalPvWhPerDay) : fc.typicalPvWhPerDay,
    minSoc: panel ? panel.minProjectedSoc : restored ? (fc.minProjectedSocDisplay ?? null) : fc.minProjectedSoc,
    minSocTs: panel ? panel.minProjectedSocTs : restored ? (fc.minProjectedSocTsDisplay ?? null) : fc.minProjectedSocTs,
    panel,
    alarmBeside: restored || panel != null,
    notCountedText: !restored && !panel && fc.alarmSolar?.whyText ? panelNotCounted(fc.alarmSolar.whyText) : null,
    solarWords: counted ?? panelWords(panel),
    solarBadgeText: counted ? countedPanelBadge(fc.alarmSolar!) : panel ? panelSolarBadge(panel) : null,
    hours: fc.hours.map((h) => {
      const d = byTs.get(h.ts);
      return d
        ? {
          ...h, forecastPvW: d.forecastPvW, projectedSocPct: d.projectedSocPct,
          // The source badge names the model that made the figure shown, the restored one.
          ...(d.modelled != null ? { modelled: d.modelled } : {}),
          alarmSocPct: h.projectedSocPct, alarmPvW: h.forecastPvW,
        }
        : { ...h, alarmSocPct: null, alarmPvW: h.forecastPvW };
    }),
    alarm: { pvWh: fc.forecastPvWhNext24, minSoc: fc.minProjectedSoc, minSocTs: fc.minProjectedSocTs },
  };
}

/** v1.195.0 — the badge beside the coverage badge while the forecast is on the restored basis.
 *  v1.195.0 (review) — `pending` (ForecastView.pending): at a restart a Core listed online whose first
 *  reading has not landed is restored from its records too, for up to HOME_BASIS_PENDING_MAX_MS. It is
 *  not offline, and the badge read "Solar restored from 3 offline Cores' records" at every restart. */
export function restoredSolarBadge(n: number, pending: boolean): string {
  const cores = n === 1 ? "1 Core's" : `${n} Cores'`;
  return pending ? `Solar from ${cores} records (first reading pending)`
    : n === 1 ? "Solar restored from 1 offline Core's records" : `Solar restored from ${n} offline Cores' records`;
}

const panelNotCounted = (whyText: string): string => `The panel's own solar readings are not counted: ${whyText}`;

/** v1.195.0 — the line under the tiles while the forecast is on the restored basis: the figures the
 *  runway alarm (and the projected-dip alert, the calendar's dip event and Home Assistant's
 *  projected-low sensors) uses. v1.216.7 (final review) — the low on the projected-SoC rule both cards use
 *  (forecastText.fmtProjectedSoc, one decimal): rounded to a whole percent, a 9.6% low beside a 10% reserve read
 *  "low 10%", at the floor rather than under it, beside a "Projected low SoC" tile printing one decimal. */
export function alarmBasisLine(alarm: ForecastView<ForecastHourLike>['alarm'], a?: AlarmSolar): string {
  const low = fmtProjectedSoc(alarm.minSoc);
  // v1.218.0 — "reporting Cores only" said more than the alarm reads: its solar counts the panel-wired Cores the
  // add-on has read since it started (DayForecast.solarModelSns), reporting now or not.
  return `Runway alarm basis (panel-wired Cores the add-on has read since it started): ${(alarm.pvWh / 1000).toFixed(1)} kWh solar, low ${low}${
    // v1.220.0 — and why the panel's readings are not in it, where a Core it misses would need them.
    a?.whyText ? `. ${panelNotCounted(a.whyText)}` : ''}`;
}

/**
 * v1.216.7 (final review) — the Solar tab forecast card's info popover (ForecastDetail). It said "Each hour's GHI is
 * run through the equipment-tuned response model (below) to project PV" whatever the forecast held:
 *  - no PV forecast (`reason`, solarNotForecastReason): the same popover then added "no PV is projected";
 *  - no hour modelled (`anyModelled` false, forecastChart.anyModelledHour on the hours shown): every hour is the
 *    typical-day curve, and the model card below says so;
 *  - no weather (`hasWeather` false): there is no GHI or cloud forecast at all, and each hour is the typical-day curve
 *    unscaled (analytics.ts forecastHourPvW);
 *  - the restored basis (`restored`): the hours marked "model" come from the model refitted with the restored Cores'
 *    records, not the reporting Cores' fit the card below shows.
 * Night hours have no fitted response, so even with a model only the hours the Source column marks "model" use it.
 * v1.216.7 (final review, round 2) — (a) a typical-day hour's PV is "based on" the typical-day production, not "is" it:
 * every hour, typical-day or modelled, is also multiplied by the forecast's PV bias correction (analytics.ts
 * pvBiasFactor, 1.0 until enough days are scored, clamped 0.5–1.2), a field the web Forecast type does not carry, so
 * the text does not name its value. (b) The refit is "with the restored Cores'" records, not "each offline Core's":
 * for up to HOME_BASIS_PENDING_MAX_MS (10 min) after a restart a restored Core can be listed online with its first
 * reading pending (ForecastView.pending), and it is not offline.
 */
export function forecastInfoText(o: {
  reason: SolarNotForecastReason | null;
  hasWeather: boolean;
  anyModelled: boolean;
  restored: boolean;
  /** v1.218.0 — set while the panel display basis is shown (forecastText.panelWords of ForecastView.panel). */
  panel?: PanelWords | null;
}): string {
  const weather = o.hasWeather
    ? 'Open-Meteo supplies an hourly cloud-cover and solar-radiation (GHI) forecast for your location.'
    : 'No Open-Meteo cloud-cover or solar-radiation (GHI) forecast was on hand when this forecast was built.';
  if (o.reason != null) {
    return `${weather} ${noSolarInfoText(o.reason)} The SoC track — the runtime forecast — integrates the typical-day load curve alone.`;
  }
  if (o.panel) {
    // v1.218.0 — the panel display basis (analytics.ts panelSolarForCards): the panel's per-slot readings over the
    // last 30 days, on the days the night plan's checks admitted; the response model below is the Cores' own. A basis
    // last built on an earlier day (no fresh panel reading since) names that day: its 30 days end there.
    const over = o.panel.asOf == null ? 'over the last 30 days'
      : o.panel.counted ? `over the 30 days before ${o.panel.asOf}, the day of the newest readings that passed those checks`
        : `over the 30 days before ${o.panel.asOf}, when this basis was last built (it is built only on a fresh panel reading)`;
    const core = o.panel.coreRecords ? ", and from a slot's Core's own records where they cover an hour" : '';
    const source = `The solar here is rebuilt from the panel's own readings of each slot's solar ${over}, on days that passed the add-on's checks, among them a 7-day energy balance and a daily solar total${core}. ${o.panel.counted?.coresPv === 'read'
      ? 'The response model below is fitted only on PV recorded by the Cores the add-on has read since it started.'
      : o.panel.counted?.coresPv === 'unread' ? 'The response model below uses only the Cores the add-on has read since it started, and it has read none.'
      : "The response model below is fitted on the connected Cores' own PV alone, and none of it is in the forecast's window."}`;
    const pv = o.hasWeather && o.anyModelled
      ? `Each hour the Source column marks "model" has its GHI run through a response fitted on those readings, not the model below; every other hour's PV is based on the typical-day production of those readings, scaled by the cloud forecast where it covers the hour.${o.panel.partialFit
        ? ' The response is fitted in part on hours when not every slot had a reading, so its hours can read low.' : ''}`
      : o.hasWeather
        ? "No hour here was projected by a fitted response: each hour's PV is based on the typical-day production of those readings, scaled by the cloud forecast where it covers the hour."
        : "Each hour's PV is based on the typical-day production of those readings.";
    return `${weather} ${source} ${pv} That PV is integrated against the typical-day load curve into a battery SoC track. ${o.panel.counted
      ? countedByAlarmText(o.panel.counted)
      : 'The runway alarm counts none of it: its own SoC track is the Alarm-basis SoC column.'}`;
  }
  let pv: string;
  if (o.hasWeather && o.anyModelled) {
    const model = o.restored
      ? "the equipment-tuned response model refitted with the restored Cores' own recorded production"
      : 'the equipment-tuned response model (below)';
    pv = `Each hour the Source column marks "model" has its GHI run through ${model} to project PV; every other hour's PV is based on your typical-day production, scaled by the cloud forecast where it covers the hour.`;
  } else if (o.hasWeather) {
    pv = "No hour here was projected by a fitted response model: each hour's PV is based on your typical-day production, scaled by the cloud forecast where it covers the hour.";
  } else {
    pv = "Each hour's PV is based on your typical-day production.";
  }
  return `${weather} ${pv} That PV is integrated against the typical-day load curve into a battery SoC track — the runtime forecast.`;
}

/**
 * v1.216.7 — the DPU card's note under its badges when the Core has no direct projection and is on a
 * panel slot. It read "direct WiFi down · using SHP2 link": the add-on knows only that it has no
 * direct telemetry from the Core (the EcoFlow cloud lists it offline, or nothing has arrived since
 * the add-on started), not why — its own offline alert says the cause is not known here. Null with
 * direct telemetry, or with no panel slot to fall back on.
 * v1.216.7 (final review, round 2) — "using SHP2 link" only while the panel's reading of the slot is fresh
 * (slotReadingFresh). Not fresh, the card holds back every SHP2 figure (the headline SoC, the slot row, the two
 * sparklines), and the note still said it was using that link: it now reads "SHP2 reading not fresh".
 */
export function dpuLinkNote(directOk: boolean, viaShp2: { panelFresh?: boolean } | undefined): string | null {
  if (directOk || viaShp2 == null) return null;
  return slotReadingFresh(viaShp2) ? 'no direct telemetry · using SHP2 link' : 'no direct telemetry · SHP2 reading not fresh';
}

/** v1.216.7 — the pack line with no pack count: no projection at all, or a projection with no packs.
 *  It said "Pack detail needs DPU WiFi", a cause the add-on does not know (dpuLinkNote). */
export function packDetailMissing(hasProjection: boolean): string {
  return hasProjection ? 'Pack readings not yet received' : 'Pack detail needs direct Core telemetry';
}

/**
 * v1.216.7 — the slot's metered power on a Core card that has no direct projection. The panel meters
 * every source slot (chWatt; App.tsx hands it over sign-flipped as `liveWatts`, positive = the Core
 * delivering into the panel), and the panel card printed it, but the Core's own card showed "—" for
 * every power field: a Core delivering ~380 W read as blank. The row is labelled as the panel's
 * reading; the Core-only fields stay "—". With direct telemetry the card's own fields are shown and
 * this row is not (null), exactly as before.
 * v1.216.7 (final review) — only while the panel's own reading is fresh (slotReadingFresh). A cloud-offline
 * panel keeps its last projection in memory, and a replayed cloud body is still served: the row printed
 * "Slot output · via SHP2 380 W" from a frozen figure, as the power now, while the Battery tab called the
 * same reading not fresh. Not fresh, the row reads "—" and says why.
 */
export function slotFlowRow(
  directOk: boolean,
  viaShp2: { liveWatts: number | null; source: { slot: number }; panelFresh?: boolean } | undefined,
): { label: string; value: string; title: string } | null {
  if (directOk || !viaShp2) return null;
  const w = viaShp2.liveWatts;
  const slot = viaShp2.source.slot;
  if (!slotReadingFresh(viaShp2)) {
    return {
      label: 'Slot power · via SHP2',
      value: '—',
      title:
        `The panel's own reading of SHP2 slot ${slot} is not fresh, so its last figure is not shown as the power now. ` +
        "The Core's own fields read — because no direct telemetry from it is on hand.",
    };
  }
  const title =
    `The panel's meter on SHP2 slot ${slot}: the power between this Core and the panel, not the Core's own telemetry. ` +
    'Output = the Core delivering into the panel; input = the panel charging the Core. ' +
    "The Core's own fields read — because no direct telemetry from it is on hand.";
  if (w == null || !Number.isFinite(w)) return { label: 'Slot power · via SHP2', value: '—', title };
  if (w < -0.5) return { label: 'Slot input · via SHP2', value: fmtW(-w), title };
  return { label: 'Slot output · via SHP2', value: fmtW(Math.max(0, w)), title };
}

/**
 * v1.216.7 (final review) — is the panel's reading of a Core's slot shown as current? Only on the panel's own
 * freshness verdict (App.tsx sets `panelFresh` from batteryPanelModel.panelReadingFresh, the rule the Battery tab
 * and the Energy flow card use). Absent is not known fresh: the slot's figures are then not shown as current.
 */
export function slotReadingFresh(viaShp2: { panelFresh?: boolean } | undefined): boolean {
  return viaShp2?.panelFresh === true;
}

/** v1.216.7 (final review, round 2) — one Core's panel slot as its card falls back on it (DpuCard's DpuViaShp2). */
export interface CoreSlotFallback {
  source: Shp2EnergySource & { sn: string };
  /** The slot's metered power, sign-flipped: positive = the Core delivering into the panel. */
  liveWatts: number | null;
  /** The listing panel's serial. */
  shp2Sn: string;
  /** The listing panel's own verdict (batteryPanelModel.panelReadingFresh). */
  panelFresh: boolean;
}

type ProjectedPanel = DeviceSnapshot & { projection: Shp2Projection };
const listsCore = (s: Shp2EnergySource): s is Shp2EnergySource & { sn: string } => typeof s.sn === 'string' && s.sn !== '';

/**
 * v1.216.7 (final review, round 2) — each Core's panel slot, the one its card falls back on with no direct telemetry
 * (App.tsx hands it to DpuCard as `viaShp2`). App looped over every panel and the LAST panel listing a Core won,
 * whatever either panel's freshness: a Core listed by a fresh house panel and by a stale second panel (one panel's
 * source list stale) read "—" and "panel reading not fresh" while a fresh reading of it was on hand. A Core in a
 * connected slot is now taken at the listing connectedSourceListings picks (shp2Membership.ts, the chooser the Battery
 * tab and the Energy flow card use: an online panel whose reading is fresh first, then any online panel, then the house
 * panel, then the lower serial). Only then does a Core no panel lists as connected take a slot that lists it unconnected, from a panel whose
 * reading is fresh first; that pass never replaces a listing already taken.
 */
export function coreSlotFallbacks(devices: Record<string, DeviceSnapshot>): Map<string, CoreSlotFallback> {
  const m = new Map<string, CoreSlotFallback>();
  const put = (panel: ProjectedPanel, source: Shp2EnergySource & { sn: string }, i: number): void => {
    const w = panel.projection.sourceWatts?.[i];
    // chWatt is reported as negative when the source is contributing power to SHP2.
    // Flip sign so positive = discharging (consistent with the rest of the UI).
    const liveWatts = typeof w === 'number' ? -w : null;
    // The verdict the Battery tab keys on: a cloud-offline or replayed panel's slot figures are its last ones,
    // and the Core card does not show them as current (slotReadingFresh).
    const panelFresh = panelReadingFresh(panel);
    m.set(source.sn, { source, liveWatts, shp2Sn: panel.sn, panelFresh });
  };
  for (const { panel, src, index } of connectedSourceListings(devices)) {
    if (listsCore(src)) put(panel, src, index);
  }
  const byFreshness = allPanels(devices).sort((a, b) => Number(panelReadingFresh(b)) - Number(panelReadingFresh(a)));
  for (const panel of byFreshness) {
    (panel.projection.sources ?? []).forEach((src, i) => {
      if (listsCore(src) && !m.has(src.sn)) put(panel, src, i);
    });
  }
  return m;
}

/**
 * v1.216.7 (final review) — the Core card's headline state of charge. The Core's own SoC (one decimal) when it
 * reports one, else the panel's reading of its slot (whole percent) while that reading is fresh, as the Battery
 * tab's column header (coreColumnView) shows it; not fresh, "—" with a title saying why. The headline showed the
 * panel's last figure as the Core's SoC now whatever its age.
 */
export function dpuHeadlineSoc(
  directSoc: number | null | undefined,
  viaShp2: { source: { slot: number; batteryPercentage: number | null }; panelFresh?: boolean } | undefined,
): { soc: number | null; digits: number; title?: string } {
  if (directSoc != null) return { soc: directSoc, digits: 1 };
  if (!viaShp2) return { soc: null, digits: 0 };
  if (slotReadingFresh(viaShp2)) return { soc: viaShp2.source.batteryPercentage, digits: 0 };
  return {
    soc: null,
    digits: 0,
    title: `The panel's own reading of SHP2 slot ${viaShp2.source.slot} is not fresh, so its last state of charge is not shown as this Core's now.`,
  };
}

/**
 * v1.216.7 (final review) — what stands in for the Core card's two "via SHP2" sparklines while the panel's reading
 * is not fresh. A panel the recorder holds writes no rows (recorder.ts, the freshness gate), and a sparkline spans its
 * own first to last point, so the slot's last recorded stretch was drawn edge to edge under "(1h)" as if it ran to now. Null
 * (draw the sparklines) with direct telemetry, with no panel slot, or with a fresh panel reading.
 */
export function slotSparkNote(
  directOk: boolean,
  viaShp2: { panelFresh?: boolean } | undefined,
): { text: string; title: string } | null {
  if (directOk || !viaShp2 || slotReadingFresh(viaShp2)) return null;
  return {
    text: 'panel reading not fresh',
    title: "The panel's own reading of this slot is not fresh, so its recorded history is not drawn as the last hour.",
  };
}
