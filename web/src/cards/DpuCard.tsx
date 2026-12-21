import { memo } from 'react';
import { dpuHeadlineSoc, dpuLinkNote, dpuPackSlots, packDetailMissing, remainSuffix, slotFlowRow, slotSparkNote } from './cardText';
import type { DeviceSnapshot, DpuProjection, MaintenanceWindowView, Shp2EnergySource } from '../types';
import { fmtMins, fmtPct, fmtTemp, fmtW, socColor } from '../format';
// v0.22.0 — LazySparkline keeps recharts off the dashboard's first-paint path.
import { LazySparkline as Sparkline } from '../charts/LazySparkline';
// v1.216.7 — which history each sparkline plots, and its sign (server/test/sparklineModel.test.ts).
import { dpuSparkSpecs } from '../charts/sparklineModel';
import { HUES } from '../theme';
import { MaintenanceControl } from '../components/MaintenanceControl';

export interface DpuViaShp2 {
  source: Shp2EnergySource;
  liveWatts: number | null; // already signed: positive = discharging (contributing power)
  shp2Sn: string;           // for pulling SHP2-attributed history (src{N}_pct, src{N}_w)
  /** v1.216.7 (final review) — the panel's own reading is fresh (batteryPanelModel.panelReadingFresh; App.tsx).
   *  Absent is not known fresh: the slot's figures are then not shown as current (cardText.slotReadingFresh).
   *  Optional: absent reads as not fresh. v1.217.0 — the panel card (Shp2Card) no longer builds this contract; its slot
   *  detail comes from shp2CardModel.slotView on the same verdict (panelReadingFresh), and its two sparklines use
   *  cardText.slotSparkNote, the rule and words this card uses. */
  panelFresh?: boolean;
}

/**
 * Unified DPU card. Every Core uses this same layout regardless of slot or WiFi state:
 *  - Header: name, SN, status pills. v1.216.7 — with no direct telemetry and a panel slot, a note: "using SHP2
 *    link", or "SHP2 reading not fresh" while the panel's reading is not fresh (dpuLinkNote)
 *  - Headline: best-available SoC (direct → SHP2 fallback), remaining time, 2 sparklines. v1.216.7 (final
 *    review) — the SHP2 fallback's SoC, slot row and sparklines only while the panel's reading is fresh
 *  - Direct telemetry grid: filled from the Core's own projection; "—" otherwise. v1.216.7 — with no
 *    projection but a panel slot, one extra row: the slot's metered power, labelled "via SHP2"
 *    (slotFlowRow)
 *  - Per-pack tiles: one per pack the Core reports (dpuPackSlots); a pack missing from the direct
 *    data is a "no data" placeholder; with no pack count at all, one line instead of tiles
 *    (packDetailMissing: "needs direct Core telemetry" with no direct data, "not yet received"
 *    when direct data has no packs)
 *  - SHP2 view section: always shown for SHP2-bound DPUs (cross-reference + history fallback)
 *  - v1.197.0 — under the header, the Core's maintenance window: the shelve control, or the amber
 *    strip while one is in force (MaintenanceControl)
 */
