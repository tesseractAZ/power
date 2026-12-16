/**
 * v1.216.7 — what the Solar tab says while no Core reports directly.
 *
 * The tab's live tiles, its production chart and its power flow are built from the Cores' own
 * telemetry (each online Core's projection and its `pv_total` history). While every Core is
 * cloud-offline none of them is computed: the panel still meters each slot, and the day's solar
 * total (the TODAY tile) comes from it, but PRODUCING NOW summed nothing and read "0 W" even at
 * noon, PEAK TODAY said "no peak yet" beside a 27 kWh day, the chart was blank, and the HV / LV
 * tiles called three Cores' missing cloud telemetry "3 offline" channels. Each now says it was not
 * evaluated (../notEvaluated.ts). With any array Core reporting every figure reads as before.
 * PRODUCING NOW is the exception while the panel serves a live PV figure for its slots: it shows
 * that figure, marked "via panel", as the dashboard's Energy flow draws it (panelPvNow).
 * Review (v1.216.7): with some array Cores reporting and others not, PRODUCING NOW and PEAK TODAY
 * are sums over the reporting Cores only, and say so ("· 1 of 3 Cores"); with every array Core
 * reporting they read as before. PEAK TODAY counts the Cores its history read summed, which can
 * differ from the Cores reporting now until the next read (peakOfRead).
 *
 * `reporting` throughout is SolarPanel's `equippedOnline`: the array-equipped Cores online with a
 * projection (every online Core when the panel's membership is not known yet).
 * Pure, so the server suite runs it (server/test/solarDisplayTruth.test.ts).
 */

import { fmtW } from '../format';
import { NOT_EVALUATED_VALUE, notEvaluatedCaption } from '../notEvaluated';
import { energyFlowModel } from '../cards/energyFlowModel';
import type { DeviceSnapshot } from '../types';

export interface SolarTile {
  value: string;
  sub: string;
}

/** A tile built only from the Cores' own telemetry while none reports. */
function notEvaluatedTile(): SolarTile {
  return { value: NOT_EVALUATED_VALUE, sub: notEvaluatedCaption('cores') };
}

/**
 * The panel's live PV for its slots. `w` is the figure the dashboard's Energy flow draws as Solar
 * while no Core is on its own meter (energyFlowModel.ts): the sum of `pvMeasuredW` over the
 * connected slots read at the panel on the measured or unchecked basis (the figure the power sensors publish), while the panel's
 * reading is live. `cores` is how many slots it sums; `of` is how many array Cores it could cover
 * (the tab's own count, or the panel's connected slots if more).
 */
export interface PanelPv {
  w: number;
  cores: number;
  of: number;
}

/**
 * The panel's live slot PV, or null when the panel serves none (night, a panel reading that is not
 * live, a server that sends no per-slot verdict). Also null while any Core is drawn on its own
 * meter: the Energy flow's figure then mixes that meter with the panel's, and is not "via panel".
 * `equipped` is the Solar tab's count of array Cores.
 */
export function panelPvNow(devices: Record<string, DeviceSnapshot>, equipped: number): PanelPv | null {
  const m = energyFlowModel(devices);
  if (m.dpuCount > 0 || m.pvViaPanel <= 0 || m.pv == null || !Number.isFinite(m.pv)) return null;
  return { w: m.pv, cores: m.pvViaPanel, of: Math.max(equipped, m.pvViaPanel + m.pvUnreported) };
}

/** PRODUCING NOW read at the panel: one PV figure per slot, so no HV / LV split. */
function panelPvTile(p: PanelPv): SolarTile {
  const cover = p.cores < p.of ? ` · ${p.cores} of ${p.of} Cores` : '';
  return { value: fmtW(p.w), sub: `via panel${cover} · no HV / LV split` };
}

/**
 * How many array Cores a figure covers, while it sums fewer than all of them (" · 1 of 3 Cores").
 * `reporting` is the Cores the figure summed. Empty when it summed every array Core, and when it
 * summed none (that tile says so).
 */
function reportingCover(reporting: number, equipped: number): string {
  return reporting > 0 && reporting < equipped ? ` · ${reporting} of ${equipped} Cores` : '';
}

/**
 * PRODUCING NOW: the reporting Cores' PV. With no array Core reporting, the panel's live slot PV
 * when it serves one (`panel`, from panelPvNow), else not evaluated. `equipped` is the tab's count
 * of array Cores: with fewer reporting, the sum says how many it covers.
 */
export function producingNowTile(
  pv: { total: number; high: number; low: number },
  reporting: number,
  panel: PanelPv | null = null,
  equipped: number = reporting,
): SolarTile {
  if (reporting <= 0 && panel != null) return panelPvTile(panel);
  if (reporting <= 0) return notEvaluatedTile(); // a sum over no Core is not 0 W
  return { value: fmtW(pv.total), sub: `HV ${fmtW(pv.high)} · LV ${fmtW(pv.low)}${reportingCover(reporting, equipped)}` };
}

/**
 * One read of the Cores' `pv_total` history, as the tab stores it: the summed peak (`value` 0 = the
 * read found no PV yet), its time, and the serials of the Cores whose history it summed (the Cores
 * online when it ran). A failed read stores nothing, so the last good read stays with its own Cores.
 */
export interface PeakRead {
  value: number;
  ts: number;
  sns: string[];
}

