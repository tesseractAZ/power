/**
 * v1.216.7 — the Battery tab's display decisions, pure (run by server/test/batteryTabTruth.test.ts; no browser
 * imports).
 *
 * Two states must both render truthfully. With the Cores reporting, every pack figure comes from their own
 * telemetry, as before. With no Core reporting (cloud-offline, no direct telemetry), the panel still reads each
 * wired Core's slot: state of charge, watts, the EMS battery temperature. A figure built only from Core pack
 * telemetry was then NOT evaluated, and says so in the shared words (notEvaluated.ts); a panel reading keeps its
 * figure, and is called stale only when the PANEL's own reading is not fresh.
 */
import type { DeviceSnapshot } from '../types';
import { NOT_EVALUATED_VALUE, notEvaluatedCaption } from '../notEvaluated';

/** Why a pack-derived tile has no figure: no home Core reports ('cores'), or Cores report and no pack did
 *  ('no-data'). null: packs reported, the figure stands. */
export type PackTileReason = 'cores' | 'no-data' | null;

/** The reason for the pack-derived tiles (Avg SoH, Hottest pack, Worst cell spread, Cells balancing). */
export function packTileReason(packs: number, reportingCores: number): PackTileReason {
  if (packs > 0) return null;
  return reportingCores <= 0 ? 'cores' : 'no-data';
}

/** The caption under a pack-derived tile with no figure, or undefined when the packs reported. */
export function packTileCaption(reason: PackTileReason): string | undefined {
  return reason == null ? undefined : notEvaluatedCaption(reason);
}

/** Home Cores (wired to a panel, or every Core when no panel lists any) and how many of them report their own
 *  telemetry (online with a projection) — the count the pack figures are made of. */
export function homeCoresReporting(
  dpus: ReadonlyArray<{ sn: string; online: boolean; projection?: unknown }>,
  isHome: (sn: string) => boolean,
): { connected: number; reporting: number } {
  const home = dpus.filter((d) => isHome(d.sn));
  return { connected: home.length, reporting: home.filter((d) => d.online && d.projection != null).length };
}

/* ── Capacity tile (F1) ─────────────────────────────────────────────────────────────────── */

/** The capacity tile's tooltip when its figure is the panel's own aggregate. */
export const NAMEPLATE_CAPACITY_TITLE =
  "The panel's own Backup Capacity: the nameplate total of the Cores wired to it. The add-on's pool figures (Off-grid runway card) use the packs' measured full-charge capacity where one is known, at or below nameplate; that card names its basis.";

/** The tooltip when the figure is the reporting packs' own full-charge capacity (no panel aggregate). */
export const PACK_CAPACITY_TITLE = "The reporting packs' own full-charge capacity (their BMS reading).";

export interface CapacityTileView { label: string; value: string; title?: string; nameplate: boolean }

/**
 * The capacity tile. The panel's aggregate (backupFullCapWh) is NAMEPLATE and is labelled so; without it the
 * reporting packs' summed full-charge capacity stands in, and with neither the figure was not evaluated.
 * `packPairs` is how many packs reported both their full and design capacity (the pair-gated sum's population).
 */
export function capacityTile(panelFullCapWh: number | null | undefined, packKwh: number, packPairs: number): CapacityTileView {
  if (panelFullCapWh != null && Number.isFinite(panelFullCapWh)) {
    return { label: 'Nameplate capacity', value: `${(panelFullCapWh / 1000).toFixed(1)} kWh`, title: NAMEPLATE_CAPACITY_TITLE, nameplate: true };
  }
  if (packPairs > 0) return { label: 'Capacity', value: `${packKwh.toFixed(1)} kWh`, title: PACK_CAPACITY_TITLE, nameplate: false };
  return { label: 'Capacity', value: NOT_EVALUATED_VALUE, nameplate: false };
}

/* ── Cells balancing tile (F6) ──────────────────────────────────────────────────────────── */

export function balancingTile(balancing: number, reason: PackTileReason): { value: string; accent: string; sub?: string } {
  if (reason != null) return { value: NOT_EVALUATED_VALUE, accent: 'text-muted', sub: notEvaluatedCaption(reason) };
  return { value: String(balancing), accent: balancing > 0 ? 'text-accent' : 'text-muted' };
}

/* ── The panel's own reading (F4, F5) ───────────────────────────────────────────────────── */

