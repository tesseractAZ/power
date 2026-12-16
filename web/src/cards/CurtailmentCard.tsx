import { memo } from 'react';
import type { CurtailmentReport } from '../types';
import { usePolled, useNow } from '../usePolled';
import { pollStale } from '../freshness';
import { StaleNote } from '../components/StaleNote';
import { curtailmentView, type CurtailmentWire, type CurtailmentView } from './curtailmentText';

const CURTAILMENT_POLL_MS = 60_000;
import { HUES, UI } from '../theme';

/**
 * Solar curtailment surface (v0.9.77) — "energy you're throwing away
 * right now because batteries are full and home load is too small to
 * absorb the PV."
 *
 * Inactive state: muted card with a one-liner explaining why we're NOT
 * curtailing (the inactiveReason text), plus today's and 7-day rollups.
 * Active state: foregrounded with the current surplus watts, the
 * opportunistic loads that fit the surplus, and a 7-day-of-day
 * histogram so you can see when this typically happens.
 *
 * Re-polls every 60s — matches the server's curtailment cache TTL so
 * we're not duplicating work.
 *
 * v1.216.7 — a report computed without a Core reading (the server's empty stub while no Core
 * reports, or the Solar tab's own count of reporting Cores at 0) reads "not evaluated" under a
 * neutral badge instead of a green "not curtailing" over zeros (curtailmentText.ts). The kWh
 * totals and the histogram are shown or withheld together, on the server's stub and basis only.
 */
// v0.22.0 — memo makes it immune to App's ~1 Hz snapshot re-renders; it re-polls on its own 60 s
// timer (matches server cache TTL). v1.216.7 — its one prop is a number, so memo still holds.
export const CurtailmentCard = memo(function CurtailmentCard({ coresReporting }: { coresReporting?: number | null } = {}) {
  // v1.176.0 — usePolled, like Runway: the error flag used to be read only before the FIRST
  // success, so a worker that kept failing left "curtailing now" and "rejected right now"
  // on screen indefinitely, looking current.
  const { data: r, lastOkAt, failing: err } = usePolled<CurtailmentReport>('api/curtailment', CURTAILMENT_POLL_MS);
  const now = useNow(15_000);
  const stale = r != null && pollStale(lastOkAt, now, CURTAILMENT_POLL_MS);

  if (!r) {
    return (
      <div className="card text-sm text-muted">
        {err ? 'Curtailment unavailable — see add-on log.' : 'Computing solar curtailment…'}
      </div>
    );
  }

  const view = curtailmentView(r as CurtailmentWire, coresReporting);

  return (
    <div className="card">
      <div className="card-title flex items-center justify-between">
        <span title="When SoC ≈ 100% and home load is below PV, the DPUs throttle their MPPTs to match load. Anything more would have been rejected at the panels — that's curtailment.">
          Solar curtailment
        </span>
        {stale ? (
          <StaleNote lastOkAt={lastOkAt} nowMs={now} />
        ) : (
          <span className={`badge ${view.badge.cls} normal-case tracking-normal text-xs`}>
            {view.badge.label}
          </span>
        )}
      </div>

      {view.active ? (
        <ActiveBody r={r} />
      ) : (
        <InactiveBody r={r} view={view} />
      )}

      <div className="mt-3 grid grid-cols-3 gap-2 text-xs">
        <Stat label="Today lost" {...view.todayLost} />
        <Stat label="Past 7d lost" {...view.past7dLost} />
        <Stat label="Hours seen" {...view.hoursSeen} />
      </div>

      {/* v1.216.7 — drawn only beside evaluated totals: it is drawn from the same hours. */}
      {view.histogram && (
        <Histogram histogram={r.hourlyHistogram} />
      )}
    </div>
  );
});