/**
 * v1.216.7 (final review) — sum one read of the Cores' `pv_total` history into PEAK TODAY's read: the largest
 * per-bucket sum and its time. The history leaves out empty buckets and the recorder writes no `pv_total` for a
 * Core while it is cloud-dark, so a bucket's sum covers only the Cores with a point in it: `sns` is those Cores
 * for the peak's bucket (every Core read while the read found no PV). It had been every Core fetched, so a
 * Core dark at the peak's minute but reporting at the read was counted in the peak's coverage. PURE.
 */
export function peakReadOf(series: Readonly<Record<string, ReadonlyArray<{ ts: number; value: number }>>>): PeakRead {
  const sns = Object.keys(series);
  const allTs = new Set<number>();
  for (const sn of sns) for (const p of series[sn]) allTs.add(p.ts);
  let value = 0;
  let ts = 0;
  for (const t of allTs) {
    let sum = 0;
    for (const sn of sns) {
      const pt = series[sn].find((p) => p.ts === t);
      if (pt) sum += pt.value;
    }
    if (sum > value) { value = sum; ts = t; }
  }
  return { value, ts, sns: value > 0 ? sns.filter((sn) => series[sn].some((p) => p.ts === ts)) : sns };
}

/** PEAK TODAY's input: a read, with the number of array Cores whose history it summed. */
export interface PeakToday {
  value: number;
  ts: number;
  cores: number;
}

/**
 * The array Cores a read summed: its serials on the panel's membership as the tab knows it now
 * (`arraySns`), or every one while that membership is not known (as `equippedOnline` counts). A
 * bench spare in the read has no array, so it is not counted. null = no read yet.
 */
export function peakOfRead(read: PeakRead | null, arraySns: ReadonlySet<string>): PeakToday | null {
  if (read == null) return null;
  const cores = arraySns.size > 0 ? read.sns.filter((sn) => arraySns.has(sn)).length : read.sns.length;
  return { value: read.value, ts: read.ts, cores };
}

/**
 * PEAK TODAY: the summed peak of a read of the Cores' `pv_total` history (peakOfRead). `fmtAt`
 * formats its time. The tab fetches no history of the panel's slot PV, so with no array Core
 * reporting the peak is not evaluated, whether or not PRODUCING NOW shows a figure via the panel.
 * The coverage note counts the Cores the read summed (`peak.cores`), not the Cores reporting now: a
 * Core going dark after the read leaves the sum over all of them until the next read. `equipped` is
 * the tab's count of array Cores. No read yet, or a read that summed no array Core: no figure.
 */
export function peakTodayTile(
  peak: PeakToday | null,
  reporting: number,
  fmtAt: (ts: number) => string,
  equipped: number = reporting,
): SolarTile {
  if (reporting <= 0) return notEvaluatedTile(); // the peak is read from the Cores' own pv_total only
  if (peak == null || peak.cores <= 0) return { value: '—', sub: '' };
  const cover = reportingCover(peak.cores, equipped);
  return peak.value > 0 ? { value: fmtW(peak.value), sub: `at ${fmtAt(peak.ts)}${cover}` } : { value: '—', sub: `no peak yet${cover}` };
}

/**
 * The HV / LV CHANNELS sub-label. The count behind it is Cores without direct telemetry (cloud
 * offline), not MPPT channels that stopped: the panel still meters those Cores' slots.
 */
export function channelSub(kind: 'hv' | 'lv', equipped: number, reporting: number): string {
  const base = kind === 'hv' ? 'high-voltage MPPT' : 'low-voltage MPPT';
  const dark = equipped - reporting;
  if (dark <= 0) return base;
  return `${base} · ${dark} ${dark === 1 ? 'Core' : 'Cores'} not reporting`;
}

/** The lead of the chart and flow notes: a bench spare online has no array, so it does not count. */
function noneReportingLead(onlineCount: number): string {
  return onlineCount > 0 ? 'No Core with a solar array is reporting directly' : 'No Core is reporting directly';
}

/**
 * The line beside the "Solar production (today)" chart while no array Core reports. `onlineCount`
 * is every online Core (a bench spare included); `todaySolarNote` is the TODAY tile's own note
 * (todayText.ts: non-null when the day's solar has a part read at the panel). That total "includes"
 * the panel's readings: a Core's own figures from before it went dark, if any, count in it too.
 * null = the chart has Core series to draw.
 */
export function productionChartNote(reporting: number, onlineCount: number, todaySolarNote: string | null): string | null {
  if (reporting > 0) return null;
  const base = `${noneReportingLead(onlineCount)}; this chart is drawn from each Core's own PV readings.`;
  return todaySolarNote ? `${base} Today's solar total (TODAY, above) includes the panel's readings.` : base;
}

/**
 * The note under a power flow that draws no Core row. `onlineCount` is every online Core (a bench
 * spare included, which has no array and so is never drawn). null = at least one row is drawn.
 */
export function flowEmptyNote(drawn: number, onlineCount: number): string | null {
  if (drawn > 0) return null;
  return `${noneReportingLead(onlineCount)}; each row of this flow is drawn from a Core's own PV telemetry.`;
}

/** The takeaway over "Solar forecast & diagnostics". `reporting` counts array Cores only, and a
 *  bench spare online is a Core reporting, so the dark text names the array Cores. */
export function diagnosticsTakeaway(reporting: number): string {
  if (reporting > 0) return 'Day-ahead projection and model-driven diagnostics — quiet on a healthy fleet.';
  return 'Day-ahead projection and model-driven diagnostics. The diagnostics are built from the Cores\' own telemetry '
    + 'and no Core with a solar array is reporting directly, so a section missing below was not evaluated; it is not a clean result.';
}
