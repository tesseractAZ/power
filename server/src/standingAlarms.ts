/**
 * v1.230.0 — what is said of an alarm after its first announcement: the reminders of a fault in the equipment that nobody has acknowledged
 * (criticalAck.ts), on the speakers and on the phone, and the one announcement of a critical or a warning that the broadcast has not named
 * (newAlarms.ts).
 *
 * One timer, apart from the broadcast's own tick: it speaks through `announce`, which has its own quiet hours, gates and targets, and it
 * pushes through the notify channel. Each reminder is made once on each of the two; one that failed is tried again every RETRY_MS until it is
 * too late for it (REMIND_LATE_MS). Nothing is said or pushed in the first SETTLE_MS after a start.
 */
import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from './atomicWrite.js';
import type { Alert } from './alerts.js';
import { priorityOf, type AlarmPriority } from './alertPriority.js';
import { type CriticalAck, REMIND_DAY_HOURS, REMIND_HOURS, type SiteClock } from './criticalAck.js';
import { parseSeenAlarms, serializeSeenAlarms, stepNewAlarms, type SeenAlarms } from './newAlarms.js';
import { alertFingerprint } from './redReplayGate.js';
import { buildAlertMessage, buildAlertMessageEs, buildReminderMessage, pickPrimaryAlert, stoodFor } from './ttsService.js';
import type { NotifyMessage } from './notify.js';

export const TICK_MS = 30_000;
export const SETTLE_MS = 5 * 60_000;
export const RETRY_MS = 3 * 60_000;
/** From one new critical to the next, where several have not been named. */
export const NEXT_CRITICAL_MS = 60_000;
/** The reminder's card and phone notification: one, replaced by the next. */
export const REMINDER_CARD = 'critical_reminder';

const hourText = (h: number): string => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;

/** The phone's words for the faults that owe a reminder. */
export function reminderPush(items: ReadonlyArray<{ alert: Alert; sinceMs: number }>, nowMs: number): NotifyMessage {
  const alerts = items.map((x) => x.alert);
  const first = pickPrimaryAlert(alerts, 'red') ?? pickPrimaryAlert(alerts, 'yellow') ?? alerts[0]!;
  const since = items.find((x) => x.alert === first)!.sinceMs;
  const others = items.filter((x) => x.alert !== first).map((x) => `Also: ${x.alert.title} — ${x.alert.detail}`);
  return {
    title: `Not acknowledged: ${first.title}`,
    body: [
      first.detail,
      ...others,
      `This alarm has stood for ${stoodFor(nowMs - since).en}. Open Power and press Acknowledge to stop the reminders; they come at ${REMIND_HOURS.map(hourText).join(' and ')} until then, or until the fault is over.`,
    ].join('\n\n'),
    severity: first.severity,
    dedupId: REMINDER_CARD,
  };
}

export interface StandingAlarmsDeps {
  ack: CriticalAck;
  /** The published alerts. */
  alerts: () => readonly Alert[];
  /** What the broadcast counted at its newest tick (BroadcastMonitorOpts.onCounted), or null before the first. */
  counted: () => readonly Alert[] | null;
  /** When the broadcast last named the alert with this fingerprint in an announcement that was heard. */
  namedAloudAt: (fingerprint: string) => number | undefined;
  onsetOf: (id: string) => number | undefined;
  /** Whether the speakers are on, and say warnings at all. */
  speaks: () => { criticals: boolean; warnings: boolean };
  /** Whether the phone gets warnings at all. */
  pushesWarnings: () => boolean;
  /** v1.231.0 — whether a push goes anywhere: nothing is noted as pushed where there is no channel. */
  canPush: () => boolean;
  /** v1.231.0 — whether alarms of this one's priority are sent at all (Alert Settings): one switched off is not repeated either. */
  allowed: (a: Alert) => boolean;
  /** `breaksQuiet` (v1.231.0): whether it may sound in the quiet hours where critical alarms may. A warning never does, whatever its priority: the
   *  broadcast holds the yellow condition then, too. */
  announce: (priority: AlarmPriority, message: string, messageEs: string, breaksQuiet: boolean) => Promise<{ ok: boolean; error?: string }>;
  push: (msg: NotifyMessage) => Promise<void>;
  /** Take the reminder's card down. */
  closeCard: (msg: NotifyMessage) => Promise<void>;
  clock: SiteClock;
  now: () => number;
  bootMs: number;
  /** The file the alarms already said are kept in. */
  path: string;
  log: (m: string) => void;
  save?: (path: string, text: string) => void;
}

export interface StandingAlarms {
  tick: () => Promise<void>;
  stop: () => void;
}

const QUIET = /quiet hours/;

