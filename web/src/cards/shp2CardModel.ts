/**
 * v1.217.0 — the Smart Home Panel card's display decisions, as a pure function of the panel's snapshot and the
 * server's clock (the style of energyFlowModel.ts). Shp2Card.tsx only lays these out; server/test/shp2CardStaleCue.test.ts
 * runs this file.
 *
 * THE STALE CUE. The card read no freshness signal: its only cue was the online/offline badge, so a panel the cloud
 * listed offline, one whose cloud copy was being replayed, or one whose reading had stopped arriving was drawn with
 * every figure as current — circuit watts in green, the frozen discharge estimate as "Remain" (Home Assistant published
 * both timer sensors as unknown in the same state), the last recorded stretch of each sparkline drawn edge to edge under
 * "(1h)", and the slot badge saying the panel "still counts" the battery.
 *
 * ONE VERDICT. The card keys on panelReadingFresh (batteryPanelModel.ts): the server's own `readbackFresh`
 * (shp2ReadbackFresh: online, a quota inside its 5-minute window, not a replayed cloud copy), the verdict the Core cards'
 * slot fallback (cardText.coreSlotFallbacks) and the Battery tab's EMS tiles read for the same panel. The server rebuilds
 * the dashboard frame when none has gone out for WS_FRAME_MAX_AGE_MS (server/src/wsFrameCache.ts), so the verdict ages
 * on the server's clock without a store change. The cause only picks words, in the server's order
 * (nightPlanPanelVerdict): listed offline, then a replayed cloud copy, then no new reading.
 *
 * NOT FRESH. State figures (backup %, reserve, the nameplate kWh rows, slot SoC, slot temperature, badges, limits) stay,
 * dimmed, and the figures among them carry a tooltip that they are the panel's latest reading on hand; this panel's
 * measured power figures (circuits, slots) and its two time estimates read "—"; its last-hour charts are not drawn (a
 * note stands in); the banner says exactly that on its second line, visible without hover (a wall tablet has none).
 */
import type { DeviceSnapshot, GridBackstop, Shp2Circuit, Shp2EnergySource, Shp2PairedCircuit, Shp2Projection } from '../types';
import { fmtPct, fmtRel, fmtTemp, fmtW, socColor } from '../format';
import { PANEL_READBACK_WINDOW_MS } from '../freshness';
import { panelReadingFresh } from '../pages/batteryPanelModel';
import { slotSparkNote } from './cardText';
import {
  backupTimerText, chargeLimitView, connectedSlotCount, DISCHARGE_TIMER_LABEL, DISCHARGE_TIMER_TITLE,
  PANEL_CHARGE_TIMER_STALE_TITLE, PANEL_DISCHARGE_TIMER_STALE_TITLE, type ChargeLimitView,
} from './shp2ChargeText';
import { poolEnergyRows, slotEnergyRows, slotStaleBadge, type KvRow } from './shp2PoolText';
import { slotSocSpark, slotWattsSpark, type SparkSpec } from '../charts/sparklineModel';

/* ── the panel's own verdict, its cause and its age ─────────────────────────────────────── */

/** Why the panel's reading is not fresh, in the server's order (nightPlanPanelVerdict); 'fresh' when it is. */
export type PanelReadingCause = 'fresh' | 'offline' | 'replay' | 'no-new-reading';

type PanelFreshFields = Pick<DeviceSnapshot, 'online' | 'readbackFresh' | 'contentStaleSinceMs' | 'shownBodySinceMs' | 'lastTelemetryAtMs' | 'lastQuotaAtMs'>;

/** The chip beside the online/offline badge: the Battery tab's EMS chip word. */
export const PANEL_STALE_CHIP = 'stale';

/** The banner's first clause. */
export const PANEL_STALE_LEAD = 'Panel reading not fresh';

/** What the card does while not fresh: exactly what it blanks and what it keeps. */
export const PANEL_STALE_TAIL =
  "This panel's measured power readings (circuits and slots) and its time estimates read —, and its last-hour charts are not drawn; " +
  'its other figures are its latest reading on hand, dimmed.';

