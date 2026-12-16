import { useEffect, useMemo, useRef, useState } from 'react';
import { LineChart, Line, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { apiUrl } from '../api';
import { HUES } from '../theme';
// v1.216.7 — the sign and the y-range are decided in a pure module (server/test/sparklineModel.test.ts).
import { sparklineDisplayPoints, sparklineYDomain, type SparkPoint as Point } from './sparklineModel';

export interface SparklineProps {
  sn: string;
  metric: string;
  windowMs?: number;        // default last hour
  refreshMs?: number;       // default 30 s
  color?: string;           // CSS color
  height?: number;
  minY?: number;
  maxY?: number;
  /** v1.216.7 — plot the negated series (a panel slot's `src{n}_w`, negative while it delivers). */
  negate?: boolean;
  /** v1.216.7 — a 0..100 percent series: at least PERCENT_MIN_SPAN points of height. */
  percent?: boolean;
}

export function Sparkline({ sn, metric, windowMs = 60 * 60 * 1000, refreshMs = 30_000, color = HUES.battery, height = 40, minY, maxY, negate, percent }: SparklineProps) {
  const [points, setPoints] = useState<Point[]>([]);
  const shown = useMemo(() => sparklineDisplayPoints(points, negate), [points, negate]);
  const yDomain = useMemo(
    () => sparklineYDomain(shown.map((p) => p.value), { percent, minY, maxY }),
    [shown, percent, minY, maxY],
  );
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    let timer: number | null = null;
    const load = async () => {
      const since = Date.now() - windowMs;
      try {
        const r = await fetch(apiUrl(`api/history?sn=${encodeURIComponent(sn)}&metric=${encodeURIComponent(metric)}&since=${since}`));
        if (!r.ok) return;
        const data = (await r.json()) as { points: Point[] };
        if (mountedRef.current) setPoints(data.points);
      } catch {
        /* ignore */
      }
    };
    load();
    timer = window.setInterval(load, refreshMs);
    return () => {
      mountedRef.current = false;
      if (timer) window.clearInterval(timer);
    };
  }, [sn, metric, windowMs, refreshMs]);

  if (points.length < 2) {
    return <div className="text-[10px] text-muted" style={{ height }}>collecting…</div>;
  }
  return (
    <div style={{ height, width: '100%' }}>
      {/* v0.12.0 — wrapper height is already pinned; minWidth={0}/minHeight
          additionally silence recharts' 0-size warning when a sparkline mounts
          in a narrow cell whose width hasn't laid out yet. Height unchanged. */}
      <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={height}>
        <LineChart data={shown} margin={{ top: 2, bottom: 2, left: 0, right: 0 }}>
          {/* v1.216.7 — x by TIME (a change-driven series is not evenly spaced), not by point index. */}
          <XAxis hide dataKey="ts" type="number" domain={['dataMin', 'dataMax']} />
          <YAxis hide domain={yDomain} />
          <Line type="monotone" dataKey="value" stroke={color} strokeWidth={1.5} dot={false} isAnimationActive={false} />
        </LineChart>
      </ResponsiveContainer>
    </div>
  );
}
