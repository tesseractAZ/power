/**
 * v1.216.0 — BATTERY ENERGY FROM GRID and BATTERY ENERGY FROM SOLAR: the battery's charge split by source, each part
 * booked from the meter that measures it, never as a remainder of Battery Energy In. Two lifetime counters
 * (`fleet_battery_from_grid_wh`, `fleet_battery_from_solar_wh`; energy, total_increasing, kWh) for Home Assistant
 * 2026.12's per-direction home battery. The recorder books them at each lifetime rollup (recorder.ts
 * bookBatterySources); this module holds the arithmetic, so the formulas can be read and tested on their own.
 *
 * A DARK SLOT (a home Core with no reading of its own, metered at its panel slot by the energy bridge), per bridge
 * window, from the bridge's own figures (BridgeSlotWindow: the slot's AC in and out, and the PV the bridge books):
 *
 *     in    = windowSplit(acOut, acIn, pv).inWh        the bridge's Battery Energy In for the window
 *     grid  = min(acIn, in)                            AC intake that stayed in the battery (never PV)
 *     solar = in − grid = min(in, max(0, pv − acOut))  the slot's AC output is served by PV first
 *
 * so grid + solar = the window's Battery Energy In, grid ≤ the slot's AC intake and solar ≤ the PV booked. At night (the
 * bridge's 'night' basis) pv is 0 whatever is passed. On the 'inferred' basis the PV figure is the rise in stored energy
 * less the net AC intake; beside AC intake that figure can carry grid energy, so the window's PV share is booked as
 * neither (left unsplit, reported), never as solar.
 *
 * A REPORTING CORE (its own readings arrive), over its own window:
 *
 *     grid  = max(0, ∫ max(0, src<slot>_w) − outlets)    the panel slot's AC intake (the slot meter) less what the
 *     outlets = ∫ max(0, max(0, total_out − ac_out) − pv_total)   Core passed to its own outlets that its PV did not cover
 *     solar = min(∫ pv_total, ∫ max(0, pv_total − max(ac_out, total_out)))
 *
 * v1.216.2 (review rv4-docs-2): the outlets' load is taken off part by part (each part of the window the bridge's windows
 * leave), the two clocks meeting only as energies (outletsUncovered). Over a span where the Core reports but has no
 * total_out reading its outlets are not known and the slot books no grid there (an understatement, logged); over a span
 * with no reading of the Core's own at all (it came back inside the window) its intake is booked as a dark slot's.
 *
 * Each instant of a slot's intake is booked once, by the bridge or by the reporting path, whatever either watermark does.
 * The reporting grid keeps its own watermark (BATTERY_SOURCES_REPORTING_KEY's ts) and advances it only at a rollup where
 * both windows it must not cross advanced (Grid Import (Home)'s and the bridge's), so it never passes the bridge's. Over
 * [its watermark, now] each slot is booked on exactly the parts the bridge's windows for that slot leave (spansOutside of
 * the windows as recorded, addSpan): the two together partition the span, however far the reporting watermark lags and
 * wherever a bridge window starts (at the bridge's watermark, or at a Core's dark instant inside the span).
 *
 * pv_total, ac_out (the Core's AC output to the panel) and total_out (every output of the Core, its own outlets
 * included) are the Core's own meters, one device and one clock, joined step-wise on their row instants; a span with
 * PV and no output reading books nothing; 0 when the sun is down at both ends of the window. These are AC and PV
 * terminal figures: while a Core reports, grid + solar exceed Battery Energy In (the packs' DC count) by the Core's
 * charger, converter and standby losses (its own outlets' load is taken off both).
 *
 * PER PANEL, per rollup, the slots' grid together is held to the import Grid Import (Home) booked for the panel's main
 * since grid was last booked (v1.216.2, review rv4-cap-1), and to the main's import over the entries' span: intake above
 * it is cut pro rata and reported, never booked as solar. The readings do not say where it came from (v1.216.6): energy from
 * another Core or PV crossing the panel's bus, a step in the charge that the slot readings and the main's reading place at
 * different moments (likely the 2026-12-15 cut, as a force-charge switched on), or, after a failed write, a dark slot's own grid.
 * Grid is
 * booked only at a rollup where Grid Import (Home) advanced: where it holds, the dark slots' grid waits for it (so a
 * lagging reporting window and the dark windows it spans share one cap). Nothing that cannot be attributed is guessed:
 * it is left unsplit and logged.
 */