/** The class that dims a not-fresh panel's state figures (the Battery tab's EMS tiles use the same). */
export const PANEL_DIM_CLASS = 'opacity-60';

/** The title on a dimmed state figure (backup %, reserve, slot SoC, slot temperature), and the first sentence of a kept
 *  nameplate kWh row's title. */
export const PANEL_STATE_STALE_TITLE = "The panel's latest reading on hand; the panel's own reading is not fresh.";

/** The title on a power figure read "—" (circuit tiles, slot rows, the circuit pop-up's Now). */
export const PANEL_FLOW_STALE_TITLE =
  "The panel's own reading is not fresh, so its last power figure is not shown as the power now.";

/** What stands in for a panel-level 1-hour sparkline (Backup %, Panel load, a circuit's last hour). Same words as
 *  the Core cards' note (cardText.slotSparkNote). */
export const PANEL_SPARK_STALE_NOTE: { text: string; title: string } = {
  text: 'panel reading not fresh',
  title: "The panel's own reading is not fresh, so its recorded history is not drawn as the last hour.",
};

/** The circuit pop-up's muted line while not fresh. Its Peak, Average, Today and charts are recorded history; the
 *  recorder writes no panel reading newer than the last one received, so the history stops there. */
export const CIRCUIT_MODAL_STALE_LINE =
  "Panel reading not fresh · Peak, Average, Today and the charts are recorded history and hold no reading newer than the panel's last one received.";

/** The pool's "Stored now (nameplate)" row while not fresh: the figure is the panel's latest reading on hand. */
export const POOL_STORED_LABEL_LAST = 'Stored (nameplate)';

const validMs = (t: unknown): number | null => (typeof t === 'number' && Number.isFinite(t) && t > 0 ? t : null);

/** The cause, in the server's order: listed offline, then a replayed cloud copy, then no new reading in the window. */
export function panelReadingCause(d: PanelFreshFields | null | undefined): PanelReadingCause {
  if (panelReadingFresh(d)) return 'fresh';
  if (d?.online !== true) return 'offline';
  if ((d.shownBodySinceMs ?? d.contentStaleSinceMs) != null) return 'replay'; // v1.225.0 — a cloud that goes back to old readings is one, too
  return 'no-new-reading';
}

export interface PanelFreshView {
  /** panelReadingFresh: the only input that decides what is dimmed or blanked. */
  fresh: boolean;
  cause: PanelReadingCause;
  chip: { text: string; title: string } | null;
  /** `text`: the lead, the cause and the age. `detail`: the banner's second line, PANEL_STALE_TAIL, shown (not only in
   *  the tooltip) so a touch display without hover says what is blanked. */
  banner: { text: string; detail: string; title: string } | null;
}

/**
 * The chip and banner. Ages are on the server's clock (`serverNowMs`); with no clock, the age clause is left out.
 *
 * `online` is the LAST status the EcoFlow cloud sent (a device list or a /status message), not what the cloud says now:
 * it freezes while the device list cannot be fetched (an internet or cloud outage) and while a list leaves the panel out
 * (snapshot.ts setDeviceList), so the words are "last known". The replay onset is the first sighting, since the add-on
 * started, of the first body that was then repeated: a restart re-stamps it and a later body that froze in turn keeps it
 * (shp2Shadow.ts), so its age is a lower bound on the FIRST repeated reading. v1.225.0 — where the cloud goes back to readings it had
 * served before, it is the first arrival of the one on the card (shownBodySinceMs), whenever the latch set.
 */
