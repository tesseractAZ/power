/**
 * v1.230.0 — A NEW ALARM IS SAID ONCE IN ITS OWN WORDS, ALSO WHILE OTHERS STAND.
 *
 * WHAT HAPPENED. The broadcast speaks when the LEVEL changes, and for a new critical; and it names one alarm. A warning that came while another
 * one stood changed no level, and while a critical stood it could not: it was pushed and put on the card, and never said. With alarms that stand
 * for weeks that was every one of them, storm watches included. And a critical that came together with another, or in the quiet hours, was
 * counted and never named.
 *
 * WHAT THIS MODULE IS. The memory of the alarms that stand, by the fingerprint the broadcast knows them by (id, title, fault), and the rule by
 * which one of them is news. Pure: the alerts are the ones the broadcast counts (conditionFromAlerts.counted), so an alarm that is not for the
 * voice, or has an announcer of its own, never gets here, and `voicedAt` is when the broadcast last named one in an announcement that was heard.
 *
 * NEWS is an alarm that has stood for a moment and that the broadcast has not named; a warning, only within its first day. It is said once. It
 * is news again only after it has been gone for hours: one that comes and goes around its limit is said the first time.
 */
import type { Alert } from './alerts.js';
import { alertFingerprint } from './redReplayGate.js';

/** It must have stood this long: in this time the broadcast says it itself where it does, its retries included, and a passing one is gone. */
export const WARNING_STANDS_MS = 5 * 60_000;
/** A critical, shorter: as long as the first announcement and its first retry take. */
export const CRITICAL_STANDS_MS = 3 * 60_000;
/** A notice about the computer this runs on, longer: load that an update or a backup makes is over within minutes. */
export const HOST_NOTICE_STANDS_MS = 10 * 60_000;
/** Gone for this long, its next coming is news again. */
export const NEW_AGAIN_MS = 6 * 60 * 60_000;
/** After a start the alerts come back one by one: nothing is taken for gone in this time. */
export const BOOT_KEEP_MS = 10 * 60_000;

export interface SeenAlarm {
  /** Standing without a break since. */
  firstMs: number;
  lastMs: number;
  /** Said, or known not to be news, at this time; null while it is still to be said. */
  doneMs: number | null;
}
export type SeenAlarms = Map<string, SeenAlarm>;

const standsMs = (a: Pick<Alert, 'id' | 'severity'>): number => (a.severity === 'critical' ? CRITICAL_STANDS_MS
  : a.id.startsWith('host-') ? HOST_NOTICE_STANDS_MS : WARNING_STANDS_MS);

/**
 * Bring `seen` up to the criticals and warnings among `counted`, and return those to be said now.
 * `bootMs`: an alarm without a record that began before this process did stood before the restart, and is no news.
 */
export function stepNewAlarms(p: {
  seen: SeenAlarms;
  counted: readonly Alert[];
  nowMs: number;
  bootMs: number;
  onsetOf: (id: string) => number | undefined;
  voicedAt: (fingerprint: string) => number | undefined;
}): { news: Alert[]; changed: boolean } {
  const { seen, nowMs } = p;
  const news: Alert[] = [];
  const standing = new Set<string>();
  let changed = false;
  for (const a of p.counted) {
    if (a.severity !== 'warning' && a.severity !== 'critical') continue;
    const fp = alertFingerprint(a);
    standing.add(fp);
    let s = seen.get(fp);
    if (s == null) {
      const onset = p.onsetOf(a.id);
      s = { firstMs: nowMs, lastMs: nowMs, doneMs: onset != null && onset < p.bootMs ? nowMs : null };
      seen.set(fp, s);
      changed = true;
    }
    s.lastMs = nowMs;
    if (s.doneMs != null) continue;
    const voiced = p.voicedAt(fp);
    if (a.oldNews === true || (voiced != null && nowMs - voiced < NEW_AGAIN_MS)) {
      s.doneMs = nowMs;
      changed = true;
    } else if (nowMs - s.firstMs >= standsMs(a)) news.push(a);
  }
  for (const [fp, s] of seen) {
    if (standing.has(fp) || nowMs - p.bootMs < BOOT_KEEP_MS) continue;
    // Never said and gone: a passing one. Said and gone for hours: its next coming is news.
    if (s.doneMs == null || nowMs - s.lastMs > NEW_AGAIN_MS) {
      seen.delete(fp);
      changed = true;
    }
  }
  return { news, changed };
}

/** The memory as the file holds it. What cannot be read is left out; the onset then says whether it is news. Each counts as standing at `nowMs`
 *  (criticalAck.parseCriticals). */
export function parseSeenAlarms(text: string, nowMs: number): SeenAlarms {
  const out: SeenAlarms = new Map();
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return out; }
  const alarms = (raw as { alarms?: unknown } | null)?.alarms;
  if (alarms == null || typeof alarms !== 'object') return out;
  const time = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
  for (const [fp, v] of Object.entries(alarms as Record<string, Partial<SeenAlarm> | null>)) {
    if (v == null || !time(v.firstMs)) continue;
    out.set(fp, { firstMs: v.firstMs, lastMs: nowMs, doneMs: time(v.doneMs) ? v.doneMs : null });
  }
  return out;
}

export const serializeSeenAlarms = (seen: SeenAlarms): string => JSON.stringify({ version: 1, alarms: Object.fromEntries(seen) });