/**
 * Is the panel's reading fresh? The server's verdict (`readbackFresh`, shp2ReadbackFresh: online, a quota inside
 * the readback window, not a replayed cloud shadow) — the one the Energy flow card freezes on. From a server that
 * sends no verdict: online and not replaying a shadow.
 */
export function panelReadingFresh(p: Pick<DeviceSnapshot, 'online' | 'readbackFresh' | 'contentStaleSinceMs'> | null | undefined): boolean {
  if (!p) return false;
  if (p.readbackFresh != null) return p.readbackFresh === true;
  return p.online === true && p.contentStaleSinceMs == null;
}

export interface EmsTileView {
  /** Dim the tile: the PANEL's reading is not fresh. */
  dim: boolean;
  /** The visible chip, or null. */
  chip: string | null;
  chipTitle?: string;
  /** A muted line under the reading, or null: the slot's Core is offline in the cloud. */
  note: string | null;
  noteTitle?: string;
}

/** One SHP2 EMS battery-temperature tile. The reading is the panel's own, so it is stale only when the panel's
 *  reading is; a Core offline in the cloud is said apart, as a muted note. */
export function emsTileView(panelFresh: boolean, dpuStale: boolean | undefined): EmsTileView {
  return {
    dim: !panelFresh,
    chip: panelFresh ? null : 'stale',
    ...(panelFresh ? {} : { chipTitle: "The panel's own reading is not fresh: this is its last reading." }),
    note: dpuStale === true ? 'Core offline in cloud · panel reading' : null,
    ...(dpuStale === true
      ? { noteTitle: "The Core is offline in the EcoFlow cloud and sends no telemetry of its own. This temperature is the panel's own reading of its slot; the battery is still wired and counted in the panel's pool." }
      : {}),
  };
}

/* ── The slot tile's plate (v1.219.0) ───────────────────────────────────────────────────── */

/** The lines of the server's alarm on a panel's slot reading, whole °C (server panelSlotTemp.ts, pinned equal by test). */
export const PANEL_SLOT_TEMP_LINES_C = { info: 32, warning: 37, critical: 47 } as const;

/** Does the slot's Core report cell temperatures of its own now: listed online, its telemetry not frozen (the server's
 *  `dpuFrozen`: no change of its power, charge, battery voltage or current seen for 5 minutes), at least one pack
 *  temperature read? The alarm goes by the cell readings themselves (server panelSlotTemp.ts ownCellsNewAtMs), so the two can
 *  differ for a Core listed online, either way. Current here and not to the alarm: its cells silent while its power still
 *  changes, telemetry that stopped 3 to 5 minutes ago, cached reports served in turn. The reverse (the tile takes the panel
 *  lines and no alarm stands): a Core at rest whose cell voltages alone move, one read for the first time after a start. */
export function ownCellsCurrent(
  core: { online: boolean; projection?: { packs?: ReadonlyArray<{ maxCellTemp?: number | null; temp?: number | null }> | null } | null } | undefined,
  slot: { dpuFrozen?: boolean },
): boolean {
  return core?.online === true && slot.dpuFrozen !== true
    && (core.projection?.packs ?? []).some((pk) => (pk.maxCellTemp ?? pk.temp) != null);
}

/** The plate of a slot reading on the panel lines, classified on the whole °C as the alarm does. Null under the info line,
 *  and while the Core's own cells are current: the tile then keeps the cell band. */
export function slotTempPlate(c: number | null | undefined, ownCells: boolean): 'warm' | 'hot' | 'crit' | null {
  if (c == null || ownCells) return null;
  const r = Math.round(c);
  return r >= PANEL_SLOT_TEMP_LINES_C.critical ? 'crit' : r >= PANEL_SLOT_TEMP_LINES_C.warning ? 'hot' : r >= PANEL_SLOT_TEMP_LINES_C.info ? 'warm' : null;
}

/* ── Fleet pack matrix column header (F5) ───────────────────────────────────────────────── */

/** Where a panel lists a Core in a connected slot (connectedSourceListings), as the header needs it. */
export interface CoreSlotListing {
  slot: number;
  /** The slot's state of charge as the panel reads it, %. */
  socPct: number | null;
  /** The listing panel's reading is fresh (panelReadingFresh). */
  panelFresh: boolean;
  /** 'SHP2' for the house panel, else that panel's name. */
  panelLabel: string;
}

