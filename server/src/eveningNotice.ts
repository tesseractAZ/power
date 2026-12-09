/**
 * ★★★ v1.213.0 — THE EVENING ANNOUNCEMENT, WHEN THE PHONE PUSH FAILS (index.ts runNightChargeEveningJobInner).
 *
 * The evening job announces tonight's write on two channels, the push and the speakers, and arms it once EITHER got through: a write
 * nobody was told of must not fire. The push was awaited ahead of the spoken notice with nothing to catch it, so a push that failed
 * skipped the second channel. Every minute to the cutoff the job left the Home Assistant card reading "armed" and armed nothing, and at
 * the cutoff only a log line said so: no spoken notice, no reserve, no charge.
 *
 * Now a failed push on a night with a write to arm goes on to the speakers, and a notice they CONFIRMED arms the night. A dispatch that
 * timed out may have been heard and may not (broadcast.ts, "delivery UNKNOWN"): it is not a confirmation. With neither channel through,
 * nothing is armed, and the job tries again: the push every minute, the speakers no more often than SPOKEN_NOTICE_RETRY_GAP_MS,
 * because an unconfirmed notice may have been heard. The Home Assistant card the failed push left reading "armed" is corrected as soon
 * as the push fails, ahead of the spoken attempt, and put back once the speakers confirm. A night armed on the speakers alone still owes
 * its push, which is retried to the cutoff. Where the speakers are the arming channel the broadcast layer replays nothing of the notice
 * (announce's `selfRetried`): a replay the job never hears of could tell the house of a charge that never arms. With NOTIFY_CHANNEL
 * 'none' the speakers are the only channel from the start: a notice dispatched and not confirmed is tried again as above.
 *
 * In memory only: a restart starts the evening's attempts over. PURE.
 */
import type { NotifyMessage } from './notify.js';

/** The least time between two spoken notices of one evening, while the push keeps failing and none has been confirmed. */
export const SPOKEN_NOTICE_RETRY_GAP_MS = 15 * 60_000;

/** One evening whose push failed. */
export interface EveningNotice {
  /** The site day of the evening. */
  day: string;
  /** When the last spoken notice ended (Date.now()); null = none spoken yet. */
  spokenAtMs: number | null;
  /** The write neither channel announced, as of the last attempt; null once it is armed. */
  undelivered: UndeliveredWrite | null;
  /** The push a night armed on the speakers alone still owes; null = none. */
  pushOwed: NotifyMessage | null;
}

export interface UndeliveredWrite {
  windowStartMs: number;
  windowEndMs: number;
  /** "Monday 12am–5am", for a window a day or more out (chargeText.farWindowWords); null = tonight's. */
  farWhen: string | null;
}

/** This evening's record, or a fresh one: an earlier evening's never carries over. PURE. */
export function eveningNoticeFor(n: EveningNotice | null, day: string): EveningNotice {
  return n != null && n.day === day ? n : { day, spokenAtMs: null, undelivered: null, pushOwed: null };
}

/** Whether the notice may be spoken now: always beside a push that went (the evening's one notice, as before); where the speakers are
 *  the only channel left (`speakersAlone`: the push failed, or NOTIFY_CHANNEL is 'none'), when none has been spoken this evening or the
 *  last attempt is SPOKEN_NOTICE_RETRY_GAP_MS old. PURE. */
export function spokenNoticeDue(o: { speakersAlone: boolean; spokenAtMs: number | null; nowMs: number }): boolean {
  return !o.speakersAlone || o.spokenAtMs == null || o.nowMs - o.spokenAtMs >= SPOKEN_NOTICE_RETRY_GAP_MS;
}

/** When the next spoken attempt can actually play, or null: the speakers are switched off, nothing has been tried yet, the attempt
 *  would fall at or after the cutoff, or inside quiet hours (which hold a medium announcement). What the card promises is this and no
 *  more. PURE. */
export function nextSpokenNoticeAtMs(o: {
  enabled: boolean; spokenAtMs: number | null; nowMs: number; cutoffAtMs: number; quietAt: (ms: number) => boolean;
}): number | null {
  if (!o.enabled || o.spokenAtMs == null) return null;
  const t = Math.max(o.nowMs, o.spokenAtMs + SPOKEN_NOTICE_RETRY_GAP_MS);
  return t < o.cutoffAtMs && !o.quietAt(t) ? t : null;
}

/** ★★ The card a hold leaves when NIGHT_CHARGE_NOTIFY_ON_HOLD is off: an earlier attempt's "not armed yet" card would otherwise stand,
 *  promising attempts the job no longer makes. PURE. */
export function eveningNowHoldsMessage(): NotifyMessage {
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: "Night-charge: this evening's plan now holds",
    body: "The plan made since the last attempt needs no charge tonight, so it arms nothing and the announcement is not tried again.",
  };
}

/** Whether a spoken notice counts as delivered: the speakers took it AND confirmed it. `verified` false is a dispatch that timed out
 *  (heard or not, nobody knows); a result that says nothing of it is not a confirmation either. PURE. */
export function spokenNoticeConfirmed(a: { ok: boolean; verified?: boolean }): boolean {
  return a.ok === true && a.verified === true;
}

/** Whether the owed push is still worth sending: before the evening's cutoff, and while the arm it announces stands as it was
 *  announced (this evening's own, not cancelled). PURE. */
export function owedPushStands(o: {
  nowMin: number; cutoffMin: number; day: string;
  armed: { day: string | null; cancelled: boolean };
}): boolean {
  return o.nowMin < o.cutoffMin && o.armed.day === o.day && !o.armed.cancelled;
}

/**
 * What the Home Assistant card says of a write neither channel announced: the plan's own card, corrected in place (its dedupId), because
 * that one was written ahead of the push and says the write is armed. `final`: at the cutoff, when nothing tries again. `priorArmStands`:
 * an earlier evening's arm for the same window will still write (nightChargeActuator.eveningNotArmedReason), so it says nothing of no
 * charge. PURE.
 */
export function eveningUndeliveredMessage(o: {
  farWhen: string | null; priorArmStands: boolean; cutoffText: string; final: boolean;
  /** Not final: the spoken notice is being tried as the card goes up. */
  speakingNow?: boolean;
  /** Not final: when the next spoken attempt can play ("9:46 PM"), from nextSpokenNoticeAtMs; null = none is promised. */
  spokenAgainText?: string | null;
}): NotifyMessage {
  const what = o.farWhen != null ? `the ${o.farWhen} charge` : "tonight's charge";
  const state = o.priorArmStands
    ? "this evening's plan is not armed. The charge armed on an earlier evening for the same window still is."
    : o.final ? 'nothing is armed and the reserve is unchanged.' : 'nothing is armed.';
  return {
    severity: 'info', dedupId: 'night_charge_plan',
    title: o.priorArmStands ? `Night-charge: this evening's plan for ${what} ${o.final ? 'was not announced' : 'is not announced yet'}`
      : `Night-charge: ${what} ${o.final ? 'did not arm' : 'is not armed yet'}`,
    body: o.final
      ? `Neither the phone notification nor the spoken notice was confirmed as delivered by ${o.cutoffText}, so ${state}`
      : o.speakingNow === true
        ? `The phone notification failed, so ${state} The spoken notice is being tried now; the phone notification is tried again `
          + `every minute until ${o.cutoffText}.`
        : `Neither the phone notification nor the spoken notice is confirmed as delivered, so ${state} `
          + `The phone notification is tried again every minute until ${o.cutoffText}`
          + `${o.spokenAgainText != null ? `, and the spoken notice again at about ${o.spokenAgainText}` : ''}.`,
  };
}
