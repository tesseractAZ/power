/**
 * v1.216.7 — the Smart Home Panel card's pool-energy wording. Pure (run by
 * server/test/shp2PoolText.test.ts).
 *
 * The panel reports its pool energy on NAMEPLATE: `backupFullCapWh` is the rated capacity of the
 * connected Cores (30,720 Wh each) and `backupRemainWh` = the pool % × that; each slot's `fullCap`
 * is that slot's rated capacity (server/src/ecoflow/project.ts Shp2Projection). The % is a share of
 * the packs' BMS full-charge capacity, so those kWh read high whenever the packs hold less than
 * nameplate (server/src/poolEnergyBasis.ts). The add-on's own pool figures — the Off-grid runway
 * card — count the packs' measured capacity instead (its caption names the basis and ratio). The
 * card showed the panel's figures as "Capacity (full)" / "Capacity (now)" with no basis, 73.11 kWh
 * beside the runway's 67.2 kWh, and a slot banner said the SHP2 "measures it directly". These are
 * the same figures, labelled as what they are; nothing is recomputed. The same holds whether the
 * Cores report directly or not: the panel's fields are nameplate in both states.
 */
import { fmtWh } from '../format';

/** The pool rows' tooltip. */
export const POOL_NAMEPLATE_TITLE =
  "The panel's own figures, on nameplate (rated) capacity: stored = the pool % × nameplate. " +
  "The % is a share of the packs' BMS full-charge capacity, so these kWh read high when the packs hold less than nameplate. " +
  "The add-on's own pool figures (Off-grid runway card) count the packs' measured capacity where one is known, at or below nameplate; that card names its basis.";

/** The per-slot rows' tooltip. */
export const SLOT_NAMEPLATE_TITLE =
  "The panel's nameplate (rated) capacity for this slot's Core, and the slot's % × that nameplate. " +
  "The % is a share of the packs' BMS full-charge capacity, so the kWh read high when the packs hold less than nameplate. " +
  "The Off-grid runway card counts the pool on the packs' measured capacity where one is known, and names its basis.";

/** The slot banner's tooltip while the slot's Core is listed offline (`dpuStale`) and the panel's reading is fresh. */
export const SLOT_STALE_BANNER_TITLE =
  "The panel still counts this slot's battery in the backup pool. " +
  "The pool capacity on this card is the panel's nameplate figure, not a measured capacity. " +
  "The slot's DPU is marked offline (last-known EcoFlow-cloud state), so its own per-DPU telemetry is stale.";

/** v1.217.0 — the slot badge while the slot's Core is listed offline (`dpuStale`) and the panel's own reading is
 *  fresh: the panel counts the battery now. */
export const SLOT_STALE_BADGE = '⚠ DPU telemetry stale · battery still counted';

/** v1.217.0 — the same badge while the PANEL's own reading is not fresh: "still counts" is a present-tense claim a
 *  reading that is not fresh cannot support, so the badge and its tooltip speak of the panel's last reading. */
export const SLOT_STALE_BADGE_LAST = "⚠ DPU telemetry stale · counted in the panel's last reading";

export const SLOT_STALE_BANNER_TITLE_LAST = SLOT_STALE_BANNER_TITLE.replace(
  "The panel still counts this slot's battery in the backup pool. ",
  "In its last reading on hand the panel counted this slot's battery in the backup pool; the panel's own reading is not fresh. ",
);

/** v1.217.0 — the slot badge's text and tooltip on the panel's own verdict (shp2CardModel.ts). */
export function slotStaleBadge(panelFresh: boolean): { text: string; title: string } {
  return panelFresh
    ? { text: SLOT_STALE_BADGE, title: SLOT_STALE_BANNER_TITLE }
    : { text: SLOT_STALE_BADGE_LAST, title: SLOT_STALE_BANNER_TITLE_LAST };
}

export interface KvRow {
  label: string;
  value: string;
  title: string;
}

/** The pool's two energy rows: rated capacity, and the energy stored now, both on nameplate. */
export function poolEnergyRows(fullCapWh: number | null | undefined, remainWh: number | null | undefined): [KvRow, KvRow] {
  return [
    { label: 'Nameplate capacity (full)', value: fmtWh(fullCapWh), title: POOL_NAMEPLATE_TITLE },
    { label: 'Stored now (nameplate)', value: fmtWh(remainWh), title: POOL_NAMEPLATE_TITLE },
  ];
}

/** A slot's two energy rows (DPU detail): the slot's % × its nameplate, and the nameplate. */
export function slotEnergyRows(fullCapWh: number | null | undefined, batteryPct: number | null | undefined): [KvRow, KvRow] {
  const remainWh = fullCapWh != null && batteryPct != null ? (fullCapWh * batteryPct) / 100 : null;
  return [
    { label: 'Remain (est, nameplate)', value: fmtWh(remainWh), title: SLOT_NAMEPLATE_TITLE },
    { label: 'Nameplate capacity', value: fmtWh(fullCapWh), title: SLOT_NAMEPLATE_TITLE },
  ];
}