export interface CoreColumnView {
  /** ok: reports its own telemetry; panel: offline in the cloud, read through a panel slot; offline: neither. */
  dot: 'ok' | 'panel' | 'offline';
  lines: string[];
  title?: string;
  dim: boolean;
}

/** Does the matrix draw any pack cell for this Core? The cells are pack positions 1..`maxPacks` of its projection,
 *  which a Core keeps through a cloud-offline flip (and which a Core the cloud lists offline may still update). */
export function packCellsShown(packs: ReadonlyArray<{ num: number }> | null | undefined, maxPacks: number): boolean {
  return (packs ?? []).some((p) => p.num >= 1 && p.num <= maxPacks);
}

/** What the dimmed pack cells under a cloud-offline Core are: its latest pack telemetry, when the matrix draws any. */
const OFFLINE_CELLS_NOTE = 'the dimmed pack cells show the latest pack telemetry received from it';

/** A Core's column header. A Core reporting its own telemetry is drawn as before. A cloud-offline Core a panel
 *  lists in a connected slot is told apart from one no panel lists: the slot, and its state of charge while the
 *  panel's reading is fresh. `cellsShown` (packCellsShown): the matrix draws pack cells under it, which the title
 *  then names as its latest pack telemetry rather than saying it has none. */
export function coreColumnView(online: boolean, listing: CoreSlotListing | null, cellsShown: boolean): CoreColumnView {
  if (online) return { dot: 'ok', lines: [], dim: false };
  if (listing == null) {
    const cells = cellsShown ? `; ${OFFLINE_CELLS_NOTE}` : '';
    return { dot: 'offline', lines: ['offline'], title: `Offline in the EcoFlow cloud, and no panel lists it in a connected slot${cells}.`, dim: true };
  }
  const soc = listing.panelFresh && listing.socPct != null && Number.isFinite(listing.socPct) ? Math.round(listing.socPct) : null;
  const via = `via ${listing.panelLabel} · slot ${listing.slot}${soc != null ? ` · ${soc}%` : ''}`;
  const reads = soc != null
    ? ` and reads its state of charge, ${soc}%`
    : listing.panelFresh ? '' : "; the panel's own reading is not fresh";
  const own = cellsShown ? OFFLINE_CELLS_NOTE : 'no pack telemetry of its own';
  return {
    dot: 'panel',
    lines: ['cloud offline', via],
    title: `Offline in the EcoFlow cloud: ${own}. The panel lists it in slot ${listing.slot}${reads}.`,
    dim: false,
  };
}

/* ── The diagnostics section's takeaway (item 7) ────────────────────────────────────────── */

export const DIAGNOSTICS_TAKEAWAY = 'End-of-life projection and model-driven diagnostics — quiet on a healthy fleet.';

/** The takeaway with no home Core reporting while packs are still listed: the cards under it are built from those
 *  packs' recorded telemetry (a Core's projection is kept through a cloud-offline flip, and a bench Core may report). */
export const DIAGNOSTICS_TAKEAWAY_RECORDED =
  "End-of-life projection and model-driven diagnostics — from the listed packs' recorded telemetry; no home Core reports its own telemetry now.";

/** How many packs the Cores' projections list, every Core counted (bench and cloud-offline ones included): the
 *  population the degradation report and the diagnostics under the header are computed over (server
 *  analytics/fleet.ts allDpus, every Core with a projection). */
export function listedPackCount(dpus: ReadonlyArray<{ projection?: { packs?: ReadonlyArray<unknown> | null } | null }>): number {
  let n = 0;
  for (const d of dpus) n += d.projection?.packs?.length ?? 0;
  return n;
}

/** The projection-and-diagnostics header's takeaway. Every block under it reads the Cores' own pack telemetry. With no
 *  home Core reporting and no pack listed, none of them was evaluated; with packs still listed (a projection kept
 *  through a cloud-offline flip, or a bench Core reporting), the cards show what those packs' records give, so the
 *  header does not call them not evaluated. */
export function diagnosticsTakeaway(reportingCores: number, listedPacks: number): string {
  if (reportingCores > 0) return DIAGNOSTICS_TAKEAWAY;
  if (listedPacks > 0) return DIAGNOSTICS_TAKEAWAY_RECORDED;
  return `End-of-life projection and model-driven diagnostics: ${notEvaluatedCaption('cores')} (each reads the Cores' own pack telemetry).`;
}