export function panelFreshView(d: PanelFreshFields | null | undefined, serverNowMs: number): PanelFreshView {
  const cause = panelReadingCause(d);
  if (cause === 'fresh') return { fresh: true, cause, chip: null, banner: null };
  const clock = Number.isFinite(serverNowMs);
  const rel = (t: number): string => fmtRel(t, serverNowMs);
  // The last REST quota's arrival (for a panel the same instant as lastTelemetryAtMs), and the replay latch's onset.
  const quota = validMs(d?.lastQuotaAtMs);
  const last = quota ?? validMs(d?.lastTelemetryAtMs);
  const onset = validMs(d?.shownBodySinceMs ?? d?.contentStaleSinceMs);
  // No new reading: the server built this frame more than the window after the last quota (shp2ReadbackFresh), but the
  // card's clock is App's 5 s tick, which can still be up to 5 s short of that. That age is read no earlier than the
  // window's end, so a frame just past the boundary never reads "4m ago" beside "for more than 5 minutes".
  const windowClock = quota != null ? Math.max(serverNowMs, quota + PANEL_READBACK_WINDOW_MS) : serverNowMs;
  const parts: string[] = [PANEL_STALE_LEAD];
  let why: string;
  if (cause === 'offline') {
    parts.push('last known offline in the EcoFlow cloud');
    if (onset != null) {
      if (clock) parts.push(`cloud replay detected, first repeated reading received ${rel(onset)} or earlier`);
      why = 'The panel was offline in the last EcoFlow cloud status the add-on received, so the add-on does not count its reading as fresh. ' +
        `A cloud replay was also detected${clock ? ` (first repeated reading received ${rel(onset)} or earlier)` : ''}. `;
    } else if (last != null) {
      if (clock) parts.push(`last reading received ${rel(last)}`);
      why = 'The panel was offline in the last EcoFlow cloud status the add-on received, so the add-on does not count its reading as fresh' +
        (clock ? ` (last reading received ${rel(last)}). ` : '. ');
    } else {
      parts.push('no reading received since the add-on started');
      why = 'The panel was offline in the last EcoFlow cloud status the add-on received, and no reading of it has reached the add-on since the add-on started. ';
    }
  } else if (cause === 'replay') {
    parts.push('cloud replay detected');
    if (onset != null && clock) parts.push(`first repeated reading received ${rel(onset)} or earlier`);
    why = 'The EcoFlow cloud answered with unchanged copies of this panel\'s reading (a cloud replay' +
      (onset != null && clock ? `; first repeated reading received ${rel(onset)} or earlier` : '') +
      '), so the add-on does not count the panel\'s reading as fresh. ';
  } else {
    parts.push('last known online in the EcoFlow cloud');
    if (last != null) {
      const age = fmtRel(last, windowClock);
      if (clock) parts.push(`last reading received ${age}`);
      why = 'The panel was online in the last EcoFlow cloud status the add-on received, but no new reading of it has reached the add-on for more than 5 minutes' +
        (clock ? ` (last reading received ${age})` : '') + ', so the add-on does not count its reading as fresh. ';
    } else {
      parts.push('no reading received since the add-on started');
      why = 'The panel was online in the last EcoFlow cloud status the add-on received, but no reading of it has reached the add-on since the add-on started. ';
    }
  }
  const title = why + PANEL_STALE_TAIL;
  return { fresh: false, cause, chip: { text: PANEL_STALE_CHIP, title }, banner: { text: parts.join(' · '), detail: PANEL_STALE_TAIL, title } };
}

/* ── the grid line ─────────────────────────────────────────────────────────────────────── */

export type GridLineState = 'active' | 'standby' | 'islanded' | 'not-known' | 'counted-absent';
export type GridLineTone = 'ink' | 'muted' | 'bad';
export interface GridLinePart { text: string; tone: GridLineTone; weight?: 'semibold' | 'medium' }
export interface GridLineView {
  state: GridLineState;
  /** The dot's colour: the grid hue, the card's bad token, or muted. */
  dot: 'grid' | 'bad' | 'muted';
  parts: GridLinePart[];
  /** The parts joined (what the line reads). */
  label: string;
  detail: string | null;
  title: string | undefined;
}

/** The "not known" line's title. Every clause is a condition of the server's presenceUnknown (gridState.ts). */
export const GRID_NOT_KNOWN_TITLE =
  'No current signal reports the grid present or absent: no fresh panel grid status, no grid flow at or above the import threshold, ' +
  'no grid declaration in force, and no usable grid entity reporting it absent. The add-on counts no grid in this state (off_grid on), the alarm-safe direction.';

