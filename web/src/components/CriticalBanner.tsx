import { useState } from 'react';
import type { CriticalView } from '../types';
import { apiUrl } from '../api';
import { UI } from '../theme';
import { useSiteTimeZone } from '../useSiteTimeZone';
import { fmtLocaleIn } from '../siteTime';

/** The hours of the server's reminders (criticalAck.ts REMIND_HOURS); server/test/criticalAck.test.ts holds the two together. */
const REMINDER_TEXT = 'Reminders come at 9 AM and 6 PM until someone acknowledges it.';

const stood = (ms: number): string => {
  const h = Math.floor(ms / 3_600_000);
  if (h < 1) return 'less than an hour';
  const [n, unit] = h < 24 ? [h, 'hour'] : [Math.floor(h / 24), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
};

/**
 * v1.230.0 — the critical alarms that stand, at the top of every tab: what it is, since when, and the button that says somebody has seen it
 * (POST /api/criticals/ack). Until then it is a red block; afterwards one quiet line, for as long as the alarm stands. The button ends the
 * reminders of a fault in the equipment. It does not end the alarm, and it mutes nothing.
 */
export function CriticalBanner({ criticals, nowMs }: { criticals: CriticalView[] | undefined; nowMs: number }) {
  const zone = useSiteTimeZone();
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState<{ key: string; error: string } | null>(null);
  /** Acknowledged on this page, until the next snapshot says so. Of a fault that has come again since, it says nothing. */
  const [done, setDone] = useState<ReadonlyMap<string, number>>(new Map());
  if (!criticals?.length) return null;
  const when = (ms: number): string => fmtLocaleIn(ms, zone, { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) ?? '';
  const acknowledge = async (key: string) => {
    setBusy(key);
    setFailed(null);
    try {
      const r = await fetch(apiUrl('api/criticals/ack'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, source: 'web' }),
      });
      const j = (await r.json().catch(() => null)) as { error?: string } | null;
      if (r.ok) setDone((d) => new Map(d).set(key, Date.now()));
      else setFailed({ key, error: j?.error ?? `failed (HTTP ${r.status})` });
    } catch {
      setFailed({ key, error: 'failed — network error' });
    } finally {
      setBusy(null);
    }
  };
  const ackOf = (c: CriticalView): number | null => {
    const here = done.get(c.key) ?? 0;
    return c.ackMs ?? (here > c.sinceMs ? here : null);
  };
  return (
    <div className="mb-4 flex flex-col gap-2" role="alert">
      {criticals.map((c) => ackOf(c) == null ? (
        <div key={c.key} className="card flex flex-col sm:flex-row sm:items-start gap-3" style={{ borderColor: UI.bad, borderWidth: 2 }}>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-bold uppercase tracking-widest" style={{ color: UI.bad }}>
              {c.equipment ? 'Equipment fault — not acknowledged' : 'Critical alarm — not acknowledged'}
            </div>
            <div className="text-base font-bold text-ink">{c.title} <span className="font-normal text-muted">· {c.device}</span></div>
            <div className="text-sm text-ink">{c.detail}</div>
            <div className="text-xs text-muted mt-1">For {stood(nowMs - c.sinceMs)}{when(c.sinceMs) && `, since ${when(c.sinceMs)}`}.{c.equipment ? ` ${REMINDER_TEXT}` : ''}</div>
            {failed?.key === c.key ? <div className="text-xs mt-1" style={{ color: UI.bad }}>{failed.error}</div> : null}
          </div>
          <button onClick={() => acknowledge(c.key)} disabled={busy != null}
            className="shrink-0 w-full sm:w-auto px-4 py-2 rounded-sm border text-sm font-semibold disabled:opacity-50"
            style={{ borderColor: UI.bad, background: UI.bad, color: UI.elev }}>
            {busy === c.key ? 'Saving…' : 'Acknowledge'}
          </button>
        </div>
      ) : (
        <div key={c.key} className="text-xs text-muted">
          <span className="font-semibold" style={{ color: UI.bad }}>{c.title}</span> ({c.device}) still stands{when(c.sinceMs) && `, since ${when(c.sinceMs)}`}. Acknowledged{when(ackOf(c)!) && ` ${when(ackOf(c)!)}`}.
        </div>
      ))}
    </div>
  );
}