import { windowSplit, type BridgeBasis, type BridgeRollupResult } from './energyBridge.js';

/** The two published lifetime rows (lifetime_totals). */
export const BATTERY_FROM_GRID_KEY = 'fleet_battery_from_grid_wh';
export const BATTERY_FROM_SOLAR_KEY = 'fleet_battery_from_solar_wh';
/** Not published: the reporting Cores' part of Battery Energy from Grid (wh, after the panel cap) and, as its ts, the
 *  instant up to which their slots' intake is booked (the reporting grid's watermark). Written with the two rows. */
export const BATTERY_SOURCES_REPORTING_KEY = 'battery_sources_reporting_grid_wh';
/** Below this, a window's AC intake is no intake (meter noise). */
export const SOURCES_EPS_WH = 1;
/** A Core meter's reading is held to the next row for at most this long (integrateWh's own gap). */
export const SOURCES_MAX_HOLD_MS = 10 * 60_000;
/** A cut episode's open line is logged once the energy it has cut passes this (every cut is totalled either way). */
export const SOURCES_CUT_LOG_WH = 50;
const nn = (v: number): number => (Number.isFinite(v) && v > 0 ? v : 0);

export interface DarkSlotSplit {
  /** The window's Battery Energy In (the bridge's split). */
  inWh: number;
  gridWh: number;
  solarWh: number;
  /** The PV share not booked as solar (inferred PV beside AC intake). grid + solar + unattributed = in. */
  unattributedWh: number;
}

/** One booked window of a dark slot, split by source. PURE. */
export function darkSlotSources(w: { acInWh: number; acOutWh: number; pvWh: number; basis: BridgeBasis }): DarkSlotSplit {
  const acIn = nn(w.acInWh), acOut = nn(w.acOutWh);
  const pv = w.basis === 'night' ? 0 : nn(w.pvWh);
  const { inWh } = windowSplit(acOut, acIn, pv);
  const gridWh = Math.min(acIn, inWh);
  const pvShare = inWh - gridWh;
  const inferredBesideIntake = w.basis === 'inferred' && acIn > SOURCES_EPS_WH;
  const solarWh = inferredBesideIntake ? 0 : pvShare;
  return { inWh, gridWh, solarWh, unattributedWh: pvShare - solarWh };
}

type Pt = { ts: number; value: number };

/**
 * The PV that went into a reporting Core's battery over [sinceMs, untilMs]: ∫ max(0, P − max(O1, O2)) with each series
 * held step-wise from its rows (each for less than `maxHoldMs`), joined on the union of their row instants. The rows must be
 * fetched from before `sinceMs` (the recorder writes an unchanged meter only at its 5-minute heartbeat), so each value
 * in force at `sinceMs` is known. A span with PV above 0 and neither output reading counts toward `noOutMs` and books
 * nothing (a missing output is not 0 W). `coveredMs`: the spans booked. PURE; each series ascending by ts.
 */