/**
 * The veto line's title when the server's reason does not mark the panel's reading as a last one (namesLastReading). Every
 * clause is a condition of reaching that line (present false, shp2GridConnected neither true nor false, entityAbsent and
 * presenceUnknown false: the absence evidence is a panel's last reading, gridMeasuredAbsent), and it holds with a grid
 * declared or a grid entity reading on, both of which that reading vetoes.
 */
export const GRID_LAST_READING_TITLE =
  "The add-on counts no grid (off_grid on) because a panel's last grid reading was not Grid OK; a grid declaration or a grid entity " +
  'does not override that reading. No fresh panel grid status and no grid flow at or above the import threshold shows the grid present.';

/** "No grid counted" (an older server: no entityAbsent) in place of the resolver's fallback "off-grid (no grid declared,
 *  no import)": true whenever the server counts no grid (present false), whatever its evidence. */
export const GRID_COUNTED_ABSENT_TITLE =
  'The add-on counts no grid (off_grid on): no grid flow at or above the import threshold, no grid declaration in force, ' +
  'and no panel grid status of Grid OK that it counts.';

/**
 * The resolver's reason names a panel's reading only in its declared-grid veto ("grid declared present but the SHP2
 * reports …"), and marks it "(last reading…" while the panel is offline, replaying, unread since a restart, or its latest
 * reply omitted gridSta (gridState.ts shp2GridStaText). It does NOT mark a panel last known online whose polls are failing:
 * "reports grid out of spec (gridSta=2, islanded)" is then a present-tense claim from a reading that is not fresh.
 */
const isDeclaredVeto = (reason: string | undefined): boolean =>
  reason != null && reason.startsWith('grid declared present but the SHP2 reports ');
const namesLastReading = (reason: string | undefined): boolean =>
  isDeclaredVeto(reason) && reason!.includes(' (last reading');

/**
 * The "Grid is back — clear" strip's sentence (GridVetoClear.tsx; shown while `vetoClearable`: a declared grid vetoed by a
 * last not-Grid-OK reading, every such panel's reading not fresh). It says nothing of the grid itself, which another
 * panel's fresh reading or a measured flow can still show present. The server's reason follows only where it marks that
 * reading as a last one, as on the grid line.
 */
export function gridVetoText(grid: Pick<GridBackstop, 'reason'>): string {
  return "Declared grid not counted: a panel's last grid reading was not Grid OK, and no fresh reading has replaced it" +
    `${namesLastReading(grid.reason) ? ` (${grid.reason})` : ''}.`;
}

/** The resolver's reason when nothing is declared and nothing flows: its words for the off-grid verdict itself. */
const RESOLVER_UNDECLARED_REASON = 'off-grid (no grid declared, no import)';

const line = (state: GridLineState, dot: GridLineView['dot'], parts: GridLinePart[], detail: string | null, title: string | undefined): GridLineView =>
  ({ state, dot, parts, label: parts.map((p) => p.text).join(''), detail, title });

/**
 * The plant-wide grid line on the house panel's card (the server attaches `grid` and `off_grid` to the house panel
 * only; another panel's card has none and draws no line). `panelFresh` is the CARD's own verdict.
 *
 * Order. While the server counts no grid (`present` false), the line never shows a flow: a sub-threshold reading is
 * not proof of the grid (the import thresholds exist for that noise), and the card had always put "no grid" first.
 *  1. A present-tense "Off-grid (islanded)" only from a FRESH panel reading not Grid OK (shp2GridConnected false; the
 *     server gates it on shp2ReadbackFresh) or a usable grid entity reporting the grid absent (entityAbsent).
 *  2. Nothing reports it either way (presenceUnknown): "Grid: not known". It had read "Off-grid (islanded) · no grid —
 *     running on battery + PV" on no evidence.
 *  3. The evidence is a panel's LAST grid reading (the declared-grid veto: shp2GridConnected not false, no entity
 *     reporting absent): "Grid: not known", and the detail says what that last reading was. Its title is the server's
 *     reason only when that marks the panel's reading as a last one; else GRID_LAST_READING_TITLE.
 *  4. An older server that sends no entityAbsent: "No grid counted", the server's verdict and nothing more (its
 *     undeclared reason "off-grid (…)", or a veto it does not mark as a last reading, gives way to
 *     GRID_COUNTED_ABSENT_TITLE).
 * Then, with the grid counted present: a measured flow (active, unchanged; its watts come only from fresh meters), else
 * standby. Standby's detail "connected, not needed — battery/PV covering" is an inference from a measured flow, so it
 * is kept only while the card's reading is fresh.
 */