export function startStandingAlarms(deps: StandingAlarmsDeps, everyMs = TICK_MS): StandingAlarms {
  const save = deps.save ?? atomicWriteFileSync;
  let seen: SeenAlarms = new Map();
  try {
    if (existsSync(deps.path)) seen = parseSeenAlarms(readFileSync(deps.path, 'utf8'), deps.now());
  } catch { /* what began before this start is no news either way (stepNewAlarms) */ }
  const persist = (): void => {
    try { save(deps.path, serializeSeenAlarms(seen)); } catch (e) { deps.log(`standing-alarms: the alarms already said could not be saved (${(e as Error)?.message ?? e})`); }
  };
  let busy = false;
  let pushTriedMs = 0, spokenTriedMs = 0, newsNextMs = 0;
  /** The reminder's card may be up: since a reminder, or from before this start. */
  let cardUp = true;

  const remind = async (alerts: readonly Alert[]): Promise<void> => {
    const nowMs = deps.now();
    const due = deps.ack.due(alerts, deps.clock).filter((x) => deps.allowed(x.alert));
    const toPush = !deps.canPush() ? [] : due.filter((x) => (x.rec.pushedForMs ?? 0) < x.dueMs && (x.alert.severity === 'critical' || deps.pushesWarnings()));
    if (toPush.length > 0 && nowMs - pushTriedMs >= RETRY_MS) {
      pushTriedMs = nowMs;
      try {
        await deps.push(reminderPush(toPush, nowMs));
        cardUp = true;
        deps.ack.reminded('pushed', toPush);
        deps.log(`standing-alarms: reminder pushed — ${toPush.map((x) => `"${x.alert.title}"`).join(', ')}, not acknowledged`);
      } catch (e) {
        deps.log(`standing-alarms: the reminder could not be pushed (${(e as Error)?.message ?? e}); tried again in ${RETRY_MS / 60_000} min`);
      }
    }
    const speaks = deps.speaks();
    const toSay = due.filter((x) => (x.rec.spokenForMs ?? 0) < x.dueMs && (x.alert.severity === 'critical' ? speaks.criticals : speaks.warnings));
    if (toSay.length > 0 && nowMs - spokenTriedMs >= RETRY_MS) {
      spokenTriedMs = nowMs;
      const since = new Map(toSay.map((x) => [x.alert, x.sinceMs]));
      const words = buildReminderMessage(toSay.map((x) => x.alert), (a) => nowMs - (since.get(a) ?? nowMs));
      const r = words == null ? { ok: true } : await deps.announce(words.priority, words.en, words.es, toSay.some((x) => x.alert.severity === 'critical'));
      if (r.ok) deps.ack.reminded('spoken', toSay);
      if (r.ok && words != null) deps.log(`standing-alarms: reminder spoken — ${toSay.map((x) => `"${x.alert.title}"`).join(', ')}, not acknowledged`);
      else if (!r.ok && !QUIET.test(r.error ?? '')) deps.log(`standing-alarms: the reminder was not spoken (${r.error ?? 'no answer'}); tried again in ${RETRY_MS / 60_000} min`);
    }
    if (cardUp && !deps.ack.view(alerts).some((v) => v.equipment && v.ackMs == null)) {
      cardUp = false;
      await deps.closeCard({ title: '', body: '', severity: 'resolved', dedupId: REMINDER_CARD }).catch(() => { cardUp = true; });
    }
  };

  /** One at a time, a critical before a warning. A warning of the night waits for the day: the quiet hours can end before anybody is up. */
  const sayNews = async (news: Alert[]): Promise<void> => {
    const speaks = deps.speaks();
    const critical = speaks.criticals ? pickPrimaryAlert(news, 'red') : null;
    const a = critical ?? (speaks.warnings && deps.clock.hour(deps.now()) >= REMIND_DAY_HOURS[0] ? pickPrimaryAlert(news, 'yellow') : null);
    if (a == null || deps.now() < newsNextMs) return;
    newsNextMs = deps.now() + RETRY_MS;
    const level = a.severity === 'critical' ? 'red' : 'yellow';
    const r = await deps.announce(priorityOf(a), buildAlertMessage(level, [a]), buildAlertMessageEs(level, [a]), level === 'red');
    if (r.ok) {
      const s = seen.get(alertFingerprint(a));
      if (s != null) s.doneMs = deps.now();
      persist();
      if (level === 'red') newsNextMs = deps.now() + NEXT_CRITICAL_MS;
      deps.log(`standing-alarms: new ${a.severity} announced — "${a.title}"`);
    } else if (!QUIET.test(r.error ?? '')) deps.log(`standing-alarms: the new ${a.severity} "${a.title}" was not announced (${r.error ?? 'no answer'}); tried again in ${RETRY_MS / 60_000} min`);
  };

  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      const alerts = deps.alerts();
      deps.ack.step(alerts);
      const counted = deps.counted();
      let news: Alert[] = [];
      if (counted != null) {
        const r = stepNewAlarms({ seen, counted, nowMs: deps.now(), bootMs: deps.bootMs, onsetOf: deps.onsetOf, voicedAt: deps.namedAloudAt });
        news = r.news;
        if (r.changed) persist();
      }
      if (deps.now() - deps.bootMs < SETTLE_MS) return;
      await remind(alerts);
      await sayNews(news);
    } catch (e) {
      deps.log(`standing-alarms: ${(e as Error)?.message ?? e}`);
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => { void tick(); }, everyMs);
  timer.unref?.();
  return { tick, stop: () => clearInterval(timer) };
}