// v0.22.0 — memo skips re-renders when the parent (App) re-renders without a
// new snapshot (tab/theme/history toggles). On an actual WS push `d`/`viaShp2`
// are fresh references, so the card still re-renders with new data — App's
// useMemo keeps those references stable across non-snapshot renders.
export const DpuCard = memo(function DpuCard({
  d,
  viaShp2,
  maintenance,
}: {
  d: DeviceSnapshot & { projection?: DpuProjection };
  viaShp2?: DpuViaShp2;
  /** v1.197.0 — this Core's maintenance window in force, if any. */
  maintenance?: MaintenanceWindowView;
}) {
  const p = d.projection;
  const directOk = !!p;
  // Headline SoC: direct preferred, fall back to SHP2's view of the pack. v1.216.7 (final review) — the panel's
  // view only while its reading is fresh, as the Battery tab shows it (cardText.dpuHeadlineSoc).
  const headline = dpuHeadlineSoc(p?.soc, viaShp2);
  const headlineSoc = headline.soc;
  const headlineSocDigits = headline.digits;
  const remainTimeMin = p?.remainTimeMin ?? null;
  // v1.187.18 — tiles by pack number from the Core's own data; null = count unknown (no tiles).
  const packSlots = dpuPackSlots(p);
  // SHP2 source if bound; "slot" names the badge in the header
  const source = viaShp2?.source;
  const slot = source?.slot;
  // v1.216.7 — the sparklines' series: the Core's own soc / total_out, else the slot's, with the
  // slot's power sign-flipped so output plots positive (it is negative in the panel's convention).
  const sparks = dpuSparkSpecs(directOk, d.sn, viaShp2);
  // v1.216.7 (final review) — neither "via SHP2" sparkline while the panel's reading is not fresh (cardText.slotSparkNote).
  const sparkNote = slotSparkNote(directOk, viaShp2);

  return (
    <div className="card">
      <Header d={d} directOk={directOk} viaShp2={viaShp2} slot={slot} />
      <MaintenanceControl sn={d.sn} label={maintenance?.label ?? d.deviceName} window={maintenance} />

      {/* Headline: SoC + remain + sparklines (sparklines fall back to SHP2-attributed when direct is empty) */}
      <div className="mb-3">
        <div className="flex items-baseline justify-between">
          <span className="text-3xl font-bold tabular-nums" title={headline.title}>{fmtPct(headlineSoc, headlineSocDigits)}</span>
          <span className="text-xs text-muted">{remainTimeMin != null ? `${fmtMins(remainTimeMin)} ${remainSuffix(p?.batAmp)}` : '—'}</span>
        </div>
        <div className="bar mt-2">
          <div className={socColor(headlineSoc)} style={{ width: `${headlineSoc ?? 0}%` }} />
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <div>
            <div className="text-[10px] text-muted">SoC (1h){!directOk && viaShp2 ? ' · via SHP2' : ''}</div>
            {sparkNote ? (
              <div className="text-[10px] text-muted" style={{ height: 40 }} title={sparkNote.title}>{sparkNote.text}</div>
            ) : sparks.soc ? (
              <Sparkline {...sparks.soc} color={HUES.battery} />
            ) : (
              <div className="text-[10px] text-muted" style={{ height: 40 }}>no data</div>
            )}
          </div>
          <div>
            <div className="text-[10px] text-muted">Output (1h){!directOk && viaShp2 ? ' · via SHP2' : ''}</div>
            {sparkNote ? (
              <div className="text-[10px] text-muted" style={{ height: 40 }} title={sparkNote.title}>{sparkNote.text}</div>
            ) : sparks.output ? (
              <Sparkline {...sparks.output} color={HUES.soc} />
            ) : (
              <div className="text-[10px] text-muted" style={{ height: 40 }}>no data</div>
            )}
          </div>
        </div>
      </div>

      {/* Direct telemetry — same fields for every DPU; "—" without a direct projection, plus the
          panel slot's metered power then (v1.216.7) */}
      <DirectGrid p={p} slotFlow={slotFlowRow(directOk, viaShp2)} />

      {/* Per-pack tiles — one per reported pack; a "no data" placeholder for a pack the direct data lacks */}
      {packSlots == null ? (
        <div className="text-xs text-muted">{packDetailMissing(!!p)}</div>
      ) : (
        <>
          <div className="text-xs text-muted mb-1">
            {packSlots.length} battery pack{packSlots.length === 1 ? '' : 's'}
          </div>
          <div className="grid grid-cols-5 gap-2">
            {packSlots.map((num) => {
              const pk = p?.packs.find((x) => x.num === num);
              if (pk) {
                return (
                  <div key={num} className="bg-panel2 border border-line rounded-lg p-2 text-center">
                    <div className="text-[10px] text-muted">Pack {pk.num}</div>
                    <div className="text-lg font-semibold tabular-nums">{fmtPct(pk.soc)}</div>
                    <div className="bar mt-1"><div className={socColor(pk.soc)} style={{ width: `${pk.soc ?? 0}%` }} /></div>
                    <div className="text-[10px] text-muted mt-1 leading-tight">
                      {fmtTemp(pk.temp)} · {pk.cycles ?? '—'}&#8635;
                    </div>
                    <div className="text-[10px] text-muted leading-tight">
                      {(pk.outputWatts ?? 0) > (pk.inputWatts ?? 0)
                        ? `▼ ${fmtW(pk.outputWatts)}`
                        : (pk.inputWatts ?? 0) > 0
                        ? `▲ ${fmtW(pk.inputWatts)}`
                        : 'idle'}
                    </div>
                  </div>
                );
              }
              // No reading for this pack: an empty bar, not the Core's SoC (that implied a per-pack value).
              return (
                <div key={num} className="bg-panel2/40 border border-line/50 rounded-lg p-2 text-center opacity-60">
                  <div className="text-[10px] text-muted">Pack {num}</div>
                  <div className="text-lg font-semibold tabular-nums text-muted">—</div>
                  <div className="bar mt-1" />
                  <div className="text-[10px] text-muted mt-1 leading-tight">no data</div>
                </div>
              );
            })}
          </div>
        </>
      )}

    </div>
  );
});