export function gridLineView(grid: GridBackstop | undefined, offGrid: boolean | undefined, panelFresh: boolean): GridLineView | null {
  const reason = grid?.reason;
  const notFresh = panelFresh ? null : 'panel reading not fresh';
  if (offGrid === true || grid?.present === false) {
    if (grid?.shp2GridConnected === false || grid?.entityAbsent === true) {
      return line('islanded', 'bad', [{ text: 'Off-grid (islanded)', tone: 'bad', weight: 'semibold' }],
        panelFresh ? 'no grid — running on battery + PV' : notFresh, reason);
    }
    const notKnown: GridLinePart[] = [{ text: 'Grid: ', tone: 'muted' }, { text: 'not known', tone: 'ink', weight: 'medium' }];
    if (grid?.presenceUnknown === true) return line('not-known', 'muted', notKnown, notFresh, GRID_NOT_KNOWN_TITLE);
    if (grid?.entityAbsent === false) {
      return line('not-known', 'bad', notKnown,
        `last panel grid reading was not Grid OK${notFresh ? ` · ${notFresh}` : ''}`,
        namesLastReading(reason) ? reason : GRID_LAST_READING_TITLE);
    }
    return line('counted-absent', 'bad', [{ text: 'No grid counted', tone: 'bad', weight: 'semibold' }], notFresh,
      reason === RESOLVER_UNDECLARED_REASON || (isDeclaredVeto(reason) && !namesLastReading(reason)) ? GRID_COUNTED_ABSENT_TITLE : reason);
  }
  if (!grid) return null;
  const homeWatts = grid.homeGridWatts ?? 0;
  const importWatts = grid.importWatts ?? 0;
  // ACTIVE NOW — grid is carrying the home (SHP2 main backstop) or charging the DPUs (ac_in). Prefer the SHP2 main-line
  // home power; fall back to the DPU ac_in import when only that is flowing.
  if (homeWatts > 0 || importWatts > 0 || grid.importLive) {
    const flowWatts = homeWatts > 0 ? homeWatts : importWatts;
    return line('active', 'grid',
      [{ text: `Grid ${(flowWatts / 1000).toFixed(1)} kW`, tone: 'ink', weight: 'semibold' }, { text: ' → home', tone: 'muted' }],
      homeWatts > 0 ? 'supplying the home now' : 'charging the cores (ac-in)', reason);
  }
  if (grid.present || grid.declared) {
    return line('standby', 'grid',
      [{ text: 'Grid: ', tone: 'muted' }, { text: 'available', tone: 'ink', weight: 'medium' }, { text: ' (standby backup)', tone: 'muted' }],
      panelFresh ? 'connected, not needed — battery/PV covering' : notFresh, reason);
  }
  return null;
}

/* ── sparklines, tiles, slots ──────────────────────────────────────────────────────────── */

/** A 1-hour sparkline, or the note that stands in for it while the panel's reading is not fresh. */
export type SparkOrNote =
  | { spark: SparkSpec; note: null }
  | { spark: null; note: { text: string; title: string } };

const sparkOr = (fresh: boolean, spec: SparkSpec, note: { text: string; title: string } | null): SparkOrNote =>
  fresh || note == null ? { spark: spec, note: null } : { spark: null, note };