export function pvIntoPackWh(
  pv: readonly Pt[],
  acOut: readonly Pt[],
  totalOut: readonly Pt[],
  sinceMs: number,
  untilMs: number,
  maxHoldMs = SOURCES_MAX_HOLD_MS,
): { wh: number; coveredMs: number; noOutMs: number } {
  if (!(untilMs > sinceMs)) return { wh: 0, coveredMs: 0, noOutMs: 0 };
  // The edges: the window's start, every row instant inside it, and the instant each row's hold runs out.
  const ts = new Set<number>([sinceMs]);
  for (const s of [pv, acOut, totalOut]) {
    for (const p of s) for (const t of [p.ts, p.ts + maxHoldMs]) if (t > sinceMs && t < untilMs) ts.add(t);
  }
  const edges = [...ts].sort((a, b) => a - b);
  edges.push(untilMs);
  // The value in force at t: the last row at or before t, if it is at most maxHoldMs old. The edges ascend, so each
  // series is walked once.
  const cursor = (s: readonly Pt[]) => {
    let i = -1;
    return (t: number): number | null => {
      while (i + 1 < s.length && s[i + 1].ts <= t) i++;
      if (i < 0) return null;
      const p = s[i];
      return t - p.ts < maxHoldMs && Number.isFinite(p.value) ? p.value : null;
    };
  };
  const atPv = cursor(pv), atAc = cursor(acOut), atTot = cursor(totalOut);
  let wh = 0, coveredMs = 0, noOutMs = 0;
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i], b = edges[i + 1];
    const p = atPv(a);
    const o1 = atAc(a), o2 = atTot(a);
    if (p == null || !(p > 0)) continue;
    if (o1 == null && o2 == null) { noOutMs += b - a; continue; }
    const o = Math.max(0, o1 ?? 0, o2 ?? 0);
    wh += (Math.max(0, p - o) * (b - a)) / 3_600_000;
    coveredMs += b - a;
  }
  return { wh, coveredMs, noOutMs };
}

/**
 * v1.216.2 (review rv4-docs-2) — a reporting Core's own outlets, over [sinceMs, untilMs]: the part of their load its own PV
 * did not cover that its own AC input carried, ∫ min(max(0, max(0, totalOut − acOut) − pv), acIn), each series held
 * step-wise from its rows (each for less than `maxHoldMs`) and joined on the union of their row instants, as pvIntoPackWh.
 * That load is AC intake passed straight out, never stored, so the slot's intake less it is what can have gone into the
 * packs. total_out is every output of the Core, ac_out its AC output to the panel: the difference is its own outlets. An
 * ac_out or pv_total with no reading counts as 0 (the most the outlets could have taken). v1.216.3 (review rv5-outlets-1):
 * at each step the load is capped by the Core's AC input then (ac_in, same device, same clock), so outlet load its battery
 * fed (no AC input) is never taken off an intake elsewhere in the window; an ac_in with no reading leaves it uncapped (the
 * most). The window splits three ways (each list in order, no two spans of one list touching): `known`, a total_out
 * reading in force; `missing`, none, though another reading of the Core's own is (it reports, its outlets not known: the
 * caller books no grid there); the rest, none of the three (the Core is dark there: the caller books the slot's gross AC
 * intake there as grid, as before v1.216.2, its outlets not seen). PURE; each series ascending by ts, fetched from before
 * `sinceMs`.
 */
export function outletsUncovered(
  pv: readonly Pt[],
  acOut: readonly Pt[],
  totalOut: readonly Pt[],
  acIn: readonly Pt[],
  sinceMs: number,
  untilMs: number,
  maxHoldMs = SOURCES_MAX_HOLD_MS,
): { wh: number; known: Array<[number, number]>; missing: Array<[number, number]> } {
  const known: Array<[number, number]> = [];
  const missing: Array<[number, number]> = [];
  if (!(untilMs > sinceMs)) return { wh: 0, known, missing };
  // The edges: the window's start, every row instant inside it, and the instant each row's hold runs out.
  const at = new Set<number>([sinceMs]);
  for (const series of [pv, acOut, totalOut, acIn]) {
    for (const row of series) for (const t of [row.ts, row.ts + maxHoldMs]) if (t > sinceMs && t < untilMs) at.add(t);
  }
  const edges = [...at].sort((a, b) => a - b);
  edges.push(untilMs);
  // The value in force at t: the last row at or before it, if it is less than maxHoldMs old (each series walked once).
  const held = (series: readonly Pt[]) => {
    let i = -1;
    return (t: number): number | null => {
      while (i + 1 < series.length && series[i + 1].ts <= t) i++;
      if (i < 0) return null;
      const row = series[i];
      return t - row.ts < maxHoldMs && Number.isFinite(row.value) ? row.value : null;
    };
  };
  const into = (list: Array<[number, number]>, a: number, b: number): void => {
    const prev = list[list.length - 1];
    if (prev && prev[1] === a) prev[1] = b;
    else list.push([a, b]);
  };
  const atPv = held(pv), atAc = held(acOut), atTot = held(totalOut), atIn = held(acIn);
  let wh = 0;
  for (let i = 0; i + 1 < edges.length; i++) {
    const a = edges[i], b = edges[i + 1];
    const tot = atTot(a), ac = atAc(a), pvW = atPv(a);
    if (tot == null) {
      if (ac != null || pvW != null) into(missing, a, b);
      continue;
    }
    const outlets = Math.max(0, tot - Math.max(0, ac ?? 0));
    const uncovered = Math.max(0, outlets - Math.max(0, pvW ?? 0));
    const inW = atIn(a);
    wh += ((inW == null ? uncovered : Math.min(uncovered, Math.max(0, inW))) * (b - a)) / 3_600_000;
    into(known, a, b);
  }
  return { wh, known, missing };
}