function ActiveBody({ r }: { r: CurtailmentReport }) {
  const ceiling = r.current.chargeCeilingPct;
  return (
    <div className="mt-2">
      <div className="text-3xl font-bold text-amber-700 font-mono">
        ~{r.currentSurplusW} W
      </div>
      <div className="text-xs text-muted mt-1">
        rejected at the panels right now
      </div>
      <div className="mt-2 text-xs text-muted leading-relaxed">
        Batteries{' '}
        {ceiling != null ? (
          <>at their <span className="font-mono">{ceiling}%</span> charge limit (</>
        ) : (
          'at '
        )}
        <span className="font-mono">{r.current.socAvg}%</span>
        {ceiling != null ? ') SoC' : ' SoC'},{' '}
        arrays producing <span className="font-mono">{r.current.pvActualW} W</span>{' '}
        of <span className="font-mono">{r.current.pvExpectedW ?? '—'} W</span> expected
        at <span className="font-mono">{r.current.ghiWm2 ?? '—'} W/m²</span> GHI.{' '}
        Home load <span className="font-mono">{r.current.loadW} W</span>.
      </div>
      {ceiling != null && ceiling < 100 && (
        <div className="mt-1 text-xs text-muted italic">
          Raising the charge limit or enabling Storm Guard would absorb more before curtailing.
        </div>
      )}
    </div>
  );
}

function InactiveBody({ r, view }: { r: CurtailmentReport; view: CurtailmentView }) {
  const ceiling = r.current.chargeCeilingPct;
  return (
    <div className="mt-2 text-xs text-muted leading-relaxed">
      <div>{view.reason}</div>
      {view.liveNotEvaluated != null ? (
        <div className="mt-1">{view.liveNotEvaluated}</div>
      ) : (
        <div className="mt-1">
          SoC <span className="font-mono">{r.current.socAvg}%</span>
          {ceiling != null && (
            <> / <span className="font-mono">{ceiling}%</span> limit</>
          )},
          PV <span className="font-mono">{r.current.pvActualW} W</span>
          {r.current.pvExpectedW != null && (
            <> of <span className="font-mono">{r.current.pvExpectedW} W</span> expected</>
          )}
          , load <span className="font-mono">{r.current.loadW} W</span>.
        </div>
      )}
    </div>
  );
}

function Stat({ label, value, subtitle }: { label: string; value: string; subtitle?: string }) {
  return (
    <div className="border rounded-sm px-2 py-1" style={{ backgroundColor: UI.elev }}>
      <div className="text-[10px] uppercase tracking-wider text-muted">{label}</div>
      <div className="text-sm font-mono">{value}</div>
      {subtitle && <div className="text-[10px] text-muted">{subtitle}</div>}
    </div>
  );
}

function Histogram({ histogram }: { histogram: CurtailmentReport['hourlyHistogram'] }) {
  const peak = Math.max(1, ...histogram.map((b) => b.avgSurplusW));
  return (
    <div className="mt-3">
      <div className="text-xs uppercase tracking-wider text-muted mb-1">
        When this happens (past 7d)
      </div>
      <div className="flex gap-[2px] items-end h-12">
        {histogram.map((b) => {
          const h = b.samples > 0 ? Math.max(4, Math.round((b.avgSurplusW / peak) * 48)) : 0;
          const isMidday = b.hour >= 10 && b.hour <= 14;
          return (
            <div
              key={b.hour}
              className="flex-1 rounded-t-sm"
              style={{
                height: `${h}px`,
                backgroundColor: b.samples === 0 ? UI.panel2 : isMidday ? HUES.solar : '#f59e0b',
                opacity: b.samples === 0 ? 0.3 : 1,
              }}
              title={`${String(b.hour).padStart(2, '0')}:00 — ${b.samples} samples, avg ${b.avgSurplusW} W`}
            />
          );
        })}
      </div>
      <div className="flex justify-between text-[9px] text-muted mt-1">
        <span>00</span>
        <span>06</span>
        <span>12</span>
        <span>18</span>
        <span>24</span>
      </div>
    </div>
  );
}