function Header({
  d,
  directOk,
  viaShp2,
  slot,
}: {
  d: DeviceSnapshot;
  directOk: boolean;
  /** v1.216.7 (final review, round 2) — the slot itself, not a flag: the note names the panel's reading as not
   *  fresh when it is not (cardText.dpuLinkNote). */
  viaShp2: DpuViaShp2 | undefined;
  slot: number | undefined;
}) {
  const note = dpuLinkNote(directOk, viaShp2);
  return (
    <div className="flex items-start justify-between mb-3">
      <div className="min-w-0">
        <div className="text-xs text-muted">{d.productName}</div>
        <div className="text-lg font-semibold truncate">{d.deviceName}</div>
        <div className="text-[10px] font-mono text-muted/80 truncate">{d.sn}</div>
      </div>
      <div className="flex flex-col items-end gap-1">
        <div className="flex gap-1.5">
          {viaShp2 != null && slot != null && <span className="badge badge-muted">SHP2 slot {slot}</span>}
          <span className={`badge ${d.online ? 'badge-ok' : 'badge-bad'}`}>{d.online ? 'online' : 'offline'}</span>
        </div>
        {note && <span className="text-[10px] text-muted">{note}</span>}
      </div>
    </div>
  );
}

function DirectGrid({
  p,
  slotFlow,
}: {
  p: DpuProjection | undefined;
  /** v1.216.7 — the panel slot's metered power (slotFlowRow); null with direct telemetry. */
  slotFlow: { label: string; value: string; title: string } | null;
}) {
  const v = (val: string | number | null | undefined, fmt = (x: string | number) => String(x)) =>
    p == null || val == null ? '—' : fmt(val);
  return (
    <div className="grid grid-cols-2 gap-x-4 gap-y-1 mb-3 text-sm">
      {slotFlow && (
        <div className="kv col-span-2" title={slotFlow.title}>
          <span className="kv-k whitespace-nowrap">{slotFlow.label}</span>
          <span className="kv-v whitespace-nowrap">{slotFlow.value}</span>
        </div>
      )}
      <div className="kv"><span className="kv-k whitespace-nowrap">PV in</span><span className="kv-v">{fmtW(p?.pvTotalWatts)}</span></div>
      <div className="kv"><span className="kv-k whitespace-nowrap">AC out</span><span className="kv-v">{fmtW(p?.acOutWatts)}</span></div>
      <div className="kv"><span className="kv-k whitespace-nowrap">AC in</span><span className="kv-v">{fmtW(p?.acInWatts)}</span></div>
      <div className="kv"><span className="kv-k whitespace-nowrap">Direct errors</span><span className="kv-v">{p?.sysErrCode ?? '—'}</span></div>
      <div className="kv"><span className="kv-k whitespace-nowrap">PV high MPPT</span><span className="kv-v">{fmtW(p?.pvHighWatts)}</span></div>
      <div className="kv"><span className="kv-k whitespace-nowrap">PV low MPPT</span><span className="kv-v">{fmtW(p?.pvLowWatts)}</span></div>
      {/* Compound-value rows span the full width so labels/values never wrap awkwardly */}
      <div className="kv col-span-2"><span className="kv-k whitespace-nowrap">Total in / out</span><span className="kv-v whitespace-nowrap">{fmtW(p?.totalInWatts)} · {fmtW(p?.totalOutWatts)}</span></div>
      <div className="kv col-span-2">
        <span className="kv-k whitespace-nowrap">Battery V / A</span>
        <span className="kv-v whitespace-nowrap">{v(p?.batVol, (x) => `${(x as number).toFixed(1)} V`)} · {v(p?.batAmp, (x) => `${(x as number).toFixed(2)} A`)}</span>
      </div>
      <div className="kv col-span-2">
        <span className="kv-k whitespace-nowrap">AC out freq / V</span>
        <span className="kv-v whitespace-nowrap">{v(p?.acOutFreq, (x) => `${x} Hz`)} · {v(p?.acOutVol, (x) => `${Math.round(x as number)} V`)}</span>
      </div>
      <div className="kv col-span-2">
        <span className="kv-k whitespace-nowrap">MPPT temp</span>
        <span className="kv-v whitespace-nowrap">HV {fmtTemp(p?.mpptHvTemp)} · LV {fmtTemp(p?.mpptLvTemp)}</span>
      </div>
    </div>
  );
}