/** A reporting Core's solar over its own window: what went into its battery from PV, never more than PV Production counted
 *  for it over the same window (`pvBookedWh`), 0 when the sun is down at both ends. PURE. */
export function reportingCoreSolar(x: { pvBookedWh: number; pvIntoPackWh: number; sunDown: boolean }): number {
  return x.sunDown ? 0 : Math.min(nn(x.pvBookedWh), nn(x.pvIntoPackWh));
}

/**
 * Per panel per rollup: the slots' grid together never exceeds `panelGridWh`, the cap the recorder sets (v1.216.4: an
 * import Grid Import (Home) counted for the panel's main, lowered by the main's import over the span and by what an older
 * release booked over it). A cut is shared pro rata and reported; it is never given to solar.
 * With no reading of the main (null), nothing is cut and the cap is reported skipped when there was intake to hold to it.
 * PURE.
 */
export function capPanelGrid(gridWh: readonly number[], panelGridWh: number | null): { booked: number[]; cutWh: number; skipped: boolean } {
  const g = gridWh.map(nn);
  const sum = g.reduce((a, b) => a + b, 0);
  if (panelGridWh == null) return { booked: g, cutWh: 0, skipped: sum > 0 };
  const room = nn(panelGridWh);
  if (sum <= room) return { booked: g, cutWh: 0, skipped: false };
  return { booked: g.map((x) => (sum > 0 ? (x * room) / sum : 0)), cutWh: sum - room, skipped: false };
}

/** A span of time [start, end], ms. */
export type SourcesSpan = readonly [number, number];

/**
 * `spans` (ascending, none overlapping or touching another: what this returns) with [startMs, endMs] added, merged into
 * any span it overlaps or touches. An empty span adds nothing. PURE: `spans` is not changed.
 */
