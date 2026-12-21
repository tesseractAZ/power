import { lazy, memo, Suspense, useState } from 'react';
import type { DeviceSnapshot, Shp2Projection } from '../types';
// v1.217.0 — every string, dim flag, tile state and sparkline-or-note this card shows, as a pure function of the
// panel's snapshot and the server clock (server/test/shp2CardStaleCue.test.ts). The JSX below only lays it out.
import { selectedCircuit, shp2CardView, type CircuitSelection, type CircuitTileView, type GridLineView, type SlotDetailView, type SparkOrNote } from './shp2CardModel';
// v0.22.0 — LazySparkline keeps recharts off the dashboard's first-paint path.
import { LazySparkline as Sparkline } from '../charts/LazySparkline';
import { RefreshCloudButton } from '../components/RefreshCloudButton';
import { HUES, UI } from '../theme';

// v0.36.0 — the SHP2 IS the grid interconnect: grid is a BACKSTOP it taps
// automatically when the backup pool hits its reserve floor (or for rebalancing).
// v0.37.0 — the server attaches the GridBackstop (gridState.ts) + an `off_grid`
// flag onto the SHP2 DEVICE snapshot (snapshotForClient). v1.217.0 — the line's state, words and
// title come from shp2CardModel.gridLineView: "Off-grid (islanded)" only on a fresh panel reading or a
// grid entity, "Grid: not known" when nothing reports the grid either way, and no inferred standby detail
// while this panel's reading is not fresh.
function GridStatusLine({ view }: { view: GridLineView | null }) {
  if (!view) return null;
  // Theme-aware colors: grid identity hue for the live/standby states, the card's
  // bad token for an islanded home. cssVar (UI.*) keeps High Contrast (dark) correct.
  const dot = view.dot === 'grid' ? HUES.grid : view.dot === 'bad' ? UI.bad : UI.muted;
  const tone = (t: 'ink' | 'muted' | 'bad') => (t === 'ink' ? UI.ink : t === 'bad' ? UI.bad : UI.muted);
  return (
    <div
      className="mt-2 flex items-center gap-2 rounded-md px-2.5 py-1.5"
      style={{ background: UI.panel2, border: `1px solid ${UI.line}` }}
      title={view.title}
    >
      <span style={{ width: 8, height: 8, borderRadius: 9999, background: dot, flex: '0 0 auto' }} />
      <span className="text-sm leading-tight">
        {view.parts.map((part, i) => (
          <span key={i} className={part.weight === 'semibold' ? 'font-semibold' : part.weight === 'medium' ? 'font-medium' : undefined} style={{ color: tone(part.tone) }}>
            {part.text}
          </span>
        ))}
      </span>
      {view.detail ? <span className="text-[10px] ml-auto text-right" style={{ color: UI.muted }}>{view.detail}</span> : null}
    </div>
  );
}

/** v1.217.0 — a 1-hour sparkline, or the note that stands in for it while the panel's reading is not fresh (same height). */
function SparkSlot({ v, color, height }: { v: SparkOrNote; color: string; height?: number }) {
  if (v.note) {
    return <div className="text-[10px] text-muted" style={{ height: height ?? 40 }} title={v.note.title}>{v.note.text}</div>;
  }
  return <Sparkline {...v.spark} color={color} height={height} />;
}

// v0.22.0 — CircuitModal pulls in recharts (its 24 h circuit chart). It only
// renders when the user clicks a circuit tile, so a STATIC import here would
// drag the whole recharts chunk into the entry bundle for a view nobody has
// opened yet. Lazy-loading it defers that chunk until the first modal open —
// this is the last eager recharts edge on the dashboard's static graph.
const CircuitModal = lazy(() =>
  import('../components/CircuitModal').then((m) => ({ default: m.CircuitModal })),
);

