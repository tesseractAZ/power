import type { AlarmSolar, RunwayProjection } from '../types';
import { NOT_EVALUATED_VALUE, notEvaluatedCaption } from '../notEvaluated';
import { coresNotReporting, countedPanelWords, displaySolarReason, type SolarBasisInput, type SolarNotForecastReason } from './forecastText';
import { pollStale } from '../freshness';

/**
 * v1.177.0 — the Runway card's wording, as pure functions of the projection, so the server
 * suite runs them (server/test/runwayCardText.test.ts) the same way it runs the Energy flow
 * model. The card only lays these strings out.
 */

/**
 * v1.177.0 — the label under "reserve holds N h". It used to read "forecast PV keeps up with
 * load" whenever the reserve floor was not crossed, which is a different claim: live, the
 * pool was projected to fall 78 → 26 kWh inside the same 24 h, PV covering 57% of the load.
 * Only a pool that never falls below where it is now is being kept up with.
 */
export function holdsLabel(
  r: Pick<RunwayProjection, 'troughKwh' | 'troughAtMs' | 'backupRemainingKwh' | 'backupReserveKwh'>
    & Partial<Pick<RunwayProjection, 'generatedAt' | 'horizonHours'>>,
): string {
  if (r.troughKwh == null || r.backupRemainingKwh == null) return 'the reserve floor is not reached within the projection horizon';
  if (r.troughKwh >= r.backupRemainingKwh - 0.05) return 'forecast PV keeps up with the load — the pool does not fall below its current level';
  const above = r.backupReserveKwh != null ? `, ${(r.troughKwh - r.backupReserveKwh).toFixed(1)} kWh above the reserve floor` : '';
  // v1.216.7 — a low on the horizon's last instant is where the projection stops, not a turning point.
  if (troughAtHorizonEnd(r)) {
    return `falls to ≈ ${r.troughKwh.toFixed(1)} kWh by ${fmtClock(r.troughAtMs!)}, the end of the ${r.horizonHours}-hour window${above}`;
  }
  return `lowest ≈ ${r.troughKwh.toFixed(1)} kWh${r.troughAtMs != null ? ` around ${fmtClock(r.troughAtMs)}` : ''}${above}`;
}

/**
 * v1.216.7 — the projection's lowest point is its LAST instant (troughAtMs = generatedAt + horizonHours ·
 * 1 h, as the server stamps a low reached in the final hour): the pool was still falling when the
 * projection stopped. Live with no solar forecast the card read "lowest ≈ 27.0 kWh around Wed 8:11 PM"
 * for exactly that instant, which named a trough where there was only the end of the window. False for
 * an older payload without the build time or the horizon.
 */
export function troughAtHorizonEnd(
  r: Pick<RunwayProjection, 'troughAtMs'> & Partial<Pick<RunwayProjection, 'generatedAt' | 'horizonHours'>>,
): boolean {
  if (r.troughAtMs == null || r.generatedAt == null || r.horizonHours == null || !(r.horizonHours > 0)) return false;
  return Math.abs(r.troughAtMs - (r.generatedAt + r.horizonHours * 3_600_000)) <= 1000;
}

/** v1.177.0 — a trough within 15% of full above the reserve floor is shown NEUTRAL, not green:
 *  the floor holds, but only just, and a heavier evening than modelled would cross it. Neutral
 *  (not amber) keeps the card's ladder monotonic: a reserve crossing 12-24 h out is neutral,
 *  and a projection that crosses nothing cannot be shown as more alarming than one that does. */
export const TROUGH_TIGHT_FRAC = 0.15;
export function troughTight(r: Pick<RunwayProjection, 'troughKwh' | 'backupReserveKwh' | 'backupFullKwh'>): boolean {
  if (r.troughKwh == null || r.backupReserveKwh == null || r.backupFullKwh == null || r.backupFullKwh <= 0) return false;
  return r.troughKwh - r.backupReserveKwh < TROUGH_TIGHT_FRAC * r.backupFullKwh;
}

/** v1.177.0 — caption the recent load by what it actually is. Every fallback used to be
 *  labelled "1-hour average", including an instantaneous reading and a value carried
 *  forward from an earlier compute. */