export interface CircuitTileView {
  key: number;
  name: string;
  /** "20A", or "30A · 240V" for a split-phase pair. */
  amps: string;
  watts: string;
  wattsTitle?: string;
  /** Green styling: a measured draw over 1 W on a fresh reading. */
  active: boolean;
  /** The bar's width, % of the breaker's rating. */
  pct: number;
  chLabel: string;
  /** A paired tile's "last hour": the sparkline (and its hue) or the note. A leg tile has none. */
  lastHour: (SparkOrNote & { hue: 'soc' | 'grid' }) | null;
  circuit: Shp2Circuit | undefined;
  pair?: Shp2PairedCircuit;
}

/** A circuit leg's tile (the "show legs" view). */
export function legTileView(c: Shp2Circuit, fresh: boolean): CircuitTileView {
  const w = c.watts ?? 0;
  const pct = c.setAmp ? Math.min(100, (w / (c.setAmp * 120)) * 100) : 0;
  return {
    key: c.ch,
    name: c.name,
    amps: `${c.setAmp ?? '—'}A`,
    watts: fresh ? fmtW(c.watts) : '—',
    ...(fresh ? {} : { wattsTitle: PANEL_FLOW_STALE_TITLE }),
    active: fresh && w > 1,
    pct: fresh ? pct : 0,
    chLabel: `ch${c.ch}${c.linkCh != null && c.linkMark ? `↔${c.linkCh}` : ''}`,
    lastHour: null,
    circuit: c,
  };
}

/** A paired circuit's tile (the default view): 240 V for split-phase, 120 V otherwise. */
export function pairedTileView(pc: Shp2PairedCircuit, circuits: ReadonlyArray<Shp2Circuit>, panelSn: string, fresh: boolean): CircuitTileView {
  const w = pc.watts ?? 0;
  const v = pc.isSplitPhase ? 240 : 120;
  const pct = pc.breakerAmps ? Math.min(100, (w / (pc.breakerAmps * v)) * 100) : 0;
  const active = fresh && w > 1;
  const metric = pc.isSplitPhase ? `pair${pc.primaryCh}_w` : `ch${pc.primaryCh}_w`;
  return {
    key: pc.primaryCh,
    name: pc.name,
    amps: `${pc.breakerAmps ?? '—'}A${pc.isSplitPhase ? ' · 240V' : ''}`,
    watts: fresh ? fmtW(pc.watts) : '—',
    ...(fresh ? {} : { wattsTitle: PANEL_FLOW_STALE_TITLE }),
    active,
    pct: fresh ? pct : 0,
    chLabel: pc.isSplitPhase ? `ch${pc.primaryCh}+${pc.secondaryCh}` : `ch${pc.primaryCh}`,
    lastHour: { ...sparkOr(fresh, { sn: panelSn, metric }, PANEL_SPARK_STALE_NOTE), hue: active ? 'soc' : 'grid' },
    circuit: circuits.find((c) => c.ch === pc.primaryCh),
    pair: pc,
  };
}

export interface SlotDetailView {
  energyRows: KvRow[];
  ratedPower: string;
  hwLink: string;
  errors: number;
  soc: SparkOrNote;
  watts: SparkOrNote;
}

export interface SlotView {
  slot: number;
  sn: string | null;
  status: { text: 'active' | 'connected' | 'disconnected'; tone: 'ok' | 'warn' | 'muted' };
  staleBadge: { text: string; title: string } | null;
  soc: string;
  socTitle?: string;
  socBarPct: number;
  socBarClass: string;
  /** The slot's metered power, sign-flipped (positive = the Core delivering), or "—" while not fresh. */
  watts: string;
  wattsTitle?: string;
  temp: string;
  tempTitle?: string;
  /** The in-box DPU detail; null for an empty or spare connector (no serial). */
  detail: SlotDetailView | null;
}

