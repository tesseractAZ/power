/**
 * v1.220.2 — the end of an alert whose condition is read off ONE reading that also stops being taken when the load or
 * the sun goes (an MPPT error code, a circuit overload): what the reading says now, in place of "Resolved … (condition
 * cleared)". PURE: the monitor passes the snapshot's devices. A null return = the monitor's own text.
 */
import { mpptProducing } from './mppt.js';
import { MAINS_V } from './hwSpec.js';

/** `read`: the reading in a few words, past tense, for the morning digest's line of an alert that was held and ended overnight. */
export interface EndNotice { title: string; body: string; prefix?: string; read?: string }
type Dev = { deviceName?: string; projection?: unknown };

const MPPT_ERR_ID = /^dpu-pv([hl])-err-(.+)$/;
/**
 * dpu-pvh-err-<sn> / dpu-pvl-err-<sn>. The alert is computed only while the string produces (alerts.ts, mpptProducing).
 * Read as gone only by a string that IS producing with code 0: then null, and the monitor says "Resolved". A string that
 * is not producing (sunset, shed while curtailed, unplugged) or that cannot be read says nothing about the code, and one
 * producing under another code is not repaired: "Ended".
 */
export function mpptErrEndNotice(a: { id: string; title: string }, devices: Record<string, Dev>): EndNotice | null {
  const m = MPPT_ERR_ID.exec(a.id);
  if (!m) return null;
  const hv = m[1] === 'h';
  const d = devices[m[2]];
  const p = d?.projection as { kind?: string; pvHighWatts?: number | null; pvHighAmps?: number | null; pvHighErrCode?: number | null;
    pvLowWatts?: number | null; pvLowAmps?: number | null; pvLowErrCode?: number | null } | undefined;
  const name = `${d?.deviceName ?? 'The Core'} ${hv ? 'HV' : 'LV'} solar input`;
  const again = 'The error code is checked only while the string produces; it is reported again if a code stands then.';
  if (p?.kind !== 'dpu') return { prefix: 'Ended', title: a.title, read: `${name} was not read`, body: `${name} is not read. Nothing was read as repaired. ${again}` };
  const watts = (hv ? p.pvHighWatts : p.pvLowWatts) ?? null;
  const amps = (hv ? p.pvHighAmps : p.pvLowAmps) ?? null;
  const code = (hv ? p.pvHighErrCode : p.pvLowErrCode) ?? 0;
  if (mpptProducing(watts, amps)) {
    if (code === 0) return null; // producing with no code: read as gone, the monitor's "Resolved"
    // producing with a code: it changed, and the new one has not stood its 3 minutes (alerts.ts mpptErrDebounced)
    return { prefix: 'Ended', title: a.title, read: `${name} reported error code ${code}`, body: `${name} now reports error code ${code} while producing ${watts!.toFixed(0)} W. Nothing was read as repaired. A code is reported once it has stood 3 minutes.` };
  }
  const reads = watts == null ? 'reads no power' : `reads ${watts.toFixed(0)} W`;
  return {
    prefix: 'Ended',
    title: a.title,
    read: `${name} stopped producing`,
    body: `${name} stopped producing (${reads}${code !== 0 ? `, error code ${code} still reported` : ''}). Nothing was read as repaired. ${again}`,
  };
}

const CIRCUIT_OVERLOAD_ID = /^circuit-overload-(\d+)(?:-(.+))?$/;
/**
 * circuit-overload-<ch> (the house panel, `sourceSn`) / circuit-overload-<ch>-<panel sn>. States the circuit's reading
 * now. A load read under the limit keeps "Resolved"; no load (a finished appliance and a tripped or switched-off breaker
 * read alike) and no reading are "Ended". `before`: the alert's last text, when the caller holds it.
 */
export function circuitOverloadEndNotice(
  a: { id: string; title: string; sourceSn?: string; detail?: string },
  devices: Record<string, Dev>,
): EndNotice | null {
  const m = CIRCUIT_OVERLOAD_ID.exec(a.id);
  if (!m) return null;
  const ch = Number(m[1]);
  const p = devices[a.sourceSn ?? m[2] ?? '']?.projection as { kind?: string; pairedCircuits?: Array<{ primaryCh: number; name: string;
    watts: number | null; breakerAmps: number | null; isSplitPhase: boolean }> } | undefined;
  const pc = p?.kind === 'shp2' ? p.pairedCircuits?.find((c) => c.primaryCh === ch) : undefined;
  const before = a.detail ? `\n\nBefore: ${a.detail}` : '';
  const name = pc?.name ?? `Circuit ${ch}`;
  if (pc == null || pc.watts == null) {
    return { prefix: 'Ended', title: a.title, read: `${name} was not read`, body: `${name} is not read now. Not read as under the limit.${before}` };
  }
  if (Math.round(pc.watts) <= 0) {
    return { prefix: 'Ended', title: a.title, read: `${name} read 0 W`, body: `${name} now reads 0 W: no load, or the circuit is off. Not checked: whether its breaker tripped.${before}` };
  }
  const limitW = pc.breakerAmps == null ? null : pc.breakerAmps * (pc.isSplitPhase ? MAINS_V.split : MAINS_V.line) * 0.9;
  // The monitor judged an earlier reading; this one is the store's latest. Only a load read under the limit is "Resolved".
  if (limitW == null || pc.watts >= limitW) return { prefix: 'Ended', title: a.title, read: `${name} read ${pc.watts.toFixed(0)} W`, body: `${name} now reads ${pc.watts.toFixed(0)} W.${before}` };
  return { title: a.title, body: `${name} now reads ${pc.watts.toFixed(0)} W, under 90% of its ${pc.breakerAmps} A breaker (${Math.round(limitW)} W).${before}` };
}

/**
 * v1.225.0 — dpu-err-<sn>. Read as gone only by a body that carries the code as 0: then null, and the monitor says "Resolved". A
 * Core that answers without its code (the alarm has stood its half hour on the last one, alerts.ts standingErrCode, or was
 * raised before a restart) says nothing of the fault: "Ended". One that reads a code has no alarm to end (standingErrCode).
 */
export function coreErrEndNotice(a: { id: string; title: string }, devices: Record<string, Dev>): EndNotice | null {
  if (!a.id.startsWith('dpu-err-')) return null;
  const d = devices[a.id.slice('dpu-err-'.length)];
  const p = d?.projection as { kind?: string; sysErrCode?: number | null } | undefined;
  if (p?.kind !== 'dpu' || p.sysErrCode != null) return null;
  const name = d?.deviceName ?? 'The Core';
  return { prefix: 'Ended', title: a.title, read: `${name} sent no error code`, body: `${name} now answers without its error code. This alarm ended on that, not on a reading that shows the fault cleared: whether it has cleared is not known here.` };
}

/** All of them, for the monitor's two resolve paths (dispatch and the boot orphan sweep). */
export function readingEndNotice(a: { id: string; title: string; sourceSn?: string; detail?: string }, devices: Record<string, Dev>): EndNotice | null {
  return mpptErrEndNotice(a, devices) ?? coreErrEndNotice(a, devices) ?? circuitOverloadEndNotice(a, devices);
}