export function recentLoadCaption(basis: RunwayProjection['recentLoadBasis']): string {
  switch (basis) {
    case 'live': return 'live reading';
    case 'single-sample': return 'one recent reading';
    case 'carried': return 'last known — panel quiet';
    default: return '1-hour average';
  }
}

function fmtClock(ms: number): string {
  const d = new Date(ms);
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()];
  return `${wd} ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/**
 * v1.177.0 — the grid note under the headline, or null for none. The "islanded projections,
 * not a live countdown" note is shown ONLY when the server's resolver says the grid is
 * backstopping (the same condition HA's runway_projection_islanded_only and the runway
 * alarm's audible gate use). A grid that is merely reported present is not enough: at the
 * reserve floor the resolver distrusts a declared grid, or a panel "Grid OK" while the pool
 * keeps discharging (present true, backstopping false) — the projection is then the live
 * countdown and the alarms speak critical, so the card must not say otherwise. Within the
 * note, "carrying the load" needs grid power actually flowing (importLive).
 * v1.186.3 — plain words: "supplying the house" only while grid import is measured, otherwise
 * "available as backup"; the times are outage projections.
 */
export function gridNote(grid: RunwayProjection['grid']): string | null {
  if (grid?.backstopping !== true) return null;
  return `${grid.importLive === true ? 'grid is supplying the house' : 'grid available as backup'} — these are outage projections (if the grid goes down), not a live countdown`;
}

/** v1.187.19 — "of N full", and on what basis N is. The runway's kWh are the packs' measured
 *  full-charge capacity, so they read below the panel's own Backup Capacity (nameplate); the
 *  caption says so instead of leaving two different "full" figures unexplained. */
export function fullCaption(r: Pick<RunwayProjection, 'backupFullKwh' | 'capacityScale' | 'capacityBasis'>): string | undefined {
  if (r.backupFullKwh == null) return undefined;
  const full = `of ${r.backupFullKwh.toFixed(1)} full`;
  if (r.capacityScale == null || r.capacityBasis == null || r.capacityBasis === 'nameplate') return full;
  const how = r.capacityBasis === 'measured' ? 'measured' : r.capacityBasis === 'held' ? 'last measured' : 'lowest measured';
  return `${full} · ${how} ${Math.round(r.capacityScale * 100)}% of nameplate`;
}

/** v1.187.19 — the "Backup now" tile's tooltip, on the same basis as fullCaption: the measured
 *  wording only when the figures ARE on the packs' measured capacity. */
export function fullTitle(r: Pick<RunwayProjection, 'capacityBasis'>): string {
  const measured = r.capacityBasis === 'measured' || r.capacityBasis === 'held' || r.capacityBasis === 'min-known';
  return measured
    ? "Energy on the packs' measured full-charge capacity (their BMS reading), the basis the runway hours count down. The panel's Backup Capacity and Backup Remaining stay at nameplate."
    : "Energy on the panel's nameplate capacity: no measured pack capacity is known yet.";
}

/* ── v1.216.7 — the solar the projection counts, and its drain terms ─────────────────────────── */

/** v1.216.7 — why the runway counts no solar: no PV forecast at all ('cores' / 'no-data', as the forecast
 *  cards say), or a forecast exists but no panel-wired Core has been read since the add-on started, so the runway
 *  counts none of it ('not-counted'). */
export type RunwaySolarReason = SolarNotForecastReason | 'not-counted';

/**
 * v1.216.7 — why the runway counts no solar, or null while it counts some (or while that is not known: the card
 * then shows its figure as before). The runway counts the next-24-h solar only of the panel-wired Cores the add-on
 * has read since it started (the alarm basis, hours[].forecastPvW: homeConnectedDpus over the Cores with a
 * projection, which is not restored from disk; a Core dark since then keeps its projection and is still counted).
 * (final review) The texts said "the Cores reporting live": a Core that went dark during this run is counted.
 * Two states give it none, and they are worded apart:
 *  - no PV forecast at all (pvForecastUnavailable): 'cores' or 'no-data', solarNotForecastReason. The card
 *    printed "24H FORECAST PV 0.0 kWh" as if forecast, while the forecast card on the same page showed "—".
 *  - a forecast exists (restored from the offline Cores' own records) but the alarm-basis model holds no Core
 *    (coresNotReporting: solarModelSns empty, the Cores with a projection):
 *    'not-counted'. Solar IS forecast here — the forecast card shows it — so "not forecast" would be false;
 *    the runway counts none of it by rule.
 *  - v1.218.0 — no Core PV forecast, but the forecast cards show the panel display basis (solar from the panel's
 *    own per-slot readings, forecastText.panelSolarShown): solar is forecast there too, so it is 'not-counted' as
 *    well (forecastText.displaySolarReason), never "not forecast" beside a card that shows it.
 * The forecast basis (GET /api/forecast, SolarBasisInput) is polled apart from the runway and more slowly, so
 * it can describe a different build than the runway it labels:
 *  - a runway that counted solar (forecastPvUsedKwh > 0) is never labelled "no solar", whatever the basis says
 *    (after a restart, or a Core's return, the basis can still list no Core while the runway already counts one);
 *  - a basis whose poll is stale (pollStale, the rule the card applies to the runway itself) is not known, null.
 * v1.220.0 — a runway that carries its own `alarmSolar` answers for itself, and the forecast is not asked: on the panel's
 * readings solar is counted (0 kWh included: a forecast of none); on the Cores' own it is 'not-counted' with no panel-wired
 * Core read since the add-on started, and 'no-data' where the Cores read have no PV history.
 */
export function runwayPvNotEvaluated(
  fc: SolarBasisInput | null | undefined,
  r: Pick<RunwayProjection, 'forecastPvUsedKwh' | 'alarmSolar'>,
  fcPoll: { lastOkAt: number | null; nowMs: number; pollMs: number },
): RunwaySolarReason | null {
  if (r.alarmSolar) {
    if (r.forecastPvUsedKwh > 0 || r.alarmSolar.basis === 'panel') return null;
    if (r.alarmSolar.slotsRead === 0) return 'not-counted';
    return r.alarmSolar.coresPvUnavailable ? 'no-data' : null;
  }
  if (fc == null || pollStale(fcPoll.lastOkAt, fcPoll.nowMs, fcPoll.pollMs)) return null;
  if (r.forecastPvUsedKwh > 0) return null;
  const notForecast = displaySolarReason(fc);
  if (notForecast != null) return notForecast;
  return coresNotReporting(fc) ? 'not-counted' : null;
}

/** v1.216.7 — the PV tile's caption while a forecast exists but the runway counts none of it. */
export const RUNWAY_PV_NOT_COUNTED_SUB = 'none counted · no panel-wired Core read since the add-on started';

/** v1.216.7 — the "24h forecast PV" tile: the figure and its load comparison, or "—" and why not. */
export function runwayPvStat(
  r: Pick<RunwayProjection, 'forecastPvUsedKwh' | 'loadHorizonKwh'>,
  reason: RunwaySolarReason | null,
): { value: string; sub: string } {
  if (reason === 'not-counted') return { value: NOT_EVALUATED_VALUE, sub: RUNWAY_PV_NOT_COUNTED_SUB };
  if (reason) return { value: NOT_EVALUATED_VALUE, sub: notEvaluatedCaption(reason) };
  return { value: `${r.forecastPvUsedKwh.toFixed(1)} kWh`, sub: `vs ${r.loadHorizonKwh.toFixed(1)} kWh load, no predicted EV` };
}

/** v1.216.7 — the basis line in the card header: "+ next-24h forecast PV" only while solar is counted. */
export function runwayBasisHeader(
  r: Pick<RunwayProjection, 'horizonHours' | 'alarmSolar'> & { loadModelDegraded?: boolean },
  reason: RunwaySolarReason | null,
): string {
  const load = r.loadModelDegraded ? 'last-hour load' : 'typical load';
  if (reason === 'not-counted') return `${load}, no solar counted (no panel-wired Core read since the add-on started)`;
  if (reason) return `${load}, no solar (not forecast)`;
  return `${load} + next-${r.horizonHours}h forecast PV${r.alarmSolar?.basis !== 'panel' ? '' : ` from the panel's readings${countedPanelWords(r.alarmSolar)?.coreRecords ? " and the Cores' records" : ''}`}`;
}

/** v1.220.0 — why no solar is counted, with no panel-wired Core read since the add-on started (a clause). */
function notCountedText(a: AlarmSolar): string {
  const none = 'the add-on has read no panel-wired Core since it started';
  return a.whyText ? `${none}, and the panel's own solar readings are not counted (${a.whyText})` : none;
}

