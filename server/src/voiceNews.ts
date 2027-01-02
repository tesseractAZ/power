/**
 * voiceNews.ts — v1.229.2. WHAT IS NEWS TO THE HOUSE: three rules of the condition announcements (broadcast.ts), each for an alert
 * that has not changed and read as if it had.
 *
 * The case: the panel is listed offline for some seconds. Its alerts leave the set while it is, and the alert monitor looks in just those
 * seconds: a critical that has stood for days is gone, "Device offline" stands for the panel, and the speakers announce a new warning. The
 * words name another one, a Core that has been silent for months. Then the critical is back, and is announced as new.
 *
 *   1. A critical whose device is not being read is not over (withCriticalsOutOfSight). The pushes have that rule
 *      (alertMonitor.leftOutOfSight); this is the same one, for the voice, and for a few minutes only.
 *   2. "Device offline" is spoken once it has stood for a minute (offlineUnconfirmed), as it is pushed.
 *   3. A warning that has stood for more than a day is not read out as news (isOldNews): it yields the words to every younger one, and
 *      where nothing else is left when a critical ends, what is said is that the critical alarm has cleared.
 *
 * The cards, the pushes and the history do not come through here. No clock and no timer; what it reads of alertOnset.ts and repairIssues.ts
 * is their memory of when something began.
 */
import type { Alert } from './alerts.js';
import { DEBOUNCE_MS, EVAL_INTERVAL_MS, alertSourceSn, leftOutOfSight } from './alertMonitor.js';
import { getAlertOnset } from './alertOnset.js';
import { alertFingerprint } from './redReplayGate.js';
import { cloudOfflineFirstSeenAt } from './repairIssues.js';
import { pickPrimaryAlert } from './ttsService.js';

/* ───────────────────────────── 1. out of sight is not over ───────────────────────────── */

/**
 * How long a critical stands for the voice after it was last read, while its device is not being read. By then the add-on's own
 * critical on a panel it cannot read has sounded. After it the voice takes the alarm as gone, as it did at once before, and one that
 * is back then is announced again. Kept short: while it stands, a warning beside it ("Device offline" of that same Core) is pushed
 * and not spoken.
 */
export const CRITICAL_OUT_OF_SIGHT_MS = 5 * 60_000;

/**
 * The alert monitor looks every 20 s (EVAL_INTERVAL_MS), so for a while after a device is back the set may still be the one of a look at
 * which it was away: the critical is missing from it, and "Device offline" stands in it. A critical that was out of sight is over once it
 * has been missing through this much of its device being read again: one look has fallen in it.
 */
export const LOOKED_AGAIN_MS = EVAL_INTERVAL_MS * 1.5;

export interface SeenCritical {
  /** As it was last published. */
  alert: Alert;
  /** When it was last published on a reading. */
  atMs: number;
  /** Out of sight now: 'stands' for the voice, or 'unread', past its time and never read as over. */
  lost: 'stands' | 'unread' | null;
  /** Missing from the set and its device read again: since when. */
  backMs: number | null;
}

/**
 * What is published, and with it every critical that left the set only because its device is not being read. Such a one yields the
 * words to every other of its level (codeUnread), so that "Alarm system is blind" is named beside it. `seen` is the memory, written
 * here; `onLost` hears once of each that goes out of sight.
 */
export function withCriticalsOutOfSight(p: {
  alerts: readonly Alert[];
  seen: Map<string, SeenCritical>;
  devices: Record<string, Parameters<typeof leftOutOfSight>[0]['devices'][string] & { onlineChangedAtMs?: number | null }>;
  nowMs: number;
  onLost?: (alert: Alert) => void;
}): Alert[] {
  const sns = Object.keys(p.devices);
  const published = new Set<string>();
  for (const a of p.alerts) {
    published.add(a.id);
    const sourceSn = a.sourceSn ?? alertSourceSn(a.id, sns) ?? undefined;
    if ((a.voiceSeverity ?? a.severity) !== 'critical' || sourceSn == null || p.devices[sourceSn] == null) p.seen.delete(a.id);
    // One that stands on a code its device no longer sends is published without a reading: its time runs from the last one.
    else if (a.codeUnread !== true) p.seen.set(a.id, { alert: { ...a, sourceSn }, atMs: p.nowMs, lost: null, backMs: null });
  }
  const standing: Alert[] = [];
  for (const [id, was] of [...p.seen]) {
    if (published.has(id)) continue;
    if (leftOutOfSight({ id, sourceSn: was.alert.sourceSn, deviceSns: sns, devices: p.devices, nowMs: p.nowMs })) was.backMs = null;
    else {
      const flipped = p.devices[was.alert.sourceSn ?? '']?.onlineChangedAtMs ?? null;
      const justBack = flipped != null && p.nowMs - flipped < LOOKED_AGAIN_MS;
      if (was.lost == null && !justBack) { p.seen.delete(id); continue; } // it was read all along, and it is over
      was.backMs ??= p.nowMs;
      if (p.nowMs - was.backMs >= LOOKED_AGAIN_MS) { p.seen.delete(id); continue; }
    }
    const stands = p.nowMs - was.atMs < CRITICAL_OUT_OF_SIGHT_MS;
    if (stands && was.lost == null) p.onLost?.(was.alert);
    was.lost = stands ? 'stands' : 'unread';
    if (stands) standing.push({ ...was.alert, codeUnread: true });
  }
  return standing.length === 0 ? [...p.alerts] : [...p.alerts, ...standing];
}