/**
 * v0.70.0 — per-slot DPU detail, rendered in-box at the bottom of each SHP2
 * "Energy sources" slot. This used to be a standalone "SHP2 view · slot N" section
 * at the bottom of every SHP2-bound DpuCard; folding it into the matching slot box
 * keeps all of a slot's info in one place. The summary fields the slot box already
 * shows up top — battery %, signed watts, EMS temp, status badge — are intentionally
 * NOT repeated here; this adds the deeper SHP2-link fields plus the SHP2-attributed
 * history sparklines (which are exactly what survive a DPU WiFi/cloud drop).
 * v1.217.0 — built by shp2CardModel.slotView; while the panel's reading is not fresh its two sparklines give way to
 * the Core cards' note (cardText.slotSparkNote), the same rule and words.
 */
function Shp2ViewSection({ detail }: { detail: SlotDetailView }) {
  return (
    <div className="mt-3 pt-3 border-t border-line">
      <div className="text-[10px] uppercase tracking-widest text-muted mb-2">DPU detail</div>

      <div className="grid grid-cols-2 gap-x-4 gap-y-1 mb-3">
        {detail.energyRows.map((r) => (
          <div key={r.label} className="kv" title={r.title}><span className="kv-k">{r.label}</span><span className="kv-v">{r.value}</span></div>
        ))}
        <div className="kv"><span className="kv-k">Rated power</span><span className="kv-v">{detail.ratedPower}</span></div>
        <div className="kv"><span className="kv-k">HW link</span><span className="kv-v">{detail.hwLink}</span></div>
        <div className="kv"><span className="kv-k">SHP2 errors</span><span className="kv-v">{detail.errors}</span></div>
      </div>

      <div className="grid grid-cols-2 gap-2">
        <div>
          <div className="text-[10px] text-muted">SoC (1h) · via SHP2</div>
          <SparkSlot v={detail.soc} color={HUES.violet} />
        </div>
        <div>
          <div className="text-[10px] text-muted">Contribution (1h) · via SHP2</div>
          <SparkSlot v={detail.watts} color={HUES.violet} />
        </div>
      </div>
    </div>
  );
}

/** One circuit tile: a leg ("show legs") or a paired circuit. */
function CircuitTile({ t, paired, onSelect }: { t: CircuitTileView; paired: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={`text-left bg-panel2 border ${t.active ? 'border-ok/30' : 'border-line'} rounded-lg ${paired ? 'p-3' : 'p-2'} hover:border-accent/60 transition-colors`}
    >
      <div className="flex items-baseline justify-between">
        <span className="text-sm font-medium truncate" title={t.name}>{t.name}</span>
        <span className="text-[10px] text-muted">{t.amps}</span>
      </div>
      <div className="flex items-baseline justify-between mt-1">
        <span className={`${paired ? 'text-xl' : 'text-base'} font-semibold tabular-nums ${t.active ? 'text-ok' : 'text-muted'}`} title={t.wattsTitle}>{t.watts}</span>
        <span className="text-[10px] text-muted">{t.chLabel}</span>
      </div>
      <div className={`bar ${paired ? 'mt-1.5' : 'mt-1'}`}><div className={t.active ? 'bg-ok' : 'bg-muted'} style={{ width: `${t.pct}%` }} /></div>
      {t.lastHour ? (
        <div className="mt-2">
          <div className="text-[9px] uppercase tracking-wider text-muted/70 mb-0.5">last hour</div>
          <SparkSlot v={t.lastHour} color={t.lastHour.hue === 'soc' ? HUES.soc : HUES.grid} height={32} />
        </div>
      ) : null}
    </button>
  );
}