/** A nameplate kWh row kept while not fresh: the not-fresh sentence before the row's own title (its basis). */
function keptRow(r: KvRow): KvRow {
  return { ...r, title: `${PANEL_STATE_STALE_TITLE} ${r.title}` };
}

/** One energy-source slot. `sourceW` is the panel's chWatt for it (negative while its Core delivers). */
export function slotView(s: Shp2EnergySource, sourceW: number | null | undefined, panelSn: string, fresh: boolean): SlotView {
  // chWatt is reported as negative when the source is contributing power to SHP2: flipped, positive = discharging.
  const liveWatts = sourceW != null ? -sourceW : null;
  // The Core cards' rule and words for the two "via SHP2" sparklines (cardText.slotSparkNote).
  const note = slotSparkNote(false, { panelFresh: fresh });
  return {
    slot: s.slot,
    sn: s.sn,
    status: s.isConnected ? (s.isAcOpen ? { text: 'active', tone: 'ok' } : { text: 'connected', tone: 'warn' }) : { text: 'disconnected', tone: 'muted' },
    staleBadge: s.dpuStale ? slotStaleBadge(fresh) : null,
    soc: fmtPct(s.batteryPercentage),
    ...(fresh ? {} : { socTitle: PANEL_STATE_STALE_TITLE }),
    socBarPct: s.batteryPercentage ?? 0,
    socBarClass: socColor(s.batteryPercentage),
    watts: fresh ? fmtW(liveWatts) : '—',
    ...(fresh ? {} : { wattsTitle: PANEL_FLOW_STALE_TITLE }),
    temp: fmtTemp(s.emsBatTemp),
    ...(fresh ? {} : { tempTitle: PANEL_STATE_STALE_TITLE }),
    detail: s.sn
      ? {
          energyRows: slotEnergyRows(s.fullCap, s.batteryPercentage).map((r) => (fresh ? r : keptRow(r))),
          ratedPower: fmtW(s.ratePower),
          hwLink: s.hwConnect ? 'connected' : 'no link',
          errors: s.errorCodeNum ?? 0,
          soc: sparkOr(fresh, slotSocSpark(panelSn, s.slot), note),
          watts: sparkOr(fresh, slotWattsSpark(panelSn, s.slot), note),
        }
      : null,
  };
}

/* ── the pool column ───────────────────────────────────────────────────────────────────── */

export interface TimerView { label: string; rowTitle?: string; value: string; valueTitle?: string }

export interface PoolView {
  pct: string;
  pctTitle?: string;
  reserve: string;
  reserveTitle?: string;
  barPct: number;
  barClass: string;
  pctSpark: SparkOrNote;
  loadSpark: SparkOrNote;
  discharge: TimerView;
  charge: TimerView;
  energyRows: KvRow[];
  chargeLimit: ChargeLimitView;
}

/** The backup pool column. Both timers on the server's backupTimers verdict AND the card's own (backupTimerText). */
export function poolView(d: DeviceSnapshot, p: Shp2Projection, fresh: boolean): PoolView {
  const [full, stored] = poolEnergyRows(p.backupFullCapWh, p.backupRemainWh);
  return {
    pct: fmtPct(p.backupBatPercent),
    ...(fresh ? {} : { pctTitle: PANEL_STATE_STALE_TITLE }),
    reserve: fmtPct(p.backupReserveSoc),
    ...(fresh ? {} : { reserveTitle: PANEL_STATE_STALE_TITLE }),
    barPct: p.backupBatPercent ?? 0,
    barClass: socColor(p.backupBatPercent),
    pctSpark: sparkOr(fresh, { sn: d.sn, metric: 'backup_pct', percent: true }, PANEL_SPARK_STALE_NOTE),
    loadSpark: sparkOr(fresh, { sn: d.sn, metric: 'panel_load' }, PANEL_SPARK_STALE_NOTE),
    discharge: {
      label: DISCHARGE_TIMER_LABEL,
      rowTitle: DISCHARGE_TIMER_TITLE,
      value: backupTimerText(p.backupDischargeTimeMin, d.backupTimers?.discharge, fresh),
      ...(fresh ? {} : { valueTitle: PANEL_DISCHARGE_TIMER_STALE_TITLE }),
    },
    charge: {
      label: 'Charge time',
      value: backupTimerText(p.backupChargeTimeMin, d.backupTimers?.charge, fresh),
      ...(fresh ? {} : { valueTitle: PANEL_CHARGE_TIMER_STALE_TITLE }),
    },
    // "Stored now" is a present-tense label; while not fresh the figure is the panel's latest reading on hand.
    energyRows: fresh ? [full, stored] : [keptRow(full), { ...keptRow(stored), label: POOL_STORED_LABEL_LAST }],
    chargeLimit: chargeLimitView(p.chargeWattPower, connectedSlotCount(p.sources)),
  };
}