/** The criticals the voice has taken as gone without their having been read as over: nothing is said to have cleared beside one. */
export const criticalsLeftUnread = (seen: ReadonlyMap<string, SeenCritical>): string[] =>
  [...seen].filter(([, s]) => s.lost === 'unread').map(([id]) => id);

/** v1.231.0 — the criticals an all-clear would speak for (`spokenFor`) that nobody has read as over, by id, each with its device: as they go on record
 *  for the next start, which would know nothing of them. */
export const openCriticals = (seen: ReadonlyMap<string, SeenCritical>, spokenFor: ReadonlySet<string>): Record<string, string> =>
  Object.fromEntries([...seen].filter(([id]) => spokenFor.has(id)).map(([id, s]) => [id, s.alert.sourceSn ?? '']));

/** …and as that start takes them up: out of sight, past their time for the voice. One that is published again is a critical like any other; one whose
 *  device is read without it is over (withCriticalsOutOfSight). Their ids. */
export function takeUpCriticals(seen: Map<string, SeenCritical>, onRecord: unknown): string[] {
  const kept = Object.entries(onRecord != null && typeof onRecord === 'object' ? onRecord : {}).filter((e): e is [string, string] => typeof e[1] === 'string');
  for (const [id, sourceSn] of kept) seen.set(id, { alert: { id, sourceSn } as Alert, atMs: 0, lost: 'unread', backMs: null });
  return kept.map(([id]) => id);
}

/* ───────────────────────────── since when ───────────────────────────── */

/** When an alert began, as far back as it is known. The noted start of one older than a week is lost at a restart
 *  (ALERT_ONSET_MAX_AGE_MS); how long a device has been listed offline is not, and that is the age its own words give ("offline since
 *  at least … ago"). */
export function voiceOnset(id: string): number | undefined {
  const noted = getAlertOnset(id);
  const listed = id.startsWith('offline-') ? cloudOfflineFirstSeenAt(id.slice('offline-'.length)) : null;
  return listed == null ? noted : Math.min(listed, noted ?? listed);
}

/* ───────────────────────────── 2. offline for a minute ───────────────────────────── */

/** "Device offline" that has not stood for as long as its push waits. With no start noted yet it has only just come: the alert monitor notes
 *  one within a look of its own. */
export function offlineUnconfirmed(
  alert: Pick<Alert, 'id' | 'severity'>,
  nowMs: number,
  onsetMs: number | undefined,
  confirmMs = DEBOUNCE_MS,
): boolean {
  if (alert.severity !== 'warning' || !alert.id.startsWith('offline-')) return false;
  return onsetMs == null || nowMs - onsetMs < confirmMs;
}

/* ───────────────────────────── 3. old news ───────────────────────────── */

export const OLD_NEWS_MS = 24 * 60 * 60_000;

/** A warning that has stood for more than a day. Never a critical. */
export function isOldNews(alert: Pick<Alert, 'severity'>, nowMs: number, onsetMs: number | undefined): boolean {
  return alert.severity === 'warning' && onsetMs != null && nowMs - onsetMs >= OLD_NEWS_MS;
}

/**
 * v1.230.0 — THE CRITICAL THAT HAS COME, BEFORE THOSE ANNOUNCED EARLIER. A new critical beside a standing one sounds the alarm; the words then
 * named the one that ranks first by its kind, which could be the old one: "Alarm system is blind" came beside a fault of six days, and the
 * speakers announced the fault a second time. `news`: the fingerprints of the criticals this red is about. While one of them stands, the others
 * carry the mark by which the words pass them over (ttsService.pickPrimaryAlert). They still count.
 */
export function criticalNewsFirst(alerts: Alert[], news: ReadonlySet<string>): Alert[] {
  const isNews = (a: Alert): boolean => news.has(alertFingerprint(a));
  if (!alerts.some((a) => a.severity === 'critical' && a.annunciate !== false && isNews(a))) return alerts;
  return alerts.map((a) => (a.severity === 'critical' && !isNews(a) ? { ...a, saidBefore: true as const } : a));
}

export const CRITICAL_CLEARED_MESSAGE = 'The critical alarm has cleared. Earlier warnings remain active.';
export const CRITICAL_CLEARED_MESSAGE_ES = 'La alarma crítica ha terminado. Siguen activas advertencias anteriores.';

/** Down from a red, and every warning left is old news (pickPrimaryAlert names one of them only when there is no other). */
export function saysCriticalCleared(level: 'red' | 'yellow' | 'green', counted: Alert[], afterRed: boolean): boolean {
  return level === 'yellow' && afterRed && pickPrimaryAlert(counted, 'yellow')?.oldNews === true;
}