// v0.22.0 — memo skips parent-driven re-renders that don't change `d`.
// v0.36.0 — the SHP2 snapshot also carries the grid-backstop view (`grid`) and a
// top-level `off_grid` flag, surfaced here as the grid-interconnect status line.
// v1.217.0 — `serverNowMs` (App's 5 s tick on the server's clock) ages the stale banner when no frame arrives; the
// card re-renders on that tick. Everything shown comes from shp2CardView.
export const Shp2Card = memo(function Shp2Card({
  d,
  serverNowMs,
}: {
  d: DeviceSnapshot & { projection?: Shp2Projection };
  serverNowMs: number;
}) {
  const v = shp2CardView(d, serverNowMs);
  // v0.9.8 — track both the leg (for breaker/single-leg fields) and the pair
  // (for combined 240 V chart + kWh history) when the user clicks a paired tile. v1.217.0 — only the tile's channel is
  // kept; both are looked up in the current view on each render (selectedCircuit).
  const [selected, setSelected] = useState<CircuitSelection | null>(null);
  const opened = selectedCircuit(v.body, selected);
  const [showLegs, setShowLegs] = useState(false);
  const body = v.body;
  const pool = body?.pool;
  return (
    <div className="card col-span-full">
      <div className="flex items-start justify-between mb-3">
        <div className="min-w-0">
          <div className="text-xs text-muted">{d.productName}</div>
          <div className="text-lg font-semibold">{d.deviceName}</div>
          <div className="text-[10px] font-mono text-muted/80">{d.sn}</div>
        </div>
        <div className="flex flex-col items-end gap-1">
          <div className="flex items-center gap-1">
            {v.chip && <span className="badge badge-warn" title={v.chip.title}>{v.chip.text}</span>}
            <span className={`badge ${v.online.tone === 'ok' ? 'badge-ok' : 'badge-bad'}`}>{v.online.text}</span>
          </div>
          <RefreshCloudButton sn={d.sn} deviceLabel={d.deviceName} />
        </div>
      </div>

      {/* v1.217.0 — the panel's own reading is not fresh: why, and how old (shp2CardModel.panelFreshView); the second
          line says what is blanked and kept, on screen, for a touch display with no hover. */}
      {v.banner && (
        <div className="mb-1 rounded-md px-2.5 py-1.5 text-xs bg-warn/15 text-warn border border-warn/40" title={v.banner.title}>
          <div>{v.banner.text}</div>
          <div className="mt-0.5 text-[10px]">{v.banner.detail}</div>
        </div>
      )}

      {/* v0.36.0 — grid interconnect status: the SHP2 connects the grid and taps
          it as a backstop when the backup pool needs it. ACTIVE / STANDBY / ISLANDED. */}
      <GridStatusLine view={v.grid} />

      {!body || !pool ? (
        <div className="text-sm text-muted">No telemetry yet.</div>
      ) : (
        <div className={`grid lg:grid-cols-[1fr_2fr] gap-6 ${v.dimClass}`}>
          <div>
            <div className="text-xs uppercase tracking-widest text-muted mb-2">Backup pool</div>
            <div className="flex items-baseline gap-3">
              <span className="text-4xl font-bold tabular-nums" title={pool.pctTitle}>{pool.pct}</span>
              <span className="text-xs text-muted" title={pool.reserveTitle}>reserve {pool.reserve}</span>
            </div>
            <div className="bar mt-2"><div className={pool.barClass} style={{ width: `${pool.barPct}%` }} /></div>
            <div className="mt-3">
              <div className="text-[10px] text-muted">Backup % (1h)</div>
              <SparkSlot v={pool.pctSpark} color={HUES.battery} height={36} />
            </div>
            <div className="mt-2">
              <div className="text-[10px] text-muted">Panel load (1h)</div>
              <SparkSlot v={pool.loadSpark} color={HUES.soc} height={36} />
            </div>

            {/* v1.190.1 — both timers on the server's backupTimers verdict (the gate HA's
                backup_charge_minutes / backup_discharge_minutes use), and chargeWattPower labelled
                as what it is: the per-battery charge LIMIT, with the connected fleet's envelope.
                v1.217.0 — and "—" while the panel's own reading is not fresh, as Home Assistant reads them. */}
            <div className="mt-4 grid grid-cols-2 gap-x-4 gap-y-1">
              <div className="kv" title={pool.discharge.rowTitle}><span className="kv-k">{pool.discharge.label}</span><span className="kv-v" title={pool.discharge.valueTitle}>{pool.discharge.value}</span></div>
              <div className="kv"><span className="kv-k">{pool.charge.label}</span><span className="kv-v" title={pool.charge.valueTitle}>{pool.charge.value}</span></div>
              {/* v1.216.7 — the panel's nameplate figures, labelled so (shp2PoolText.ts). */}
              {pool.energyRows.map((r) => (
                <div key={r.label} className="kv" title={r.title}><span className="kv-k">{r.label}</span><span className="kv-v">{r.value}</span></div>
              ))}
              <div className="kv col-span-2" title={pool.chargeLimit.title}>
                <span className="kv-k">{pool.chargeLimit.label}</span>
                <span className="kv-v">
                  {pool.chargeLimit.value}
                  {pool.chargeLimit.envelope && <span className="text-muted font-normal"> {pool.chargeLimit.envelope}</span>}
                </span>
              </div>
            </div>
          </div>

          <div>
            <div className="flex items-center justify-between mb-2">
              <div className="text-xs uppercase tracking-widest text-muted">
                {showLegs ? `Channels (${body.legs.length})` : `Circuits (${body.paired.length})`}
              </div>
              <button
                type="button"
                onClick={() => setShowLegs((x) => !x)}
                className="badge badge-muted hover:bg-muted/20 transition-colors text-[10px]"
              >
                {showLegs ? 'show paired' : 'show legs'}
              </button>
            </div>
            <div className="grid grid-cols-2 md:grid-cols-3 gap-2">
              {(showLegs ? body.legs : body.paired).map((t) => (
                <CircuitTile
                  key={t.key}
                  t={t}
                  paired={!showLegs}
                  onSelect={() => t.circuit && setSelected({ ch: t.key, paired: !showLegs })}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      {v.sources && (
        <div className="mt-5">
          <div className="text-xs uppercase tracking-widest text-muted mb-2">
            Energy sources ({v.sources.length})
          </div>
          <div className={`grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 ${v.dimClass}`}>
            {v.sources.map((s) => (
              <div key={s.slot} className="bg-panel2 border border-line rounded-lg p-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="font-medium">
                    Slot {s.slot}
                    {s.sn ? <span className="text-[10px] font-mono text-muted/80 ml-2">{s.sn}</span> : null}
                  </span>
                  <span className={`badge ${s.status.tone === 'ok' ? 'badge-ok' : s.status.tone === 'warn' ? 'badge-warn' : 'badge-muted'}`}>
                    {s.status.text}
                  </span>
                </div>
                {s.staleBadge ? (
                  <div className="mt-1" title={s.staleBadge.title}>
                    <span className="badge badge-warn text-[10px]">{s.staleBadge.text}</span>
                  </div>
                ) : null}
                <div className="flex items-baseline justify-between mt-2">
                  <span className="text-2xl font-bold tabular-nums" title={s.socTitle}>{s.soc}</span>
                  <span className="text-xs text-muted">
                    <span title={s.wattsTitle}>{s.watts}</span> · <span title={s.tempTitle}>{s.temp}</span>
                  </span>
                </div>
                <div className="bar mt-2"><div className={s.socBarClass} style={{ width: `${s.socBarPct}%` }} /></div>
                {/* v0.70.0 — per-slot DPU detail, in-box at the bottom (was a standalone
                    "SHP2 view · slot N" section on each DpuCard). Null for an
                    empty/spare connector (no serial): no detail block. */}
                {s.detail ? <Shp2ViewSection detail={s.detail} /> : null}
              </div>
            ))}
          </div>
        </div>
      )}

      {opened && (
        <Suspense fallback={null}>
          <CircuitModal
            sn={d.sn}
            circuit={opened.circuit}
            pair={opened.pair}
            panelFresh={v.fresh}
            onClose={() => setSelected(null)}
          />
        </Suspense>
      )}
    </div>
  );
});