/** v1.220.0 — "the panel's own solar readings", with the Cores' own records in them, the slots counted and the day named
 *  where they differ from all of it, today. */
function countedFromText(a: AlarmSolar): string {
  const w = countedPanelWords(a);
  const slots = a.slotsCounted < a.slotsConnected ? ` on ${a.slotsCounted} of its ${a.slotsConnected} connected slots${a.leftOutText ? ` (${a.leftOutText})` : ''}` : '';
  return `the panel's own solar readings${w?.coreRecords ? " and the Cores' own records" : ''}${slots}${w?.asOf ? `, as of ${w.asOf}` : ''}`;
}

/** v1.216.7 — the header's tooltip. */
export function runwayBasisTitle(reason: RunwaySolarReason | null, a?: AlarmSolar): string {
  const pv = a != null && reason === 'not-counted' ? `PV: none counted — ${notCountedText(a)}; the projection assumes no solar.`
    : a?.basis === 'panel' ? `PV: the next-24 h forecast, from ${countedFromText(a)}.`
    : reason === 'not-counted'
    ? 'PV: none counted — the runway counts only the panel-wired Cores the add-on has read since it started, and there are none; the projection assumes no solar.'
    : reason ? 'PV: not forecast — the projection assumes no solar.' : 'PV: the next-24 h forecast.';
  return `Load: the day-of-week load curve without predicted EV charging, with the last hour's load blended into the first 4 hours. ${pv} Islanded: as if the grid vanished now.`;
}

