import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { useSnapshot } from './useSnapshot';
import { LINK_PILL_TITLE, linkState, oldestHomeTelemetryAt } from './freshness';
import { useNow } from './usePolled';
import { EnergyFlow } from './cards/EnergyFlow';
import { TodaySummary } from './cards/TodaySummary';
import { RunwayCard } from './cards/RunwayCard';
import { DpuCard } from './cards/DpuCard';
import type { DeviceSnapshot, DpuProjection, GenericProjection, Shp2Projection } from './types';
import { Shp2Card } from './cards/Shp2Card';
import { SmallDeviceCard } from './cards/SmallDeviceCard';
import { alertBadge } from './alertPriority';
import { sortDevices } from './sort';
import { fmtRel } from './format';
import { SERIES_PALETTE } from './theme';
import { ThemeToggle } from './components/ThemeToggle';
import { SectionHeader } from './components/sections';
import { installGlossaryTooltips } from './glossary';
import { GridVetoClear } from './components/GridVetoClear';
import { HousePanelPin } from './components/HousePanelPin';
import { CriticalBanner } from './components/CriticalBanner';
import { findHousePanel, allPanels } from './shp2Membership';
// v1.216.7 (final review) — each Core card's slot fallback, with its panel's own freshness verdict.
import { coreSlotFallbacks } from './cards/cardText';

// v0.8.1 — route-level code splitting. Each non-default page becomes its own
// chunk; recharts (~540 kB) is vendor-chunked separately via the Vite config.
// The Dashboard remains the eagerly-loaded landing page so the first paint is
// fast. TrendChart stays lazy purely to keep recharts OUT of the entry chunk —
// v0.23.0 note: history defaults ON now, so the dashboard requests the (lazy)
// TrendChart/recharts chunk a beat after first paint rather than on toggle;
// the entry chunk stays lean either way.
const ThermalPanel = lazy(() => import('./pages/ThermalPanel').then((m) => ({ default: m.ThermalPanel })));
const SolarPanel = lazy(() => import('./pages/SolarPanel').then((m) => ({ default: m.SolarPanel })));
const StrategyPanel = lazy(() => import('./pages/StrategyPanel').then((m) => ({ default: m.StrategyPanel })));
const AlertsPanel = lazy(() => import('./pages/AlertsPanel').then((m) => ({ default: m.AlertsPanel })));
// v0.85.0 — the Alert Console (broadcast master + per-priority annunciation +
// per-level tones + library) is no longer a top-level tab; it's hosted inside
// the Alerts page under its "Settings" sub-view. The predictive analytics tab
// was likewise dissolved and its sections relocated to their home pages
// (Solar / Battery / Strategy / Dashboard).
const TrendChart = lazy(() => import('./charts/TrendChart').then((m) => ({ default: m.TrendChart })));
// v0.85.0 — the dashboard's compact predictive strip (trust scorecard +
// self-consumption + active incidents) reuses AdvancedInsightsCard's filtered
// sections; lazy so its analytics fetches stay off the entry chunk.
const AdvancedInsightsCard = lazy(() =>
  import('./cards/AdvancedInsightsCard').then((m) => ({ default: m.AdvancedInsightsCard })),
);
// v0.22.0 — ForecastCard is the last eager recharts consumer on the dashboard.
// Lazy-loading it (alongside LazySparkline in the DPU/SHP2 cards) is what
// finally keeps the ~540 kB recharts chunk OUT of the entry bundle: the
// dashboard shell + non-chart data paint first, charts stream in a beat later.
const ForecastCard = lazy(() => import('./cards/ForecastCard').then((m) => ({ default: m.ForecastCard })));

const PageFallback = () => (
  <div className="card flex items-center gap-2 text-sm text-muted">
    <span className="h-2 w-2 rounded-full bg-accent inline-block animate-pulse" />
    Loading view…
  </div>
);

/**
 * v0.15.6 — the Default / High Contrast dashboard is the only UI now; the
 * alternate Starfleet and Opus themes were removed. App is a thin wrapper
 * around NormalApp, which owns all the dashboard's hooks and state. (The CSS
 * palette still swaps between Default and High Contrast via the data-theme
 * attribute.)
 */
export default function App() {
  return <NormalApp />;
}