/* ── the circuit pop-up ────────────────────────────────────────────────────────────────── */

/** The tile that opened the pop-up: its channel (a pair's primary channel), and which of the two views it was on. */
export interface CircuitSelection { ch: number; paired: boolean }

/**
 * The pop-up's circuit and pair, looked up in the CURRENT view on every render. The card kept the objects captured at the
 * click while handing the pop-up its live verdict: opened on a panel that was not fresh, the pop-up showed the click's
 * watts as "Now" once the panel's reading was fresh again. Null (no pop-up) with no projection or no such tile.
 */
export function selectedCircuit(body: Shp2CardView['body'], sel: CircuitSelection | null): { circuit: Shp2Circuit; pair?: Shp2PairedCircuit } | null {
  if (!body || !sel) return null;
  const t = (sel.paired ? body.paired : body.legs).find((x) => x.key === sel.ch);
  return t?.circuit ? { circuit: t.circuit, pair: t.pair } : null;
}

/** The pop-up's "Now" stat: the panel's figure while fresh, else "—" with the reason. */
export function circuitModalNow(watts: number | null | undefined, panelFresh: boolean): { value: string; title?: string } {
  return panelFresh ? { value: fmtW(watts) } : { value: '—', title: PANEL_FLOW_STALE_TITLE };
}

/** The pop-up's muted line, or null while fresh. */
export function circuitModalStaleLine(panelFresh: boolean): string | null {
  return panelFresh ? null : CIRCUIT_MODAL_STALE_LINE;
}

/* ── the whole card ────────────────────────────────────────────────────────────────────── */

export interface Shp2CardView extends PanelFreshView {
  /** PANEL_DIM_CLASS while not fresh, else ''. */
  dimClass: string;
  online: { text: 'online' | 'offline'; tone: 'ok' | 'bad' };
  grid: GridLineView | null;
  /** The pool and circuits; null with no projection ("No telemetry yet."). */
  body: { pool: PoolView; legs: CircuitTileView[]; paired: CircuitTileView[] } | null;
  /** The energy-source slots; null with no projection. */
  sources: SlotView[] | null;
}

/** Every string, dim flag, tile state and sparkline-or-note the card shows. */
export function shp2CardView(d: DeviceSnapshot & { projection?: Shp2Projection }, serverNowMs: number): Shp2CardView {
  const v = panelFreshView(d, serverNowMs);
  const fresh = v.fresh;
  const p = d.projection?.kind === 'shp2' ? d.projection : undefined;
  return {
    ...v,
    dimClass: fresh ? '' : PANEL_DIM_CLASS,
    online: d.online ? { text: 'online', tone: 'ok' } : { text: 'offline', tone: 'bad' },
    grid: gridLineView(d.grid, d.off_grid, fresh),
    body: p
      ? {
          pool: poolView(d, p, fresh),
          legs: (p.circuits ?? []).map((c) => legTileView(c, fresh)),
          paired: (p.pairedCircuits ?? []).map((pc) => pairedTileView(pc, p.circuits ?? [], d.sn, fresh)),
        }
      : null,
    sources: p ? (p.sources ?? []).map((s, i) => slotView(s, p.sourceWatts?.[i], d.sn, fresh)) : null,
  };
}