/**
 * v1.216.7 — the line under the tiles: what the projection drains besides the load the tiles show. Live
 * the card read 67.2 kWh now, 0.0 kWh PV and 31.7 kWh load, and a low of 27.0 kWh — 8.5 kWh below what
 * those three give — with no word of the two terms that make the difference: every hour the load is
 * drawn through the inverter (÷ its efficiency, 31.7 / 0.94 = 33.7 kWh) and the Cores' fixed overhead
 * (overheadW, 270 W = 6.5 kWh over 24 h) is drained on top; the panel's load includes neither. Both
 * figures come from the payload: `overheadW`, and `drainEfficiency` when the server sends it (without it
 * the loss is named, not quantified). With no solar counted it says why, and that the projection assumes none.
 */
export function runwayDrainCaption(
  r: Pick<RunwayProjection, 'loadHorizonKwh' | 'horizonHours' | 'alarmSolar'> & { overheadW?: number | null; drainEfficiency?: number | null },
  reason: RunwaySolarReason | null,
): string {
  const eff = r.drainEfficiency;
  const effText = eff != null && Number.isFinite(eff) && eff > 0 && eff <= 1
    ? ` at ${Math.round(eff * 100)}% inverter efficiency`
    : ', plus the inverter\'s conversion loss on it';
  const oh = r.overheadW;
  const ohText = oh != null && Number.isFinite(oh) && oh > 0
    ? `, plus a fixed ${Math.round(oh)} W Core overhead (${((oh * r.horizonHours) / 1000).toFixed(1)} kWh) that the panel's load does not include`
    : '';
  const a = r.alarmSolar;
  const solar = a?.basis === 'panel' ? ` The solar counted comes from ${countedFromText(a)}.`
    : a != null && reason === 'not-counted' ? ` No solar counted: ${notCountedText(a)}. The projection assumes no solar.`
    : a?.whyText && reason == null ? ` The solar counted is the Cores' own; the panel's own solar readings are not counted (${a.whyText}).`
    : reason === 'not-counted'
    ? ' No solar counted (the runway counts only the panel-wired Cores the add-on has read since it started, and there are none); the projection assumes no solar.'
    : reason
      ? ` Solar is not forecast (${reason === 'cores' ? 'Cores not reporting' : 'no PV history'}); the projection assumes no solar.${a?.whyText ? ` The panel's own solar readings are not counted (${a.whyText}).` : ''}`
      : '';
  return `Drain over the ${r.horizonHours} h: ${r.loadHorizonKwh.toFixed(1)} kWh load (no predicted EV)${effText}${ohText}.${solar}`;
}