function NormalApp() {
  const { snapshot, conn, clockOffsetMs } = useSnapshot();
  // v1.176.0 — the header's age and the LIVE pill read the per-device telemetry clocks
  // (freshness.ts), and a ticking clock keeps them moving when nothing new arrives.
  const now = useNow(5_000);
  // Every reading time is server-stamped, so "now" is taken on the server's clock too.
  const serverNow = now - clockOffsetMs;
  const oldestReading = snapshot ? oldestHomeTelemetryAt(snapshot.devices) : null;
  const link = linkState(conn, snapshot?.devices ?? null, serverNow);
  const [tab, setTab] = useState<
    'dashboard' | 'solar' | 'thermal' | 'strategy' | 'alerts'
  >('dashboard');

  // Attach glossary hover tooltips to every matching label across the app.
  useEffect(() => installGlossaryTooltips(), []);

  // v0.22.0 — memoize every derived view keyed on `snapshot`. The WS pushes a
  // fresh snapshot ~1×/sec; on those, these recompute (data changed). But on a
  // re-render that DOESN'T change `snapshot` (tab/theme/history toggles), each
  // memo returns the SAME array/Map/object reference, so the memo'd cards below
  // see unchanged props and skip re-rendering entirely.
  const devices = useMemo(() => (snapshot ? Object.values(snapshot.devices) : []), [snapshot]);
  const sorted = useMemo(() => sortDevices(devices), [devices]);

  const alerts = snapshot?.alerts ?? [];
  const thresholdAlerts = useMemo(() => alerts.filter((a) => a.source !== 'learned'), [alerts]);
  // v0.85.0 — learned (model-driven) signals feed the Alerts page's "Learned"
  // sub-view, which renders each detection's statistical `facts` breakdown.
  const learnedAlerts = useMemo(() => alerts.filter((a) => a.source === 'learned'), [alerts]);
  // v0.54.0 — derive the Alerts badge + pill colour from the ISA priority of the
  // threshold alerts, so a real measured-threshold Medium (P3, e.g. a reserve
  // band) is reflected the same way the Alerts page counts it as "actionable".
  // v1.182.0 — alertBadge: a learned CRITICAL counts and colours the badge too.
  const badge = useMemo(() => alertBadge(alerts), [alerts]);
  const alertBadgeCount = badge.count;

  // v1.185.0 — the HOUSE panel (the server's pin), then every other panel with a card of its own.
  const shp2 = useMemo(() => (snapshot ? findHousePanel(snapshot.devices) : undefined), [snapshot]);
  const otherPanels = useMemo(() => (snapshot ? allPanels(snapshot.devices).filter((p) => p !== shp2) : []), [snapshot, shp2]);
  const dpus = useMemo(
    () => sorted.filter((d) => d.productName.toLowerCase().includes('delta pro ultra')),
    [sorted],
  );
  // v0.25.0 — stabilize the two TrendChart `series` props. They were fresh array
  // literals every render, which DEFEATED TrendChart's merge memo (keyed on series
  // identity) and forced a full 24h-chart rebuild + recharts reconcile on every
  // ~1 Hz snapshot tick. Memoize on the underlying identity so the series rebuild
  // only when they actually change (a DPU on/offline/rename, or the SHP2 SN).
  const shp2TrendSeries = useMemo(
    () =>
      shp2
        ? [
            // v0.24.2 — Panel W (left, watts) + Backup % (right axis, 0–100) so the
            // % isn't flattened against the kW load.
            { sn: shp2.sn, metric: 'panel_load', label: 'Panel W', color: SERIES_PALETTE[2], unit: 'W' },
            { sn: shp2.sn, metric: 'backup_pct', label: 'Backup %', color: SERIES_PALETTE[0], axis: 'right' as const, unit: '%' },
          ]
        : [],
    [shp2?.sn],
  );
  const onlineDpus = dpus.filter((d) => d.online);
  // Key the DPU series on the online-DPU identity + name + order (palette index is
  // positional) so it rebuilds only when a DPU goes on/offline or is renamed.
  const onlineDpuSig = onlineDpus.map((d) => `${d.sn}|${d.deviceName}`).join(',');
  const dpuTrendSeries = useMemo(
    () =>
      onlineDpus.flatMap((d, i) => {
        const color = SERIES_PALETTE[i % SERIES_PALETTE.length];
        return [
          { sn: d.sn, metric: 'total_out', label: `${d.deviceName} out`, color },
          { sn: d.sn, metric: 'pv_total', label: `${d.deviceName} PV`, color, dashed: true },
        ];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [onlineDpuSig],
  );
  // O(1) membership for the "others" partition below (was dpus.includes(d), O(n)).
  const dpuSet = useMemo(() => new Set(dpus), [dpus]);
  // "Other devices" — everything that isn't the SHP2 or a DPU. Offline ones sort
  // to the end (stable sort preserves the compareDevices order within each group).
  const others = useMemo(
    () =>
      sorted
        .filter((d) => d !== shp2 && !otherPanels.includes(d as never) && !dpuSet.has(d))
        .sort((a, b) => Number(b.online) - Number(a.online)),
    [sorted, shp2, otherPanels, dpuSet],
  );

  // Build a DPU-SN → SHP2-derived data map so we can fall back when a DPU's own
  // cloud connection is offline. The SHP2 reports its bound DPUs' overall state
  // (battery %, contributed watts, AC-open, temp, errors) via its wired link.
  // Memoized on `snapshot` so each DpuViaShp2 value keeps a stable reference across
  // non-snapshot re-renders — that is what lets the memo'd DpuCard actually skip.
  // v1.185.0 — every panel's slots, so a Core on the second panel keeps its fallback too. v1.216.7 (final review,
  // round 2) — a Core two panels list is taken at the listing the Battery tab reads, a panel whose reading is fresh
  // first; the last panel in the loop used to win (cardText.coreSlotFallbacks).
  const dpuViaShp2 = useMemo(() => coreSlotFallbacks(snapshot?.devices ?? {}), [snapshot]);

  return (
    <div className="min-h-full p-4 md:p-6 max-w-[1800px] mx-auto">
      <header className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between mb-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">Power</h1>
          <div className="text-xs text-muted">
            {snapshot ? `${devices.length} devices · ${devices.filter((d) => d.online).length} online` : 'Loading…'}
            {' · '}
            <span title="Age of the oldest reading from the panel and its online Cores. Neither a failed poll nor a replayed cloud copy of the panel refreshes it.">
              updated {fmtRel(oldestReading, serverNow)}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          {/* v0.15.9 — the tab pill WRAPS (was overflow-x-auto, which silently
              scroll-hid tabs on narrow widths / the HA ingress sidebar).
              Wrapping keeps every tab reachable. v0.85.0 reduced 7 tabs → 5. */}
          <div className="flex flex-wrap bg-panel border border-line rounded-lg max-w-full">
            <button
              onClick={() => setTab('dashboard')}
              className={`px-3 py-1 transition-colors shrink-0 whitespace-nowrap ${tab === 'dashboard' ? 'bg-accent/20 text-accent' : 'text-muted hover:text-ink'}`}
            >
              Dashboard
            </button>
            <button
              onClick={() => setTab('solar')}
              className={`px-3 py-1 transition-colors shrink-0 whitespace-nowrap ${tab === 'solar' ? 'bg-accent/20 text-accent' : 'text-muted hover:text-ink'}`}
            >
              Solar
            </button>
            <button
              onClick={() => setTab('thermal')}
              className={`px-3 py-1 transition-colors shrink-0 whitespace-nowrap ${tab === 'thermal' ? 'bg-accent/20 text-accent' : 'text-muted hover:text-ink'}`}
            >
              Battery
            </button>
            <button
              onClick={() => setTab('strategy')}
              className={`px-3 py-1 transition-colors shrink-0 whitespace-nowrap ${tab === 'strategy' ? 'bg-accent/20 text-accent' : 'text-muted hover:text-ink'}`}
            >
              Strategy
            </button>
            <button
              onClick={() => setTab('alerts')}
              className={`px-3 py-1 transition-colors shrink-0 whitespace-nowrap flex items-center gap-1.5 ${tab === 'alerts' ? 'bg-accent/20 text-accent' : 'text-muted hover:text-ink'}`}
            >
              Alerts
              {alertBadgeCount > 0 && (
                <span
                  className={`text-[10px] font-semibold rounded-full px-1.5 py-px ${
                    badge.tone === 'critical'
                      ? 'bg-bad/25 text-bad'
                      : badge.tone === 'high'
                        ? 'bg-high/25 text-high'
                        : 'bg-warn/25 text-warn'
                  }`}
                >
                  {alertBadgeCount}
                </span>
              )}
            </button>
          </div>
          {/* v1.176.0 — LIVE needs an open link AND fresh readings: the socket stays open
              while the server has nothing new to send, so readyState alone kept this green
              through the 2026-09-22 03:17-03:28 cloud outage. v1.216.7 — the tooltip states the set
              the check covers (freshness.ts LINK_PILL_TITLE): offline Cores are not in it. */}
          <span
            className={`badge ${link === 'live' ? 'badge-ok' : link === 'offline' ? 'badge-bad' : 'badge-warn'}`}
            title={LINK_PILL_TITLE}
          >
            {link}
          </span>
          {/* v0.9.11 — theme picker (Default / High Contrast). */}
          <ThemeToggle />
        </div>
      </header>

      {/* v1.230.0 — the critical alarms that stand, on every tab, with the button that acknowledges them. */}
      {snapshot && <CriticalBanner criticals={snapshot.criticals} nowMs={snapshot.generatedAt} />}

      {!snapshot ? (
        <div className="card">Waiting for first snapshot…</div>
      ) : tab !== 'dashboard' ? (
        <Suspense fallback={<PageFallback />}>
          {tab === 'thermal' && <ThermalPanel devices={snapshot.devices} />}
          {tab === 'solar' && <SolarPanel devices={snapshot.devices} />}
          {tab === 'strategy' && <StrategyPanel devices={snapshot.devices} />}
          {tab === 'alerts' && <AlertsPanel alerts={thresholdAlerts} learnedAlerts={learnedAlerts} />}
        </Suspense>
      ) : (
        <>
        {/* v1.184.0 — the stuck-"no grid" clear, from the TOP-LEVEL grid (works with no panel card). */}
        {snapshot && <GridVetoClear grid={snapshot.grid} />}
        {snapshot && <HousePanelPin state={snapshot.housePanel} />}
        {snapshot && <RunwayCard />}
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start mt-4">
          {snapshot && <EnergyFlow devices={snapshot.devices} grid={snapshot.grid} />}
          <TodaySummary />

          {/* OVERVIEW REORDER — the SHP2 card and the active/online DPU cards sit
              directly under the Today summary section. */}
          {/* v1.217.0 — each panel card ages its stale banner on the server's clock (serverNow, the 5 s tick). */}
          {shp2 && <Shp2Card d={shp2 as DeviceSnapshot & { projection?: Shp2Projection }} serverNowMs={serverNow} />}
          {otherPanels.map((p) => <Shp2Card key={p.sn} d={p as DeviceSnapshot & { projection?: Shp2Projection }} serverNowMs={serverNow} />)}
          {dpus.map((d) => (
            <DpuCard key={d.sn} d={d as DeviceSnapshot & { projection?: DpuProjection }} viaShp2={dpuViaShp2.get(d.sn)}
              maintenance={snapshot?.maintenance?.find((w) => w.sn === d.sn)} />
          ))}

          {/* v0.22.0 — ForecastCard is lazy (recharts off the entry chunk). The
              fallback is col-span-full like the card itself, so the lazy chunk
              resolving causes no layout shift. */}
          <Suspense fallback={<div className="card col-span-full text-sm text-muted">Loading forecast…</div>}>
            <ForecastCard />
          </Suspense>

          {shp2 && (
            <Suspense fallback={<PageFallback />}>
              <TrendChart
                title="Backup pool & panel load (24h)"
                windowMs={24 * 60 * 60 * 1000}
                bucketSec={60}
                unit="W"
                series={shp2TrendSeries}
              />
            </Suspense>
          )}

          {onlineDpus.length > 0 && (
            <Suspense fallback={<PageFallback />}>
              <TrendChart
                title="DPU output & PV (24h)"
                windowMs={24 * 60 * 60 * 1000}
                bucketSec={60}
                unit="W"
                series={dpuTrendSeries}
              />
            </Suspense>
          )}
        </div>

        {others.length > 0 && (
          <div className="mt-6">
            <div className="text-xs uppercase tracking-widest text-muted mb-2">
              Other devices ({others.filter((d) => d.online).length} online · {others.filter((d) => !d.online).length} offline)
            </div>
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-4 items-start">
              {others.map((d) => (
                <SmallDeviceCard key={d.sn} d={d as DeviceSnapshot & { projection?: GenericProjection }} />
              ))}
            </div>
          </div>
        )}

        {/* v0.85.0 — compact predictive strip: are the projections trustworthy
            (model-fit R²), where did the kWh go (7-day self-consumption), and
            what's clustered (active incidents). The deep predictive detail lives
            on each home page; this is the overview digest. Each block is
            empty-by-design on a healthy fleet and simply doesn't render then.
            v1.187.7 — `*:not-first:mt-4`, not `space-y-4`: Tailwind 4's space-y
            puts the gap on the EARLIER sibling at zero specificity, so
            SectionHeader's own `mb-3` would win and the gap would shrink to 12px. */}
        <div className="mt-6 *:not-first:mt-4">
          <SectionHeader
            accent="neutral"
            title="Overview digest"
            takeaway="Are the projections trustworthy, where the kWh went, and any clustered incidents."
          />
          <Suspense fallback={<div className="card text-sm text-muted">Loading model-fit & self-consumption…</div>}>
            <AdvancedInsightsCard sections={['model-fit', 'self-consumption', 'incidents']} />
          </Suspense>
        </div>
        </>
      )}
    </div>
  );
}