export function addSpan(spans: ReadonlyArray<SourcesSpan>, startMs: number, endMs: number): Array<[number, number]> {
  const all: Array<[number, number]> = spans.map(([a, b]) => [a, b]);
  if (endMs > startMs) all.push([startMs, endMs]);
  all.sort((x, y) => x[0] - y[0]);
  const out: Array<[number, number]> = [];
  for (const [a, b] of all) {
    const prev = out[out.length - 1];
    if (prev && a <= prev[1]) prev[1] = Math.max(prev[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The parts of [sinceMs, untilMs] that no span of `covered` (addSpan's form) covers, in order. With the covered parts they
 * partition the window: what is booked over these is booked over no covered instant, and misses no uncovered one. PURE.
 */
export function spansOutside(covered: ReadonlyArray<SourcesSpan>, sinceMs: number, untilMs: number): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  let a = sinceMs;
  for (const [s, e] of covered) {
    if (a >= untilMs) break;
    if (s > a) out.push([a, Math.min(s, untilMs)]);
    a = Math.max(a, e);
  }
  if (a < untilMs) out.push([a, untilMs]);
  return out;
}

/** One slot's grid share over a span starting at `sinceMs`, for its panel's cap. `pvOutWh` (dark windows): the slot's AC
 *  output that PV served, min(acOut, pv): the most a cut on the panel could be PV crossing its bus from this slot.
 *  `reporting`: a reporting Core's slot (its booked share is the reporting row's). */
export interface SourcesGridEntry { panelSn: string; slot: number; gridWh: number; sinceMs: number; pvOutWh?: number; reporting?: boolean }

/** What one bridge rollup's dark windows book. */
export interface DarkSourcesBooking {
  grid: SourcesGridEntry[];
  solarWh: number;
  /** Σ in over the booked windows (= Σ grid + solar + unattributed). */
  inWh: number;
  /** Per slot, the PV share left unsplit (inferred PV beside AC intake). */
  unattributed: Array<{ panelSn: string; slot: number; wh: number }>;
  /** Windows the bridge metered at the slot and did not book (not metered, refused): nothing is split for them. */
  unmetered: Array<{ panelSn: string; slot: number; reason: string }>;
  /** Windows where the Core's own pack meters counted instead (the slot had no reading): their Battery In, with the
   *  Core's own PV booked by the reporting path and the grid share unmetered. */
  own: Array<{ panelSn: string; slot: number; sn: string; inWh: number }>;
}

/**
 * The dark slots' windows of one bridge rollup, split by source. A held rollup (nothing booked, the watermark kept)
 * books nothing here either: its windows come back merged. A window the bridge did not book ('unbridgeable': no slot
 * reading, a refused or uninferable daylight window) books nothing, as Battery Energy In books nothing for it, whatever
 * AC figures it carries. PURE.
 */
export function darkWindowSources(br: BridgeRollupResult): DarkSourcesBooking {
  const out: DarkSourcesBooking = { grid: [], solarWh: 0, inWh: 0, unattributed: [], unmetered: [], own: [] };
  if (br.held === true) return out;
  for (const w of br.slots) {
    if (!(w.sinceMs < br.untilMs)) continue;
    if (w.own === true) { out.own.push({ panelSn: w.panelSn, slot: w.slot, sn: w.sn, inWh: nn(w.inWh) }); continue; }
    if (w.basis === 'unbridgeable') { out.unmetered.push({ panelSn: w.panelSn, slot: w.slot, reason: w.reason ?? 'not booked' }); continue; }
    const s = darkSlotSources({ acInWh: w.acInWh, acOutWh: w.acOutWh, pvWh: w.pvWh, basis: w.basis });
    const pvOutWh = Math.min(nn(w.acOutWh), w.basis === 'night' ? 0 : nn(w.pvWh));
    out.grid.push({ panelSn: w.panelSn, slot: w.slot, gridWh: s.gridWh, sinceMs: w.sinceMs, pvOutWh });
    out.solarWh += s.solarWh;
    out.inWh += s.inWh;
    if (s.unattributedWh > 0) out.unattributed.push({ panelSn: w.panelSn, slot: w.slot, wh: s.unattributedWh });
  }
  return out;
}

/** One open episode of a condition that keeps the counters from splitting something. `logged`: its open line was logged. */
export interface SourcesEpisode { kind: string; label: string; sinceMs: number; rollups: number; wh: number; logged: boolean }

/** v1.216.2 (review rv4-long-episodes-restart) — an open episode as battery_sources_episodes keeps it across a restart:
 *  its kind, a panel serial ('' for the fleet) and a slot (0 for a panel or the fleet), its start, rollups, energy and
 *  whether its open line was logged. Never a label (derived again from the devices) nor a Core's serial. */
export interface SourcesEpisodeRow { kind: string; panelSn: string; slot: number; sinceMs: number; rollups: number; wh: number; logged: boolean }

/** The kinds keyed by nothing (one episode for the fleet), by a panel's serial, by a Core's serial (placed at its slot to
 *  be kept, `place`); every other kind is keyed by its slot, `panel#slot`. */
const FLEET_EPISODE_KINDS: ReadonlySet<string> = new Set(['dark-split', 'solar-over-pv', 'not-listed']);
const PANEL_EPISODE_KINDS: ReadonlySet<string> = new Set(['cut', 'cap-skipped']);
const CORE_EPISODE_KINDS: ReadonlySet<string> = new Set(['no-out']);

/** Where an episode is kept: its panel serial and slot, from its kind and key. A Core's episode is placed at the slot
 *  `coreSlot` lists it at (a key restored at start is that slot already, until `rekey`); null: not kept (a Core listed at
 *  no slot, whose only key is its serial, or a key of no known shape). PURE. */
export function sourcesEpisodePlace(kind: string, key: string, coreSlot: (sn: string) => { panelSn: string; slot: number } | null): { panelSn: string; slot: number } | null {
  if (FLEET_EPISODE_KINDS.has(kind)) return key === '' ? { panelSn: '', slot: 0 } : null;
  if (PANEL_EPISODE_KINDS.has(kind)) return key !== '' && !key.includes('#') ? { panelSn: key, slot: 0 } : null;
  if (CORE_EPISODE_KINDS.has(kind) && !key.includes('#')) return coreSlot(key);
  const at = key.lastIndexOf('#');
  const slot = Number(key.slice(at + 1));
  return at > 0 && Number.isInteger(slot) && slot > 0 ? { panelSn: key.slice(0, at), slot } : null;
}

/** The key a kept episode is restored under (a Core's: its slot's, until the first rollup that lists a Core there moves it
 *  to that Core, `rekey`). PURE. */
export const sourcesEpisodeKey = (kind: string, panelSn: string, slot: number): string =>
  FLEET_EPISODE_KINDS.has(kind) ? '' : PANEL_EPISODE_KINDS.has(kind) ? panelSn : `${panelSn}#${slot}`;

/**
 * One INFO line when a condition starts and one when it ends, per key (a slot, a panel, a Core): a counter that sits
 * flat for a reason says so once, and says when it counts again. An episode ends only where the caller saw the condition
 * end (`close`, with the line for what it saw): a rollup that could not evaluate a key leaves its episode open, so no
 * line claims what the evaluating path did not see. `logAtWh`: the open line waits until the episode's energy passes it
 * (every rollup's energy is still added); an episode whose open line was never logged closes without a line. v1.216.2
 * (review rv4-long-episodes-restart): the recorder keeps the open episodes with the counters (`rows`) and reads them back
 * at start (`restore`), so a condition under way across a restart keeps one open line, its start, and its count.
 */
export function createSourcesEpisodes(log: (m: string) => void) {
  const open = new Map<string, SourcesEpisode>();
  /** v1.216.3 (review rv5-ep-2) — between `hold` and `release`: the lines held, and the episodes as they were. */
  let held: { lines: string[]; was: Map<string, SourcesEpisode> } | null = null;
  const emit = (m: string): void => { if (held) held.lines.push(m); else log(m); };
  return {
    /** v1.216.3 (review rv5-ep-2) — a rollup starts: its lines wait for `release`, and the episodes as they are now are
     *  kept to go back to. */
    hold(): void {
      held = { lines: [], was: new Map([...open].map(([k, e]) => [k, { ...e }])) };
    },
    /** The rollup's write committed: its lines are logged. It did not (it failed, or the rollup wrote nothing): its lines
     *  are dropped and the episodes are as the last committed write left them, so what the table keeps and what was
     *  logged never part (a crash then reads back no state the log has moved past). */
    release(committed: boolean): void {
      const h = held;
      held = null;
      if (!h) return;
      if (committed) {
        for (const m of h.lines) log(m);
      } else {
        open.clear();
        for (const [k, e] of h.was) open.set(k, e);
      }
    },
    /** The condition holds for `key` this rollup: open its episode, or add the rollup and its energy to the open one. */
    note(kind: string, key: string, nowMs: number, label: string, openLine: string | ((e: SourcesEpisode) => string), wh = 0, logAtWh = 0): void {
      const k = `${kind}|${key}`;
      let e = open.get(k);
      if (e) { e.rollups += 1; e.wh += nn(wh); e.label = label; } else { e = { kind, label, sinceMs: nowMs, rollups: 1, wh: nn(wh), logged: false }; open.set(k, e); }
      if (!e.logged && (logAtWh <= 0 || e.wh > logAtWh)) {
        e.logged = true;
        emit(typeof openLine === 'string' ? openLine : openLine(e));
      }
    },
    /** The caller saw the condition end for `key`: its episode closes with `line` (logged only if its open line was). */
    close(kind: string, key: string, line: (e: SourcesEpisode) => string): void {
      const k = `${kind}|${key}`;
      const e = open.get(k);
      if (!e) return;
      open.delete(k);
      if (e.logged) emit(line(e));
    },
    /** The keys of the open episodes of `kind`. */
    keys(kind: string): string[] {
      return [...open.keys()].filter((k) => k.startsWith(`${kind}|`)).map((k) => k.slice(kind.length + 1));
    },
    list(): Array<{ kind: string; label: string; sinceMs: number; rollups: number; wh: number }> {
      return [...open.values()].map(({ kind, label, sinceMs, rollups, wh }) => ({ kind, label, sinceMs, rollups, wh }));
    },
    /** v1.216.2 — the open episodes to keep (battery_sources_episodes), placed by `sourcesEpisodePlace`; one per place
     *  (the earliest), so a restored Core episode not yet moved to its Core cannot write its slot twice. v1.216.3 (review
     *  rv5-ep-5): with `listed`, only at a panel still listed, and a Core's only at a slot that lists a Core: an episode no
     *  rollup can close (a panel removed, a Core taken from its slot) lasts until the next restart, not for ever. */
    rows(coreSlot: (sn: string) => { panelSn: string; slot: number } | null, listed?: { panels: ReadonlySet<string>; coreSlots: ReadonlySet<string> }): SourcesEpisodeRow[] {
      const out = new Map<string, SourcesEpisodeRow>();
      for (const [k, e] of open) {
        const at = sourcesEpisodePlace(e.kind, k.slice(e.kind.length + 1), coreSlot);
        if (at == null) continue;
        if (listed && at.panelSn !== '' && (!listed.panels.has(at.panelSn) || (CORE_EPISODE_KINDS.has(e.kind) && !listed.coreSlots.has(`${at.panelSn}#${at.slot}`)))) continue;
        const id = `${e.kind}|${at.panelSn}|${at.slot}`;
        const was = out.get(id);
        if (!was || e.sinceMs < was.sinceMs) out.set(id, { kind: e.kind, panelSn: at.panelSn, slot: at.slot, sinceMs: e.sinceMs, rollups: e.rollups, wh: e.wh, logged: e.logged });
      }
      return [...out.values()];
    },
    /** v1.216.2 — the episodes kept by the last committed write, read back at start: open again as they were, unlabelled
     *  until `relabel`, and nothing is logged (an open line logged before the restart is not logged again). */
    restore(rows: ReadonlyArray<SourcesEpisodeRow>): void {
      for (const r of rows) {
        open.set(`${r.kind}|${sourcesEpisodeKey(r.kind, r.panelSn, r.slot)}`, { kind: r.kind, label: '', sinceMs: r.sinceMs, rollups: r.rollups, wh: nn(r.wh), logged: r.logged });
      }
    },
    /** Each restored episode not labelled yet gets `labelOf(kind, key)`'s label (the devices are known at a rollup, not at
     *  start). */
    relabel(labelOf: (kind: string, key: string) => string): void {
      for (const [k, e] of open) if (e.label === '') e.label = labelOf(e.kind, k.slice(e.kind.length + 1));
    },
    /** A restored episode under `from` (a Core's, under its slot) moves to `to` (the Core listed there now); where `to` has
     *  one already, that one stays and `from`'s is dropped. */
    rekey(kind: string, from: string, to: string): void {
      const e = open.get(`${kind}|${from}`);
      if (!e || from === to) return;
      open.delete(`${kind}|${from}`);
      if (!open.has(`${kind}|${to}`)) open.set(`${kind}|${to}`, e);
    },
  };
}

/** "the panel"; with more than one panel, the panel's name ("panel" when it is missing or carries its serial). Never a
 *  serial. PURE. */
export function sourcesPanelLabel(panels: ReadonlyArray<{ sn: string; deviceName?: string | null }>, panelSn: string): string {
  if (panels.length <= 1) return 'the panel';
  const name = panels.find((p) => p.sn === panelSn)?.deviceName;
  return typeof name === 'string' && name.trim() !== '' && !name.includes(panelSn) ? name.trim() : 'panel';
}

/** Wh → "1.234" kWh, for the log lines. */
export const sourcesKwh = (wh: number): string => (nn(wh) / 1000).toFixed(3);

/** /api/debug/battery-lifetime `batterySources`: the last rollup's split, for diagnosis. Labels only, never a serial; none of
 *  it is published to Home Assistant. */
export interface BatterySourcesDebug {
  /** The rollup this describes. */
  atMs: number;
  /** 'not-created': the rows do not exist yet (the entities read unknown); 'created': this rollup created them at 0;
   *  'booked': it booked a window; 'failed': the split or the write failed (nothing advanced). */
  state: 'not-created' | 'created' | 'booked' | 'failed';
  /** What this rollup added, Wh. */
  gridWh: number;
  solarWh: number;
  /** The dark slots' windows (the energy bridge): Battery Energy In, and the part booked as neither. null: the bridge held
   *  its window or failed (nothing booked for dark slots). */
  dark: { inWh: number; gridWh: number; solarWh: number; unattributedWh: number } | null;
  /** The reporting Cores: the slots' grid before the cap, from `gridSinceMs` (the reporting grid's watermark) over the
   *  parts of the window each slot's bridge windows leave — both
   *  null when it held (Grid Import (Home) or the energy bridge held its window, or the bridge failed: the merged window is
   *  booked once both advance) — and the solar booked from their own meters (null: PV Production did not advance).
   *  v1.216.2: `gridWh` is each slot's AC intake less its Core's own outlets' share its PV did not cover (`outletsWh`), over
   *  the spans with a total_out reading; `noOutletWh`: the intake over spans with none, booked as no grid (null where held). */
  reporting: { gridWh: number | null; gridSinceMs: number | null; solarWh: number | null; outletsWh: number | null; noOutletWh: number | null };
  /** Per panel with grid to check: the slots' grid before the check (`gridBeforeCapWh`; v1.216.3, review rv5-docs-5, named
   *  `intakeWh` before: a reporting slot's AC intake less its Core's outlets' share and less the intake over spans with no
   *  total_out reading, a dark slot's split grid, and the held dark windows booked in this cap), the panel main's import
   *  over the span (null: no reading), the import Grid Import (Home) counted for the panel that the cap holds it to
   *  (`importWh`, v1.216.2; v1.216.4, review rv6: since the base, or, with the rows behind or no valid base, this
   *  rollup's), the dark slots' grid held at earlier rollups and booked in this cap (`heldWh`), the cut. */
  panels: Array<{ label: string; gridBeforeCapWh: number; panelGridWh: number | null; importWh: number; heldWh: number; cutWh: number; skipped: boolean }>;
  /** v1.216.2: the dark slots' grid held this rollup for Grid Import (Home) to advance (for the rollup that books the
   *  reporting grid). */
  heldGridWh: number;
  /** v1.216.4 (review rv6): the dark grid held from before Grid Import (Home)'s watermark that this rollup's check leaves
   *  out. v1.216.5 (reviews rv7-T6, rv8-C5): nothing is dropped at a rollup whose write fails. */
  droppedGridWh: number;
  /** The open episodes (a log line each once it opened; a cut's once its energy passed SOURCES_CUT_LOG_WH). */
  episodes: Array<{ kind: string; label: string; sinceMs: number; rollups: number; wh: number }>;
  /** Since this process started, over the rollups whose write succeeded: what the two counters booked, and what was split
   *  into neither — inferred solar beside AC intake, intake cut at a panel main, and the Battery Energy In of windows a
   *  Core's own meters counted (their grid share unmetered; their solar is booked from those meters), and (v1.216.2) a
   *  reporting slot's intake over spans with no total_out reading of its Core's — plus the rollups at which a panel's cap
   *  was skipped (no reading of its main). */
  sinceBootWh: { grid: number; solar: number; notSplit: { inferredBesideIntake: number; cut: number; ownGrid: number; noOutlet: number }; capSkippedRollups: number };
  /** The last failure message, null after a write that succeeded. */
  lastError: string | null;
}
