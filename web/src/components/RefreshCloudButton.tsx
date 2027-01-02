import { useEffect, useState } from 'react';
import { apiUrl } from '../api';

/**
 * v0.9.10 — "Refresh cloud presence" button. Replaces the v0.9.6 reboot
 * button after empirical probing proved SHP2 reboot isn't exposed by
 * EcoFlow's public IoT API (see scripts/probe-shp2-reboot-direct.ts).
 *
 * What it actually does: POSTs a documented write that sends the panel
 * its `backupReserveSoc` once more. The
 * panel acknowledges the write through EcoFlow's cloud, which un-sticks
 * the "online on LAN but cloud says offline" lost-cloud state that was the
 * original motivation for a reboot button.
 *
 * v1.231.0 — which reserve that is, the server says (index.ts
 * refreshCloudReserve): the one that is meant to be set, or none, and why.
 * It is asked when the button is pressed; the dialog names its answer, and
 * the order carries it. A reserve changed in the EcoFlow app since the panel
 * last reported is set back, and the dialog says so.
 * 30-second cooldown to keep us polite to EcoFlow's API.
 *
 * Same general design as the original RebootButton: confirmation modal,
 * server-enforced cooldown reflected in the disabled state, honest
 * surfacing of EcoFlow API responses.
 */

interface CooldownState {
  remainingMs: number;
  cooldownMs: number;
}

interface RefreshResponse {
  ok: boolean;
  code?: string;
  message?: string;
  durationMs?: number;
  rateLimited?: boolean;
  cooldownRemainingMs?: number;
}

export function RefreshCloudButton({ sn, deviceLabel = 'SHP2' }: { sn: string; deviceLabel?: string }) {
  /** The reserve that the open dialog names, in percent; null, it is closed. */
  const [asked, setAsked] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [cooldown, setCooldown] = useState<CooldownState>({ remainingMs: 0, cooldownMs: 0 });
  const [lastResult, setLastResult] = useState<RefreshResponse | null>(null);

  useEffect(() => {
    let live = true;
    const fetchCooldown = async () => {
      try {
        const r = await fetch(apiUrl(`api/device/refresh-cloud-cooldown?sn=${encodeURIComponent(sn)}`));
        if (!r.ok) return;
        const j = await r.json();
        if (!live) return;
        setCooldown({
          remainingMs: Number(j.remainingMs) || 0,
          cooldownMs: Number(j.cooldownMs) || 0,
        });
      } catch { /* ignore — cooldown is optional UX */ }
    };
    // v0.15.18 — fetch ONCE per mount; the 1 s local ticker below carries the
    // countdown. The old 5 s re-poll was the single noisiest request on the
    // server (~17k requests/day across open dashboards) for a value that only
    // changes when the user presses the button — and the action response
    // already returns the fresh cooldown.
    fetchCooldown();
    return () => { live = false; };
  }, [sn]);

  // Tick the displayed cooldown locally every second so the countdown is smooth.
  useEffect(() => {
    if (cooldown.remainingMs <= 0) return;
    const t = window.setInterval(() => {
      setCooldown((c) => ({ ...c, remainingMs: Math.max(0, c.remainingMs - 1000) }));
    }, 1000);
    return () => window.clearInterval(t);
  }, [cooldown.remainingMs]);

  const cooledDown = cooldown.remainingMs <= 0;

  const onAsk = async () => {
    setBusy(true);
    setLastResult(null);
    try {
      const r = await fetch(apiUrl(`api/device/refresh-cloud-cooldown?sn=${encodeURIComponent(sn)}`));
      const sends = (await r.json()).sends as { pct: number } | { code: string; message: string };
      if ('pct' in sends) setAsked(sends.pct);
      else setLastResult({ ok: false, ...sends });
    } catch (e: any) {
      setLastResult({ ok: false, message: String(e?.message ?? e), code: 'network-error' });
    } finally {
      setBusy(false);
    }
  };

  const onConfirm = async () => {
    setBusy(true);
    setAsked(null);
    try {
      const r = await fetch(apiUrl(`api/device/refresh-cloud/${encodeURIComponent(sn)}?pct=${asked}`), {
        method: 'POST',
      });
      const j = (await r.json()) as RefreshResponse;
      setLastResult(j);
      if (typeof j.cooldownRemainingMs === 'number') {
        setCooldown((c) => ({ ...c, remainingMs: j.cooldownRemainingMs! }));
      }
    } catch (e: any) {
      setLastResult({ ok: false, message: String(e?.message ?? e), code: 'network-error' });
    } finally {
      setBusy(false);
    }
  };

  const label = cooldown.remainingMs > 0
    ? `Refresh cloud (${Math.ceil(cooldown.remainingMs / 1000)}s)`
    : 'Refresh cloud';

  return (
    <>
      <button
        type="button"
        disabled={busy || !cooledDown}
        onClick={onAsk}
        className={`badge text-[10px] ${
          busy || !cooledDown ? 'badge-muted opacity-60 cursor-not-allowed' : 'badge-ok hover:bg-ok/25'
        }`}
        title={cooledDown
          ? `Sends ${deviceLabel} its backup reserve again, through EcoFlow's cloud. Useful when the cloud says "offline" but the device is on your LAN. 30-second cooldown.`
          : `Wait ${Math.ceil(cooldown.remainingMs / 1000)} s before refreshing again.`
        }
      >
        {busy ? 'refreshing…' : label}
      </button>

      {lastResult && !lastResult.ok && (
        <div className="text-[10px] text-bad mt-1 leading-tight">
          ✕ {lastResult.message ?? 'failed'} {lastResult.code ? `(${lastResult.code})` : ''}
        </div>
      )}
      {lastResult?.ok && (
        <div className="text-[10px] text-ok mt-1 leading-tight">
          ✓ Cloud refreshed.
        </div>
      )}

      {asked != null && (
        <div
          className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4"
          onClick={() => setAsked(null)}
          role="dialog"
        >
          <div
            className="bg-panel border border-line rounded-lg p-5 max-w-md w-full"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="text-base font-semibold mb-2">Refresh {deviceLabel} cloud presence?</div>
            <p className="text-sm text-muted mb-1 leading-relaxed">
              Sends <span className="font-mono text-xs">{sn}</span> its backup reserve again: {asked}%. That
              forces a round-trip through EcoFlow's cloud. If the reserve has been changed in the EcoFlow app since
              the panel last reported, this sets it back.
            </p>
            <p className="text-xs text-muted leading-relaxed">
              Use when the dashboard or the EcoFlow app says the panel is offline but it's actually
              working on your LAN (it has lost its EcoFlow cloud connection). The earlier "Reboot SHP2" button was
              removed in v0.9.10 — reboot isn't in EcoFlow's public IoT API. Audit-logged.
            </p>
            <div className="flex justify-end gap-2 mt-4">
              <button
                type="button"
                className="badge badge-muted"
                onClick={() => setAsked(null)}
              >
                Cancel
              </button>
              <button
                type="button"
                className="badge badge-ok"
                onClick={onConfirm}
              >
                Refresh cloud
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
